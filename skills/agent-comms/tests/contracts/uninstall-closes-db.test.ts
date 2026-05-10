import { mkdtempSync, rmSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const FAKE_HOME = mkdtempSync(join(tmpdir(), "agent-comms-uninstall-test-"));
const ORIG_HOME = process.env.HOME;
const ORIG_STATE = process.env.AGENT_COMMS_STATE_DIR;
process.env.HOME = FAKE_HOME;
process.env.AGENT_COMMS_STATE_DIR = join(FAKE_HOME, ".agent-comms");

import { expect, test, afterAll } from "bun:test";
import { db } from "../../src/state.ts";
import { handleUninstall } from "../../src/primitives/uninstall.ts";
import { ensureStateDir } from "../../src/registry.ts";

afterAll(() => {
  if (ORIG_HOME) process.env.HOME = ORIG_HOME;
  if (ORIG_STATE) process.env.AGENT_COMMS_STATE_DIR = ORIG_STATE;
  else delete process.env.AGENT_COMMS_STATE_DIR;
  rmSync(FAKE_HOME, { recursive: true, force: true });
});

test("uninstall closes the cached DB handle so a subsequent db() call reopens it", () => {
  // Open once: this lazily creates state.db and caches the handle module-side.
  ensureStateDir();
  const handle1 = db();
  expect(handle1).toBeTruthy();

  // Uninstall must close the cached handle BEFORE rmSync — otherwise the
  // next db() call hands back a closed handle pointing at an unlinked file.
  const r = handleUninstall({ force: true });
  expect(r.code).toBe(0);

  // State dir is gone now. Calling db() should successfully re-create it.
  // (This would throw "Database is closed" without the closeDb() fix.)
  ensureStateDir();
  const handle2 = db();
  expect(handle2).toBeTruthy();
  expect(() => handle2.run("SELECT 1")).not.toThrow();
});

test("uninstall on a fresh process (no cached handle) doesn't crash", () => {
  // No prior db() call this test — closeDb() should be a no-op.
  // Re-create state dir (previous test deleted it).
  mkdirSync(process.env.AGENT_COMMS_STATE_DIR!, { recursive: true });
  const r = handleUninstall({ force: true });
  expect(r.code).toBe(0);
});
