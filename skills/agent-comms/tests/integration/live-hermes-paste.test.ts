import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  countHermesProcesses,
  killLiveSession,
  SESSIONS_BIN_PATH,
  shouldSkip,
  spawnLiveSession,
  tmuxAvailable,
} from "./_live-helper.ts";

const BIN = join(import.meta.dir, "../../bin/agent-comms");
const NAME = `ac-live-hermes-${Date.now()}`;
const SKIP = shouldSkip("hermes") || !tmuxAvailable();

beforeAll(() => {
  if (SKIP) return;
  killLiveSession(NAME);
  spawnLiveSession("hermes", NAME);
}, 30_000);

afterAll(() => {
  if (SKIP) return;
  killLiveSession(NAME);
}, 10_000);

describe.skipIf(SKIP)("live hermes paste end-to-end", () => {
  test(
    "round-trips a message and returns the response with no second hermes process",
    () => {
      const before = countHermesProcesses();

      const r = spawnSync(
        BIN,
        [
          "send",
          "--name",
          NAME,
          "--message",
          "Reply with exactly the literal string PROBE_LIVE_HERMES and nothing else.",
          "--format",
          "json",
          "--timeout",
          "120",
        ],
        { encoding: "utf8" },
      );

      if (r.status !== 0) {
        const sessions = spawnSync(
          SESSIONS_BIN_PATH,
          ["list", "--search", NAME, "--json"],
          { encoding: "utf8" },
        );
        const pane = spawnSync("tmux", ["capture-pane", "-pt", NAME], { encoding: "utf8" });
        throw new Error(
          [
            `agent-comms exited ${r.status}`,
            `stdout=${r.stdout}`,
            `stderr=${r.stderr}`,
            `sessions.stdout=${sessions.stdout}`,
            `sessions.stderr=${sessions.stderr}`,
            `pane.stdout=${pane.stdout}`,
            `pane.stderr=${pane.stderr}`,
          ].join("\n"),
        );
      }
      const parsed = JSON.parse(r.stdout);
      expect(parsed.status).toBe("ok");
      expect(parsed.result.text).toContain("PROBE_LIVE_HERMES");

      const after = countHermesProcesses();
      expect(after).toBe(before);
    },
    180_000,
  );
});
