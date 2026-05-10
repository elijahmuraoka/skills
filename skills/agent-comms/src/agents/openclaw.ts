import { _registerAdapter } from "./registry.ts";
import type { AgentPasteAdapter } from "./types.ts";

// Detect OpenClaw REPLs in tmux panes.
//
// `#{pane_current_command}` reports either:
//   - "openclaw" (some builds; literal binary name)
//   - "node" (most builds re-exec under node, sharing the command string with
//     codex/cursor and other node-based REPLs)
//
// When the command is `node`, disambiguate by matching openclaw's banner
// (`🦞 OpenClaw 1.2`) or its idle footer (`local ready |`) in the
// capture-pane sample — see probe-findings.md.
const OPENCLAW_BANNER = /🦞 OpenClaw \d+\.\d+/;
const OPENCLAW_FOOTER = /local ready \|/;

function isOpenClaw(cmd: string | null, captureSample: string): boolean {
  if (!cmd) return false;
  if (cmd === "openclaw") return true;
  if (cmd === "node" && (OPENCLAW_BANNER.test(captureSample) || OPENCLAW_FOOTER.test(captureSample))) {
    return true;
  }
  return false;
}

// Strip OpenClaw's echo. OpenClaw renders the pasted message on its own
// line below the input footer (no prompt prefix). Drop everything up to and
// including the first line containing the literal message text; the
// remainder is the response.
function stripOpenClawEcho(newLines: string[], message: string): string[] {
  const trimmed = message.trim();
  const echoIdx = newLines.findIndex(
    (l) => l.includes(trimmed) || l.trim() === trimmed,
  );
  return echoIdx === -1 ? newLines : newLines.slice(echoIdx + 1);
}

export const openclawAdapter: AgentPasteAdapter = {
  name: "openclaw",
  detect: isOpenClaw,
  // OpenClaw's TUI footer reports `local ready | idle` when ready to accept
  // input; other states (`busy`, `error`) indicate not-ready.
  readyMarker: /local ready \| idle/,
  // Long settle: OpenClaw routes through its provider chain with thinking,
  // and the status footer re-renders periodically — `local ready | idle`
  // can flicker mid-stream. 8s is the empirically-tuned threshold from probes.
  doneStableMs: 8000,
  stripEcho: stripOpenClawEcho,
};

_registerAdapter(openclawAdapter);
