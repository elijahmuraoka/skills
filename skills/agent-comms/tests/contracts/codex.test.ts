import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { parse } from "../../src/parsers/codex.ts";

test("parses Codex JSONL + response file", () => {
  const stdout = readFileSync(join(import.meta.dir, "../fixtures/codex_stream.jsonl"), "utf8");
  const responseFile = join(import.meta.dir, "../fixtures/codex_response.txt");
  const r = parse(stdout, "", 0, responseFile);
  expect(r.text).toBe("ok");
  expect(r.session_id).toBe("t1");
  expect(r.error).toBe(null);
});
