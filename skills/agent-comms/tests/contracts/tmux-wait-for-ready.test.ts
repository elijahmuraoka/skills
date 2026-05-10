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
});
