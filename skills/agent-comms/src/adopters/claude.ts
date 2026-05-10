import { existsSync, readdirSync, statSync, readFileSync } from "fs";
import { join } from "path";
import type { AdoptCandidate } from "./openclaw.js";

function home(): string {
  return process.env.HOME ?? "";
}

/**
 * Claude Code stores adoption-relevant state in two places, both of which
 * we walk and union:
 *
 * 1. `~/.claude/projects/<project-slug>/<sessionId>.jsonl`
 *    - The conversation log. <project-slug> is the cwd with `/` → `-`.
 *    - <sessionId> is the resumable handle (`claude --resume <sessionId>`).
 *    - Covers ALL conversations (live + historical), but only has
 *      auto-derived labels (sliced from the first user message).
 *
 * 2. `~/.claude/sessions/<pid>.json`
 *    - Per-process state for live or recent Claude processes. Each file:
 *      `{pid, sessionId, cwd, name, startedAt, updatedAt, ...}`
 *    - The `name` field is Claude's auto-generated friendly slug
 *      (e.g. "big-city-diner") — much better than slicing user text.
 *    - sessionId in this file IS resumable (it points at the matching
 *      .jsonl in projects/<cwd-slug>/). Verified empirically.
 *    - Files for dead processes are kept (Claude doesn't GC immediately).
 *
 * Strategy: walk sessions/ first to capture friendly names, then walk
 * projects/ for any sessionId not already seen. Dedupe by sessionId so
 * the same session never produces two candidates.
 */

interface ClaudeSession {
  sessionId: string;
  projectSlug: string;
  firstUserText: string | null;
  mtimeMs: number;
}

function projectsDir(): string {
  return join(home(), ".claude", "projects");
}

function sessionsDir(): string {
  return join(home(), ".claude", "sessions");
}

interface ClaudeSessionsEntry {
  sessionId: string;
  cwd: string;
  friendlyName: string | null;
  updatedAt: number;
}

/**
 * Walk `~/.claude/sessions/<pid>.json` and return one entry per unique
 * sessionId. Each entry includes the friendly `name` field (when present)
 * which becomes the adopter label, and the `cwd` (authoritative for resume).
 */
function readSessionsDir(): ClaudeSessionsEntry[] {
  const dir = sessionsDir();
  if (!existsSync(dir)) return [];
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return []; }

  const out: ClaudeSessionsEntry[] = [];
  const seen = new Set<string>();
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const path = join(dir, name);
    let parsed: any;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch { continue; }
    const sessionId = typeof parsed?.sessionId === "string" ? parsed.sessionId : null;
    const cwd = typeof parsed?.cwd === "string" ? parsed.cwd : null;
    if (!sessionId || !cwd) continue;
    if (seen.has(sessionId)) continue;
    seen.add(sessionId);
    let updatedAt: number;
    if (typeof parsed.updatedAt === "number") updatedAt = parsed.updatedAt;
    else if (typeof parsed.startedAt === "number") updatedAt = parsed.startedAt;
    else { try { updatedAt = statSync(path).mtimeMs; } catch { updatedAt = Date.now(); } }
    const friendlyName = typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : null;
    out.push({ sessionId, cwd, friendlyName, updatedAt });
  }
  return out;
}

function slug(s: string, maxLen = 30): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, maxLen);
}

/**
 * Convert a Claude project slug like "-Users-alice-repos-myproject" into a
 * human-friendly label like "myproject" (last 1-2 meaningful segments).
 *
 * Skip-list is built dynamically from the current user's home directory
 * basename + common filesystem root segments — not hardcoded to a specific
 * username, so it works for any teammate.
 */
