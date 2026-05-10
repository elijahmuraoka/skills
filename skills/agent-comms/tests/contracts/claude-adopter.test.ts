import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const FAKE_HOME = mkdtempSync(join(tmpdir(), "agent-comms-claude-test-"));
const ORIG_HOME = process.env.HOME;
process.env.HOME = FAKE_HOME;

import { expect, test, afterAll } from "bun:test";
import { discoverClaudeSessions } from "../../src/adopters/claude.ts";

afterAll(() => {
  if (ORIG_HOME) process.env.HOME = ORIG_HOME;
  rmSync(FAKE_HOME, { recursive: true, force: true });
});

function seed(projectSlug: string, sessions: Array<{ id: string; firstMsg?: string; cwd?: string }>) {
  rmSync(join(FAKE_HOME, ".claude"), { recursive: true, force: true });
  const dir = join(FAKE_HOME, ".claude", "projects", projectSlug);
  mkdirSync(dir, { recursive: true });
  for (const s of sessions) {
    const path = join(dir, s.id + ".jsonl");
    // Real Claude transcripts embed cwd in many event types. Always seed one
    // so the adopter has cwd info; tests can override with cwd: undefined to
    // verify the skip-when-no-cwd path.
    const events: unknown[] = [];
    if (s.cwd !== undefined) {
      events.push({ type: "queue-operation", cwd: s.cwd, sessionId: s.id });
    }
    if (s.firstMsg) {
      events.push({ message: { role: "user", content: s.firstMsg } });
    } else {
      events.push({ message: { role: "system", content: "boot" } });
    }
    writeFileSync(path, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  }
}

test("returns empty when ~/.claude/projects is missing", () => {
  rmSync(join(FAKE_HOME, ".claude"), { recursive: true, force: true });
  expect(discoverClaudeSessions()).toEqual([]);
});

test("adopts each .jsonl in projects/<slug>/", () => {
  seed("-Users-example-repos-tomoji-toolkit", [
    { id: "475e9230-b91f-41a9-aa70-80955d0c2ca8", firstMsg: "fix the failing test", cwd: "/Users/example/repos/tomoji-toolkit" },
  ]);
  const got = discoverClaudeSessions();
  expect(got).toHaveLength(1);
  expect(got[0].session_id).toBe("475e9230-b91f-41a9-aa70-80955d0c2ca8");
  expect(got[0].name).toMatch(/^cc-fix-the-failing-test/);
  expect(got[0].label).toBe("fix the failing test");
  expect(got[0].cwd).toBe("/Users/example/repos/tomoji-toolkit");
});

test("derives a project label from the path slug when no first user text is found", () => {
  seed("-Users-example-repos-tomoji-toolkit", [
    { id: "abc12345-f1a2-431b-8654-556a8a98bac3", cwd: "/Users/example/repos/tomoji-toolkit" },
  ]);
  const got = discoverClaudeSessions();
  expect(got).toHaveLength(1);
  expect(got[0].label).toBe("tomoji-toolkit");
  expect(got[0].name).toMatch(/^cc-tomoji-toolkit/);
});

test("captures routing_key with project slug + session id", () => {
  seed("-some-project", [{ id: "f00d-cafe-1234-aaaa-bbbbcccc", firstMsg: "hello", cwd: "/some/project" }]);
  const got = discoverClaudeSessions();
  expect(got[0].routing_key).toBe("claude:project:-some-project:session:f00d-cafe-1234-aaaa-bbbbcccc");
});

test("dedupes by sessionId across projects", () => {
  rmSync(join(FAKE_HOME, ".claude"), { recursive: true, force: true });
  const proj1 = join(FAKE_HOME, ".claude", "projects", "-proj-a");
  const proj2 = join(FAKE_HOME, ".claude", "projects", "-proj-b");
  mkdirSync(proj1, { recursive: true });
  mkdirSync(proj2, { recursive: true });
  const sharedId = "11111111-2222-3333-4444-555555555555";
  const eventA = JSON.stringify({ type: "queue-operation", cwd: "/proj-a", sessionId: sharedId });
  const eventB = JSON.stringify({ type: "queue-operation", cwd: "/proj-b", sessionId: sharedId });
  writeFileSync(join(proj1, sharedId + ".jsonl"), eventA + "\n" + JSON.stringify({ message: { role: "user", content: "x" } }));
  writeFileSync(join(proj2, sharedId + ".jsonl"), eventB + "\n" + JSON.stringify({ message: { role: "user", content: "y" } }));
  const got = discoverClaudeSessions();
  expect(got).toHaveLength(1);
});

test("respects pre-taken names by appending sessionId suffix", () => {
  seed("-Users-example", [{ id: "abc12345-1111-2222-3333-444455556666", firstMsg: "shared text", cwd: "/Users/example" }]);
  const got = discoverClaudeSessions({ takenNames: new Set(["cc-shared-text"]) });
  expect(got[0].name).toBe("cc-shared-text-abc12345");
});

test("skips sessions with no cwd in transcript (would fail to resume)", () => {
  // No cwd field provided in seed
  seed("-Users-example-repos-tomoji-toolkit", [
    { id: "abc12345-1111-2222-3333-444455556666", firstMsg: "no cwd here" },  // cwd undefined
  ]);
  const got = discoverClaudeSessions();
  expect(got).toHaveLength(0);
});

test("filters out non-.jsonl files in project dir", () => {
  rmSync(join(FAKE_HOME, ".claude"), { recursive: true, force: true });
  const dir = join(FAKE_HOME, ".claude", "projects", "-test");
  mkdirSync(dir, { recursive: true });
  const validId = "abc12345-1111-2222-3333-444455556666";
  writeFileSync(
    join(dir, validId + ".jsonl"),
    JSON.stringify({ type: "x", cwd: "/test" }) + "\n" +
    JSON.stringify({ message: { role: "user", content: "x" } }),
  );
  writeFileSync(join(dir, "README.md"), "not a session");
  writeFileSync(join(dir, "junk.json"), "{}");
  mkdirSync(join(dir, "subagents"), { recursive: true });
  const got = discoverClaudeSessions();
  expect(got).toHaveLength(1);
  expect(got[0].session_id).toBe(validId);
});

test("rejects filenames that don't look like UUIDs", () => {
  rmSync(join(FAKE_HOME, ".claude"), { recursive: true, force: true });
  const dir = join(FAKE_HOME, ".claude", "projects", "-test");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "short.jsonl"), JSON.stringify({}));
  writeFileSync(join(dir, "abcdefg.jsonl"), JSON.stringify({}));
  const got = discoverClaudeSessions();
  expect(got).toHaveLength(0);
});

