// Recursion-guard regression coverage for the paste-buffer transport.
//
// Backstory:
//   The depth counter is `AGENT_COMMS_DEPTH` (env var, see src/depth.ts).
//   `childEnv()` increments it and is applied in src/transports/cli.ts so
//   subprocess-mode agent calls inherit a bumped depth. `checkDepth(limit)`
//   in handleSend/handleParallel/handleSession refuses to call when current
//   depth >= limit (default 3 from templates/registry.yaml).
//
// The paste-buffer transport crosses a live REPL/tmux boundary, so the source
// process env cannot propagate directly. It carries recursion metadata as a
// small protocol prelude in the pasted text and instructs the destination live
// agent to set/export that value if it invokes agent-comms again.
//
// These tests pin both sides of the invariant:
//   1) the source-side guard still fires before route resolution at the limit;
//   2) below-limit paste calls include AGENT_COMMS_DEPTH=<current+1> metadata
//      while preserving the original user message after the prelude.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { DEPTH_ENV } from "../../src/depth.ts";
import { PASTE_PROTOCOL_SENTINEL } from "../../src/transports/paste-protocol.ts";
import { tmuxCanCreateSession } from "../helpers/tmux-capability.ts";

const BIN = join(import.meta.dir, "../../bin/agent-comms");
const SOCK = "agent-comms-it-rgp";
const SESS = "ac-itrgp-1";
const HAS_TMUX = tmuxCanCreateSession({ socketPrefix: SOCK });

let dir: string;
let prevHome: string | undefined;
let prevAcDir: string | undefined;

function killAll(): void {
  spawnSync("tmux", ["-L", SOCK, "kill-server"], { stdio: "ignore" });
}

// Seed Claude's idle-prompt marker so waitForReady passes against the
// cat-based stand-in pane (same trick as send-name.test.ts).
function seedReadyMarker(socket: string, sess: string): void {
  spawnSync("tmux", ["-L", socket, "load-buffer", "-"], { input: "auto mode on\n", encoding: "utf8" });
  spawnSync("tmux", ["-L", socket, "paste-buffer", "-p", "-t", `${sess}:`], { encoding: "utf8" });
}

