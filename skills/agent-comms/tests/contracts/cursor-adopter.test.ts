import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const FAKE_HOME = mkdtempSync(join(tmpdir(), "agent-comms-cursor-test-"));
const ORIG_HOME = process.env.HOME;
process.env.HOME = FAKE_HOME;

import { expect, test, afterAll } from "bun:test";
import { discoverCursorSessions } from "../../src/adopters/cursor.ts";

afterAll(() => {
  if (ORIG_HOME) process.env.HOME = ORIG_HOME;
  rmSync(FAKE_HOME, { recursive: true, force: true });
});

function seed(workspaceHash: string, chats: string[]) {
  // Clear the WHOLE chats root so tests don't leak state to each other.
  rmSync(join(FAKE_HOME, ".cursor"), { recursive: true, force: true });
  const wsDir = join(FAKE_HOME, ".cursor", "chats", workspaceHash);
  mkdirSync(wsDir, { recursive: true });
  for (const chatId of chats) {
    const chatDir = join(wsDir, chatId);
    mkdirSync(chatDir, { recursive: true });
    writeFileSync(join(chatDir, "store.db"), "fake sqlite content");
  }
}

test("returns empty when chats dir is missing", () => {
  rmSync(join(FAKE_HOME, ".cursor"), { recursive: true, force: true });
  expect(discoverCursorSessions()).toEqual([]);
});

test("adopts every chat dir that has a store.db", () => {
  seed("workspace-1", ["10f20d3d-aaaa-bbbb-cccc-1234", "c5034dc1-aaaa-bbbb-cccc-5678"]);
  const got = discoverCursorSessions();
  expect(got).toHaveLength(2);
  expect(got[0].name).toMatch(/^cs-[a-z0-9]{8}$/);
  expect(got[0].label).toBe(null);
});

test("skips chat dirs without store.db", () => {
  rmSync(join(FAKE_HOME, ".cursor"), { recursive: true, force: true });
  const wsDir = join(FAKE_HOME, ".cursor", "chats", "workspace-1");
  mkdirSync(join(wsDir, "no-store-db"), { recursive: true });
  // No store.db inside

  mkdirSync(join(wsDir, "has-store-db"), { recursive: true });
  writeFileSync(join(wsDir, "has-store-db", "store.db"), "x");

  const got = discoverCursorSessions();
  expect(got).toHaveLength(1);
  expect(got[0].session_id).toBe("has-store-db");
});

test("dedupes the same chatId across workspaces", () => {
  seed("ws-a", ["chat-shared"]);
  // Add second workspace with same chatId
  const ws2 = join(FAKE_HOME, ".cursor", "chats", "ws-b");
  mkdirSync(join(ws2, "chat-shared"), { recursive: true });
  writeFileSync(join(ws2, "chat-shared", "store.db"), "x");

  const got = discoverCursorSessions();
  expect(got).toHaveLength(1);
});

test("captures routing_key with workspace + chat", () => {
  seed("ws-abc", ["chat-xyz"]);
  const got = discoverCursorSessions();
  expect(got[0].routing_key).toBe("cursor:workspace:ws-abc:chat:chat-xyz");
});

test("respects pre-taken names", () => {
  seed("ws-a", ["abc12345-cccc-dddd"]);
  const taken = new Set(["cs-abc12345"]);
  const got = discoverCursorSessions({ takenNames: taken });
  expect(got[0].name).toBe("cs-abc12345-cccc-ddd");
});

test("cursor candidates do not need a per-session cwd (cursor-agent --resume is cwd-agnostic)", () => {
  // Verified empirically 2026-04-27: `cursor-agent --resume <chatId>` succeeds from
  // any cwd. Lock the contract: cursor adopter must NOT set a per-session cwd
  // (unlike claude). If a future cursor-agent CLI change makes resume cwd-scoped,
  // this test will fail and the adopter will need analogous per-candidate cwd
  // derivation (see adopters/claude.ts for the pattern).
  rmSync(join(FAKE_HOME, ".cursor"), { recursive: true, force: true });
  const wsDir = join(FAKE_HOME, ".cursor", "chats", "ws-cwd-test");
  const chatDir = join(wsDir, "feedface-test-id-1234567890ab");
  mkdirSync(chatDir, { recursive: true });
  writeFileSync(join(chatDir, "store.db"), "x");
  const got = discoverCursorSessions();
  expect(got).toHaveLength(1);
  expect(got[0].cwd).toBeUndefined();
});
