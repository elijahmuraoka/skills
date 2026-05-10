import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTomojiSessions, lookupTomojiSession } from "../../src/tomoji_sessions.ts";

let dir: string;
let prevHome: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ac-tomoji-"));
  prevHome = process.env.HOME;
  process.env.HOME = dir;
});

afterEach(() => {
  if (prevHome) process.env.HOME = prevHome;
  else delete process.env.HOME;
  rmSync(dir, { recursive: true, force: true });
});

test("loadTomojiSessions returns null when file missing", () => {
  expect(loadTomojiSessions()).toBeNull();
});

test("loadTomojiSessions returns null when file is malformed JSON", () => {
  mkdirSync(join(dir, ".tomoji"));
  writeFileSync(join(dir, ".tomoji", "sessions.json"), "not json{");
  expect(loadTomojiSessions()).toBeNull();
});

test("loadTomojiSessions returns parsed registry", () => {
  mkdirSync(join(dir, ".tomoji"));
  writeFileSync(join(dir, ".tomoji", "sessions.json"), JSON.stringify({
    version: 1,
    hostname: "test-host",
    sessions: { "my-task": {
      name: "my-task", repo: "/tmp/x", task: "do thing",
      host: "test-host", created_at: "2026-05-02T00:00:00Z",
      cmd: "claude --remote-control my-task", tmux_session_id: "$1",
    } },
  }));
  const reg = loadTomojiSessions();
  expect(reg).not.toBeNull();
  expect(reg!.sessions["my-task"].cmd).toContain("claude");
});

test("lookupTomojiSession finds entry by name", () => {
  mkdirSync(join(dir, ".tomoji"));
  writeFileSync(join(dir, ".tomoji", "sessions.json"), JSON.stringify({
    version: 1, hostname: "test-host",
    sessions: { foo: { name: "foo", repo: null, task: "t", host: "test-host",
      created_at: "2026-05-02T00:00:00Z", cmd: null, tmux_session_id: null } },
  }));
  expect(lookupTomojiSession("foo")?.name).toBe("foo");
  expect(lookupTomojiSession("missing")).toBeNull();
});
