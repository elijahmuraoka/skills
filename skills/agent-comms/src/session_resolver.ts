import type { TomojiSessionEntry } from "./tomoji_sessions.ts";
import type { SessionRow } from "./state.ts";
import { pickAdapter, type AgentPasteAdapter } from "./agents/index.ts";
import { capturePane } from "./tmux.ts";

export interface ResolverDeps {
  lookupTomoji: (name: string) => TomojiSessionEntry | null;
  hasTmuxSession: (name: string) => boolean;
  paneCommand: (name: string) => string | null;
  /**
   * Returns a snapshot of the live pane's `capture-pane -p` output. Used by
   * paste adapters to disambiguate `node` re-exec'd agents (codex/openclaw/
   * cursor) by their banner text. Defaults to a real `capturePane` call;
   * tests inject a stub so they don't need a tmux server.
   */
  paneSample?: (name: string) => string;
  getAgentCommsSession: (name: string) => SessionRow | null;
}

export type ResolvedTarget =
  | { route: "tmux-paste"; tmuxName: string; adapter: AgentPasteAdapter; tomoji: TomojiSessionEntry }
  | { route: "cli-resume"; agentCommsRow: SessionRow }
  | { route: "ephemeral"; agent: string }
  | { route: "none" };

// Decide how to route a `send --name <name>` / `continue-session --name <name>` call.
//
// Order of preference:
//   1. tmux-paste — tomoji-sessions has the name AND tmux session is live AND
//      the pane command matches a registered AgentPasteAdapter (claude today;
//      codex/openclaw/cursor as their adapters land). Pastes into the live
//      REPL; no second process.
//   2. cli-resume — agent-comms state.db has an active session row. Use today's
//      `<agent> --resume <id>` flow against the dormant conversation.
//   3. ephemeral — caller supplied --agent. Spawn a fresh ephemeral process.
//   4. none — caller supplied no --agent and no live/dormant session matches.
export function resolveTarget(
  name: string,
  opts: { agent: string | undefined },
  deps: ResolverDeps,
): ResolvedTarget {
  const tomoji = deps.lookupTomoji(name);
  if (tomoji && deps.hasTmuxSession(name)) {
    // Capture the pane once so adapters can disambiguate by banner text.
    // Failure (e.g. pane just died) is not fatal — fall through to cli-resume.
    let sample = "";
    try {
      const sampler = deps.paneSample ?? ((n: string) => capturePane(n));
      sample = sampler(name);
    } catch {
      sample = "";
    }
    const adapter = pickAdapter(deps.paneCommand(name), sample);
    if (adapter) {
      return { route: "tmux-paste", tmuxName: name, adapter, tomoji };
    }
    // live tmux session but no adapter matched — fall through to cli-resume or ephemeral
  }

  const ac = deps.getAgentCommsSession(name);
  if (ac && ac.state === "active") {
    return { route: "cli-resume", agentCommsRow: ac };
  }

  if (opts.agent) return { route: "ephemeral", agent: opts.agent };
  return { route: "none" };
}
