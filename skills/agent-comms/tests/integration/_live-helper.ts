import { spawnSync } from "node:child_process";
import { tmuxCanCreateSession } from "../helpers/tmux-capability.ts";
import { join } from "node:path";

const SESSIONS_BIN = join(import.meta.dir, "../../../sessions/bin/sessions");
export const SESSIONS_BIN_PATH = SESSIONS_BIN;

/**
 * Returns true if the named agent should be skipped because RUN_LIVE_AGENTS
 * does not include it. Default (unset/empty) skips everything.
 *
 * Accepted formats:
 *   RUN_LIVE_AGENTS=claude              — only "claude" runs
 *   RUN_LIVE_AGENTS=claude,codex         — both run
 *   RUN_LIVE_AGENTS=*                    — all agents run
 *   RUN_LIVE_AGENTS=all                  — all agents run (alias)
 *
 * The legacy value "1" is deliberately NOT treated as "all"; the new csv
 * format requires explicit per-agent opt-in. Existing legacy tests that
 * gate on RUN_LIVE_AGENTS === "1" continue to work via their own checks.
 */
export function shouldSkip(agent: string): boolean {
  const env = process.env.RUN_LIVE_AGENTS ?? "";
  if (!env) return true;
  if (env === "*" || env.toLowerCase() === "all") return false;
  const allowed = env.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return !allowed.includes(agent.toLowerCase());
}

export function tmuxAvailable(): boolean {
  return tmuxCanCreateSession({ socketPrefix: "agent-comms-live-probe" });
}

/**
 * Spawn a fresh live REPL for the given agent in a detached tmux session,
 * registered in ~/.tomoji/sessions.json (so the resolver finds it).
 *
 * After the sessions-skill multi-agent spawn coverage change, all five agents
 * have working sessions-skill adapters that handle their respective spawn
 * quirks (openclaw `tui --local` entry, Hermes' Python wrapper, cursor
 * workspace-trust prompt, claude with `--remote-control` opt-in instead of
 * default-on).
 *
 * Throws on spawn failure. Caller is responsible for calling killLiveSession
 * during cleanup.
 */
export function spawnLiveSession(
  agent: "claude" | "codex" | "hermes" | "openclaw" | "cursor",
  name: string,
): void {
  const r = spawnSync(
    SESSIONS_BIN,
    [agent, name, "--no-attach", "--task", "agent-comms live test"],
    { encoding: "utf8", stdio: "pipe" },
  );
  if (r.status !== 0) {
    throw new Error(`failed to spawn ${agent} session: ${r.stderr || r.stdout}`);
  }

  if (agent === "hermes") {
    waitForPaneMarker(name, /Welcome to Hermes Agent!|╭─\s*⚕ Hermes|^❯$/m, 30_000);
    return;
  }

  // Per-agent boot wait — calibrated to probe-findings.md.
  const bootMs: Record<typeof agent, number> = {
    claude: 8000,
    codex: 8000,
    openclaw: 12000,
    cursor: 8000, // adapter handles trust prompt internally; 8s for prompt + post-trust startup
  };
  Bun.sleepSync(bootMs[agent]);
}

function waitForPaneMarker(name: string, marker: RegExp, timeoutMs: number): void {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const r = spawnSync("tmux", ["capture-pane", "-pt", name], { encoding: "utf8" });
    if (r.status === 0 && marker.test(r.stdout ?? "")) return;
    Bun.sleepSync(500);
  }
}

/**
 * Best-effort cleanup. Tolerates "no such session" — used in afterAll/afterEach.
 * Uses `sessions kill --force` so the registry entry is dropped alongside the
 * tmux session; falls back to bare `tmux kill-session` for sessions never
 * registered (e.g. crashed or partial spawns).
 */
export function killLiveSession(name: string): void {
  spawnSync(SESSIONS_BIN, ["kill", name, "--force"], { stdio: "ignore" });
  spawnSync("tmux", ["kill-session", "-t", name], { stdio: "ignore" });
}

/**
 * Counts the number of live processes whose argv[0] starts with `binaryName`.
 * Used to assert no second agent process was spawned by the paste transport.
 *
 * `binaryName` is the binary name as it appears in `pgrep -f`. For most
 * agents this is the agent's own command:
 *   claude        → "claude"
 *   codex         → "codex"
 *   openclaw      → "openclaw"
 *   cursor-agent  → "cursor-agent"
 */
export function countAgentProcesses(binaryName: string): number {
  const r = spawnSync("bash", ["-c", `pgrep -f '^${binaryName}' | wc -l`], {
    encoding: "utf8",
  });
  return Number((r.stdout ?? "0").trim()) || 0;
}

export function countHermesProcesses(): number {
  const r = spawnSync("bash", ["-c", `pgrep -f '/hermes-agent/venv/bin/hermes' | wc -l`], {
    encoding: "utf8",
  });
  return Number((r.stdout ?? "0").trim()) || 0;
}
