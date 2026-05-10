import { describe, expect, it } from "bun:test";
import { openclawAdapter } from "../../src/agents/openclaw.ts";

describe("openclawAdapter", () => {
  it('detects literal "openclaw" pane command', () => {
    expect(openclawAdapter.detect("openclaw", "")).toBe(true);
  });

  it('detects "node" + OpenClaw lobster banner', () => {
    const sample = "🦞 OpenClaw 1.2\nready";
    expect(openclawAdapter.detect("node", sample)).toBe(true);
  });

  it('detects "node" + "local ready |" footer', () => {
    const sample = "some output\nlocal ready | idle";
    expect(openclawAdapter.detect("node", sample)).toBe(true);
  });

  it('rejects "node" without banner or footer', () => {
    expect(openclawAdapter.detect("node", "")).toBe(false);
    expect(openclawAdapter.detect("node", "OpenAI Codex (v0.128.0)")).toBe(false);
  });

  it("rejects other agent commands", () => {
    expect(openclawAdapter.detect("claude", "")).toBe(false);
    expect(openclawAdapter.detect("codex", "")).toBe(false);
    expect(openclawAdapter.detect("cursor-agent", "")).toBe(false);
    expect(openclawAdapter.detect("vim", "")).toBe(false);
  });

  it("rejects null / empty pane command", () => {
    expect(openclawAdapter.detect(null, "")).toBe(false);
    expect(openclawAdapter.detect("", "")).toBe(false);
  });

  it("strips OpenClaw echo from response lines", () => {
    const newLines = [
      "Reply with exactly: TOKEN_OC", // echo line (plain — no prefix)
      "TOKEN_OC",                      // response
    ];
    const result = openclawAdapter.stripEcho(newLines, "Reply with exactly: TOKEN_OC");
    expect(result).toEqual(["TOKEN_OC"]);
  });

  it("returns all new lines if echo line cannot be located", () => {
    const newLines = ["TOKEN_OC without echo line above"];
    const result = openclawAdapter.stripEcho(newLines, "Reply with exactly: TOKEN_OC");
    expect(result).toEqual(["TOKEN_OC without echo line above"]);
  });
});
