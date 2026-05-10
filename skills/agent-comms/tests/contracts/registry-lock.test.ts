import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// Set STATE_DIR BEFORE importing registry.ts (it reads the env at module load).
const TMP = mkdtempSync(join(tmpdir(), "agent-comms-lock-test-"));
process.env.AGENT_COMMS_STATE_DIR = TMP;

import { expect, test, afterAll } from "bun:test";
import YAML from "yaml";
import { withRegistryLock } from "../../src/registry.ts";

afterAll(() => {
  delete process.env.AGENT_COMMS_STATE_DIR;
  rmSync(TMP, { recursive: true, force: true });
});

function seedRegistry() {
  const reg = {
    version: 1,
    defaults: { max_response_bytes: 100000, timeout_s: 60, recursion_depth_limit: 3, max_parallel_concurrency: 4 },
    agents: Object.fromEntries(
      Array.from({ length: 8 }, (_, i) => [
        `agent${i}`,
        {
          display_name: `Agent ${i}`,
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
          available: false,
        },
      ]),
    ),
  };
  writeFileSync(join(TMP, "registry.yaml"), YAML.stringify(reg));
}

test("withRegistryLock serializes 8 concurrent mutations (A4 lost-update fix)", async () => {
  seedRegistry();

  // Fire 8 concurrent mutations. Without a transactional lock, prior commits
  // showed 7 of 8 silently lost (A4 reproducer). With withRegistryLock, all 8 land.
  await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      withRegistryLock<void>((reg) => {
        reg.agents[`agent${i}`].available = true;
        reg.agents[`agent${i}`].last_verified_version = `v${i}`;
        return { reg, result: undefined };
      }),
    ),
  );

  const final = YAML.parse(readFileSync(join(TMP, "registry.yaml"), "utf8"));
  for (let i = 0; i < 8; i++) {
    expect(final.agents[`agent${i}`].available).toBe(true);
    expect(final.agents[`agent${i}`].last_verified_version).toBe(`v${i}`);
  }
});
