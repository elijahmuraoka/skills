import { expect, test } from "bun:test";
import { currentDepth, childEnv, checkDepth } from "../../src/depth.ts";

test("currentDepth reads env var", () => {
  const prior = process.env.AGENT_COMMS_DEPTH;
  process.env.AGENT_COMMS_DEPTH = "2";
  expect(currentDepth()).toBe(2);
  process.env.AGENT_COMMS_DEPTH = prior ?? "0";
});

test("childEnv bumps depth by 1", () => {
  const prior = process.env.AGENT_COMMS_DEPTH;
  process.env.AGENT_COMMS_DEPTH = "0";
  const env = childEnv();
  expect(env.AGENT_COMMS_DEPTH).toBe("1");
  process.env.AGENT_COMMS_DEPTH = prior ?? "0";
});

test("checkDepth returns error at limit", () => {
  const prior = process.env.AGENT_COMMS_DEPTH;
  process.env.AGENT_COMMS_DEPTH = "3";
  const err = checkDepth(3);
  expect(err).not.toBeNull();
  expect(err!.code).toBe("RECURSION_LIMIT");
  process.env.AGENT_COMMS_DEPTH = prior ?? "0";
});
