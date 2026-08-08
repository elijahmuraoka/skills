/**
 * Derive a replayable launch spec (`cmd` + `repo`) from a *live* tmux pane.
 *
 * Why this exists
 * ---------------
 * `sessions resurrect` recreates dead sessions by replaying `entry.cmd` from
 * the registry with `entry.repo` as the working directory. Sessions created by
 * `sessions new` store both. Sessions brought in by `sessions adopt` stored
 * neither — so a hand-built fleet (tmux new-session + send-keys, then adopt)
 * was silently un-resurrectable.
 *
 * That is not hypothetical: a 2026-07-28 kernel panic killed a 22-session
 * fleet whose registry had 0/22 entries with `cmd`, making `resurrect` a no-op
 * and forcing a manual recovery.
 *
 * Safety model
 * ------------
 * A stored `cmd` is later handed to `tmux new-session`, which runs it through
 * a shell — including from a boot-time launchd job. `ps` output is a lossy,
 * space-flattened rendering of argv with all quoting erased, so a captured
 * string is NOT trustworthy input. Three rules keep this safe:
 *
 *   1. Only commands whose binary is a *known agent* are stored. Anything else
 *      (a shell, `vim`, `psql postgres://user:pw@host`) yields `cmd: null`,
 *      which is exactly the pre-existing behaviour — never a wrong replay.
 *   2. Every environment assignment is dropped, and credential-shaped tokens
 *      poison the whole capture (`cmd: null`) rather than being silently kept.
 *   3. The result must round-trip through `shellSplit` — the same deliberately
 *      tiny grammar the rest of the codebase uses — and is re-emitted with
 *      `shellJoin`. Anything containing shell metacharacters fails to parse and
 *      is discarded, so a `;` recovered from `ps` can never execute on replay.
 *
 * Known limit — capture replays the invocation, not the conversation: a pane
 * running plain `claude` (no `--resume`) is stored and replayed as plain
 * `claude`, so it comes back as a FRESH conversation rather than the one that
 * was in it. Synthesizing a `--resume <uuid>` here would be worse, not better:
 * the detector's session id is `'pending'` until the first turn is written, and
 * `--resume` resolves a transcript through the *launch* cwd, which need not be
 * the cwd observed at adopt time — a mismatch resurrects an empty session that
 * merely looks restored. Spawn via `tomoji sessions claude <name> --resume …`
 * if you need the conversation itself to survive.
 *
 * Known fidelity limit: `ps` joins argv with spaces and gives no way to
 * recover the original boundaries, so an argument that *contained* whitespace
 * comes back as several tokens. `claude --append-system-prompt "review this"`
 * is stored as three tokens and replays as `--append-system-prompt=review`
 * plus two positionals. The guarantee above is that a capture is never
 * *unsafe*, not that it is always *faithful*. Reading true argv would need a
 * platform API (`KERN_PROCARGS2`) that no macOS CLI exposes, and any heuristic
 * that rejected bare positionals would also reject `codex exec`, `codex
 * resume`, and `hermes serve` — trading a rare wrong replay for the common
 * un-resurrectable one this module exists to fix.
 *
 * These helpers are pure (process/filesystem access is injected) so the
 * argv-reconstruction rules can be unit-tested without a live tmux server.
 */

import type { PsRow } from './agents/types.js';
import { descendantsOf, isDeniedBinary } from './agents/types.js';
import { shellJoin, shellSplit } from './agents/shell-command.js';

/**
 * Shells. Walked past like any wrapper, but NOT kept in the stored command:
 * `ps` has already erased the quoting that made `zsh -ic 'claude …'` a single
 * argument, so replaying it would hand the shell a mangled `-c` payload.
 */
const SHELL_BINARIES = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh']);

/**
 * Non-shell wrappers. These ARE kept: `env -u ANTHROPIC_API_KEY claude` is a
 * deliberate auth scrub that must survive into the replay.
 */
// Note: `timeout` and `script` take a positional operand (a duration, a
// logfile) that this walk does not consume, so those forms resolve to null and
// capture nothing rather than capturing something wrong. That is the same
// fail-closed result as before this feature existed; nothing in the fleet uses
// them, so consuming per-wrapper operand arity is not worth the complexity.
const ENV_WRAPPER_BINARIES = new Set([
  'env', 'nohup', 'stdbuf', 'script', 'time', 'timeout',
]);

