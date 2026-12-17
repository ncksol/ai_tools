import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const DEFAULT_TIMEOUT_MS = 12000;
export const MIN_TIMEOUT_MS = 1000;
export const MAX_TIMEOUT_MS = 30000;

export const DEFAULT_POLL_INTERVAL_MS = 500;
export const MIN_POLL_INTERVAL_MS = 100;
export const MAX_POLL_INTERVAL_MS = 5000;

export const DEFAULT_INTERVAL_MINUTES = 45;
export const MIN_INTERVAL_MINUTES = 5;
export const MAX_INTERVAL_MINUTES = 240;

export const DEFAULT_BUSY_RETRY_MS = 60000;
export const MIN_BUSY_RETRY_MS = 1000;
export const MAX_BUSY_RETRY_MS = 600000;

export const DEFAULT_SCHEDULE = Object.freeze({
    workingDays: [1, 2, 3, 4, 5],
    start: "08:30",
    end: "18:30",
    timezone: null,
});

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function defaultConfig() {
    return {
        schemaVersion: 1,
        keepalive: {
            enabled: false,
            servers: [],
            intervalMinutes: DEFAULT_INTERVAL_MINUTES,
            timeoutMs: DEFAULT_TIMEOUT_MS,
            pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
            busyRetryMs: DEFAULT_BUSY_RETRY_MS,
            schedule: { ...DEFAULT_SCHEDULE, workingDays: [...DEFAULT_SCHEDULE.workingDays] },
        },
    };
}

function validateSchedule(raw) {
    if (raw === null) return { valid: true, schedule: null };
    if (raw === undefined) {
        return {
            valid: true,
            schedule: { ...DEFAULT_SCHEDULE, workingDays: [...DEFAULT_SCHEDULE.workingDays] },
        };
    }
    if (typeof raw !== "object" || Array.isArray(raw)) {
        return { valid: false, error: "keepalive.schedule must be an object or null" };
    }

    const workingDays = raw.workingDays ?? DEFAULT_SCHEDULE.workingDays;
    if (
        !Array.isArray(workingDays) ||
        workingDays.length === 0 ||
        workingDays.some((d) => !Number.isInteger(d) || d < 1 || d > 7)
    ) {
        return { valid: false, error: "keepalive.schedule.workingDays must be a non-empty array of integers 1..7" };
    }

    const start = raw.start ?? DEFAULT_SCHEDULE.start;
    const end = raw.end ?? DEFAULT_SCHEDULE.end;
    if (typeof start !== "string" || !HHMM_RE.test(start)) {
        return { valid: false, error: "keepalive.schedule.start must be HH:MM (00:00..23:59)" };
    }
    if (typeof end !== "string" || !HHMM_RE.test(end)) {
        return { valid: false, error: "keepalive.schedule.end must be HH:MM (00:00..23:59)" };
    }
    if (start >= end) {
        return { valid: false, error: "keepalive.schedule.start must be earlier than end" };
    }

    const timezone = raw.timezone ?? null;
    if (timezone !== null) {
        if (typeof timezone !== "string" || timezone.trim() === "") {
            return { valid: false, error: "keepalive.schedule.timezone must be a non-empty IANA timezone string or null" };
        }
        try {
            new Intl.DateTimeFormat("en-GB", { timeZone: timezone });
        } catch {
            return { valid: false, error: `invalid timezone: ${timezone}` };
        }
    }

    return {
        valid: true,
        schedule: {
            workingDays: [...new Set(workingDays)].sort((a, b) => a - b),
            start,
            end,
            timezone,
        },
    };
}

