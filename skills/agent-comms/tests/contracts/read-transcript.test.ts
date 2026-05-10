import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const FAKE_HOME = mkdtempSync(join(tmpdir(), "agent-comms-rt-test-"));
const ORIG_HOME = process.env.HOME;
process.env.HOME = FAKE_HOME;
process.env.AGENT_COMMS_STATE_DIR = join(FAKE_HOME, ".agent-comms");

import { expect, test, afterAll, beforeEach } from "bun:test";
import { handleReadTranscript } from "../../src/primitives/read_transcript.ts";
import { db } from "../../src/state.ts";
import { ensureStateDir } from "../../src/registry.ts";

interface TranscriptTurn {
  role: string;
  text: string;
  timestamp: string | null;
}

afterAll(() => {
  if (ORIG_HOME) process.env.HOME = ORIG_HOME;
  delete process.env.AGENT_COMMS_STATE_DIR;
  rmSync(FAKE_HOME, { recursive: true, force: true });
});

beforeEach(() => {
  ensureStateDir();
  db().run("DELETE FROM sessions");
});

function seedOpenclawTopicTranscript(sessionId: string, topicId: string, turns: Array<{role: string; text: string}>) {
  const dir = join(FAKE_HOME, ".openclaw", "agents", "main", "sessions");
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `${sessionId}-topic-${topicId}.jsonl`);
  const events = turns.map((t, i) => ({
    type: "message",
    timestamp: new Date(Date.UTC(2026, 3, 27, 12, i)).toISOString(),
    message: { role: t.role, content: [{ type: "text", text: t.text }] },
  }));
  writeFileSync(filePath, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
}

function seedClaudeProjectTranscript(projectSlug: string, sessionId: string, turns: Array<{role: string; text: string}>) {
  const dir = join(FAKE_HOME, ".claude", "projects", projectSlug);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `${sessionId}.jsonl`);
  const events = turns.map((t, i) => ({
    timestamp: new Date(Date.UTC(2026, 3, 27, 12, i)).toISOString(),
    message: { role: t.role, content: [{ type: "text", text: t.text }] },
  }));
  writeFileSync(filePath, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
}

function seedCodexRolloutTranscript(sessionId: string, turns: Array<{role: string; text: string}>) {
  const dir = join(FAKE_HOME, ".codex", "sessions", "2026", "04", "27");
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `rollout-2026-04-27T12-00-00-${sessionId}.jsonl`);
  const events = turns.map((t, i) => ({
    timestamp: new Date(Date.UTC(2026, 3, 27, 12, i)).toISOString(),
    message: { role: t.role, content: t.text },
  }));
  writeFileSync(filePath, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
}

test("read-transcript returns last N turns from an openclaw topic transcript", async () => {
  const sid = "f3b07fc8-df20-4ccc-90cc-17325de3632d";
  db().run(
    `INSERT INTO sessions (name, agent, session_id, cwd, created_at, last_used_at, state, depth, parent_session, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      "oc-tg-1028-upgrades", "openclaw", sid, "/Users/example/.openclaw/workspace",
      Date.now(), Date.now(), "active", 0, null,
      JSON.stringify({ source: "adopted", routing_key: "agent:main:telegram:group:-100:topic:1028" }),
    ],
  );
  seedOpenclawTopicTranscript(sid, "1028", [
    { role: "user",      text: "first user msg" },
    { role: "assistant", text: "first assistant msg" },
    { role: "user",      text: "second user msg" },
    { role: "assistant", text: "second assistant msg" },
    { role: "user",      text: "third user msg" },
    { role: "assistant", text: "third assistant msg" },
  ]);

  const r = await handleReadTranscript({ name: "oc-tg-1028-upgrades", tail: 4 });
  expect(r.code).toBe(0);
  expect(r.payload.status).toBe("ok");
  const result = r.payload.result as { count: number; turns: Array<{ role: string; text: string }> };
  expect(result.count).toBe(4);
  expect(result.turns[0].text).toBe("second user msg");
  expect(result.turns[3].text).toBe("third assistant msg");
  expect(result.turns[3].role).toBe("assistant");
});

test("read-transcript returns turns from a claude project transcript", async () => {
  const sid = "475e9230-b91f-41a9-aa70-80955d0c2ca8";
  db().run(
    `INSERT INTO sessions (name, agent, session_id, cwd, created_at, last_used_at, state, depth, parent_session, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      "cc-some-session", "claude", sid, "/Users/example/repos/tomoji-toolkit",
      Date.now(), Date.now(), "active", 0, null,
      JSON.stringify({ source: "adopted", routing_key: `claude:project:-Users-example-repos-tomoji-toolkit:session:${sid}` }),
    ],
  );
  seedClaudeProjectTranscript("-Users-example-repos-tomoji-toolkit", sid, [
    { role: "user", text: "hello claude" },
    { role: "assistant", text: "hi" },
  ]);

  const r = await handleReadTranscript({ name: "cc-some-session" });
  expect(r.code).toBe(0);
  const result = r.payload.result as { count: number; turns: TranscriptTurn[] };
  expect(result.count).toBe(2);
  expect(result.turns[0].text).toBe("hello claude");
});