/** Interpreter/wrapper binaries that are never the agent command themselves. */
const WRAPPER_BINARIES = new Set([...SHELL_BINARIES, ...ENV_WRAPPER_BINARIES]);

/**
 * Interpreters that front a real agent entrypoint, e.g. Hermes runs as
 * `…/.venv/bin/python3 …/bin/hermes serve` and codex can appear as
 * `node …/codex`. The detectors in `agents/` already accept these forms
 * (`hermes.ts` matches `python3 …/hermes`, `codex.ts` matches `node .*\/codex`),
 * so capture has to as well or those sessions stay un-resurrectable.
 *
 * Unlike shells these are KEPT in the stored command — the interpreter is how
 * the entrypoint runs — and unlike env wrappers they are only walked past when
 * the next token really is an allowlisted agent, so `node server.js` is still
 * rejected.
 */
const INTERPRETER_BINARIES = new Set([
  'node', 'bun', 'deno', 'python', 'python2', 'python3',
]);

function isInterpreter(base: string): boolean {
  // Also match versioned CPython names like `python3.11`.
  return INTERPRETER_BINARIES.has(base) || /^python\d+(\.\d+)*$/.test(base);
}

/**
 * Binaries whose invocation we are willing to persist and replay.
 *
 * Deliberately an allowlist, not "anything that isn't a shell". A pane's
 * foreground process at adopt time is whatever the user happened to be running
 * — `vim`, `htop`, a `psql` URL with an inline password — and storing that
 * would both leak it and make `resurrect` replay the wrong thing forever.
 *
 * Must stay in sync with the detectors in `agents/`; `launch-spec.test.ts`
 * asserts every non-shell adapter is represented here.
 */
export const KNOWN_AGENT_BINARIES: ReadonlySet<string> = new Set([
  'claude',
  'codex',
  'hermes',
  'openclaw',
  'cursor-agent',
]);

/**
 * Value shapes that are credentials no matter which flag carries them. A
 * command containing one is not stored at all — redacting the value would
 * leave a `cmd` that no longer works, which is worse than storing nothing.
 */
