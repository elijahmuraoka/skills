import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import type { AgentSession } from './agents/types.js';

export const REGISTRY_VERSION = 3;
const MAX_REGISTRY_BYTES = 10 * 1024 * 1024;
const LEGACY_CREATED_AT = '1970-01-01T00:00:00.000Z';

export function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.(local|localdomain)$/, '');
}

export function currentTmuxSocketRoot(): string {
  const uid = typeof process.getuid === 'function'
    ? process.getuid()
    : os.userInfo().uid;
  return path.join(
    fs.realpathSync(process.env.TMUX_TMPDIR || '/tmp'),
    `tmux-${uid}`,
  );
}

/**
 * Stable per-machine identity, independent of the (mutable) hostname.
 *
 * macOS resolves a LAN name collision by silently renaming the host
 * (`mac-mini` → `Mac-mini-2` → `Mac-mini-3`...). The registry stores tmux/pane
 * state that is only valid on the machine that wrote it, so we must still
 * refuse a registry copied to a *different* machine — but a rename of the
 * *same* machine must not lock the user out of their own sessions. Keying
 * identity on a hardware/OS id (macOS IOPlatformUUID, Linux /etc/machine-id)
 * distinguishes "renamed" from "different machine".
 *
 * The raw hardware id is never stored or returned directly — it's a SHA-256
 * digest, so what lands in the registry is a stable opaque token, not a device
 * fingerprint (the Linux machine-id man page warns against exposing the raw id).
 * Returns null when no stable id can be determined; callers then fall back to
 * the hostname guard, preserving the original cross-machine protection. Never
 * throws. Cached for the process lifetime.
 */
let _machineIdCache: string | null | undefined;

export function currentMachineId(): string | null {
  if (_machineIdCache === undefined) _machineIdCache = resolveMachineId();
  return _machineIdCache;
}

/** Test hook: force the resolved machine id (pass null to simulate "unavailable"). */
export function __setMachineIdForTests(id: string | null): void {
  _machineIdCache = id;
}

/** Test hook: clear the cache so the next call re-resolves from the OS. */
export function __resetMachineIdForTests(): void {
  _machineIdCache = undefined;
}

function resolveMachineId(): string | null {
  const raw = readRawMachineId();
  // Hash so the raw hardware UUID never hits disk; equality still works.
  return raw ? createHash('sha256').update(raw).digest('hex') : null;
}

function readRawMachineId(): string | null {
  try {
    if (process.platform === 'darwin') {
      // Absolute path: don't let a hostile/empty PATH shadow ioreg. If it's not
      // there for any reason, execFileSync throws and we fall through to null.
      const out = execFileSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const m = out.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
      return m && m[1] ? m[1] : null;
    }
    // Linux / WSL: machine-id is a stable 128-bit id provisioned at install.
    for (const p of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
      try {
        const id = fs.readFileSync(p, 'utf8').trim();
        if (id) return id;
      } catch {
        /* try the next source */
      }
    }
    return null;
  } catch {
    return null;
  }
}

export interface SessionEntry {
  name: string;
  repo: string | null;
  task: string;
  host: string;
  created_at: string;
  cmd: string | null;
  tmux_session_id: string | null;
  /**
   * Named tmux socket (`tmux -L`). Null means the default socket. Entries
   * written before socket provenance was added migrate as default-socket
   * entries because tmux session ids are only unique within one server.
   */
  tmux_socket?: string | null;
  /** Canonical parent directory containing the tmux socket. */
  tmux_socket_root?: string | null;
  /**
   * Tmux server incarnation (`#{pid}:#{start_time}`). Session ids are trusted
   * only when this value matches the live server.
   */
  tmux_server_id?: string | null;
  /**
   * Per-pane agent identity records. Empty for sessions whose panes run only
   * shells. Populated/refreshed by reconciliation on every read-style command.
   * Added in v2; v1 entries migrate with [] and get backfilled at next reconcile.
   */
  agent_sessions: AgentSession[];
}

