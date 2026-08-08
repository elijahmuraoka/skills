import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentAdapter, AgentDetector, AgentSession, AgentSpawnOpts, DetectInput } from './types.js';
import { alreadyHasFlag } from './flags.js';
import { shellJoin, shellSplit } from './shell-command.js';
import { descendantsOf, isDeniedBinary } from './types.js';

const CLAUDE_REMOTE_CONTROL_CREDENTIAL_ENV = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
] as const;

const CLAUDE_REMOTE_CONTROL_AUTH_PREFIX =
  `env ${CLAUDE_REMOTE_CONTROL_CREDENTIAL_ENV.map((key) => `-u ${key}`).join(' ')} `;
const CLAUDE_REMOTE_CONTROL_CREDENTIAL_SET = new Set<string>(
  CLAUDE_REMOTE_CONTROL_CREDENTIAL_ENV,
);

export interface LocatedConversation {
  cwd: string;
  /**
   * Source the cwd came from. For `session-record` and `jsonl-*` strategies this
   * is the absolute path of the file. For `running-process` it's `pid:<n>`.
   */
  file: string;
  /** Which strategy resolved the lookup. Useful for debugging / observability. */
  strategy: 'session-record' | 'running-process' | 'jsonl-summary' | 'jsonl-custom-title';
}

/**
 * Optional injection points for {@link locateClaudeConversation}, used by
 * tests so they don't pick up arbitrary `claude` processes running on the
 * machine. Production callers leave it undefined.
 */
export interface LocateOpts {
  /**
   * Pre-captured `ps -wwax -o pid=,command=` output. When set, strategy 2
   * uses this string instead of spawning `ps`. Pass `''` to disable strategy
   * 2 entirely (no running-process scan).
   */
  psOutput?: string;
}

/**
 * Locate a Claude Code conversation's original cwd by name.
 *
 * Sources, in priority order:
 *   1. `~/.claude/sessions/<pid>.json` — per-pid records for currently/recently
 *      active conversations. `{ pid, sessionId, cwd, name, ... }`. The `name`
 *      field is the resume-picker label, written when Claude is launched with
 *      `--name <n>` or after an in-session `/rename`.
 *   2. Running `claude` processes whose command line contains
 *      `--remote-control <name>` (or `--rc`) but whose session record is
 *      missing the `name` field — e.g. external launches that didn't pass
 *      `--name`, or any pre-fix toolkit spawns. We get the cwd via `lsof`
 *      (macOS-portable) or `/proc/<pid>/cwd` (Linux fallback).
 *   3. `~/.claude/projects/<slug>/<uuid>.jsonl` — durable conversation logs.
 *      The conversation name is stored on a `{"type":"custom-title",
 *      "customTitle":"..."}` line, NOT on the first line. Older or auto-named
 *      conversations may instead use a first-line `summary`/`title` field, or
 *      be identifiable only by their filename prefix.
 *
 * Strategy 1 alone misses externally-launched conversations whose process is
 * running but whose session record has no `name` field. Strategy 2 catches
 * those. Strategy 3 is the durable fallback for conversations whose process
 * has already exited.
 *
 * Returns null if no match. Picks the most recent match when there are
 * multiple (by `updatedAt` for session records, by file mtime for JSONL).
 */
export function locateClaudeConversation(
  name: string,
  home: string = os.homedir(),
  opts: LocateOpts = {},
): LocatedConversation | null {
  // Strategy 1: scan ~/.claude/sessions/*.json by `name` field.
  const sessionRecord = locateBySessionRecord(name, home);
  if (sessionRecord) return sessionRecord;

  // Strategy 2: scan running `claude` processes for `--remote-control <name>`.
  const runningProcess = locateByRunningProcess(name, opts.psOutput);
  if (runningProcess) return runningProcess;

  // Strategy 3: scan ~/.claude/projects/*/*.jsonl for customTitle / summary / title / filename.
  return locateByJsonlSummary(name, home);
}

interface SessionRecord {
  cwd?: string;
  name?: string;
  updatedAt?: number;
  startedAt?: number;
}

