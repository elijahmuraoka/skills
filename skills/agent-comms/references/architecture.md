# Architecture

agent-comms is a TypeScript skill exposing 16 primitives for cross-agent messaging. Bun-only runtime; no compiled artifacts.

## Layout

```
skills/agent-comms/
  SKILL.md, README.md             ← agent-facing + human docs
  bin/agent-comms                  ← Bun shim (3 lines)
  package.json                     ← deps: yaml, @iarna/toml, picocolors, commander
  tsconfig.json                    ← typecheck only (allowImportingTsExtensions)
  src/
    cli.ts                         ← Commander dispatcher for 16 verbs
    primitives/                    ← 14 files, one per verb
    parsers/                       ← 5 files, one per agent (openclaw/claude/codex/hermes/cursor)
    transports/cli.ts              ← subprocess invocation, timeout, parser dispatch
    transports/mcp.ts              ← stub (returns MCP_UNAVAILABLE → CLI fallback)
    formatters/                    ← json.ts (default) + text.ts (TTY)
    registry.ts                    ← YAML loader + writer with exclusive flock
    state.ts                       ← bun:sqlite — sessions, usage, health_log
    depth.ts                       ← AGENT_COMMS_DEPTH recursion guard
    truncate.ts                    ← UTF-8 boundary-safe response cap
    subprocess.ts                  ← spawn wrapper, timeout, SIGKILL
    errors.ts                      ← ERROR_CATALOG (24 codes) + makeError + exitCodeFor
    types.ts                       ← shared types
  templates/registry.yaml          ← copied to ~/.agent-comms/ on first use
  references/                      ← mcp-setup, transport-reference, security, troubleshooting
  tests/contracts/                 ← parser tests against fixtures
  tests/integration/               ← end-to-end via bin/agent-comms
```

## Key design decisions

1. **One file per primitive, one file per parser.** Easy to hold in context; easy to add a new agent.
2. **CLI-first transport.** Every primitive runs via `runViaCli` which spawns the agent's CLI, parses output to a `NormalizedResponse`, returns. MCP transport is a stub that returns `MCP_UNAVAILABLE`; `send` falls back to CLI on that sentinel.
3. **Bun-only.** No Node fallback, no committed `dist/`, no compile step. tomoji-toolkit already requires Bun.
4. **State at `~/.agent-comms/`.** SQLite for sessions/usage/health_log, YAML for registry, txt files for spillover responses. Permissions are 0700 on the directory, 0600 on backups.
5. **Recursion guard via env var.** `AGENT_COMMS_DEPTH` propagates to children; primitives check before spawn. Hard fail at depth = recursion_depth_limit (default 3). Defense-in-depth — the env var is unprivileged and a hostile child can unset it. The guard catches honest loops, not adversaries.
6. **Response framing.** Successful sends wrap text in `<agent-response agent="X" untrusted="true">…</agent-response>`. Closing tags in the content are escaped to `<\/agent-response>` so the boundary stays intact.

## Cross-cutting concerns

- **Concurrent writers.** `registry.ts` uses `openSync(lockPath, "wx")` exclusive create with retry + 30s stale-lock detection. SQLite uses WAL mode for concurrent reads.
- **Subprocess timeouts.** `runCommand` SIGKILLs the child on timeout, cleans up `-o` temp files, returns a structured `TIMEOUT` error.
- **Output caps.** Responses larger than `max_response_bytes` (100KB default) get truncated at a UTF-8 codepoint boundary; the full text spills to `~/.agent-comms/responses/<ts>-<agent>.txt`.
- **MCP config writes.** `setup-mcp` backs up each target's config to `~/.agent-comms/backups/<ts>/` before atomic-rename writes. `uninstall` restores from the latest backup.

## Distribution

- Distributed via tomoji-toolkit (`tomoji update` syncs the skill).
- No standalone install path in v1; planned for v1.1 if demand emerges.
- No committed `dist/` — Bun runs `.ts` directly.

## Future work

- Real MCP stdio client (currently a stub returning `MCP_UNAVAILABLE`).
- Standalone install path for users who don't have tomoji-toolkit.
- Live-agent contract tests (currently fixture-based parser tests).
