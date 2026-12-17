# mcp-self-heal

A zero-dependency Copilot CLI / Copilot app session extension that exposes `mcp_reload` for targeted MCP OAuth recovery and an optional zero-LLM-token idle keepalive timer.

## Problem it solves

Long-lived Copilot sessions can lose access to remote HTTP MCP servers (such as WorkIQ) in two ways:

1. **Async reconnect race:** calling `session.rpc.mcp.reload()` can return 1.5–3 seconds before the host finishes its background OAuth refresh, leaving the server briefly in `pending` / `needs-auth` and dropping its tools from the active turn even though the silent refresh succeeds moments later.
2. **Stale per-session auth latch:** if a mid-turn reload hits the host's 10-second reconnect timeout, the session can latch into a cancelled-recovery state that short-circuits later `reload()` calls even when another session has already refreshed the shared Keychain OAuth token.

`mcp-self-heal` addresses both:

- Uses targeted `session.rpc.mcp.restartServer({ serverName })` when a `serverName` is provided (falling back to `session.rpc.mcp.reload()` when omitted or unsupported).
- Polls `session.rpc.mcp.list()` (and `listConfigured()` for tool-list readiness when available) for up to 12 seconds by default so async host refreshes settle before returning.
- Passively checks `session.rpc.mcp.oauth.probe({ serverName })` when a server stays disconnected; if a valid token is already persisted, calls `session.rpc.mcp.oauth.authenticationStateChanged({ serverName })` and re-verifies/restarts to clear the latch.
- Returns structured JSON distinguishing `connected`, `needs_interactive_auth` (with exact reason), `pending_timeout`, and `failed` so callers never mistake an async refresh race or latched state for a dead login.
- Optionally runs a lightweight zero-LLM-token idle keepalive timer (disabled by default) during working hours to probe and recover configured servers while the session is idle, preventing mid-turn 401s and reconnect contention.

## Requirements

- Copilot CLI or Copilot app extension runtime providing `@microsoft/copilot-sdk/extension` (or `@github/copilot-sdk/extension`).
- Node.js 20 or later.
- No npm dependencies.

## Install

Install into a single session or user-wide for all sessions.

### Using the installer

From the repository root:

```sh
# Install into one session (<copilot-home>/session-state/<session-id>/extensions/mcp-self-heal/)
node ghcp/extensions/mcp-self-heal/scripts/install.mjs --session "$SESSION_ID"

# Install into one session with an idle keepalive config
node ghcp/extensions/mcp-self-heal/scripts/install.mjs \
  --session "$SESSION_ID" \
  --config path/to/mcp-self-heal-config.json

# Or install user-wide (<copilot-home>/extensions/mcp-self-heal/)
node ghcp/extensions/mcp-self-heal/scripts/install.mjs --user
```

Options:

- `--copilot-home <dir>` — override the Copilot home directory (default `$COPILOT_HOME`, else `~/.copilot`).
- `--config <path>` — validate and install a JSON config file (`files/mcp-self-heal-config.json` for `--session`, or `extensions/mcp-self-heal/mcp-self-heal-config.json` for `--user`). Existing configs are kept unless `--replace-config` is passed.
- `--replace-config` — replace an existing config file after backing it up to `.bak-<timestamp>`.
- `--dry-run` — validate inputs and print the install manifest without copying files.

The installer stages `extension.mjs` and `lib/`, verifies SHA-256 checksums, writes `install-manifest.json`, and keeps the previous build until the swap succeeds.

### Manual copy

Copy both `extension.mjs` and the `lib/` directory into the target extensions folder:

```sh
# Single session
mkdir -p ~/.copilot/session-state/"$SESSION_ID"/extensions/mcp-self-heal
cp -R ghcp/extensions/mcp-self-heal/extension.mjs ghcp/extensions/mcp-self-heal/lib \
   ~/.copilot/session-state/"$SESSION_ID"/extensions/mcp-self-heal/

# User-wide
mkdir -p ~/.copilot/extensions/mcp-self-heal
cp -R ghcp/extensions/mcp-self-heal/extension.mjs ghcp/extensions/mcp-self-heal/lib \
   ~/.copilot/extensions/mcp-self-heal/
```

After installing or updating in a running session, reload extensions with `extensions_reload({})` (or restart the session).

## Usage

Once loaded, the session gains one tool:

