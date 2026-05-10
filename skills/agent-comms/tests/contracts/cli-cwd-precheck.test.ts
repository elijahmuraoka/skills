import { expect, test } from "bun:test";
import { runViaCli } from "../../src/transports/cli.ts";
import type { AgentConfig } from "../../src/types.ts";

test("runViaCli returns CWD_NOT_FOUND when registered cwd is missing (A6)", async () => {
  const agent: AgentConfig = {
    display_name: "Phantom",
    description: "test",
    transport: "cli",
    command: "true",
    args: [],
    message_flag: null,
    input_mode: "positional",
    response_format: "text",
    response_parser: "openclaw",
    cwd: "/nonexistent/path/that/does/not/exist",
    auth_mode: "none",
    auth_probe: null,
    version_probe: "true",
    resume_flag: null,
    ephemeral_flag: null,
    last_verified_version: null,
    last_verified_at: null,
    max_response_bytes: 100000,
    timeout_s: 60,
    available: true,
  } as AgentConfig;

  const r = await runViaCli({
    agentName: "phantom",
    agent,
    message: "hi",
    timeoutMs: 5000,
  });

  expect(r.error?.code).toBe("CWD_NOT_FOUND");
  expect(r.error?.message).toContain("/nonexistent/path");
});

test("runViaCli with no cwd does not pre-fail", async () => {
  const agent: AgentConfig = {
    display_name: "NoCwd",
    description: "test",
    transport: "cli",
    command: "true",
    args: [],
    message_flag: null,
    input_mode: "positional",
    response_format: "text",
    response_parser: "openclaw",
    cwd: null,
    auth_mode: "none",
    auth_probe: null,
    version_probe: "true",
    resume_flag: null,
    ephemeral_flag: null,
    last_verified_version: null,
    last_verified_at: null,
    max_response_bytes: 100000,
    timeout_s: 60,
    available: true,
  } as AgentConfig;

  const r = await runViaCli({
    agentName: "no-cwd",
    agent,
    message: "hi",
    timeoutMs: 5000,
  });

  // `true` exits 0 with no output → openclaw parser will report empty/EXEC_FAILED,
  // not CWD_NOT_FOUND. We only assert the precheck did NOT short-circuit.
  expect(r.error?.code).not.toBe("CWD_NOT_FOUND");
});
