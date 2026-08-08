import { describe, expect, it } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { hermesAdapter } from "../../src/agents/hermes.ts";
import { pickAdapter } from "../../src/agents/index.ts";

const readyFixture = readFileSync(join(import.meta.dir, "../fixtures/hermes_pane_ready.txt"), "utf8");
const roundtripFixture = readFileSync(join(import.meta.dir, "../fixtures/hermes_pane_roundtrip.txt"), "utf8");

describe("hermesAdapter", () => {
  it('detects literal "hermes" pane command', () => {
    expect(hermesAdapter.detect("hermes", "")).toBe(true);
  });

  it("detects the Python-wrapped Hermes pane using the capture sample", () => {
    expect(hermesAdapter.detect("python3.11", readyFixture)).toBe(true);
    expect(pickAdapter("python3.11", readyFixture)?.name).toBe("hermes");
  });

  it("rejects Python panes without Hermes markers", () => {
    expect(hermesAdapter.detect("python3.11", "Python 3.11.15\n>>>")).toBe(false);
  });

  it("matches the ready marker from the captured idle pane", () => {
    expect(hermesAdapter.readyMarker.test(readyFixture)).toBe(true);
  });

  it("strips the pasted echo and TUI chrome from a real Hermes roundtrip capture", () => {
    const lines = roundtripFixture.split("\n").filter((line) => line.trim().length > 0);
    const result = hermesAdapter.stripEcho(
      lines,
      "Reply with exactly HERMES_PASTE_FIXTURE_OK and nothing else.",
    );
    expect(result).toEqual(["HERMES_PASTE_FIXTURE_OK"]);
  });

  it("falls back to chrome filtering when no response box is present", () => {
    const result = hermesAdapter.stripEcho(
      [
        "● Reply with exactly TOKEN",
        "Initializing agent...",
        "TOKEN",
        " ⚕ gpt-5.5 │ 20K/272K │ [█░░░░░░░░░] 8% │ 4s │ ⏲ 1s",
        "❯",
      ],
      "Reply with exactly TOKEN",
    );
    expect(result).toEqual(["TOKEN"]);
  });

  it("strips multi-line prompt echoes in the fallback path", () => {
    const result = hermesAdapter.stripEcho(
      [
        "● First line",
        "  second line",
        "Initializing agent...",
        "ANSWER",
        "❯",
      ],
      "First line\nsecond line",
    );
    expect(result).toEqual(["ANSWER"]);
  });

  it("does not strip boxed response content when a multi-line prompt echo is only partially present", () => {
    const result = hermesAdapter.stripEcho(
      [
        "╭─ ⚕ Hermes ───────────────────────────────────────────────────────────────────╮",
        "    The term First line means X",
        "    keep me",
        "╰──────────────────────────────────────────────────────────────────────────────╯",
      ],
      "First line\nsecond line",
    );
    expect(result).toEqual(["The term First line means X", "keep me"]);
  });

  it("preserves relative indentation and internal blank lines in boxed responses", () => {
    const result = hermesAdapter.stripEcho(
      [
        "● Show a code block",
        "╭─ ⚕ Hermes ───────────────────────────────────────────────────────────────────╮",
        "    ```ts",
        "    function demo() {",
        "      return 1;",
        "    }",
        "",
        "    demo();",
        "    ```",
        "╰──────────────────────────────────────────────────────────────────────────────╯",
      ],
      "Show a code block",
    );
    expect(result).toEqual([
      "```ts",
      "function demo() {",
      "  return 1;",
      "}",
      "",
      "demo();",
      "```",
    ]);
  });
});
