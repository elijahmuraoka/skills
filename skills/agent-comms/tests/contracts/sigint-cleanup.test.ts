import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, readdirSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { execSync } from "node:child_process";

// Verifies BOTH halves of the SIGINT/SIGTERM cleanup contract:
//  1. The response tmp file is unlinked when the parent receives SIGINT.
//  2. The spawned child (agent CLI subprocess) is also killed — leaving
//     a zombie agent CLI behind would be a worse failure than the tmp leak.
//
// Built without depending on a live agent: we install a fake "agent" CLI
// at <FAKE_BIN>/openclaw that just sleeps for 30s, then point a per-test
// registry at it via AGENT_COMMS_REGISTRY. A real interpreter (`bun`) runs
// the sleep so we get a child PID we can poll.

const FAKE_HOME = mkdtempSync(join(tmpdir(), "agent-comms-sigint-"));
const FAKE_BIN = join(FAKE_HOME, "bin");
mkdirSync(FAKE_BIN, { recursive: true });

// Fake "openclaw" CLI: sleeps 30s with default SIGTERM behavior, exits.
// Used for the basic SIGTERM-cleanup case.
const FAKE_AGENT = join(FAKE_BIN, "openclaw");
writeFileSync(
  FAKE_AGENT,
  `#!/usr/bin/env bun
const args = process.argv.slice(2);
process.stderr.write("starting fake openclaw with args=" + JSON.stringify(args) + "\\n");
await new Promise((r) => setTimeout(r, 30000));
process.stdout.write(JSON.stringify({ ok: true, response: "fake" }));
`,
  { mode: 0o755 },
);

// Fake "stubborn" CLI: ignores SIGTERM (registers a no-op handler), so the
// parent's SIGKILL escalation is the only way it dies. Used to verify the
// SIGTERM→SIGKILL fallback actually lands.
const STUBBORN_AGENT = join(FAKE_BIN, "stubborn");
writeFileSync(
  STUBBORN_AGENT,
  `#!/usr/bin/env bun
process.on("SIGTERM", () => {
  // Intentionally swallow — simulates an agent CLI that doesn't exit on
  // SIGTERM (e.g., is mid-inference and hasn't installed a handler that
  // unwinds cleanly).
});
const args = process.argv.slice(2);
process.stderr.write("starting stubborn fake with args=" + JSON.stringify(args) + "\\n");
await new Promise((r) => setTimeout(r, 30000));
`,
  { mode: 0o755 },
);

// agent-comms reads its registry from $AGENT_COMMS_STATE_DIR/registry.yaml.
const STATE_DIR = join(FAKE_HOME, ".agent-comms");
mkdirSync(STATE_DIR, { recursive: true });
const REGISTRY_PATH = join(STATE_DIR, "registry.yaml");
writeFileSync(
  REGISTRY_PATH,
  `version: 1
defaults:
  max_response_bytes: 100000
  timeout_s: 120
  recursion_depth_limit: 3
  max_parallel_concurrency: 4
agents:
  fake:
    display_name: "Fake"
    description: "test fixture"
    transport: cli
    command: "${FAKE_AGENT}"
    args: ["--json"]
    message_flag: "--message"
    input_mode: flag
    response_format: json
    response_parser: openclaw
    cwd: null
    auth_mode: gateway-local
    auth_probe: "${FAKE_AGENT} --version"
    version_probe: "${FAKE_AGENT} --version"
    max_response_bytes: 100000
    timeout_s: 120
    available: null
  stubborn:
    display_name: "Stubborn"
    description: "test fixture (ignores SIGTERM)"
    transport: cli
    command: "${STUBBORN_AGENT}"
    args: ["--json"]
    message_flag: "--message"
    input_mode: flag
    response_format: json
    response_parser: openclaw
    cwd: null
    auth_mode: gateway-local
    auth_probe: "${STUBBORN_AGENT} --version"
    version_probe: "${STUBBORN_AGENT} --version"
    max_response_bytes: 100000
    timeout_s: 120
    available: null
`,
);

const BIN = join(import.meta.dir, "../../bin/agent-comms");

