import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const FAKE_HOME = mkdtempSync(join(tmpdir(), "agent-comms-codex-test-"));
const ORIG_HOME = process.env.HOME;
process.env.HOME = FAKE_HOME;

import { expect, test, afterAll } from "bun:test";
import { discoverCodexSessions } from "../../src/adopters/codex.ts";

afterAll(() => {
  if (ORIG_HOME) process.env.HOME = ORIG_HOME;
  rmSync(FAKE_HOME, { recursive: true, force: true });
});

function seed(lines: Array<Record<string, unknown>>) {
  const dir = join(FAKE_HOME, ".codex");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "session_index.jsonl"),
    lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
  );
}

test("returns empty when session_index.jsonl is missing", () => {
  rmSync(join(FAKE_HOME, ".codex"), { recursive: true, force: true });
  expect(discoverCodexSessions()).toEqual([]);
});

test("adopts JSONL entries, uses thread_name as label, sorts by recency", () => {
  seed([
    { id: "uuid-newer", thread_name: "fix-network",  updated_at: "2026-04-10T18:05:49Z" },
    { id: "uuid-older", thread_name: "fix-openclaw", updated_at: "2026-03-11T16:16:43Z" },
  ]);
  const got = discoverCodexSessions();
  expect(got).toHaveLength(2);
  expect(got[0].name).toBe("cx-fix-network");
  expect(got[0].label).toBe("fix-network");
  expect(got[0].session_id).toBe("uuid-newer");
  expect(got[1].session_id).toBe("uuid-older");
});

test("skips lines without id or with malformed JSON", () => {
  // Manually write a malformed line + a valid one
  const dir = join(FAKE_HOME, ".codex");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "session_index.jsonl"),
    `not valid json line\n` +
    `{"thread_name":"no-id","updated_at":"2026-01-01T00:00:00Z"}\n` +
    `{"id":"valid","thread_name":"good","updated_at":"2026-01-02T00:00:00Z"}\n`,
  );
  const got = discoverCodexSessions();
  expect(got).toHaveLength(1);
  expect(got[0].session_id).toBe("valid");
});

test("dedupes duplicate ids (last write wins is fine)", () => {
  seed([
    { id: "shared", thread_name: "first",  updated_at: "2026-01-01T00:00:00Z" },
    { id: "shared", thread_name: "second", updated_at: "2026-01-02T00:00:00Z" },
  ]);
  const got = discoverCodexSessions();
  expect(got).toHaveLength(1);
});

test("falls back to current time when updated_at is malformed", () => {
  const before = Date.now();
  seed([{ id: "bad-ts", thread_name: "x", updated_at: "not-a-date" }]);
  const got = discoverCodexSessions();
  expect(got).toHaveLength(1);
  // Should be approx now
  expect(got[0].last_used_at).toBeGreaterThanOrEqual(before);
});

test("name collisions get suffixed with session_id slice", () => {
  seed([
    { id: "11111111-aaaa-bbbb-cccc", thread_name: "shared-name", updated_at: "2026-01-02T00:00:00Z" },
    { id: "22222222-aaaa-bbbb-cccc", thread_name: "shared-name", updated_at: "2026-01-01T00:00:00Z" },
  ]);
  const got = discoverCodexSessions();
  expect(got).toHaveLength(2);
  expect(got[0].name).toBe("cx-shared-name");
  expect(got[1].name).toBe("cx-shared-name-22222222");
});

test("captures routing_key", () => {
  seed([{ id: "abc-123", thread_name: "x", updated_at: "2026-01-01T00:00:00Z" }]);
  const got = discoverCodexSessions();
  expect(got[0].routing_key).toBe("codex:session:abc-123");
});
