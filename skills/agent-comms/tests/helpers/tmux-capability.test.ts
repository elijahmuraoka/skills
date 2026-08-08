import { describe, expect, test } from "bun:test";
import { tmuxCanCreateSession, type TmuxCapabilitySpawn } from "./tmux-capability.ts";

function fakeSpawn(statuses: Record<string, number>): { spawn: TmuxCapabilitySpawn; calls: string[][] } {
  const calls: string[][] = [];
  const spawn: TmuxCapabilitySpawn = (_command, args) => {
    calls.push(args);
    const key = args.includes("-V")
      ? "version"
      : args.includes("new-session")
        ? "new-session"
        : args.includes("has-session")
          ? "has-session"
          : args.includes("kill-server")
            ? "kill-server"
            : "other";
    return {
      status: statuses[key] ?? 0,
      stdout: "",
      stderr: statuses[key] === 0 ? "" : "operation not permitted",
    };
  };
  return { spawn, calls };
}

describe("tmuxCanCreateSession", () => {
  test("returns false when tmux binary/version probe fails", () => {
    const { spawn, calls } = fakeSpawn({ version: 1 });

    expect(tmuxCanCreateSession({ spawn, socketPrefix: "unit" })).toBe(false);
    expect(calls).toEqual([["-V"]]);
  });

  test("returns false when tmux -V works but socket/session creation is denied", () => {
    const { spawn, calls } = fakeSpawn({ version: 0, "new-session": 1 });

    expect(tmuxCanCreateSession({ spawn, socketPrefix: "unit" })).toBe(false);
    expect(calls.some((args) => args.includes("new-session"))).toBe(true);
    expect(calls.some((args) => args.includes("has-session"))).toBe(false);
  });

  test("returns false when session creation succeeds but has-session cannot see it", () => {
    const { spawn, calls } = fakeSpawn({ version: 0, "new-session": 0, "has-session": 1 });

    expect(tmuxCanCreateSession({ spawn, socketPrefix: "unit" })).toBe(false);
    expect(calls.some((args) => args.includes("has-session"))).toBe(true);
    expect(calls.some((args) => args.includes("kill-server"))).toBe(true);
  });

  test("returns true when tmux can create and see an isolated session", () => {
    const { spawn, calls } = fakeSpawn({ version: 0, "new-session": 0, "has-session": 0 });

    expect(tmuxCanCreateSession({ spawn, socketPrefix: "unit" })).toBe(true);
    expect(calls.some((args) => args.includes("new-session"))).toBe(true);
    expect(calls.some((args) => args.includes("has-session"))).toBe(true);
    expect(calls.some((args) => args.includes("kill-server"))).toBe(true);
  });
});