test("read-transcript returns turns from a codex rollout file", async () => {
  const sid = "019d785d-160d-7293-9c05-42ab44834b4e";
  db().run(
    `INSERT INTO sessions (name, agent, session_id, cwd, created_at, last_used_at, state, depth, parent_session, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      "cx-some-session", "codex", sid, "/tmp",
      Date.now(), Date.now(), "active", 0, null,
      JSON.stringify({ source: "adopted", routing_key: `codex:session:${sid}` }),
    ],
  );
  seedCodexRolloutTranscript(sid, [
    { role: "user", text: "hello codex" },
    { role: "assistant", text: "ack" },
  ]);

  const r = await handleReadTranscript({ name: "cx-some-session" });
  expect(r.code).toBe(0);
  const result = r.payload.result as { count: number; turns: TranscriptTurn[] };
  expect(result.count).toBe(2);
  expect(result.turns[0].text).toBe("hello codex");
});

test("read-transcript returns SESSION_NOT_FOUND for unknown name", async () => {
  const r = await handleReadTranscript({ name: "does-not-exist" });
  expect(r.code).toBe(8);
  expect(r.payload.error?.code).toBe("SESSION_NOT_FOUND");
});

test("read-transcript returns TRANSCRIPT_NOT_AVAILABLE when file is missing", async () => {
  const sid = "ghost-session-no-file";
  db().run(
    `INSERT INTO sessions (name, agent, session_id, cwd, created_at, last_used_at, state, depth, parent_session, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      "oc-ghost", "openclaw", sid, "/", Date.now(), Date.now(), "active", 0, null,
      JSON.stringify({ source: "adopted" }),
    ],
  );
  const r = await handleReadTranscript({ name: "oc-ghost" });
  expect(r.payload.error?.code).toBe("TRANSCRIPT_NOT_AVAILABLE");
});

test("codex transcript walker tolerates .DS_Store at any level", async () => {
  const sid = "ds-store-walker-test-sid";
  db().run(
    `INSERT INTO sessions (name, agent, session_id, cwd, created_at, last_used_at, state, depth, parent_session, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      "cx-ds-store-test", "codex", sid, "/tmp",
      Date.now(), Date.now(), "active", 0, null,
      JSON.stringify({ source: "adopted", routing_key: `codex:session:${sid}` }),
    ],
  );

  // Seed a valid rollout file in 2026/04/27 + sprinkle .DS_Store at every level
  const dir = join(FAKE_HOME, ".codex", "sessions", "2026", "04", "27");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `rollout-2026-04-27T10-00-00-${sid}.jsonl`),
    JSON.stringify({ message: { role: "user", content: "hi" } }) + "\n",
  );
  // Pollute every parent level with macOS metadata files
  writeFileSync(join(FAKE_HOME, ".codex", "sessions", ".DS_Store"), "junk");
  writeFileSync(join(FAKE_HOME, ".codex", "sessions", "2026", ".DS_Store"), "junk");
  writeFileSync(join(FAKE_HOME, ".codex", "sessions", "2026", "04", ".DS_Store"), "junk");

  const r = await handleReadTranscript({ name: "cx-ds-store-test" });
  expect(r.code).toBe(0);
  expect(r.payload.status).toBe("ok");
  const result = r.payload.result as { count: number };
  expect(result.count).toBe(1);
});

test("read-transcript respects --tail size", async () => {
  const sid = "tail-test-sid";
  db().run(
    `INSERT INTO sessions (name, agent, session_id, cwd, created_at, last_used_at, state, depth, parent_session, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      "oc-tail", "openclaw", sid, "/", Date.now(), Date.now(), "active", 0, null,
      JSON.stringify({ source: "adopted", routing_key: "agent:main:main" }),
    ],
  );
  // Note: "agent:main:main" routing_key has no topic — uses plain <sid>.jsonl path
  const dir = join(FAKE_HOME, ".openclaw", "agents", "main", "sessions");
  mkdirSync(dir, { recursive: true });
  const turns = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", text: `msg-${i}` }));
  const events = turns.map((t, i) => ({
    timestamp: new Date(Date.UTC(2026, 3, 27, 12, i)).toISOString(),
    message: { role: t.role, content: [{ type: "text", text: t.text }] },
  }));
  writeFileSync(join(dir, `${sid}.jsonl`), events.map((e) => JSON.stringify(e)).join("\n") + "\n");

  const r = await handleReadTranscript({ name: "oc-tail", tail: 3 });
  const result = r.payload.result as { count: number; turns: TranscriptTurn[] };
  expect(result.count).toBe(3);
  expect(result.turns[0].text).toBe("msg-17");
  expect(result.turns[2].text).toBe("msg-19");
});

