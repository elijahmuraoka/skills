import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

// Use a per-test temp state dir so tests don't trample real state.
let TMP_DIR: string;
let prevStateDir: string | undefined;

function stateFilePath(): string {
  return path.join(TMP_DIR, "state", "paste-rate.json");
}

describe("paste rate limiter", () => {
  beforeEach(() => {
    TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ac-rate-limit-"));
    prevStateDir = process.env.AGENT_COMMS_STATE_DIR;
    process.env.AGENT_COMMS_STATE_DIR = TMP_DIR;
    try { fs.unlinkSync(stateFilePath()); } catch { /* not present */ }
  });

  afterEach(() => {
    try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch { /* best-effort */ }
    if (prevStateDir !== undefined) process.env.AGENT_COMMS_STATE_DIR = prevStateDir;
    else delete process.env.AGENT_COMMS_STATE_DIR;
  });

  test("first 10 pastes to same destination are allowed", async () => {
    const { checkAndRecordPaste } = await import("../../src/transports/rate-limit.ts");
    for (let i = 0; i < 10; i++) {
      expect(checkAndRecordPaste("test-session-A")).toBeNull();
    }
  });

  test("11th paste within window is rate-limited", async () => {
    const { checkAndRecordPaste } = await import("../../src/transports/rate-limit.ts");
    for (let i = 0; i < 10; i++) {
      checkAndRecordPaste("test-session-B");
    }
    const result = checkAndRecordPaste("test-session-B");
    expect(result).not.toBeNull();
    expect(result).toContain("paste rate limit");
  });

  test("rate limit is per-destination, not global", async () => {
    const { checkAndRecordPaste } = await import("../../src/transports/rate-limit.ts");
    for (let i = 0; i < 10; i++) {
      checkAndRecordPaste("test-session-C");
    }
    // C is rate-limited but D should still be fine
    expect(checkAndRecordPaste("test-session-C")).not.toBeNull();
    expect(checkAndRecordPaste("test-session-D")).toBeNull();
  });
});