function countTmpFiles(): number {
  try {
    return readdirSync(tmpdir()).filter((n) => n.startsWith("agent-comms-")).length;
  } catch {
    return 0;
  }
}

function isProcAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function findAgentPids(needle: string): number[] {
  try {
    const out = execSync("ps -A -o pid,command", { encoding: "utf8" });
    return out
      .split("\n")
      .filter((line) => line.includes(needle))
      .map((line) => parseInt(line.trim().split(/\s+/)[0], 10))
      .filter((pid) => Number.isFinite(pid) && pid > 0);
  } catch {
    return [];
  }
}

const findFakeAgentPids = () => findAgentPids(FAKE_AGENT);
const findStubbornPids = () => findAgentPids(STUBBORN_AGENT);

test(
  "SIGINT during in-flight send cleans up tmp file AND kills child subprocess AND exits 130",
  async () => {
    const beforeFiles = countTmpFiles();
    const beforePids = new Set(findFakeAgentPids());

    const env = {
      ...process.env,
      AGENT_COMMS_STATE_DIR: STATE_DIR,
      HOME: FAKE_HOME,
    };
    const proc = spawn(
      BIN,
      ["send", "--agent", "fake", "--message", "test", "--timeout", "60"],
      { stdio: ["ignore", "pipe", "pipe"], env },
    );

    // Wait long enough for the fake agent to be spawned.
    await new Promise((r) => setTimeout(r, 1500));

    // The fake-agent child should be running.
    const inflight = findFakeAgentPids().filter((p) => !beforePids.has(p));
    expect(inflight.length).toBeGreaterThan(0);
    const childPid = inflight[0];

    // SIGINT the parent.
    proc.kill("SIGINT");

    // Parent should exit; capture the exit code so we can verify the
    // signal-handler wins the race with cli.ts's process.exit(r.code).
    const exitInfo = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (r) => proc.on("close", (code, signal) => r({ code, signal })),
    );

    // Give the OS a beat to reap the killed child.
    await new Promise((r) => setTimeout(r, 1000));

    // The fake-agent child must be gone now.
    expect(isProcAlive(childPid)).toBe(false);

    // tmp file count must not have grown.
    const afterFiles = countTmpFiles();
    expect(afterFiles).toBe(beforeFiles);

    // Parent exit code must be the conventional 128+SIGINT (130). If it's
    // 0, that means the CLI's natural-completion process.exit raced ahead
    // of the signal handler — the contract we're enforcing is that the
    // signal handler always owns the exit.
    expect(exitInfo.code).toBe(130);
  },
  20_000,
);

// SIGTERM-ignoring child: only SIGKILL escalation can kill it. Verifies the
// SIGTERM→SIGKILL fallback in subprocess.ts actually fires.
test(
  "SIGINT escalates to SIGKILL for SIGTERM-ignoring children",
  async () => {
    const beforeStubbornPids = new Set(findStubbornPids());
    const env = {
      ...process.env,
      AGENT_COMMS_STATE_DIR: STATE_DIR,
      HOME: FAKE_HOME,
    };
    const proc = spawn(
      BIN,
      ["send", "--agent", "stubborn", "--message", "test", "--timeout", "60"],
      { stdio: ["ignore", "pipe", "pipe"], env },
    );

    await new Promise((r) => setTimeout(r, 1500));

    const inflight = findStubbornPids().filter((p) => !beforeStubbornPids.has(p));
    expect(inflight.length).toBeGreaterThan(0);
    const childPid = inflight[0];

    proc.kill("SIGINT");
    await new Promise<void>((r) => proc.on("close", () => r()));

    // Allow up to ~1.5s for the SIGTERM→SIGKILL escalation to land
    // (handler waits 300ms before SIGKILL + 100ms before re-raise + OS reap).
    await new Promise((r) => setTimeout(r, 1500));

    // The stubborn child swallowed SIGTERM, so only SIGKILL would have killed
    // it. If it's gone, the fallback worked.
    expect(isProcAlive(childPid)).toBe(false);
  },
  20_000,
);

// Cleanup at module scope (bun:test runs each file in a worker).
process.on("exit", () => {
  try { rmSync(FAKE_HOME, { recursive: true, force: true }); } catch {}
});
