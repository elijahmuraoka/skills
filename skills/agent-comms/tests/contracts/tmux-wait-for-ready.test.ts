import { describe, expect, it, mock } from "bun:test";
import { waitForReady } from "../../src/tmux.ts";

describe("waitForReady", () => {
  it("returns true immediately when marker is already present", async () => {
    const captureMock = mock(() => "some output\n❯ ");
    const result = await waitForReady("test-session", /❯ /, {
      timeoutMs: 1000,
      pollMs: 50,
      _capture: captureMock,
    });
    expect(result).toBe(true);
    expect(captureMock).toHaveBeenCalledTimes(1);
  });

  it("polls until marker appears", async () => {
    let calls = 0;
    const captureMock = mock(() => {
      calls += 1;
      return calls < 3 ? "still booting..." : "ready!\n❯ ";
    });
    const result = await waitForReady("test-session", /❯ /, {
      timeoutMs: 2000,
      pollMs: 50,
      _capture: captureMock,
    });
    expect(result).toBe(true);
    expect(calls).toBeGreaterThanOrEqual(3);
  });

  it("returns false on timeout", async () => {
    const captureMock = mock(() => "never ready");
    const result = await waitForReady("test-session", /❯ /, {
      timeoutMs: 200,
      pollMs: 50,
      _capture: captureMock,
    });
    expect(result).toBe(false);
  });

  it("does not treat stale ready markers deep in scrollback as current readiness", async () => {
    const captureMock = mock(() => [
      "old turn",
      "❯",
      "streaming line 1",
      "streaming line 2",
      "streaming line 3",
      "streaming line 4",
      "streaming line 5",
      "streaming line 6",
      "streaming line 7",
      "still busy...",
    ].join("\n"));
    const result = await waitForReady("test-session", /^❯$/m, {
      timeoutMs: 120,
      pollMs: 40,
      _capture: captureMock,
    });
    expect(result).toBe(false);
  });

  it("does not treat a stale ready marker followed by a short busy tail as ready", async () => {
    const captureMock = mock(() => [
      "old turn",
      "❯",
      "still busy...",
    ].join("\n"));
    const result = await waitForReady("test-session", /^❯$/m, {
      timeoutMs: 120,
      pollMs: 40,
      _capture: captureMock,
    });
    expect(result).toBe(false);
  });
});
