import { describe, expect, it } from "bun:test";
import { codexAdapter } from "../../src/agents/codex.ts";

describe("codexAdapter", () => {
  it('detects literal "codex" pane command', () => {
    expect(codexAdapter.detect("codex", "")).toBe(true);
  });

  it('detects "node" + codex banner in capture sample', () => {
    const sample = "OpenAI Codex (v0.128.0)\nmore stuff";
    expect(codexAdapter.detect("node", sample)).toBe(true);
  });

  it('rejects "node" without banner (could be openclaw/cursor/other)', () => {
    expect(codexAdapter.detect("node", "")).toBe(false);
    expect(codexAdapter.detect("node", "🦞 OpenClaw 1.2")).toBe(false);
  });

  it("rejects other agent commands", () => {
    expect(codexAdapter.detect("claude", "")).toBe(false);
    expect(codexAdapter.detect("openclaw", "")).toBe(false);
    expect(codexAdapter.detect("cursor-agent", "")).toBe(false);
    expect(codexAdapter.detect("vim", "")).toBe(false);
  });

  it("rejects null / empty pane command", () => {
    expect(codexAdapter.detect(null, "")).toBe(false);
    expect(codexAdapter.detect("", "")).toBe(false);
  });

  it("strips Codex echo from response lines", () => {
    // Codex renders the paste as `› <message>`; the response follows with
    // a `• ` bullet prefix.
    const newLines = [
      "› Reply with exactly: TOKEN_X", // echo line
      "• TOKEN_X",                      // response
    ];
    const result = codexAdapter.stripEcho(newLines, "Reply with exactly: TOKEN_X");
    expect(result).toEqual(["• TOKEN_X"]);
  });

  it("returns all new lines if echo line cannot be located", () => {
    const newLines = ["• TOKEN_X without echo line above"];
    const result = codexAdapter.stripEcho(newLines, "Reply with exactly: TOKEN_X");
    expect(result).toEqual(["• TOKEN_X without echo line above"]);
  });
});
