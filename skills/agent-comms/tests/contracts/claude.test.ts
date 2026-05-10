import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { parse } from "../../src/parsers/claude.ts";

test("parses Claude OK fixture", () => {
  const stdout = readFileSync(join(import.meta.dir, "../fixtures/claude_ok.json"), "utf8");
  const r = parse(stdout, "", 0);
  expect(r.text).toBe("ok");
  expect(r.session_id).toBe("c1");
  expect(r.duration_ms).toBe(2108);
  expect(r.error).toBe(null);
});
