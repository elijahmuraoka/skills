# Agent Comms Troubleshooting

Load this when a transport fails or returns unexpected results. Find your error code in the table, then follow the fix.

## Error Code Reference

| Code | Cause | Fix |
|---|---|---|
| `UNKNOWN_AGENT` | Agent name not in registry | `cat ~/.agent-comms/registry.yaml` to check names; run `bin/agent-comms discover` |
| `AGENT_NOT_INSTALLED` | CLI not found in PATH | Install the agent CLI; re-run `bin/agent-comms setup` |
| `AGENT_UNAVAILABLE` | Agent marked `available: false` in registry | `bin/agent-comms health --deep` to recheck; update registry manually if fixed |
| `AUTH_FAILED` | Generic auth failure | Check the agent-specific auth command (see below) |
| `AUTH_EXPIRED_OAUTH` | OAuth token expired | Claude: `claude /login` — Codex: re-authenticate at chatgpt.com |
| `KEYCHAIN_LOCKED` | macOS keychain locked (Cursor) | `security unlock-keychain ~/Library/Keychains/login.keychain-db` or use OpenClaw relay |
| `RESPONSE_PARSE_FAILED` | Output is not valid JSON or unexpected schema | Capture stderr separately: `2>/tmp/comms-stderr.txt`; check raw output |
| `EMPTY_RESPONSE` | Output file or stdout is empty | Codex: try positional arg `codex exec "msg" --json -o /tmp/out.txt`; others: check stderr |
| `EXEC_FAILED` | subprocess returned non-zero exit code | Read stderr; check health; common cause: stale CLI flags (run `agent-comms discover`) |
| `TIMEOUT` | Agent didn't respond within timeout | Increase timeout in registry; check agent health; complex queries take 30–120s |
| `RECURSION_LIMIT` | `AGENT_COMMS_DEPTH` reached limit (default 3) | Advisory guard. Do not call agent-comms from inside an agent-comms-invoked agent beyond depth 3 |
| `SESSION_NOT_FOUND` | `--session-id` doesn't match any known session | `bin/agent-comms list-sessions`; omit `--session-id` to start fresh |
| `SESSION_EXISTS` | Tried to create a session with an ID that already exists | Use `continue-session` instead, or omit `--session-id` for auto-assigned ID |
| `NO_SESSION_ID` | `continue-session` called without a session ID and no active session | Run `bin/agent-comms list-sessions` then pass `--session-id <id>` |
| `CWD_NOT_FOUND` | Registered cwd does not exist on disk | Edit `~/.agent-comms/registry.yaml` — set `cwd` to an existing directory, or remove the field |
| `PARSE_FAILED` | JSONL stream parsing error (Codex) | Check `-o` output file directly; look for `type: "error"` events in JSONL |
| `NO_AGENTS` | Registry has no available agents | `bin/agent-comms setup` to discover and register agents |
| `MCP_UNAVAILABLE` | MCP server not running or not configured | `bin/agent-comms setup-mcp`; restart the target agent after config change |

## Auth Quick Reference

**OpenClaw:**
```bash
openclaw health 2>&1 | head -5
```
Should show `gateway: reachable`.

**Claude Code:**
```bash
claude auth status 2>&1
```
Should show `loggedIn: true`. If not: `claude /login`.

**Codex:**
```bash
python3 -c "import json; d=json.load(open('$HOME/.codex/auth.json')); print(d.get('auth_mode'))"
```
Should print `chatgpt`. If `OPENAI_API_KEY` is set, unset it: `env -u OPENAI_API_KEY`.

**Cursor:**
```bash
cursor-agent --version 2>&1
```
If "keychain locked", run `security unlock-keychain ~/Library/Keychains/login.keychain-db`.

## OpenClaw: Session Pinned to Wrong Model

Sessions in `~/.openclaw/agents/main/sessions/sessions.json` store model overrides. Five fields pin the model:

1. `model`
2. `modelProvider`
3. `modelOverride`
4. `providerOverride`
5. `systemPromptReport.provider` / `systemPromptReport.model`

Clear all five from the session entry, then `openclaw gateway restart`.

## Registry Doesn't Exist

```bash
mkdir -p ~/.agent-comms
cp <skill-path>/templates/registry.yaml ~/.agent-comms/
bin/agent-comms discover
```

Or just run `bin/agent-comms setup` which handles this automatically.