// Anchored at a token boundary: an unanchored /sk-…/ matches inside ordinary
// words (`risk-management-improvements`), which would poison a perfectly good
// capture and silently make the session un-resurrectable.
const CREDENTIAL_VALUE_PATTERNS = [
  /(^|[^A-Za-z0-9])sk-[A-Za-z0-9_-]{12,}/,
  /(^|[^A-Za-z0-9])ghp_[A-Za-z0-9]{12,}/,
  /(^|[^A-Za-z0-9])gho_[A-Za-z0-9]{12,}/,
  /(^|[^A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{10,}/,
  /(^|[^A-Za-z0-9])AKIA[0-9A-Z]{12,}/,
  /\/\/[^/\s:@]+:[^/\s@]+@/, // URL userinfo: scheme://user:password@host
];

/**
 * Flags whose *value* is a credential regardless of its shape. Value-shape
 * detection alone misses `--token 7f3a9c2e…` and `--password hunter2`, and
 * `--token <value>` is a real flag on agents in this allowlist — this repo's
 * own agent-comms security notes warn about it leaking into shell history.
 * Capture would add a second, durable sink, so poison instead.
 */
const CREDENTIAL_FLAGS = new Set([
  '--token', '--api-key', '--apikey', '--oauth-token', '--auth-token',
  '--password', '--passphrase', '--secret', '--access-key', '--otp',
]);

/** `NAME=value`, the form every inherited-secret report lands in. */
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

export interface LaunchSpec {
  /** Full argv of the agent process, safe to replay. null when undetectable. */
  cmd: string | null;
  /** Working directory to replay it from. null when undetectable. */
  repo: string | null;
}

export interface DeriveLaunchSpecInput {
  /** Foreground pid of the tmux pane. */
  pane_pid: number;
  /** One system-wide `ps` snapshot, as captured by the caller. */
  ps_lines: PsRow[];
  /**
   * Pid of the already-detected agent process, when the caller knows it.
   * Preferred over descendant-walking because it is identity-verified.
   */
  agent_process_id?: number | null;
  /** Injected cwd reader (lsof / /proc). Returns null when unavailable. */
  readCwd: (pid: number) => string | null;
  /** Fallback cwd when the process cwd cannot be read (e.g. tmux pane path). */
  fallbackCwd?: string | null;
}

/**
 * Return the known-agent binary name `args` invokes, or null.
 *
 * Walks past `env`/`nohup` wrapper layers and their flags so
 * `env -u ANTHROPIC_API_KEY claude --resume x` resolves to `claude`.
 */
export function resolveAgentBinary(args: string): string | null {
  return resolveAgentInvocation(args)?.binary ?? null;
}

export interface AgentInvocation {
  /** Allowlisted binary basename, e.g. `claude`. */
  binary: string;
  /** Tokenized argv of the whole `ps` line. */
  argv: string[];
  /** Index of the agent binary within `argv`. */
  binaryIndex: number;
  /**
   * First token to keep when storing the command. Equals 0 when the only
   * wrappers were env-style (which must survive), and `binaryIndex` once a
   * shell was walked past (whose `-c` payload cannot be reconstructed).
   */
  keepFrom: number;
}

/**
 * Resolve `args` to an allowlisted agent invocation, or null.
 *
 * Walks past wrapper layers, distinguishing the two kinds: env-style wrappers
 * are preserved in the stored command, shells are dropped.
 */
export function resolveAgentInvocation(args: string): AgentInvocation | null {
  if (isDeniedBinary(args)) return null;
  const argv = splitArgs(args);
  let i = 0;
  let keepFrom = 0;
  while (i < argv.length) {
    // Leading `FOO=bar` assignments are a shell-style env prefix, not the
    // command. Skip them the way a shell would, so `FOO=bar claude` still
    // resolves to `claude` (sanitizeCommand then drops the assignment).
    if (ENV_ASSIGNMENT.test(argv[i])) { i += 1; continue; }
    const base = basename(argv[i]);
    if (!WRAPPER_BINARIES.has(base)) break;
    const isShell = SHELL_BINARIES.has(base);
    i += 1;
    // Skip flags belonging to the wrapper (e.g. `env -u FOO -i`).
    while (i < argv.length && argv[i].startsWith('-')) {
      const flag = argv[i];
      i += 1;
      // `-u NAME` takes a value.
      if (flag === '-u' && i < argv.length) i += 1;
    }
    // Skip `FOO=bar` assignments that follow `env`.
    while (i < argv.length && ENV_ASSIGNMENT.test(argv[i])) i += 1;
    // Everything up to here belonged to a shell — drop it from the replay.
    if (isShell) keepFrom = i;
  }
  if (i >= argv.length) return null;

  // An interpreter fronting an allowlisted entrypoint: step over it, but only
  // when what follows really is an agent, so `node server.js` stays rejected.
  if (isInterpreter(basename(argv[i]))) {
    let j = i + 1;
    while (j < argv.length && argv[j].startsWith('-')) j += 1;
    if (j < argv.length && KNOWN_AGENT_BINARIES.has(basename(argv[j]))) {
      return { binary: basename(argv[j]), argv, binaryIndex: j, keepFrom };
    }
    return null;
  }

  const binary = basename(argv[i]);
  if (!KNOWN_AGENT_BINARIES.has(binary)) return null;
  return { binary, argv, binaryIndex: i, keepFrom };
}

/** True when `args` invokes a known agent binary. */
export function isAgentCommand(args: string): boolean {
  return resolveAgentInvocation(args) !== null;
}

/**
 * Turn a raw `ps args` string into a command that is safe to persist and
 * replay, or null when it cannot be made safe.
 *
 * Drops every `NAME=value` environment assignment while preserving `env -u
 * KEY` scrubs — those are deliberate intent (they force subscription auth) and
 * must survive. Returns null when the command carries a credential-shaped
 * token or fails to parse as a simple argv.
 */
export function sanitizeCommand(args: string): string | null {
  const invocation = resolveAgentInvocation(args);
  // Nothing that is not an allowlisted agent is ever storable. deriveLaunchSpec
  // already gates on this, but the function is named as if it sanitizes any
  // command — returning a runnable `rm -rf …` to a future caller would be a
  // trap.
  if (!invocation) return null;
  const { argv, keepFrom, binaryIndex } = invocation;

  const kept = argv.slice(keepFrom).filter((tok, offset) => {
    const absolute = keepFrom + offset;
    // Assignments are only environment assignments BEFORE the binary. After
    // it, `key=value` is an ordinary argument — dropping `-c model=high`'s
    // value would silently replay a different command.
    if (absolute >= binaryIndex) return true;
    return !ENV_ASSIGNMENT.test(tok) && !tok.startsWith('=');
  });
  if (kept.length === 0) return null;
  if (kept.some((tok) => CREDENTIAL_VALUE_PATTERNS.some((re) => re.test(tok)))) {
    return null;
  }
  // `--token X` and `--token=X` both carry a secret we cannot recognise by
  // shape. Redacting would leave a command that no longer works, so refuse the
  // whole capture, as with credential-shaped values.
  const carriesCredentialFlag = kept.some((tok, i) => {
    const eq = tok.indexOf('=');
    if (eq > 0 && CREDENTIAL_FLAGS.has(tok.slice(0, eq))) return true;
    return CREDENTIAL_FLAGS.has(tok) && i + 1 < kept.length;
  });
  if (carriesCredentialFlag) return null;
  // `ps` erased the original quoting. Re-parse with the strict grammar used
  // everywhere else: anything with shell metacharacters fails here and is
  // discarded rather than becoming syntax when tmux replays it.
  const parsed = shellSplit(kept.join(' '));
  if (!parsed || parsed.length === 0) return null;
  return shellJoin(parsed);
}

/**
 * Find the agent process for a pane and return a replayable `{cmd, repo}`.
 *
 * Resolution order for the process:
 *   1. `agent_process_id` when supplied (already identity-verified by the
 *      caller's detector) — authoritative.
 *   2. The shallowest known-agent process at or below `pane_pid`. The pane's
 *      own foreground process is checked first: `tmux new-session 'claude …'`
 *      execs the agent directly into the pane, so it has no descendants at
 *      all. Every other walker in `agents/` does the same.
 *
 * Returns `{cmd: null, repo: null}` when no known agent is running, which
 * callers treat as "leave the registry fields alone".
 */
export function deriveLaunchSpec(input: DeriveLaunchSpecInput): LaunchSpec {
  const { pane_pid, ps_lines, agent_process_id, readCwd, fallbackCwd } = input;

  let row: PsRow | undefined;
  if (agent_process_id != null) {
    const detectedRow = ps_lines.find((r) => r.pid === agent_process_id);
    // Re-check the allowlist even on the trusted path. Detectors are supposed
    // to only claim agents, but four of the five match loosely, and rule 1 of
    // this file's safety model must hold as a check, not a convention.
    if (detectedRow && isAgentCommand(detectedRow.args)) row = detectedRow;
  }
  if (!row) {
    const root = ps_lines.find((r) => r.pid === pane_pid);
    // Root first, then BFS descendants: shallowest known agent wins, so the
    // agent is chosen over a tool subprocess it spawned.
    const candidates = [
      ...(root ? [root] : []),
      ...descendantsOf(pane_pid, ps_lines),
    ];
    row = candidates.find((r) => isAgentCommand(r.args));
  }
  if (!row) return { cmd: null, repo: null };

  const cmd = sanitizeCommand(row.args);
  // A repo without a cmd is not replayable and would make `resurrect` open a
  // bare shell, so the pair is all-or-nothing.
  if (!cmd) return { cmd: null, repo: null };

  const repo = readCwd(row.pid) ?? fallbackCwd ?? null;
  // Symmetric with the check above: a cmd without a repo is equally unusable.
  // `prune` would protect the row (it has a cmd), `resurrect` would reject it
  // ("repo missing"), and re-adopting preserves the bad pair instead of
  // retrying — a row that can neither be restored nor repaired.
  if (!repo) return { cmd: null, repo: null };
  return { cmd, repo };
}

/**
 * Basename without a directory prefix.
 *
 * Also strips the leading `-` that login shells put in argv[0] (`-zsh`,
 * `-bash`), which is how a pane's own interactive shell shows up in `ps`.
 * Without this, `-zsh` reads as an agent binary named "-zsh".
 */
function basename(p: string): string {
  const i = p.lastIndexOf('/');
  const base = i === -1 ? p : p.slice(i + 1);
  return base.startsWith('-') ? base.slice(1) : base;
}

/**
 * Split a `ps args` string on unquoted whitespace, preserving quoted runs.
 * `ps` output is already flattened, so this is a best-effort tokenizer used
 * only for prefix/secret inspection — `sanitizeCommand` re-parses the result
 * with the strict `shellSplit` grammar before anything is persisted.
 */
export function splitArgs(args: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (const ch of args) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}
