import { describe, expect, it } from "bun:test";
import { claudeAdapter } from "../../src/agents/claude.ts";

describe("claudeAdapter", () => {
  it('detects literal "claude" pane command', () => {
    expect(claudeAdapter.detect("claude", "")).toBe(true);
  });

  it("detects re-exec version-string pane commands", () => {
    expect(claudeAdapter.detect("2.1.121", "")).toBe(true);
    expect(claudeAdapter.detect("2.1.126", "")).toBe(true);
    expect(claudeAdapter.detect("1.0.0", "")).toBe(true);
  });

  it("rejects other agent commands", () => {
    expect(claudeAdapter.detect("codex", "")).toBe(false);
    expect(claudeAdapter.detect("openclaw", "")).toBe(false);
    expect(claudeAdapter.detect("cursor-agent", "")).toBe(false);
    expect(claudeAdapter.detect("vim", "")).toBe(false);
    expect(claudeAdapter.detect(null, "")).toBe(false);
    expect(claudeAdapter.detect("", "")).toBe(false);
  });

  it("strips Claude input-box echo from response lines", () => {
    // Claude wraps the pasted message in its input box render; the echo
    // line literally contains the message text. Strategy: drop everything
    // up to and including the first line containing the message; rest is response.
    const newLines = [
      "❯ Hi please reply",          // echo line (Claude's input box)
      "Sure, hello back!",           // response
      "Anything else I can help with?",
    ];
    const result = claudeAdapter.stripEcho(newLines, "Hi please reply");
    expect(result).toEqual(["Sure, hello back!", "Anything else I can help with?"]);
  });

  it("returns all new lines if echo line cannot be located", () => {
    const newLines = ["Just a response, no echo found"];
    const result = claudeAdapter.stripEcho(newLines, "Hi please reply");
    expect(result).toEqual(["Just a response, no echo found"]);
  });
});
