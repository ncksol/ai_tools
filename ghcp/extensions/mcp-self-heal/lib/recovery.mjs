import {
    DEFAULT_POLL_INTERVAL_MS,
    DEFAULT_TIMEOUT_MS,
    MAX_POLL_INTERVAL_MS,
    MAX_TIMEOUT_MS,
    MIN_POLL_INTERVAL_MS,
    MIN_TIMEOUT_MS,
} from "./config.mjs";

const INACTIVE_STATUSES = new Set(["disabled", "stopped", "not_configured"]);

export function clampInt(value, fallback, min, max) {
    if (value === undefined || value === null || value === "" || typeof value === "boolean") {
        return fallback;
    }
    const n = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(n)) return fallback;
    const rounded = Math.trunc(n);
    if (rounded < min) return min;
    if (rounded > max) return max;
    return rounded;
}

export function normalizeReloadArgs(rawArgs) {
    const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
    const serverName =
        typeof args.serverName === "string" && args.serverName.trim() !== "" ? args.serverName.trim() : undefined;
    const timeoutMs = clampInt(args.timeoutMs, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
    const pollIntervalMs = clampInt(
        args.pollIntervalMs,
        DEFAULT_POLL_INTERVAL_MS,
        MIN_POLL_INTERVAL_MS,
        MAX_POLL_INTERVAL_MS,
    );
    return { serverName, timeoutMs, pollIntervalMs };
}

export function isUnsupportedMethodError(err) {
    if (err?.code === -32601) return true;
    const msg = String(err?.message ?? err ?? "");
    return /method not found|not supported|not implemented|unknown method/i.test(msg);
}

export function sleep(ms, timers = globalThis, signal) {
    if (ms <= 0) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(new Error("aborted"));
    return new Promise((resolve, reject) => {
        let timer;
        const onAbort = () => {
            timers.clearTimeout(timer);
            reject(new Error("aborted"));
        };
        timer = timers.setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        timer?.unref?.();
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

export async function callBounded(fn, timeoutMs, timers = globalThis, signal) {
    if (signal?.aborted) throw new Error("aborted");
    const boundedMs = Math.max(500, timeoutMs);
    let timer;
    let onAbort;
    try {
        return await Promise.race([
            Promise.resolve().then(fn),
            new Promise((_, reject) => {
                onAbort = () => {
                    timers.clearTimeout(timer);
                    reject(new Error("aborted"));
                };
                timer = timers.setTimeout(() => {
                    signal?.removeEventListener("abort", onAbort);
                    reject(new Error(`rpc_timeout_after_${boundedMs}ms`));
                }, boundedMs);
                timer?.unref?.();
                signal?.addEventListener("abort", onAbort, { once: true });
            }),
        ]);
    } finally {
        timers.clearTimeout(timer);
        if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
}

export function getMcpCapabilities(session) {
    const mcp = session?.rpc?.mcp;
    const oauth = mcp?.oauth;
    return {
        mcp,
        hasList: typeof mcp?.list === "function",
        hasListConfigured: typeof mcp?.listConfigured === "function",
        hasReload: typeof mcp?.reload === "function",
        hasRestartServer: typeof mcp?.restartServer === "function",
        hasOauthProbe: typeof oauth?.probe === "function",
        hasOauthAuthStateChanged: typeof oauth?.authenticationStateChanged === "function",
    };
}

async function safeList(caps, timeoutMs, timers, signal) {
    if (!caps.hasList) return { available: false, servers: [] };
    try {
        const res = await callBounded(() => caps.mcp.list(), timeoutMs, timers, signal);
        const servers = Array.isArray(res?.servers) ? res.servers : [];
        return { available: true, ok: true, servers };
    } catch (err) {
        if (signal?.aborted) throw err;
        return {
            available: true,
            ok: false,
            unsupported: isUnsupportedMethodError(err),
            error: String(err?.message ?? err),
            servers: [],
        };
    }
}

async function safeToolsLoaded(caps, serverName, timeoutMs, timers, signal) {
    if (!caps.hasListConfigured) return undefined;
    try {
        const res = await callBounded(() => caps.mcp.listConfigured(), timeoutMs, timers, signal);
        const entry = Array.isArray(res?.servers) ? res.servers.find((s) => s?.name === serverName) : undefined;
        return typeof entry?.live?.toolsLoaded === "boolean" ? entry.live.toolsLoaded : undefined;
    } catch {
        return undefined;
    }
}

export async function safeOauthProbe(caps, serverName, expectedInstallationId, timeoutMs, timers, signal) {
    if (!caps.hasOauthProbe) return { available: false };
    try {
        const params = expectedInstallationId ? { serverName, expectedInstallationId } : { serverName };
        const result = await callBounded(() => caps.mcp.oauth.probe(params), timeoutMs, timers, signal);
        return { available: true, ok: true, result };
    } catch (err) {
        if (signal?.aborted) throw err;
        return { available: true, ok: false, error: String(err?.message ?? err) };
    }
}

function classifySingleServer({ server, lastProbe, unlatchAttempted, triggerError }) {
    if (!server) {
        return {
            status: "not_found",
            serverStatus: "not_configured",
            reason: "server_not_configured",
        };
    }

    if (server.status === "connected") {
        return {
            status: "connected",
            serverStatus: "connected",
            reason: unlatchAttempted ? "reconnected_after_unlatch" : "connected",
        };
    }

    if (server.status === "pending") {
        return {
            status: "pending_timeout",
            serverStatus: "pending",
            reason: "server_still_pending_after_timeout",
        };
    }

    if (lastProbe?.status === "authenticated" || lastProbe?.status === "no-auth-required") {
        return {
            status: "failed",
            serverStatus: server.status,
            reason: "token_valid_but_server_not_connected",
            probeStatus: lastProbe.status,
            ...(server.error ? { serverError: server.error } : {}),
        };
    }

    if (lastProbe?.status === "needs-auth") {
        return {
            status: "needs_interactive_auth",
            serverStatus: server.status,
            reason: lastProbe.reason || "needs_auth",
            probeStatus: "needs-auth",
            ...(lastProbe.httpResponse?.status !== undefined ? { httpStatus: lastProbe.httpResponse.status } : {}),
            ...(server.error ? { serverError: server.error } : {}),
        };
    }

    if (server.status === "needs-auth") {
        return {
            status: "needs_interactive_auth",
            serverStatus: "needs-auth",
            reason: lastProbe?.status === "failed" ? "server_needs_auth_probe_failed" : "server_needs_auth",
            ...(lastProbe?.error ? { probeError: lastProbe.error } : {}),
            ...(server.error ? { serverError: server.error } : {}),
        };
    }

    if (INACTIVE_STATUSES.has(server.status)) {
        return {
            status: server.status,
            serverStatus: server.status,
            reason: `server_${server.status}`,
        };
    }

    return {
        status: "failed",
        serverStatus: server.status ?? "unknown",
        reason: server.error || triggerError || lastProbe?.error || "reconnect_failed",
        ...(server.error ? { serverError: server.error } : {}),
        ...(lastProbe?.error ? { probeError: lastProbe.error } : {}),
    };
}

export async function recoverServer({
    session,
    serverName,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    probeIntervalMs,
    clock = Date.now,
    timers = globalThis,
    signal,
}) {
    const caps = getMcpCapabilities(session);
    if (!caps.hasRestartServer && !caps.hasReload) {
        throw new Error("MCP recovery RPC unavailable: neither restartServer nor reload is supported");
    }

    const startedAt = clock();
    const deadline = startedAt + timeoutMs;
    const effectiveProbeIntervalMs = probeIntervalMs ?? Math.min(2000, Math.max(pollIntervalMs * 2, 1000));
    const rpcBudget = () => Math.max(1500, Math.min(10000, deadline - clock()));

    let action = caps.hasRestartServer ? "restartServer" : "reload";
    let triggerError = null;

    // Trigger initial reconnect: prefer targeted restartServer, falling back to reload.
    if (caps.hasRestartServer) {
        try {
            await callBounded(() => caps.mcp.restartServer({ serverName }), rpcBudget(), timers, signal);
        } catch (err) {
            if (signal?.aborted) throw err;
            if (isUnsupportedMethodError(err) && caps.hasReload) {
                action = "reload";
                try {
                    await callBounded(() => caps.mcp.reload(), rpcBudget(), timers, signal);
                } catch (reloadErr) {
                    if (signal?.aborted) throw reloadErr;
                    triggerError = String(reloadErr?.message ?? reloadErr);
                }
            } else {
                triggerError = String(err?.message ?? err);
            }
        }
    } else {
        try {
            await callBounded(() => caps.mcp.reload(), rpcBudget(), timers, signal);
        } catch (err) {
            if (signal?.aborted) throw err;
            triggerError = String(err?.message ?? err);
        }
    }

    // Minimal runtime fallback when mcp.list is unavailable.
    if (!caps.hasList) {
        if (triggerError) throw new Error(triggerError);
        return {
            status: "reloaded",
            serverName,
            action,
            elapsedMs: Math.max(0, clock() - startedAt),
            message: "MCP servers reloaded",
        };
    }

    let polls = 0;
    let probes = 0;
    let hadListSuccess = false;
    let lastListError = null;
    let lastServer = null;
    let lastProbe = null;
    let lastProbeAt = null;
    let unlatchAttempted = false;
    let unlatchAt = null;
    let postUnlatchRestarted = false;
    let lastToolsLoaded;

    const tryTriggerAfterUnlatch = async (installationId) => {
        if (postUnlatchRestarted) return;
        postUnlatchRestarted = true;
        try {
            if (caps.hasRestartServer && action !== "reload") {
                const params = installationId ? { serverName, expectedInstallationId: installationId } : { serverName };
                await callBounded(() => caps.mcp.restartServer(params), rpcBudget(), timers, signal);
            } else if (caps.hasReload) {
                await callBounded(() => caps.mcp.reload(), rpcBudget(), timers, signal);
            }
        } catch (err) {
            if (signal?.aborted) throw err;
            triggerError = triggerError ?? String(err?.message ?? err);
        }
    };

    while (true) {
        if (signal?.aborted) throw new Error("aborted");

        const listRes = await safeList(caps, rpcBudget(), timers, signal);
        polls += 1;
        if (!listRes.ok) {
            lastListError = listRes.error;
            if (listRes.unsupported) {
                if (triggerError) throw new Error(triggerError);
                return {
                    status: "reloaded",
                    serverName,
                    action,
                    elapsedMs: Math.max(0, clock() - startedAt),
                    polls,
                    probes,
                    message: "MCP servers reloaded",
                };
            }
        } else {
            hadListSuccess = true;
            lastServer = listRes.servers.find((s) => s?.name === serverName) ?? null;
        }
        const server = lastServer;

        if (server?.status === "connected") {
            lastToolsLoaded = await safeToolsLoaded(caps, serverName, Math.min(2000, rpcBudget()), timers, signal);
            if (lastToolsLoaded !== false || clock() >= deadline) {
                return {
                    status: "connected",
                    serverName,
                    serverStatus: "connected",
                    action,
                    unlatched: unlatchAttempted,
                    ...(typeof lastToolsLoaded === "boolean" ? { toolsLoaded: lastToolsLoaded } : {}),
                    elapsedMs: Math.max(0, clock() - startedAt),
                    polls,
                    probes,
                    message: unlatchAttempted
                        ? `MCP server "${serverName}" connected after clearing latched OAuth state.`
                        : `MCP server "${serverName}" is connected.`,
                };
            }
        } else if (server?.status === "disabled") {
            return {
                status: "disabled",
                serverName,
                serverStatus: "disabled",
                reason: "server_disabled",
                action,
                elapsedMs: Math.max(0, clock() - startedAt),
                polls,
                probes,
                message: `MCP server "${serverName}" is disabled.`,
            };
        } else if (
            server &&
            server.status !== "pending" &&
            caps.hasOauthProbe &&
            (lastProbeAt === null || clock() - lastProbeAt >= effectiveProbeIntervalMs)
        ) {
            const probeRes = await safeOauthProbe(
                caps,
                serverName,
                server.owned?.installationId,
                Math.min(5000, rpcBudget()),
                timers,
                signal,
            );
            lastProbeAt = clock();
            if (probeRes.available) probes += 1;
            if (probeRes.ok) {
                lastProbe = probeRes.result;
                if (lastProbe?.status === "authenticated" || lastProbe?.status === "no-auth-required") {
                    if (!unlatchAttempted && caps.hasOauthAuthStateChanged) {
                        unlatchAttempted = true;
                        unlatchAt = clock();
                        try {
                            await callBounded(
                                () => caps.mcp.oauth.authenticationStateChanged({ serverName }),
                                Math.min(5000, rpcBudget()),
                                timers,
                                signal,
                            );
                        } catch (err) {
                            if (signal?.aborted) throw err;
                            triggerError = triggerError ?? String(err?.message ?? err);
                        }
                    } else if (
                        unlatchAttempted &&
                        !postUnlatchRestarted &&
                        clock() - unlatchAt >= Math.min(1500, pollIntervalMs * 2)
                    ) {
                        await tryTriggerAfterUnlatch(server.owned?.installationId);
                    } else if (!unlatchAttempted && !caps.hasOauthAuthStateChanged && !postUnlatchRestarted) {
                        await tryTriggerAfterUnlatch(server.owned?.installationId);
                    }
                }
            }
        } else if (
            server &&
            server.status !== "connected" &&
            server.status !== "pending" &&
            unlatchAttempted &&
            !postUnlatchRestarted &&
            clock() - unlatchAt >= Math.min(1500, pollIntervalMs * 2)
        ) {
            await tryTriggerAfterUnlatch(server.owned?.installationId);
        }

        const remaining = deadline - clock();
        if (remaining <= 0) break;
        await sleep(Math.min(pollIntervalMs, remaining), timers, signal);
    }

    if (!hadListSuccess) {
        const elapsedMs = Math.max(0, clock() - startedAt);
        return {
            status: "failed",
            serverName,
            serverStatus: "unknown",
            reason: "mcp_list_failed",
            listError: lastListError,
            action,
            unlatched: unlatchAttempted,
            ...(triggerError ? { triggerError } : {}),
            elapsedMs,
            polls,
            probes,
            message: `MCP server "${serverName}" status could not be verified (mcp.list failed: ${lastListError}).`,
        };
    }

    // One final passive probe before declaring interactive auth required if we never probed.
    if (lastServer && lastServer.status !== "connected" && lastServer.status !== "pending" && lastProbeAt === null && caps.hasOauthProbe) {
        const finalProbe = await safeOauthProbe(
            caps,
            serverName,
            lastServer.owned?.installationId,
            3000,
            timers,
            signal,
        );
        if (finalProbe.available) probes += 1;
        if (finalProbe.ok) lastProbe = finalProbe.result;
    }

    const classified = classifySingleServer({
        server: lastServer,
        lastProbe,
        unlatchAttempted,
        triggerError,
    });

    const elapsedMs = Math.max(0, clock() - startedAt);
    const messages = {
        connected: `MCP server "${serverName}" is connected.`,
        needs_interactive_auth: `MCP server "${serverName}" requires interactive authentication (${classified.reason}).`,
        pending_timeout: `MCP server "${serverName}" is still pending after ${elapsedMs}ms; retry shortly before assuming sign-in failed.`,
        not_found: `MCP server "${serverName}" was not found in this session.`,
        failed: `MCP server "${serverName}" did not reconnect (${classified.reason}).`,
    };

    return {
        ...classified,
        serverName,
        action,
        unlatched: unlatchAttempted,
        ...(triggerError ? { triggerError } : {}),
        elapsedMs,
        polls,
        probes,
        message: messages[classified.status] ?? `MCP server "${serverName}" status: ${classified.status}.`,
    };
}

export async function reloadAll({
    session,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    probeIntervalMs,
    clock = Date.now,
    timers = globalThis,
    signal,
}) {
    const caps = getMcpCapabilities(session);
    if (!caps.hasReload) {
        throw new Error("MCP reload RPC unavailable: session.rpc.mcp.reload is not supported");
    }

    const startedAt = clock();
    const deadline = startedAt + timeoutMs;
    const effectiveProbeIntervalMs = probeIntervalMs ?? Math.min(2000, Math.max(pollIntervalMs * 2, 1000));
    const rpcBudget = () => Math.max(1500, Math.min(10000, deadline - clock()));

    await callBounded(() => caps.mcp.reload(), rpcBudget(), timers, signal);

    if (!caps.hasList) {
        return {
            status: "reloaded",
            action: "reload",
            elapsedMs: Math.max(0, clock() - startedAt),
            message: "MCP servers reloaded",
        };
    }

    let polls = 0;
    let probes = 0;
    let hadListSuccess = false;
    let lastListError = null;
    let lastServers = [];
    const perServerProbe = new Map();
    const perServerProbeAt = new Map();
    const unlatchedServers = new Map();
    const restartedServers = new Set();

    while (true) {
        if (signal?.aborted) throw new Error("aborted");

        const listRes = await safeList(caps, rpcBudget(), timers, signal);
        polls += 1;
        if (!listRes.ok) {
            lastListError = listRes.error;
            if (listRes.unsupported) {
                return {
                    status: "reloaded",
                    action: "reload",
                    elapsedMs: Math.max(0, clock() - startedAt),
                    polls,
                    probes,
                    message: "MCP servers reloaded",
                };
            }
        } else {
            hadListSuccess = true;
            lastServers = listRes.servers;
        }

        const active = lastServers.filter((s) => s && !INACTIVE_STATUSES.has(s.status));
        if (listRes.ok && active.every((s) => s.status === "connected")) {
            return {
                status: "connected",
                action: "reload",
                unlatchedServers: [...unlatchedServers.keys()],
                elapsedMs: Math.max(0, clock() - startedAt),
                polls,
                probes,
                servers: lastServers.map((s) => ({
                    name: s.name,
                    status: s.status === "connected" ? "connected" : s.status,
                    serverStatus: s.status,
                })),
                message: "MCP servers reloaded",
            };
        }

        // Probe any disconnected remote/needs-auth server and unlatch if Keychain already has a valid token.
        if (caps.hasOauthProbe) {
            for (const server of active) {
                if (server.status === "connected" || server.status === "pending") continue;
                if (server.status !== "needs-auth" && !server.url) continue;
                const prevAt = perServerProbeAt.get(server.name) ?? null;
                if (prevAt !== null && clock() - prevAt < effectiveProbeIntervalMs) continue;

                const probeRes = await safeOauthProbe(
                    caps,
                    server.name,
                    server.owned?.installationId,
                    Math.min(4000, rpcBudget()),
                    timers,
                    signal,
                );
                perServerProbeAt.set(server.name, clock());
                if (probeRes.available) probes += 1;
                if (probeRes.ok) {
                    perServerProbe.set(server.name, probeRes.result);
                    if (probeRes.result?.status === "authenticated" || probeRes.result?.status === "no-auth-required") {
                        if (!unlatchedServers.has(server.name) && caps.hasOauthAuthStateChanged) {
                            unlatchedServers.set(server.name, clock());
                            try {
                                await callBounded(
                                    () => caps.mcp.oauth.authenticationStateChanged({ serverName: server.name }),
                                    Math.min(4000, rpcBudget()),
                                    timers,
                                    signal,
                                );
                            } catch {
                                // Best-effort unlatch during session-wide reload.
                            }
                        } else if (
                            unlatchedServers.has(server.name) &&
                            !restartedServers.has(server.name) &&
                            caps.hasRestartServer &&
                            clock() - unlatchedServers.get(server.name) >= Math.min(1500, pollIntervalMs * 2)
                        ) {
                            restartedServers.add(server.name);
                            try {
                                await callBounded(
                                    () => caps.mcp.restartServer({ serverName: server.name }),
                                    Math.min(4000, rpcBudget()),
                                    timers,
                                    signal,
                                );
                            } catch {
                                // Best-effort targeted restart after unlatch.
                            }
                        }
                    }
                }
            }
        }

        const remaining = deadline - clock();
        if (remaining <= 0) break;
        await sleep(Math.min(pollIntervalMs, remaining), timers, signal);
    }

    if (!hadListSuccess) {
        return {
            status: "failed",
            reason: "mcp_list_failed",
            listError: lastListError,
            action: "reload",
            unlatchedServers: [...unlatchedServers.keys()],
            elapsedMs: Math.max(0, clock() - startedAt),
            polls,
            probes,
            servers: [],
            message: `MCP reload completed, but server status could not be verified (mcp.list failed: ${lastListError}).`,
        };
    }

    const servers = lastServers.map((s) => ({
        name: s.name,
        ...classifySingleServer({
            server: s,
            lastProbe: perServerProbe.get(s.name) ?? null,
            unlatchAttempted: unlatchedServers.has(s.name),
            triggerError: null,
        }),
    }));

    const activeClassified = servers.filter((s) => !INACTIVE_STATUSES.has(s.serverStatus));
    const needsAuth = activeClassified.filter((s) => s.status === "needs_interactive_auth");
    const pending = activeClassified.filter((s) => s.status === "pending_timeout");
    const failed = activeClassified.filter((s) => s.status === "failed");

    let status = "connected";
    let message = "MCP servers reloaded";
    if (needsAuth.length > 0) {
        status = "needs_interactive_auth";
        message = `Interactive authentication required for: ${needsAuth.map((s) => `${s.name} (${s.reason})`).join(", ")}.`;
    } else if (pending.length > 0) {
        status = "pending_timeout";
        message = `MCP servers still pending after ${Math.max(0, clock() - startedAt)}ms: ${pending.map((s) => s.name).join(", ")}.`;
    } else if (failed.length > 0) {
        status = "failed";
        message = `MCP servers failed to reconnect: ${failed.map((s) => `${s.name} (${s.reason})`).join(", ")}.`;
    }

    return {
        status,
        action: "reload",
        unlatchedServers: [...unlatchedServers.keys()],
        elapsedMs: Math.max(0, clock() - startedAt),
        polls,
        probes,
        servers,
        message,
    };
}

export async function runMcpReload({ session, args, clock = Date.now, timers = globalThis, signal }) {
    const { serverName, timeoutMs, pollIntervalMs } = normalizeReloadArgs(args);
    if (serverName) {
        return recoverServer({ session, serverName, timeoutMs, pollIntervalMs, clock, timers, signal });
    }
    return reloadAll({ session, timeoutMs, pollIntervalMs, clock, timers, signal });
}
