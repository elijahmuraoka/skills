import { expect, test } from "bun:test";
import { ERROR_CATALOG, makeError, exitCodeFor } from "../../src/errors.ts";

test("ERROR_CATALOG has entry for every ErrorCode", () => {
  const required = [
    "UNKNOWN_AGENT", "AGENT_NOT_INSTALLED", "AGENT_UNAVAILABLE",
    "AUTH_FAILED", "AUTH_EXPIRED_OAUTH", "KEYCHAIN_LOCKED",
    "RESPONSE_PARSE_FAILED", "EMPTY_RESPONSE", "EXEC_FAILED", "TIMEOUT",
    "RECURSION_LIMIT", "SESSION_NOT_FOUND", "SESSION_EXISTS", "NO_SESSION_ID",
    "PARSE_FAILED", "NO_AGENTS", "MCP_UNAVAILABLE", "CWD_NOT_FOUND",
  ] as const;
  for (const code of required) {
    expect(ERROR_CATALOG[code]).toBeDefined();
    expect(ERROR_CATALOG[code].title).toBeTruthy();
    expect(ERROR_CATALOG[code].remediation).toBeTruthy();
  }
});

test("makeError builds a structured error", () => {
  const e = makeError("UNKNOWN_AGENT");
  expect(e.code).toBe("UNKNOWN_AGENT");
  expect(e.message).toBeTruthy();
  expect(e.remediation).toBeTruthy();
  expect(typeof e.auto_fixable).toBe("boolean");
});

test("exitCodeFor returns 3 for recursion, 4 for unknown agent", () => {
  expect(exitCodeFor("RECURSION_LIMIT")).toBe(3);
  expect(exitCodeFor("UNKNOWN_AGENT")).toBe(4);
  expect(exitCodeFor("AGENT_UNAVAILABLE")).toBe(5);
  expect(exitCodeFor("SESSION_EXISTS")).toBe(6);
  expect(exitCodeFor("NO_SESSION_ID")).toBe(7);
  expect(exitCodeFor("SESSION_NOT_FOUND")).toBe(8);
  expect(exitCodeFor("TIMEOUT")).toBe(1);
});
