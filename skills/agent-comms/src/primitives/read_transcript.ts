import { existsSync, readFileSync, readdirSync, statSync, openSync, readSync, closeSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import { getSession } from "../state.js";
import { makeError, exitCodeFor } from "../errors.js";
import type { PrimitiveResult } from "../types.js";

interface TranscriptTurn {
  role: string;
  text: string;
  timestamp: string | null;
}

interface ReadTranscriptArgs {
  name: string;
  tail?: number;
}

const DEFAULT_TAIL = 10;
const MAX_TEXT_CHARS = 10000;
// Cap for whole-file reads. Codex rollouts on long sessions can hit 50MB+,
// and `readFileSync` + split-into-line-array easily 5x that in V8 string
// memory. For files past this size we read only the trailing window —
// callers asked for the tail anyway.
const MAX_WHOLE_FILE_BYTES = 16 * 1024 * 1024;
const TAIL_WINDOW_BYTES = 8 * 1024 * 1024;

function home(): string {
  return process.env.HOME ?? homedir();
}

/**
 * Pull a turn out of an event of unknown shape. Returns null if the event
 * isn't a recognized user/assistant message turn.
 *
 * Recognizes three transcript shapes:
 *   - OpenClaw / Claude: {message: {role, content}, timestamp}
 *   - Codex rollout: {type: "response_item", payload: {type: "message", role, content}, timestamp}
 *   - Bare: {role, content} (rare, defensive fallback)
 */
function extractTurn(event: unknown): TranscriptTurn | null {
  if (!event || typeof event !== "object") return null;
  const e = event as Record<string, unknown>;

  // Codex rollout files wrap messages: only {type: "response_item", payload: {type: "message", ...}}
  // events are turns; everything else (event_msg, session_meta, turn_context, etc.) is metadata.
  if (e.type === "response_item" && e.payload && typeof e.payload === "object") {
    const payload = e.payload as Record<string, unknown>;
    if (payload.type !== "message") return null;
    const msg = payload;
    const role = typeof msg.role === "string" ? msg.role : null;
    if (role !== "user" && role !== "assistant") return null;
    return extractTextFromMessage(msg, e, role);
  }

  // OpenClaw / Claude shape, or bare {role, content}
  const msg = (e.message as Record<string, unknown> | undefined) ?? e;
  const role = typeof msg?.role === "string" ? msg.role : null;
  if (role !== "user" && role !== "assistant") return null;
  return extractTextFromMessage(msg, e, role);
}

function extractTextFromMessage(
  msg: Record<string, unknown>,
  event: Record<string, unknown>,
  role: string,
): TranscriptTurn | null {
  let text = "";
  const content = msg?.content;
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    // Join multi-part content with newlines so distinct text parts stay
    // visually distinct (Claude's `[{type:"text",text:"foo"},{type:"text",text:"bar"}]`
    // becomes "foo\nbar", not "foobar").
    const parts: string[] = [];
    for (const c of content) {
      if (typeof c === "string") { parts.push(c); }
      else if (c && typeof c === "object" && "text" in c && typeof (c as Record<string, unknown>).text === "string") {
        parts.push((c as Record<string, unknown>).text as string);
      }
    }
    text = parts.join("\n");
  } else if (typeof msg?.text === "string") {
    text = msg.text as string;
  }
  if (!text) return null;
  if (text.length > MAX_TEXT_CHARS) text = text.slice(0, MAX_TEXT_CHARS) + "…[truncated]";

  const timestamp = typeof event.timestamp === "string" ? event.timestamp : null;
  return { role, text, timestamp };
}

/**
 * Parse the openclaw agent slug from a routing_key. Routing keys all start
 * `agent:<slug>:...` (see adopters/openclaw.ts), so the second segment is
 * the slug. Returns null if the routing key is missing or doesn't match —
 * caller falls back to "main".
 */
function parseOpenclawAgentSlug(routingKey: string | null): string | null {
  if (!routingKey) return null;
  const m = routingKey.match(/^agent:([a-zA-Z0-9_-]+):/);
  return m ? m[1] : null;
}