- **`mcp_reload`**
  - Parameters (all optional — `{}` remains backwards-compatible):
    - `serverName` (`string`): target a single MCP server (for example `"workiq"`) via `restartServer`, falling back to `reload()` when unavailable.
    - `timeoutMs` (`integer`, `1000..30000`, default `12000`): maximum time to wait for reconnection settlement.
    - `pollIntervalMs` (`integer`, `100..5000`, default `500`): polling interval while waiting for settlement.
  - Returns a JSON string with a `status` field:
    - `"connected"` — server(s) reconnected and ready (`unlatched: true` when cached OAuth state was cleared via `authenticationStateChanged`).
    - `"needs_interactive_auth"` — interactive sign-in is genuinely required, with exact `reason` (for example `"initial"`, `"refresh"`, `"upscope"`, or `"server_needs_auth"`) and optional `httpStatus`.
    - `"pending_timeout"` — server was still `pending` when `timeoutMs` elapsed (not a confirmed dead login).
    - `"failed"` — non-auth failure (or `reason: "token_valid_but_server_not_connected"` if a cached token passed passive probe but the server still did not connect).
    - `"reloaded"` — returned on minimal runtimes that expose `mcp.reload()` without `mcp.list()`.

## Idle keepalive configuration (optional)

Keepalive is **disabled by default**. To enable it, provide a config file (see `mcp-self-heal-config.example.json`) or set environment variables.

### Config file

For session installs, place `mcp-self-heal-config.json` in `<session-state>/<session-id>/files/` (mode `0600`). For user-wide installs, place it in `<copilot-home>/extensions/mcp-self-heal/mcp-self-heal-config.json`.

```json
{
  "schemaVersion": 1,
  "keepalive": {
    "enabled": true,
    "servers": ["workiq"],
    "intervalMinutes": 45,
    "timeoutMs": 12000,
    "pollIntervalMs": 500,
    "busyRetryMs": 60000,
    "schedule": {
      "workingDays": [1, 2, 3, 4, 5],
      "start": "08:30",
      "end": "18:30",
      "timezone": null
    }
  }
}
```

- Set `"schedule": null` to run 24/7 instead of restricting to working hours.
- Before probing and again before running recovery, keepalive verifies the session is idle via `session.rpc.metadata.isProcessing()` and `session.rpc.metadata.activity()`. If the session is busy or metadata is unavailable, it skips and retries after `busyRetryMs`.
- All timers are `unref()`'d, never invoke the LLM, catch all errors, and stop cleanly on `session.shutdown`, `SIGTERM`, and `SIGINT`.

### Environment variables

Optional non-sensitive overrides (applied on top of the config file if present):

- `MCP_SELF_HEAL_KEEPALIVE_SERVERS` — comma-separated server names (for example `workiq`); enables keepalive unless `MCP_SELF_HEAL_KEEPALIVE_ENABLED=false`.
- `MCP_SELF_HEAL_KEEPALIVE_ENABLED` — `true` / `false`.
- `MCP_SELF_HEAL_KEEPALIVE_INTERVAL_MINUTES` — interval in minutes (`5..240`, default `45`).
- `MCP_SELF_HEAL_KEEPALIVE_TIMEOUT_MS` — recovery wait budget in ms (`1000..30000`, default `12000`).
- `MCP_SELF_HEAL_KEEPALIVE_SCHEDULE` — `Mon-Fri 08:30-18:30`, `1,2,3,4,5 08:30-18:30`, or `always`.
- `MCP_SELF_HEAL_KEEPALIVE_TIMEZONE` — optional IANA timezone name (defaults to local system time).

## Uninstall

Remove the `mcp-self-heal` directory (and optional `files/mcp-self-heal-config.json`), then run `extensions_reload({})`:

```sh
rm -rf ~/.copilot/session-state/"$SESSION_ID"/extensions/mcp-self-heal
rm -f ~/.copilot/session-state/"$SESSION_ID"/files/mcp-self-heal-config.json
# or for user-wide installs:
rm -rf ~/.copilot/extensions/mcp-self-heal
```

## Tests

```sh
cd ghcp/extensions/mcp-self-heal
npm test
```

The tests need no network, credentials, or installed Copilot SDK; they cover targeted restart, async polling settlement, latch unblocking via `oauth.probe` + `authenticationStateChanged`, structured status classification, idle keepalive scheduling/shutdown, installer config handling, and end-to-end entrypoint execution against a local stub SDK.
