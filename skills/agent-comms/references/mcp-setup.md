# MCP setup

`agent-comms setup-mcp` writes MCP server entries into each agent's config so agents can call each other as native tools, in addition to (or instead of) shell-based CLI calls.

## What gets configured

For each target (claude, codex, cursor), `setup-mcp` adds **the OTHER agents** as MCP servers — not agent-comms itself. The current MCP server map in `src/primitives/setup_mcp.ts`:

| Server name | Command | Args |
|---|---|---|
| `openclaw` | `openclaw` | `["mcp", "serve"]` |
| `codex` | `codex` | `["mcp-server"]` |
| `claude` | `claude` | `["mcp", "serve"]` |

When you run `setup-mcp --target claude`, agent-comms writes `openclaw` and `codex` into `~/.claude/settings.json` `mcpServers`. (It skips `claude` itself since you're already running inside it.)

## Config file locations

| Target | File | Format |
|---|---|---|
| Claude Code | `~/.claude/settings.json` | JSON |
| Codex | `~/.codex/config.toml` | TOML, key `[mcp_servers.<name>]` |
| Cursor | `~/.cursor/mcp.json` | JSON |

## Safety

- **Atomic writes** — agent-comms writes a `.tmp` file then renames over the target.
- **Backups** — every modified file is copied to `~/.agent-comms/backups/<timestamp>/<basename>` before write. `0600` perms.
- **User entries preserved** — if you already have an MCP server with the same name (e.g., a custom `codex` that points at a wrapper), agent-comms keeps your version. The `servers_added` array reports only what was newly added.
- **Running-host gate** — if you invoke `setup-mcp --target claude` from inside Claude Code (detected via `CLAUDECODE` env), agent-comms refuses without `--yes`. Otherwise the running host won't pick up changes until restart.

## Restart requirements

After `setup-mcp`, **each modified host must be restarted** to load the new MCP servers:
- Claude Code: quit and relaunch
- Codex CLI: new session (the next `codex` invocation reads the updated config)
- Cursor: quit and relaunch

## Rollback

Run `agent-comms uninstall`. It restores the most recent `~/.agent-comms/backups/<ts>/` over the target configs and wipes `~/.agent-comms/`. Then restart each host.

## Dry-run

```bash
agent-comms setup-mcp --dry-run
agent-comms setup-mcp --target codex --dry-run
```

Prints the planned diff (`before` / `after` for each target) without touching any file.

## What this is NOT

`setup-mcp` does NOT install an `agent-comms` MCP server. The skill exposes its primitives via `bin/agent-comms <verb>` — agents shell out to that. MCP is a peer-agent integration, not a self-hosted server.
