import { describe, expect, it } from "bun:test";
import { _extractResponse } from "../../src/transports/tmux.ts";
import type { AgentPasteAdapter } from "../../src/agents/types.ts";

// Adapter stub that strips up through the first line containing the message
// text — the contract every shipping adapter implements.
function stripUpToEcho(lines: string[], message: string): string[] {
  const trimmed = message.trim();
  const i = lines.findIndex((l) => l.includes(trimmed) || l.trim() === trimmed);
  return i === -1 ? lines : lines.slice(i + 1);
}

const adapter: AgentPasteAdapter = {
  name: "claude",
  detect: () => true,
  readyMarker: /(?!)/,
  doneStableMs: 0,
  stripEcho: stripUpToEcho,
};

describe("_extractResponse", () => {
  it("primary: strips echo from the NEW portion only — ignores stale earlier occurrences", () => {
    // The message text appears in the baseline (a prior turn echoed the
    // same word). Naive "search full capture" would match the stale line
    // and drop the actual response. The new-portion-first strategy avoids
    // that.
    const baseline = [
      "user: hello",
      "claude: hi there",
      "user: tell me about hello world",   // contains "hello" — stale match risk
      "claude: it's a programming classic",
      "❯ ",
    ].join("\n");
    const post = [
      "user: hello",
      "claude: hi there",
      "user: tell me about hello world",
      "claude: it's a programming classic",
      "❯ hello",                            // the actual echo of THIS turn
      "claude: GREETING_RESPONSE",
      "❯ ",
    ].join("\n");

    const got = _extractResponse(post, baseline, "hello", adapter);
    expect(got).toBe(["claude: GREETING_RESPONSE", "❯ "].join("\n"));
  });

  it("secondary: chrome shrunk between baseline and post — echo lands BEFORE before.length", () => {
    // Baseline has a status banner that disappears after the first
    // interaction (e.g. Claude reflows when remote-control connects).
    // The echo line is now in the "old" portion of `after.slice(before.length)`,
    // so the primary strategy returns no strip. Secondary searches the
    // full capture and finds it.
    const baseline = [
      "[startup banner line 1]",
      "[startup banner line 2]",
      "[remote-control connecting...]",
      "[checking auth]",
      "[ready]",
      "❯ Try a prompt",
      "footer",
    ].join("\n");
    const post = [
      // chrome shrunk: only 2 lines, baseline was 5
      "[ready]",
      "❯ PROBE_TOKEN",                      // echo, but BEFORE before.length-th contentful line
      "claude: PROBE_RESPONSE",
      "❯ ",
      "footer",
    ].join("\n");

    const got = _extractResponse(post, baseline, "PROBE_TOKEN", adapter);
    expect(got).toBe(["claude: PROBE_RESPONSE", "❯ ", "footer"].join("\n"));
  });

  it("tertiary: echo scrolled off the top — returns new portion verbatim", () => {
    // Tall response pushed the echo line out of the visible window
    // entirely. Neither strategy finds the echo, so we return whatever
    // appeared after baseline (which is the response, since the echo
    // is gone).
    const baseline = ["pre-paste-1", "pre-paste-2", "❯ "].join("\n");
    const post = [
      "pre-paste-1",
      "pre-paste-2",
      "❯ ",
      "response line A",
      "response line B",
      "response line C",
      "❯ ",
    ].join("\n");

    const got = _extractResponse(post, baseline, "DEFINITELY_NOT_IN_CAPTURE", adapter);
    expect(got).toBe(["response line A", "response line B", "response line C", "❯ "].join("\n"));
  });

  it("blank-line padding is filtered before the diff math", () => {
    // tmux capture-pane pads the visible region with blank lines. Both
    // baseline and post can have wildly different padding without
    // affecting the contentful-line diff.
    const baseline = ["❯ ", "", "", ""].join("\n");
    const post = ["❯ hi", "claude: hello", "❯ ", "", "", "", ""].join("\n");

    const got = _extractResponse(post, baseline, "hi", adapter);
    expect(got).toBe(["claude: hello", "❯ "].join("\n"));
  });

  it("returns empty when post has no new contentful content", () => {
    // Edge: baseline and post are identical (no paste happened, or pane
    // didn't change). new portion is empty, no echo to find, return "".
    const baseline = ["❯ Try a prompt", "footer"].join("\n");
    const post = ["❯ Try a prompt", "footer"].join("\n");

    const got = _extractResponse(post, baseline, "anything", adapter);
    expect(got).toBe("");
  });

  it("handles post shorter than baseline (terminal resize / scrollback wipe)", () => {
    // If the user resized the pane or scrollback got cleared, post can
    // be shorter than baseline. We treat this as "no new content" rather
    // than crashing on a negative slice.
    const baseline = ["a", "b", "c", "d", "e"].join("\n");
    const post = ["a", "b"].join("\n");

    const got = _extractResponse(post, baseline, "anything", adapter);
    expect(got).toBe("");
  });
});