test("read-transcript resolves openclaw multi-agent slug from routing_key", async () => {
  // Multi-agent OpenClaw is real (lingling, ryu, etc. live alongside main).
  // routing_key second segment encodes the slug; we should locate transcripts
  // under ~/.openclaw/agents/<slug>/sessions/, not always "main".
  const sid = "lingling-multi-agent-test-sid";
  db().run(
    `INSERT INTO sessions (name, agent, session_id, cwd, created_at, last_used_at, state, depth, parent_session, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      "oc-lingling-tg-5", "openclaw", sid, "/", Date.now(), Date.now(), "active", 0, null,
      JSON.stringify({ source: "adopted", routing_key: "agent:lingling:telegram:group:-100:topic:5" }),
    ],
  );
  const dir = join(FAKE_HOME, ".openclaw", "agents", "lingling", "sessions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${sid}-topic-5.jsonl`),
    JSON.stringify({ message: { role: "user", content: "hi lingling" } }) + "\n" +
    JSON.stringify({ message: { role: "assistant", content: "hi back" } }) + "\n",
  );

  const r = await handleReadTranscript({ name: "oc-lingling-tg-5" });
  expect(r.code).toBe(0);
  expect(r.payload.status).toBe("ok");
  const result = r.payload.result as { count: number; turns: TranscriptTurn[]; transcript_path: string };
  expect(result.count).toBe(2);
  expect(result.transcript_path).toContain("/agents/lingling/sessions/");
});

test("read-transcript rejects path-traversal slug in routing_key", async () => {
  // Codex flagged: parsing `agent:<slug>:` for filesystem path construction
  // is dangerous if we don't pin the slug shape. A routing_key with `..`
  // should NOT escape the agents dir — the strict slug regex rejects it
  // and we fall back to "main".
  const sid = "traversal-test-sid";
  db().run(
    `INSERT INTO sessions (name, agent, session_id, cwd, created_at, last_used_at, state, depth, parent_session, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      "oc-traversal", "openclaw", sid, "/", Date.now(), Date.now(), "active", 0, null,
      JSON.stringify({ source: "adopted", routing_key: "agent:../evil:main" }),
    ],
  );
  // No file under ~/.openclaw/agents/main/sessions/<sid>.jsonl, no file
  // anywhere — we should get TRANSCRIPT_NOT_AVAILABLE, NOT a crash, NOT a
  // file from outside the agents dir.
  const r = await handleReadTranscript({ name: "oc-traversal" });
  expect(r.payload.error?.code).toBe("TRANSCRIPT_NOT_AVAILABLE");
});

test("read-transcript falls back to 'main' when routing_key is missing", async () => {
  const sid = "fallback-main-sid";
  db().run(
    `INSERT INTO sessions (name, agent, session_id, cwd, created_at, last_used_at, state, depth, parent_session, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      "oc-fallback", "openclaw", sid, "/", Date.now(), Date.now(), "active", 0, null,
      JSON.stringify({ source: "adopted" }), // no routing_key
    ],
  );
  const dir = join(FAKE_HOME, ".openclaw", "agents", "main", "sessions");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${sid}.jsonl`),
    JSON.stringify({ message: { role: "user", content: "hi" } }) + "\n",
  );

  const r = await handleReadTranscript({ name: "oc-fallback" });
  expect(r.code).toBe(0);
  const result = r.payload.result as { count: number; transcript_path: string };
  expect(result.count).toBe(1);
  expect(result.transcript_path).toContain("/agents/main/sessions/");
});

test("cursor agent returns TRANSCRIPT_UNSUPPORTED_AGENT with actionable remediation", async () => {
  // Cursor uses an undocumented Merkle-DAG-style blob format. Rather than
  // ship a half-built incorrect parser, we return a distinct error code
  // (UNSUPPORTED, not NOT_AVAILABLE) and point the caller at cursor-agent's
  // own session picker, which is the documented way to browse history today.
  db().run(
    `INSERT INTO sessions (name, agent, session_id, cwd, created_at, last_used_at, state, depth, parent_session, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      "cs-test", "cursor", "any-chat-id", "/", Date.now(), Date.now(), "active", 0, null,
      JSON.stringify({ source: "adopted", routing_key: "cursor:workspace:ws:chat:any-chat-id" }),
    ],
  );
  const r = await handleReadTranscript({ name: "cs-test", tail: 5 });
  expect(r.payload.status).toBe("error");
  expect(r.payload.error?.code).toBe("TRANSCRIPT_UNSUPPORTED_AGENT");
  expect(r.payload.error?.message).toContain("store.db");
  expect(r.payload.error?.remediation).toContain("cursor-agent --resume");
});

