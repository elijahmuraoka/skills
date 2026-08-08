import { mkdtempSync, mkdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Database } from "bun:sqlite";
import { expect, test, afterEach } from "bun:test";
import { discoverHermesSessions } from "../../src/adopters/hermes.ts";

const ORIG_HOME = process.env.HOME;
const ORIG_HERMES_HOME = process.env.HERMES_HOME;
let fakeHome: string | null = null;

afterEach(() => {
  if (fakeHome) rmSync(fakeHome, { recursive: true, force: true });
  fakeHome = null;
  if (ORIG_HOME) process.env.HOME = ORIG_HOME;
  else delete process.env.HOME;
  if (ORIG_HERMES_HOME) process.env.HERMES_HOME = ORIG_HERMES_HOME;
  else delete process.env.HERMES_HOME;
});

function makeHome(): string {
  fakeHome = mkdtempSync(join(tmpdir(), "agent-comms-hermes-test-"));
  process.env.HOME = fakeHome;
  delete process.env.HERMES_HOME;
  return fakeHome;
}

function seedStateDb(home: string, rows: Array<{ id: string; title?: string | null; source?: string | null; started_at?: number | null }>) {
  const hermesHome = join(home, ".hermes");
  mkdirSync(hermesHome, { recursive: true });
  const db = new Database(join(hermesHome, "state.db"));
  try {
    db.run(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, source TEXT, started_at REAL)`);
    const insert = db.prepare(`INSERT INTO sessions (id, title, source, started_at) VALUES (?, ?, ?, ?)`);
    for (const row of rows) {
      insert.run(row.id, row.title ?? null, row.source ?? null, row.started_at ?? null);
    }
  } finally {
    db.close();
  }
}

test("returns empty when Hermes state.db is missing", () => {
  makeHome();
  expect(discoverHermesSessions()).toEqual([]);
});

test("adopts Hermes state.db sessions using title-derived names", () => {
  const home = makeHome();
  seedStateDb(home, [
    { id: "h-session-1", title: "Ship Hermes setup", source: "cli", started_at: 1000 },
    { id: "h-session-2", title: null, source: "slack", started_at: 900 },
  ]);

  const got = discoverHermesSessions();
  expect(got).toHaveLength(2);
  expect(got[0]).toMatchObject({
    name: "hm-ship-hermes-setup",
    session_id: "h-session-1",
    label: "Ship Hermes setup",
    routing_key: "hermes:session:h-session-1",
    last_used_at: 1_000_000,
  });
  expect(got[1].name).toBe("hm-h-sessio");
  expect(got[1].label).toBe("slack");
});

test("respects HERMES_HOME and taken names", () => {
  const home = makeHome();
  const customHermesHome = join(home, "custom-hermes");
  process.env.HERMES_HOME = customHermesHome;
  mkdirSync(customHermesHome, { recursive: true });
  const db = new Database(join(customHermesHome, "state.db"));
  try {
    db.run(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, source TEXT, started_at REAL)`);
    db.run(`INSERT INTO sessions (id, title, source, started_at) VALUES ('abcdef123456', 'Shared Title', 'cli', 2000)`);
  } finally {
    db.close();
  }

  const got = discoverHermesSessions({ takenNames: new Set(["hm-shared-title"]) });
  expect(got).toHaveLength(1);
  expect(got[0].name).toBe("hm-shared-title-abcdef12");
});
