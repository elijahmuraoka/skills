import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  countAgentProcesses,
  killLiveSession,
  shouldSkip,
  spawnLiveSession,
  tmuxAvailable,
} from "./_live-helper.ts";

const BIN = join(import.meta.dir, "../../bin/agent-comms");
const NAME = `ac-live-cursor-${Date.now()}`;
const SKIP = shouldSkip("cursor") || !tmuxAvailable();

beforeAll(() => {
  if (SKIP) return;
  killLiveSession(NAME);
  spawnLiveSession("cursor", NAME);
}, 30_000);

afterAll(() => {
  if (SKIP) return;
  killLiveSession(NAME);
}, 10_000);

describe.skipIf(SKIP)("live cursor paste end-to-end", () => {
  test(
    "round-trips a message and returns the response with no second cursor-agent process",
    () => {
      // Cursor's binary is `cursor-agent`, not `cursor`.
      const before = countAgentProcesses("cursor-agent");

      const r = spawnSync(
        BIN,
        [
          "send",
          "--name",
          NAME,
          "--message",
          "Reply with exactly the literal string PROBE_LIVE_CURSOR and nothing else.",
          "--format",
          "json",
          "--timeout",
          "240",
        ],
        { encoding: "utf8" },
      );

      expect(r.status).toBe(0);
      const parsed = JSON.parse(r.stdout);
      expect(parsed.status).toBe("ok");
      expect(parsed.result.text).toContain("PROBE_LIVE_CURSOR");

      const after = countAgentProcesses("cursor-agent");
      expect(after).toBe(before);
    },
    300_000,
  );
});
