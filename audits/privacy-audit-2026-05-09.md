# Privacy Audit — 2026-05-09

Repo: local checkout at `~/repos/skills`
Scope: skills/agent-comms, skills/tmux, README.md

## File inventory

- Skill files: 119
- Total size: 656K
- Large files >1MB: 0
- Binary files: 0

## Sanitization performed

- Removed agent-comms/docs/superpowers deferred-review notes from the public copy.
- Replaced test fixture paths containing machine-specific home path slugs with /Users/example and -Users-example.
- Rewrote agent-comms README install section so it does not depend on the private/local tomoji-toolkit checkout path.

## Scans

### Personal / company / channel identifiers
PASS: no matches

### Credential-looking strings
PASS: no credential-looking values

### Private workspace memory/config references
PASS: no private workspace memory/config references

### Legitimate sensitive-keyword references reviewed
./skills/agent-comms/src/tmux.ts:20:// https://github.com/steipete/tmuxwatch/blob/main/internal/tmux/errors.go —
./skills/agent-comms/src/types.ts:76:  | "AUTH_EXPIRED_OAUTH"
./skills/agent-comms/src/primitives/parallel.ts:16:  // The literal "all" token expands to every key under `agents:` in the
./skills/agent-comms/src/agents/registry.ts:44: * Internal — called by sibling adapter modules at import time. Idempotent:
./skills/agent-comms/src/transports/tmux.ts:122:  // tmuxwatch's Pane.Dead tracking (internal/tmux/types.go).
./skills/agent-comms/src/transports/cli.ts:41: *     immediately-following value. Defensive: skip if the next token looks
./skills/agent-comms/src/transports/cli.ts:64:      // shapes still get cleaned. Defensive: only consume the next token as
./skills/agent-comms/src/transports/cli.ts:123:  // override means "unset this var in the child" (codex needs OPENAI_API_KEY removed
./skills/agent-comms/src/transports/cli.ts:124:  // entirely to fall back to OAuth — setting "" is fragile).
./skills/agent-comms/src/errors.ts:35:  AUTH_EXPIRED_OAUTH: {
./skills/agent-comms/src/errors.ts:36:    title: "OAuth token expired",
./skills/agent-comms/src/errors.ts:37:    description: "Agent has OAuth auth that has expired.",
./skills/agent-comms/src/parsers/codex.ts:5:// Codex stderr signatures for OAuth expiry, per A7 research. Matched
./skills/agent-comms/src/parsers/codex.ts:8:const OAUTH_EXPIRY_RE = /refresh token|authorization session.*expired|token exchange failed/i;
./skills/agent-comms/src/parsers/codex.ts:12:    if (OAUTH_EXPIRY_RE.test(stderr)) {
./skills/agent-comms/src/parsers/codex.ts:15:        error: makeError("AUTH_EXPIRED_OAUTH", { message: stderr.trim() }),
./skills/agent-comms/templates/registry.yaml:58:    auth_mode: oauth
./skills/agent-comms/templates/registry.yaml:82:    auth_mode: oauth
./skills/agent-comms/templates/registry.yaml:91:      OPENAI_API_KEY: null
./skills/agent-comms/SKILL.md:95:> **Historical note — Claude `--remote-control` and paste-buffer:** Earlier versions of `tomoji sessions claude <name>` always added `--remote-control <name>`, which routes user input through Anthropic's cloud relay instead of the terminal stdin. The paste-buffer transport writes to stdin, so pasted messages never reached the model in remote-control mode. **The default was flipped in this PR** — `tomoji sessions claude` no longer adds `--remote-control` automatically, so any sessions-skill-spawned Claude is paste-bridge friendly out of the box. Anyone who explicitly opts in via `tomoji sessions claude <name> --remote-control` (or `--rc`) for claude.ai/code session sync is the only audience that still hits this routing — and they should expect it. Older sessions launched with the previous default still need to be respawned (or fronted by `tomoji sessions new <name> --cmd 'claude'`) to be reachable via paste-buffer.
./skills/agent-comms/SKILL.md:328:3. **Do NOT use --bare for Claude Code.** The `--bare` flag strips OAuth keychain reads and causes auth failures. Use the default flags from the registry.
./skills/agent-comms/SKILL.md:329:4. **Unset OPENAI_API_KEY for Codex** to avoid API billing. Use the codex-oauth-harness wrapper.
./skills/agent-comms/package.json:4:  "private": true,
./skills/agent-comms/tests/fixtures/claude_ok.json:1:{"type":"result","subtype":"success","is_error":false,"duration_ms":2108,"num_turns":1,"result":"ok","stop_reason":"end_turn","session_id":"c1","total_cost_usd":0.1,"usage":{"input_tokens":1,"output_tokens":1},"modelUsage":{"claude-opus-4-6":{"inputTokens":1}}}
./skills/agent-comms/tests/fixtures/cursor_ok.json:1:{"type":"result","subtype":"success","is_error":false,"duration_ms":9605,"result":"ok","session_id":"cu1","usage":{"inputTokens":10,"outputTokens":1}}
./skills/agent-comms/tests/fixtures/codex_stream.jsonl:4:{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":1}}
./skills/agent-comms/tests/contracts/codex-paste-adapter.test.ts:35:      "› Reply with exactly: TOKEN_X", // echo line
./skills/agent-comms/tests/contracts/codex-paste-adapter.test.ts:36:      "• TOKEN_X",                      // response
./skills/agent-comms/tests/contracts/codex-paste-adapter.test.ts:38:    const result = codexAdapter.stripEcho(newLines, "Reply with exactly: TOKEN_X");
./skills/agent-comms/tests/contracts/codex-paste-adapter.test.ts:39:    expect(result).toEqual(["• TOKEN_X"]);
./skills/agent-comms/tests/contracts/codex-paste-adapter.test.ts:43:    const newLines = ["• TOKEN_X without echo line above"];
./skills/agent-comms/tests/contracts/codex-paste-adapter.test.ts:44:    const result = codexAdapter.stripEcho(newLines, "Reply with exactly: TOKEN_X");
./skills/agent-comms/tests/contracts/codex-paste-adapter.test.ts:45:    expect(result).toEqual(["• TOKEN_X without echo line above"]);
./skills/agent-comms/tests/contracts/codex-auth-expired.test.ts:4:test("codex parser classifies 'refresh token' stderr as AUTH_EXPIRED_OAUTH (A7)", () => {
./skills/agent-comms/tests/contracts/codex-auth-expired.test.ts:5:  const stderr = "Error: refresh token has expired. Please re-authenticate.";
./skills/agent-comms/tests/contracts/codex-auth-expired.test.ts:7:  expect(r.error?.code).toBe("AUTH_EXPIRED_OAUTH");
./skills/agent-comms/tests/contracts/codex-auth-expired.test.ts:8:  expect(r.error?.message).toContain("refresh token");
./skills/agent-comms/tests/contracts/codex-auth-expired.test.ts:11:test("codex parser classifies 'authorization session expired' stderr as AUTH_EXPIRED_OAUTH", () => {
./skills/agent-comms/tests/contracts/codex-auth-expired.test.ts:14:  expect(r.error?.code).toBe("AUTH_EXPIRED_OAUTH");
./skills/agent-comms/tests/contracts/codex-auth-expired.test.ts:17:test("codex parser classifies 'token exchange failed' stderr as AUTH_EXPIRED_OAUTH", () => {
./skills/agent-comms/tests/contracts/codex-auth-expired.test.ts:18:  const stderr = "OAuth token exchange failed: 401";
./skills/agent-comms/tests/contracts/codex-auth-expired.test.ts:20:  expect(r.error?.code).toBe("AUTH_EXPIRED_OAUTH");
./skills/agent-comms/tests/contracts/resume-args-strip.test.ts:77:test("strip is defensive: if next token is itself a flag, only the strip-flag is removed", () => {
./skills/agent-comms/tests/contracts/resume-args-strip.test.ts:86:test("strip handles flag at end of args (no following token)", () => {
./skills/agent-comms/tests/contracts/extract-response.test.ts:66:      "❯ PROBE_TOKEN",                      // echo, but BEFORE before.length-th contentful line
./skills/agent-comms/tests/contracts/extract-response.test.ts:72:    const got = _extractResponse(post, baseline, "PROBE_TOKEN", adapter);
./skills/agent-comms/tests/contracts/tmux-helpers-from-tmuxwatch.test.ts:4:// Patterns adapted from steipete/tmuxwatch internal/tmux/errors.go.
./skills/agent-comms/tests/contracts/tmux-helpers-from-tmuxwatch.test.ts:5:// See: https://github.com/steipete/tmuxwatch/blob/main/internal/tmux/errors.go
./skills/agent-comms/tests/contracts/tmux-helpers-from-tmuxwatch.test.ts:16:    expect(isNoTmuxServerError("error connecting to /private/tmp/tmux-501/default (No such file or directory)")).toBe(true);
./skills/agent-comms/tests/contracts/codex-resume-cwd.test.ts:52:    auth_mode: "oauth",
./skills/agent-comms/tests/contracts/cursor-paste-adapter.test.ts:54:      "│ Reply with exactly: TOKEN_CR │", // echo line (Cursor's bordered input box)
./skills/agent-comms/tests/contracts/cursor-paste-adapter.test.ts:55:      "TOKEN_CR",                          // response
./skills/agent-comms/tests/contracts/cursor-paste-adapter.test.ts:57:    const result = cursorAdapter.stripEcho(newLines, "Reply with exactly: TOKEN_CR");
./skills/agent-comms/tests/contracts/cursor-paste-adapter.test.ts:58:    expect(result).toEqual(["TOKEN_CR"]);
./skills/agent-comms/tests/contracts/cursor-paste-adapter.test.ts:62:    const newLines = ["TOKEN_CR without echo line above"];
./skills/agent-comms/tests/contracts/cursor-paste-adapter.test.ts:63:    const result = cursorAdapter.stripEcho(newLines, "Reply with exactly: TOKEN_CR");
./skills/agent-comms/tests/contracts/cursor-paste-adapter.test.ts:64:    expect(result).toEqual(["TOKEN_CR without echo line above"]);
./skills/agent-comms/tests/contracts/openclaw-paste-adapter.test.ts:38:      "Reply with exactly: TOKEN_OC", // echo line (plain — no prefix)
./skills/agent-comms/tests/contracts/openclaw-paste-adapter.test.ts:39:      "TOKEN_OC",                      // response
./skills/agent-comms/tests/contracts/openclaw-paste-adapter.test.ts:41:    const result = openclawAdapter.stripEcho(newLines, "Reply with exactly: TOKEN_OC");
./skills/agent-comms/tests/contracts/openclaw-paste-adapter.test.ts:42:    expect(result).toEqual(["TOKEN_OC"]);
./skills/agent-comms/tests/contracts/openclaw-paste-adapter.test.ts:46:    const newLines = ["TOKEN_OC without echo line above"];
./skills/agent-comms/tests/contracts/openclaw-paste-adapter.test.ts:47:    const result = openclawAdapter.stripEcho(newLines, "Reply with exactly: TOKEN_OC");
./skills/agent-comms/tests/contracts/openclaw-paste-adapter.test.ts:48:    expect(result).toEqual(["TOKEN_OC without echo line above"]);
./skills/agent-comms/tests/integration/errors.test.ts:7:    "AUTH_FAILED", "AUTH_EXPIRED_OAUTH", "KEYCHAIN_LOCKED",
./skills/agent-comms/references/security.md:40:- **Codex `OPENAI_API_KEY` blanking.** We set `env_override: {OPENAI_API_KEY: ""}` in the Codex registry entry to force OAuth and avoid API billing. See `transport-reference.md` for details.
./skills/agent-comms/references/security.md:41:- **OpenClaw tokens.** Local gateway requires no token. Remote: pass `--token-file <path>` instead of `--token <value>` to keep the token out of shell history.
./skills/agent-comms/tests/integration/_live-helper.ts:63:    cursor: 8000, // adapter handles trust prompt internally; 8s for prompt + post-trust startup
./skills/agent-comms/references/transport-reference.md:25:**Auth:** Local gateway needs no token. Remote: `--token <token>` or `--token-file <path>`.
./skills/agent-comms/references/transport-reference.md:54:**Auth:** Uses existing claude.ai OAuth. Verify with `claude auth status`.
./skills/agent-comms/references/transport-reference.md:56:**Warning:** Do NOT use `--bare`. It strips OAuth keychain reads and causes authentication failures.
./skills/agent-comms/references/transport-reference.md:60:- Uses caller's Anthropic subscription quota
./skills/agent-comms/references/transport-reference.md:71:**To force OAuth (avoid API billing):**
./skills/agent-comms/references/transport-reference.md:73:echo "YOUR MESSAGE" | env -u OPENAI_API_KEY codex exec --json --ephemeral -o /tmp/agent-comms-codex-response.txt
./skills/agent-comms/references/transport-reference.md:80:  - Usage: `{"type":"turn.completed","usage":{"input_tokens":N,"output_tokens":N}}`
./skills/agent-comms/references/transport-reference.md:88:**Auth:** Uses chatgpt.com OAuth via `~/.codex/auth.json`. Unset `OPENAI_API_KEY` to force OAuth.
./skills/agent-comms/references/transport-reference.md:115:- Usage: `usage.inputTokens`, `usage.outputTokens`, `usage.cacheReadTokens`, `usage.cacheWriteTokens`
./skills/agent-comms/references/transport-reference.md:120:{"type":"result","subtype":"success","is_error":false,"duration_ms":16239,"duration_api_ms":16239,"result":"TEST_OK","session_id":"c13eaa8a-6921-43d6-bea6-501df478f709","request_id":"d9312494-e4fd-45f5-bd09-2388c05b0ce2","usage":{"inputTokens":83992,"outputTokens":23,"cacheReadTokens":6400,"cacheWriteTokens":0}}
./skills/agent-comms/references/transport-reference.md:238:  through Anthropic's cloud relay instead of stdin. `paste-buffer` writes to
./skills/agent-comms/references/transport-reference.md:289:### Claude `--bare` breaks OAuth
./skills/agent-comms/references/transport-reference.md:290:Do NOT use `--bare` with `claude -p`. It strips the OAuth keychain read and causes immediate auth failure. Use the default flags: `claude -p --output-format json --no-session-persistence`.
./skills/agent-comms/references/transport-reference.md:292:### Codex `OPENAI_API_KEY` env leak
./skills/agent-comms/references/transport-reference.md:293:If `OPENAI_API_KEY` is set in the environment, Codex routes to the OpenAI API and bills your account. Always blank it: `env -u OPENAI_API_KEY codex exec ...`. The registry `env_override: {OPENAI_API_KEY: ""}` field handles this automatically when using the skill.
./skills/agent-comms/references/troubleshooting.md:13:| `AUTH_EXPIRED_OAUTH` | OAuth token expired | Claude: `claude /login` — Codex: re-authenticate at chatgpt.com |
./skills/agent-comms/references/troubleshooting.md:46:Should print `chatgpt`. If `OPENAI_API_KEY` is set, unset it: `env -u OPENAI_API_KEY`.
./README.md:24:Before publishing or syncing externally, run a privacy/security audit over the file list and contents. This repo should not contain credentials, private transcripts, machine-local config, customer data, or personal workspace memory.

## Conclusion

No credentials, personal identifiers, private workspace memory, or private channel IDs were found after sanitization. Remaining hits are generic code/docs references such as OAuth error handling, token-file guidance, npm package private=true, and /private/tmp in a tmux error fixture.

## Verification rerun — 2026-05-10

- `audit_skill.py skills/agent-comms/SKILL.md`: PASS
- `audit_skill.py skills/tmux/SKILL.md`: PASS
- `bash -n skills/tmux/scripts/find-sessions.sh`: PASS
- `bash -n skills/tmux/scripts/wait-for-text.sh`: PASS
- `bash -n skills/agent-comms/bin/agent-comms`: PASS
- Personal/company/channel identifier scan: PASS
- Credential-looking regex scan: PASS
