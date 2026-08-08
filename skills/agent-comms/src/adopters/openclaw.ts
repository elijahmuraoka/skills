import { existsSync, readFileSync, openSync, readSync, closeSync, readdirSync } from "fs";
import { join } from "path";

// homedir() caches in some Node/Bun versions, so we read $HOME directly to
// honor test overrides via process.env.HOME.
function home(): string {
  return process.env.HOME ?? "";
}

/**
 * OpenClaw stores session state at ~/.openclaw/agents/<agent>/sessions/sessions.json.
 * Format: { "<openclaw-key>": { sessionId, updatedAt, label, ... }, ... }
 *
 * Routing keys we recognize:
 *   - agent:<oa>:main                                       → "oc-main"
 *   - agent:<oa>:telegram:group:<gid>:topic:<tid>           → "oc-tg-<tid>"
 *   - agent:<oa>:slack:channel:<ch>:thread:<ts>             → "oc-slack-<ch>-<ts8>"
 *   - agent:<oa>:cron:<id>                                  → "oc-cron-<id8>" (skipped by default)
 *   - anything else                                          → "oc-<sessionid8>"
 *
 * If a label is present, it's appended for human readability:
 *   "oc-tg-1028-upgrades" (when we can determine the topic name from label)
 */
export interface AdoptCandidate {
  /** What we'll insert as agent-comms `name` (must be unique). */
  name: string;
  /** The agent's native session id (passed to the resume_flag). */
  session_id: string;
  /** ms since epoch of last activity, used as last_used_at. */
  last_used_at: number;
  /** Optional label captured for context (stored in metadata_json). */
  label: string | null;
  /** The original openclaw routing key, for metadata + debugging. */
  routing_key: string;
  /**
   * Optional override cwd for this specific session (in addition to the
   * agent's default cwd). Required for agents whose resume mechanism is
   * cwd-scoped (e.g. Claude resolves `--resume <id>` within the current
   * working directory's project slug; resuming from a different cwd fails
   * with "No conversation found"). When set, the adopter overrides the
   * agent-default cwd with this value at insert time.
   */
  cwd?: string | null;
}

interface OpenclawSessionEntry {
  sessionId?: unknown;
  updatedAt?: unknown;
  label?: unknown;
  archived?: unknown;
}

function sessionsPath(openclawAgent: string): string {
  return join(home(), ".openclaw", "agents", openclawAgent, "sessions", "sessions.json");
}

function slug(s: string, maxLen = 30): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, maxLen);
}

/**
 * Parse a routing key like `agent:main:telegram:group:<gid>:topic:<tid>`
 * into a stable, human-readable base name. Returns null for unrecognized shapes.
 */
function parseRoutingKey(key: string): { kind: string; base: string } | null {
  // agent:<oa>:main
  const main = key.match(/^agent:[^:]+:main$/);
  if (main) return { kind: "main", base: "main" };

  // agent:<oa>:telegram:group:<gid>:topic:<tid>
  const tg = key.match(/^agent:[^:]+:telegram:group:(-?\d+):topic:(\d+)$/);
  if (tg) return { kind: "telegram", base: `tg-${tg[2]}` };

  // agent:<oa>:slack:channel:<ch>:thread:<ts>
  const sl = key.match(/^agent:[^:]+:slack:channel:([A-Z0-9]+):thread:([\d.]+)$/);
  if (sl) {
    const ch = sl[1].toLowerCase().slice(0, 10);
    const ts = sl[2].replace(".", "").slice(0, 10);
    return { kind: "slack", base: `slack-${ch}-${ts}` };
  }

  // agent:<oa>:cron:<id>
  const cron = key.match(/^agent:[^:]+:cron:([a-f0-9-]+)/);
  if (cron) return { kind: "cron", base: `cron-${cron[1].slice(0, 8)}` };

  return null;
}

function isCronEntry(routingKey: string, label: string | null): boolean {
  if (routingKey.match(/^agent:[^:]+:cron:/)) return true;
  if (label && label.startsWith("Cron:")) return true;
  return false;
}

/**
 * For Telegram topic sessions, OpenClaw embeds rich routing metadata in the
 * first user message of the canonical transcript — including a human-readable
 * `topic_name` like "Upgrades", "Personal", "ProjectX". sessions.json itself
 * doesn't carry the topic name, only the numeric topic_id.
 *
 * We do a best-effort read of the first ~64KB of the transcript file looking
 * for `"topic_name": "..."` to enrich the adopted session name. Any failure
 * (file missing, JSON parse error, key absent) returns null silently.
 */