export function validateConfig(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return { valid: false, error: "config must be a JSON object" };
    }
    if (raw.schemaVersion !== 1) {
        return { valid: false, error: "schemaVersion must be 1" };
    }

    const base = defaultConfig();
    if (raw.keepalive === undefined) {
        return { valid: true, config: base };
    }
    if (!raw.keepalive || typeof raw.keepalive !== "object" || Array.isArray(raw.keepalive)) {
        return { valid: false, error: "keepalive must be an object" };
    }

    const k = raw.keepalive;
    const enabled = k.enabled === undefined ? false : k.enabled;
    if (typeof enabled !== "boolean") {
        return { valid: false, error: "keepalive.enabled must be a boolean" };
    }

    const rawServers = k.servers === undefined ? [] : k.servers;
    if (!Array.isArray(rawServers) || rawServers.some((s) => typeof s !== "string" || s.trim() === "")) {
        return { valid: false, error: "keepalive.servers must be an array of non-empty server names" };
    }
    const servers = [...new Set(rawServers.map((s) => s.trim()))];
    if (enabled && servers.length === 0) {
        return { valid: false, error: "keepalive.servers must contain at least one server when keepalive is enabled" };
    }

    const intervalMinutes = k.intervalMinutes === undefined ? DEFAULT_INTERVAL_MINUTES : k.intervalMinutes;
    if (
        typeof intervalMinutes !== "number" ||
        !Number.isFinite(intervalMinutes) ||
        intervalMinutes < MIN_INTERVAL_MINUTES ||
        intervalMinutes > MAX_INTERVAL_MINUTES
    ) {
        return {
            valid: false,
            error: `keepalive.intervalMinutes must be between ${MIN_INTERVAL_MINUTES} and ${MAX_INTERVAL_MINUTES}`,
        };
    }

    const timeoutMs = k.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : k.timeoutMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
        return {
            valid: false,
            error: `keepalive.timeoutMs must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`,
        };
    }

    const pollIntervalMs = k.pollIntervalMs === undefined ? DEFAULT_POLL_INTERVAL_MS : k.pollIntervalMs;
    if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < MIN_POLL_INTERVAL_MS || pollIntervalMs > MAX_POLL_INTERVAL_MS) {
        return {
            valid: false,
            error: `keepalive.pollIntervalMs must be an integer between ${MIN_POLL_INTERVAL_MS} and ${MAX_POLL_INTERVAL_MS}`,
        };
    }

    const busyRetryMs = k.busyRetryMs === undefined ? DEFAULT_BUSY_RETRY_MS : k.busyRetryMs;
    if (!Number.isInteger(busyRetryMs) || busyRetryMs < MIN_BUSY_RETRY_MS || busyRetryMs > MAX_BUSY_RETRY_MS) {
        return {
            valid: false,
            error: `keepalive.busyRetryMs must be an integer between ${MIN_BUSY_RETRY_MS} and ${MAX_BUSY_RETRY_MS}`,
        };
    }

    const sched = validateSchedule(k.schedule);
    if (!sched.valid) return { valid: false, error: sched.error };

    return {
        valid: true,
        config: {
            schemaVersion: 1,
            keepalive: {
                enabled,
                servers,
                intervalMinutes,
                timeoutMs,
                pollIntervalMs,
                busyRetryMs,
                schedule: sched.schedule,
            },
        },
    };
}

export function resolveConfigPath(extensionUrl) {
    const extDir = path.dirname(fileURLToPath(extensionUrl));
    const parent = path.dirname(extDir);
    const owner = path.dirname(parent);
    if (
        path.basename(parent) === "extensions" &&
        UUID_RE.test(path.basename(owner)) &&
        path.basename(path.dirname(owner)) === "session-state"
    ) {
        return path.join(owner, "files", "mcp-self-heal-config.json");
    }
    return path.join(extDir, "mcp-self-heal-config.json");
}

function isSafeConfigFile(stat) {
    if (!stat.isFile()) return false;
    if (typeof process.getuid !== "function") return true;
    return stat.uid === process.getuid() && (stat.mode & 0o022) === 0;
}

function parseBoolEnv(value) {
    if (value === undefined || value === "") return undefined;
    const norm = String(value).trim().toLowerCase();
    if (norm === "1" || norm === "true" || norm === "yes") return true;
    if (norm === "0" || norm === "false" || norm === "no") return false;
    return undefined;
}

function parseScheduleEnv(value, baseSchedule) {
    const trimmed = String(value).trim();
    if (!trimmed) return baseSchedule;
    const lower = trimmed.toLowerCase();
    if (lower === "always" || lower === "none" || lower === "24/7") return null;

    // Supports "Mon-Fri 08:30-18:30" or "1,2,3,4,5 08:30-18:30" or "08:30-18:30"
    const parts = trimmed.split(/\s+/);
    let workingDays = baseSchedule?.workingDays ?? [...DEFAULT_SCHEDULE.workingDays];
    let rangeStr = parts[0];
    if (parts.length >= 2) {
        const daySpec = parts[0];
        rangeStr = parts[1];
        if (/^[A-Za-z]{3}-[A-Za-z]{3}$/.test(daySpec)) {
            const [d1, d2] = daySpec.split("-").map((d) => DAYS.findIndex((x) => x.toLowerCase() === d.toLowerCase()) + 1);
            if (d1 >= 1 && d2 >= 1 && d1 <= d2) {
                workingDays = [];
                for (let d = d1; d <= d2; d++) workingDays.push(d);
            }
        } else {
            const parsed = daySpec
                .split(",")
                .map((tok) => {
                    const n = Number(tok);
                    if (Number.isInteger(n) && n >= 1 && n <= 7) return n;
                    const idx = DAYS.findIndex((x) => x.toLowerCase() === tok.toLowerCase());
                    return idx >= 0 ? idx + 1 : NaN;
                })
                .filter((n) => Number.isInteger(n));
            if (parsed.length > 0) workingDays = parsed;
        }
    }

    const match = /^([0-2]\d:[0-5]\d)-([0-2]\d:[0-5]\d)$/.exec(rangeStr);
    if (!match) return undefined;
    return {
        workingDays,
        start: match[1],
        end: match[2],
        timezone: baseSchedule?.timezone ?? null,
    };
}

