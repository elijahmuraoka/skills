import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "path";
import { shouldSkip } from "./_live-helper.ts";

const BIN = join(import.meta.dir, "../../bin/agent-comms");

function run(args: string[]) {
  const r = spawnSync(BIN, args, { encoding: "utf8" });
  return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

// setup runs discover+health(deep)+test across every agent in the registry and
// asserts overall status:"ok". Any single missing agent (failed install/auth/
// contract probe) flips the result to partial/error, so this test only runs
// when ALL five agents are explicitly opted-in.
const SETUP_SKIP =
  shouldSkip("claude") ||
  shouldSkip("codex") ||
  shouldSkip("hermes") ||
  shouldSkip("openclaw") ||
  shouldSkip("cursor");

test.skipIf(SETUP_SKIP)("setup runs discover+health+test and returns ok", () => {
  const r = run(["setup", "--format", "json"]);
  expect(r.code).toBe(0);
  const d = JSON.parse(r.stdout);
  expect(d.status).toBe("ok");
  expect(d.result.discover).toBeDefined();
  expect(d.result.health).toBeDefined();
  expect(d.result.test).toBeDefined();
}, 240_000);