function readTopicNameFromTranscript(openclawAgent: string, sessionId: string, topicId: string): string | null {
  try {
    const dir = join(home(), ".openclaw", "agents", openclawAgent, "sessions");
    const transcriptPath = join(dir, `${sessionId}-topic-${topicId}.jsonl`);
    if (!existsSync(transcriptPath)) return null;
    // Read first 64KB — the topic_name appears in the first user message's
    // metadata block. Note: that block is a JSON-encoded string field of the
    // outer transcript event, so the inner JSON's quotes are backslash-escaped
    // (e.g. `\"topic_name\": \"Upgrades\"`). Unescape before matching.
    const fd = openSync(transcriptPath, "r");
    const buf = Buffer.alloc(65536);
    const bytes = readSync(fd, buf, 0, buf.length, 0);
    closeSync(fd);
    const text = buf.subarray(0, bytes).toString("utf8").replace(/\\"/g, '"');
    const m = text.match(/"topic_name"\s*:\s*"([^"]{1,80})"/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/**
 * Build a stable, human-readable agent-comms session name from the openclaw
 * routing key + label. Names must be unique in agent-comms's state.db, so we
 * suffix with a short slice of the session_id when collisions occur.
 */
function makeName(routingKey: string, label: string | null, sessionId: string, takenNames: Set<string>): string {
  const route = parseRoutingKey(routingKey);
  let baseRaw: string;

  if (route) {
    // If we have a label, append it as a slug for extra context (e.g. oc-tg-1028-upgrades).
    baseRaw = label ? `${route.base}-${slug(label, 20)}` : route.base;
  } else {
    // Unknown route shape: use label or fall back to session id.
    baseRaw = label ? slug(label, 30) : `oc-${sessionId.slice(0, 8)}`;
  }
  baseRaw = baseRaw.replace(/^-+|-+$/g, "");
  if (!baseRaw) baseRaw = sessionId.slice(0, 8);

  const base = baseRaw.startsWith("oc-") ? baseRaw : `oc-${baseRaw}`;
  if (!takenNames.has(base)) return base;
  const suffix = sessionId.slice(0, 8);
  return `${base}-${suffix}`;
}

/**
 * Discover the set of openclaw agent slugs on this machine by listing
 * `~/.openclaw/agents/*` directories that contain a sessions.json. Used
 * when the caller hasn't pinned a specific slug and we want to adopt
 * across the whole multi-agent install (main + agent-a + agent-b + ...).
 */
function listOpenclawAgentSlugs(): string[] {
  const root = join(home(), ".openclaw", "agents");
  if (!existsSync(root)) return [];
  let entries: string[];
  try { entries = readdirSync(root); } catch { return []; }
  // Keep only slugs whose sessions.json exists. Strict slug shape so a
  // hostile dirent like "../evil" can't escape the join() into our walk.
  const slugRe = /^[a-zA-Z0-9_-]+$/;
  return entries.filter((slug) => slugRe.test(slug) && existsSync(sessionsPath(slug)));
}

function discoverForSlug(agent: string, taken: Set<string>, skipCron: boolean): AdoptCandidate[] {
  const path = sessionsPath(agent);
  if (!existsSync(path)) return [];

  let raw: string;
  try { raw = readFileSync(path, "utf8"); } catch { return []; }

  let parsed: Record<string, OpenclawSessionEntry>;
  try { parsed = JSON.parse(raw); } catch { return []; }

  const out: AdoptCandidate[] = [];

  for (const [routingKey, entry] of Object.entries(parsed)) {
    if (!entry || typeof entry !== "object") continue;
    const sessionId = typeof entry.sessionId === "string" ? entry.sessionId : null;
    if (!sessionId) continue;
    if (entry.archived === true) continue;

    let label = typeof entry.label === "string" ? entry.label : null;
    if (skipCron && isCronEntry(routingKey, label)) continue;

    // For telegram topic sessions, enrich the label with the topic_name read
    // from the transcript file's metadata. Falls back silently to null label.
    if (!label) {
      const tg = routingKey.match(/^agent:[^:]+:telegram:group:(-?\d+):topic:(\d+)$/);
      if (tg) {
        const topicName = readTopicNameFromTranscript(agent, sessionId, tg[2]);
        if (topicName) label = topicName;
      }
    }

    const updatedAt = typeof entry.updatedAt === "number" ? entry.updatedAt : Date.now();
    const name = makeName(routingKey, label, sessionId, taken);
    taken.add(name);

    out.push({ name, session_id: sessionId, last_used_at: updatedAt, label, routing_key: routingKey });
  }

  return out;
}

/**
 * Discover openclaw sessions to adopt. By default, walks every agent slug
 * under ~/.openclaw/agents/ — multi-agent installs (main + agent-a + agent-b)
 * all get adopted in one call. Pass `openclawAgent` to scope to a single
 * slug.
 */
export function discoverOpenclawSessions(opts: { openclawAgent?: string; takenNames?: Set<string>; skipCron?: boolean } = {}): AdoptCandidate[] {
  const taken = opts.takenNames ?? new Set<string>();
  const skipCron = opts.skipCron ?? true;
  const slugs = opts.openclawAgent ? [opts.openclawAgent] : listOpenclawAgentSlugs();

  // Stable slug order so name-collision tiebreaks (first slug wins the bare
  // base, later slugs get suffixed) don't depend on filesystem ordering.
  // `main` is the canonical primary slug — pin it first so it always claims
  // the bare base name (e.g. `oc-main`) instead of losing to alphabetic
  // sorting when other slugs like `agent-a` are present.
  const sorted = [...slugs].sort((a, b) => {
    if (a === "main") return -1;
    if (b === "main") return 1;
    return a.localeCompare(b);
  });

  const out: AdoptCandidate[] = [];
  for (const slug of sorted) {
    out.push(...discoverForSlug(slug, taken, skipCron));
  }

  // Most recently used first.
  out.sort((a, b) => b.last_used_at - a.last_used_at);
  return out;
}
