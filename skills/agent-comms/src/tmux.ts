import { spawnSync } from "node:child_process";

export interface TmuxOpts { socket?: string }

function args(socket: string | undefined, rest: string[]): string[] {
  return socket ? ["-L", socket, ...rest] : rest;
}

export function tmuxAvailable(): boolean {
  return spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;
}

export function hasSession(name: string, opts: TmuxOpts = {}): boolean {
  const r = spawnSync("tmux", args(opts.socket, ["has-session", "-t", `=${name}`]), { stdio: "ignore" });
  return r.status === 0;
}

// tmux reports "no server running" with several different stderr strings
// depending on version and socket type. Pattern adapted from
// https://github.com/steipete/tmuxwatch/blob/main/internal/tmux/errors.go —
// same three substrings cover every tmux >= 3.x failure mode we've observed.
const NO_SERVER_HINTS = [
  "failed to connect to server",
  "no server running",
  "error connecting to",
];

/**
 * Returns true if the spawn result represents "tmux server is not running"
 * rather than a structural tmux failure. Lets callers distinguish "tmux
 * isn't started" (recoverable, expected on cold sessions) from "tmux ran
 * but errored" (real failure worth surfacing).
 */
export function isNoTmuxServerError(stderr: string | null | undefined): boolean {
  if (!stderr) return false;
  const lower = stderr.toLowerCase();
  return NO_SERVER_HINTS.some((hint) => lower.includes(hint));
}

/**
 * Returns true if the named tmux session's pane has died (the agent inside
 * crashed or exited). Distinct from `hasSession` which only checks tmux's
 * registry — a pane can be marked dead while the session row still exists.
 *
 * Without this check, `runViaTmux` would paste into a dead pane and time
 * out waiting for a response that's never coming. tmuxwatch tracks the same
 * field as Pane.Dead in its UI; we consume it as an early-fail signal.
 */
export function isPaneDead(name: string, opts: TmuxOpts = {}): boolean {
  const r = spawnSync(
    "tmux",
    args(opts.socket, ["display-message", "-p", "-t", `${name}:`, "#{pane_dead}"]),
    { encoding: "utf8" },
  );
  // If tmux can't read the pane (session gone, format error), treat as not-dead
  // — `hasSession` is the authoritative existence check; this only signals the
  // dead-but-still-listed case. False here means "no signal", not "alive."
  if (r.status !== 0) return false;
  return r.stdout.trim() === "1";
}

// Returns the basename of the foreground command in the session's first pane,
// or null if the session is dead. Claude Code reports as "claude" (older builds)
// or as a version string like "2.1.121" (newer builds re-exec under the version).
export function paneCommand(name: string, opts: TmuxOpts = {}): string | null {
  const r = spawnSync(
    "tmux",
    args(opts.socket, ["display-message", "-p", "-t", `${name}:`, "#{pane_current_command}"]),
    { encoding: "utf8" },
  );
  if (r.status !== 0) return null;
  return r.stdout.trim();
}

// load-buffer reads from stdin (`-`) so binary-safe content (newlines, special
// chars) survives without shell-quoting issues.
//
// `bufferName` (optional) writes to a named tmux buffer instead of the
// anonymous global buffer. Pair with `pasteBuffer(name, { bufferName, ... })`
// to scope a load/paste pair per call — required when two concurrent
// `runViaTmux` calls share a tmux server, otherwise the second loadBuffer
// clobbers the first before its pasteBuffer fires.
export function loadBuffer(content: string, opts: TmuxOpts & { bufferName?: string } = {}): void {
  const cmd = ["load-buffer"];
  if (opts.bufferName) cmd.push("-b", opts.bufferName);
  cmd.push("-");
  const r = spawnSync("tmux", args(opts.socket, cmd), {
    input: content,
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`tmux load-buffer failed: ${r.stderr}`);
}

// `bufferName` (optional) reads from a specific named buffer. With
// `-d` (delete-after-paste), the buffer is removed once consumed, so the
// transport doesn't accumulate orphan named buffers across calls.
export function pasteBuffer(
  name: string,
  opts: TmuxOpts & { bufferName?: string } = {},
): void {
  // -p preserves embedded newlines; without it tmux strips them.
  // -d deletes the named buffer after paste (only valid with -b).
  const cmd = ["paste-buffer", "-p"];
  if (opts.bufferName) cmd.push("-b", opts.bufferName, "-d");
  cmd.push("-t", `${name}:`);
  const r = spawnSync("tmux", args(opts.socket, cmd), {
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`tmux paste-buffer failed: ${r.stderr}`);
}

export function sendKeys(name: string, keys: string, opts: TmuxOpts = {}): void {
  const r = spawnSync("tmux", args(opts.socket, ["send-keys", "-t", `${name}:`, keys]), {
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`tmux send-keys failed: ${r.stderr}`);
}

// Capture the visible pane plus `-S -<lines>` of scrollback (default 2000 lines).
// Caller diffs against a baseline taken before paste to extract the response.
export function capturePane(name: string, opts: TmuxOpts & { lines?: number } = {}): string {
  const lines = opts.lines ?? 2000;
  const r = spawnSync(
    "tmux",
    args(opts.socket, ["capture-pane", "-t", `${name}:`, "-p", "-S", `-${lines}`]),
    { encoding: "utf8" },
  );
  if (r.status !== 0) throw new Error(`tmux capture-pane failed: ${r.stderr}`);
  return r.stdout;
}

export interface WaitForReadyOpts {
  timeoutMs: number;
  pollMs?: number;
  socket?: string;
  lines?: number;
  /**
   * Test seam — overrides the real capturePane call for unit tests.
   * Production callers leave this undefined.
   */
  _capture?: (name: string, opts: { socket?: string; lines?: number }) => string;
}

function isTrailingReadyChrome(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (/^[─╭╰│╮╯]+$/.test(trimmed)) return true;
  if (/^[❯›~]$/.test(trimmed)) return true;
  return false;
}

function markerAtReadyTail(output: string, marker: RegExp, maxLines = 8): boolean {
  const tail = output
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .slice(-maxLines)
    .join("\n");
  const flags = marker.flags.includes("g") ? marker.flags : `${marker.flags}g`;
  const globalMarker = new RegExp(marker.source, flags);
  let match: RegExpExecArray | null = null;
  for (let current = globalMarker.exec(tail); current; current = globalMarker.exec(tail)) {
    match = current;
    if (current[0].length === 0) globalMarker.lastIndex += 1;
  }
  if (!match) return false;

  const afterMarker = tail.slice(match.index + match[0].length);
  return afterMarker
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .every(isTrailingReadyChrome);
}

/**
 * Poll capture-pane until `marker` matches the visible output, or until
 * `timeoutMs` elapses. Returns true if the marker matched, false on timeout.
 *
 * Used before pasting into an agent REPL to confirm the REPL has finished
 * booting and is rendering its idle prompt. Without this, paste can land
 * during boot and be discarded by the not-yet-ready stdin.
 */
export async function waitForReady(
  name: string,
  marker: RegExp,
  opts: WaitForReadyOpts,
): Promise<boolean> {
  const pollMs = opts.pollMs ?? 200;
  const capture = opts._capture ?? capturePane;
  const start = Date.now();
  while (Date.now() - start < opts.timeoutMs) {
    const out = capture(name, { socket: opts.socket, lines: opts.lines ?? 80 });
    if (markerAtReadyTail(out, marker)) return true;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return false;
}
