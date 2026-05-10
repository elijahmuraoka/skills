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
const NAME = `ac-live-claude-${Date.now()}`;
const SKIP = shouldSkip("claude") || !tmuxAvailable();

beforeAll(() => {
  if (SKIP) return;
  killLiveSession(NAME);
  spawnLiveSession("claude", NAME);
}, 30_000);

afterAll(() => {
  if (SKIP) return;
  killLiveSession(NAME);
}, 10_000);

describe.skipIf(SKIP)("live claude paste end-to-end", () => {
  test(
    "round-trips a message and returns the response with no second claude process",
    () => {
      const before = countAgentProcesses("claude");

      const r = spawnSync(
        BIN,
        [
          "send",
          "--name",
          NAME,
          "--message",
          "Reply with exactly the literal string PROBE_LIVE_CLAUDE and nothing else.",
          "--format",
          "json",
          "--timeout",
          "120",
        ],
        { encoding: "utf8" },
      );

      expect(r.status).toBe(0);
      const parsed = JSON.parse(r.stdout);
      expect(parsed.status).toBe("ok");
      expect(parsed.result.text).toContain("PROBE_LIVE_CLAUDE");

      const after = countAgentProcesses("claude");
      expect(after).toBe(before);
    },
    180_000,
  );
});