export interface Registry {
  version: number;
  hostname: string;
  /**
   * Stable machine id (see {@link currentMachineId}). Optional for backward
   * compatibility: registries written before this field existed load via the
   * hostname guard and get backfilled on the next write. Null when the host
   * could not produce a stable id.
   */
  machineId?: string | null;
  sessions: Record<string, SessionEntry>;
}

export function sessionsRegistryDir(): string {
  return path.join(os.homedir(), '.tomoji');
}

export function sessionsRegistryPath(): string {
  return path.join(sessionsRegistryDir(), 'sessions.json');
}

export function emptyRegistry(): Registry {
  return {
    version: REGISTRY_VERSION,
    hostname: normalizeHostname(os.hostname()),
    machineId: currentMachineId(),
    sessions: {},
  };
}

/**
 * Migrate a registry parsed from disk to the current schema version.
 * Idempotent: returns the input unchanged if already at REGISTRY_VERSION.
 *
 * v1 → v2: adds `agent_sessions: []` to every SessionEntry. The actual
 * detection backfill happens at the next reconciliation; migration only
 * normalizes shape so downstream code can rely on the field existing.
 * v2 → v3: adds tmux socket-root and server-incarnation provenance. Legacy
 * entries are assigned to the current default root and do not trust their
 * historical tmux id.
 */
export function migrateRegistry(parsed: { version?: number; hostname?: string; machineId?: string | null; sessions?: Record<string, Partial<SessionEntry>> }): Registry {
  const version = parsed.version ?? 1;
  if (version > REGISTRY_VERSION) {
    throw new Error(
      `Registry uses newer schema v${version}; this CLI supports v${REGISTRY_VERSION}. ` +
      'Upgrade tomoji before continuing.',
    );
  }
  const hostname = parsed.hostname ?? normalizeHostname(os.hostname());
  // Ignore a non-string/empty machineId from a hand-edited file; re-derive it.
  const machineId =
    typeof parsed.machineId === 'string' && parsed.machineId ? parsed.machineId : currentMachineId();
  const rawSessions = parsed.sessions ?? {};
  const sessions: Record<string, SessionEntry> = {};

  for (const [name, raw] of Object.entries(rawSessions)) {
    if (!raw || typeof raw !== 'object') continue;
    const socketRoot = typeof raw.tmux_socket_root === 'string' && raw.tmux_socket_root
      ? raw.tmux_socket_root
      : currentTmuxSocketRoot();
    sessions[name] = {
      name: raw.name ?? name,
      repo: raw.repo ?? null,
      task: typeof raw.task === 'string' ? raw.task : '',
      host: raw.host ?? hostname,
      created_at: raw.created_at ?? LEGACY_CREATED_AT,
      // Type-guarded like the other fields: `cmd` is executed by `resurrect`,
      // so a non-string here would surface as a confusing runtime TypeError.
      cmd: typeof raw.cmd === 'string' ? raw.cmd : null,
      tmux_session_id: raw.tmux_session_id ?? null,
      tmux_socket: typeof raw.tmux_socket === 'string' && raw.tmux_socket
        ? raw.tmux_socket
        : null,
      tmux_socket_root: socketRoot,
      // An id recorded before socket-root provenance cannot be trusted under a
      // possibly different TMUX_TMPDIR. It gets promoted on a live name match.
      tmux_server_id:
        typeof raw.tmux_socket_root === 'string' &&
        typeof raw.tmux_server_id === 'string' &&
        raw.tmux_server_id
        ? raw.tmux_server_id
        : null,
      agent_sessions: Array.isArray(raw.agent_sessions) ? raw.agent_sessions : [],
    };
  }

  return { version: REGISTRY_VERSION, hostname, machineId, sessions };
}

/** Quarantine a corrupt registry file so the next read starts fresh. */
function quarantineRegistry(regPath: string): void {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fs.renameSync(regPath, `${regPath}.corrupt.${stamp}`);
}

