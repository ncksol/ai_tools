import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { install } from "../scripts/install.mjs";

const pkgRoot = fileURLToPath(new URL("../", import.meta.url));

function makeTempDir(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-self-heal-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function runExtensionWithStub(t, reloadImplSource) {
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
export let reloadCalls = 0;
export async function joinSession(config) {
    capturedConfig = config;
    return {
        rpc: {
            mcp: {
                reload: async () => {
                    reloadCalls += 1;
                    return (${reloadImplSource})();
                },
            },
        },
    };
}
`,
    );
    fs.copyFileSync(path.join(pkgRoot, "extension.mjs"), path.join(dir, "extension.mjs"));
    const runner = path.join(dir, "run.mjs");
    fs.writeFileSync(
        runner,
        `import "./extension.mjs";
import { capturedConfig, reloadCalls } from "@microsoft/copilot-sdk/extension";
const defs = capturedConfig.tools.definitions;
const tool = defs[0];
const result = await tool.handler();
console.log(JSON.stringify({
    count: defs.length,
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    reloadCalls,
    result,
}));
`,
    );
    const stdout = execFileSync(process.execPath, [runner], { encoding: "utf8" });
    return JSON.parse(stdout);
}

test("registers mcp_reload and reloads MCP servers on call", (t) => {
    const out = runExtensionWithStub(t, "async () => undefined");
    assert.equal(out.count, 1);
    assert.equal(out.name, "mcp_reload");
    assert.match(out.description, /reload MCP servers/i);
    assert.deepEqual(out.parameters, { type: "object", properties: {} });
    assert.equal(out.reloadCalls, 1);
    assert.equal(out.result, "MCP servers reloaded");
});

test("returns structured failure when session.rpc.mcp.reload rejects", (t) => {
    const out = runExtensionWithStub(t, 'async () => { throw new Error("rpc unavailable"); }');
    assert.equal(out.reloadCalls, 1);
    assert.deepEqual(out.result, {
        textResultForLlm: "Error: rpc unavailable",
        resultType: "failure",
    });
});

test("installs into a single session and writes a verified manifest", (t) => {
    const home = makeTempDir(t);
    const id = randomUUID();
    const owner = path.join(home, "session-state", id);
    fs.mkdirSync(owner, { recursive: true, mode: 0o700 });

    const dry = install({ home, session: id, dryRun: true });
    assert.equal(dry.manifest.targetScope, "session");
    assert.equal(fs.existsSync(path.join(owner, "extensions")), false);

    const report = install({ home, session: id });
    const live = path.join(owner, "extensions", "mcp-self-heal");
    assert.equal(report.target, live);
    assert.deepEqual(fs.readdirSync(live).sort(), ["extension.mjs", "install-manifest.json"]);
    assert.equal(
        fs.readFileSync(path.join(live, "extension.mjs"), "utf8"),
        fs.readFileSync(path.join(pkgRoot, "extension.mjs"), "utf8"),
    );
    const manifest = JSON.parse(fs.readFileSync(path.join(live, "install-manifest.json"), "utf8"));
    assert.equal(manifest.name, "mcp-self-heal");
    assert.equal(manifest.targetScope, "session");
    assert.ok(manifest.files["extension.mjs"]);
});

test("installs into the user extensions directory", (t) => {
    const home = makeTempDir(t);
    const report = install({ home, user: true });
    const live = path.join(home, "extensions", "mcp-self-heal");
    assert.equal(report.target, live);
    assert.equal(report.manifest.targetScope, "user");
    assert.deepEqual(fs.readdirSync(live).sort(), ["extension.mjs", "install-manifest.json"]);
});

test("validates target arguments and rejects missing or unsafe directories", (t) => {
    const home = makeTempDir(t);
    const id = randomUUID();
    assert.throws(() => install({ home }), /invalid-target/);
    assert.throws(() => install({ home, session: id, user: true }), /invalid-target/);
    assert.throws(() => install({ home, session: "not-a-uuid" }), /invalid-session/);
    assert.throws(() => install({ home, session: id }), /missing-session/);
    assert.throws(() => install({ home: path.join(home, "missing"), user: true }), /missing-copilot-home/);

    const real = path.join(home, "real-ext");
    fs.mkdirSync(real, { mode: 0o700 });
    fs.symlinkSync(real, path.join(home, "extensions"));
    assert.throws(() => install({ home, user: true }), /unsafe-directory/);
});

test("rolls back a failed swap and recovers an interrupted backup", (t) => {
    const home = makeTempDir(t);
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
