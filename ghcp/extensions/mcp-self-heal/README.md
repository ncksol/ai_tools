# mcp-self-heal

A minimal Copilot CLI / Copilot app session extension that exposes an `mcp_reload` tool so a session can reconnect and reload its MCP servers on demand.

## Problem it solves

Long-lived Copilot sessions can hold stale in-memory OAuth tokens for HTTP MCP servers — for example, WorkIQ returning `AuthenticationRequired` after roughly 90 minutes even when a fresh token is already available in Keychain. Calling `mcp_reload` invokes `session.rpc.mcp.reload()`, reconnecting MCP servers to pick up refreshed tokens without restarting the session or prompting interactive sign-in.

## Requirements

- Copilot CLI or Copilot app extension runtime providing `@microsoft/copilot-sdk/extension`.
- Node.js 20 or later.
- No npm dependencies.

## Install

`extension.mjs` is self-contained. You can install it for a single session or user-wide for all sessions.

### Using the installer

From the repository root:

```sh
# Install into one session (<copilot-home>/session-state/<session-id>/extensions/mcp-self-heal/)
node ghcp/extensions/mcp-self-heal/scripts/install.mjs --session "$SESSION_ID"

# Or install user-wide (<copilot-home>/extensions/mcp-self-heal/)
node ghcp/extensions/mcp-self-heal/scripts/install.mjs --user
```

Options:

- `--copilot-home <dir>` — override the Copilot home directory (default `$COPILOT_HOME`, else `~/.copilot`).
- `--dry-run` — print the install manifest and target path without copying files.

The installer stages the copy, verifies the SHA-256 checksum, writes `install-manifest.json`, and keeps the previous build until the swap succeeds.

### Manual copy

Because `extension.mjs` has no local imports, you can also copy it directly:

```sh
# Single session
mkdir -p ~/.copilot/session-state/"$SESSION_ID"/extensions/mcp-self-heal
cp ghcp/extensions/mcp-self-heal/extension.mjs \
   ~/.copilot/session-state/"$SESSION_ID"/extensions/mcp-self-heal/

# User-wide
mkdir -p ~/.copilot/extensions/mcp-self-heal
cp ghcp/extensions/mcp-self-heal/extension.mjs \
   ~/.copilot/extensions/mcp-self-heal/
```

After installing or updating in a running session, reload extensions with `extensions_reload({})` (or restart the session).

## Usage

Once loaded, the session gains one tool:

- **`mcp_reload`** (no parameters) — calls `session.rpc.mcp.reload()`.
  - On success: returns `"MCP servers reloaded"`.
  - On error: returns `{ textResultForLlm: "<error>", resultType: "failure" }`.

When an HTTP MCP tool call fails with `AuthenticationRequired` or an expired-token error, call `mcp_reload` and retry the MCP call.

## Uninstall

Remove the `mcp-self-heal` directory from your session or user extensions folder, then run `extensions_reload({})`:

```sh
rm -rf ~/.copilot/session-state/"$SESSION_ID"/extensions/mcp-self-heal
# or
rm -rf ~/.copilot/extensions/mcp-self-heal
```

## Tests

```sh
cd ghcp/extensions/mcp-self-heal
npm test
```

The tests need no network, credentials, or installed Copilot SDK; they run `extension.mjs` against a local stub SDK and exercise both session and user installs in temporary directories.
