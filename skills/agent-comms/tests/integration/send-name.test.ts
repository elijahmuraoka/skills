import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { capturePane } from "../../src/tmux.ts";
import { tmuxCanCreateSession } from "../helpers/tmux-capability.ts";

const BIN = join(import.meta.dir, "../../bin/agent-comms");
const SOCK = "agent-comms-it-send-name";
const SESS = "ac-itn-1";
const HAS_TMUX = tmuxCanCreateSession({ socketPrefix: SOCK });

let dir: string;
let prevHome: string | undefined;
let prevAcDir: string | undefined;

function killAll(): void {
  spawnSync("tmux", ["-L", SOCK, "kill-server"], { stdio: "ignore" });
}

// Seed Claude's idle-prompt marker into the cat pane so waitForReady passes
// against the cat-based stand-in. See note in tmux-transport.test.ts.
function seedReadyMarker(socket: string, sess: string): void {
  spawnSync("tmux", ["-L", socket, "load-buffer", "-"], { input: "auto mode on\n", encoding: "utf8" });
  spawnSync("tmux", ["-L", socket, "paste-buffer", "-p", "-t", `${sess}:`], { encoding: "utf8" });
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

beforeAll(async () => {
  if (!HAS_TMUX) return;
  killAll();
  dir = mkdtempSync(join(tmpdir(), "ac-itn-"));
  prevHome = process.env.HOME;
  prevAcDir = process.env.AGENT_COMMS_STATE_DIR;
  process.env.HOME = dir;
  // Use a per-test agent-comms state dir so we don't pollute the user's real one.
  process.env.AGENT_COMMS_STATE_DIR = join(dir, ".agent-comms");
  mkdirSync(join(dir, ".tomoji"));
  writeFileSync(join(dir, ".tomoji", "sessions.json"), JSON.stringify({
    version: 1, hostname: hostname(),
    sessions: { [SESS]: {
      name: SESS, repo: dir, task: "test",
      host: hostname(),
      created_at: new Date().toISOString(),
      cmd: "cat",  // pretend it's claude — see AGENT_COMMS_FORCE_PASTE below
      tmux_session_id: null,
    } },
  }));
  spawnSync("tmux", ["-L", SOCK, "new-session", "-d", "-s", SESS, "cat"], { stdio: "ignore" });
  await sleep(200);
  seedReadyMarker(SOCK, SESS);
  await sleep(200);
});

afterAll(() => {
  if (!HAS_TMUX) return;
  killAll();
  rmSync(dir, { recursive: true, force: true });
  if (prevHome !== undefined) process.env.HOME = prevHome;
  else delete process.env.HOME;
  if (prevAcDir !== undefined) process.env.AGENT_COMMS_STATE_DIR = prevAcDir;
  else delete process.env.AGENT_COMMS_STATE_DIR;
});

function run(args: string[]) {
  const r = spawnSync(BIN, args, {
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: dir,
      AGENT_COMMS_STATE_DIR: join(dir, ".agent-comms"),
      AGENT_COMMS_TMUX_SOCKET: SOCK,
      AGENT_COMMS_FORCE_PASTE: "1",
    },
  });
  return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

describe.skipIf(!HAS_TMUX)("send --name routes through tmux paste", () => {
  test("paste against cat pane delivers the message through tmux", () => {
    const r = run(["send", "--name", SESS, "--message", "hello-from-test", "--format", "json", "--timeout", "5"]);
    expect(r.code).toBe(0);
    const d = JSON.parse(r.stdout);
    expect(d.status).toBe("ok");
    const pane = capturePane(SESS, { socket: SOCK });
    expect(pane).toContain("hello-from-test");
    expect(pane).toContain("AGENT_COMMS_DEPTH=");
    expect(String(d.result.text ?? "")).not.toContain("AGENT_COMMS_PASTE_PROTOCOL_V1");
  });

  test("send --name with no live tmux + no agent-comms row + no --agent → SESSION_NOT_FOUND", () => {
    const r = run(["send", "--name", "definitely-missing-xyz", "--message", "x", "--format", "json"]);
    expect(r.code).toBe(8);
    const d = JSON.parse(r.stdout);
    expect(d.error.code).toBe("SESSION_NOT_FOUND");
  });
});
