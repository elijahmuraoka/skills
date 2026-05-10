import fs from "node:fs";
import path from "node:path";
import os from "node:os";

/**
 * Per-destination paste rate limiter. Persists last-N paste timestamps
 * per session name in `~/.agent-comms/state/paste-rate.json`. If the
 * destination has received more than MAX_PASTES in WINDOW_MS, refuse.
 *
 * Why: paste-buffer transport's source process and the destination
 * agent's REPL run as independent process trees. AGENT_COMMS_DEPTH env
 * propagation (used by the subprocess transport) doesn't survive across
 * the boundary. Rate-limiting per destination catches the practical
 * failure mode (infinite A↔B ping-pong) without protocol-level surgery.
 *
 * Defaults: 10 pastes per 60 seconds per destination. Tuned for the
 * legitimate-but-bursty case (a human + cron both messaging the same
 * session within a minute) versus runaway loops (hundreds of pastes
 * per minute).
 */

function stateDir(): string {
  // Honor AGENT_COMMS_STATE_DIR for test isolation; fall back to homedir.
  const override = process.env.AGENT_COMMS_STATE_DIR;
  if (override) return path.join(override, "state");
  return path.join(os.homedir(), ".agent-comms", "state");
}

function stateFile(): string {
  return path.join(stateDir(), "paste-rate.json");
}

const MAX_PASTES = 10;
const WINDOW_MS = 60_000;

type RateState = Record<string, number[]>;

function readState(): RateState {
  try {
    return JSON.parse(fs.readFileSync(stateFile(), "utf8")) as RateState;
  } catch {
    return {};
  }
}

function writeState(state: RateState): void {
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(stateFile(), JSON.stringify(state), { mode: 0o600 });
}

function pruneOld(timestamps: number[], now: number): number[] {
  return timestamps.filter((t) => now - t < WINDOW_MS);
}

/**
 * Check whether a paste to `destination` would exceed the rate limit.
 * Returns null if allowed; returns an error message if rate-limited.
 * On allow, records the paste timestamp.
 */
export function checkAndRecordPaste(destination: string): string | null {
  const now = Date.now();
  const state = readState();
  const recent = pruneOld(state[destination] ?? [], now);
  if (recent.length >= MAX_PASTES) {
    return `paste rate limit exceeded for '${destination}': ${recent.length} pastes in last ${WINDOW_MS / 1000}s (max ${MAX_PASTES})`;
  }
  state[destination] = [...recent, now];
  // Prune entries with no recent pastes to keep file small
  for (const [name, ts] of Object.entries(state)) {
    if (pruneOld(ts as number[], now).length === 0) {
      delete state[name];
    }
  }
  writeState(state);
  return null;
}