const heldRegistryLocks = new Set<string>();

class RegistryNeedsQuarantine extends Error {}

/**
 * Read + structurally validate the registry file WITHOUT applying the identity
 * guard. Quarantines a corrupt file and returns null to signal
 * "no usable registry on disk — start fresh". Shared by readRegistry (which
 * adds the guard) and reclaimRegistry (which deliberately bypasses it).
 */
function loadRawRegistry(regPath: string): Registry | null {
  if (!fs.existsSync(regPath)) return null;
  let size: number;
  try {
    size = fs.statSync(regPath).size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  if (size > MAX_REGISTRY_BYTES) {
    throw new Error(
      `Registry at ${regPath} exceeds the 10 MiB safety limit; ` +
      'refusing to read or modify it.',
    );
  }
  let raw: string;
  try {
    raw = fs.readFileSync(regPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    if (!heldRegistryLocks.has(path.resolve(regPath))) {
      throw new RegistryNeedsQuarantine();
    }
    quarantineRegistry(regPath);
    return null;
  }
  const parsedVersion = (parsed as { version?: unknown })?.version;
  if (typeof parsedVersion === 'number' && parsedVersion > REGISTRY_VERSION) {
    throw new Error(
      `Registry at ${regPath} uses newer schema v${parsedVersion}; ` +
      `this CLI supports v${REGISTRY_VERSION}. Upgrade tomoji before continuing.`,
    );
  }
  const reg = parsed as Registry;
  if (
    !reg ||
    typeof reg !== 'object' ||
    !reg.sessions ||
    typeof reg.sessions !== 'object' ||
    Array.isArray(reg.sessions)
  ) {
    if (!heldRegistryLocks.has(path.resolve(regPath))) {
      throw new RegistryNeedsQuarantine();
    }
    quarantineRegistry(regPath);
    return null;
  }
  return reg;
}

// Shown on every refusal. Covers both branches: a same-machine rename (reclaim
// is safe) and a possibly-foreign registry shared via a synced home directory
// (do NOT reclaim — the registry is per-host).
const RECLAIM_HINT =
  'If this machine was renamed, run `tomoji sessions reclaim` to take ownership. ' +
  'If another machine shares this home directory (Dropbox/iCloud/NFS), do NOT reclaim — the registry is per-host and cannot be shared.';

export function readRegistry(regPath = sessionsRegistryPath()): Registry {
  let reg: Registry | null;
  try {
    reg = loadRawRegistry(regPath);
  } catch (err) {
    if (!(err instanceof RegistryNeedsQuarantine)) throw err;
    return withRegistryLock(regPath, () => readRegistry(regPath));
  }
  if (!reg) return emptyRegistry();
  if (typeof reg.version === 'number' && reg.version > REGISTRY_VERSION) {
    throw new Error(
      `Registry at ${regPath} uses newer schema v${reg.version}; ` +
      `this CLI supports v${REGISTRY_VERSION}. Upgrade tomoji before continuing.`,
    );
  }

  // Identity guard. A registry stores tmux/pane state valid only on the
  // machine that wrote it, so a registry from a *different* machine must be
  // refused. Prefer a stable machine id (survives hostname renames); fall back
  // to the hostname when no id is available on either side (legacy registries,
  // or hosts where the id can't be resolved).
  const currentHost = normalizeHostname(os.hostname());
  const regHost = reg.hostname ? normalizeHostname(reg.hostname) : '';
  const curMid = currentMachineId();
  const regMid = typeof reg.machineId === 'string' && reg.machineId ? reg.machineId : null;

  if (regMid && curMid) {
    // Authoritative: same hardware ⇒ trust it even if the hostname drifted
    // (e.g. a macOS Bonjour rename). The next write re-stamps the hostname.
    if (regMid !== curMid) {
      throw new Error(
        `Registry at ${regPath} was written on a different machine ` +
          `(${reg.hostname || '<unknown host>'}); refusing to use. ${RECLAIM_HINT}`,
      );
    }
  } else if (!regHost || regHost !== currentHost) {
    // No stable id to compare on one or both sides — fall back to the original
    // hostname guard so cross-machine protection is never silently weakened.
    throw new Error(
      `Registry at ${regPath} was written on a different host ` +
        `(${reg.hostname || '<missing>'}); refusing to use. ${RECLAIM_HINT}`,
    );
  }

  return migrateRegistry({
    version: reg.version,
    hostname: reg.hostname,
    machineId: reg.machineId,
    sessions: reg.sessions,
  });
}

/**
 * Take ownership of an existing registry from this host, bypassing the identity
 * guard, and re-stamp it with the current hostname + machine id. This is the
 * deliberate, opt-in recovery path for a machine that was renamed *before* a
 * stable machine id had been recorded — the one case the id-based guard cannot
 * auto-heal. It is intentionally NOT automatic: a drifted registry could
 * genuinely belong to another machine (e.g. a synced home directory), so the
 * user explicitly asserting "this is my machine" is the safe disambiguator.
 *
 * Returns the reclaimed (and persisted) registry. A missing/corrupt file yields
 * a fresh empty registry owned by this host.
 */
export function reclaimRegistry(regPath = sessionsRegistryPath()): Registry {
  return withRegistryLock(regPath, () => {
    const reg = loadRawRegistry(regPath);
    const next = reg
      ? migrateRegistry({
          version: reg.version,
          hostname: normalizeHostname(os.hostname()),
          machineId: currentMachineId(),
          sessions: reg.sessions,
        })
      : emptyRegistry();
    writeRegistryLocked(regPath, next);
    return next;
  });
}

/**
 * Low-level lock helpers.
 *
 * `writeRegistry` acquires the lock internally (the common case).
 * `withRegistryLock` + `writeRegistryLocked` are for callers that need
 * an atomic read-modify-write spanning multiple steps — they acquire
 * the lock once, re-read inside it, and call writeRegistryLocked (no
 * second lock attempt) for the write.
 *
 * DO NOT call writeRegistry inside a withRegistryLock callback: it
 * would attempt to re-acquire the same lockfile and deadlock.
 *
 * Stale-lock recovery only removes an old lock whose owning PID is no longer
 * alive. Each owner writes a unique token and releases only its own lock.
 */

const RETRY_TIMEOUT_MS = 5000;
const RETRY_INTERVAL_MS = 50;
const STALE_LOCK_AGE_MS = 30_000;

interface LockHandle {
  fd: number;
  token: string;
}

interface LockOwner {
  raw: string;
  pid: number | null;
}

function readLockOwner(lockPath: string): LockOwner | null {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    const parsed = raw.startsWith('{')
      ? JSON.parse(raw) as { pid?: unknown }
      : { pid: Number(raw) };
    const pid = Number.isInteger(parsed.pid) && Number(parsed.pid) > 0
      ? Number(parsed.pid)
      : null;
    return { raw, pid };
  } catch {
    return null;
  }
}

function lockOwnerIsAlive(owner: LockOwner | null): boolean | null {
  if (!owner?.pid) return null;
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH' ? false : true;
  }
}

