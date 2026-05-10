import { expect, test } from "bun:test";
import { parse } from "../../src/parsers/codex.ts";

test("codex parser classifies 'refresh token' stderr as AUTH_EXPIRED_OAUTH (A7)", () => {
  const stderr = "Error: refresh token has expired. Please re-authenticate.";
  const r = parse("", stderr, 1);
  expect(r.error?.code).toBe("AUTH_EXPIRED_OAUTH");
  expect(r.error?.message).toContain("refresh token");
});

test("codex parser classifies 'authorization session expired' stderr as AUTH_EXPIRED_OAUTH", () => {
  const stderr = "authorization session for ChatGPT has expired";
  const r = parse("", stderr, 1);
  expect(r.error?.code).toBe("AUTH_EXPIRED_OAUTH");
});

test("codex parser classifies 'token exchange failed' stderr as AUTH_EXPIRED_OAUTH", () => {
  const stderr = "OAuth token exchange failed: 401";
  const r = parse("", stderr, 1);
  expect(r.error?.code).toBe("AUTH_EXPIRED_OAUTH");
});

test("codex parser falls through to EXEC_FAILED for unrelated stderr", () => {
  const stderr = "command not found: codex";
  const r = parse("", stderr, 1);
  expect(r.error?.code).toBe("EXEC_FAILED");
});
