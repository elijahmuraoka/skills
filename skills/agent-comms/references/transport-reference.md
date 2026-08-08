# Agent Comms Transport Reference

Load this when you need exact CLI syntax, response parsing details, or troubleshooting for a specific agent.

Last verified: 2026-05-14

## OpenClaw

**Command:**
```bash
openclaw agent --agent main --message "YOUR MESSAGE" --json --timeout 120
```

**Response parsing (JSON):**
- Text: `result.payloads[0].text`
- Model: `result.meta.agentMeta.provider` + "/" + `result.meta.agentMeta.model`
- Duration: `result.meta.durationMs`
- Fallback used: `result.meta.executionTrace.fallbackUsed`

**Session targeting:**
- Fresh session: omit `--session-id`
- Existing session: `--session-id <uuid>`
- Specific agent: `--agent <id>` (e.g., main, agent-a)

**Auth:** Local gateway needs no token. For remote access, use `--token-file <path>` so tokens never enter shell history.

**Gotchas:**
- Sessions pin models via `modelOverride`/`providerOverride` fields in sessions.json -- these override config defaults
- CLI tries gateway WebSocket first, falls back to embedded agent
- Gateway must be running: check with `openclaw health`
- If model is wrong, clear `modelOverride`, `providerOverride`, `model`, `modelProvider`, and `systemPromptReport.provider/model` from the session entry in sessions.json

---

## Claude Code

**Command:**
```bash
claude -p --output-format json --no-session-persistence "YOUR MESSAGE"
```

**Response parsing (JSON):**
- Text: `result` (top-level string field)
- Model: first key of `modelUsage` object
- Duration: `duration_ms`
- Cost: `total_cost_usd`

**Key flags:**
- `--model sonnet`: Override model
- `--max-turns 1`: Single turn only
- `--allowedTools "Read,Grep,Glob,Bash"`: Restrict tools
- `--system-prompt "..."`: Custom system prompt

**Auth:** Uses existing claude.ai OAuth. Verify with `claude auth status`.

**Warning:** Do NOT use `--bare`. It strips OAuth keychain reads and causes authentication failures.

**Gotchas:**
- Without `--no-session-persistence`, each call creates a session file on disk
- Uses caller's Anthropic subscription quota

---

## Codex

**Command:**
```bash
echo "YOUR MESSAGE" | codex exec --json --ephemeral -o /tmp/agent-comms-codex-response.txt
```

**To force OAuth (avoid API billing):**
```bash
echo "YOUR MESSAGE" | env -u OPENAI_API_KEY codex exec --json --ephemeral -o /tmp/agent-comms-codex-response.txt
```

**Response parsing:**
- Text: read from `-o` output file
- Metadata: parse JSONL stream from stdout
  - Thread ID: `{"type":"thread.started","thread_id":"..."}`
  - Usage: `{"type":"turn.completed","usage":{"input_tokens":N,"output_tokens":N}}`
  - Messages: `{"type":"item.completed","item":{"type":"agent_message","text":"..."}}`

**Key flags:**
- `--ephemeral`: Don't persist session
- `-c 'approval_policy="never"'`: No interactive approvals
- `--model o3`: Override model

**Auth:** Uses chatgpt.com OAuth via `~/.codex/auth.json`. Unset `OPENAI_API_KEY` to force OAuth.

**Gotchas:**
- Message goes via stdin, not as a flag argument
- The `-o` file is the most reliable way to get final text
- Without `--ephemeral`, creates persistent sessions

---

## Hermes

**Command:**
```bash
hermes chat -Q --max-turns 1 -q "YOUR MESSAGE"
```

**Response parsing (text):**
- If stdout begins with `session_id: <id>`, use that id and return the remaining stdout as text.
- Otherwise return trimmed stdout as text with `session_id: null`.
- Stderr warnings do not fail the call when stdout contains a response.
- Non-zero exit with empty stdout returns `EXEC_FAILED` and surfaces stderr.

**Key flags:**
- `chat`: one-shot chat entrypoint.
- `-Q`: quiet/non-interactive output mode.
- `--max-turns 1`: bound the turn.
- `-q <message>`: pass the message as a flag argument.
- `--resume <id>`: resume an existing Hermes session when one is available.

**Auth:** Uses Hermes' local configuration and provider credentials. Verify with `hermes --version`.

