import { spawn, type ChildProcess } from "node:child_process";
import { unlinkSync, existsSync, closeSync, openSync, readdirSync, statSync } from "fs";
import { randomBytes } from "crypto";
import { homedir, tmpdir } from "os";
import { join } from "path";

export interface SpawnOptions {
  cmd: string[];
  stdin?: string;
  cwd?: string | null;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
}

export interface SpawnResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
}

// Track every spawned child so a SIGINT/SIGTERM at the parent kills the
// in-flight subprocess too — leaving zombie agent CLIs behind would be
// a worse failure than leaking a tmp file.
const liveChildren = new Set<ChildProcess>();

export async function runCommand(opts: SpawnOptions): Promise<SpawnResult> {
  const start = Date.now();
  const [cmd, ...args] = opts.cmd;
  installSignalHandler();
  const proc = spawn(cmd, args, {
    stdio: [opts.stdin ? "pipe" : "ignore", "pipe", "pipe"],
    cwd: opts.cwd ?? undefined,
    env: opts.env,
  });
  liveChildren.add(proc);
  // Track for the lifetime of the child only — clear on close so we don't
  // accumulate dead handles across many sequential sends.
  proc.once("close", () => { liveChildren.delete(proc); });
  proc.once("error", () => { liveChildren.delete(proc); });

  if (opts.stdin && proc.stdin) {
    proc.stdin.write(opts.stdin);
    proc.stdin.end();
  }

  let stdout = "";
  let stderr = "";
  const MAX_BUF = 10 * 1024 * 1024; // 10 MB hard cap per stream
  let killedForOverflow = false;
  const accumulate = (current: string, chunk: Buffer, name: string): string => {
    const next = current + chunk.toString();
    if (next.length > MAX_BUF && !killedForOverflow) {
      killedForOverflow = true;
      try { proc.kill("SIGKILL"); } catch {}
      return next.slice(0, MAX_BUF) + `\n[BUFFER OVERFLOW: ${name} exceeded 10MB, child killed]`;
    }
    return next.length > MAX_BUF ? next.slice(0, MAX_BUF) : next;
  };
  proc.stdout!.on("data", (c: Buffer) => { stdout = accumulate(stdout, c, "stdout"); });
  proc.stderr!.on("data", (c: Buffer) => { stderr = accumulate(stderr, c, "stderr"); });

  return new Promise<SpawnResult>((resolve) => {
    const timer = setTimeout(() => {
      try { proc.kill("SIGKILL"); } catch {}
      resolve({ stdout, stderr, exitCode: -1, timedOut: true, durationMs: Date.now() - start });
    }, opts.timeoutMs);

    proc.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code ?? 0, timedOut: false, durationMs: Date.now() - start });
    });

    proc.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        stdout,
        stderr: stderr + `\nspawn error: ${err.message}`,
        exitCode: -2,
        timedOut: false,
        durationMs: Date.now() - start,
      });
    });
  });
}

// Live mktemp paths — tracked so a SIGINT/SIGTERM can clean them up.
// macOS uses $TMPDIR (/var/folders/.../T/), not /tmp/. (A6 finding.)
const liveMktemps = new Set<string>();
let signalHandlerInstalled = false;

// Maps signal name to its conventional shell exit code (128 + signum).
// Used by the signal handler to exit synchronously with a sane code without
// relying on re-raise (which loses races against the CLI's own process.exit).
const SIGNAL_EXIT_CODES: Record<string, number> = {
  SIGINT: 130,   // 128 + 2
  SIGTERM: 143,  // 128 + 15
};

// True once a SIGINT/SIGTERM has been observed. Modules that hold the
// process open can opt out of their natural-completion flow when this is
// set (right now: cli.ts skips its own process.exit so the signal handler
// owns the exit).
let shuttingDown = false;
export function isShuttingDown(): boolean { return shuttingDown; }