function removeStaleOwnerFile(ownerPath: string): boolean {
  try {
    const beforeStat = fs.statSync(ownerPath);
    const beforeOwner = readLockOwner(ownerPath);
    if (
      !beforeOwner ||
      Date.now() - beforeStat.mtimeMs <= STALE_LOCK_AGE_MS ||
      lockOwnerIsAlive(beforeOwner) !== false
    ) {
      return false;
    }
    const afterStat = fs.statSync(ownerPath);
    const afterOwner = readLockOwner(ownerPath);
    if (
      !afterOwner ||
      beforeStat.dev !== afterStat.dev ||
      beforeStat.ino !== afterStat.ino ||
      beforeOwner?.raw !== afterOwner?.raw
    ) {
      return false;
    }
    fs.unlinkSync(ownerPath);
    return true;
  } catch {
    return false;
  }
}

function createOwnedLockFile(lockPath: string, token: string): LockHandle {
  const fd = fs.openSync(lockPath, 'wx', 0o600);
  try {
    fs.writeSync(fd, `${JSON.stringify({ pid: process.pid, token })}\n`);
    fs.fsyncSync(fd);
    return { fd, token };
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* best-effort */ }
    try { fs.unlinkSync(lockPath); } catch { /* best-effort */ }
    throw err;
  }
}