function deriveProjectLabel(projectSlug: string): string {
  const parts = projectSlug.split("-").filter(Boolean);
  // Build skip-list dynamically: actual home-dir basename + common roots.
  // Also skip path segments that are typically tooling/workspace markers.
  const homeBasename = home().split("/").filter(Boolean).pop()?.toLowerCase() ?? "";
  const skip = new Set([
    "users", "home",                                // top-level mount
    homeBasename,                                   // current user's username
    "config", "tmp", "var",                         // OS dirs
    "repos", "workspace", "workspaces", "worktrees", // common dev roots
  ].filter(Boolean));
  const meaningful = parts.filter((p) => !skip.has(p.toLowerCase()));
  if (meaningful.length === 0) return projectSlug.replace(/^-+/, "").slice(0, 20);
  // Use the last 1-2 meaningful segments
  return meaningful.slice(-2).join("-");
}

interface TranscriptMeta {
  firstUserText: string | null;
  cwd: string | null;
}

/**
 * Read the head of a Claude transcript and extract:
 *   - the first user message (for naming)
 *   - the cwd field (Claude embeds the actual cwd in many event types,
 *     which is the authoritative source — slug-decoding is ambiguous when
 *     directory names contain literal hyphens or dots).
 */
function readTranscriptMeta(path: string): TranscriptMeta {
  let firstUserText: string | null = null;
  let cwd: string | null = null;
  try {
    const fd = require("fs").openSync(path, "r");
    // Larger buffer because cwd often appears later than first user message
    const buf = Buffer.alloc(64 * 1024);
    const bytes = require("fs").readSync(fd, buf, 0, buf.length, 0);
    require("fs").closeSync(fd);
    const text = buf.subarray(0, bytes).toString("utf8");

    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed;
      try { parsed = JSON.parse(trimmed); } catch { continue; }

      // Capture cwd whenever we see it (some event types include it directly)
      if (cwd === null && typeof parsed.cwd === "string") {
        cwd = parsed.cwd;
      }

      // First user message
      if (firstUserText === null) {
        const msg = parsed.message ?? parsed;
        if (msg?.role === "user") {
          const content = msg.content ?? msg.text ?? null;
          if (typeof content === "string") firstUserText = content.slice(0, 200);
          else if (Array.isArray(content)) {
            for (const c of content) {
              if (typeof c === "string") { firstUserText = c.slice(0, 200); break; }
              if (c?.type === "text" && typeof c.text === "string") {
                firstUserText = c.text.slice(0, 200);
                break;
              }
            }
          }
        }
      }

      if (cwd !== null && firstUserText !== null) break;
    }
  } catch { /* file vanished or unreadable */ }
  return { firstUserText, cwd };
}

function makeName(projectLabel: string | null, firstText: string | null, sessionId: string, takenNames: Set<string>): string {
  let baseRaw: string;
  if (firstText) {
    // Try to make a name from the first user message
    baseRaw = slug(firstText, 25);
    if (!baseRaw) baseRaw = projectLabel ? slug(projectLabel, 20) : sessionId.slice(0, 8);
  } else if (projectLabel) {
    baseRaw = slug(projectLabel, 20);
  } else {
    baseRaw = sessionId.slice(0, 8);
  }
  if (!baseRaw) baseRaw = sessionId.slice(0, 8);

  const base = `cc-${baseRaw}`;
  if (!takenNames.has(base)) return base;
  return `${base}-${sessionId.slice(0, 8)}`;
}

