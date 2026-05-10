import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "path";
import { shouldSkip } from "./_live-helper.ts";

const BIN = join(import.meta.dir, "../../bin/agent-comms");

function run(args: string[]) {
  const r = spawnSync(BIN, args, { encoding: "utf8" });
  return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

test("send --agent fake returns UNKNOWN_AGENT", () => {
  const r = run(["send", "--agent", "fake", "--message", "x", "--format", "json"]);
  expect(r.code).toBe(4);
  const d = JSON.parse(r.stdout);
  expect(d.status).toBe("error");
  expect(d.error.code).toBe("UNKNOWN_AGENT");
});

test.skipIf(shouldSkip("openclaw"))("send --agent openclaw round-trips", () => {
  const r = run(["send", "--agent", "openclaw", "--message", "Reply with: SEND_OK", "--format", "json"]);
  expect(r.code).toBe(0);
  const d = JSON.parse(r.stdout);
  expect(d.status).toBe("ok");
  expect(d.result.text.toUpperCase()).toContain("SEND_OK");
}, 60_000);
