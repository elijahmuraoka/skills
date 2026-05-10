import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const FAKE_HOME = mkdtempSync(join(tmpdir(), "agent-comms-codex-cwd-test-"));
const ORIG_HOME = process.env.HOME;
process.env.HOME = FAKE_HOME;

import { expect, test, afterAll } from "bun:test";
import { discoverCodexSessions } from "../../src/adopters/codex.ts";
import { buildCommand } from "../../src/transports/cli.ts";
import type { AgentConfig } from "../../src/types.ts";

afterAll(() => {
  if (ORIG_HOME) process.env.HOME = ORIG_HOME;
  rmSync(FAKE_HOME, { recursive: true, force: true });
});

test("codex adopter does not set per-session cwd (cwd handling is via --all on resume)", () => {
  // Codex's `exec resume` defaults to FILTERING by current cwd. To support
  // adopted sessions started in other dirs, the registry sets
  // `resume_extra_args: ["--all"]` which inserts after `resume` to disable
  // the cwd filter. Therefore the codex adopter does not need to capture a
  // per-session cwd — the resume call is cwd-agnostic with --all in place.
  //
  // Companion test below pins the buildCommand contract: --all MUST be
  // present between `resume` and the session id when codex is configured
  // with resume_extra_args.
  const dir = join(FAKE_HOME, ".codex");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "session_index.jsonl"),
    JSON.stringify({ id: "cwd-contract-id", thread_name: "test", updated_at: "2026-04-27T00:00:00Z" }) + "\n",
  );
  const got = discoverCodexSessions();
  expect(got).toHaveLength(1);
  expect(got[0].cwd).toBeUndefined();
});

test("buildCommand inserts resume_extra_args between resume subcommand and session id", () => {
  const codexAgent: AgentConfig = {
    display_name: "Codex",
    description: "test",
    transport: "cli",
    command: "codex",
    args: ["exec", "--json", "--skip-git-repo-check"],
    message_flag: null,
    input_mode: "stdin",
    response_format: "jsonl",
    response_parser: "codex",
    cwd: null,
    auth_mode: "oauth",
    version_probe: "codex --version",
    resume_subcommand: "resume",
    resume_extra_args: ["--all"],
    max_response_bytes: 100000,
    timeout_s: 120,
    last_verified_version: null,
    last_verified_at: null,
    available: null,
  };

  const { cmd } = buildCommand({
    agentName: "codex",
    agent: codexAgent,
    message: "test-message",
    sessionId: "session-uuid-here",
    timeoutMs: 30000,
  });

  // Expected shape: codex exec resume --all <sid> --json --skip-git-repo-check ...
  // (the resume_subcommand is inserted right after "exec", followed by extra
  // args, then the session id)
  expect(cmd).toContain("resume");
  expect(cmd).toContain("--all");
  expect(cmd).toContain("session-uuid-here");

  const resumeIdx = cmd.indexOf("resume");
  const allIdx = cmd.indexOf("--all");
  const sidIdx = cmd.indexOf("session-uuid-here");
  expect(allIdx).toBeGreaterThan(resumeIdx);
  expect(sidIdx).toBeGreaterThan(allIdx);
});