function locateOpenclawTranscript(sessionId: string, routingKey: string | null): string | null {
  const openclawAgent = parseOpenclawAgentSlug(routingKey) ?? "main";
  const sessionsDir = join(home(), ".openclaw", "agents", openclawAgent, "sessions");
  // Topic-routed: <sid>-topic-<tid>.jsonl
  if (routingKey) {
    const tg = routingKey.match(/topic:(\d+)$/);
    if (tg) {
      const path = join(sessionsDir, `${sessionId}-topic-${tg[1]}.jsonl`);
      if (existsSync(path)) return path;
    }
  }
  // Plain session: <sid>.jsonl
  const plain = join(sessionsDir, `${sessionId}.jsonl`);
  if (existsSync(plain)) return plain;
  // Last resort: scan dir for any file starting with sessionId
  if (existsSync(sessionsDir)) {
    for (const entry of readdirSync(sessionsDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (entry.name.startsWith(sessionId) && entry.name.endsWith(".jsonl")) {
        return join(sessionsDir, entry.name);
      }
    }
  }
  return null;
}

function locateClaudeTranscript(sessionId: string, routingKey: string | null): string | null {
  if (routingKey) {
    const m = routingKey.match(/^claude:project:([^:]+):session:/);
    if (m) {
      const path = join(home(), ".claude", "projects", m[1], `${sessionId}.jsonl`);
      if (existsSync(path)) return path;
    }
  }
  // Fallback: scan all project dirs
  const projectsRoot = join(home(), ".claude", "projects");
  if (!existsSync(projectsRoot)) return null;
  try {
    for (const project of readdirSync(projectsRoot)) {
      const path = join(projectsRoot, project, `${sessionId}.jsonl`);
      if (existsSync(path)) return path;
    }
  } catch { /* ignore */ }
  return null;
}

function locateCodexTranscript(sessionId: string): string | null {
  // ~/.codex/sessions/<year>/<month>/<day>/rollout-*-<sid>.jsonl
  const root = join(home(), ".codex", "sessions");
  if (!existsSync(root)) return null;
  try {
    for (const yearEntry of readdirSync(root, { withFileTypes: true })) {
      if (!yearEntry.isDirectory()) continue;
      const yearDir = join(root, yearEntry.name);
      for (const monthEntry of readdirSync(yearDir, { withFileTypes: true })) {
        if (!monthEntry.isDirectory()) continue;
        const monthDir = join(yearDir, monthEntry.name);
        for (const dayEntry of readdirSync(monthDir, { withFileTypes: true })) {
          if (!dayEntry.isDirectory()) continue;
          const dayDir = join(monthDir, dayEntry.name);
          for (const fileEntry of readdirSync(dayDir, { withFileTypes: true })) {
            if (!fileEntry.isFile()) continue;
            if (fileEntry.name.endsWith(`-${sessionId}.jsonl`)) {
              return join(dayDir, fileEntry.name);
            }
          }
        }
      }
    }
  } catch { /* ignore — walk failure means the file isn't here */ }
  return null;
}

function locateTranscriptForRow(agent: string, sessionId: string, metadataJson: string | null): string | null {
  let routingKey: string | null = null;
  try {
    const m = metadataJson ? JSON.parse(metadataJson) : {};
    routingKey = typeof m?.routing_key === "string" ? m.routing_key : null;
  } catch { /* ignore */ }

  if (agent === "openclaw") return locateOpenclawTranscript(sessionId, routingKey);
  if (agent === "claude") return locateClaudeTranscript(sessionId, routingKey);
  if (agent === "codex") return locateCodexTranscript(sessionId);
  // cursor is short-circuited in handleReadTranscript with TRANSCRIPT_UNSUPPORTED_AGENT
  // before reaching this function. Any other unknown agent falls through to
  // null → TRANSCRIPT_NOT_AVAILABLE.
  return null;
}

export async function handleReadTranscript(args: ReadTranscriptArgs): Promise<{ code: number; payload: PrimitiveResult }> {
  const tail = args.tail && args.tail > 0 ? args.tail : DEFAULT_TAIL;

  const row = getSession(args.name);
  if (!row) {
    const err = makeError("SESSION_NOT_FOUND", { message: `No active session '${args.name}'` });
    return { code: exitCodeFor(err.code), payload: { primitive: "read-transcript", status: "error", result: null, error: err } };
  }

  if (row.agent === "cursor") {
    // Cursor stores conversations in ~/.cursor/chats/<workspaceId>/<sessionId>/store.db
    // as a Merkle-DAG-style content-addressed blob graph (`meta` table holds a
    // single hex-encoded JSON pointer; `blobs` holds SHA256-keyed binary
    // protobuf payloads). The format is undocumented and reverse-engineering
    // it would take 4-6 hours for a feature whose core value (browse last N
    // turns) is already covered by `cursor-agent --resume`. Stub returns a
    // distinct error code so callers can branch on "unsupported" vs "missing".
    const err = makeError("TRANSCRIPT_UNSUPPORTED_AGENT", {
      message:
        "Cursor stores conversations in an undocumented binary format at " +
        "~/.cursor/chats/<workspaceId>/<sessionId>/store.db (Merkle-DAG-style " +
        "content-addressed blob storage). Use `cursor-agent --resume` for an " +
        "interactive session picker, or attach to the live tmux session if one exists.",
      remediation: "cursor-agent --resume",
    });
    return { code: exitCodeFor(err.code), payload: { primitive: "read-transcript", status: "error", result: null, error: err } };
  }

  const path = locateTranscriptForRow(row.agent, row.session_id, row.metadata_json);
  if (!path) {
    const err = makeError("TRANSCRIPT_NOT_AVAILABLE", {
      message: `No transcript file found for session '${args.name}' (agent=${row.agent}, session_id=${row.session_id})`,
    });
    return { code: exitCodeFor(err.code), payload: { primitive: "read-transcript", status: "error", result: null, error: err } };
  }

  let raw: string;
  try {
    const size = statSync(path).size;
    if (size <= MAX_WHOLE_FILE_BYTES) {
      raw = readFileSync(path, "utf8");
    } else {
      // Tail-window read: open at end-of-file minus TAIL_WINDOW_BYTES, drop
      // the first (likely partial) line, decode the rest. We lose old turns,
      // but that's strictly better than OOMing the parent on a 200MB rollout.
      const fd = openSync(path, "r");
      try {
        const buf = Buffer.alloc(TAIL_WINDOW_BYTES);
        const offset = size - TAIL_WINDOW_BYTES;
        const bytesRead = readSync(fd, buf, 0, TAIL_WINDOW_BYTES, offset);
        const slice = buf.subarray(0, bytesRead).toString("utf8");
        const firstNl = slice.indexOf("\n");
        raw = firstNl >= 0 ? slice.slice(firstNl + 1) : slice;
      } finally {
        closeSync(fd);
      }
    }
  } catch (e) {
    const err = makeError("TRANSCRIPT_NOT_AVAILABLE", { message: `Failed to read ${path}: ${(e as Error).message}` });
    return { code: exitCodeFor(err.code), payload: { primitive: "read-transcript", status: "error", result: null, error: err } };
  }

  const turns: TranscriptTurn[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event: unknown;
    try { event = JSON.parse(trimmed); } catch { continue; }
    const turn = extractTurn(event);
    if (turn) turns.push(turn);
  }

  const tailed = turns.slice(-tail);

  return {
    code: 0,
    payload: {
      primitive: "read-transcript",
      status: "ok",
      result: {
        name: args.name,
        agent: row.agent,
        session_id: row.session_id,
        transcript_path: path,
        count: tailed.length,
        total_turns_found: turns.length,
        turns: tailed,
      },
      error: null,
    },
  };
}
