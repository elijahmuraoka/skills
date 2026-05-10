import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "path";

const BIN = join(import.meta.dir, "../../bin/agent-comms");

function run(args: string[]) {
  const r = spawnSync(BIN, args, { encoding: "utf8" });
  return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

test("health --dry-run reports would-check list", () => {
  const r = run(["health", "--dry-run", "--format", "json"]);
  expect(r.code).toBe(0);
  const d = JSON.parse(r.stdout);
  expect(d.status).toBe("ok");
  expect(d.result.dry_run).toBe(true);
  expect(Array.isArray(d.result.would_check)).toBe(true);
  expect(d.result.would_check.length).toBeGreaterThan(0);
});