function locateBySessionRecord(name: string, home: string): LocatedConversation | null {
  const sessionsDir = path.join(home, '.claude', 'sessions');
  if (!fs.existsSync(sessionsDir)) return null;

  let entries: string[];
  try {
    entries = fs.readdirSync(sessionsDir);
  } catch {
    return null;
  }

  let best: { cwd: string; file: string; updatedAt: number } | null = null;

  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const file = path.join(sessionsDir, entry);
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const rec = JSON.parse(raw) as SessionRecord;
      if (rec.name === name && rec.cwd) {
        const ts = rec.updatedAt ?? rec.startedAt ?? 0;
        if (!best || ts > best.updatedAt) {
          best = { cwd: rec.cwd, file, updatedAt: ts };
        }
      }
    } catch {
      /* skip unparseable */
    }
  }

  return best ? { cwd: best.cwd, file: best.file, strategy: 'session-record' } : null;
}

// ── Strategy 2: scan running claude processes ────────────────────────────────

/**
 * Find a currently-running `claude` process whose command line contains
 * `--remote-control <name>` (or `--rc <name>` / `--remote-control=<name>`),
 * and return its cwd.
 *
 * Catches the case where Claude was launched without `--name <name>` so the
 * session record (`~/.claude/sessions/<pid>.json`) has no `name` field. In
 * that case strategy 1 (session-record by name) misses, but the process is
 * still running and findable on the proc table.
 *
 * cwd extraction order:
 *   1. `lsof -a -p <pid> -d cwd -F n` — works on macOS and Linux when lsof
 *      is installed (default on macOS).
 *   2. `readlink /proc/<pid>/cwd` — Linux fallback when lsof isn't around.
 *
 * Any failure (ps not available, no match, lsof error) returns null and lets
 * the caller fall through to strategy 3.
 */
