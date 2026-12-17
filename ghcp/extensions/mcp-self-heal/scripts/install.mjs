import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const NAME = "mcp-self-heal";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILES = ["extension.mjs"];
const src = fileURLToPath(new URL("../", import.meta.url));

function digest(filePath) {
    return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function isSafeDir(stat) {
    if (!stat.isDirectory()) return false;
    if (typeof process.getuid !== "function") return true;
    return stat.uid === process.getuid() && (stat.mode & 0o022) === 0;
}

function git(args) {
    try {
        return execFileSync("git", args, {
            cwd: src,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
        }).trim();
    } catch (err) {
        if (err.code === "ENOENT" || err.status === 128) return null;
        throw err;
    }
}

export function install(
    {
        home = process.env.COPILOT_HOME ?? path.join(os.homedir(), ".copilot"),
        session,
        user = false,
        dryRun = false,
    } = {},
    hooks = {},
) {
    const hasSession = session !== undefined && session !== "";
    if (hasSession === Boolean(user)) {
        throw new Error("invalid-target: specify either --session <uuid> or --user");
    }

    let ext;
    let checkDirs;
    let targetScope;

    if (hasSession) {
        if (!UUID_RE.test(session)) throw new Error("invalid-session");
        const owner = path.join(home, "session-state", session);
        const ownerStat = fs.lstatSync(owner, { throwIfNoEntry: false });
        if (!ownerStat?.isDirectory()) throw new Error("missing-session");
        ext = path.join(owner, "extensions");
        checkDirs = [owner, ext];
        targetScope = "session";
    } else {
        const homeStat = fs.statSync(home, { throwIfNoEntry: false });
        if (!homeStat?.isDirectory()) throw new Error("missing-copilot-home");
        ext = path.join(home, "extensions");
        checkDirs = [ext];
        targetScope = "user";
    }

    const live = path.join(ext, NAME);
    for (const dir of [...checkDirs, live]) {
        const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
        if (stat && !isSafeDir(stat)) throw new Error("unsafe-directory");
    }

    let restored = false;
    if (!dryRun) {
        fs.mkdirSync(ext, { recursive: true, mode: 0o700 });
        const backups = fs.readdirSync(ext).filter((n) => /^\.mcp-self-heal\.backup-\d+$/.test(n));
        if (!fs.existsSync(live) && backups.length > 1) {
            throw new Error("multiple-backups-operator-selection-required");
        }
        if (!fs.existsSync(live) && backups.length === 1) {
            const backupPath = path.join(ext, backups[0]);
            if (!isSafeDir(fs.lstatSync(backupPath))) throw new Error("unsafe-backup");
            fs.renameSync(backupPath, live);
            restored = true;
        }
    }

    const { version } = JSON.parse(fs.readFileSync(path.join(src, "package.json"), "utf8"));
    const sourceCommit = git(["rev-parse", "HEAD"]);
    const status = git(["status", "--porcelain"]);
    const manifest = {
        name: NAME,
        version,
        targetScope,
        sourceCommit,
        sourceDirty: status === null ? null : Boolean(status),
        installedAt: new Date().toISOString(),
        files: {},
    };

    for (const rel of FILES) {
        const abs = path.join(src, rel);
        if (fs.lstatSync(abs).isSymbolicLink()) throw new Error("symlink-source");
        manifest.files[rel] = digest(abs);
    }

    const report = {
        target: live,
        manifest,
        reload: "Run extensions_reload({}) in the target session, or restart the session.",
        ...(restored ? { restored } : {}),
    };
    if (dryRun) return report;

    for (const entry of fs.readdirSync(ext).filter((n) => /^\.mcp-self-heal\.(backup|staging)-\d+$/.test(n))) {
        const leftover = path.join(ext, entry);
        if (!fs.lstatSync(leftover).isDirectory()) throw new Error("unsafe-leftover");
        fs.rmSync(leftover, { recursive: true });
    }

    const stage = path.join(ext, `.${NAME}.staging-${process.pid}`);
    const backup = path.join(ext, `.${NAME}.backup-${process.pid}`);
    fs.mkdirSync(stage, { mode: 0o700 });
    let moved = false;

    try {
        for (const rel of FILES) {
            const dest = path.join(stage, rel);
            fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
            fs.copyFileSync(path.join(src, rel), dest);
            if (digest(dest) !== manifest.files[rel]) throw new Error("copy-checksum");
        }
        fs.writeFileSync(path.join(stage, "install-manifest.json"), JSON.stringify(manifest, null, 2) + "\n", {
            mode: 0o600,
        });

        if (fs.existsSync(live)) {
            fs.renameSync(live, backup);
            moved = true;
        }
        try {
            hooks.beforeSwap?.();
            fs.renameSync(stage, live);
        } catch (err) {
            if (moved) fs.renameSync(backup, live);
            throw err;
        }
        if (moved) fs.rmSync(backup, { recursive: true });
    } finally {
        if (fs.existsSync(stage)) fs.rmSync(stage, { recursive: true });
    }

    return report;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
    const { values } = parseArgs({
        options: {
            session: { type: "string" },
            user: { type: "boolean", default: false },
            "copilot-home": { type: "string" },
            "dry-run": { type: "boolean", default: false },
        },
    });
    const report = install({
        home: values["copilot-home"],
        session: values.session,
        user: values.user,
        dryRun: values["dry-run"],
    });
    console.log(JSON.stringify(report, null, 2));
}