// --- New: ~/.claude/sessions/<pid>.json scan ---

function seedSessionsFile(pid: number, payload: Record<string, unknown>): void {
  const dir = join(FAKE_HOME, ".claude", "sessions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${pid}.json`), JSON.stringify(payload));
}

test("adopts sessions from ~/.claude/sessions/<pid>.json with friendly names", () => {
  rmSync(join(FAKE_HOME, ".claude"), { recursive: true, force: true });
  seedSessionsFile(1234, {
    pid: 1234,
    sessionId: "aaaa1111-bbbb-2222-cccc-333333333333",
    cwd: "/Users/teammate/projects/myapp",
    name: "big-city-diner",
    startedAt: 1700000000000,
    updatedAt: 1700000999999,
  });
  const got = discoverClaudeSessions();
  expect(got).toHaveLength(1);
  expect(got[0].session_id).toBe("aaaa1111-bbbb-2222-cccc-333333333333");
  expect(got[0].name).toBe("cc-big-city-diner");
  expect(got[0].label).toBe("big-city-diner");
  expect(got[0].cwd).toBe("/Users/teammate/projects/myapp");
  expect(got[0].last_used_at).toBe(1700000999999);
});

test("dedupes when the same sessionId appears in BOTH sessions/ and projects/", () => {
  rmSync(join(FAKE_HOME, ".claude"), { recursive: true, force: true });
  const sharedId = "deadbeef-1234-5678-9abc-def012345678";
  seedSessionsFile(2222, {
    pid: 2222,
    sessionId: sharedId,
    cwd: "/Users/teammate/projects/x",
    name: "fancy-banana-cake",
    updatedAt: 1700000111111,
  });
  // Also seed the same session in projects/
  const projDir = join(FAKE_HOME, ".claude", "projects", "-Users-teammate-projects-x");
  mkdirSync(projDir, { recursive: true });
  writeFileSync(
    join(projDir, sharedId + ".jsonl"),
    JSON.stringify({ type: "x", cwd: "/Users/teammate/projects/x" }) + "\n" +
    JSON.stringify({ message: { role: "user", content: "different first message" } }),
  );
  const got = discoverClaudeSessions();
  expect(got).toHaveLength(1);
  // Friendly name from sessions/ should win over slugged-first-msg from projects/
  expect(got[0].name).toBe("cc-fancy-banana-cake");
  // routing_key should still include project slug since sessions+projects join
  expect(got[0].routing_key).toContain("project:-Users-teammate-projects-x");
});

test("falls back to projects/ for sessions Claude has GC'd from sessions/", () => {
  rmSync(join(FAKE_HOME, ".claude"), { recursive: true, force: true });
  seedSessionsFile(3333, {
    pid: 3333,
    sessionId: "live1111-1111-1111-1111-111111111111",
    cwd: "/proj/live",
    name: "live-session",
    updatedAt: 1700000222222,
  });
  // Old session not in sessions/, only in projects/
  const projDir = join(FAKE_HOME, ".claude", "projects", "-proj-old");
  mkdirSync(projDir, { recursive: true });
  writeFileSync(
    join(projDir, "aabb2222-2222-2222-2222-222222222222.jsonl"),
    JSON.stringify({ type: "x", cwd: "/proj/old", sessionId: "aabb2222-2222-2222-2222-222222222222" }) + "\n" +
    JSON.stringify({ message: { role: "user", content: "older work" } }),
  );
  const got = discoverClaudeSessions();
  expect(got).toHaveLength(2);
  const ids = new Set(got.map((s) => s.session_id));
  expect(ids.has("live1111-1111-1111-1111-111111111111")).toBe(true);
  expect(ids.has("aabb2222-2222-2222-2222-222222222222")).toBe(true);
});

test("skips sessions/<pid>.json with missing sessionId or cwd", () => {
  rmSync(join(FAKE_HOME, ".claude"), { recursive: true, force: true });
  seedSessionsFile(4001, { pid: 4001, cwd: "/no/sessionid" });  // no sessionId
  seedSessionsFile(4002, { pid: 4002, sessionId: "no-cwd-here-1234-5678-9abcdef01234" });  // no cwd
  seedSessionsFile(4003, {
    pid: 4003,
    sessionId: "valid000-0000-0000-0000-000000000000",
    cwd: "/proj/valid",
    name: "valid-session",
  });
  const got = discoverClaudeSessions();
  expect(got).toHaveLength(1);
  expect(got[0].session_id).toBe("valid000-0000-0000-0000-000000000000");
});