function locateByRunningProcess(
  name: string,
  injectedPsOutput?: string,
): LocatedConversation | null {
  // Test injection: empty string disables the strategy entirely. Any other
  // string is used as-is. Undefined means "really run ps".
  if (injectedPsOutput === '') return null;
  let psOut: string;
  if (typeof injectedPsOutput === 'string') {
    psOut = injectedPsOutput;
  } else {
    try {
      // -wwax: wide output (no truncation), all processes incl. other users
      //   ignored on systems where -a means "all" — both modes get our own
      //   claude which is what we want.
      psOut = execFileSync('ps', ['-wwax', '-o', 'pid=,command='], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      return null;
    }
  }

  const pids = parseRunningClaudeProcesses(psOut, name);
  // Pick the highest pid: on long-uptime systems pids wrap, but for fresh
  // launches in a session this is a reasonable proxy for "most recent".
  pids.sort((a, b) => b - a);
  for (const pid of pids) {
    const cwd = readPidCwd(pid);
    if (cwd) {
      return { cwd, file: `pid:${pid}`, strategy: 'running-process' };
    }
  }
  return null;
}

/**
 * Pure parser: given `ps` output (lines of `<pid> <command>`) and a session
 * name, return the pids of running `claude` processes whose command line
 * carries `--remote-control <name>` (or `--rc`, `--remote-control=`).
 *
 * Anchored on the flag — won't false-match on a name that happens to appear
 * elsewhere on the command line (e.g. as a path component or a different
 * arg's value).
 */
export function parseRunningClaudeProcesses(psOutput: string, name: string): number[] {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // After `--remote-control` (or `--rc`) followed by either a space or `=`,
  // require the exact name and then a word boundary (space or end-of-line).
  const rcRegex = new RegExp(`(?:^|\\s)--(?:remote-control|rc)(?:[\\s=])${escaped}(?:\\s|$)`);
  const pids: number[] = [];
  for (const rawLine of psOutput.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^(\d+)\s+(.+)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const cmd = match[2];
    // Only `claude` invocations. Match on the basename to handle absolute
    // paths like `/opt/homebrew/bin/claude` and shebanged wrappers.
    const argv0 = cmd.split(/\s+/)[0] ?? '';
    const argv0Base = path.basename(argv0);
    if (argv0Base !== 'claude' && !/^claude(?:\s|$)/.test(cmd)) continue;

    if (!rcRegex.test(cmd)) continue;
    pids.push(pid);
  }
  return pids;
}

/**
 * Read a process's cwd. Tries lsof first (works on macOS + Linux), falls
 * back to /proc/<pid>/cwd (Linux). Returns null on any failure — callers
 * fall through to a different locator strategy.
 */
function readPidCwd(pid: number): string | null {
  try {
    const out = execFileSync(
      'lsof',
      ['-a', '-p', String(pid), '-d', 'cwd', '-F', 'n'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    );
    // lsof -F n produces pairs:
    //   p<pid>
    //   n<cwd>
    for (const line of out.split('\n')) {
      if (line.startsWith('n') && line.length > 1) return line.slice(1);
    }
  } catch {
    /* fall through to /proc */
  }

  try {
    return fs.readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    return null;
  }
}

// ── Strategy 3: scan jsonl conversation logs ────────────────────────────────

interface JsonlMatch {
  cwd: string;
  file: string;
  mtime: number;
  strategy: 'jsonl-summary' | 'jsonl-custom-title';
}

function locateByJsonlSummary(name: string, home: string): LocatedConversation | null {
  const projectsRoot = path.join(home, '.claude', 'projects');
  if (!fs.existsSync(projectsRoot)) return null;

  let best: JsonlMatch | null = null;

  let projects: string[];
  try {
    projects = fs.readdirSync(projectsRoot);
  } catch {
    return null;
  }

  for (const project of projects) {
    const projectDir = path.join(projectsRoot, project);
    let stat;
    try {
      stat = fs.statSync(projectDir);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;

    let entries: string[];
    try {
      entries = fs.readdirSync(projectDir);
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.endsWith('.jsonl')) continue;
      const file = path.join(projectDir, entry);
      const match = scanJsonlForMatch(file, entry, name);
      if (match && (!best || match.mtime > best.mtime)) {
        best = match;
      }
    }
  }

  return best ? { cwd: best.cwd, file: best.file, strategy: best.strategy } : null;
}

/**
 * Scan a single JSONL conversation log for a name match. Returns the cwd and
 * which signal matched (customTitle vs first-line summary/title vs filename).
 *
 * Modern Claude writes the conversation name as a `custom-title` line that
 * lives somewhere inside the file (not on line 1). The cwd is on a different
 * line still (typically a `system`/`bridge_status` record). So we scan lines
 * until we have everything we need or exhaust the file.
 *
 * Fast-path: a `raw.includes` check on the file buffer rejects non-matching
 * files cheaply, so we don't pay JSON.parse for every line of every jsonl.
 */
function scanJsonlForMatch(
  file: string,
  entry: string,
  name: string,
): JsonlMatch | null {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }

  // Fast-skip: only files whose raw text contains the name (in any of the
  // candidate fields, or the filename) need full per-line parsing. The string
  // `JSON.stringify(name)` (e.g. `"tomoji-content-system"`) is what would
  // appear inside any json field carrying this name, so it's a tight prefilter.
  const quoted = JSON.stringify(name);
  const filenameMatch = entry.startsWith(name);
  if (!filenameMatch && !raw.includes(quoted)) return null;

  let cwd: string | null = null;
  let strategy: JsonlMatch['strategy'] | null = filenameMatch ? 'jsonl-summary' : null;

  // First-line summary/title check — preserves legacy behavior for older logs.
  const firstNewline = raw.indexOf('\n');
  const firstLine = firstNewline === -1 ? raw : raw.slice(0, firstNewline);
  if (firstLine) {
    try {
      const meta = JSON.parse(firstLine) as { cwd?: string; summary?: string; title?: string };
      if (meta.cwd) cwd = meta.cwd;
      if (
        (meta.summary && meta.summary.includes(name)) ||
        (meta.title && meta.title.includes(name))
      ) {
        strategy = 'jsonl-summary';
      }
    } catch {
      /* unparseable first line — fall through to per-line scan */
    }
  }

  // Per-line scan: find a `customTitle` exact match anywhere in the file, and
  // (if we don't already have one) the first `cwd`. Skip lines that obviously
  // can't carry the fields we want.
  if (!cwd || !strategy) {
    const lines = raw.split('\n');
    for (const line of lines) {
      if (!line) continue;
      const wantsTitle = !strategy && line.includes('"customTitle"');
      const wantsCwd = !cwd && line.includes('"cwd"');
      if (!wantsTitle && !wantsCwd) continue;

      let parsed: { cwd?: string; customTitle?: string };
      try {
        parsed = JSON.parse(line) as { cwd?: string; customTitle?: string };
      } catch {
        continue;
      }
      if (wantsTitle && parsed.customTitle === name) {
        strategy = 'jsonl-custom-title';
      }
      if (wantsCwd && parsed.cwd) {
        cwd = parsed.cwd;
      }
      if (cwd && strategy) break;
    }
  }

  if (!cwd || !strategy) return null;

  let mtime: number;
  try {
    mtime = fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
  return { cwd, file, mtime, strategy };
}

export const claudeAdapter: AgentAdapter = {
  name: 'claude',
  describe:
    'Spawn Claude Code; pass --remote-control (or --rc) to enable claude.ai/code session sync.',
  buildSpawn: (opts: AgentSpawnOpts, home: string = os.homedir()) => {
    const parts: string[] = ['claude'];
    const rawArgs = opts.rawArgs ?? [];
    const serverMode = rawArgs[0] === 'remote-control' || rawArgs[0] === 'rc';
    const misplacedServerIndex = findMisplacedRemoteControlServerIndex(rawArgs);
    if (misplacedServerIndex !== -1) {
      throw new Error(
        `Claude Remote Control server mode must be command-first: ` +
        `${rawArgs[misplacedServerIndex]} [options]`,
      );
    }
    if (
      serverMode &&
      (
        opts.resume ||
        hasResumeOption(rawArgs.slice(1))
      )
    ) {
      throw new Error(
        'Claude Remote Control server mode does not support --resume; ' +
        'use remote-control --session-id <id> or --continue',
      );
    }
    if (serverMode) {
      parts.push(rawArgs[0]);
    }

    // Note: `--remote-control` is NOT auto-added. It routes input through
    // Anthropic's cloud relay, which silently breaks paste-buffer transports
    // like agent-comms `send --name` (those write to the local stdin/tmux
    // buffer; under remote-control routing, the model never receives them).
    // The auto-add behavior dated from PR #74's era when claude.ai/code
    // session sync was the headline feature. PR #84 made stdin paste a
    // first-class transport, so the default flipped: pass `--remote-control`
    // (or `--rc`) explicitly via rawArgs when web-UI session sync is desired.
    // If the user passes it in rawArgs, it'll be appended below alongside the
    // rest of rawArgs.

    // Set --name so the conversation is self-identifying from the moment it
    // starts. Without this, Claude only writes `name` to
    // `~/.claude/sessions/<pid>.json` after a manual `/rename`, and the JSONL
    // never gets a `customTitle` line — so the locator can't find the
    // conversation by name even while it's still running. Auto-setting it on
    // spawn closes that gap. Skipped only if --resume is set (we're picking
    // up an existing conversation that already has a name) or if the user
    // already passed --name themselves.
    if (
      !opts.resume &&
      !alreadyHasFlag(rawArgs, '--name', '-n')
    ) {
      parts.push('--name', opts.name);
    }

    if (opts.resume && !alreadyHasFlag(rawArgs, '--resume')) {
      parts.push('--resume', opts.resume);
    }

    if (rawArgs.length > 0) {
      parts.push(
        ...rawArgs.slice(serverMode ? 1 : 0),
      );
    }

    let cwd = opts.repo ?? os.homedir();
    if (opts.resume) {
      const located = locateClaudeConversation(opts.resume, home);
      if (located) cwd = located.cwd;
    }

    const remoteControl = inspectRemoteControlArgs(rawArgs);
    const baseCmd = shellJoin(parts);
    const cmd = remoteControl
      ? `${CLAUDE_REMOTE_CONTROL_AUTH_PREFIX}${baseCmd}`
      : baseCmd;
    return {
      cwd,
      cmd,
      registryCmd: cmd,
      remoteControl,
    };
  },
};

// ── claudeDetector ────────────────────────────────────────────────────────────

const CLAUDE_SESSIONS_DIR = path.join(os.homedir(), '.claude', 'sessions');

export function readClaudeRegistryByPid(
  pid: number,
  processStartedAt: string | undefined,
  sessionsDir = CLAUDE_SESSIONS_DIR,
): { sessionId: string | null; cwd: string | null } {
  if (!processStartedAt || !fs.existsSync(sessionsDir)) {
    return { sessionId: null, cwd: null };
  }
  for (const file of fs.readdirSync(sessionsDir)) {
    if (!file.endsWith('.json')) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(sessionsDir, file), 'utf8'));
      if (
        raw &&
        typeof raw === 'object' &&
        raw.pid === pid &&
        raw.procStart === processStartedAt
      ) {
        return {
          sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : null,
          cwd: typeof raw.cwd === 'string' ? raw.cwd : null,
        };
      }
    } catch { /* skip unreadable */ }
  }
  return { sessionId: null, cwd: null };
}

