import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { parse } from "../../src/parsers/openclaw.ts";

test("parses OpenClaw OK fixture", () => {
  const stdout = readFileSync(join(import.meta.dir, "../fixtures/openclaw_ok.json"), "utf8");
  const r = parse(stdout, "", 0);
  expect(r.text).toBe("ok");
  expect(r.model).toBe("openai-codex/gpt-5.4");
  expect(r.session_id).toBe("s1");
  expect(r.duration_ms).toBe(4344);
  expect(r.error).toBe(null);
});
