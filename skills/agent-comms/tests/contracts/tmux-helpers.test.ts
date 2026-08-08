import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { spawnSync } from "node:child_process";
import { tmuxCanCreateSession } from "../helpers/tmux-capability.ts";
import {
  hasSession, paneCommand,
  loadBuffer, pasteBuffer, sendKeys, capturePane,
} from "../../src/tmux.ts";

const SOCK = "agent-comms-test-helpers";
const SESS = "ac-helpers-1";
const HAS_TMUX = tmuxCanCreateSession({ socketPrefix: SOCK });

function killAll(): void {
  spawnSync("tmux", ["-L", SOCK, "kill-server"], { stdio: "ignore" });
}

beforeAll(() => { if (HAS_TMUX) killAll(); });
afterAll(() => { if (HAS_TMUX) killAll(); });

describe.skipIf(!HAS_TMUX)("tmux helpers", () => {
  test("hasSession returns false for missing session", () => {
    expect(hasSession(SESS, { socket: SOCK })).toBe(false);
  });

  test("create + hasSession + paneCommand + capturePane round-trip", () => {
    const r = spawnSync("tmux", ["-L", SOCK, "new-session", "-d", "-s", SESS, "cat"], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(hasSession(SESS, { socket: SOCK })).toBe(true);
    // Brief poll: tmux switches the pane's foreground command from the spawning
    // shell to `cat` asynchronously after new-session returns. 500ms is enough.
    const dlCmd = Date.now() + 500;
    let cmd: string | null = null;
    while (Date.now() < dlCmd) {
      cmd = paneCommand(SESS, { socket: SOCK });
      if (cmd === "cat") break;
    }
    expect(cmd).toBe("cat");

    loadBuffer("hello\n", { socket: SOCK });
    pasteBuffer(SESS, { socket: SOCK });
    const deadline = Date.now() + 2000;
    let cap = "";
    while (Date.now() < deadline) {
      cap = capturePane(SESS, { socket: SOCK });
      if (cap.includes("hello")) break;
    }
    expect(cap).toContain("hello");

    sendKeys(SESS, "C-c", { socket: SOCK });
  });
});
