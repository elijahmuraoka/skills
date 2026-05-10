import { _registerAdapter } from "./registry.ts";
import type { AgentPasteAdapter } from "./types.ts";

// Detect Codex CLI REPLs in tmux panes.
//
// `#{pane_current_command}` reports either:
//   - "codex" (some builds; literal binary name)
//   - "node" (most builds re-exec under node, sharing the command string with
//     openclaw/cursor and other node-based REPLs)
//
// When the command is `node`, disambiguate by matching codex's capture-pane
// banner (`OpenAI Codex (v0.128.0)` etc.) — see probe-findings.md.
const CODEX_BANNER = /OpenAI Codex \(v[\d.]+\)/;

function isCodex(cmd: string | null, captureSample: string): boolean {
  if (!cmd) return false;
  if (cmd === "codex") return true;
  if (cmd === "node" && CODEX_BANNER.test(captureSample)) return true;
  return false;
}

// Strip Codex's input-box echo. Codex renders the pasted message as
// `› <message>` on the line where it was entered. Drop everything up to and
// including the first line containing the literal message text; the
// remainder is the model response (often prefixed `• `).
function stripCodexEcho(newLines: string[], message: string): string[] {
  const trimmed = message.trim();
  const echoIdx = newLines.findIndex(
    (l) => l.includes(trimmed) || l.trim() === trimmed,
  );
  return echoIdx === -1 ? newLines : newLines.slice(echoIdx + 1);
}

export const codexAdapter: AgentPasteAdapter = {
  name: "codex",
  detect: isCodex,
  // Codex shows `›` (U+203A) as the prompt at line-start when idle, and the
  // model footer `gpt-5.5 high · ~` is also a stable idle marker. The footer
  // is more reliable because it doesn't shift when the user types.
  readyMarker: /(?:^›\s|gpt-\d+\.\d+ high · )/m,
  // Codex streams thinking output that pauses briefly mid-response, so a
  // longer settle window than Claude's default (3000ms) is needed to avoid
  // truncating on intra-response pauses.
  doneStableMs: 5000,
  stripEcho: stripCodexEcho,
};

_registerAdapter(codexAdapter);
