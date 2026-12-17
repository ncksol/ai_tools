import { loadSdk } from "./lib/sdk.mjs";
import { loadRuntimeConfig, resolveConfigPath } from "./lib/config.mjs";
import { runMcpReload } from "./lib/recovery.mjs";
import { startKeepalive } from "./lib/keepalive.mjs";

const log = (msg) => console.error(msg);

let activeLocks = 0;
let lockTail = Promise.resolve();

function isLocked() {
    return activeLocks > 0;
}

function withLock(fn) {
    activeLocks += 1;
    const run = lockTail.then(fn, fn);
    lockTail = run.then(
        () => {},
        () => {},
    );
    return run.finally(() => {
        activeLocks -= 1;
    });
}

const configPath = resolveConfigPath(import.meta.url);
const config = loadRuntimeConfig({ configPath, env: process.env, log });
const { joinSession } = await loadSdk();

const session = await joinSession({
    tools: {
        definitions: [
            {
                name: "mcp_reload",
                description:
                    "Reconnect and reload MCP servers for the current session (optionally targeting a specific serverName), wait for async OAuth/reconnect settlement, clear latched auth state when a valid token is already persisted, and return structured connection status.",
                parameters: {
                    type: "object",
                    properties: {
                        serverName: {
                            type: "string",
                            description:
                                'Optional MCP server name to target (for example "workiq"). Uses targeted restartServer when available, otherwise falls back to session-wide reload.',
                        },
                        timeoutMs: {
                            type: "integer",
                            minimum: 1000,
                            maximum: 30000,
                            description:
                                "Optional maximum time in milliseconds to wait for reconnection settlement (default 12000, clamped to 1000..30000).",
                        },
                        pollIntervalMs: {
                            type: "integer",
                            minimum: 100,
                            maximum: 5000,
                            description:
                                "Optional polling interval in milliseconds while waiting for reconnection (default 500, clamped to 100..5000).",
                        },
                    },
                },
                handler: async (args) => {
                    try {
                        const result = await withLock(() => runMcpReload({ session, args }));
                        return JSON.stringify(result);
                    } catch (err) {
                        return {
                            textResultForLlm: String(err),
                            resultType: "failure",
                        };
                    }
                },
            },
        ],
    },
});

const keepalive = startKeepalive({
    session,
    config,
    isLocked,
    withLock,
    log,
});

for (const sig of ["SIGTERM", "SIGINT"]) {
    process.once(sig, () => {
        try {
            keepalive.stop();
        } finally {
            process.kill(process.pid, sig);
        }
    });
}

