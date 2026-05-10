import { readFileSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface TomojiSessionEntry {
  name: string;
  repo: string | null;
  task: string;
  host: string;
  created_at: string;
  cmd: string | null;
  tmux_session_id: string | null;
}

export interface TomojiSessionsRegistry {
  version: number;
  hostname: string;
  sessions: Record<string, TomojiSessionEntry>;
}

function registryPath(): string {
  return join(process.env.HOME ?? homedir(), ".tomoji", "sessions.json");
}

// Read ~/.tomoji/sessions.json (the registry owned by skills/sessions).
// Returns null on any failure — missing file, malformed JSON, oversized blob.
// Never throws. Callers fall back to other routes (cli-resume / ephemeral).
//
// We deliberately do NOT enforce the hostname check that skills/sessions does,
// because agent-comms is purely reading; if the user copied sessions.json
// across hosts and the entry doesn't match a live tmux session, the resolver
// will simply miss and fall through.
export function loadTomojiSessions(): TomojiSessionsRegistry | null {
  const path = registryPath();
  if (!existsSync(path)) return null;
  try {
    if (statSync(path).size > 10 * 1024 * 1024) return null;
    const raw = readFileSync(path, "utf8");
    const parsed = JSON.parse(raw) as TomojiSessionsRegistry;
    if (!parsed || typeof parsed !== "object" || !parsed.sessions || typeof parsed.sessions !== "object") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function lookupTomojiSession(name: string): TomojiSessionEntry | null {
  const reg = loadTomojiSessions();
  if (!reg) return null;
  return reg.sessions[name] ?? null;
}