function parseBridgeFromArgs(args: string): string | null {
  const m = args.match(/--remote-control(?:=|\s+)([^\s]+)/) ?? args.match(/\s--rc(?:=|\s+)([^\s]+)/);
  if (!m) return null;
  // bridge names are sanitized: alphanumeric/underscore/dash, must lead with alphanumeric/underscore.
  return /^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(m[1]) ? m[1] : null;
}

const CLAUDE_OPTIONS_WITH_VALUE = new Set([
  '--advisor',
  '--agent',
  '--agents',
  '--append-subagent-system-prompt',
  '--append-system-prompt',
  '--append-system-prompt-file',
  '--fallback-model',
  '--input-format',
  '--json-schema',
  '--max-budget-usd',
  '--max-turns',
  '--managed-settings',
  '--model',
  '--name',
  '-n',
  '--resume',
  '-r',
  '--permission-mode',
  '--permission-prompt-tool',
  '--plugin-dir',
  '--plugin-dir-no-mcp',
  '--plugin-url',
  '--plan-mode-instructions',
  '--output-format',
  '--debug-file',
  '--settings',
  '--setting-sources',
  '--effort',
  '--session-id',
  '--remote-control-session-name-prefix',
  '--resume-session-at',
  '--spawn',
  '--capacity',
  '--system-prompt',
  '--system-prompt-file',
  '--thinking',
  '--workload',
]);