function installSignalHandler(): void {
  if (signalHandlerInstalled) return;
  signalHandlerInstalled = true;
  const handler = (sig: NodeJS.Signals) => {
    shuttingDown = true;

    // 1. Send SIGTERM to every live child. Agents like codex flush state on
    //    SIGTERM; jumping straight to SIGKILL would leak in-progress writes.
    for (const child of liveChildren) {
      try { child.kill("SIGTERM"); } catch {}
    }

    // 2. Wait long enough for SIGTERM to land, then escalate to SIGKILL for
    //    any child that didn't exit (some agent CLIs ignore SIGTERM during
    //    inference). Then clean tmpfiles, then exit synchronously with the
    //    conventional exit code. NOTE: we used to defer the re-raise via
    //    setTimeout, but that lost a race with the CLI's own process.exit
    //    once the killed child's promise resolved. Synchronous exit at the
    //    end of the handler guarantees the parent dies with the right code
    //    regardless of what was on the event loop.
    //
    //    child.killed becomes true once we've signaled, regardless of whether
    //    the child actually exited; exitCode === null is the right liveness
    //    check.
    setTimeout(() => {
      for (const child of liveChildren) {
        try {
          if (child.exitCode === null && !child.signalCode) {
            child.kill("SIGKILL");
          }
        } catch {}
      }

      // 3. Clean up tmp files.
      for (const p of liveMktemps) {
        try { unlinkSync(p); } catch {}
      }
      liveMktemps.clear();

      // 4. Exit synchronously with the conventional 128+signum code. Don't
      //    re-raise via process.kill — the deferred re-raise approach loses
      //    against any other process.exit() that's already queued. Direct
      //    process.exit is synchronous and final.
      const code = SIGNAL_EXIT_CODES[sig] ?? 130;
      process.exit(code);
    }, 300);  // intentionally NOT unref'd — keep the event loop alive long
              // enough for SIGKILL to land + cleanup to run.
  };
  process.once("SIGINT", handler);
  process.once("SIGTERM", handler);
}

export function mktemp(prefix: string): string {
  installSignalHandler();
  const path = join(tmpdir(), `${prefix}-${Date.now()}-${randomBytes(8).toString("hex")}.txt`);
  // Create exclusively with 0600 perms so attackers can't pre-create or read.
  const fd = openSync(path, "wx", 0o600);
  closeSync(fd);
  liveMktemps.add(path);
  return path;
}

export function cleanup(path: string | null | undefined): void {
  if (!path) return;
  liveMktemps.delete(path);
  if (existsSync(path)) {
    try { unlinkSync(path); } catch {}
  }
}

/**
 * Best-effort GC sweep of stale agent-comms-* tmp files older than 24h.
 * Catches the SIGKILL / parent-crash leak paths the signal handler can't
 * (signals can't run handlers on SIGKILL).
 */
export function sweepStaleTempFiles(maxAgeMs = 24 * 60 * 60 * 1000): void {
  const dir = tmpdir();
  const cutoff = Date.now() - maxAgeMs;
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return; }
  for (const name of entries) {
    if (!name.startsWith("agent-comms-")) continue;
    const full = join(dir, name);
    try {
      if (statSync(full).mtimeMs < cutoff) unlinkSync(full);
    } catch { /* nonfatal */ }
  }
}

export function tildeExpand(p: string | null | undefined): string | undefined {
  if (!p) return undefined;
  // Fall back to os.homedir() (passwd lookup) when HOME isn't set —
  // important for cron / launchd / openclaw-spawn contexts where the
  // child process inherits a sparse env. Without this fallback,
  // `~/.tomoji/...` resolved to `/.tomoji/...` (absolute, missing leading
  // path component) and read_transcript / tomoji_sessions would crash on
  // ENOENT with no useful error.
  if (p.startsWith("~")) return (process.env.HOME ?? homedir()) + p.slice(1);
  return p;
}