test("read-transcript handles codex's response_item/payload event shape", async () => {
  // Codex rollout files use a wrapper shape:
  //   {timestamp, type: "response_item", payload: {type: "message", role, content: [{text}]}}
  // Plus many event_msg / session_meta / turn_context events that should be skipped.
  const sid = "codex-shape-test-019d785d-160d";
  db().run(
    `INSERT INTO sessions (name, agent, session_id, cwd, created_at, last_used_at, state, depth, parent_session, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      "cx-shape-test", "codex", sid, "/tmp",
      Date.now(), Date.now(), "active", 0, null,
      JSON.stringify({ source: "adopted", routing_key: `codex:session:${sid}` }),
    ],
  );

  const dir = join(FAKE_HOME, ".codex", "sessions", "2026", "04", "27");
  mkdirSync(dir, { recursive: true });
  const events = [
    { timestamp: "2026-04-27T12:00:00Z", type: "session_meta", payload: { id: sid } },
    { timestamp: "2026-04-27T12:00:01Z", type: "event_msg", payload: { type: "task_started" } },
    {
      timestamp: "2026-04-27T12:00:02Z",
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "first user message" }] },
    },
    { timestamp: "2026-04-27T12:00:03Z", type: "event_msg", payload: { type: "user_message" } },
    { timestamp: "2026-04-27T12:00:04Z", type: "event_msg", payload: { type: "agent_message" } },
    {
      timestamp: "2026-04-27T12:00:05Z",
      type: "response_item",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "first assistant reply" }] },
    },
    {
      // Filter case: payload.type !== "message" → skip (reasoning, tool_call, etc.)
      timestamp: "2026-04-27T12:00:06Z",
      type: "response_item",
      payload: { type: "reasoning", role: "assistant" },
    },
    {
      // Filter case: developer role → skip (system instructions, not a real turn)
      timestamp: "2026-04-27T12:00:07Z",
      type: "response_item",
      payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "<permissions>" }] },
    },
    {
      timestamp: "2026-04-27T12:00:08Z",
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "second user message" }] },
    },
  ];
  writeFileSync(
    join(dir, `rollout-2026-04-27T12-00-00-${sid}.jsonl`),
    events.map((e) => JSON.stringify(e)).join("\n") + "\n",
  );

  const r = await handleReadTranscript({ name: "cx-shape-test" });
  expect(r.code).toBe(0);
  expect(r.payload.status).toBe("ok");
  const result = r.payload.result as { count: number; total_turns_found: number; turns: TranscriptTurn[] };
  // 3 user/assistant turns extracted (developer + reasoning skipped)
  expect(result.total_turns_found).toBe(3);
  expect(result.count).toBe(3);
  expect(result.turns[0].role).toBe("user");
  expect(result.turns[0].text).toBe("first user message");
  expect(result.turns[1].role).toBe("assistant");
  expect(result.turns[1].text).toBe("first assistant reply");
  expect(result.turns[2].role).toBe("user");
  expect(result.turns[2].text).toBe("second user message");
});