const CLAUDE_OPTIONS_WITH_OPTIONAL_VALUE = new Set([
  '--debug',
  '-d',
  '--from-pr',
  '--prompt-suggestions',
  '--remote-control',
  '--rc',
  '--resume',
  '-r',
  '--worktree',
  '-w',
]);

const CLAUDE_OPTIONS_WITHOUT_VALUE = new Set([
  '--allow-dangerously-skip-permissions',
  '--ax-screen-reader',
  '--background',
  '--bare',
  '--bg',
  '--brief',
  '--chrome',
  '--continue',
  '-c',
  '--dangerously-skip-permissions',
  '--disable-slash-commands',
  '--exclude-dynamic-system-prompt-sections',
  '--fork-session',
  '--forward-subagent-text',
  '--help',
  '-h',
  '--ide',
  '--include-hook-events',
  '--include-partial-messages',
  '--no-chrome',
  '--no-session-persistence',
  '--print',
  '-p',
  '--replay-user-messages',
  '--safe-mode',
  '--strict-mcp-config',
  '--tmux',
  '--verbose',
  '--version',
  '-v',
]);

const CLAUDE_OPTIONS_WITH_VARIADIC_VALUE = new Set([
  '--add-dir',
  '--allowedTools',
  '--allowed-tools',
  '--betas',
  '--channels',
  '--dangerously-load-development-channels',
  '--disallowedTools',
  '--disallowed-tools',
  '--file',
  '--mcp-config',
  '--tools',
]);

