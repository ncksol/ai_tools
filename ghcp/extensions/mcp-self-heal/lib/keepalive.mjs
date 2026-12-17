import { createScheduleChecker } from "./config.mjs";
import { callBounded, getMcpCapabilities, recoverServer, safeOauthProbe } from "./recovery.mjs";

const METADATA_TIMEOUT_MS = 5000;
const PROBE_TIMEOUT_MS = 5000;

export async function isSessionIdle(session, timers = globalThis, signal) {
    const meta = session?.rpc?.metadata;
    if (typeof meta?.isProcessing !== "function" || typeof meta?.activity !== "function") {
        return false;
    }
    try {
        const [proc, act] = await callBounded(
            () => Promise.all([meta.isProcessing(), meta.activity()]),
            METADATA_TIMEOUT_MS,
            timers,
            signal,
        );
        if (typeof proc?.processing !== "boolean") return false;
        const activeFlag = act?.needsCompute ?? act?.hasActiveWork;
        if (typeof activeFlag !== "boolean") return false;
        return !proc.processing && !activeFlag;
    } catch {
        return false;
    }
}

export function startKeepalive({
    session,
    config,
    isLocked = () => false,
    withLock = (fn) => fn(),
    recover = recoverServer,
    clock = Date.now,
    timers = globalThis,
    log = (msg) => console.error(msg),
}) {
    const k = config?.keepalive;
    if (!k?.enabled || !Array.isArray(k.servers) || k.servers.length === 0) {
        return {
            stop() {},
            runOnce: async () => ({ skipped: "disabled" }),
            status: () => ({ enabled: false }),
        };
    }

    const schedule = createScheduleChecker(k.schedule);
    const intervalMs = Math.round(k.intervalMinutes * 60 * 1000);
    const abortController = new AbortController();

    let stopped = false;
    let running = false;
    let timer = null;
    let lastRunAt = null;
    let lastOutcome = null;
    const unsubs = [];

    function scheduleNext(delayMs) {
        if (stopped) return;
        if (timer) timers.clearTimeout(timer);
        const boundedDelay = Math.max(100, Math.round(delayMs));
        timer = timers.setTimeout(() => {
            timer = null;
            void runOnce();
        }, boundedDelay);
        timer?.unref?.();
    }

    async function runOnce() {
        if (stopped) return { skipped: "stopped" };
        if (running) return { skipped: "already_running" };
        if (isLocked()) {
            lastOutcome = { skipped: "locked", at: clock() };
            scheduleNext(k.busyRetryMs);
            return lastOutcome;
        }

        running = true;
        try {
            const now = clock();
            if (!schedule.isOpen(now)) {
                const nextOpen = schedule.nextOpen(now);
                const delay = Math.min(intervalMs, Math.max(60000, nextOpen - now));
                lastOutcome = { skipped: "outside_schedule", at: now };
                scheduleNext(delay);
                return lastOutcome;
            }

            const idleBefore = await isSessionIdle(session, timers, abortController.signal);
            if (stopped) return { skipped: "stopped" };
            if (!idleBefore) {
                lastOutcome = { skipped: "busy", at: clock() };
                scheduleNext(k.busyRetryMs);
                return lastOutcome;
            }

            const caps = getMcpCapabilities(session);
            let serverList = [];
            if (caps.hasList) {
                try {
                    const res = await callBounded(() => caps.mcp.list(), PROBE_TIMEOUT_MS, timers, abortController.signal);
                    serverList = Array.isArray(res?.servers) ? res.servers : [];
                } catch (err) {
                    if (!stopped) log(`[mcp-self-heal] keepalive list error: ${err?.message ?? err}`);
                }
            }

            const results = [];
            for (const serverName of k.servers) {
                if (stopped) break;
                const server = serverList.find((s) => s?.name === serverName) ?? null;
                if (server?.status === "disabled") {
                    results.push({ serverName, action: "skip_disabled" });
                    continue;
                }

                const probeRes = await safeOauthProbe(
                    caps,
                    serverName,
                    server?.owned?.installationId,
                    PROBE_TIMEOUT_MS,
                    timers,
                    abortController.signal,
                );
                if (stopped) break;

                const probeStatus = probeRes.ok ? probeRes.result?.status : undefined;
                const needsRecovery =
                    (server && server.status !== "connected") ||
                    probeStatus === "needs-auth" ||
                    probeStatus === "failed";

                if (!needsRecovery) {
                    results.push({
                        serverName,
                        action: "healthy",
                        serverStatus: server?.status ?? "unknown",
                        ...(probeStatus ? { probeStatus } : {}),
                    });
                    continue;
                }

                // Re-check idle right before recovery so we never contend with a newly started turn.
                const stillIdle = await isSessionIdle(session, timers, abortController.signal);
                if (stopped) break;
                if (!stillIdle || isLocked()) {
                    lastOutcome = { skipped: "busy_before_recovery", serverName, at: clock() };
                    scheduleNext(k.busyRetryMs);
                    return lastOutcome;
                }

                const outcome = await withLock(() =>
                    recover({
                        session,
                        serverName,
                        timeoutMs: k.timeoutMs,
                        pollIntervalMs: k.pollIntervalMs,
                        clock,
                        timers,
                        signal: abortController.signal,
                    }),
                );
                results.push({ serverName, action: "recovered", status: outcome.status, reason: outcome.reason });
                log(`[mcp-self-heal] keepalive ${serverName}: ${outcome.status} (${outcome.message})`);
            }

            lastRunAt = clock();
            lastOutcome = { ok: true, at: lastRunAt, results };
            scheduleNext(intervalMs);
            return lastOutcome;
        } catch (err) {
            if (!stopped) {
                log(`[mcp-self-heal] keepalive error: ${err?.message ?? err}`);
                lastOutcome = { ok: false, error: String(err?.message ?? err), at: clock() };
                scheduleNext(intervalMs);
            }
            return lastOutcome ?? { skipped: "stopped" };
        } finally {
            running = false;
        }
    }

    function stop() {
        if (stopped) return;
        stopped = true;
        if (timer) {
            timers.clearTimeout(timer);
            timer = null;
        }
        abortController.abort();
        for (const unsub of unsubs) {
            try {
                unsub();
            } catch {
                // Ignore unsubscribe failures during shutdown.
            }
        }
        unsubs.length = 0;
    }

    if (typeof session?.on === "function") {
        const unsub = session.on("session.shutdown", () => stop());
        if (typeof unsub === "function") unsubs.push(unsub);
    }

    // Schedule the first check after one interval (or next schedule window if currently closed).
    const now = clock();
    if (schedule.isOpen(now)) {
        scheduleNext(intervalMs);
    } else {
        const nextOpen = schedule.nextOpen(now);
        scheduleNext(Math.min(intervalMs, Math.max(60000, nextOpen - now)));
    }

    return {
        stop,
        runOnce,
        status: () => ({
            enabled: true,
            stopped,
            servers: [...k.servers],
            intervalMinutes: k.intervalMinutes,
            lastRunAt,
            lastOutcome,
        }),
    };
}