**Live tmux REPL via paste-buffer:**
When a Hermes session is already running in tmux (for example via `tomoji sessions hermes <name>`), `agent-comms send --name <name>` routes through the paste-buffer transport. Hermes often reports `#{pane_current_command}` as `python3.11`; the adapter disambiguates by matching the Hermes welcome banner, response header, or status footer in `capture-pane` output.

---

## Cursor

`cursor-agent` is a Node-based CLI. Two transport modes are available depending on environment.

### Mode 1: Direct CLI (preferred when keychain unlocked)

**Command:**
```bash
echo "YOUR MESSAGE" | cursor-agent --print --output-format json --trust
```

(Equivalent short form: `-p` for `--print`. Registry uses `cursor-agent -p --output-format json` plus `--trust` from `trust_flag`.)

**Response parsing (JSON):**
- Text: `result` (top-level string field)
- Session ID: `session_id`
- Request ID: `request_id`
- Duration: `duration_ms` (and `duration_api_ms`)
- Usage: `usage.inputTokens`, `usage.outputTokens`, `usage.cacheReadTokens`, `usage.cacheWriteTokens`
- Success flag: `is_error` (false on success), `subtype` ("success")

Example success payload (verified 2026-05-03):
```json
{"type":"result","subtype":"success","is_error":false,"duration_ms":16239,"duration_api_ms":16239,"result":"TEST_OK","session_id":"c13eaa8a-6921-43d6-bea6-501df478f709","request_id":"d9312494-e4fd-45f5-bd09-2388c05b0ce2","usage":{"inputTokens":83992,"outputTokens":23,"cacheReadTokens":6400,"cacheWriteTokens":0}}
```

**Auth:** Uses macOS login keychain. Requires the keychain to be unlocked. In headless contexts where the keychain is locked (some SSH or cron environments), this mode fails — fall back to Mode 2 or unlock with `security unlock-keychain ~/Library/Keychains/login.keychain-db`.

**Workspace trust:** First run in an untrusted directory shows a "Workspace Trust Required" prompt and exits non-zero. Pass `--trust` (or `--yolo` / `-f`) to bypass it for headless use. The sessions-skill cursor adapter handles the prompt for tmux-spawned sessions; for ephemeral CLI use, either pass `--trust` or run `cursor-agent` interactively once in the directory to remember it.

**Key flags:**
- `-p` / `--print`: Non-interactive mode (required for scripting)
- `--output-format json` (or `text` / `stream-json`)
- `--trust`: Bypass workspace-trust prompt
- `--model <model>`: Override model (e.g. `auto`, `gpt-5`, `sonnet-4`)
- `--resume <chatId>`: Resume an existing session

### Mode 2: OpenClaw relay (fallback)

**Command:**
```bash
openclaw agent --agent main --message "Use /acp spawn cursor to: YOUR MESSAGE" --json --timeout 180
```

Use this when keychain access isn't available (headless / cron / CI without an unlocked login keychain). Routes through OpenClaw's ACP spawn mechanism rather than calling `cursor-agent` directly.

### Live tmux REPL via paste-buffer

When a `cursor-agent` session is already running in a tmux pane (e.g. spawned via `tomoji sessions cursor <name>`), the resolver picks the paste-buffer transport automatically when you call `agent-comms send --name <name>`. No extra config — see the "Tmux paste/capture transport" section below and the multi-agent matrix in `skills/agent-comms/SKILL.md`.

---

## Tmux paste/capture transport — adapter pattern

When `agent-comms send --name <session>` or `continue-session --name <session>`
resolves to a **live tmux session running one of the five supported agents**,
the message is routed into the existing pane via tmux paste/capture rather
than spawning a second agent process.

**Why:** Two processes for the same agent can't safely share session state —
they race on JSONL/store writes and corrupt the conversation. The live REPL
is already attached; pasting into it preserves the single-writer invariant.

### Adapter interface (`src/agents/types.ts`)

Each supported agent ships a default-exported `AgentPasteAdapter`:

```ts
export interface AgentPasteAdapter {
  name: "claude" | "codex" | "hermes" | "openclaw" | "cursor";
  detect(paneCmd: string | null, captureSample: string): boolean;
  readyMarker: RegExp;
  doneStableMs: number;
  stripEcho(newLines: string[], message: string): string[];
}
```