function hasClaudeOption(
  args: readonly string[],
  matches: (arg: string) => boolean,
): boolean {
  const delimiter = args.indexOf('--');
  const optionArgs = delimiter === -1 ? args : args.slice(0, delimiter);
  for (let i = 0; i < optionArgs.length; i += 1) {
    const arg = optionArgs[i];
    if (matches(arg)) return true;
    if (CLAUDE_OPTIONS_WITHOUT_VALUE.has(arg)) continue;
    if (CLAUDE_OPTIONS_WITH_VARIADIC_VALUE.has(arg)) {
      i += 1;
      while (i + 1 < optionArgs.length && !optionArgs[i + 1].startsWith('-')) i += 1;
      continue;
    }
    if (CLAUDE_OPTIONS_WITH_OPTIONAL_VALUE.has(arg)) {
      const value = optionArgs[i + 1];
      if (value !== undefined && !value.startsWith('-')) i += 1;
      continue;
    }
    if (CLAUDE_OPTIONS_WITH_VALUE.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith('--')) {
      const value = optionArgs[i + 1];
      if (value !== undefined && !value.startsWith('-')) i += 1;
    }
  }
  return false;
}

function hasResumeOption(args: readonly string[]): boolean {
  return hasClaudeOption(args, (arg) =>
    arg === '--resume' ||
    arg === '-r' ||
    arg.startsWith('--resume=') ||
    (arg.startsWith('-r') && !arg.startsWith('--')),
  );
}

function findRemoteControlServerIndex(args: readonly string[]): number {
  const delimiter = args.indexOf('--');
  const optionArgs = delimiter === -1 ? args : args.slice(0, delimiter);

  let cursor = 0;
  while (cursor < optionArgs.length) {
    const arg = optionArgs[cursor];
    if (arg === 'remote-control' || arg === 'rc') return cursor;
    if (arg === '--name' || arg === '-n') {
      cursor += 2;
      continue;
    }
    if (
      arg.startsWith('--name=') ||
      arg.startsWith('-n=')
    ) {
      cursor += 1;
      continue;
    }
    return -1;
  }
  return -1;
}

function findMisplacedRemoteControlServerIndex(args: readonly string[]): number {
  const delimiter = args.indexOf('--');
  const optionArgs = delimiter === -1 ? args : args.slice(0, delimiter);
  if (optionArgs[0] === 'remote-control' || optionArgs[0] === 'rc') return -1;

  for (let i = 0; i < optionArgs.length; i += 1) {
    const arg = optionArgs[i];
    if (arg === '--print' || arg === '-p') return -1;
    if (arg === '--remote-control' || arg === '--rc') {
      const value = optionArgs[i + 1];
      if (value !== undefined && !value.startsWith('-')) i += 1;
      continue;
    }
    if (arg.startsWith('--remote-control=') || arg.startsWith('--rc=')) continue;
    if (CLAUDE_OPTIONS_WITHOUT_VALUE.has(arg)) continue;
    if (CLAUDE_OPTIONS_WITH_VARIADIC_VALUE.has(arg)) {
      i += 1;
      while (i + 1 < optionArgs.length && !optionArgs[i + 1].startsWith('-')) i += 1;
      continue;
    }
    if (CLAUDE_OPTIONS_WITH_OPTIONAL_VALUE.has(arg)) {
      const value = optionArgs[i + 1];
      if (value !== undefined && !value.startsWith('-')) i += 1;
      continue;
    }
    if (CLAUDE_OPTIONS_WITH_VALUE.has(arg)) {
      i += 1;
      continue;
    }
    if (
      [...CLAUDE_OPTIONS_WITH_VALUE].some((option) => arg.startsWith(`${option}=`))
    ) {
      continue;
    }
    if (arg.startsWith('--')) {
      const value = optionArgs[i + 1];
      if (value !== undefined && !value.startsWith('-')) i += 1;
      continue;
    }
    if (arg === 'remote-control' || arg === 'rc') return i;
  }
  return -1;
}