function capturePane(socket: string, sess: string): string {
  const r = spawnSync("tmux", ["-L", socket, "capture-pane", "-p", "-t", `${sess}:`], { encoding: "utf8" });
  return r.stdout ?? "";
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

/**
 * Poll a synchronous probe (returns string|null) until it returns a
 * non-null value or the deadline expires. Tests that depend on tmux
 * pane state stabilizing benefit from poll-with-deadline over
 * single-shot reads — single-shot loses CI hardware variance margin.
 */
function pollUntil<T>(
  probe: () => T | null,
  options: { intervalMs: number; deadlineMs: number },
): T | null {
  const start = Date.now();
  while (Date.now() - start < options.deadlineMs) {
    const value = probe();
    if (value !== null) return value;
    Bun.sleepSync(options.intervalMs);
  }
  return null;
}

beforeAll(async () => {
  if (!HAS_TMUX) return;
  killAll();
  dir = mkdtempSync(join(tmpdir(), "ac-itrgp-"));
  prevHome = process.env.HOME;
  prevAcDir = process.env.AGENT_COMMS_STATE_DIR;
  process.env.HOME = dir;
  process.env.AGENT_COMMS_STATE_DIR = join(dir, ".agent-comms");
  mkdirSync(join(dir, ".tomoji"));
  writeFileSync(join(dir, ".tomoji", "sessions.json"), JSON.stringify({
    version: 1, hostname: hostname(),
    sessions: { [SESS]: {
      name: SESS, repo: dir, task: "test",
      host: hostname(),
      created_at: new Date().toISOString(),
      cmd: "cat", // pretend it's claude — see AGENT_COMMS_FORCE_PASTE below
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

function run(args: string[], extraEnv: Record<string, string> = {}) {
  const r = spawnSync(BIN, args, {
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: dir,
      AGENT_COMMS_STATE_DIR: join(dir, ".agent-comms"),
      AGENT_COMMS_TMUX_SOCKET: SOCK,
      AGENT_COMMS_FORCE_PASTE: "1",
      ...extraEnv,
    },
  });
  return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

describe.skipIf(!HAS_TMUX)(
  "recursion guard — paste-buffer transport",
  () => {
    test("source-side guard fires before paste-buffer route resolution (depth at limit)", () => {
      // Default registry has recursion_depth_limit: 3. Set the env var to 3
      // — the guard in handleSend should refuse and return RECURSION_LIMIT
      // BEFORE the resolver decides on the tmux-paste route. This regression
      // pins the property: paste-buffer doesn't get a free pass; the source
      // process's depth check is identical to the cli-resume / ephemeral
      // paths because checkDepth() runs at the top of handleSend.
      const r = run(
        ["send", "--name", SESS, "--message", "should-not-paste", "--format", "json"],
        { AGENT_COMMS_DEPTH: "3" },
      );
      expect(r.code).toBe(3); // exitCodeFor("RECURSION_LIMIT") === 3
      const d = JSON.parse(r.stdout);
      expect(d.status).toBe("error");
      expect(d.error.code).toBe("RECURSION_LIMIT");
    });

    test(
      "source-side guard does not trip below limit and the paste does fire",
      () => {
        const sentinel = "depth-2-roundtrip";
        const probe = pollUntil(
          () => {
            seedReadyMarker(SOCK, SESS);
            Bun.sleepSync(100);
            const result = run(
              ["send", "--name", SESS, "--message", sentinel, "--format", "json", "--timeout", "10"],
              { AGENT_COMMS_DEPTH: "2" },
            );
            if (result.code !== 0) return null;
            try {
              const parsed = JSON.parse(result.stdout);
              const pane = capturePane(SOCK, SESS);
              if (parsed.status === "ok" && pane.includes(sentinel)) {
                return result;
              }
              return null;
            } catch {
              return null;
            }
          },
          { intervalMs: 500, deadlineMs: 25_000 },
        );
        expect(probe).not.toBeNull();
        expect(probe!.code).toBe(0);
        const d = JSON.parse(probe!.stdout);
        expect(d.status).toBe("ok");
        expect(capturePane(SOCK, SESS)).toContain(sentinel);
      },
      30_000,
    );

    test(
      "paste content carries recursion depth metadata and preserves the user message",
      () => {
        const sentinel = "RGP_DEPTH_PROPAGATION_PROBE";
        const probe = pollUntil(
          () => {
            seedReadyMarker(SOCK, SESS);
            Bun.sleepSync(100);
            const result = run(
              ["send", "--name", SESS, "--message", sentinel, "--format", "json", "--timeout", "10"],
              { AGENT_COMMS_DEPTH: "2" },
            );
            if (result.code !== 0) return null;
            try {
              const parsed = JSON.parse(result.stdout);
              const pane = capturePane(SOCK, SESS);
              if (
                parsed.status === "ok" &&
                pane.includes(sentinel) &&
                pane.includes(PASTE_PROTOCOL_SENTINEL) &&
                pane.includes(`${DEPTH_ENV}=3`)
              ) {
                return { result, pane };
              }
              return null;
            } catch {
              return null;
            }
          },
          { intervalMs: 500, deadlineMs: 25_000 },
        );
        expect(probe).not.toBeNull();
        expect(probe!.result.code).toBe(0);
        const d = JSON.parse(probe!.result.stdout);
        expect(d.status).toBe("ok");

        const pasted = probe!.pane;
        expect(pasted).toContain(PASTE_PROTOCOL_SENTINEL);
        expect(pasted).toContain(`${DEPTH_ENV}=3`);
        expect(pasted).toContain("set/export AGENT_COMMS_DEPTH=3");
        expect(pasted).toContain(sentinel);
        expect(pasted.indexOf(PASTE_PROTOCOL_SENTINEL)).toBeLessThan(pasted.indexOf(sentinel));

        // The cat stand-in proves the bytes landed in the pane above. The
        // normalized response should still not leak the protocol prelude.
        const responseText = String(d.result.text ?? "");
        expect(responseText).not.toContain(PASTE_PROTOCOL_SENTINEL);
        expect(responseText).not.toContain(`${DEPTH_ENV}=3`);
      },
      30_000,
    );
  },
);
