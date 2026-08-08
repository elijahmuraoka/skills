import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";

export interface TmuxCapabilityResult {
  status: number | null;
  stdout?: string | Buffer | null;
  stderr?: string | Buffer | null;
}

export type TmuxCapabilitySpawn = (
  command: string,
  args: string[],
  options?: SpawnSyncOptions,
) => TmuxCapabilityResult;

export interface TmuxCapabilityOptions {
  socketPrefix?: string;
  sessionPrefix?: string;
  spawn?: TmuxCapabilitySpawn;
}

function safeName(prefix: string): string {
  const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 48) || "tmux-probe";
  return `${safePrefix}-${process.pid}-${randomUUID().slice(0, 8)}`;
}

/**
 * Test-only capability probe for tmux integration tests.
 *
 * `tmux -V` only proves the binary is on PATH. Sandboxed agents can still be
 * blocked from creating/accessing tmux sockets, which makes top-level tmux
 * setup hooks fail before `describe.skipIf(...)` gets a chance to skip. This
 * probe uses a unique isolated socket, creates a throwaway detached session,
 * verifies it can be seen, then kills that isolated server.
 */
export function tmuxCanCreateSession(options: TmuxCapabilityOptions = {}): boolean {
  const spawn = options.spawn ?? spawnSync;
  const socket = safeName(options.socketPrefix ?? "agent-comms-tmux-probe");
  const session = safeName(options.sessionPrefix ?? "probe-session");

  const version = spawn("tmux", ["-V"], { stdio: "ignore" });
  if (version.status !== 0) return false;

  let created = false;
  try {
    const create = spawn(
      "tmux",
      ["-L", socket, "new-session", "-d", "-s", session, "-c", tmpdir(), "cat"],
      { encoding: "utf8" },
    );
    if (create.status !== 0) return false;
    created = true;

    const has = spawn("tmux", ["-L", socket, "has-session", "-t", `=${session}`], { stdio: "ignore" });
    return has.status === 0;
  } finally {
    if (created) {
      spawn("tmux", ["-L", socket, "kill-server"], { stdio: "ignore" });
    }
  }
}
