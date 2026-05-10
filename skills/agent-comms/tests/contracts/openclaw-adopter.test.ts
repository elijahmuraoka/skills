import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// HOME override must happen before importing the adopter (it reads $HOME at call time).
const FAKE_HOME = mkdtempSync(join(tmpdir(), "agent-comms-adopter-test-"));
const ORIG_HOME = process.env.HOME;
process.env.HOME = FAKE_HOME;

import { expect, test, afterAll } from "bun:test";
import { discoverOpenclawSessions } from "../../src/adopters/openclaw.ts";

afterAll(() => {
  if (ORIG_HOME) process.env.HOME = ORIG_HOME;
  rmSync(FAKE_HOME, { recursive: true, force: true });
});

function seed(sessions: Record<string, unknown>) {
  const dir = join(FAKE_HOME, ".openclaw", "agents", "main", "sessions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "sessions.json"), JSON.stringify(sessions));
}

test("returns empty when sessions.json is missing", () => {
  rmSync(join(FAKE_HOME, ".openclaw"), { recursive: true, force: true });
  expect(discoverOpenclawSessions()).toEqual([]);
});

test("adopts entries with sessionId, skips Cron: by default, sorts by recency", () => {
  seed({
    "agent:main:main": { sessionId: "uuid-newer", updatedAt: 2000, label: null },
    "agent:main:telegram:group:-100:topic:1028": { sessionId: "uuid-older", updatedAt: 1000, label: null },
    "agent:main:cron:xxx": { sessionId: "uuid-cron", updatedAt: 3000, label: "Cron: foo" },
    "agent:main:user:noid": { updatedAt: 4000, label: "no session id" },
    "agent:main:user:archived": { sessionId: "uuid-arch", updatedAt: 5000, label: "Archived", archived: true },
  });

  const got = discoverOpenclawSessions();
  expect(got).toHaveLength(2);
  expect(got[0].session_id).toBe("uuid-newer");
  expect(got[0].name).toBe("oc-main");
  expect(got[1].session_id).toBe("uuid-older");
  expect(got[1].name).toBe("oc-tg-1028");
});

test("uses routing key for cron-by-key (no label) too", () => {
  seed({
    // No label, but key says cron — must still skip.
    "agent:main:cron:abc-123": { sessionId: "uuid-cron-nolabel", updatedAt: 1000 },
  });
  expect(discoverOpenclawSessions()).toHaveLength(0);
});

test("includes cron entries when skipCron=false; name uses routing key", () => {
  seed({
    "agent:main:cron:abc12345-foo": { sessionId: "uuid-cron", updatedAt: 1000, label: "Cron: foo" },
  });
  const got = discoverOpenclawSessions({ skipCron: false });
  expect(got).toHaveLength(1);
  expect(got[0].name).toBe("oc-cron-abc12345-cron-foo");
});

test("slack thread keys produce slack-prefixed names", () => {
  seed({
    "agent:main:slack:channel:C12345ABC:thread:1234567.890": {
      sessionId: "uuid-slack",
      updatedAt: 1000,
      label: null,
    },
  });
  const got = discoverOpenclawSessions();
  expect(got).toHaveLength(1);
  expect(got[0].name).toMatch(/^oc-slack-c12345abc-/);
});

test("telegram with label appends the label slug", () => {
  seed({
    "agent:main:telegram:group:-100:topic:42": {
      sessionId: "uuid-tg-labeled",
      updatedAt: 1000,
      label: "Upgrades & stabilization",
    },
  });
  const got = discoverOpenclawSessions();
  expect(got[0].name).toBe("oc-tg-42-upgrades-stabilizati");
});

test("name collisions get suffixed with session_id slice", () => {
  seed({
    "agent:main:telegram:group:-1:topic:42": { sessionId: "11111111-aaaa-bbbb-cccc-dddddddddddd", updatedAt: 2000, label: null },
    // Different group but same topic id → same routing-derived name → must collide-suffix
    "agent:main:telegram:group:-2:topic:42": { sessionId: "22222222-aaaa-bbbb-cccc-dddddddddddd", updatedAt: 1000, label: null },
  });
  const got = discoverOpenclawSessions();
  expect(got).toHaveLength(2);
  expect(got[0].name).toBe("oc-tg-42");
  expect(got[1].name).toBe("oc-tg-42-22222222");
});

test("respects pre-taken names from caller", () => {
  seed({
    "agent:main:main": { sessionId: "11111111-aaaa-bbbb-cccc-dddddddddddd", updatedAt: 2000, label: null },
  });
  const taken = new Set(["oc-main"]);
  const got = discoverOpenclawSessions({ takenNames: taken });
  expect(got).toHaveLength(1);
  expect(got[0].name).toBe("oc-main-11111111");
});

test("unknown routing key shape falls back to session_id slice", () => {
  seed({
    "agent:main:weird:custom:thing": { sessionId: "abcdefab-cd-ef", updatedAt: 1000, label: null },
  });
  const got = discoverOpenclawSessions();
  expect(got[0].name).toBe("oc-abcdefab");
});

test("captures routing_key in candidate", () => {
  seed({
    "agent:main:telegram:group:-100:topic:1028": { sessionId: "uuid", updatedAt: 1000, label: null },
  });
  const got = discoverOpenclawSessions();
  expect(got[0].routing_key).toBe("agent:main:telegram:group:-100:topic:1028");
});

test("telegram topic name is enriched from transcript file when label is absent", () => {
  // Create a fake transcript file with telegram metadata containing topic_name
  const sessionId = "f00d-cafe-1234";
  const topicId = "999";
  seed({
    [`agent:main:telegram:group:-100:topic:${topicId}`]: { sessionId, updatedAt: 1000 },
  });
  const dir = join(FAKE_HOME, ".openclaw", "agents", "main", "sessions");
  mkdirSync(dir, { recursive: true });
  // The transcript stores the metadata block as a JSON-encoded string field
  // (so quotes are backslash-escaped in the bytes on disk).
  const fakeEvent = JSON.stringify({
    type: "message",
    message: {
      role: "user",
      content: [{ type: "text", text: 'Conversation info:\n```json\n{ "topic_name": "Trading", "topic_id": "999" }\n```' }],
    },
  });
  writeFileSync(join(dir, `${sessionId}-topic-${topicId}.jsonl`), fakeEvent + "\n");

  const got = discoverOpenclawSessions();
  expect(got).toHaveLength(1);
  expect(got[0].label).toBe("Trading");
  expect(got[0].name).toBe("oc-tg-999-trading");
});

test("topic name extraction is silent when transcript file is missing", () => {
  seed({
    "agent:main:telegram:group:-100:topic:42": { sessionId: "no-transcript", updatedAt: 1000 },
  });
  const got = discoverOpenclawSessions();
  expect(got[0].name).toBe("oc-tg-42");
  expect(got[0].label).toBe(null);
});

test("returns empty on malformed sessions.json", () => {
  const dir = join(FAKE_HOME, ".openclaw", "agents", "main", "sessions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "sessions.json"), "{ not valid json");
  expect(discoverOpenclawSessions()).toEqual([]);
});

test("walks all openclaw agent slugs by default (multi-agent install)", () => {
  // Real-world: ~/.openclaw/agents/{main,lingling,ryu,...} — adopt-sessions
  // without --openclaw-agent should pick up all of them, not just "main".
  rmSync(join(FAKE_HOME, ".openclaw"), { recursive: true, force: true });

  for (const slug of ["main", "lingling", "ryu"]) {
    const dir = join(FAKE_HOME, ".openclaw", "agents", slug, "sessions");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "sessions.json"),
      JSON.stringify({
        [`agent:${slug}:main`]: { sessionId: `uuid-${slug}`, updatedAt: 1000, label: null },
      }),
    );
  }

  const got = discoverOpenclawSessions();
  const ids = got.map((c) => c.session_id).sort();
  expect(ids).toEqual(["uuid-lingling", "uuid-main", "uuid-ryu"]);

  // The "main" slug is pinned first (canonical primary), so it claims the
  // bare base name "oc-main"; lingling/ryu sort alphabetically after main
  // and get suffixed when their routing-derived name also resolves to "oc-main".
  const lingling = got.find((c) => c.session_id === "uuid-lingling");
  expect(lingling?.routing_key).toBe("agent:lingling:main");
});

test("main slug is pinned first regardless of alphabetic ordering", () => {
  // Prevents the regression where lingling (sorts before main alphabetically)
  // would claim "oc-main" before the actual main agent could.
  rmSync(join(FAKE_HOME, ".openclaw"), { recursive: true, force: true });
  for (const slug of ["lingling", "main", "alpha"]) {
    const dir = join(FAKE_HOME, ".openclaw", "agents", slug, "sessions");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "sessions.json"),
      JSON.stringify({
        [`agent:${slug}:main`]: { sessionId: `uuid-${slug}`, updatedAt: 1000, label: null },
      }),
    );
  }
  const got = discoverOpenclawSessions();
  const main = got.find((c) => c.session_id === "uuid-main");
  expect(main?.name).toBe("oc-main"); // main wins, not alpha or lingling
});

