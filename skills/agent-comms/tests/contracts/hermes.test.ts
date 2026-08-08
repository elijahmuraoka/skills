import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { parse } from "../../src/parsers/hermes.ts";
import { buildCommand } from "../../src/transports/cli.ts";
import type { AgentConfig } from "../../src/types.ts";

const hermesAgent: AgentConfig = {
  display_name: "Hermes",
  description: "Hermes",
  transport: "cli",
  command: "hermes",
  args: ["chat", "-Q", "--max-turns", "1"],
  message_flag: "-q",
  input_mode: "flag",
  response_format: "text",
  response_parser: "hermes",
  cwd: null,
  auth_mode: "oauth",
  auth_probe: "hermes --version",
  version_probe: "hermes --version",
  resume_flag: "--resume",
  ephemeral_flag: null,
  last_verified_version: null,
  last_verified_at: null,
  max_response_bytes: 100000,
  timeout_s: 120,
  available: true,
};

test("parses Hermes text fixture with leading session_id", () => {
  const stdout = readFileSync(join(import.meta.dir, "../fixtures/hermes_ok.txt"), "utf8");
  const r = parse(stdout, "", 0);
  expect(r.text).toBe("ok");
  expect(r.session_id).toBe("h1");
  expect(r.error).toBe(null);
});

test("parses Hermes session_id from stderr while keeping stdout as response text", () => {
  const r = parse("ok\n", "session_id: h2\n", 0);
  expect(r.text).toBe("ok");
  expect(r.session_id).toBe("h2");
  expect(r.error).toBe(null);
});

test("strips Hermes session_id line even when it appears after response text", () => {
  const r = parse("ok\nsession_id: h3\n", "", 0);
  expect(r.text).toBe("ok");
  expect(r.session_id).toBe("h3");
  expect(r.error).toBe(null);
});

test("parses Hermes text without session_id", () => {
  const r = parse("plain response\n", "warning: ignored\n", 0);
  expect(r.text).toBe("plain response");
  expect(r.session_id).toBe(null);
  expect(r.error).toBe(null);
});

test("nonzero Hermes exit without stdout is EXEC_FAILED", () => {
  const r = parse("", "auth failed", 1);
  expect(r.text).toBe(null);
  expect(r.error?.code).toBe("EXEC_FAILED");
  expect(r.error?.message).toContain("auth failed");
});

test("nonzero Hermes exit with stdout is EXEC_FAILED", () => {
  const r = parse("partial output", "auth failed", 1);
  expect(r.text).toBe(null);
  expect(r.error?.code).toBe("EXEC_FAILED");
  expect(r.error?.message).toContain("auth failed");
  expect(r.error?.message).toContain("partial output");
});

test("builds Hermes one-shot command with message flag", () => {
  const { cmd, stdin, responseFile } = buildCommand({
    agentName: "hermes",
    agent: hermesAgent,
    message: "reply exactly ok",
    timeoutMs: 120000,
  });
  expect(cmd).toEqual(["hermes", "chat", "-Q", "--max-turns", "1", "-q", "reply exactly ok"]);
  expect(stdin).toBe(null);
  expect(responseFile).toBe(null);
});

test("builds Hermes resume command before the message flag", () => {
  const { cmd } = buildCommand({
    agentName: "hermes",
    agent: hermesAgent,
    message: "continue",
    sessionId: "h1",
    timeoutMs: 120000,
  });
  expect(cmd).toEqual([
    "hermes",
    "chat",
    "-Q",
    "--max-turns",
    "1",
    "--resume",
    "h1",
    "-q",
    "continue",
  ]);
});
