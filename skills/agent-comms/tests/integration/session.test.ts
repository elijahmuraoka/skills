import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "path";

const BIN = join(import.meta.dir, "../../bin/agent-comms");

function run(args: string[]) {
  const r = spawnSync(BIN, args, { encoding: "utf8" });
  return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

test("continue-session --name nonexistent returns SESSION_NOT_FOUND", () => {
  const r = run(["continue-session", "--name", "does-not-exist-xyz", "--message", "x", "--format", "json"]);
  expect(r.code).toBe(8);
  const d = JSON.parse(r.stdout);
  expect(d.error.code).toBe("SESSION_NOT_FOUND");
});

test("list-sessions returns ok status", () => {
  const r = run(["list-sessions", "--format", "json"]);
  expect(r.code).toBe(0);
  const d = JSON.parse(r.stdout);
  expect(d.status).toBe("ok");
  expect(typeof d.result.count).toBe("number");
});
