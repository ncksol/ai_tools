# Event router

A Copilot session extension that watches for new work signals and wakes one background **watcher** session. The watcher then reads the original item from its source and sends its coordinator a handoff only when there is something to do.

The router reads only. It never changes mail, chat, calendars, notifications, pull requests or automations. It runs inside the watcher's extension process, so it stops when the watcher is evicted or the app is closed. The watcher's existing cron automation stays on as a heartbeat that restarts it and catches anything the router cannot see.

The design and the plan are in [the spec](../../../docs/superpowers/specs/2026-12-12-event-router-design.md) and [the plan](../../../docs/superpowers/plans/2026-12-12-event-router.md).

## Requirements

- macOS, and the Copilot app's extension runtime on Node 24. The router uses `node:sqlite` and global `fetch`.
- No npm dependencies. The extension SDK comes from the runtime: `@microsoft/copilot-sdk/extension`, or `@github/copilot-sdk/extension` when the first package is missing.
- An existing watcher session, and the coordinator session it reports to.
- `gh` signed in for each GitHub account, and `az` signed in to the Azure DevOps tenant, if you use those sources.

## Install

The installer copies the package into one session, at `<session-state>/<watcher id>/extensions/event-router/`. It writes `install-manifest.json` with the version, build type and source commit, and it keeps the previous build until the new one is in place. It never installs into a global extensions folder.

From the repository root:

```sh
# Optional: the probe build checks this machine's runtime first.
node ghcp/extensions/event-router/scripts/install.mjs --session "$WATCHER_SESSION_ID" --probe

# Preview, then install the router with its private config.
node ghcp/extensions/event-router/scripts/install.mjs --session "$WATCHER_SESSION_ID" --dry-run
node ghcp/extensions/event-router/scripts/install.mjs --session "$WATCHER_SESSION_ID" --config "$LOCAL_ROUTER_CONFIG"
```

The probe reads its trials from `files/event-router-probe-input.json` in the session folder and writes results to `files/event-router-probe.json`. The input must be a regular file you own with mode `0600`; a symlink or a file other users can read is ignored, and only the basic checks run. A WorkIQ feed trial runs only with `"operatorConfirmedReadOnly": true` (the JSON value `true`, not a string).

Other options: `--copilot-home <dir>` (default `$COPILOT_HOME`, else `~/.copilot`) and `--replace-config`. Without `--replace-config`, an installed `files/router-config.json` is kept; with it, the old file is first copied to `router-config.json.bak-<time>`. The config is validated before anything is copied.

A running watcher does not pick up a new install by itself. After each install or config change, reload extensions in the watcher with `extensions_reload({})`.

## Configure

1. Copy `router-config.example.json` to a private file outside git and set its mode to `0600`. The router refuses a config that any other user can access.
2. Replace the `<…>` markers. `watcherSessionId` is the watcher's ID. `excludedSessionIds` must list the watcher and the coordinator, so their own activity never wakes the watcher.
3. Keep `dryRun: true` for the first run.
4. GitHub accounts: leave `tokenEnv: null` (recommended). The router then asks `gh auth token` for each account, using `ghUser` to pick a non-default login. If you set `tokenEnv` to a variable name, the router asks for that variable when it joins the session. That needs your consent, and a refusal stops it loading. The example has one account. For more, add one entry per `gh` login, each with a unique lowercase `label`:

   ```json
   "accounts": [
     { "label": "primary", "tokenEnv": null, "ghUser": null },
     { "label": "work", "tokenEnv": null, "ghUser": "<work-login>" }
   ]
   ```

5. Azure DevOps: set `organization`, `tenantId` and `projects`, then `enabled: true`. It is off in the example because those values are local.
6. WorkIQ: if the WorkIQ MCP server is installed and connected, set `workiqDelta.enabled: true`. It is off in the example so the config also works on machines without it.

