import { expect, test } from "bun:test";
import { truncateResponse } from "../../src/truncate.ts";

test("short text is not truncated", () => {
  const r = truncateResponse("hello", 100_000, "test");
  expect(r.truncated).toBe(false);
  expect(r.full_response_path).toBe(null);
  expect(r.text).toBe("hello");
});

test("long text is truncated with pointer", () => {
  const big = "x".repeat(200_000);
  const r = truncateResponse(big, 100_000, "test");
  expect(r.truncated).toBe(true);
  expect(r.full_response_path).toBeTruthy();
  expect(r.text.includes("TRUNCATED")).toBe(true);
  expect(Buffer.from(r.text, "utf8").byteLength).toBeLessThan(200_000);
});

test("truncation does not corrupt multi-byte UTF-8 boundaries", () => {
  const text = "a".repeat(98) + "🌟" + "b".repeat(50);  // emoji at byte 98-101
  const r = truncateResponse(text, 100, "test");
  expect(r.truncated).toBe(true);
  // The truncated head must NOT contain U+FFFD (replacement char)
  expect(r.text.includes("\uFFFD")).toBe(false);
});
