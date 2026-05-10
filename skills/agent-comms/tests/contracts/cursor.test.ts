import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { parse } from "../../src/parsers/cursor.ts";

test("parses Cursor OK fixture", () => {
  const stdout = readFileSync(join(import.meta.dir, "../fixtures/cursor_ok.json"), "utf8");
  const r = parse(stdout, "", 0);
  expect(r.text).toBe("ok");
  expect(r.session_id).toBe("cu1");
  expect(r.error).toBe(null);
});

test("detects keychain locked in stderr", () => {
  const r = parse("", "Error: Your macOS login keychain is locked.", 1);
  expect(r.error?.code).toBe("KEYCHAIN_LOCKED");
});