The installed copy reads `files/router-config.json` in its own session before it joins, and refuses to start adapters in any other session. If the file is missing or invalid, the `event_router_status` and `event_router_flush` tools still load, but no adapter starts. An error in one adapter's block disables only that adapter and shows in its status.

## Sources

| Adapter | Source | How it reads | What it covers |
|---|---|---|---|
| `usernoted` | macOS Notification Center database | Read-only SQLite, file watch plus a safety poll | Outlook and Teams notification metadata, not content. Muted chats and Focus modes hide notifications. |
| `copilot-data-db` | `~/.copilot/data.db` | Read-only SQLite, file watch plus a safety poll | Copilot activity items and interrupted sessions from sessions that are not excluded. |
| `github-notifications` | GitHub REST notifications | Conditional `GET` per account | Unread notifications. An item marked read elsewhere between two polls is missed. |
| `ado-prs` | Azure DevOps REST | `az account get-access-token`, then polling | Active PRs that you created or review in the configured projects. |
| `workiq-delta` | WorkIQ MCP server | Microsoft Graph delta through `call_function` | **Calendar only.** See below. Optional. |
| `unix-socket` | Local Unix socket | Newline-delimited JSON | Your own scripts and tools. See below. |

### WorkIQ calendar delta

The runtime probe proved one WorkIQ feed: `call_function`, with the Graph URL in its `functionUrl` argument, on `/me/calendarView/delta`. It worked for both the first call and resumed calls, from an idle session, without a permission prompt. Only that feed is supported, exactly as in the example config: `toolName` `call_function`, `deltaLinkArg` and `nextLinkArg` both `functionUrl`, `route` `/me/calendarView/delta` and empty `arguments`. Any other shape stops with `unproven-feed` before any WorkIQ call, and a feed with any other `scope` stops with `unsupported-feed`.

- The window runs from the start of yesterday (UTC) to `windowDays` days after today (default 7, at most 14). On a new UTC day the feed starts a fresh window. The first round of a window only stores the delta cursor; later rounds turn each changed or removed event into a trigger.
- The feed polls every `pollSec` seconds (180 to 300). Before `mcp.list`, before `mcp.listTools` and before each page the watcher must report idle: `processing`, `hasActiveWork` and `needsCompute` all `false`. Otherwise the round waits, status shows `lastSkip` `busy` or `idle-unknown`, and the cursor does not move. A runtime that does not report `needsCompute` never runs the feed.
- A WorkIQ call (`mcp.list`, `mcp.listTools` or `call_function`) that does not answer in 30 seconds, or reports a timeout, a permission or consent error, or HTTP 401 or 403, stops the feed until the next reload. This includes an error reply whose error is only in `structuredContent`. It never retries a call that might be waiting for approval. Other connection errors are retried.
- A round with a link that leaves the route, or an item without an `id`, is retried later; the cursor does not move. `ref.itemId` is the Graph event id (up to 512 characters), so the watcher can read the event.
- An expired delta token clears the stored cursor, and the next round starts a fresh window.
- Inbox and Teams chat deltas are not supported, because the probe did not prove them. Silent mail and muted chats stay on the heartbeat.

### Unix socket

The socket path is in `event_router_status().socket.path`; use that value, not a guessed one. By default it is `files/event-router.sock` in the watcher's session folder. If that path is longer than macOS allows (103 bytes), the router uses `~/.copilot/event-router/<watcher id>.sock` in a `0700` folder instead. A custom `path` must be inside the session's `files` folder. The socket has mode `0600`. The router removes a path only when it is a socket you own; it replaces a leftover socket only when nothing is listening on it.

Send one JSON object per line:

```json
{"source":"webhook","eventKey":"build-42:done","summary":"Nightly build finished","ref":{"build":42}}
```

