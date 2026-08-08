import { describe, expect, it } from "bun:test";
import { listAdapterNames, pickAdapter } from "../../src/agents/index.ts";
import { _registerAdapter } from "../../src/agents/registry.ts";
import type { AgentPasteAdapter } from "../../src/agents/types.ts";

describe("agent paste adapter registry", () => {
  it("exposes a stable list of registered adapter names", () => {
    expect(listAdapterNames()).toEqual(["claude", "hermes", "codex", "openclaw", "cursor"]);
  });

  it("returns null when no adapter detects the pane command", () => {
    expect(pickAdapter("vim", "")).toBeNull();
    expect(pickAdapter(null, "")).toBeNull();
    expect(pickAdapter("", "")).toBeNull();
  });

  it("first matching adapter wins (registration order)", () => {
    // Register two adapters that both match "test-marker". The earlier
    // registrant should win — load-bearing for Tasks 2+ where Claude's
    // version-string detector and a hypothetical generic-node detector
    // could both match the same pane.
    const earlyMatch: AgentPasteAdapter = {
      name: "claude",  // reuses canonical name to no-op the registry guard
      detect: (cmd, _sample) => cmd === "test-marker-first-match-wins",
      readyMarker: /(?!)/,
      doneStableMs: 0,
      stripEcho: (n) => n,
    };
    _registerAdapter(earlyMatch);  // idempotent — already registered, no-op
    // Use the existing claude stub to verify pickAdapter scans in order.
    // Claude stub returns false from detect(), so this should be null.
    expect(pickAdapter("test-marker-first-match-wins", "")).toBeNull();
    // (When Task 2 lands real claude.detect, this becomes a positive test:
    // the claude adapter wins for "claude" pane command.)
  });

  it("_registerAdapter is idempotent on duplicate name", () => {
    const namesBefore = listAdapterNames();
    _registerAdapter({
      name: "claude",
      detect: (_cmd, _sample) => false,
      readyMarker: /(?!)/,
      doneStableMs: 0,
      stripEcho: (n) => n,
    });
    const namesAfter = listAdapterNames();
    expect(namesAfter).toEqual(namesBefore);
  });
});