test("ignores hostile slug entries that aren't a-zA-Z0-9_- (no path traversal)", () => {
  // Defense in depth: if someone seeds ~/.openclaw/agents/../evil/sessions/sessions.json,
  // the strict slug regex must reject the dirent and not let `join()` escape.
  rmSync(join(FAKE_HOME, ".openclaw"), { recursive: true, force: true });
  // Set up a "good" slug
  const goodDir = join(FAKE_HOME, ".openclaw", "agents", "main", "sessions");
  mkdirSync(goodDir, { recursive: true });
  writeFileSync(
    join(goodDir, "sessions.json"),
    JSON.stringify({ "agent:main:main": { sessionId: "good", updatedAt: 1, label: null } }),
  );
  // Try to plant a hostile dirent. We can't actually name a dir ".." but we
  // can use suspicious chars the regex must reject.
  const badDir = join(FAKE_HOME, ".openclaw", "agents", "with spaces", "sessions");
  mkdirSync(badDir, { recursive: true });
  writeFileSync(
    join(badDir, "sessions.json"),
    JSON.stringify({ "agent:evil:main": { sessionId: "evil", updatedAt: 99, label: null } }),
  );

  const got = discoverOpenclawSessions();
  const ids = got.map((c) => c.session_id);
  expect(ids).toContain("good");
  expect(ids).not.toContain("evil"); // "with spaces" rejected by slug regex
});

test("explicit openclawAgent still scopes to a single slug", () => {
  rmSync(join(FAKE_HOME, ".openclaw"), { recursive: true, force: true });
  for (const slug of ["main", "lingling"]) {
    const dir = join(FAKE_HOME, ".openclaw", "agents", slug, "sessions");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "sessions.json"),
      JSON.stringify({
        [`agent:${slug}:main`]: { sessionId: `uuid-${slug}`, updatedAt: 1000, label: null },
      }),
    );
  }

  const got = discoverOpenclawSessions({ openclawAgent: "lingling" });
  expect(got).toHaveLength(1);
  expect(got[0].session_id).toBe("uuid-lingling");
});