- Required: `source` set to `"webhook"`, and an `eventKey` of 1–248 characters.
- Optional: `summary` (shortened to 120 characters), `occurredAt` (ISO time), `ref` (up to 8 keys, each a short string or a number) and `urgent` (true or false). `urgent` works only when `schedule.urgent` allows webhook triggers.
- Each line gets one reply line: `{"ok":true,"eventKey":"webhook:<key>"}`, `{"ok":true,"duplicate":true,"eventKey":"webhook:<key>"}` or `{"ok":false,"error":"<reason>"}`.
- Secrets are removed before anything is stored. A key that looks like a token, or contains a UUID, long hex or control characters, is replaced by `h-<hash>`, which is the same for the same key and different for different keys. The reply always shows the key that was stored. A `ref` value whose key names a credential (for example `Authorization`, `token`, `password`, `cookie`, `apiKey`, `secret` or `credential`) is stored as `[redacted]`.
- A one-shot client can close its write side after its line and still gets the reply, for example `printf '%s\n' '{"source":"webhook","eventKey":"test-1"}' | nc -U <socket path>`. A last line without a newline gets `{"ok":false,"error":"unterminated-line"}`.
- Limits: `maxLineBytes` (4096), `maxEventsPerMinute` (60), 8 connections and a 10-second idle timeout. A line that is too long closes the connection. The router stops reading from a client that does not read its replies, and disconnects it past 64 KiB of unread replies.

## Wakes and status

Triggers are deduplicated and grouped into bursts. A burst waits 8 seconds for quiet, closes after at most 20 seconds, waits while the watcher is busy, and there are at most 12 wakes an hour. Outside working hours (Monday–Friday 08:30–18:30 local, by default) triggers queue for the next window. The wake prompt carries metadata only; the watcher must read the item from its source before acting.

In the watcher:

- `event_router_status` shows the router's state (`running`, `dry-run`, `disabled`, `unconfigured` or `refused`), the install manifest, each adapter's state, the socket and the queue. `verbose: true` adds recent dry-run prompts and latency samples.
- `event_router_flush` returns pending triggers in the tool result and clears them, without starting a new turn. It is not a status check: it consumes the queue.

Diagnostics go to the extension log (stderr) with secrets removed. Tokens are never logged or stored. Deduplication keys, cursors and the queue are saved together in `files/router-state.json` (mode `0600`). Delivery is best effort: a retry can send a duplicate wake, and a signal that disappears while the watcher is down is not recovered.

## Dry run and cutover

1. **Dry run.** Install with `dryRun: true` and reload. Status must show `dry-run`, a `router` build from the intended commit, and each enabled source past `seeding`. Watch at least half a working day of `DRYRUN` log lines: real signals, no events from the watcher or coordinator, sensible batching, low CPU while quiet.
2. **One live trigger.** Set `dryRun: false`, reload, and send one harmless line through the socket. The watcher should start one turn a few seconds after `quietMs`, make no external writes and send nothing to the coordinator.
3. **Observe.** Routine signals should wake the watcher without a handoff. A real actionable item should produce one handoff. Wait for natural signals; do not create PR comments, mail or chats to test.
4. **Cutover gate.** Change the watcher's heartbeat from every 15 minutes to `*/30 9-17 * * 1-5` only when all of these have passed on the live install: `usernoted`, `copilot-data-db`, `github-notifications` (every account), `ado-prs` (every project) and `unix-socket` each produced a live wake; after an eviction or app restart, the next cron turn restarted the router (probe P1b); and at least one watcher turn read the item from its source before deciding. WorkIQ is not part of the gate. If anything is missing, keep the 15-minute heartbeat. The coordinator makes this change; the router never edits automations.

The plan's Task 7 has the full commands and the evidence table.

## Rollback

Set `"enabled": false` in `files/router-config.json` and reload. Restore the 15-minute heartbeat if you changed it. To remove the router completely, delete only `extensions/event-router/` in the watcher's session after the reload; never delete the session. Keep `router-state.json` while the router is only disabled, so it resumes from its cursors.

## Tests

```sh
cd ghcp/extensions/event-router
npm test
```

The tests need no network, credentials or SDK. They include a full install into a temporary session folder, using a stub SDK.