- `detect(paneCmd, captureSample)` — first-match-wins decision: does this
  adapter own the pane? `paneCmd` is `#{pane_current_command}`;
  `captureSample` is a snapshot of `capture-pane -p` output. The
  `captureSample` argument exists because codex / openclaw / cursor all
  re-exec under `node` interactively and Hermes often runs through a
  `python3.11` wrapper, so `pane_current_command` alone can't always tell
  them apart — the adapter must match agent-specific banner text in the
  capture (codex's `OpenAI Codex (v…)`, Hermes' `Welcome to Hermes Agent!`
  or `╭─ ⚕ Hermes`, openclaw's `🦞 OpenClaw …` / `local ready |`,
  cursor's `Cursor Agent v…` / `Composer N Fast`).
  Adapters that match a literal binary name (claude) may safely ignore
  `captureSample`.
- `readyMarker` — regex matched against `capture-pane -p` output to detect
  the REPL is idle and ready to receive input. Used by the wait-for-ready
  helper before pasting.
- `doneStableMs` — milliseconds the capture must remain unchanged before the
  response is treated as complete. Tuned per agent based on streaming
  cadence + status-footer flicker.
- `stripEcho(newLines, message)` — drops the per-agent echo of the pasted
  message from the response capture.

### Registered adapters

| Adapter (`src/agents/<name>.ts`) | `detect` matches | `readyMarker` | `doneStableMs` |
|---|---|---|---|
| `claude.ts`   | literal `claude` OR version regex `/^\d+\.\d+(?:\.\d+)?$/`                  | `/(?:❯\|auto mode on)/`                                    | 3000 |
| `codex.ts`    | literal `codex` OR (`node` AND capture has `OpenAI Codex (v…)`)             | `/(?:^›\s\|gpt-\d+\.\d+ high · )/m`                        | 5000 |
| `hermes.ts`   | literal `hermes` OR (`python3.11` AND capture has Hermes banner/status)     | `/(?:^❯$\|⚕ gpt-[\w.]+.*⏲)/m`                             | 5000 |
| `openclaw.ts` | (`node` AND capture has `🦞 OpenClaw …` or `local ready \|`)                | `/local ready \| idle/`                                    | 8000 |
| `cursor.ts`   | (`node` AND capture has `Cursor Agent v…` or `Composer N Fast`)             | `/(?:→ Plan, search, build anything\|Composer \d+ Fast)/`  | 8000 |

Detection precedence is the canonical order in `src/agents/registry.ts`:
**claude → hermes → codex → openclaw → cursor**. Claude's literal/version
detector is the most specific; wrapper-based detectors require disjoint
banner matches, and `CANONICAL_ORDER` keeps iteration stable regardless of
import order.

### Protocol

1. `tmux load-buffer -` (message from stdin) → `tmux paste-buffer -p -t <name>:` → `tmux send-keys -t <name>: Enter`.
2. `tmux capture-pane -p -S -2000` before paste = baseline.
3. Poll capture every 500 ms; treat the response as complete when the
   capture has been stable for the adapter's `doneStableMs`. Hard timeout
   from registry (default 120 s).
4. Diff baseline vs post (filter blank padding, take what was appended).
   Run the adapter's `stripEcho` to drop the echoed message line; the
   remainder is the response.

### Resolver order (for any `--name` call)

Implemented in `src/session_resolver.ts`:

1. `~/.tomoji/sessions.json` has the name AND `tmux has-session -t =<name>` rc=0 AND `pickAdapter(paneCmd, captureSample)` returns a match → **`tmux-paste`** with that adapter.
2. agent-comms `state.db` has an active session row → **`cli-resume`** via the agent's native `--resume`.
3. `--agent` was supplied → **`ephemeral`** stateless spawn.
4. Otherwise → **`none`** (`SESSION_NOT_FOUND`).

### Limitations

- Assumes the REPL is at an idle prompt. If the agent is mid-tool-call, the
  paste lands but the response capture window may include partial output.
  Future work: explicit prompt-ready gating (reserved error code
  `TMUX_REPL_BUSY`).
- No session_id is returned — the conversation lives in the REPL's native
  store.
- **Claude `--remote-control` does not work with paste-buffer (historical note).**
  When Claude is spawned with `--remote-control <name>`, input is routed
  through Anthropic's cloud relay instead of stdin. `paste-buffer` writes to
  stdin, so messages do not reach the model — the resolver matches, the
  transport returns `status: "ok"`, but the captured response is just idle
  chrome. **The default is now flipped:** `tomoji sessions claude` no longer
  adds `--remote-control` automatically (changed in the sessions-skill
  multi-agent spawn coverage PR). Anyone who explicitly passes
  `--remote-control` (or `--rc`) for claude.ai/code session sync still hits
  this — they can fall back to `tomoji sessions new <name> --cmd 'claude'`
  (bare binary) or omit the flag. Affects claude only; codex/openclaw/cursor
  are not exposed to this flag.

### Tunables (env vars, mostly for tests)

- `AGENT_COMMS_TMUX_SOCKET` — non-default tmux socket name (`-L <socket>`).
- `AGENT_COMMS_FORCE_PASTE=1` — bypass the adapter detect gate; treat any
  pane as a Claude REPL. **Test-only.** Do not set in production.

### Error codes

Live (emitted by the transport):

- `TMUX_NOT_AVAILABLE` — named tmux session is not live on this host.
- `TMUX_PASTE_FAILED` — `load-buffer` / `paste-buffer` / `send-keys` returned non-zero.
- `TMUX_AGENT_NOT_READY` — `readyMarker` did not appear within 5 s; the REPL is still booting or mid-tool-call.
- `TMUX_PANE_DEAD` — tmux session row exists but its pane has died (agent crashed/exited inside it). Detected via `#{pane_dead}`; fails fast instead of timing out at `doneStableMs`.

Reserved (defined in `errors.ts` but not yet emitted):

- `TMUX_REPL_BUSY` — placeholder for finer-grained prompt-ready gating beyond `TMUX_AGENT_NOT_READY`.
- `TMUX_AGENT_UNSUPPORTED` — placeholder for "pane is live but no adapter matched" once the resolver routes that condition through an explicit error rather than falling through to `cli-resume`.

### Tests

- **Adapter contract tests** (mocked, fast, run on every `bun test`):
  `tests/contracts/{claude,codex,hermes,openclaw,cursor}-paste-adapter.test.ts`.
  Each verifies `detect`, `readyMarker`, and `stripEcho` against canned
  capture samples. Also see `tests/contracts/agent-registry.test.ts` for
  iteration-order and double-registration guards.
- **Live e2e per agent** (env-gated, real CLIs, real API calls):
  `tests/integration/live-{claude,codex,hermes,openclaw,cursor}-paste.test.ts`.
  Gated by `RUN_LIVE_AGENTS=<csv>` (e.g. `claude,codex,hermes,openclaw,cursor` or
  `*` / `all` for the full matrix). Default unset → all skipped.
- **Adding a fifth agent:** drop a new adapter in `src/agents/<name>.ts`,
  add it to `CANONICAL_ORDER` in `src/agents/registry.ts`, side-effect
  import in `src/agents/index.ts`, and ship contract + live tests
  alongside. `src/agents/claude.ts` is the reference adapter.

---

## Known Gotchas

### Claude `--bare` breaks OAuth
Do NOT use `--bare` with `claude -p`. It strips the OAuth keychain read and causes immediate auth failure. Use the default flags: `claude -p --output-format json --no-session-persistence`.

### Codex `OPENAI_API_KEY` env leak
If `OPENAI_API_KEY` is set in the environment, Codex routes to the OpenAI API and bills your account. Always blank it: `env -u OPENAI_API_KEY codex exec ...`. The registry `env_override: {OPENAI_API_KEY: ""}` field handles this automatically when using the skill.

### OpenClaw session pinning
Sessions store model state in `sessions.json`. Five fields can override config defaults: `model`, `modelProvider`, `modelOverride`, `providerOverride`, and `systemPromptReport.provider`/`systemPromptReport.model`. All five must be cleared for the config default to take effect. After clearing, run `openclaw gateway restart`.

### Cursor keychain lock
Direct `cursor-agent` invocation requires the macOS login keychain to be unlocked. In headless environments (SSH, CI, cron), the keychain is typically locked. Fix: `security unlock-keychain ~/Library/Keychains/login.keychain-db`. Alternative: route through OpenClaw relay (Mode 2 in the Cursor section above).

### Cursor workspace trust prompt
First run in an untrusted directory exits non-zero with "Workspace Trust Required". For headless / scripted use, always pass `--trust` (or the registry's `trust_flag`). Skipping this is the most common cause of "cursor-agent returned no JSON" in CI.

---

## Response Normalization

All parsers normalize to:

```json
{
  "agent": "openclaw",
  "display_name": "OpenClaw",
  "model": "openai-codex/gpt-5.4",
  "text": "The response text...",
  "duration_ms": 15234,
  "transport": "cli",
  "error": null
}
```

On error:
```json
{
  "agent": "openclaw",
  "text": null,
  "error": "Gateway not reachable. Run: openclaw health"
}
```