export function loadRuntimeConfig({ configPath, env = process.env, log = () => {} } = {}) {
    let config = defaultConfig();

    if (configPath) {
        const stat = fs.lstatSync(configPath, { throwIfNoEntry: false });
        if (stat) {
            if (!isSafeConfigFile(stat)) {
                log(`[mcp-self-heal] ignoring unsafe config file: ${configPath}`);
            } else {
                try {
                    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
                    const checked = validateConfig(parsed);
                    if (checked.valid) {
                        config = checked.config;
                    } else {
                        log(`[mcp-self-heal] invalid config file (${checked.error}); keepalive disabled`);
                    }
                } catch (err) {
                    log(`[mcp-self-heal] failed to read config file (${err.message}); keepalive disabled`);
                }
            }
        }
    }

    // Apply optional non-sensitive environment overrides.
    const next = structuredClone(config);
    let touched = false;

    const envServers = env?.MCP_SELF_HEAL_KEEPALIVE_SERVERS;
    if (typeof envServers === "string" && envServers.trim() !== "") {
        const list = [...new Set(envServers.split(",").map((s) => s.trim()).filter(Boolean))];
        if (list.length > 0) {
            next.keepalive.servers = list;
            if (env?.MCP_SELF_HEAL_KEEPALIVE_ENABLED === undefined) {
                next.keepalive.enabled = true;
            }
            touched = true;
        }
    }

    const envEnabled = parseBoolEnv(env?.MCP_SELF_HEAL_KEEPALIVE_ENABLED);
    if (envEnabled !== undefined) {
        next.keepalive.enabled = envEnabled;
        touched = true;
    }

    if (env?.MCP_SELF_HEAL_KEEPALIVE_INTERVAL_MINUTES !== undefined && env.MCP_SELF_HEAL_KEEPALIVE_INTERVAL_MINUTES !== "") {
        const n = Number(env.MCP_SELF_HEAL_KEEPALIVE_INTERVAL_MINUTES);
        if (Number.isFinite(n)) {
            next.keepalive.intervalMinutes = n;
            touched = true;
        }
    }

    if (env?.MCP_SELF_HEAL_KEEPALIVE_TIMEOUT_MS !== undefined && env.MCP_SELF_HEAL_KEEPALIVE_TIMEOUT_MS !== "") {
        const n = Number(env.MCP_SELF_HEAL_KEEPALIVE_TIMEOUT_MS);
        if (Number.isInteger(n)) {
            next.keepalive.timeoutMs = n;
            touched = true;
        }
    }

    if (env?.MCP_SELF_HEAL_KEEPALIVE_SCHEDULE !== undefined && env.MCP_SELF_HEAL_KEEPALIVE_SCHEDULE !== "") {
        const parsedSched = parseScheduleEnv(env.MCP_SELF_HEAL_KEEPALIVE_SCHEDULE, next.keepalive.schedule);
        if (parsedSched !== undefined) {
            next.keepalive.schedule = parsedSched;
            touched = true;
        } else {
            log("[mcp-self-heal] ignoring invalid MCP_SELF_HEAL_KEEPALIVE_SCHEDULE");
        }
    }

    if (env?.MCP_SELF_HEAL_KEEPALIVE_TIMEZONE !== undefined && env.MCP_SELF_HEAL_KEEPALIVE_TIMEZONE !== "") {
        if (next.keepalive.schedule) {
            next.keepalive.schedule.timezone = env.MCP_SELF_HEAL_KEEPALIVE_TIMEZONE.trim();
            touched = true;
        }
    }

    if (touched) {
        const checked = validateConfig(next);
        if (checked.valid) {
            config = checked.config;
        } else {
            log(`[mcp-self-heal] invalid environment override (${checked.error}); keeping file/default config`);
        }
    }

    return config;
}

export function createScheduleChecker(schedule) {
    if (!schedule) {
        return {
            isOpen: () => true,
            nextOpen: (nowMs) => nowMs,
        };
    }

    const fmt = new Intl.DateTimeFormat("en-GB", {
        ...(schedule.timezone ? { timeZone: schedule.timezone } : {}),
        hourCycle: "h23",
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
    });

    const isOpen = (nowMs) => {
        const parts = Object.fromEntries(fmt.formatToParts(nowMs).map((p) => [p.type, p.value]));
        const dayNum = DAYS.indexOf(parts.weekday) + 1;
        const hm = `${parts.hour}:${parts.minute}`;
        return schedule.workingDays.includes(dayNum) && hm >= schedule.start && hm < schedule.end;
    };

    const nextOpen = (nowMs) => {
        if (isOpen(nowMs)) return nowMs;
        const startMin = (Math.floor(nowMs / 60000) + 1) * 60000;
        const limit = nowMs + 16 * 86400000;
        for (let t = startMin; t < limit; t += 60000) {
            if (isOpen(t)) return t;
        }
        return nowMs + 3600000;
    };

    return { isOpen, nextOpen };
}
