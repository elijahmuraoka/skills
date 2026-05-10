import { existsSync, readFileSync } from "fs";
import { join } from "path";
import type { AdoptCandidate } from "./openclaw.js";

function home(): string {
  return process.env.HOME ?? "";
}

/**
 * Codex CLI maintains an index of all sessions at ~/.codex/session_index.jsonl.
 * Each line looks like:
 *   {"id":"019cd91a-...","thread_name":"fix-openclaw","updated_at":"2026-03-11T16:16:43.406132Z"}
 *
 * `id` is the resumable session id (passed to `codex resume <id>`).
 * `thread_name` is a user-friendly label.
 * `updated_at` is ISO 8601.
 *
 * Session content lives at ~/.codex/sessions/<year>/<month>/<day>/rollout-*.jsonl
 * but we don't need it for adoption — the index has everything resumable.
 */
interface CodexIndexEntry {
  id?: unknown;
  thread_name?: unknown;
  updated_at?: unknown;
}

function indexPath(): string {
  return join(home(), ".codex", "session_index.jsonl");
}

function slug(s: string, maxLen = 30): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, maxLen);
}

function makeName(threadName: string | null, sessionId: string, takenNames: Set<string>): string {
  const base = `cx-${threadName ? slug(threadName, 30) : sessionId.slice(0, 8)}`;
  if (!takenNames.has(base)) return base;
  return `${base}-${sessionId.slice(0, 8)}`;
}

export function discoverCodexSessions(opts: { takenNames?: Set<string> } = {}): AdoptCandidate[] {
  const path = indexPath();
  if (!existsSync(path)) return [];

  let raw: string;
  try { raw = readFileSync(path, "utf8"); } catch { return []; }

  const taken = opts.takenNames ?? new Set<string>();
  const out: AdoptCandidate[] = [];
  const seenSessionIds = new Set<string>();

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: CodexIndexEntry;
    try { entry = JSON.parse(trimmed) as CodexIndexEntry; } catch { continue; }

    const sessionId = typeof entry.id === "string" ? entry.id : null;
    if (!sessionId) continue;
    if (seenSessionIds.has(sessionId)) continue;
    seenSessionIds.add(sessionId);

    const threadName = typeof entry.thread_name === "string" ? entry.thread_name : null;

    let updatedAtMs: number;
    if (typeof entry.updated_at === "string") {
      const parsed = Date.parse(entry.updated_at);
      updatedAtMs = Number.isFinite(parsed) ? parsed : Date.now();
    } else {
      updatedAtMs = Date.now();
    }

    const candidateName = makeName(threadName, sessionId, taken);
    taken.add(candidateName);

    out.push({
      name: candidateName,
      session_id: sessionId,
      last_used_at: updatedAtMs,
      label: threadName,
      routing_key: `codex:session:${sessionId}`,
    });
  }

  out.sort((a, b) => b.last_used_at - a.last_used_at);
  return out;
}