export function discoverClaudeSessions(opts: { takenNames?: Set<string>; maxSessions?: number } = {}): AdoptCandidate[] {
  const taken = opts.takenNames ?? new Set<string>();
  const out: AdoptCandidate[] = [];
  const seenSessionIds = new Set<string>();

  // Pass 1: walk ~/.claude/sessions/<pid>.json. These have Claude's
  // auto-generated friendly names ("big-city-diner") — strictly better
  // than slicing the first user message. Note: sessions/<pid>.json
  // sessionIds DO map to ~/.claude/projects/<cwd-slug>/<sessionId>.jsonl
  // (verified), so they're resumable.
  const sessionsEntries = readSessionsDir();
  sessionsEntries.sort((a, b) => b.updatedAt - a.updatedAt);
  for (const e of sessionsEntries) {
    if (seenSessionIds.has(e.sessionId)) continue;
    seenSessionIds.add(e.sessionId);

    // Use friendly name when present; fall back to short sessionId.
    const baseRaw = e.friendlyName ? slug(e.friendlyName, 30) : e.sessionId.slice(0, 8);
    const base = `cc-${baseRaw || e.sessionId.slice(0, 8)}`;
    const candidateName = taken.has(base) ? `${base}-${e.sessionId.slice(0, 8)}` : base;
    taken.add(candidateName);

    // Resume needs the project-slug-form path so locateClaudeTranscript
    // (in primitives/read_transcript.ts) and resume routing both work.
    // Find the matching .jsonl in projects/ to derive the project slug.
    let projectSlug: string | null = null;
    const projRoot = projectsDir();
    if (existsSync(projRoot)) {
      try {
        for (const slug of readdirSync(projRoot)) {
          const p = join(projRoot, slug, `${e.sessionId}.jsonl`);
          if (existsSync(p)) { projectSlug = slug; break; }
        }
      } catch { /* ignore */ }
    }

    out.push({
      name: candidateName,
      session_id: e.sessionId,
      last_used_at: e.updatedAt,
      label: e.friendlyName,
      routing_key: projectSlug
        ? `claude:project:${projectSlug}:session:${e.sessionId}`
        : `claude:session:${e.sessionId}`,
      cwd: e.cwd,
    });
  }

  // Pass 2: walk ~/.claude/projects/<slug>/<sessionId>.jsonl for sessions
  // we didn't already capture from sessions/<pid>.json. Catches older /
  // post-process-exit sessions that Claude has GC'd from sessions/.
  const root = projectsDir();
  if (existsSync(root)) {
    let projectSlugs: string[];
    try { projectSlugs = readdirSync(root); } catch { projectSlugs = []; }

    const candidates: ClaudeSession[] = [];
    for (const projectSlug of projectSlugs) {
      const projectDir = join(root, projectSlug);
      let entries: string[];
      try {
        const stat = statSync(projectDir);
        if (!stat.isDirectory()) continue;
        entries = readdirSync(projectDir);
      } catch { continue; }

      for (const entry of entries) {
        if (!entry.endsWith(".jsonl")) continue;
        const sessionId = entry.slice(0, -6);  // strip .jsonl
        if (!sessionId.match(/^[a-f0-9-]{20,}$/i)) continue;  // UUID-ish
        if (seenSessionIds.has(sessionId)) continue;
        seenSessionIds.add(sessionId);

        const filePath = join(projectDir, entry);
        let mtimeMs: number;
        try { mtimeMs = statSync(filePath).mtimeMs; } catch { continue; }

        candidates.push({ sessionId, projectSlug, firstUserText: null, mtimeMs });
      }
    }

    // Sort by recency desc, optionally cap (the cap applies to the
    // post-pass-1 set so the recency budget isn't dominated by old files).
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const cap = opts.maxSessions ?? 100;
    const trimmed = candidates.slice(0, Math.max(0, cap - out.length));

    for (const c of trimmed) {
      const meta = readTranscriptMeta(join(root, c.projectSlug, c.sessionId + ".jsonl"));
      c.firstUserText = meta.firstUserText;

      const projectLabel = deriveProjectLabel(c.projectSlug);
      const candidateName = makeName(projectLabel, c.firstUserText, c.sessionId, taken);
      taken.add(candidateName);

      // Claude's --resume is cwd-scoped. Skip if we can't determine cwd.
      if (!meta.cwd) continue;

      out.push({
        name: candidateName,
        session_id: c.sessionId,
        last_used_at: c.mtimeMs,
        label: c.firstUserText ?? projectLabel,
        routing_key: `claude:project:${c.projectSlug}:session:${c.sessionId}`,
        cwd: meta.cwd,
      });
    }
  }

  // Final sort: most recent first (mixing both passes).
  out.sort((a, b) => b.last_used_at - a.last_used_at);
  return out;
}
