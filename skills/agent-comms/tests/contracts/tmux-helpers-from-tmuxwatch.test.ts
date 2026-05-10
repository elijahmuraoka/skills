import { describe, expect, it } from "bun:test";
import { isNoTmuxServerError } from "../../src/tmux.ts";

// Patterns adapted from steipete/tmuxwatch internal/tmux/errors.go.
// See: https://github.com/steipete/tmuxwatch/blob/main/internal/tmux/errors.go
describe("isNoTmuxServerError", () => {
  it("matches the canonical 'no server running' message (default socket, tmux <3.x)", () => {
    expect(isNoTmuxServerError("no server running on /tmp/tmux-501/default")).toBe(true);
  });

  it("matches 'failed to connect to server' (named socket, tmux 3.x)", () => {
    expect(isNoTmuxServerError("failed to connect to server: No such file or directory")).toBe(true);
  });

  it("matches 'error connecting to' (newer tmux variants)", () => {
    expect(isNoTmuxServerError("error connecting to /private/tmp/tmux-501/default (No such file or directory)")).toBe(true);
  });

  it("matches case-insensitively", () => {
    expect(isNoTmuxServerError("No Server Running")).toBe(true);
    expect(isNoTmuxServerError("FAILED TO CONNECT TO SERVER")).toBe(true);
  });

  it("returns false for null/empty/unrelated stderr", () => {
    expect(isNoTmuxServerError(null)).toBe(false);
    expect(isNoTmuxServerError(undefined)).toBe(false);
    expect(isNoTmuxServerError("")).toBe(false);
    expect(isNoTmuxServerError("can't find session: foo")).toBe(false);
    expect(isNoTmuxServerError("no current target")).toBe(false);
  });
});

// isPaneDead is integration-tested against a real tmux session in
// live-* tests. The unit-level surface is the simple boolean wrapper:
// it's true when `tmux display -p '#{pane_dead}'` returns "1", false
// otherwise (including when tmux can't read the pane at all).
