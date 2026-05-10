import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Database } from "bun:sqlite";

const FAKE_HOME = mkdtempSync(join(tmpdir(), "agent-comms-cs-labels-test-"));
const ORIG_HOME = process.env.HOME;
process.env.HOME = FAKE_HOME;

import { expect, test, afterAll } from "bun:test";
import { discoverCursorSessions } from "../../src/adopters/cursor.ts";

afterAll(() => {
  if (ORIG_HOME) process.env.HOME = ORIG_HOME;
  rmSync(FAKE_HOME, { recursive: true, force: true });
});

/**
 * Real cursor schema (verified 2026-04-28 against cursor 2026.04.17-787b533):
 *   meta(key TEXT PRIMARY KEY, value TEXT)
 *   blobs(id TEXT PRIMARY KEY, data BLOB)
 *
 * meta.key='0', meta.value is HEX-encoded UTF-8 JSON like:
 *   {"agentId":"...","latestRootBlobId":"...","name":"My Chat",
 *    "mode":"default","isRunEverything":false,"createdAt":1777319512980}
 *
 * Cursor's default chat name is "New Agent" — we treat that as no-name so
 * adoption falls back to the chatId-based base name.
 */
type Mode = "named" | "default" | "empty-name" | "whitespace-name" | "invalid-hex" | "valid-hex-bad-json" | "no-meta-row" | "non-string-name";

function seedChatWithStoreDb(chatId: string, mode: Mode, customName?: string) {
  const wsDir = join(FAKE_HOME, ".cursor", "chats", "ws-test");
  const chatDir = join(wsDir, chatId);
  mkdirSync(chatDir, { recursive: true });
  const dbPath = join(chatDir, "store.db");
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);`);
  db.exec(`CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB);`);

  let value: string | null = null;
  switch (mode) {
    case "named":
      value = Buffer.from(JSON.stringify({ agentId: chatId, name: customName ?? "Fix the trade bug", mode: "default", createdAt: 1 }), "utf8").toString("hex");
      break;
    case "default":
      value = Buffer.from(JSON.stringify({ agentId: chatId, name: "New Agent" }), "utf8").toString("hex");
      break;
    case "empty-name":
      value = Buffer.from(JSON.stringify({ agentId: chatId, name: "" }), "utf8").toString("hex");
      break;
    case "whitespace-name":
      value = Buffer.from(JSON.stringify({ agentId: chatId, name: "   \t\n  " }), "utf8").toString("hex");
      break;
    case "invalid-hex":
      value = "not-valid-hex-zzzz";
      break;
    case "valid-hex-bad-json":
      value = Buffer.from("this is not json", "utf8").toString("hex");
      break;
    case "non-string-name":
      value = Buffer.from(JSON.stringify({ agentId: chatId, name: 12345 }), "utf8").toString("hex");
      break;
    case "no-meta-row":
      // Insert nothing into meta
      break;
  }
  if (value !== null) db.run(`INSERT INTO meta (key, value) VALUES ('0', ?)`, [value]);
  db.close();
}

test("uses meta.key=0 name when user-renamed", () => {
  rmSync(join(FAKE_HOME, ".cursor"), { recursive: true, force: true });
  seedChatWithStoreDb("aaa11111-bbbb-cccc-dddd-eeee", "named");
  const got = discoverCursorSessions();
  expect(got).toHaveLength(1);
  expect(got[0].label).toBe("Fix the trade bug");
  expect(got[0].name).toMatch(/^cs-fix-the-trade-bug/);
});

test("treats cursor's default 'New Agent' name as no-label", () => {
  rmSync(join(FAKE_HOME, ".cursor"), { recursive: true, force: true });
  seedChatWithStoreDb("bbb22222-bbbb-cccc-dddd-eeee", "default");
  const got = discoverCursorSessions();
  expect(got).toHaveLength(1);
  expect(got[0].label).toBe(null);
  expect(got[0].name).toBe("cs-bbb22222");
});

test("falls back to chatId-only when meta missing", () => {
  rmSync(join(FAKE_HOME, ".cursor"), { recursive: true, force: true });
  seedChatWithStoreDb("ccc33333-bbbb-cccc-dddd-eeee", "no-meta-row");
  const got = discoverCursorSessions();
  expect(got).toHaveLength(1);
  expect(got[0].label).toBe(null);
  expect(got[0].name).toBe("cs-ccc33333");
});

test("falls back when name is empty string", () => {
  rmSync(join(FAKE_HOME, ".cursor"), { recursive: true, force: true });
  seedChatWithStoreDb("ddd44444-bbbb-cccc-dddd-eeee", "empty-name");
  const got = discoverCursorSessions();
  expect(got).toHaveLength(1);
  expect(got[0].label).toBe(null);
});

test("falls back when name is whitespace-only", () => {
  rmSync(join(FAKE_HOME, ".cursor"), { recursive: true, force: true });
  seedChatWithStoreDb("eee55555-bbbb-cccc-dddd-eeee", "whitespace-name");
  const got = discoverCursorSessions();
  expect(got).toHaveLength(1);
  expect(got[0].label).toBe(null);
});

test("falls back on invalid hex (does not Buffer.from-truncate to garbage)", () => {
  // Codex flagged this: Buffer.from(hex, "hex") is permissive and produces
  // truncated buffers on bad input. Strict hex regex must reject before decode.
  rmSync(join(FAKE_HOME, ".cursor"), { recursive: true, force: true });
  seedChatWithStoreDb("fff66666-bbbb-cccc-dddd-eeee", "invalid-hex");
  const got = discoverCursorSessions();
  expect(got).toHaveLength(1);
  expect(got[0].label).toBe(null);
  expect(got[0].name).toBe("cs-fff66666");
});

test("falls back on valid hex but non-JSON bytes", () => {
  rmSync(join(FAKE_HOME, ".cursor"), { recursive: true, force: true });
  seedChatWithStoreDb("999aaaaa-bbbb-cccc-dddd-eeee", "valid-hex-bad-json");
  const got = discoverCursorSessions();
  expect(got).toHaveLength(1);
  expect(got[0].label).toBe(null);
});

test("falls back when name field is non-string", () => {
  rmSync(join(FAKE_HOME, ".cursor"), { recursive: true, force: true });
  seedChatWithStoreDb("888bbbbb-bbbb-cccc-dddd-eeee", "non-string-name");
  const got = discoverCursorSessions();
  expect(got).toHaveLength(1);
  expect(got[0].label).toBe(null);
});

test("handles unreadable store.db without crashing", () => {
  rmSync(join(FAKE_HOME, ".cursor"), { recursive: true, force: true });
  const wsDir = join(FAKE_HOME, ".cursor", "chats", "ws-bad");
  const chatDir = join(wsDir, "777ccccc-bbbb-cccc-dddd-eeee");
  mkdirSync(chatDir, { recursive: true });
  // Garbage instead of a valid sqlite file
  writeFileSync(join(chatDir, "store.db"), "this is not a sqlite file");
  const got = discoverCursorSessions();
  expect(got).toHaveLength(1);
  expect(got[0].label).toBe(null);
});

test("name with special chars slugs correctly", () => {
  rmSync(join(FAKE_HOME, ".cursor"), { recursive: true, force: true });
  seedChatWithStoreDb("666ddddd-bbbb-cccc-dddd-eeee", "named", "Refactor: API + Tests!");
  const got = discoverCursorSessions();
  expect(got).toHaveLength(1);
  expect(got[0].label).toBe("Refactor: API + Tests!");
  expect(got[0].name).toMatch(/^cs-refactor-api-tests/);
});
