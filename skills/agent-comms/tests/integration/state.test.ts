import { mkdtempSync, rmSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const TMP = mkdtempSync(join(tmpdir(), "agent-comms-state-test-"));
process.env.AGENT_COMMS_STATE_DIR = TMP;

import { expect, test, beforeAll, afterAll } from "bun:test";

const DB_PATH = join(TMP, "state.db");

beforeAll(() => {
  if (existsSync(DB_PATH)) rmSync(DB_PATH);
});

afterAll(() => {
  if (existsSync(TMP)) rmSync(TMP, { recursive: true, force: true });
});

test("db() creates schema and tables exist", async () => {
  const { db, insertUsage, recentUsage } = await import("../../src/state.ts");
  db();
  expect(existsSync(DB_PATH)).toBe(true);
  insertUsage({ agent: "openclaw", primitive: "send", status: "ok", duration_ms: 123, depth: 0 });
  const rows = recentUsage({ limit: 5 });
  expect(rows.length).toBe(1);
  expect(rows[0].agent).toBe("openclaw");
});
