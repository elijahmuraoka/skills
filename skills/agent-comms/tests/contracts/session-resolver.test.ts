import { expect, test } from "bun:test";
import { resolveTarget } from "../../src/session_resolver.ts";
import type { ResolverDeps } from "../../src/session_resolver.ts";

function deps(over: Partial<ResolverDeps> = {}): ResolverDeps {
  return {
    lookupTomoji: () => null,
    hasTmuxSession: () => false,
    paneCommand: () => null,
    paneSample: () => "",
    getAgentCommsSession: () => null,
    ...over,
  };
}

test("returns tmux-paste when tomoji entry exists, tmux is live, pane runs claude", () => {
  const r = resolveTarget("my-task", { agent: undefined }, deps({
    lookupTomoji: (n) => n === "my-task" ? {
      name: "my-task", repo: "/r", task: "t", host: "h",
      created_at: "x", cmd: "claude --remote-control my-task", tmux_session_id: "$1",
    } : null,
    hasTmuxSession: (n) => n === "my-task",
    paneCommand: () => "claude",
  }));
  expect(r.route).toBe("tmux-paste");
  if (r.route === "tmux-paste") {
    expect(r.tmuxName).toBe("my-task");
    expect(r.adapter.name).toBe("claude");
  }
});

test("Claude Code version-string pane command (e.g. 2.1.121) detected as claude", () => {
  const r = resolveTarget("my-task", { agent: undefined }, deps({
    lookupTomoji: (n) => n === "my-task" ? {
      name: "my-task", repo: "/r", task: "t", host: "h",
      created_at: "x", cmd: "claude", tmux_session_id: "$1",
    } : null,
    hasTmuxSession: () => true,
    paneCommand: () => "2.1.121",
  }));
  expect(r.route).toBe("tmux-paste");
});

test("returns cli-resume when no tmux session but agent-comms state.db has a row", () => {
  const r = resolveTarget("my-task", { agent: undefined }, deps({
    getAgentCommsSession: (n) => n === "my-task" ? {
      name: "my-task", agent: "claude", session_id: "abc", cwd: "/r",
      created_at: 0, last_used_at: 0, state: "active", depth: 0,
      parent_session: null, metadata_json: null,
    } : null,
  }));
  expect(r.route).toBe("cli-resume");
  if (r.route === "cli-resume") expect(r.agentCommsRow.session_id).toBe("abc");
});

test("codex pane in tmux routes via tmux-paste", () => {
  const r = resolveTarget("cdx", { agent: "codex" }, deps({
    lookupTomoji: () => ({
      name: "cdx", repo: "/r", task: "t", host: "h",
      created_at: "x", cmd: "codex", tmux_session_id: "$2",
    }),
    hasTmuxSession: () => true,
    paneCommand: () => "codex",
  }));
  expect(r.route).toBe("tmux-paste");
  if (r.route === "tmux-paste") expect(r.adapter.name).toBe("codex");
});

test("node pane with codex banner routes via tmux-paste (codex)", () => {
  const r = resolveTarget("cdx", { agent: undefined }, deps({
    lookupTomoji: () => ({
      name: "cdx", repo: "/r", task: "t", host: "h",
      created_at: "x", cmd: "codex", tmux_session_id: "$2",
    }),
    hasTmuxSession: () => true,
    paneCommand: () => "node",
    paneSample: () => "OpenAI Codex (v0.128.0)\nready ›",
  }));
  expect(r.route).toBe("tmux-paste");
  if (r.route === "tmux-paste") expect(r.adapter.name).toBe("codex");
});

test("python pane with Hermes banner routes via tmux-paste (hermes)", () => {
  const r = resolveTarget("hermes-task", { agent: undefined }, deps({
    lookupTomoji: () => ({
      name: "hermes-task", repo: "/r", task: "t", host: "h",
      created_at: "x", cmd: "hermes", tmux_session_id: "$3",
    }),
    hasTmuxSession: () => true,
    paneCommand: () => "python3.11",
    paneSample: () => "Welcome to Hermes Agent!\n ⚕ gpt-5.5 │ ctx -- │ [░░░░░░░░░░] -- │ 0s │ ⏲ 0s\n❯",
  }));
  expect(r.route).toBe("tmux-paste");
  if (r.route === "tmux-paste") expect(r.adapter.name).toBe("hermes");
});

test("returns ephemeral when --agent given and nothing matches", () => {
  const r = resolveTarget("nope", { agent: "claude" }, deps());
  expect(r.route).toBe("ephemeral");
});

test("returns none when --agent missing and nothing matches", () => {
  const r = resolveTarget("nope", { agent: undefined }, deps());
  expect(r.route).toBe("none");
});

test("tmux session exists but pane is shell — falls through (no paste route)", () => {
  const r = resolveTarget("my-task", { agent: "claude" }, deps({
    lookupTomoji: () => ({
      name: "my-task", repo: "/r", task: "t", host: "h",
      created_at: "x", cmd: "zsh", tmux_session_id: "$1",
    }),
    hasTmuxSession: () => true,
    paneCommand: () => "zsh",
  }));
  expect(r.route).toBe("ephemeral");
});
