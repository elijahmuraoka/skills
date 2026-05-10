import { _registerAdapter } from "./registry.ts";
import type { AgentPasteAdapter } from "./types.ts";

// Detect Claude Code REPLs in tmux panes.
//
// `#{pane_current_command}` reports either:
//   - "claude" (older builds; binary name as-is)
//   - a version string like "2.1.121" (newer builds — Claude re-execs itself
//     under its versioned binary path /Users/.../share/claude/versions/<v>)
//
// `_captureSample` is unused: claude's literal binary name plus the
// version-string regex are specific enough on their own. Other adapters use
// the capture sample to disambiguate `node` re-exec collisions.
function isClaude(cmd: string | null, _captureSample: string): boolean {
  if (!cmd) return false;
  if (cmd === "claude") return true;
  return /^\d+\.\d+(?:\.\d+)?$/.test(cmd);
}

// Strip Claude's input-box echo. Claude renders the pasted message inside
// its prompt input box; the line containing the literal message text is the
// echo. Drop everything up to and including that line; the remainder is the
// model response.
function stripClaudeEcho(newLines: string[], message: string): string[] {
  const trimmed = message.trim();
  const echoIdx = newLines.findIndex(
    (l) => l.includes(trimmed) || l.trim() === trimmed,
  );
  return echoIdx === -1 ? newLines : newLines.slice(echoIdx + 1);
}

export const claudeAdapter: AgentPasteAdapter = {
  name: "claude",
  detect: isClaude,
  // Claude shows `❯` as the cursor when idle (no trailing space — tmux
  // capture-pane strips trailing whitespace, so `❯ ` with a space would
  // never match). The footer "auto mode on" is also a stable idle-state
  // marker and slightly more reliable because it's written directly even
  // when no prompt cursor is rendered.
  readyMarker: /(?:❯|auto mode on)/,
  doneStableMs: 3000,
  stripEcho: stripClaudeEcho,
};

_registerAdapter(claudeAdapter);
