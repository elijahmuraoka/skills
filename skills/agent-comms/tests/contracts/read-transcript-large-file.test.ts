import { mkdtempSync, mkdirSync, writeFileSync, rmSync, openSync, writeSync, closeSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const FAKE_HOME = mkdtempSync(join(tmpdir(), "agent-comms-rt-large-test-"));
const ORIG_HOME = process.env.HOME;
const ORIG_STATE = process.env.AGENT_COMMS_STATE_DIR;
process.env.HOME = FAKE_HOME;
process.env.AGENT_COMMS_STATE_DIR = join(FAKE_HOME, ".agent-comms");

import { expect, test, afterAll } from "bun:test";
import { handleReadTranscript } from "../../src/primitives/read_transcript.ts";
import { db } from "../../src/state.ts";
import { ensureStateDir } from "../../src/registry.ts";

afterAll(() => {
  if (ORIG_HOME) process.env.HOME = ORIG_HOME;
  if (ORIG_STATE) process.env.AGENT_COMMS_STATE_DIR = ORIG_STATE;
  else delete process.env.AGENT_COMMS_STATE_DIR;
  rmSync(FAKE_HOME, { recursive: true, force: true });
});

test("read-transcript on a >16MB transcript reads only the tail window without OOM", () => {
  // Codex rollouts on long sessions can hit 50MB+. Loading the whole file
  // into a string then split-by-line easily 5x's that in V8 string memory.
  // We cap whole-file reads at 16MB; past that, we tail-window 8MB from EOF.
  ensureStateDir();
  const sid = "huge-rollout-test-sid";
  db().run(
    `INSERT INTO sessions (name, agent, session_id, cwd, created_at, last_used_at, state, depth, parent_session, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      "cx-huge", "codex", sid, "/tmp", Date.now(), Date.now(), "active", 0, null,
      JSON.stringify({ source: "adopted", routing_key: `codex:session:${sid}` }),
    ],
  );

  const dir = join(FAKE_HOME, ".codex", "sessions", "2026", "04", "27");
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `rollout-2026-04-27T12-00-00-${sid}.jsonl`);

  // Build a fake huge file: ~20MB of padding events the parser will skip
  // (event_msg is not a recognized turn shape), then a real message turn
  // at the end. Tail-window read should still find the real turn.
  const fd = openSync(filePath, "w");
  try {
    const padEvent = JSON.stringify({ type: "event_msg", payload: { type: "task_started" }, padding: "x".repeat(10000) }) + "\n";
    // ~20MB of padding events
    for (let i = 0; i < 2200; i++) {
      writeSync(fd, padEvent);
    }
    // Real message turn at the end
    const realTurn = JSON.stringify({
      type: "response_item",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "tail-window-marker-message" }] },
    }) + "\n";
    writeSync(fd, realTurn);
  } finally {
    closeSync(fd);
  }

  const r = handleReadTranscript({ name: "cx-huge", tail: 5 });
  // bun:test handles the awaitable; using sync-ish call here for brevity
  return r.then((res) => {
    expect(res.code).toBe(0);
    expect(res.payload.status).toBe("ok");
    const result = res.payload.result as { count: number; turns: Array<{ text: string }> };
    expect(result.count).toBeGreaterThanOrEqual(1);
    // The real marker message must still be present at the end of the tail
    const lastText = result.turns[result.turns.length - 1].text;
    expect(lastText).toBe("tail-window-marker-message");
  });
});
