import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "path";

const BIN = join(import.meta.dir, "../../bin/agent-comms");

function run(args: string[]) {
  const r = spawnSync(BIN, args, { encoding: "utf8" });
  return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

test("info returns version and registry path", () => {
  const r = run(["info", "--format", "json"]);
  expect(r.code).toBe(0);
  const d = JSON.parse(r.stdout);
  expect(d.status).toBe("ok");
  expect(d.result.version).toBe("0.1.0");
  expect(d.result.registry_path).toContain(".agent-comms");
  expect(Array.isArray(d.result.agents)).toBe(true);
});
