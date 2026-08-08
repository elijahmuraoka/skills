export interface AgentPasteAdapter {
  /** Stable identifier; matches the agent name across the toolkit. */
  name: "claude" | "codex" | "hermes" | "openclaw" | "cursor";

  /**
   * Decide whether this adapter handles a tmux pane.
   *
   * `paneCmd` is `#{pane_current_command}`; `captureSample` is a snapshot of
   * `capture-pane -p` output for the pane. Both signals are required because
   * codex/openclaw/cursor all re-exec under `node` interactively, so
   * `pane_current_command` alone cannot distinguish them — adapters must
   * disambiguate by matching agent-specific banner text in `captureSample`
   * (see docs/specs/active/2026-05-03-agent-comms-multi-agent-tmux-bridge/
   * plans/probe-findings.md). Adapters that match a literal binary name
   * (e.g. `claude`) may safely ignore `captureSample`. First-match-wins in
   * the registry.
   */
  detect(paneCmd: string | null, captureSample: string): boolean;

  /**
   * Regex matched against `capture-pane -p` output to detect the REPL is
   * idle and ready to receive input. Used by the wait-for-ready helper
   * before pasting. Should match an idle prompt at the bottom of the pane.
   */
  readyMarker: RegExp;

  /**
   * Milliseconds the capture must remain unchanged before the response is
   * treated as complete. Tuned per agent based on streaming cadence.
   */
  doneStableMs: number;

  /**
   * Strip the per-agent echo of the pasted message from the response capture.
   * `newLines` is the contentful diff between baseline and post-paste capture
   * (already filtered of blanks). `message` is the exact text pasted.
   * Returns the response lines with the echo removed.
   */
  stripEcho(newLines: string[], message: string): string[];
}
