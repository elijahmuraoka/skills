import { describe, expect, test } from "bun:test";
import { DEPTH_ENV } from "../../src/depth.ts";
import { buildPasteProtocolMessage, PASTE_PROTOCOL_SENTINEL } from "../../src/transports/paste-protocol.ts";

describe("paste protocol prelude", () => {
  test("carries depth metadata and preserves the user message after the prelude", () => {
    const message = "please reply with TOKEN_123";
    const pasted = buildPasteProtocolMessage(message, 3);

    expect(pasted).toContain(PASTE_PROTOCOL_SENTINEL);
    expect(pasted).toContain(`${DEPTH_ENV}=3`);
    expect(pasted).toContain("set/export AGENT_COMMS_DEPTH=3");
    expect(pasted.endsWith(`\n\n${message}`)).toBe(true);
  });

  test("defaults to current depth plus one", () => {
    const prev = process.env[DEPTH_ENV];
    process.env[DEPTH_ENV] = "2";
    try {
      expect(buildPasteProtocolMessage("hello")).toContain(`${DEPTH_ENV}=3`);
    } finally {
      if (prev === undefined) delete process.env[DEPTH_ENV];
      else process.env[DEPTH_ENV] = prev;
    }
  });
});
