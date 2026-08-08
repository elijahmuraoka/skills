# agent-comms

Send messages to other AI agents (OpenClaw, Claude Code, Codex, Hermes, Cursor) and get structured responses. Works from any agent with shell exec capability.

## Install

This public source release runs standalone with Bun. From a checkout of this repository:

```bash
cd skills/agent-comms
bun install
```

If your agent does not load skills directly from this repository, copy this directory into its skills location.

First-time setup:

```bash
~/.claude/skills/agent-comms/bin/agent-comms setup
```

This discovers installed agents, runs health checks, and can run real smoke-test prompts. Run it only with explicit approval because available agent CLIs may consume API or subscription usage. MCP is opt-in — run `agent-comms setup-mcp` separately if you want native tool integration.

## Common Commands

| Command | What it does |
|---|---|
| `bin/agent-comms send --agent openclaw --message "..."` | Send a message to OpenClaw |
| `bin/agent-comms send --agent claude --message "..."` | Send a message to Claude Code |
| `bin/agent-comms send --agent codex --message "..."` | Send a message to Codex |
| `bin/agent-comms send --agent hermes --message "..."` | Send a message to Hermes |
| `bin/agent-comms send-parallel --agents all --message "..."` | Broadcast to all available agents |
| `bin/agent-comms health` | Quick health check for all registered agents |
| `bin/agent-comms list-sessions` | List active sessions |
| `bin/agent-comms start-session --agent openclaw` | Start a persistent session |
| `bin/agent-comms continue-session --agent openclaw --session-id <id> --message "..."` | Continue a session |
| `bin/agent-comms diagnose` | Match current failures to fixes |
| `bin/agent-comms info` | One-line status summary |
| `bin/agent-comms setup-mcp` | Write MCP server entries to Claude/Codex/Cursor configs |

## Response Format

Every call returns normalized JSON:

```json
{
  "agent": "openclaw",
  "display_name": "OpenClaw",
  "model": "openai-codex/gpt-5.4",
  "text": "...",
  "duration_ms": 15234,
  "transport": "cli",
  "error": null
}
```

On error, `text` is null and `error` contains a human-readable message with a fix suggestion.

## Errors

See `references/troubleshooting.md` for all 24 error codes with causes and fix commands.

## More

- `references/transport-reference.md` — exact CLI syntax per agent, response parsing, known gotchas
- `references/mcp-setup.md` — MCP config locations, restart requirements, rollback
- `references/security.md` — recursion guard, credential handling, Cursor trust modes
- `references/architecture.md` — contributor guide, file layout, design decisions
