import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "path";
import { mkdtempSync, mkdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";

const BIN = join(import.meta.dir, "../../bin/agent-comms");

function run(args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(BIN, args, { encoding: "utf8", env: { ...process.env, ...env } });
  return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
}

test("send-parallel with all fake agents returns partial or error", () => {
  const r = run(["send-parallel", "--agents", "fake1,fake2", "--message", "x", "--format", "json"]);
  const d = JSON.parse(r.stdout);
  // All agents unknown → status should be "error"
  expect(d.status).toBe("error");
  expect(d.result.count).toBe(2);
});

test("send-parallel with empty agents returns NO_AGENTS", () => {
  const r = run(["send-parallel", "--agents", "", "--message", "x", "--format", "json"]);
  const d = JSON.parse(r.stdout);
  expect(d.error.code).toBe("NO_AGENTS");
});

test("send-parallel --agents all expands to every configured agent", () => {
  // Synthesize an isolated registry that includes the template agent keys plus
  // two known-fake extras. loadRegistry() migrates missing template agents into
  // existing registries, so every configured command points at /bin/false to
  // keep this test isolated from real local agent CLIs.
  const stateDir = mkdtempSync(join(tmpdir(), "agent-comms-all-test-"));
  mkdirSync(stateDir, { recursive: true });
  const configuredAgents = ["openclaw", "claude", "codex", "hermes", "cursor", "fakeA", "fakeB"];
  const agentYaml = configuredAgents.map((name) => `  ${name}:
    display_name: "${name}"
    description: "fixture"
    transport: cli
    command: "/bin/false"
    args: []
    message_flag: "--message"
    input_mode: flag
    response_format: json
    response_parser: openclaw
    cwd: null
    auth_mode: gateway-local
    auth_probe: "/bin/true"
    version_probe: "/bin/true"
    max_response_bytes: 100000
    timeout_s: 1
    available: null`).join("\n");
  writeFileSync(
    join(stateDir, "registry.yaml"),
    `version: 1
defaults:
  max_response_bytes: 100000
  timeout_s: 1
  recursion_depth_limit: 3
  max_parallel_concurrency: 8
agents:
${agentYaml}
`,
  );

  const r = run(
    ["send-parallel", "--agents", "all", "--message", "ignored", "--format", "json"],
    { AGENT_COMMS_STATE_DIR: stateDir },
  );
  const d = JSON.parse(r.stdout);
  expect(d.primitive).toBe("send-parallel");
  // Every configured agent should be attempted (not one literal "all" token).
  expect(d.result.count).toBe(configuredAgents.length);
  const agentNames = (d.result.responses as Array<{ agent: string }>).map((x) => x.agent).sort();
  expect(agentNames).toEqual([...configuredAgents].sort());
});