function breakStaleLock(lockPath: string): boolean {
  const recoveryPath = `${lockPath}.recovery`;
  const recoveryToken = randomUUID();
  let recovery: LockHandle;
  try {
    recovery = createOwnedLockFile(recoveryPath, recoveryToken);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    // A stale recovery lock is deliberately fail-closed. Reclaiming the
    // recovery primitive itself cannot be made race-free with pathname unlink.
    return false;
  }
  try {
    return removeStaleOwnerFile(lockPath);
  } finally {
    releaseLock(recovery, recoveryPath);
  }
}

function acquireLock(lockPath: string): LockHandle {
  const startedAt = Date.now();
  const token = randomUUID();

  while (true) {
    try {
      return createOwnedLockFile(lockPath, token);
    } catch (err: unknown) {
      const e = err as NodeJS.ErrnoException;
      if (e.code !== 'EEXIST') throw err;
      if (breakStaleLock(lockPath)) continue;
      if (Date.now() - startedAt > RETRY_TIMEOUT_MS) {
        throw new Error(
          `Could not acquire registry lock at ${lockPath} after ${RETRY_TIMEOUT_MS}ms; ` +
          `another process holds it. Stale lock? Verify the recorded PIDs are gone, ` +
          `then remove ${lockPath} and ${lockPath}.recovery manually.`,
        );
      }
      const sleepUntil = Date.now() + RETRY_INTERVAL_MS;
      while (Date.now() < sleepUntil) { /* spin */ }
    }
  }
}

function releaseLock(handle: LockHandle, lockPath: string): void {
  try { fs.closeSync(handle.fd); } catch { /* best-effort */ }
  try {
    const current = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { token?: unknown };
    if (current.token === handle.token) fs.unlinkSync(lockPath);
  } catch {
    /* best-effort; never unlink a replacement lock */
  }
}

/**
 * Run `fn` while holding the registry file lock for `regPath`.
 * Use this when you need to atomically read-modify-write the registry
 * to prevent lost-update races between concurrent processes.
 *
 * Inside `fn`, use `writeRegistryLocked` (not `writeRegistry`) to
 * avoid a deadlock on the same lockfile.
 */
export function withRegistryLock<T>(regPath: string, fn: () => T): T {
  const dir = path.dirname(regPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const lockPath = `${regPath}.lock`;
  const lockHandle = acquireLock(lockPath);
  const resolvedPath = path.resolve(regPath);
  heldRegistryLocks.add(resolvedPath);
  try {
    return fn();
  } finally {
    heldRegistryLocks.delete(resolvedPath);
    releaseLock(lockHandle, lockPath);
  }
}

/**
 * Write the registry atomically (tmp-file + rename). Assumes the caller
 * already holds the registry lock (i.e., is inside a `withRegistryLock`
 * callback). Does NOT acquire the lock itself.
 */
export function writeRegistryLocked(regPath: string, reg: Registry): void {
  const serialized = JSON.stringify(
    {
      ...reg,
      version: REGISTRY_VERSION,
      hostname: normalizeHostname(os.hostname()),
      // Re-stamp identity so a rename heals on the next write, and legacy
      // registries get the machine id backfilled. Keep a previously known
      // id if the host can't currently resolve one (don't clobber with null).
      machineId: currentMachineId() ?? reg.machineId ?? null,
    },
    null,
    2,
  );
  if (Buffer.byteLength(serialized) > MAX_REGISTRY_BYTES) {
    throw new Error(
      `Registry at ${regPath} would exceed the 10 MiB safety limit; ` +
      'refusing to write it.',
    );
  }
  const tmp = `${regPath}.tmp.${process.pid}`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, serialized);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, regPath);
}

