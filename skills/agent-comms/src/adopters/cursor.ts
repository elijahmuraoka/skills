import { existsSync, readdirSync, statSync } from "fs";
import { join } from "path";
import { Database } from "bun:sqlite";
import type { AdoptCandidate } from "./openclaw.js";

function home(): string {
  return process.env.HOME ?? "";
}

/**
 * Cursor stores chats at ~/.cursor/chats/<workspaceHash>/<chatId>/store.db.
 * Each chat is a SQLite file; we open it read-only with bun:sqlite to extract
 * a friendly label (chat title or first user message). On any failure (corrupt
 * db, unknown schema, locked file) we fall back to the chatId-only naming.
 */

function chatsRoot(): string {
  return join(home(), ".cursor", "chats");
}

/**
 * Read cursor's per-chat store.db and extract the chat name.
 *
 * Real cursor schema (verified 2026-04-28 against cursor 2026.04.17-787b533):
 *   - meta(key TEXT PRIMARY KEY, value TEXT) — single row, key='0', value
 *     is HEX-encoded UTF-8 JSON: {agentId, latestRootBlobId, name, mode,
 *     isRunEverything, createdAt}.
 *   - blobs(id TEXT PRIMARY KEY, data BLOB) — content-addressed binary
 *     protobuf, opaque to us.
 *
 * Cursor's default chat name is "New Agent" — we treat that as no-name so
 * the adopter falls back to the chatId-based base name. Only user-renamed
 * chats produce a friendly label.
 *
 * Returns null on any failure (corrupt db, unknown schema, locked file,
 * default name). Read-only access — never writes.
 */
const CURSOR_DEFAULT_NAME = "New Agent";

function readCursorLabelFromStoreDb(storeDbPath: string): string | null {
  let db: Database | null = null;
  try {
    db = new Database(storeDbPath, { readonly: true });
    const row = db.query("SELECT value FROM meta WHERE key='0' LIMIT 1").get() as { value?: unknown } | null;
    if (!row || typeof row.value !== "string") return null;

    // Validate hex strictly before decoding. Buffer.from(hex, "hex") is
    // permissive — it stops at the first invalid char and produces a
    // truncated buffer instead of throwing, which can manufacture garbage
    // labels from corrupt or schema-changed values.
    const v = row.value;
    if (v.length === 0 || v.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(v)) return null;

    let json: Record<string, unknown>;
    try {
      const decoded = Buffer.from(v, "hex").toString("utf8");
      json = JSON.parse(decoded);
    } catch {
      return null;
    }

    const name = typeof json.name === "string" ? json.name.trim() : "";
    if (!name || name === CURSOR_DEFAULT_NAME) return null;
    return name.slice(0, 50);
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

function makeName(chatId: string, takenNames: Set<string>): string {
  const base = `cs-${chatId.slice(0, 8)}`;
  if (!takenNames.has(base)) return base;
  // Suffix: skip leading non-alphanumerics (e.g. UUID hyphen) before slicing.
  const tail = chatId.slice(8).replace(/^[^a-z0-9]+/i, "").slice(0, 8);
  return `${base}-${tail}`;
}

function slug(s: string, maxLen = 30): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, maxLen);
}

// Asymmetric collision suffix vs makeName: here the base is the label (cs-<slug>),
// so chatId.slice(0,8) works as the per-chat disambiguator. In makeName the base
// is itself <id8>, so its suffix has to come from later in the chatId.
function makeNameFromLabel(label: string, chatId: string, takenNames: Set<string>): string {
  const slugged = slug(label, 30);
  if (!slugged) return makeName(chatId, takenNames); // pure non-alphanumeric label
  const base = `cs-${slugged}`;
  if (!takenNames.has(base)) return base;
  return `${base}-${chatId.slice(0, 8)}`;
}

export function discoverCursorSessions(opts: { takenNames?: Set<string> } = {}): AdoptCandidate[] {
  const root = chatsRoot();
  if (!existsSync(root)) return [];

  let workspaceHashes: string[];
  try { workspaceHashes = readdirSync(root); } catch { return []; }

  const taken = opts.takenNames ?? new Set<string>();
  const out: AdoptCandidate[] = [];
  const seenChatIds = new Set<string>();

  for (const ws of workspaceHashes) {
    const wsDir = join(root, ws);
    let chatIds: string[];
    try {
      const stat = statSync(wsDir);
      if (!stat.isDirectory()) continue;
      chatIds = readdirSync(wsDir);
    } catch { continue; }

    for (const chatId of chatIds) {
      const chatDir = join(wsDir, chatId);
      let stat;
      try { stat = statSync(chatDir); } catch { continue; }
      if (!stat.isDirectory()) continue;
      // Skip if no store.db (not a real cursor chat)
      const storeDbPath = join(chatDir, "store.db");
      if (!existsSync(storeDbPath)) continue;
      if (seenChatIds.has(chatId)) continue;
      seenChatIds.add(chatId);

      const label = readCursorLabelFromStoreDb(storeDbPath);
      const candidateName = label ? makeNameFromLabel(label, chatId, taken) : makeName(chatId, taken);
      taken.add(candidateName);

      out.push({
        name: candidateName,
        session_id: chatId,
        last_used_at: stat.mtimeMs,
        label,
        routing_key: `cursor:workspace:${ws}:chat:${chatId}`,
      });
    }
  }

  out.sort((a, b) => b.last_used_at - a.last_used_at);
  return out;
}
