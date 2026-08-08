# Agent adapters

Each supported agent has an adapter that knows how to spawn that agent correctly. Adapters live in `skills/sessions/scripts/agents/`.

## Adapter interface

```ts
interface AgentAdapter {
  name: string;
  describe: string;
  buildSpawn: (opts: AgentSpawnOpts, home?: string) => AgentSpawnResult;
}
```

`buildSpawn` produces `{ cwd, cmd, registryCmd }` plus optional adapter metadata. The CLI then runs `tmux new-session -c <cwd> "<cmd>"` and persists `registryCmd` so `resurrect` can rebuild the session later.

## Built-in adapters

### shell

Plain interactive shell. No special args. cwd defaults to `process.cwd()` if `--repo` not given.

### claude

- Does not append `--remote-control` by default. Remote Control routes input through Anthropic's cloud relay, which breaks the local paste-buffer transport used by `agent-comms send --name`. Pass `--remote-control` / `--rc` explicitly when claude.ai/code session sync is desired.
- When `--remote-control` / `--rc` or the command-first `remote-control` / `rc` server mode is requested, the adapter launches Claude through `env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN ...`. Without that scrub, those credential overrides would take precedence over the stored Claude.ai login, and `CLAUDE_CODE_OAUTH_TOKEN` cannot establish Remote Control. Normal launches keep their inherited environment unchanged.
- Server mode must be written as `remote-control [options]` or `rc [options]`. The adapter rejects options placed before the server command instead of reordering ambiguous root options. Server mode also rejects the wrapper's `--resume`; use the server's `--session-id` or `--continue` option instead.
- The adapter intentionally does not override `apiKeyHelper`, `ANTHROPIC_BASE_URL`, cloud-provider selection, or managed organization policy. Those settings can still make Remote Control unavailable and should be resolved at their source instead of silently bypassed.
- Before `resurrect` replays a safely parsed direct Claude Remote Control command, it applies the current credential scrub and persists the hardened command. Legacy server commands are also normalized to command-first form. Normal Claude commands, lookalikes, shell wrappers, environment assignments, and compound commands are not migrated.
- Every generated command shell-quotes its argv token by token before tmux evaluates it, preserving spaces and treating shell metacharacters as argument data.
- Detected Claude metadata records the live process id. A concrete conversation id is preserved across a temporary `pending` read only while that process id is unchanged, so a Claude restart in the same pane cannot inherit stale identity.
- Always appends `--name <session-name>` on fresh spawns so Claude writes the name into `~/.claude/sessions/<pid>.json` and the locator can find the conversation by name from the moment it starts. Skipped when `--resume` is set (resumed conversations already have a name) or when the user passed `--name` / `-n` explicitly.
- When `--resume <target>` is set, the locator (`locateClaudeConversation`) finds the conversation's original cwd in three steps:
    1. **Session record** — scan `~/.claude/sessions/*.json` for an entry whose `name` field matches.
    2. **Running process** — scan `ps` for a live `claude --remote-control <target>` (or `--rc`/`=` form) and read its cwd via `lsof` (macOS-portable) or `/proc/<pid>/cwd` (Linux fallback). Catches externally-launched conversations whose session record has no `name` field.
    3. **JSONL scan** — walk `~/.claude/projects/<slug>/<uuid>.jsonl` and match on `customTitle` (full-file scan), first-line `summary`/`title`, or filename prefix. Catches conversations whose Claude process has exited.
  Falls back to `--repo` or `~` if no strategy resolves.
- Forwards extra args after the session name verbatim.

### codex

- Plain `codex` invocation; `rawArgs` forwarded.
- When `--resume <thread_name>` is set, reads `~/.codex/session_index.jsonl` for the matching thread, finds the session file under `~/.codex/sessions/<year>/<UUID>.jsonl`, and extracts `cwd` from the first `session_meta` line. Like Claude, falls back gracefully if not found.

### openclaw

- `openclaw <session-name>` — passes the session name as the first positional arg, matching OpenClaw's convention (the name IS the resume key).
- Rejects `--resume <different-name>` because OpenClaw can't resume a session under a different name.

## Adding a new adapter

1. Create `skills/sessions/scripts/agents/<name>.ts` exporting an `AgentAdapter`.
2. Add a unit test at `agents/<name>.test.ts`.
3. Register in `agents/index.ts` so the registry picks it up; the CLI auto-creates `tomoji sessions <name>` from the registry.
4. Document it in this file.
