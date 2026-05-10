import { mkdtempSync, rmSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const TMP = mkdtempSync(join(tmpdir(), "agent-comms-registry-test-"));
process.env.AGENT_COMMS_STATE_DIR = TMP;

import { expect, test, beforeEach, afterAll } from "bun:test";
import { loadRegistry, writeRegistry } from "../../src/registry.ts";

// Use TMP directly — the registry module's exported REGISTRY_PATH constant is
// evaluated at module load time (before this test's process.env assignment, due
// to ESM hoisting), so it points to $HOME, not TMP. The runtime helpers inside
// registry.ts re-read the env, so they correctly use TMP.
const REG_PATH = join(TMP, "registry.yaml");

beforeEach(() => {
  if (existsSync(REG_PATH)) rmSync(REG_PATH);
});

afterAll(() => {
  if (existsSync(TMP)) rmSync(TMP, { recursive: true, force: true });
});

test("loadRegistry copies template on first use", () => {
  const reg = loadRegistry();
  expect(reg.version).toBe(1);
  expect(Object.keys(reg.agents)).toEqual(["openclaw", "claude", "codex", "cursor"]);
  expect(existsSync(REG_PATH)).toBe(true);
});

test("writeRegistry persists changes", async () => {
  const reg = loadRegistry();
  reg.agents.openclaw.available = true;
  await writeRegistry(reg);
  const reloaded = loadRegistry();
  expect(reloaded.agents.openclaw.available).toBe(true);
});
