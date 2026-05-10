import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { runViaTmux } from "../../src/transports/tmux.ts";
import { tmuxAvailable } from "../../src/tmux.ts";
import { claudeAdapter } from "../../src/agents/claude.ts";

const SOCK = "agent-comms-test-tmux";
const SESS = "ac-tmux-1";

function killAll(): void {
  spawnSync("tmux", ["-L", SOCK, "kill-server"], { stdio: "ignore" });
}

// Seed Claude's idle-prompt marker into the cat pane so waitForReady passes
// against the cat-based stand-in. Real Claude renders this on its own; for
// `cat` we have to put it there ourselves. Use the "auto mode on" branch of
// the readyMarker — tmux's pane capture trims trailing whitespace per line,
// which strips the space from "❯ " and would defeat that branch.
function seedReadyMarker(socket: string, sess: string): void {
  spawnSync("tmux", ["-L", socket, "load-buffer", "-"], { input: "auto mode on\n", encoding: "utf8" });
  spawnSync("tmux", ["-L", socket, "paste-buffer", "-p", "-t", `${sess}:`], { encoding: "utf8" });
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

beforeAll(async () => {
  killAll();
  // Spawn `cat` so anything we paste is echoed back verbatim.
  spawnSync("tmux", ["-L", SOCK, "new-session", "-d", "-s", SESS, "cat"], { stdio: "ignore" });
  // Cat needs a moment to attach before paste-buffer reaches its stdin.
  await sleep(200);
  seedReadyMarker(SOCK, SESS);
  await sleep(200);
});

afterAll(() => { killAll(); });

describe.skipIf(!tmuxAvailable())("tmux paste/capture transport", () => {
  test("paste 'hello world' against a cat pane, capture the echo", async () => {
    const r = await runViaTmux({
      tmuxName: SESS,
      message: "hello world",
      timeoutMs: 5000,
      adapter: claudeAdapter,
      stableMs: 500,
      pollMs: 100,
      socket: SOCK,
    });
    expect(r.error).toBeNull();
    expect(r.text).toContain("hello world");
  });

  test("missing session returns TMUX_NOT_AVAILABLE error", async () => {
    const r = await runViaTmux({
      tmuxName: "nope-no-session",
      message: "hi",
      timeoutMs: 1000,
      adapter: claudeAdapter,
      stableMs: 200,
      pollMs: 50,
      socket: SOCK,
    });
    expect(r.error?.code).toBe("TMUX_NOT_AVAILABLE");
  });
});
