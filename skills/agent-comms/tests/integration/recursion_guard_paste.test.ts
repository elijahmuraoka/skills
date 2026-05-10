// Recursion-guard regression coverage for the paste-buffer transport.
//
// Backstory:
//   The depth counter is `AGENT_COMMS_DEPTH` (env var, see src/depth.ts).
//   `childEnv()` increments it and is applied in src/transports/cli.ts so
//   subprocess-mode agent calls inherit a bumped depth. `checkDepth(limit)`
//   in handleSend/handleParallel/handleSession refuses to call when current
//   depth >= limit (default 3 from templates/registry.yaml).
//
// PR #84 added the paste-buffer transport (src/transports/tmux.ts). That
// transport DOES NOT include the depth counter in any way — it pastes the
// message text into a live REPL whose process has its own (unrelated) env.
//
// Two facts these tests pin:
//
//   1) (passing — desired) The source-side guard still fires when an
//      agent-comms invocation that would route via tmux-paste is called
//      with AGENT_COMMS_DEPTH already at the limit. The check happens
//      BEFORE route resolution, so the paste-buffer path doesn't
//      accidentally bypass it for the calling process.
//
//   2) (passing — DOCUMENTS A GAP) The depth counter does NOT cross the
//      paste-buffer boundary. If the destination agent (running in the
//      live REPL) issues its own `agent-comms send --name <source>` reply
//      call, that fresh process invocation starts at depth=0 — the source
//      process's depth is invisible to it because tmux paste-buffer
//      delivers only the raw message text. The only protection against
//      runaway A↔B ping-pong loops via paste-buffer today is humans
//      noticing or tmux session liveness.
//
// See STATUS.md (B3 entry) for the gap analysis and proposed fix shape:
// inject AGENT_COMMS_DEPTH as a magic prelude string in the paste content,
// have each adapter strip-and-propagate. That's a protocol change touching
// every adapter and is non-trivial; deferred. Until then this test is the
// canary — if someone "fixes" this by changing the source-side check OR
// by adding paste-content propagation, BOTH sub-tests below should be
// updated together.
//
// TODO(recursion-guard-paste): see STATUS.md — depth counter does not
// propagate through the paste-buffer transport. Fix is non-trivial.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";

const BIN = join(import.meta.dir, "../../bin/agent-comms");
const SOCK = "agent-comms-it-rgp";
const SESS = "ac-itrgp-1";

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

describe.skipIf(spawnSync("tmux", ["-V"], { stdio: "ignore" }).status !== 0)(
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
        // Sanity check the inverse: AGENT_COMMS_DEPTH=2 (one below the
        // default limit of 3) should pass the check and let the paste-buffer
        // round-trip work normally. Without this, the previous test could
        // pass for the wrong reason (e.g. the route itself were broken).
        //
        // Per-test timeout: the default 5s bun:test timeout is tight against
        // the tmux transport's 3s stable-detection window plus polling
        // overhead. 30s gives comfortable headroom on slow CI runners; the
        // poll-deadline below retries the round-trip a few times if pane
        // state hasn't stabilized.
        const probe = pollUntil(
          () => {
            const result = run(
              ["send", "--name", SESS, "--message", "depth-2-roundtrip", "--format", "json", "--timeout", "10"],
              { AGENT_COMMS_DEPTH: "2" },
            );
            if (result.code !== 0) return null;
            try {
              const parsed = JSON.parse(result.stdout);
              if (parsed.status === "ok" && parsed.result?.text?.includes("depth-2-roundtrip")) {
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
        expect(d.result.text).toContain("depth-2-roundtrip");
      },
      30_000,
    );

    test(
      "depth counter does NOT propagate through paste content (documented limitation)",
      () => {
        // The interesting failure mode that motivates this whole test file.
        //
        // Scenario in production: agent A (running in tmux session 'foo')
        // calls `agent-comms send --name bar --message X`. agent B in 'bar'
        // replies by issuing `agent-comms send --name foo --message Y`.
        // That reply is a brand-new process; its env is whatever B's REPL
        // had at startup, which has nothing to do with A's
        // AGENT_COMMS_DEPTH.
        //
        // Concretely: pin that the message bytes pasted into the destination
        // pane are exactly the user's message — no AGENT_COMMS_DEPTH=N
        // prelude, no magic header, nothing the destination agent could
        // recover the source-side depth from. (If a future fix adds such a
        // prelude, this test should be updated alongside the propagation
        // implementation.)
        //
        // Implementation: send with AGENT_COMMS_DEPTH=2 (passes the source
        // guard) and read back what landed in the cat pane via the response
        // text — which echoes the pasted bytes verbatim because cat's role
        // is to print stdin to the pane.
        const sentinel = "RGP_DEPTH_PROPAGATION_PROBE";
        const probe = pollUntil(
          () => {
            const result = run(
              ["send", "--name", SESS, "--message", sentinel, "--format", "json", "--timeout", "10"],
              { AGENT_COMMS_DEPTH: "2" },
            );
            if (result.code !== 0) return null;
            try {
              const parsed = JSON.parse(result.stdout);
              if (parsed.status === "ok" && parsed.result?.text?.includes(sentinel)) {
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

        // The response captures the pane content after the paste. With
        // cat-as-stand-in, the pane shows exactly the bytes that arrived at
        // the destination's stdin. If depth ever rides along, it would
        // appear here.
        const pasted: string = d.result.text;
        expect(pasted).toContain(sentinel);
        expect(pasted).not.toContain("AGENT_COMMS_DEPTH");
        expect(pasted).not.toContain("agent-comms-depth");
        expect(pasted).not.toContain("__depth__");

        // Also assert nothing that LOOKS like a depth-prelude prefix snuck in.
        // Common-shape prefixes the future fix might use:
        //   "[agent-comms depth=2]\n<msg>"
        //   "<!--agent-comms-depth:2-->\n<msg>"
        //   "{depth:2}\n<msg>"
        // None should be present today. If any of these starts appearing,
        // the propagation fix has shipped — update the assertion accordingly.
        expect(/depth\s*[=:]\s*\d+/i.test(pasted.split(sentinel)[0] ?? "")).toBe(false);
      },
      30_000,
    );
  },
);
