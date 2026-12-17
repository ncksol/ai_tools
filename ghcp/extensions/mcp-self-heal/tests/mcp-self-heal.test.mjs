import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { install } from "../scripts/install.mjs";
import {
    createScheduleChecker,
    loadRuntimeConfig,
    validateConfig,
} from "../lib/config.mjs";
import { normalizeReloadArgs, recoverServer, reloadAll, runMcpReload } from "../lib/recovery.mjs";
import { isSessionIdle, startKeepalive } from "../lib/keepalive.mjs";

const pkgRoot = fileURLToPath(new URL("../", import.meta.url));

function makeTempDir(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-self-heal-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function runExtensionWithStub(t, { mcpImplSource, callArgs = {}, env = {} }) {
    const dir = makeTempDir(t);
    const sdkDir = path.join(dir, "node_modules", "@microsoft", "copilot-sdk");
    fs.mkdirSync(sdkDir, { recursive: true });
    fs.writeFileSync(
        path.join(sdkDir, "package.json"),
        JSON.stringify({
            name: "@microsoft/copilot-sdk",
            type: "module",
            exports: { "./extension": "./extension.mjs" },
        }),
    );
    fs.writeFileSync(
        path.join(sdkDir, "extension.mjs"),
        `export let capturedConfig = null;
export const state = { reloadCalls: 0, restartCalls: [], authChangedCalls: [], probeCalls: [] };
export async function joinSession(config) {
    capturedConfig = config;
    const mcp = (${mcpImplSource})(state);
    return {
        on() { return () => {}; },
        rpc: {
            mcp,
            metadata: {
                isProcessing: async () => ({ processing: false }),
                activity: async () => ({ abortable: false, hasActiveWork: false, needsCompute: false }),
            },
        },
    };
}
`,
    );
    fs.copyFileSync(path.join(pkgRoot, "extension.mjs"), path.join(dir, "extension.mjs"));
    fs.cpSync(path.join(pkgRoot, "lib"), path.join(dir, "lib"), { recursive: true });

    const runner = path.join(dir, "run.mjs");
    fs.writeFileSync(
        runner,
        `import "./extension.mjs";
import { capturedConfig, state } from "@microsoft/copilot-sdk/extension";
const defs = capturedConfig.tools.definitions;
const tool = defs[0];
const result = await tool.handler(${JSON.stringify(callArgs)});
console.log(JSON.stringify({
    count: defs.length,
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    state,
    result,
}));
`,
    );
    const stdout = execFileSync(process.execPath, [runner], {
        encoding: "utf8",
        env: { ...process.env, ...env },
        timeout: 10000,
    });
    return JSON.parse(stdout);
}

test("entrypoint registers mcp_reload with backwards-compatible {} and exits cleanly with unref keepalive", (t) => {
    const out = runExtensionWithStub(t, {
        mcpImplSource: `(state) => ({
            reload: async () => { state.reloadCalls += 1; },
        })`,
        callArgs: {},
        env: {
            MCP_SELF_HEAL_KEEPALIVE_SERVERS: "workiq",
            MCP_SELF_HEAL_KEEPALIVE_INTERVAL_MINUTES: "45",
        },
    });
    assert.equal(out.count, 1);
    assert.equal(out.name, "mcp_reload");
    assert.ok("serverName" in out.parameters.properties);
    assert.ok("timeoutMs" in out.parameters.properties);
    assert.equal(out.state.reloadCalls, 1);
    const parsed = JSON.parse(out.result);
    assert.equal(parsed.status, "reloaded");
    assert.equal(parsed.message, "MCP servers reloaded");
});

test("entrypoint returns structured failure when reload rejects on minimal runtime", (t) => {
    const out = runExtensionWithStub(t, {
        mcpImplSource: `(state) => ({
            reload: async () => {
                state.reloadCalls += 1;
                throw new Error("rpc unavailable");
            },
        })`,
        callArgs: {},
    });
    assert.equal(out.state.reloadCalls, 1);
    assert.deepEqual(out.result, {
        textResultForLlm: "Error: rpc unavailable",
        resultType: "failure",
    });
});

test("recoverServer prefers restartServer and waits through async Pending/NeedsAuth race until connected", async () => {
    const restartCalls = [];
    let listCount = 0;
    let toolsChecks = 0;
    const statuses = ["pending", "needs-auth", "connected", "connected"];
    const session = {
        rpc: {
            mcp: {
                restartServer: async (params) => {
                    restartCalls.push(params);
                },
                reload: async () => {
                    throw new Error("should not call reload");
                },
                list: async () => {
                    const status = statuses[Math.min(listCount++, statuses.length - 1)];
                    return { servers: [{ name: "workiq", status }] };
                },
                listConfigured: async () => {
                    toolsChecks += 1;
                    return {
                        servers: [{ name: "workiq", enabled: true, live: { status: "connected", toolsLoaded: toolsChecks >= 2 } }],
                    };
                },
                oauth: {
                    probe: async () => ({ status: "needs-auth", reason: "refresh", httpResponse: { status: 401 } }),
                },
            },
        },
    };

    const res = await recoverServer({
        session,
        serverName: "workiq",
        timeoutMs: 2000,
        pollIntervalMs: 20,
        probeIntervalMs: 100,
    });

    assert.deepEqual(restartCalls, [{ serverName: "workiq" }]);
    assert.equal(res.status, "connected");
    assert.equal(res.action, "restartServer");
    assert.equal(res.toolsLoaded, true);
    assert.equal(res.unlatched, false);
    assert.ok(res.polls >= 4);
});

test("recoverServer falls back to reload when restartServer is unsupported (-32601)", async () => {
    let reloadCalls = 0;
    const session = {
        rpc: {
            mcp: {
                restartServer: async () => {
                    throw Object.assign(new Error("Method not found"), { code: -32601 });
                },
                reload: async () => {
                    reloadCalls += 1;
                },
                list: async () => ({ servers: [{ name: "workiq", status: "connected" }] }),
            },
        },
    };

    const res = await runMcpReload({
        session,
        args: { serverName: "workiq", timeoutMs: 1000, pollIntervalMs: 100 },
    });
    assert.equal(reloadCalls, 1);
    assert.equal(res.status, "connected");
    assert.equal(res.action, "reload");
});

test("recoverServer unlatches stale session when oauth.probe reports authenticated", async () => {
    let restartCalls = 0;
    let authChangedCalls = 0;
    let connected = false;

    const session = {
        rpc: {
            mcp: {
                restartServer: async ({ serverName }) => {
                    assert.equal(serverName, "workiq");
                    restartCalls += 1;
                    // First restart stays latched; post-unlatch restart succeeds.
                    if (authChangedCalls > 0) connected = true;
                },
                list: async () => ({
                    servers: [{ name: "workiq", status: connected ? "connected" : "needs-auth" }],
                }),
                oauth: {
                    probe: async ({ serverName }) => {
                        assert.equal(serverName, "workiq");
                        return { status: "authenticated", httpResponse: { status: 200 } };
                    },
                    authenticationStateChanged: async ({ serverName }) => {
                        assert.equal(serverName, "workiq");
                        authChangedCalls += 1;
                    },
                },
            },
        },
    };

    const res = await recoverServer({
        session,
        serverName: "workiq",
        timeoutMs: 2000,
        pollIntervalMs: 25,
        probeIntervalMs: 25,
    });

    assert.equal(res.status, "connected");
    assert.equal(res.unlatched, true);
    assert.equal(authChangedCalls, 1);
    assert.equal(restartCalls, 2);
});

test("recoverServer distinguishes needs_interactive_auth, pending_timeout, and valid-token failure", async () => {
    const needsAuthSession = {
        rpc: {
            mcp: {
                restartServer: async () => {},
                list: async () => ({ servers: [{ name: "workiq", status: "needs-auth", error: "401" }] }),
                oauth: {
                    probe: async () => ({ status: "needs-auth", reason: "refresh", httpResponse: { status: 401 } }),
                },
            },
        },
    };
    const needsAuth = await recoverServer({
        session: needsAuthSession,
        serverName: "workiq",
        timeoutMs: 120,
        pollIntervalMs: 30,
        probeIntervalMs: 50,
    });
    assert.equal(needsAuth.status, "needs_interactive_auth");
    assert.equal(needsAuth.reason, "refresh");
    assert.equal(needsAuth.httpStatus, 401);

    const pendingSession = {
        rpc: {
            mcp: {
                restartServer: async () => {},
                list: async () => ({ servers: [{ name: "workiq", status: "pending" }] }),
            },
        },
    };
    const pending = await recoverServer({
        session: pendingSession,
        serverName: "workiq",
        timeoutMs: 100,
        pollIntervalMs: 30,
    });
    assert.equal(pending.status, "pending_timeout");
    assert.equal(pending.reason, "server_still_pending_after_timeout");

    const latchedFailSession = {
        rpc: {
            mcp: {
                restartServer: async () => {},
                list: async () => ({ servers: [{ name: "workiq", status: "needs-auth" }] }),
                oauth: {
                    probe: async () => ({ status: "authenticated", httpResponse: { status: 200 } }),
                    authenticationStateChanged: async () => {},
                },
            },
        },
    };
    const latchedFail = await recoverServer({
        session: latchedFailSession,
        serverName: "workiq",
        timeoutMs: 120,
        pollIntervalMs: 25,
        probeIntervalMs: 25,
    });
    assert.equal(latchedFail.status, "failed");
    assert.equal(latchedFail.reason, "token_valid_but_server_not_connected");
});

test("normalizeReloadArgs preserves defaults for null/empty params, and list failures never misreport connected/not_found", async () => {
    const normalized = normalizeReloadArgs({ serverName: " workiq ", timeoutMs: null, pollIntervalMs: "" });
    assert.deepEqual(normalized, { serverName: "workiq", timeoutMs: 12000, pollIntervalMs: 500 });

    const failingListSession = {
        rpc: {
            mcp: {
                restartServer: async () => {},
                reload: async () => {},
                list: async () => {
                    throw new Error("list RPC crashed");
                },
            },
        },
    };
    const r1 = await recoverServer({ session: failingListSession, serverName: "workiq", timeoutMs: 80, pollIntervalMs: 25 });
    assert.equal(r1.status, "failed");
    assert.equal(r1.reason, "mcp_list_failed");

    const r2 = await reloadAll({ session: failingListSession, timeoutMs: 80, pollIntervalMs: 25 });
    assert.equal(r2.status, "failed");
    assert.equal(r2.reason, "mcp_list_failed");

    const unsupportedListSession = {
        rpc: {
            mcp: {
                restartServer: async () => {},
                reload: async () => {},
                list: async () => {
                    throw Object.assign(new Error("Method not found"), { code: -32601 });
                },
            },
        },
    };
    const r3 = await recoverServer({ session: unsupportedListSession, serverName: "workiq", timeoutMs: 1000, pollIntervalMs: 50 });
    assert.equal(r3.status, "reloaded");
    assert.equal(r3.polls, 1);

    const r4 = await reloadAll({ session: unsupportedListSession, timeoutMs: 1000, pollIntervalMs: 50 });
    assert.equal(r4.status, "reloaded");
    assert.equal(r4.polls, 1);
});

test("recoverServer does not fire redundant restartServer while server is pending after unlatch", async () => {
    let restartCalls = 0;
    let authChanged = false;
    let pendingPolls = 0;
    const session = {
        rpc: {
            mcp: {
                restartServer: async () => {
                    restartCalls += 1;
                },
                list: async () => {
                    if (!authChanged) return { servers: [{ name: "workiq", status: "needs-auth" }] };
                    pendingPolls += 1;
                    return { servers: [{ name: "workiq", status: pendingPolls >= 5 ? "connected" : "pending" }] };
                },
                oauth: {
                    probe: async () => ({ status: "authenticated", httpResponse: { status: 200 } }),
                    authenticationStateChanged: async () => {
                        authChanged = true;
                    },
                },
            },
        },
    };
    const res = await recoverServer({
        session,
        serverName: "workiq",
        timeoutMs: 1500,
        pollIntervalMs: 25,
        probeIntervalMs: 25,
    });
    assert.equal(res.status, "connected");
    assert.equal(res.unlatched, true);
    assert.equal(restartCalls, 1);
});

test("reloadAll polls active servers, ignores disabled servers, and unlatches authenticated remote server", async () => {
    let authChanged = 0;
    let pollNum = 0;
    const session = {
        rpc: {
            mcp: {
                reload: async () => {},
                list: async () => {
                    pollNum += 1;
                    return {
                        servers: [
                            { name: "disabled-srv", status: "disabled" },
                            {
                                name: "workiq",
                                url: "https://example.invalid/mcp",
                                status: authChanged > 0 && pollNum >= 2 ? "connected" : "needs-auth",
                            },
                        ],
                    };
                },
                oauth: {
                    probe: async () => ({ status: "authenticated", httpResponse: { status: 200 } }),
                    authenticationStateChanged: async () => {
                        authChanged += 1;
                    },
                },
            },
        },
    };

    const res = await reloadAll({
        session,
        timeoutMs: 1000,
        pollIntervalMs: 20,
        probeIntervalMs: 20,
    });
    assert.equal(res.status, "connected");
    assert.deepEqual(res.unlatchedServers, ["workiq"]);
});

test("config validation, env overrides, and schedule window", (t) => {
    const dir = makeTempDir(t);
    const cfgPath = path.join(dir, "mcp-self-heal-config.json");
    fs.writeFileSync(
        cfgPath,
        JSON.stringify({
            schemaVersion: 1,
            keepalive: {
                enabled: true,
                servers: ["workiq"],
                intervalMinutes: 45,
                schedule: { workingDays: [1, 2, 3, 4, 5], start: "08:30", end: "18:30", timezone: "UTC" },
            },
        }),
        { mode: 0o600 },
    );

    const loaded = loadRuntimeConfig({ configPath: cfgPath, env: {} });
    assert.equal(loaded.keepalive.enabled, true);
    assert.deepEqual(loaded.keepalive.servers, ["workiq"]);
    assert.equal(loaded.keepalive.intervalMinutes, 45);

    const overridden = loadRuntimeConfig({
        configPath: cfgPath,
        env: {
            MCP_SELF_HEAL_KEEPALIVE_SERVERS: "workiq,custom",
            MCP_SELF_HEAL_KEEPALIVE_INTERVAL_MINUTES: "30",
            MCP_SELF_HEAL_KEEPALIVE_SCHEDULE: "always",
        },
    });
    assert.deepEqual(overridden.keepalive.servers, ["workiq", "custom"]);
    assert.equal(overridden.keepalive.intervalMinutes, 30);
    assert.equal(overridden.keepalive.schedule, null);

    assert.equal(validateConfig({ schemaVersion: 2 }).valid, false);
    assert.equal(validateConfig({ schemaVersion: 1, keepalive: { enabled: true, servers: [] } }).valid, false);
    assert.equal(
        validateConfig({
            schemaVersion: 1,
            keepalive: { enabled: true, servers: ["workiq"], schedule: { workingDays: [1], start: "18:00", end: "08:00" } },
        }).valid,
        false,
    );

    const sched = createScheduleChecker({ workingDays: [1, 2, 3, 4, 5], start: "08:30", end: "18:30", timezone: "UTC" });
    // Thursday 2026-12-17 10:00 UTC (inside) vs 20:00 UTC (outside) vs Saturday 2026-12-19 10:00 UTC (outside)
    assert.equal(sched.isOpen(Date.parse("2026-12-17T10:00:00Z")), true);
    assert.equal(sched.isOpen(Date.parse("2026-12-17T20:00:00Z")), false);
    assert.equal(sched.isOpen(Date.parse("2026-12-19T10:00:00Z")), false);
});

test("idle keepalive skips busy/off-hours sessions, recovers when idle, unrefs timers, and stops on shutdown", async () => {
    const timersCreated = [];
    const fakeTimers = {
        setTimeout(fn, ms) {
            const handle = { fn, ms, cleared: false, unrefCalled: false, unref() { this.unrefCalled = true; } };
            timersCreated.push(handle);
            return handle;
        },
        clearTimeout(h) {
            if (h) h.cleared = true;
        },
    };

    let processing = true;
    let needsCompute = false;
    let serverStatus = "needs-auth";
    let probeStatus = "needs-auth";
    let shutdownCb = null;
    const recovered = [];

    const session = {
        on(evt, cb) {
            if (evt === "session.shutdown") shutdownCb = cb;
            return () => {};
        },
        rpc: {
            metadata: {
                isProcessing: async () => ({ processing }),
                activity: async () => ({ abortable: false, hasActiveWork: false, needsCompute }),
            },
            mcp: {
                list: async () => ({ servers: [{ name: "workiq", status: serverStatus }] }),
                oauth: {
                    probe: async () => ({ status: probeStatus, httpResponse: { status: 401 } }),
                },
            },
        },
    };

    let now = Date.parse("2026-12-17T10:00:00Z"); // Thursday inside working hours
    const config = validateConfig({
        schemaVersion: 1,
        keepalive: {
            enabled: true,
            servers: ["workiq"],
            intervalMinutes: 45,
            busyRetryMs: 60000,
            schedule: { workingDays: [1, 2, 3, 4, 5], start: "08:30", end: "18:30", timezone: "UTC" },
        },
    }).config;

    const ka = startKeepalive({
        session,
        config,
        clock: () => now,
        timers: fakeTimers,
        log: () => {},
        recover: async ({ serverName }) => {
            recovered.push(serverName);
            serverStatus = "connected";
            probeStatus = "authenticated";
            return { status: "connected", message: "ok" };
        },
    });

    assert.equal(timersCreated.length, 1);
    assert.equal(timersCreated[0].unrefCalled, true);

    // 1. Busy session skips and schedules busyRetryMs.
    const busyRes = await ka.runOnce();
    assert.equal(busyRes.skipped, "busy");
    assert.equal(recovered.length, 0);

    // 2. Off-hours skips even when idle.
    processing = false;
    now = Date.parse("2026-12-17T21:00:00Z");
    const offRes = await ka.runOnce();
    assert.equal(offRes.skipped, "outside_schedule");
    assert.equal(recovered.length, 0);

    // 3. Inside working hours & idle: recovers unhealthy server.
    now = Date.parse("2026-12-17T11:00:00Z");
    const recRes = await ka.runOnce();
    assert.equal(recRes.ok, true);
    assert.deepEqual(recovered, ["workiq"]);

    // 4. Subsequent idle check when healthy does not recover again.
    const healthyRes = await ka.runOnce();
    assert.equal(healthyRes.ok, true);
    assert.equal(healthyRes.results[0].action, "healthy");
    assert.deepEqual(recovered, ["workiq"]);

    // 5. Shutdown stops timer cleanly.
    shutdownCb();
    assert.equal(ka.status().stopped, true);
    assert.equal(timersCreated.at(-1).cleared, true);
    assert.equal((await ka.runOnce()).skipped, "stopped");

    // 6. Missing metadata reports not idle.
    assert.equal(await isSessionIdle({ rpc: {} }), false);
});

test("installs extension + lib into a session with optional config, validation, keep/replace, and rollback", (t) => {
    const home = makeTempDir(t);
    const id = randomUUID();
    const owner = path.join(home, "session-state", id);
    fs.mkdirSync(owner, { recursive: true, mode: 0o700 });

    const exampleCfg = path.join(pkgRoot, "mcp-self-heal-config.example.json");
    const dry = install({ home, session: id, config: exampleCfg, dryRun: true });
    assert.equal(dry.manifest.targetScope, "session");
    assert.equal(dry.config, "copy");
    assert.equal(fs.existsSync(path.join(owner, "extensions")), false);

    // Rejects invalid config before copying anything.
    const badCfg = path.join(home, "bad.json");
    fs.writeFileSync(badCfg, JSON.stringify({ schemaVersion: 99 }));
    assert.throws(() => install({ home, session: id, config: badCfg }), /invalid-config/);
    assert.equal(fs.existsSync(path.join(owner, "extensions")), false);

    // Full install copies extension.mjs + lib/*.mjs + validated config.
    const report = install({ home, session: id, config: exampleCfg });
    const live = path.join(owner, "extensions", "mcp-self-heal");
    const installedCfg = path.join(owner, "files", "mcp-self-heal-config.json");
    assert.equal(report.target, live);
    assert.equal(report.config, "copy");
    assert.deepEqual(fs.readdirSync(live).sort(), ["extension.mjs", "install-manifest.json", "lib"]);
    assert.deepEqual(fs.readdirSync(path.join(live, "lib")).sort(), [
        "config.mjs",
        "keepalive.mjs",
        "recovery.mjs",
        "sdk.mjs",
    ]);
    assert.equal(fs.existsSync(installedCfg), true);
    if (typeof process.getuid === "function") {
        assert.equal(fs.statSync(installedCfg).mode & 0o777, 0o600);
    }

    // Reinstall without --replace-config preserves existing config.
    const customCfg = path.join(home, "custom.json");
    fs.writeFileSync(
        customCfg,
        JSON.stringify({ schemaVersion: 1, keepalive: { enabled: true, servers: ["other"], intervalMinutes: 30 } }),
    );
    const keepReport = install({ home, session: id, config: customCfg });
    assert.equal(keepReport.config, "keep");
    assert.deepEqual(JSON.parse(fs.readFileSync(installedCfg, "utf8")).keepalive.servers, ["workiq"]);

    // Failed config publish restores previous code & config pair.
    fs.writeFileSync(path.join(live, "marker"), "v-prev");
    assert.throws(
        () =>
            install(
                { home, session: id, config: customCfg, replaceConfig: true },
                {
                    beforeConfig() {
                        throw new Error("cfg-publish-fail");
                    },
                },
            ),
        /cfg-publish-fail/,
    );
    assert.equal(fs.readFileSync(path.join(live, "marker"), "utf8"), "v-prev");
    assert.deepEqual(JSON.parse(fs.readFileSync(installedCfg, "utf8")).keepalive.servers, ["workiq"]);

    // Successful --replace-config updates config and keeps a backup.
    const replaceReport = install({ home, session: id, config: customCfg, replaceConfig: true });
    assert.equal(replaceReport.config, "replace");
    assert.deepEqual(JSON.parse(fs.readFileSync(installedCfg, "utf8")).keepalive.servers, ["other"]);
    assert.ok(fs.readdirSync(path.join(owner, "files")).some((n) => n.startsWith("mcp-self-heal-config.json.bak-")));
});

test("installs into user extensions directory and preserves existing config across code upgrade", (t) => {
    const home = makeTempDir(t);
    const exampleCfg = path.join(pkgRoot, "mcp-self-heal-config.example.json");
    const first = install({ home, user: true, config: exampleCfg });
    const live = path.join(home, "extensions", "mcp-self-heal");
    assert.equal(first.target, live);
    assert.equal(first.config, "copy");
    assert.equal(fs.existsSync(path.join(live, "mcp-self-heal-config.json")), true);

    // Upgrade without --config preserves mcp-self-heal-config.json across the directory swap.
    const second = install({ home, user: true });
    assert.equal(second.config, "keep");
    assert.equal(fs.existsSync(path.join(live, "mcp-self-heal-config.json")), true);
    assert.deepEqual(
        JSON.parse(fs.readFileSync(path.join(live, "mcp-self-heal-config.json"), "utf8")).keepalive.servers,
        ["workiq"],
    );
});

test("validates target arguments, rejects unsafe directories, and recovers interrupted backup", (t) => {
    const home = makeTempDir(t);
    const id = randomUUID();
    assert.throws(() => install({ home }), /invalid-target/);
    assert.throws(() => install({ home, session: id, user: true }), /invalid-target/);
    assert.throws(() => install({ home, user: true, replaceConfig: true }), /missing-config-input/);
    assert.throws(() => install({ home, session: "not-a-uuid" }), /invalid-session/);
    assert.throws(() => install({ home, session: id }), /missing-session/);
    assert.throws(() => install({ home: path.join(home, "missing"), user: true }), /missing-copilot-home/);

    const live = path.join(home, "extensions", "mcp-self-heal");
    install({ home, user: true });
    fs.writeFileSync(path.join(live, "marker"), "v1");

    assert.throws(
        () =>
            install(
                { home, user: true },
                {
                    beforeSwap() {
                        throw new Error("swap-boom");
                    },
                },
            ),
        /swap-boom/,
    );
    assert.equal(fs.readFileSync(path.join(live, "marker"), "utf8"), "v1");

    const ext = path.join(home, "extensions");
    fs.renameSync(live, path.join(ext, ".mcp-self-heal.backup-42"));
    fs.mkdirSync(path.join(ext, ".mcp-self-heal.staging-42"));

    const report = install({ home, user: true });
    assert.equal(report.restored, true);
    assert.deepEqual(fs.readdirSync(ext), ["mcp-self-heal"]);
    assert.equal(fs.existsSync(path.join(live, "marker")), false);
});
