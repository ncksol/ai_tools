import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { UUID_RE, validateConfig } from "../lib/config.mjs";

const NAME = "mcp-self-heal";
const CONFIG_NAME = "mcp-self-heal-config.json";
const src = fileURLToPath(new URL("../", import.meta.url));

function digest(filePath) {
    return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function isSafeDir(stat) {
    if (!stat.isDirectory()) return false;
    if (typeof process.getuid !== "function") return true;
    return stat.uid === process.getuid() && (stat.mode & 0o022) === 0;
}

function isSafeConfigFile(stat) {
    if (!stat.isFile()) return false;
    if (typeof process.getuid !== "function") return true;
    return stat.uid === process.getuid() && (stat.mode & 0o022) === 0;
}

function listFiles(relDir) {
    const absDir = path.join(src, relDir);
    return fs
        .readdirSync(absDir, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name))
        .flatMap((entry) => {
            if (entry.isSymbolicLink()) throw new Error("symlink-source");
            const rel = path.join(relDir, entry.name);
            return entry.isDirectory() ? listFiles(rel) : [rel];
        });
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
        config,
        replaceConfig = false,
        dryRun = false,
    } = {},
    hooks = {},
) {
    const hasSession = session !== undefined && session !== "";
    if (hasSession === Boolean(user)) {
        throw new Error("invalid-target: specify either --session <uuid> or --user");
    }
    if (replaceConfig && !config) {
        throw new Error("missing-config-input");
    }

    let ext;
    let checkDirs;
    let targetScope;
    let cfgPath;
    let cfgDir;

    if (hasSession) {
        if (!UUID_RE.test(session)) throw new Error("invalid-session");
        const owner = path.join(home, "session-state", session);
        const ownerStat = fs.lstatSync(owner, { throwIfNoEntry: false });
        if (!ownerStat?.isDirectory()) throw new Error("missing-session");
        ext = path.join(owner, "extensions");
        cfgDir = path.join(owner, "files");
        cfgPath = path.join(cfgDir, CONFIG_NAME);
        checkDirs = [owner, ext, cfgDir];
        targetScope = "session";
    } else {
        const homeStat = fs.statSync(home, { throwIfNoEntry: false });
        if (!homeStat?.isDirectory()) throw new Error("missing-copilot-home");
        ext = path.join(home, "extensions");
        cfgDir = path.join(ext, NAME);
        cfgPath = path.join(cfgDir, CONFIG_NAME);
        checkDirs = [ext];
        targetScope = "user";
    }

    const live = path.join(ext, NAME);
    for (const dir of [...checkDirs, live]) {
        const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
        if (stat && !isSafeDir(stat)) throw new Error("unsafe-directory");
    }

    let restored = false;
    if (!dryRun && fs.existsSync(ext)) {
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

    const existingCfg = fs.lstatSync(cfgPath, { throwIfNoEntry: false });
    if (existingCfg && !isSafeConfigFile(existingCfg)) {
        throw new Error("unsafe-config");
    }
    const configAction = config
        ? existingCfg
            ? replaceConfig
                ? "replace"
                : "keep"
            : "copy"
        : existingCfg
          ? "keep"
          : "unconfigured";

    let configBytes = null;
    if (configAction === "copy" || configAction === "replace") {
        configBytes = fs.readFileSync(config);
        let parsed;
        try {
            parsed = JSON.parse(configBytes.toString("utf8"));
        } catch {
            throw new Error("invalid-config:invalid-json");
        }
        const checked = validateConfig(parsed);
        if (!checked.valid) {
            throw new Error(`invalid-config:${checked.error}`);
        }
    }

    const files = ["extension.mjs", ...listFiles("lib")];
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

    for (const rel of files) {
        const abs = path.join(src, rel);
        if (fs.lstatSync(abs).isSymbolicLink()) throw new Error("symlink-source");
        manifest.files[rel] = digest(abs);
    }

    const report = {
        target: live,
        manifest,
        config: configAction,
        ...(configAction !== "unconfigured" ? { configPath: cfgPath } : {}),
        reload: "Run extensions_reload({}) in the target session, or restart the session.",
        ...(restored ? { restored } : {}),
    };
    if (dryRun) return report;

    fs.mkdirSync(ext, { recursive: true, mode: 0o700 });
    for (const entry of fs.readdirSync(ext).filter((n) => /^\.mcp-self-heal\.(backup|staging)-\d+$/.test(n))) {
        const leftover = path.join(ext, entry);
        if (!fs.lstatSync(leftover).isDirectory()) throw new Error("unsafe-leftover");
        fs.rmSync(leftover, { recursive: true });
    }

    const stage = path.join(ext, `.${NAME}.staging-${process.pid}`);
    const backup = path.join(ext, `.${NAME}.backup-${process.pid}`);
    const nextCfg = targetScope === "session" ? `${cfgPath}.new-${process.pid}` : null;
    fs.mkdirSync(stage, { mode: 0o700 });
    let moved = false;

    try {
        for (const rel of files) {
            const dest = path.join(stage, rel);
            fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
            fs.copyFileSync(path.join(src, rel), dest);
            if (digest(dest) !== manifest.files[rel]) throw new Error("copy-checksum");
        }
        fs.writeFileSync(path.join(stage, "install-manifest.json"), JSON.stringify(manifest, null, 2) + "\n", {
            mode: 0o600,
        });

        // For user installs, config lives inside live/, so stage the kept or new config inside stage/.
        if (targetScope === "user") {
            if (configAction === "keep" && existingCfg) {
                fs.copyFileSync(cfgPath, path.join(stage, CONFIG_NAME));
                fs.chmodSync(path.join(stage, CONFIG_NAME), 0o600);
            } else if (configBytes) {
                if (configAction === "replace" && existingCfg) {
                    fs.copyFileSync(cfgPath, path.join(stage, `${CONFIG_NAME}.bak-${Date.now()}`));
                }
                fs.writeFileSync(path.join(stage, CONFIG_NAME), configBytes, { mode: 0o600 });
            }
        } else if (configBytes && nextCfg) {
            fs.mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
            fs.writeFileSync(nextCfg, configBytes, { mode: 0o600, flag: "wx" });
            if (configAction === "replace") {
                fs.copyFileSync(cfgPath, `${cfgPath}.bak-${Date.now()}`, fs.constants.COPYFILE_EXCL);
            }
        }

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

        if (targetScope === "session" && configBytes && nextCfg) {
            try {
                hooks.beforeConfig?.();
                if (configAction === "replace") {
                    fs.renameSync(nextCfg, cfgPath);
                } else {
                    fs.linkSync(nextCfg, cfgPath);
                    fs.unlinkSync(nextCfg);
                }
            } catch (err) {
                fs.renameSync(live, stage);
                if (moved) fs.renameSync(backup, live);
                throw err;
            }
        }

        if (moved) fs.rmSync(backup, { recursive: true });
    } finally {
        if (fs.existsSync(stage)) fs.rmSync(stage, { recursive: true });
        if (nextCfg) fs.rmSync(nextCfg, { force: true });
    }

    return report;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
    const { values } = parseArgs({
        options: {
            session: { type: "string" },
            user: { type: "boolean", default: false },
            config: { type: "string" },
            "replace-config": { type: "boolean", default: false },
            "copilot-home": { type: "string" },
            "dry-run": { type: "boolean", default: false },
        },
    });
    const report = install({
        home: values["copilot-home"],
        session: values.session,
        user: values.user,
        config: values.config,
        replaceConfig: values["replace-config"],
        dryRun: values["dry-run"],
    });
    console.log(JSON.stringify(report, null, 2));
}