function inspectRemoteControlArgs(
  args: readonly string[],
): boolean {
  return hasClaudeOption(args, (arg) =>
    arg === '--remote-control' ||
    arg === '--rc' ||
    arg.startsWith('--remote-control=') ||
    arg.startsWith('--rc='),
  ) || findRemoteControlServerIndex(args) !== -1;
}

interface ParsedClaudeRemoteControlCommand {
  claudeArgv: string[];
}

function parseClaudeRemoteControlCommand(
  cmd: string,
): ParsedClaudeRemoteControlCommand | null {
  const argv = shellSplit(cmd);
  if (!argv || argv.length === 0) return null;

  let claudeIndex = 0;
  if (argv[0] === 'env') {
    claudeIndex = 1;
    let sawCredentialUnset = false;
    while (argv[claudeIndex] === '-u') {
      const key = argv[claudeIndex + 1];
      if (!key || !CLAUDE_REMOTE_CONTROL_CREDENTIAL_SET.has(key)) return null;
      sawCredentialUnset = true;
      claudeIndex += 2;
    }
    if (!sawCredentialUnset) return null;
  }
  if (argv[claudeIndex] !== 'claude') return null;

  const claudeArgv = argv.slice(claudeIndex);
  const args = claudeArgv.slice(1);
  const serverIndex = findRemoteControlServerIndex(args);
  if (serverIndex === -1) {
    const misplacedServerIndex = findMisplacedRemoteControlServerIndex(args);
    if (misplacedServerIndex !== -1) {
      const beforeServer = args.slice(0, misplacedServerIndex);
      if (hasResumeOption(beforeServer)) {
        throw new Error(
          'Claude Remote Control server mode does not support --resume; ' +
          'use remote-control --session-id <id> or --continue',
        );
      }
      throw new Error(
        `Claude Remote Control server mode must be command-first: ` +
        `${args[misplacedServerIndex]} [options]`,
      );
    }
    if (!inspectRemoteControlArgs(args)) return null;
    return { claudeArgv };
  }

  const serverArgs = args.slice(serverIndex + 1);
  if (hasResumeOption(serverArgs)) {
    throw new Error(
      'Claude Remote Control server mode does not support --resume; ' +
      'use remote-control --session-id <id> or --continue',
    );
  }

  return {
    claudeArgv: [
      'claude',
      args[serverIndex],
      ...args.filter((_arg, index) => index !== serverIndex),
    ],
  };
}

export function normalizeClaudeRemoteControlCommand(
  cmd: string,
): string {
  const parsed = parseClaudeRemoteControlCommand(cmd);
  if (!parsed) return cmd;
  return `${CLAUDE_REMOTE_CONTROL_AUTH_PREFIX}${shellJoin(parsed.claudeArgv)}`;
}

export const claudeDetector: AgentDetector = {
  detect(input: DetectInput): AgentSession | null {
    // Look at pane's foreground pid first, then descendants. Pick the first
    // process whose binary is `claude` (not Helper, not GUI), filtering deny-list.
    const root = input.ps_lines.find((r) => r.pid === input.pane_pid);
    const candidates = root ? [root, ...descendantsOf(input.pane_pid, input.ps_lines)] : [];
    const found = candidates.find((r) => {
      if (isDeniedBinary(r.args)) return false;
      // Match `claude` invoked as binary: first whitespace-separated token
      // ending in /claude or exactly "claude".
      const first = r.args.split(/\s+/)[0] ?? '';
      return /(^|\/)claude$/.test(first);
    });
    if (!found) return null;

    const bridge = parseBridgeFromArgs(found.args);
    const reg = readClaudeRegistryByPid(found.pid, found.started_at);
    const id: AgentSession['id'] = reg.sessionId ?? 'pending';
    const cwd = reg.cwd;

    return {
      pane_id: input.pane_id,
      window_index: input.window_index,
      pane_index: input.pane_index,
      type: 'claude',
      id,
      process_id: found.pid,
      process_started_at: found.started_at ?? null,
      bridge,
      cwd,
      detected_at: input.now_iso,
    };
  },
};
