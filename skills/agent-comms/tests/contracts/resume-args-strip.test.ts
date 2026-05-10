import { expect, test } from "bun:test";
import { buildCommand } from "../../src/transports/cli.ts";
import type { AgentConfig } from "../../src/types.ts";

// Use the *real* exported buildCommand. Tests lock the contract against drift.

const baseAgent: AgentConfig = {
  display_name: "test",
  description: "test",
  transport: "cli",
  command: "openclaw",
  args: ["agent", "--agent", "main", "--json", "--timeout", "120"],
  message_flag: null,
  input_mode: "stdin",
  response_format: "text",
  response_parser: "openclaw",
  cwd: null,
  auth_mode: "none",
  auth_probe: null,
  version_probe: "openclaw --version",
  resume_flag: "--session-id",
  resume_args_strip: ["--agent"],
  ephemeral_flag: null,
  last_verified_version: null,
  last_verified_at: null,
  max_response_bytes: 100000,
  timeout_s: 60,
  available: true,
};

function call(agent: AgentConfig, sessionId: string | null) {
  return buildCommand({ agentName: "openclaw", agent, message: "x", sessionId, timeoutMs: 60000 });
}

test("openclaw: when no sessionId (start-session/send), --agent main stays", () => {
  const { cmd } = call(baseAgent, null);
  expect(cmd).toEqual(["openclaw", "agent", "--agent", "main", "--json", "--timeout", "120"]);
});

test("openclaw: when sessionId provided, --agent + value are stripped, --session-id appended", () => {
  const { cmd } = call(baseAgent, "f3b07fc8-df20-4ccc-90cc-17325de3632d");
  expect(cmd).toEqual([
    "openclaw", "agent", "--json", "--timeout", "120",
    "--session-id", "f3b07fc8-df20-4ccc-90cc-17325de3632d",
  ]);
  expect(cmd).not.toContain("--agent");
  expect(cmd).not.toContain("main");
});

test("agent without resume_args_strip is unaffected when resuming", () => {
  const a: AgentConfig = {
    ...baseAgent,
    command: "claude",
    args: ["-p", "--output-format", "json", "--no-session-persistence"],
    resume_flag: "--resume",
    resume_args_strip: undefined,
    ephemeral_flag: "--no-session-persistence",
  };
  const { cmd } = call(a, "abc");
  expect(cmd).toEqual(["claude", "-p", "--output-format", "json", "--resume", "abc"]);
});

test("strip is a no-op if the flag is absent", () => {
  const a: AgentConfig = { ...baseAgent, args: ["agent", "--json"] };
  const { cmd } = call(a, "abc");
  expect(cmd).toEqual(["openclaw", "agent", "--json", "--session-id", "abc"]);
});

test("strip removes ALL occurrences of a flag, not just the first", () => {
  const a: AgentConfig = { ...baseAgent, args: ["agent", "--agent", "first", "--json", "--agent", "second"] };
  const { cmd } = call(a, "abc");
  expect(cmd).toEqual(["openclaw", "agent", "--json", "--session-id", "abc"]);
  expect(cmd).not.toContain("first");
  expect(cmd).not.toContain("second");
});

test("strip is defensive: if next token is itself a flag, only the strip-flag is removed", () => {
  // Misconfiguration: --agent listed in resume_args_strip but is followed by
  // another flag (--json) instead of its value. Should not consume --json.
  const a: AgentConfig = { ...baseAgent, args: ["agent", "--agent", "--json", "--timeout", "120"] };
  const { cmd } = call(a, "abc");
  expect(cmd).toEqual(["openclaw", "agent", "--json", "--timeout", "120", "--session-id", "abc"]);
  expect(cmd).not.toContain("--agent");
});

test("strip handles flag at end of args (no following token)", () => {
  const a: AgentConfig = { ...baseAgent, args: ["agent", "--json", "--agent"] };
  const { cmd } = call(a, "abc");
  expect(cmd).toEqual(["openclaw", "agent", "--json", "--session-id", "abc"]);
});

test("ephemeral_flag is still stripped on resume independently of resume_args_strip", () => {
  const a: AgentConfig = {
    ...baseAgent,
    command: "codex",
    args: ["exec", "--json", "--ephemeral"],
    resume_flag: "--session-id",
    resume_args_strip: undefined,
    ephemeral_flag: "--ephemeral",
  };
  const { cmd } = call(a, "abc");
  expect(cmd).toEqual(["codex", "exec", "--json", "--session-id", "abc"]);
});
