import { describe, expect, it } from "bun:test";
import { cursorAdapter } from "../../src/agents/cursor.ts";

describe("cursorAdapter", () => {
  it('detects literal "cursor-agent" pane command', () => {
    expect(cursorAdapter.detect("cursor-agent", "")).toBe(true);
  });

  it('detects "node" + Cursor Agent banner', () => {
    const sample = "Cursor Agent v2026.4.30\nready";
    expect(cursorAdapter.detect("node", sample)).toBe(true);
  });

  it('detects "node" + "Composer N Fast" model selector', () => {
    const sample = "some output\nComposer 2 Fast";
    expect(cursorAdapter.detect("node", sample)).toBe(true);
  });

  it('detects "node" + workspace-trust prompt header', () => {
    // Newer cursor builds may not show banner / Composer text until trust
    // is accepted. The trust-prompt header is the only visible signal in
    // the pane during the trust dialog.
    const sample = "⚠ Workspace Trust Required\nCursor Agent can execute code";
    expect(cursorAdapter.detect("node", sample)).toBe(true);
  });

  it('detects "node" + idle placeholder text', () => {
    // Newer cursor builds replaced "Composer N Fast" with bare model
    // names like "Auto", so the placeholder is the version-stable signal.
    const sample = "  → Plan, search, build anything\n  Auto\n  ~";
    expect(cursorAdapter.detect("node", sample)).toBe(true);
  });

  it('rejects "node" without cursor banner or composer marker', () => {
    expect(cursorAdapter.detect("node", "")).toBe(false);
    expect(cursorAdapter.detect("node", "🦞 OpenClaw 1.2")).toBe(false);
    expect(cursorAdapter.detect("node", "OpenAI Codex (v0.128.0)")).toBe(false);
  });

  it("rejects other agent commands", () => {
    expect(cursorAdapter.detect("claude", "")).toBe(false);
    expect(cursorAdapter.detect("codex", "")).toBe(false);
    expect(cursorAdapter.detect("openclaw", "")).toBe(false);
    expect(cursorAdapter.detect("vim", "")).toBe(false);
  });

  it("rejects null / empty pane command", () => {
    expect(cursorAdapter.detect(null, "")).toBe(false);
    expect(cursorAdapter.detect("", "")).toBe(false);
  });

  it("strips Cursor echo from response lines", () => {
    const newLines = [
      "│ Reply with exactly: TOKEN_CR │", // echo line (Cursor's bordered input box)
      "TOKEN_CR",                          // response
    ];
    const result = cursorAdapter.stripEcho(newLines, "Reply with exactly: TOKEN_CR");
    expect(result).toEqual(["TOKEN_CR"]);
  });

  it("returns all new lines if echo line cannot be located", () => {
    const newLines = ["TOKEN_CR without echo line above"];
    const result = cursorAdapter.stripEcho(newLines, "Reply with exactly: TOKEN_CR");
    expect(result).toEqual(["TOKEN_CR without echo line above"]);
  });

  it('readyMarker requires cursor-specific context, not bare ~ alone', () => {
    // Bare `~` line in another node REPL must NOT match cursor's idle marker
    const otherReplOutput = ["some other repl", "~", "more output"].join("\n");
    expect(cursorAdapter.readyMarker.test(otherReplOutput)).toBe(false);
    // But cursor's actual idle layout (input prompt + working-dir line) must match
    const cursorIdle = ["  → Add a follow-up", "  Auto", "  ~"].join("\n");
    expect(cursorAdapter.readyMarker.test(cursorIdle)).toBe(true);
  });

  it('readyMarker does NOT false-match streamed cursor responses containing → and ~', () => {
    // Streamed agent output where a response line contains an arrow and a
    // later line is incidentally indented and starts with `~` — this used
    // to false-match an over-permissive 4th alternative.
    const streamed = [
      "Sure, I will → run the test",
      "Working on it...",
      "  ~test passed",
    ].join("\n");
    expect(cursorAdapter.readyMarker.test(streamed)).toBe(false);
  });

  it('readyMarker matches newer cursor footer with named model + ~ pair', () => {
    // Newer builds replace `Composer N Fast` with bare model names. The 4th
    // alternative anchors on the model name + ~ pair as adjacent indented lines.
    for (const model of ['Auto', 'Sonnet 4.5', 'Opus 4.7', 'Claude Haiku', 'GPT-5']) {
      const footer = [`  ${model}`, '  ~'].join('\n');
      expect(cursorAdapter.readyMarker.test(footer)).toBe(true);
    }
  });
});