export function writeRegistry(regPath: string, reg: Registry): void {
  const dir = path.dirname(regPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const lockPath = `${regPath}.lock`;
  const lockFd = acquireLock(lockPath);
  try {
    writeRegistryLocked(regPath, reg);
  } finally {
    releaseLock(lockFd, lockPath);
  }
}

export function sanitizeSessionName(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .slice(0, 64)
    .replace(/^-+|-+$/g, '');
  if (!cleaned) {
    throw new Error(`Session name "${input}" is empty after sanitizing. Use [a-z0-9_-].`);
  }
  return cleaned;
}

import type { TmuxSessionRow } from './tmux.js';

export type ReconcileStatus = 'live' | 'dead' | 'untracked' | 'renamed';

export interface ReconciledSession {
  name: string;
  status: ReconcileStatus;
  registry: SessionEntry | null;
  tmux: TmuxSessionRow | null;
  tmux_session_id: string | null;
  previous_name?: string;
}

export function reconcile(reg: Registry, tmux: TmuxSessionRow[]): ReconciledSession[] {
  const byId = new Map<string, TmuxSessionRow>();
  const byName = new Map<string, TmuxSessionRow>();
  for (const t of tmux) {
    byId.set(`${t.server_id}\0${t.id}`, t);
    byName.set(t.name, t);
  }

  const out: ReconciledSession[] = [];
  const consumed = new Set<string>();

  // Pass 1: id-based match (preferred — survives raw rename)
  for (const entry of Object.values(reg.sessions)) {
    const key = entry.tmux_server_id && entry.tmux_session_id
      ? `${entry.tmux_server_id}\0${entry.tmux_session_id}`
      : null;
    if (key && byId.has(key) && !consumed.has(key)) {
      const t = byId.get(key)!;
      consumed.add(key);
      if (t.pane_dead) {
        out.push({
          name: t.name,
          status: 'dead',
          registry: entry,
          tmux: t,
          tmux_session_id: t.id,
          ...(t.name !== entry.name ? { previous_name: entry.name } : {}),
        });
      } else if (t.name !== entry.name) {
        out.push({ name: t.name, status: 'renamed', registry: entry, tmux: t,
          tmux_session_id: t.id, previous_name: entry.name });
      } else {
        out.push({ name: entry.name, status: 'live', registry: entry, tmux: t, tmux_session_id: t.id });
      }
    }
  }

  // Pass 2: name fallback is only for legacy entries that predate server
  // incarnation tracking. A v3 generation mismatch is dead, even if a new
  // server happens to reuse the same id or name.
  for (const entry of Object.values(reg.sessions)) {
    const alreadyMatched = out.some((r) => r.registry === entry);
    if (alreadyMatched) continue;
    const byNameRow = byName.get(entry.name);
    const byNameKey = byNameRow ? `${byNameRow.server_id}\0${byNameRow.id}` : null;
    if (!entry.tmux_server_id && byNameRow && byNameKey && !consumed.has(byNameKey)) {
      const t = byName.get(entry.name)!;
      consumed.add(byNameKey);
      out.push({
        name: entry.name,
        status: t.pane_dead ? 'dead' : 'live',
        registry: entry,
        tmux: t,
        tmux_session_id: t.id,
      });
    } else {
      out.push({ name: entry.name, status: 'dead', registry: entry, tmux: null,
        tmux_session_id: entry.tmux_session_id });
    }
  }

  // Pass 3: untracked tmux rows
  for (const t of tmux) {
    if (consumed.has(`${t.server_id}\0${t.id}`)) continue;
    out.push({ name: t.name, status: 'untracked', registry: null, tmux: t, tmux_session_id: t.id });
  }

  return out.sort((a, b) => a.name.localeCompare(b.name));
}
