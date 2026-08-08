import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import kleur from 'kleur';
import prompts from 'prompts';
import {
  emptyRegistry,
  currentTmuxSocketRoot,
  normalizeHostname,
  reconcile,
  readRegistry,
  reclaimRegistry,
  sanitizeSessionName,
  sessionsRegistryPath,
  withRegistryLock,
  writeRegistryLocked,
  type ReconciledSession,
  type Registry,
  type SessionEntry,
} from './core.js';
import {
  listAllPanes,
  tmuxAttachOrSwitch,
  tmuxAvailable,
  tmuxCapturePane,
  tmuxGetUserOption,
  tmuxKillSessionByIdentity,
  tmuxListSessions,
  tmuxNewSession,
  tmuxRenameSessionByIdentity,
  tmuxWindowActivityEpoch,
  tmuxSendKeys,
  tmuxSendKeysToTarget,
  tmuxSessionExists,
  tmuxSetUserOption,
} from './tmux.js';
import { detectAgentInPane, getAdapter, listAdapterNames } from './agents/index.js';
import { normalizeClaudeRemoteControlCommand } from './agents/claude.js';
import { reconcileAgentSessions } from './reconcile.js';
import {
  isStuck,
  runDoctorCore,
  type DoctorDeps,
  type DoctorFinding,
  type DoctorTarget,
  type PaneHealth,
} from './doctor.js';
import { execSync, execFileSync } from 'node:child_process';
import type { AgentSession, PsRow } from './agents/types.js';
import { deriveLaunchSpec, resolveAgentBinary } from './launch-spec.js';
import {
  RESUME_MODES,
  answerResumeDialogs,
  isResumeMode,
} from './resume-dialog.js';

const SESSION_READY_DELAY_MS = 500;

/** Floor for the batch-wide wait on Claude's resume prompt. */
const RESUME_DIALOG_TIMEOUT_MS = 30_000;
/** Extra budget per resurrected session — they start sequentially. */
const RESUME_DIALOG_PER_SESSION_MS = 5_000;
/** Ceiling, so a huge fleet cannot hang a boot job indefinitely. */
const RESUME_DIALOG_MAX_TIMEOUT_MS = 180_000;

function normalizeTmuxSocket(socket?: string): string | null {
  if (socket) {
    if (socket === 'default') return null;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(socket)) {
      throw new Error(
        `invalid tmux socket name "${socket}"; use only letters, numbers, "_" or "-"`,
      );
    }
    return socket;
  }
  const inheritedSocketPath = process.env.TMUX?.split(',')[0];
  if (!inheritedSocketPath) return null;
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const expectedParent = uid === null ? null : currentTmuxSocketRoot();
  const inheritedParent = fs.realpathSync(path.dirname(inheritedSocketPath));
  if (!expectedParent || inheritedParent !== expectedParent) {
    throw new Error(
      `custom tmux -S sockets are not supported by the sessions registry: ` +
      inheritedSocketPath,
    );
  }
  const inheritedName = path.basename(inheritedSocketPath);
  if (inheritedName === 'default') return null;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(inheritedName)) {
    throw new Error(
      `invalid inherited tmux socket name "${inheritedName}"; ` +
      `use only letters, numbers, "_" or "-"`,
    );
  }
  return inheritedName;
}

function entryMatchesSocket(entry: SessionEntry, socket?: string): boolean {
  return (
    (entry.tmux_socket ?? null) === normalizeTmuxSocket(socket) &&
    entry.tmux_socket_root === currentTmuxSocketRoot()
  );
}

function entryHasLiveTmuxSession(
  entry: SessionEntry,
  rows: ReturnType<typeof tmuxListSessions>,
): boolean {
  return rows.some((row) => {
    if (row.pane_dead) return false;
    if (!entry.tmux_server_id) return row.name === entry.name;
    return (
      row.server_id === entry.tmux_server_id &&
      row.id === entry.tmux_session_id
    );
  });
}

function entryHasAnyTmuxSession(
  entry: SessionEntry,
  rows: ReturnType<typeof tmuxListSessions>,
): boolean {
  return rows.some((row) => {
    if (!entry.tmux_server_id) return row.name === entry.name;
    return (
      row.server_id === entry.tmux_server_id &&
      row.id === entry.tmux_session_id
    );
  });
}

class SessionCollisionError extends Error {}

function assertEntryDoesNotOwnAnotherTmuxIdentity(
  name: string,
  entry: SessionEntry | undefined,
  target: ReturnType<typeof tmuxListSessions>[number],
  rows: ReturnType<typeof tmuxListSessions>,
): void {
  if (!entry?.tmux_server_id || !entry.tmux_session_id) {
    // A row migrated from a pre-v3 registry has no tmux identity at all, but
    // it can still hold the only record of how to restore that session. The
    // identity checks below cannot run, yet silently adopting over it would
    // destroy the `cmd` — which is exactly what `prune` just told the user was
    // protected. Refuse for the same reason, with the same remedies.
    if (entry?.cmd) {
      // Point at `list`, NOT at resurrect/prune. A row with no tmux identity is
      // matched by NAME, and in this scenario a live session with that name
      // exists by definition — so both prune and resurrect classify it as live
      // and skip it, and the adopt just fails again. Any read command runs the
      // provenance backfill, which promotes the identity and lets the adopt
      // through with `cmd` intact.
      throw new SessionCollisionError(
        `session "${name}" has a stored launch command from an earlier ` +
        'registry version; adopting would discard it. Run `tomoji sessions ' +
        'list` first to backfill its tmux provenance, then adopt again — or ' +
        '`tomoji sessions prune --include-resurrectable` to drop the record',
      );
    }
    return;
  }
  if (
    entry.tmux_server_id === target.server_id &&
    entry.tmux_session_id === target.id
  ) {
    return;
  }
  const owned = rows.find((row) =>
    row.server_id === entry.tmux_server_id &&
    row.id === entry.tmux_session_id
  );
  if (owned) {
    throw new SessionCollisionError(
      `session "${name}" is still tracked under tmux name "${owned.name}"; ` +
      'reconcile or kill it before reusing the name',
    );
  }
  // The recorded tmux identity is not among the live rows, so the server that
  // owned it is gone — the normal state after a reboot.
  //
  // If the row still holds a launch command, that is the ONLY record of how to
  // restore the original session; silently re-binding it to whatever now has
  // the same name would destroy it. Refuse, and name the real escapes.
  if (entry.cmd) {
    // Do not suggest `resurrect` here: a live tmux session already holds this
    // name, so resurrect would fail with "name already in use". Discarding the
    // stale record is the only action that unblocks the adopt.
    throw new SessionCollisionError(
      `session "${name}" is already tracked with a different tmux identity ` +
      'that still has a replayable command; adopting would discard it. Run ' +
      '`tomoji sessions prune --include-resurrectable` to drop the stale ' +
      'record, or rename this tmux session and `tomoji sessions resurrect` ' +
      'to bring the original back alongside it',
    );
  }
  // Nothing to lose: the row cannot be resurrected anyway, so adopting the
  // live session under this name is the intended recovery. This previously
  // threw "prune it before adopting", which became a dead end once `prune`
  // started protecting resurrectable rows — prune kept the row, so adopt could
  // never succeed.
}

function findRegistryEntriesByTmuxIdentity(
  reg: Registry,
  row: ReturnType<typeof tmuxListSessions>[number],
  socket?: string,
): Array<[string, SessionEntry]> {
  return findRegistryEntriesByIdentity(
    reg,
    row.id,
    row.server_id,
    socket,
  );
}

function assertExpectedRegistryOwner(
  displayName: string,
  owners: Array<[string, SessionEntry]>,
  expectedName: string,
): void {
  if (owners.length > 1) {
    throw new Error(`session "${displayName}" has duplicate registry ownership`);
  }
  const owner = owners[0];
  if (owner && owner[0] !== expectedName) {
    throw new Error(
      `session "${displayName}" has unexpected registry owner "${owner[0]}"`,
    );
  }
}

function findRegistryEntriesByIdentity(
  reg: Registry,
  id: string,
  serverId: string,
  socket?: string,
): Array<[string, SessionEntry]> {
  return Object.entries(reg.sessions).filter(([, entry]) =>
    entryMatchesSocket(entry, socket) &&
    entry.tmux_server_id === serverId &&
    entry.tmux_session_id === id
  );
}

function assertEntryAvailableOnSocket(
  name: string,
  current: SessionEntry | undefined,
  socket?: string,
): void {
  if (current && !entryMatchesSocket(current, socket)) {
    const trackedSocket = current.tmux_socket ?? 'default';
    const requestedSocket = socket ?? 'default';
    throw new Error(
      `session "${name}" is already tracked on tmux socket "${trackedSocket}", ` +
      `not "${requestedSocket}"; choose another name or kill and re-adopt it`,
    );
  }
}

function findLiveSpawnedSession(
  name: string,
  id: string,
  serverId: string,
  socket?: string,
) {
  return tmuxListSessions(socket).find(
    (row) =>
      row.id === id &&
      row.server_id === serverId &&
      row.name === name &&
      !row.pane_dead,
  );
}

function cleanupSpawnedTmuxSession(
  spawned: { id: string; server_id: string },
  socket?: string,
): void {
  try {
    tmuxKillSessionByIdentity(spawned.id, spawned.server_id, socket);
  } catch (err) {
    const message = (err as Error).message;
    if (/can't find session|no server running|No such file or directory/i.test(message)) {
      return;
    }
    throw err;
  }
}

interface LaunchAndRegisterOptions {
  name: string;
  cwd: string;
  spawnCmd: string | null;
  registryCmd: string | null;
  task: string;
  host: string;
  socket?: string;
  force: boolean;
  readinessDelayMs: number;
  readinessError: string;
}

function isSessionCollisionError(err: unknown): boolean {
  if (err instanceof SessionCollisionError) return true;
  return /duplicate session:|already (?:exists|tracked)|duplicate registry ownership|different tmux server generation|still tracked under (?:live )?tmux name|owned by registry session|unexpected registry owner/i
    .test((err as Error).message);
}

export function commitWithTmuxRenameRollback(
  rename: () => void,
  commit: () => void,
  rollback: () => void,
): void {
  rename();
  try {
    commit();
  } catch (err) {
    let message = (err as Error).message;
    try {
      rollback();
    } catch (rollbackErr) {
      message += `; tmux rename rollback failed: ${(rollbackErr as Error).message}`;
    }
    throw new Error(message);
  }
}

export function commitWithReversibleTmuxRemoval(
  renameToBackup: () => void,
  commitRemoval: () => void,
  removeBackup: () => void,
  restoreRegistry: () => void,
  restoreTmuxName: () => void,
): void {
  renameToBackup();
  let committed = false;
  try {
    commitRemoval();
    committed = true;
    removeBackup();
  } catch (err) {
    let message = (err as Error).message;
    if (committed) {
      try {
        restoreRegistry();
      } catch (restoreErr) {
        message += `; registry rollback failed: ${(restoreErr as Error).message}`;
      }
    }
    try {
      restoreTmuxName();
    } catch (restoreErr) {
      message += `; tmux rename rollback failed: ${(restoreErr as Error).message}`;
    }
    throw new Error(message);
  }
}

function launchAndRegisterSession(
  options: LaunchAndRegisterOptions,
): ReturnType<typeof tmuxNewSession> {
  // Validate explicit and inherited socket identity before starting a command.
  normalizeTmuxSocket(options.socket);
  const regPath = sessionsRegistryPath();
  return withRegistryLock(regPath, () => {
    const fresh = fs.existsSync(regPath) ? readRegistry(regPath) : emptyRegistry();
    const rows = tmuxListSessions(options.socket);
    const namedRow = rows.find((row) => row.name === options.name);
    const namedOwners = namedRow
      ? findRegistryEntriesByTmuxIdentity(fresh, namedRow, options.socket)
      : [];
    if (namedOwners.length > 1) {
      throw new SessionCollisionError(
        `session "${options.name}" has duplicate registry ownership`,
      );
    }
    const namedOwner = namedOwners[0];
    const direct = fresh.sessions[options.name];
    try {
      assertEntryAvailableOnSocket(options.name, direct, options.socket);
    } catch (err) {
      throw new SessionCollisionError((err as Error).message);
    }
    if (namedOwner && direct && namedOwner[0] !== options.name) {
      throw new SessionCollisionError(
        `session "${options.name}" has duplicate registry ownership`,
      );
    }
    const directRow = direct?.tmux_server_id && direct.tmux_session_id
      ? rows.find((row) =>
          row.id === direct.tmux_session_id &&
          row.server_id === direct.tmux_server_id
        )
      : undefined;
    if (directRow && directRow.name !== options.name) {
      throw new SessionCollisionError(
        `session "${options.name}" is still tracked under live tmux name ` +
        `"${directRow.name}"; reconcile or kill it before reusing the name`,
      );
    }
    if (namedRow && !options.force) {
      throw new SessionCollisionError(
        `tmux session "${options.name}" already exists. Use --force to replace.`,
      );
    }

    const sourceName = namedOwner?.[0] ?? options.name;
    let backup: {
      id: string;
      server_id: string;
      name: string;
      originalName: string;
    } | null = null;
    if (namedRow) {
      const backupName = sanitizeSessionName(
        `launch-backup-${Date.now().toString(36)}-${process.pid}-${options.name}`,
      );
      tmuxRenameSessionByIdentity(
        namedRow.id,
        namedRow.server_id,
        backupName,
        options.socket,
        { expectedName: namedRow.name },
      );
      backup = {
        id: namedRow.id,
        server_id: namedRow.server_id,
        name: backupName,
        originalName: options.name,
      };
    }

    let spawned: ReturnType<typeof tmuxNewSession> | null = null;
    try {
      spawned = tmuxNewSession({
        name: options.name,
        cwd: options.cwd,
        cmd: options.spawnCmd,
        socket: options.socket,
      });
      try {
        tmuxSetUserOption(options.name, '@purpose', options.task, options.socket);
      } catch {
        /* best-effort */
      }
      if (options.readinessDelayMs > 0) sleepSync(options.readinessDelayMs);
      if (!findLiveSpawnedSession(
        options.name,
        spawned.id,
        spawned.server_id,
        options.socket,
      )) {
        throw new Error(options.readinessError);
      }

      if (sourceName !== options.name) delete fresh.sessions[sourceName];
      fresh.sessions[options.name] = {
        name: options.name,
        repo: options.cwd,
        task: options.task,
        host: options.host,
        created_at: new Date().toISOString(),
        cmd: options.registryCmd,
        tmux_session_id: spawned.id,
        tmux_socket: normalizeTmuxSocket(options.socket),
        tmux_socket_root: currentTmuxSocketRoot(),
        tmux_server_id: spawned.server_id,
        agent_sessions: [],
      };
      writeRegistryLocked(regPath, fresh);

      const committedBackup = backup;
      backup = null;
      if (committedBackup) {
        try {
          cleanupSpawnedTmuxSession(committedBackup, options.socket);
        } catch (cleanupErr) {
          console.warn(
            `Warning: replacement committed, but backup "${committedBackup.name}" ` +
            `could not be removed: ${(cleanupErr as Error).message}`,
          );
        }
      }
      return spawned;
    } catch (err) {
      let message = (err as Error).message;
      if (spawned) {
        try {
          cleanupSpawnedTmuxSession(spawned, options.socket);
        } catch (cleanupErr) {
          message += `; replacement cleanup failed: ${(cleanupErr as Error).message}`;
        }
      }
      if (backup) {
        try {
          tmuxRenameSessionByIdentity(
            backup.id,
            backup.server_id,
            backup.originalName,
            options.socket,
            { expectedName: backup.name },
          );
        } catch (restoreErr) {
          message +=
            `; original session remains as "${backup.name}": ` +
            `${(restoreErr as Error).message}`;
        }
      }
      if (/duplicate session:/i.test(message)) {
        throw new SessionCollisionError(message);
      }
      throw new Error(message);
    }
  });
}

function restoreForwardedOptionDelimiter(args: string[]): string[] {
  const delimiterIndex = process.argv.indexOf('--', 2);
  if (delimiterIndex === -1 || args.includes('--')) return args;
  const suffix = process.argv.slice(delimiterIndex + 1);
  if (
    suffix.length > args.length ||
    !suffix.every((value, index) => args[args.length - suffix.length + index] === value)
  ) {
    return args;
  }
  return [
    ...args.slice(0, args.length - suffix.length),
    '--',
    ...suffix,
  ];
}

/**
 * Read a process's cwd. lsof works on macOS and Linux; /proc is the Linux
 * fallback when lsof is absent. Returns null on any failure — callers treat
 * that as "cwd unknown", never as an error.
 */
function readProcessCwd(pid: number): string | null {
  try {
    // Absolute path so a hostile or empty PATH cannot shadow lsof, matching
    // how core.ts pins ioreg.
    const lsof = fs.existsSync('/usr/sbin/lsof') ? '/usr/sbin/lsof' : 'lsof';
    const out = execFileSync(lsof, ['-a', '-p', String(pid), '-d', 'cwd', '-F', 'n'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      // lsof can block indefinitely on an unresponsive network mount, and this
      // runs inside the registry lock during `adopt`.
      timeout: 5_000,
    });
    for (const line of out.split('\n')) {
      if (line.startsWith('n/')) return line.slice(1);
    }
  } catch {
    /* fall through to /proc */
  }
  try {
    return fs.readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    return null;
  }
}

/**
 * Derive `{cmd, repo}` for a live tmux session so the registry stores enough
 * to resurrect it later. Best-effort: any failure yields nulls rather than
 * blocking an adopt.
 */
function captureLaunchSpecForPane(
  sessionName: string,
  socket?: string,
): { cmd: string | null; repo: string | null } {
  try {
    const panes = listAllPanes(socket).filter(
      (p) => p.session_name === sessionName,
    );
    if (panes.length === 0) return { cmd: null, repo: null };
    // One snapshot for detection *and* argv lookup: taking two lets a pid be
    // reused in between, which would attribute a stranger's argv to the agent.
    const ps_lines = snapshotPs();
    const now_iso = new Date().toISOString();

    // The agent is not necessarily in window 0 / pane 0, so try every pane and
    // keep the first that yields a replayable command.
    for (const pane of panes) {
      const detected = detectAgentInPane({
        pane_id: pane.pane_id,
        window_index: pane.window_index,
        pane_index: pane.pane_index,
        pane_pid: pane.pane_pid,
        ps_lines,
        now_iso,
      });
      const spec = deriveLaunchSpec({
        pane_pid: pane.pane_pid,
        ps_lines,
        agent_process_id: detected?.process_id ?? null,
        readCwd: readProcessCwd,
        fallbackCwd: pane.pane_current_path ?? null,
      });
      if (spec.cmd) return spec;
    }
    // deriveLaunchSpec is all-or-nothing, so every non-capturing pane yields
    // the same empty pair — there is no partial result worth carrying over.
    return { cmd: null, repo: null };
  } catch {
    return { cmd: null, repo: null };
  }
}

function snapshotPs(): PsRow[] {
  const out = execSync('ps -ax -o pid=,ppid=,lstart=,args=', {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
  });
  const rows: PsRow[] = [];
  for (const line of out.split('\n').filter(Boolean)) {
    const m = line.trim().match(
      /^(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/,
    );
    if (!m) continue;
    rows.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      started_at: m[3],
      args: m[4],
    });
  }
  return rows;
}

export function reconcileAndPersist(reg: Registry, socket?: string): Registry {
  const regPath = sessionsRegistryPath();
  let result: Registry = reg;
  withRegistryLock(regPath, () => {
    const fresh = readRegistry(regPath);
    let panes;
    let ps: PsRow[];
    let tmuxRows;
    try {
      tmuxRows = tmuxListSessions(socket);
      panes = listAllPanes(socket);
      if (panes.length === 0) {
        result = fresh;
        return;
      }
      ps = snapshotPs();
    } catch {
      // Never reconcile against an incomplete runtime snapshot.
      result = fresh;
      return;
    }

    const claimedIdentities = new Set(
      Object.values(fresh.sessions)
        .filter((entry) => entry.tmux_server_id && entry.tmux_session_id)
        .map((entry) => `${entry.tmux_server_id}\0${entry.tmux_session_id}`),
    );
    const provenanceCandidates: Array<{
      name: string;
      id: string;
      serverId: string;
    }> = [];
    for (const [name, entry] of Object.entries(fresh.sessions)) {
      if (!entryMatchesSocket(entry, socket) || entry.tmux_server_id) continue;
      const live = tmuxRows.find((row) => row.name === name && !row.pane_dead);
      if (!live) continue;
      const identity = `${live.server_id}\0${live.id}`;
      if (claimedIdentities.has(identity)) continue;
      claimedIdentities.add(identity);
      provenanceCandidates.push({
        name,
        id: live.id,
        serverId: live.server_id,
      });
    }

    const scoped: Registry = {
      ...fresh,
      sessions: Object.fromEntries(
        Object.entries(fresh.sessions).filter(([, entry]) => entryMatchesSocket(entry, socket)),
      ),
    };
    const updated = reconcileAgentSessions(scoped, panes, ps, new Date().toISOString());
    let provenanceDirty = false;
    try {
      const finalRows = tmuxListSessions(socket);
      for (const candidate of provenanceCandidates) {
        const stillLive = finalRows.some((row) =>
          row.name === candidate.name &&
          row.id === candidate.id &&
          row.server_id === candidate.serverId &&
          !row.pane_dead
        );
        if (!stillLive) {
          result = fresh;
          return;
        }
        const entry = updated.sessions[candidate.name];
        if (!entry || entry.tmux_server_id) continue;
        entry.tmux_session_id = candidate.id;
        entry.tmux_socket = normalizeTmuxSocket(socket);
        entry.tmux_socket_root = currentTmuxSocketRoot();
        entry.tmux_server_id = candidate.serverId;
        provenanceDirty = true;
      }
    } catch {
      // Do not promote compatibility identity from an incoherent snapshot.
    }
    const agentMetadataDirty = Object.entries(scoped.sessions).some(([name, entry]) => {
      const u = updated.sessions[name];
      return JSON.stringify(entry.agent_sessions ?? []) !== JSON.stringify(u?.agent_sessions ?? []);
    });
    if (provenanceDirty || agentMetadataDirty) {
      for (const [name, entry] of Object.entries(updated.sessions)) {
        fresh.sessions[name] = entry;
      }
      writeRegistryLocked(regPath, fresh);
    }
    result = fresh;
  });
  return result;
}

function loadReconciled(socket: string | undefined): {
  reg: Registry;
  rows: ReconciledSession[];
} {
  normalizeTmuxSocket(socket);
  const raw = fs.existsSync(sessionsRegistryPath()) ? readRegistry() : emptyRegistry();
  const reg = reconcileAndPersist(raw, socket);
  const scoped: Registry = {
    ...reg,
    sessions: Object.fromEntries(
      Object.entries(reg.sessions).filter(([, entry]) => entryMatchesSocket(entry, socket)),
    ),
  };
  const tmuxRows = tmuxAvailable() ? tmuxListSessions(socket) : [];
  return { reg: scoped, rows: reconcile(scoped, tmuxRows) };
}

function detectAgentFromCmd(cmd: string | undefined): string {
  if (!cmd) return 'unknown';
  // Claude Code shows its version string (e.g., "2.1.121") as the cmd
  if (cmd === 'claude' || /^[\d.]+$/.test(cmd)) return 'claude';
  if (cmd === 'codex') return 'codex';
  if (cmd === 'hermes') return 'hermes';
  if (cmd === 'openclaw') return 'openclaw';
  if (cmd === 'node') return 'node';
  if (cmd === 'zsh' || cmd === 'bash' || cmd === 'sh') return 'shell';
  return cmd;
}

function primaryAgentType(r: ReconciledSession): string {
  return r.registry?.agent_sessions?.[0]?.type ?? detectAgentFromCmd(r.tmux?.current_command);
}

export function printRow(r: ReconciledSession, showCmd: boolean): void {
  const statusIcon =
    r.status === 'live'
      ? kleur.green('●')
      : r.status === 'dead'
        ? kleur.red('✗')
        : r.status === 'untracked'
          ? kleur.yellow('?')
          : kleur.cyan('↻');
  const attached = r.tmux?.attached ? kleur.dim(' (attached)') : '';
  const task = r.registry?.task ?? kleur.dim('(unregistered)');
  const repo = r.registry?.repo ? kleur.dim(` · ${r.registry.repo.split('/').pop()}`) : '';
  const cmdSuffix = showCmd && r.tmux ? kleur.dim(` · cmd:${r.tmux.current_command}`) : '';
  console.log(`  ${statusIcon} ${r.name}${attached}${repo}${cmdSuffix}  ${kleur.dim('—')} ${task}`);
  for (const a of (r.registry?.agent_sessions ?? [])) {
    const idDisplay = a.id ? (a.id === 'pending' ? '(pending)' : a.id.slice(0, 8)) : '–';
    const bridgeDisplay = a.bridge ? `bridge=${a.bridge}` : '';
    const cwdDisplay = a.cwd ? `cwd=${a.cwd}` : '';
    const meta = [bridgeDisplay, cwdDisplay].filter(Boolean).join('  ');
    const paneRef = a.pane_id ?? `${a.window_index}.${a.pane_index}`;
    console.log(`    ${kleur.dim(paneRef.padEnd(6))} ${kleur.cyan(a.type.padEnd(8))} ${kleur.dim('id=')}${idDisplay}${meta ? kleur.dim('  ' + meta) : ''}`);
  }
}

/** Blocking sleep, so the flush sequence can wait for the TUI to open a dialog. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function strandedLabel(h: PaneHealth): string {
  return h === 'stuck-queued' ? 'queued, not submitted' : 'unsubmitted draft';
}

function printDoctorReport(findings: DoctorFinding[], fixMode: boolean): void {
  const total = findings.length;
  const stuckNow = findings.filter((f) => isStuck(f.health)); // skipped panes stay stuck → included
  const parked = findings.filter((f) => f.fixed === false && !isStuck(f.health)); // acted, left on dialog/menu/unknown
  const fixed = findings.filter((f) => f.fixed === true);
  const unknown = findings.filter((f) => f.health === 'unknown');
  console.log('');
  console.log(kleur.bold('  Session doctor'));
  console.log('');
  if (total === 0) {
    console.log(kleur.dim('  No live Claude sessions to check.'));
    console.log('');
    return;
  }
  const unknownNote =
    unknown.length > 0
      ? `\n  ${kleur.dim(`(${unknown.length} pane(s) unreadable — blank/stale capture; re-run to recheck)`)}`
      : '';
  if (stuckNow.length === 0 && parked.length === 0) {
    const suffix = fixMode && fixed.length > 0 ? kleur.dim(` (${fixed.length} flushed)`) : '';
    console.log(`  ${kleur.green('✓')} All ${total} Claude session(s) healthy — no stranded input.${suffix}${unknownNote}`);
    console.log('');
    return;
  }
  const attention = stuckNow.length + parked.length;
  console.log(`  ${kleur.yellow('⚠')} ${attention} of ${total} session(s) need attention:`);
  console.log('');
  for (const f of stuckNow) {
    const draft = f.draft ? kleur.dim(` — "${f.draft.slice(0, 60)}"`) : '';
    const note = f.skipped ? kleur.dim(` (skipped: ${f.skipped})`) : '';
    console.log(`  ${kleur.yellow('⚠')} ${f.name} ${kleur.dim(`[${strandedLabel(f.initialHealth)}]`)}${draft}${note}`);
  }
  for (const f of parked) {
    console.log(`  ${kleur.yellow('⚠')} ${f.name} ${kleur.dim(`[left on ${f.health} after flush — /rc it by hand]`)}`);
  }
  if (unknown.length > 0) {
    console.log(`  ${kleur.dim(`(${unknown.length} pane(s) unreadable — blank/stale capture; re-run to recheck)`)}`);
  }
  console.log('');
  if (fixMode) {
    const skippedN = stuckNow.filter((f) => f.skipped).length;
    const stillN = stuckNow.length - skippedN;
    const bits = [`flushed ${fixed.length}`];
    if (skippedN) bits.push(`skipped ${skippedN} (busy/unstable/slash — flush by hand)`);
    if (stillN) bits.push(`${stillN} still stuck`);
    if (parked.length) bits.push(`${parked.length} left on a dialog`);
    console.log(kleur.dim(`  ${bits.join(', ')}.`));
  } else {
    console.log(kleur.dim('  Fix: tomoji sessions doctor --fix   (submits drafts / flushes queues; keeps sessions connected)'));
  }
  console.log('');
}

export function buildSessionsCommand(): Command {
  const sessionsCmd = new Command('sessions')
    .alias('tmux')
    .description('Manage named tmux sessions with persistent metadata (repo, task, host)');

  sessionsCmd
    .command('list')
    .alias('ls')
    .description('Show all tmux sessions with registry metadata')
    .option('--json', 'Emit JSON for scripting', false)
    .option('--show-cmd', 'Include the inner running command in human output', false)
    .option('--socket <name>', 'Tmux socket name (default: server default)')
    .option('--search <query>', 'Filter by name OR task substring (case-insensitive)')
    .option('--by-agent', 'Group output by detected agent (claude/codex/hermes/openclaw/shell)', false)
    .action((opts: { json: boolean; showCmd: boolean; socket?: string; search?: string; byAgent: boolean }) => {
      const { rows } = loadReconciled(opts.socket);

      let filtered = rows;
      if (opts.search) {
        const q = opts.search.toLowerCase();
        filtered = filtered.filter(
          (r) =>
            r.name.toLowerCase().includes(q) ||
            (r.registry?.task ?? '').toLowerCase().includes(q),
        );
      }

      if (opts.json) {
        console.log(
          JSON.stringify(
            filtered.map((r) => ({
              name: r.name,
              status: r.status,
              repo: r.registry?.repo ?? null,
              task: r.registry?.task ?? null,
              attached: r.tmux?.attached ?? false,
              created_at: r.registry?.created_at ?? r.tmux?.created_at ?? null,
              previous_name: r.previous_name ?? null,
              cmd: r.tmux?.current_command ?? null,
            })),
            null,
            2,
          ),
        );
        return;
      }

      if (filtered.length === 0) {
        console.log(kleur.dim('  No sessions. Create one with: tomoji sessions new <name>'));
        return;
      }

      if (opts.byAgent) {
        const groups = new Map<string, typeof filtered>();
        for (const r of filtered) {
          const agent = primaryAgentType(r);
          if (!groups.has(agent)) groups.set(agent, []);
          groups.get(agent)!.push(r);
        }
        console.log('');
        console.log(kleur.bold('  Sessions (by agent)'));
        for (const [agent, agentRows] of [...groups.entries()].sort()) {
          console.log('');
          console.log(`  ${kleur.bold(`[${agent}]`)} (${agentRows.length})`);
          for (const r of agentRows) {
            printRow(r, opts.showCmd);
          }
        }
        console.log('');
        return;
      }

      console.log('');
      console.log(kleur.bold('  Sessions'));
      console.log('');
      for (const r of filtered) {
        printRow(r, opts.showCmd);
      }
      console.log('');
    });

  sessionsCmd
    .command('doctor')
    .description('Detect (and with --fix, flush) sessions stuck on an unsubmitted message')
    .option('--json', 'Emit JSON for scripting', false)
    .option('--fix', 'Flush stuck sessions (submit drafts / flush queues), never touching a working session', false)
    .option('--socket <name>', 'Tmux socket name')
    .action((opts: { json: boolean; fix: boolean; socket?: string }) => {
      if (!tmuxAvailable()) {
        console.error(kleur.red('Error: tmux is not installed or not on PATH'));
        process.exit(6);
      }
      const { rows } = loadReconciled(opts.socket);
      const targets: DoctorTarget[] = [];
      for (const r of rows) {
        // Only registered, live sessions. reconcile keys agent_sessions by
        // registry name, so 'renamed'/'untracked'/'dead' rows carry no usable
        // pane — adopt an untracked Claude session first to have it checked.
        if (
          (r.status !== 'live' && r.status !== 'renamed') ||
          !r.tmux ||
          r.tmux.pane_dead
        ) continue;
        for (const a of r.registry?.agent_sessions ?? []) {
          if (a.type !== 'claude') continue;
          const paneId = a.pane_id ?? `${r.name}:${a.window_index}.${a.pane_index}`;
          targets.push({ name: r.name, bridge: a.bridge ?? null, paneId });
        }
      }

      const deps: DoctorDeps = {
        targets,
        capture: (paneId) => tmuxCapturePane(paneId, opts.socket),
        sendKeys: (paneId, keys, enter) => tmuxSendKeysToTarget(paneId, keys, { enter, socket: opts.socket }),
        sleep: sleepSync,
        activityAgeMs: (paneId) => {
          const epoch = tmuxWindowActivityEpoch(paneId, opts.socket);
          // #{window_activity} is whole seconds; add 1s before converting so the
          // age is a conservative lower bound (never reports a busy pane as idle).
          return epoch === null ? null : Date.now() - (epoch + 1) * 1000;
        },
      };
      const findings = runDoctorCore(deps, { fix: opts.fix });

      if (opts.json) {
        console.log(JSON.stringify(findings, null, 2));
      } else {
        printDoctorReport(findings, opts.fix);
      }

      // Cron-friendly: non-zero exit when anything still needs attention — a
      // still-stranded session, or one that --fix acted on but could not resolve
      // to a healthy state (e.g. left on a dialog/menu). exitCode (not exit())
      // lets buffered stdout — notably the --json payload — flush first.
      const needsAttention = findings.filter((f) => isStuck(f.health) || f.fixed === false);
      process.exitCode = needsAttention.length > 0 ? 1 : 0;
    });

  sessionsCmd
    .command('new <name>')
    .alias('create')
    .description('Create a new named tmux session and register it')
    .option('--repo <path>', 'Working directory (defaults to cwd)')
    .option('--task <text>', 'What this session is for', '(unregistered)')
    .option('--cmd <command>', 'Command to run (default: shell)')
    .option('--socket <name>', 'Tmux socket name')
    .option('--no-attach', 'Do not attach after creation (default attaches if interactive)')
    .option('--force', 'Replace an existing session of the same name', false)
    .action(
      (
        rawName: string,
        opts: {
          repo?: string;
          task: string;
          cmd?: string;
          socket?: string;
          attach: boolean;
          force: boolean;
        },
      ) => {
        if (!rawName || !rawName.trim()) {
          console.error(kleur.red('Error: name is required'));
          process.exit(2);
        }
        const name = sanitizeSessionName(rawName);
        const repo = opts.repo ? path.resolve(opts.repo) : os.homedir();
        if (!fs.existsSync(repo)) {
          console.error(kleur.red(`Error: repo path does not exist: ${repo}`));
          process.exit(1);
        }
        if (!tmuxAvailable()) {
          console.error(kleur.red('Error: tmux is not installed or not on PATH'));
          process.exit(6);
        }
        try {
          launchAndRegisterSession({
            name,
            cwd: repo,
            spawnCmd: opts.cmd ?? null,
            registryCmd: opts.cmd ?? null,
            task: opts.task,
            host: os.hostname(),
            socket: opts.socket,
            force: opts.force,
            readinessDelayMs: opts.cmd ? SESSION_READY_DELAY_MS : 0,
            readinessError: 'tmux session exited before registration',
          });
        } catch (err) {
          console.error(kleur.red(`Error: ${(err as Error).message}`));
          process.exitCode = err instanceof SessionCollisionError ? 4 : 1;
          return;
        }

        console.log(`${kleur.green('✔')} Created session ${kleur.bold(name)} in ${kleur.dim(repo)}`);
        console.log(kleur.dim(`  Task: ${opts.task}`));

        if (opts.attach && process.stdin.isTTY) {
          tmuxAttachOrSwitch(name, opts.socket);
        } else {
          console.log(kleur.dim(`  Attach later: tmux attach -t =${name}`));
        }
      },
    );

  sessionsCmd
    .command('describe <name>')
    .alias('info')
    .description('Show full metadata for a session')
    .option('--task <text>', 'Update the task description')
    .option('--socket <name>', 'Tmux socket name')
    .option('--show-agents', 'Print the agent_sessions[] array as JSON')
    .action((name: string, opts: { task?: string; socket?: string; showAgents?: boolean }) => {
      normalizeTmuxSocket(opts.socket);
      const reg = readRegistry();
      const stored = reg.sessions[name];
      const directEntry = stored && entryMatchesSocket(stored, opts.socket) ? stored : undefined;
      const tmuxRows = tmuxAvailable() ? tmuxListSessions(opts.socket) : [];
      const namedRow = tmuxRows.find((r) => r.name === name);
      const identityOwners = namedRow
        ? findRegistryEntriesByTmuxIdentity(reg, namedRow, opts.socket)
        : [];
      if (identityOwners.length > 1) {
        console.error(kleur.red(`Error: session "${name}" has duplicate registry ownership`));
        process.exit(4);
      }
      const identityOwner = identityOwners[0];
      if (identityOwner && directEntry && identityOwner[0] !== name) {
        console.error(kleur.red(`Error: session "${name}" has duplicate registry ownership`));
        process.exit(4);
      }
      const entry = directEntry ?? identityOwner?.[1];
      const expectedRegistryName = identityOwner?.[0] ?? (directEntry ? name : null);
      const expectedRegistryEntry = entry
        ? JSON.stringify(entry)
        : null;
      const live = entry?.tmux_server_id
        ? tmuxRows.find((r) =>
            r.id === entry.tmux_session_id &&
            r.server_id === entry.tmux_server_id
          )
        : namedRow;
      if (!entry && !live) {
        console.error(kleur.red(`Error: session "${name}" not found`));
        process.exit(3);
      }
      if (opts.task !== undefined) {
        try {
          const regPath = sessionsRegistryPath();
          withRegistryLock(regPath, () => {
            const fresh = readRegistry(regPath);
            if (expectedRegistryName) {
              const lockedEntry = fresh.sessions[expectedRegistryName];
              if (JSON.stringify(lockedEntry ?? null) !== expectedRegistryEntry) {
                throw new Error(
                  `registry session "${expectedRegistryName}" changed before task update`,
                );
              }
            }
            const direct = fresh.sessions[name];
            assertEntryAvailableOnSocket(name, direct, opts.socket);
            const owners = live
              ? findRegistryEntriesByTmuxIdentity(fresh, live, opts.socket)
              : [];
            if (owners.length > 1) {
              throw new Error(`session "${name}" has duplicate registry ownership`);
            }
            const owner = owners[0];
            if (owner && direct && owner[0] !== name) {
              throw new Error(`session "${name}" has duplicate registry ownership`);
            }
            const targetName = live?.name ?? name;
            if (live && !tmuxListSessions(opts.socket).some((row) =>
              row.name === targetName &&
              row.id === live.id &&
              row.server_id === live.server_id
            )) {
              throw new Error('tmux session changed before registration');
            }
            const sourceName = owner?.[0] ?? name;
            const current = owner?.[1] ?? direct;
            const destination = fresh.sessions[targetName];
            if (targetName !== sourceName && destination) {
              throw new Error(`session "${targetName}" has duplicate registry ownership`);
            }
            if (sourceName !== targetName) delete fresh.sessions[sourceName];
            fresh.sessions[targetName] = {
              ...(current ?? {
                name: targetName,
                repo: null,
                host: os.hostname(),
                created_at: live?.created_at ?? new Date().toISOString(),
                cmd: null,
                tmux_session_id: live?.id ?? null,
                tmux_socket: normalizeTmuxSocket(opts.socket),
                tmux_socket_root: currentTmuxSocketRoot(),
                tmux_server_id: live?.server_id ?? null,
                agent_sessions: [],
              }),
              name: targetName,
              task: opts.task!,
            };
            writeRegistryLocked(regPath, fresh);
          });
        } catch (err) {
          console.error(kleur.red(`Error: ${(err as Error).message}`));
          process.exit(isSessionCollisionError(err) ? 4 : 1);
        }
        if (live) {
          try {
            tmuxSetUserOption(live.name, '@purpose', opts.task, opts.socket);
          } catch {
            /* best-effort */
          }
        }
        console.log(
          `${kleur.green('✔')} Updated task for ${kleur.bold(live?.name ?? name)}`,
        );
        return;
      }
      console.log('');
      console.log(`  ${kleur.bold(name)}`);
      console.log(`  ${kleur.dim('repo:')}       ${entry?.repo ?? kleur.dim('(none)')}`);
      console.log(`  ${kleur.dim('task:')}       ${entry?.task ?? kleur.dim('(unregistered)')}`);
      console.log(`  ${kleur.dim('host:')}       ${entry?.host ?? kleur.dim('(unknown)')}`);
      console.log(
        `  ${kleur.dim('created:')}    ${entry?.created_at ?? live?.created_at ?? '?'}`,
      );
      console.log(
        `  ${kleur.dim('tmux:')}       ${
          live && !live.pane_dead
            ? `live (id=${live.id}, attached=${live.attached})`
            : kleur.red('dead')
        }`,
      );
      if (live && !live.pane_dead) {
        console.log(`  ${kleur.dim('cmd:')}        ${live.current_command}`);
      }
      if (opts.showAgents) {
        console.log('');
        console.log(`  ${kleur.dim('agent_sessions:')}`);
        if (!entry?.agent_sessions || entry.agent_sessions.length === 0) {
          console.log(`    ${kleur.dim('(none — pane runs only shells, or no agent detected)')}`);
        } else {
          for (const a of entry.agent_sessions) {
            console.log(JSON.stringify(a, null, 2).split('\n').map((line) => `    ${line}`).join('\n'));
          }
        }
      }
      console.log('');
    });

  sessionsCmd
    .command('rename <oldName> <newName>')
    .description('Rename a tmux session and update the registry')
    .option('--socket <name>', 'Tmux socket name')
    .action((oldName: string, newName: string, opts: { socket?: string }) => {
      normalizeTmuxSocket(opts.socket);
      const sane = sanitizeSessionName(newName);
      const regPath = sessionsRegistryPath();
      let outcome: { code: number; message: string } | null;
      try {
        outcome = withRegistryLock(regPath, () => {
        const fresh = readRegistry(regPath);
        const rows = tmuxListSessions(opts.socket);
        const direct = fresh.sessions[oldName];
        const directEntry = direct && entryMatchesSocket(direct, opts.socket)
          ? direct
          : undefined;
        const namedRow = rows.find((row) => row.name === oldName);
        const identityOwners = namedRow
          ? findRegistryEntriesByTmuxIdentity(fresh, namedRow, opts.socket)
          : [];
        if (identityOwners.length > 1) {
          return {
            code: 4,
            message: `Error: session "${oldName}" has duplicate registry ownership`,
          };
        }
        const identityOwner = identityOwners[0];
        if (identityOwner && directEntry && identityOwner[0] !== oldName) {
          return {
            code: 4,
            message: `Error: session "${oldName}" has duplicate registry ownership`,
          };
        }
        const sourceName = identityOwner?.[0] ?? oldName;
        const ownedEntry = identityOwner?.[1] ?? directEntry;
        const identityRow = ownedEntry?.tmux_server_id
          ? rows.find((row) =>
              row.id === ownedEntry.tmux_session_id &&
              row.server_id === ownedEntry.tmux_server_id
            )
          : undefined;
        if (
          identityRow &&
          findRegistryEntriesByTmuxIdentity(fresh, identityRow, opts.socket).length > 1
        ) {
          return {
            code: 4,
            message: `Error: session "${oldName}" has duplicate registry ownership`,
          };
        }
        if (
          namedRow &&
          ownedEntry?.tmux_server_id &&
          (!identityRow || identityRow.id !== namedRow.id)
        ) {
          return {
            code: 4,
            message: `Error: session "${oldName}" is tracked by a different tmux server generation`,
          };
        }
        const tmuxRow = identityRow ?? namedRow;
        if (!tmuxRow && !ownedEntry) {
          return { code: 3, message: `Error: session "${oldName}" not found` };
        }
        const destination = fresh.sessions[sane];
        if (sane !== sourceName && destination) {
          return {
            code: 4,
            message: `Error: session "${sane}" is already tracked; choose another name`,
          };
        }
        const tmuxDestination = rows.find((row) => row.name === sane);
        if (
          tmuxDestination &&
          (
            !tmuxRow ||
            tmuxDestination.id !== tmuxRow.id ||
            tmuxDestination.server_id !== tmuxRow.server_id
          )
        ) {
          return {
            code: 4,
            message: `Error: tmux session "${sane}" already exists; choose another name`,
          };
        }
        const commitRegistryRename = () => {
          if (ownedEntry) {
            const entry = { ...ownedEntry, name: sane };
            if (sane !== sourceName) delete fresh.sessions[sourceName];
            fresh.sessions[sane] = entry;
            writeRegistryLocked(regPath, fresh);
          }
        };
        if (tmuxRow && tmuxRow.name !== sane) {
          commitWithTmuxRenameRollback(
            () => {
            tmuxRenameSessionByIdentity(
              tmuxRow.id,
              tmuxRow.server_id,
              sane,
              opts.socket,
              { expectedName: tmuxRow.name },
            );
            },
            commitRegistryRename,
            () => {
              tmuxRenameSessionByIdentity(
                tmuxRow.id,
                tmuxRow.server_id,
                tmuxRow.name,
                opts.socket,
                { expectedName: sane },
              );
            },
          );
        } else {
          commitRegistryRename();
        }
          return null;
        });
      } catch (err) {
        if (!isSessionCollisionError(err)) throw err;
        console.error(kleur.red(`Error: ${(err as Error).message}`));
        process.exit(4);
      }
      if (outcome) {
        console.error(kleur.red(outcome.message));
        process.exit(outcome.code);
      }
      console.log(`${kleur.green('✔')} Renamed ${oldName} → ${sane}`);
    });

  sessionsCmd
    .command('kill <name>')
    .alias('rm')
    .description('Kill a tmux session and remove it from the registry')
    .option('--force', 'Kill even if attached', false)
    .option('--yes', 'Alias for --force (toolkit-wide convention)', false)
    .option('--socket <name>', 'Tmux socket name')
    .action((name: string, opts: { force: boolean; yes: boolean; socket?: string }) => {
      normalizeTmuxSocket(opts.socket);
      const force = opts.force || opts.yes;
      if (!tmuxAvailable()) {
        console.error(kleur.red('Error: tmux is not installed — refusing to kill.'));
        process.exit(6);
      }
      const regPath = sessionsRegistryPath();
      const outcome = withRegistryLock(regPath, () => {
        const fresh = readRegistry(regPath);
        const tmuxRows = tmuxListSessions(opts.socket);
        const namedRow = tmuxRows.find((r) => r.name === name);
        const stored = fresh.sessions[name];
        const scopedEntry = stored && entryMatchesSocket(stored, opts.socket) ? stored : undefined;
        const identityOwners = namedRow
          ? findRegistryEntriesByTmuxIdentity(fresh, namedRow, opts.socket)
          : [];
        if (identityOwners.length > 1) {
          return {
            code: 4,
            message: `Error: session "${name}" has duplicate registry ownership`,
          };
        }
        const identityOwner = identityOwners[0];
        if (identityOwner && scopedEntry && identityOwner[0] !== name) {
          return {
            code: 4,
            message: `Error: session "${name}" has duplicate registry ownership`,
          };
        }
        const ownedEntry = identityOwner?.[1] ?? scopedEntry;
        const identityRow = ownedEntry?.tmux_server_id
          ? tmuxRows.find((row) =>
              row.id === ownedEntry.tmux_session_id &&
              row.server_id === ownedEntry.tmux_server_id
            )
          : undefined;
        if (
          identityRow &&
          findRegistryEntriesByTmuxIdentity(fresh, identityRow, opts.socket).length > 1
        ) {
          return {
            code: 4,
            message: `Error: session "${name}" has duplicate registry ownership`,
          };
        }
        if (
          namedRow &&
          ownedEntry?.tmux_server_id &&
          (!identityRow || identityRow.id !== namedRow.id)
        ) {
          return {
            code: 4,
            message: `Error: session "${name}" is tracked by a different tmux server generation`,
          };
        }
        const live = identityRow ?? namedRow;
        const registryName = identityOwner?.[0] ?? (scopedEntry ? name : undefined);
        if (!live && !registryName) {
          return { code: 3, message: `Error: session "${name}" not found` };
        }
        if (live?.attached && !force) {
          return {
            code: 1,
            message: `Error: session "${name}" is attached. Use --force to kill anyway.`,
          };
        }
        if (live && registryName) {
          const originalEntry = fresh.sessions[registryName];
          const backupName = sanitizeSessionName(
            `kill-backup-${Date.now().toString(36)}-${process.pid}-${live.name}`,
          );
          commitWithReversibleTmuxRemoval(
            () => {
              tmuxRenameSessionByIdentity(
                live.id,
                live.server_id,
                backupName,
                opts.socket,
                { requireDetached: !force, expectedName: live.name },
              );
            },
            () => {
              delete fresh.sessions[registryName];
              writeRegistryLocked(regPath, fresh);
            },
            () => {
              tmuxKillSessionByIdentity(
                live.id,
                live.server_id,
                opts.socket,
                { requireDetached: !force },
              );
            },
            () => {
              fresh.sessions[registryName] = originalEntry;
              writeRegistryLocked(regPath, fresh);
            },
            () => {
              tmuxRenameSessionByIdentity(
                live.id,
                live.server_id,
                live.name,
                opts.socket,
                { expectedName: backupName },
              );
            },
          );
        } else if (live) {
          tmuxKillSessionByIdentity(
            live.id,
            live.server_id,
            opts.socket,
            { requireDetached: !force },
          );
        } else if (registryName) {
          delete fresh.sessions[registryName];
          writeRegistryLocked(regPath, fresh);
        }
        return null;
      });
      if (outcome) {
        console.error(kleur.red(outcome.message));
        process.exit(outcome.code);
      }
      console.log(`${kleur.green('✔')} Killed ${name}`);
    });

  sessionsCmd
    .command('adopt <name>')
    .description('Register an existing tmux session into the registry')
    .option('--task <text>', 'Task description', '(unregistered)')
    .option('--repo <path>', "Working directory (default: tmux session's start dir if known)")
    .option('--socket <name>', 'Tmux socket name')
    .option('--agent <type>', 'Declare agent type (claude/codex/hermes/openclaw/cursor) for the running pane')
    .option('--id <id>', 'Declare agent session id (e.g., claude conversation UUID)')
    .option('--bridge <bridge>', 'Declare claude bridge name (--remote-control value)')
    .option('--cwd <path>', 'Declare cwd of the agent process')
    .action((name: string, opts: { task: string; repo?: string; socket?: string; agent?: string; id?: string; bridge?: string; cwd?: string }) => {
      normalizeTmuxSocket(opts.socket);
      const tmuxRows = tmuxAvailable() ? tmuxListSessions(opts.socket) : [];
      const live = tmuxRows.find((r) => r.name === name);
      if (!live || live.pane_dead) {
        console.error(kleur.red(`Error: tmux session "${name}" not found`));
        process.exit(3);
      }
      const validTypes = ['claude', 'codex', 'hermes', 'openclaw', 'cursor'];
      if (opts.agent && !validTypes.includes(opts.agent)) {
        console.error(`Invalid --agent value: ${opts.agent}. Must be one of: ${validTypes.join(', ')}`);
        process.exit(2);
      }
      let declaredAgent: AgentSession | null = null;
      let declaredClaudeIdentity:
        | { process_id: number; process_started_at: string }
        | null = null;
      if (opts.agent) {
        const firstPane = listAllPanes(opts.socket).find((p) => p.session_name === name);
        if (!firstPane) {
          console.warn(`Adopted ${name} but found no live panes — skipping --agent metadata.`);
        } else {
          if (opts.agent === 'claude' && opts.id) {
            const detected = detectAgentInPane({
              pane_id: firstPane.pane_id,
              window_index: firstPane.window_index,
              pane_index: firstPane.pane_index,
              pane_pid: firstPane.pane_pid,
              ps_lines: snapshotPs(),
              now_iso: new Date().toISOString(),
            });
            if (
              detected?.type !== 'claude' ||
              detected.process_id == null ||
              !detected.process_started_at
            ) {
              console.error(
                kleur.red(
                  'Error: could not verify the running Claude process for the declared session id',
                ),
              );
              process.exit(1);
            }
            declaredClaudeIdentity = {
              process_id: detected.process_id,
              process_started_at: detected.process_started_at,
            };
          }
          declaredAgent = {
            pane_id: firstPane.pane_id,
            window_index: firstPane.window_index,
            pane_index: firstPane.pane_index,
            type: opts.agent as AgentSession['type'],
            id: opts.id ?? null,
            process_id: declaredClaudeIdentity?.process_id ?? null,
            process_started_at: declaredClaudeIdentity?.process_started_at ?? null,
            bridge: opts.bridge ?? null,
            cwd: opts.cwd ?? null,
            detected_at: new Date().toISOString(),
          };
        }
      }
      let adoptedTask = opts.task;
      try {
        const regPath = sessionsRegistryPath();
        withRegistryLock(regPath, () => {
          const fresh = fs.existsSync(regPath) ? readRegistry(regPath) : emptyRegistry();
          const direct = fresh.sessions[name];
          assertEntryAvailableOnSocket(name, direct, opts.socket);
          assertEntryDoesNotOwnAnotherTmuxIdentity(name, direct, live, tmuxRows);
          const exact = findLiveSpawnedSession(
            name,
            live.id,
            live.server_id,
            opts.socket,
          );
          if (!exact) throw new Error('tmux session changed before it could be adopted');
          if (declaredAgent && declaredClaudeIdentity) {
            const pane = listAllPanes(opts.socket).find((candidate) =>
              candidate.session_id === live.id &&
              candidate.server_id === live.server_id &&
              candidate.window_index === declaredAgent!.window_index &&
              candidate.pane_index === declaredAgent!.pane_index
            );
            const detected = pane
              ? detectAgentInPane({
                  pane_id: pane.pane_id,
                  window_index: pane.window_index,
                  pane_index: pane.pane_index,
                  pane_pid: pane.pane_pid,
                  ps_lines: snapshotPs(),
                  now_iso: new Date().toISOString(),
                })
              : null;
            if (
              detected?.type !== 'claude' ||
              detected.process_id !== declaredClaudeIdentity.process_id ||
              detected.process_started_at !== declaredClaudeIdentity.process_started_at
            ) {
              throw new Error(
                'running Claude process changed before its declared session id could be recorded',
              );
            }
          }
          const owners = findRegistryEntriesByTmuxIdentity(fresh, live, opts.socket);
          if (owners.length > 1) {
            throw new Error(`session "${name}" has duplicate registry ownership`);
          }
          const owner = owners[0];
          if (owner && direct && owner[0] !== name) {
            throw new Error(`session "${name}" has duplicate registry ownership`);
          }
          const sourceName = owner?.[0] ?? name;
          const current = owner?.[1] ?? direct;
          const sameIdentity = Boolean(
            current &&
            current.tmux_session_id === live.id &&
            current.tmux_server_id === live.server_id,
          );
          // Keep the human-authored task even when the tmux identity changed
          // (a reboot takeover): the description belongs to the named work,
          // not to a tmux server incarnation. Losing it on every reboot is how
          // a fleet ends up reading "(unregistered)" across the board.
          adoptedTask = current && opts.task === '(unregistered)'
            ? current.task
            : opts.task;

          // Capture a replayable launch spec from the live pane so `resurrect`
          // can bring this session back after a reboot. Without this, adopted
          // sessions store cmd/repo = null and are silently un-resurrectable —
          // the exact gap that left a 22-session fleet stranded on 2026-07-28.
          // `cmd` and `repo` are only meaningful together — replaying a
          // command from the wrong directory is worse than not replaying it
          // (a `claude --resume <uuid>` launched from the wrong cwd resolves
          // no transcript and comes back empty). So choose them as a PAIR.
          //
          // Keep the stored pair when this is the same live session and it
          // already has an exact command; otherwise take the fresh capture.
          // On a takeover the old row has no cmd by definition (the identity
          // guard refuses when it does), so its repo belongs to a session that
          // no longer exists and must not be carried over.
          const captured = captureLaunchSpecForPane(name, opts.socket);
          const launch = sameIdentity && current?.cmd
            ? { cmd: current.cmd, repo: current.repo }
            : captured;
          if (sourceName !== name) delete fresh.sessions[sourceName];
          fresh.sessions[name] = {
            name,
            repo: opts.repo
              ? path.resolve(opts.repo)
              // Fall back to a stored repo only when the capture yielded none
              // and the identity is unchanged (e.g. an earlier `--repo`).
              : launch.repo ?? (sameIdentity ? current?.repo ?? null : null),
            task: adoptedTask,
            host: os.hostname(),
            created_at: sameIdentity ? current!.created_at : live.created_at,
            cmd: launch.cmd,
            tmux_session_id: live.id,
            tmux_socket: normalizeTmuxSocket(opts.socket),
            tmux_socket_root: currentTmuxSocketRoot(),
            tmux_server_id: live.server_id,
            agent_sessions: declaredAgent
              ? [declaredAgent]
              : sameIdentity
                ? current!.agent_sessions
                : [],
          };
          writeRegistryLocked(regPath, fresh);
        });
      } catch (err) {
        console.error(kleur.red(`Error: ${(err as Error).message}`));
        process.exit(isSessionCollisionError(err) ? 4 : 1);
      }
      try {
        tmuxSetUserOption(name, '@purpose', adoptedTask, opts.socket);
      } catch {
        /* best-effort */
      }
      console.log(`${kleur.green('✔')} Adopted ${name}`);
    });

  sessionsCmd
    .command('prune')
    .description(
      'Drop entries whose tmux identity is gone, except resurrectable ones ' +
      '(dead rows that still hold a replayable cmd); preserve retained all-dead rows',
    )
    .option('--socket <name>', 'Tmux socket name')
    .option(
      '--include-resurrectable',
      'Also drop dead entries that still carry a replayable cmd (destroys reboot-recovery data)',
      false,
    )
    .action((opts: { socket?: string; includeResurrectable: boolean }) => {
      normalizeTmuxSocket(opts.socket);
      if (!tmuxAvailable()) {
        console.error(kleur.red('Error: tmux is not installed — refusing to prune to avoid data loss.'));
        process.exit(6);
      }
      const regPath = sessionsRegistryPath();
      const result = withRegistryLock(regPath, () => {
        const fresh = readRegistry(regPath);
        const tmuxRows = tmuxListSessions(opts.socket);
        let count = 0;
        const kept: string[] = [];
        for (const [name, entry] of Object.entries(fresh.sessions)) {
          if (!entryMatchesSocket(entry, opts.socket)) continue;
          if (entryHasAnyTmuxSession(entry, tmuxRows)) continue;
          // A dead row that still holds `cmd` is the ONLY record of how to
          // bring that session back — dropping it silently is how a reboot
          // becomes unrecoverable. Keep it unless explicitly told otherwise.
          if (!opts.includeResurrectable && entry.cmd) {
            kept.push(name);
            continue;
          }
          delete fresh.sessions[name];
          count += 1;
        }
        if (count > 0) writeRegistryLocked(regPath, fresh);
        return { count, kept };
      });
      console.log(
        result.count === 0
          ? kleur.dim('  Nothing to prune.')
          : `${kleur.green('✔')} Pruned ${result.count} dead entries`,
      );
      if (result.kept.length > 0) {
        console.log(
          kleur.yellow(`  ⚠ Kept ${result.kept.length} resurrectable dead entr` +
            `${result.kept.length === 1 ? 'y' : 'ies'} (still replayable):`),
        );
        for (const name of result.kept) console.log(`      ${kleur.dim('•')} ${name}`);
        console.log(
          kleur.dim('      Run `tomoji sessions resurrect` to restore them, or ') +
          kleur.dim('`--include-resurrectable` to drop them anyway.'),
        );
      }
    });

  sessionsCmd
    .command('reclaim')
    .description('Take ownership of the registry on this host after a rename (re-stamps hostname + machine id)')
    .option('--yes', 'Skip the confirmation prompt (for non-interactive use)', false)
    .action(async (opts: { yes?: boolean }) => {
      if (!opts.yes) {
        console.log(
          `Reclaim re-stamps the registry to THIS host (${normalizeHostname(os.hostname())}).\n` +
            `  ${kleur.yellow('⚠')} Don't reclaim if another machine shares this home directory ` +
            `(Dropbox/iCloud/NFS) — the registry is per-host and reclaiming would hijack it.`,
        );
        const { ok } = await prompts({
          type: 'confirm',
          name: 'ok',
          message: 'Take ownership on this host?',
          initial: false,
        });
        if (!ok) {
          console.log(kleur.dim('  Aborted — registry unchanged.'));
          return;
        }
      }

      const reg = reclaimRegistry();
      const n = Object.keys(reg.sessions).length;
      console.log(
        `${kleur.green('✔')} Reclaimed registry for this host (${n} session${n === 1 ? '' : 's'} preserved).`,
      );
    });

  sessionsCmd
    .command('attach <name>')
    .alias('a')
    .description('Attach to a tmux session (or switch-client if inside tmux)')
    .option('--socket <name>', 'Tmux socket name')
    .action((name: string, opts: { socket?: string }) => {
      normalizeTmuxSocket(opts.socket);
      if (!tmuxAvailable()) {
        console.error(kleur.red('Error: tmux is not installed'));
        process.exit(6);
      }
      if (!tmuxSessionExists(name, opts.socket)) {
        console.error(kleur.red(`Error: session "${name}" not found`));
        process.exit(3);
      }
      tmuxAttachOrSwitch(name, opts.socket);
    });

  sessionsCmd
    .command('exec <name> <cmd...>')
    .description('Send a command to a running session, interrupting any running process first')
    .option('--socket <name>', 'Tmux socket name')
    .option('--no-interrupt', 'Do not send Ctrl-C before the new command')
    .action(async (name: string, cmdArgs: string[], opts: { socket?: string; interrupt: boolean }) => {
      normalizeTmuxSocket(opts.socket);
      if (!tmuxSessionExists(name, opts.socket)) {
        console.error(kleur.red(`Error: session "${name}" not found`));
        process.exit(3);
      }
      if (opts.interrupt) {
        tmuxSendKeys(name, 'C-c', { socket: opts.socket });
        await new Promise((r) => setTimeout(r, 500));
      }
      tmuxSendKeys(name, cmdArgs.join(' '), { enter: true, socket: opts.socket });
      console.log(`${kleur.green('✔')} Sent to ${name}: ${cmdArgs.join(' ')}`);
    });

  sessionsCmd
    .command('resurrect')
    .description('Recreate dead sessions from the registry (use after a reboot)')
    .option('--dry-run', 'Show what would be done without doing it', false)
    .option('--force', 'Replace an attached retained dead session', false)
    .option('--socket <name>', 'Tmux socket name')
    .option(
      '--resume-mode <mode>',
      'Answer Claude\'s resume prompt automatically: ask | summary | full',
      'ask',
    )
    .action((opts: {
      dryRun: boolean; force: boolean; socket?: string; resumeMode: string;
    }) => {
      normalizeTmuxSocket(opts.socket);
      if (!isResumeMode(opts.resumeMode)) {
        console.error(
          kleur.red(`Error: invalid --resume-mode "${opts.resumeMode}" ` +
            `(expected: ${RESUME_MODES.join(' | ')})`),
        );
        process.exit(2);
      }
      if (!opts.dryRun && !tmuxAvailable()) {
        console.error(kleur.red('Error: tmux is not installed — refusing to resurrect.'));
        process.exit(6);
      }
      const regPath = sessionsRegistryPath();
      const dead = withRegistryLock(regPath, () => {
        const fresh = readRegistry(regPath);
        const tmuxRows = tmuxAvailable() ? tmuxListSessions(opts.socket) : [];
        return Object.values(fresh.sessions)
          .filter((entry) => entryMatchesSocket(entry, opts.socket))
          .filter((entry) => !entryHasLiveTmuxSession(entry, tmuxRows))
          .map((entry) => ({ ...entry }));
      });
      if (dead.length === 0) {
        console.log(kleur.dim('  Nothing to resurrect.'));
        return;
      }
      console.log(
        kleur.bold(`  ${opts.dryRun ? 'Would resurrect' : 'Resurrecting'} ${dead.length} session(s):`),
      );
      let succeeded = 0;
      let failed = 0;
      let collisionFailures = 0;
      // Sessions that could plausibly show Claude's resume prompt. Typing into
      // the others is all downside: a codex/hermes/openclaw pane or a bare
      // shell can never produce a true positive, but a false one sends Enter
      // into a live agent. The boot plist runs `--resume-mode summary`, so
      // this path is the recommended unattended config, not a rare opt-in.
      const resumeCandidates: string[] = [];
      const shellOnlyRestores: string[] = [];
      let resumeWatchFailures = 0;
      for (const e of dead) {
        console.log(`  ${kleur.dim('•')} ${e.name}  ${kleur.dim(e.repo ?? '(no repo)')}`);
        if (opts.dryRun) continue;
        let restoredAsShell = false;
        try {
          withRegistryLock(regPath, () => {
            const freshRegistry = readRegistry(regPath);
            const current = freshRegistry.sessions[e.name];
            if (
              !current ||
              current.created_at !== e.created_at ||
              current.cmd !== e.cmd ||
              current.repo !== e.repo ||
              current.tmux_session_id !== e.tmux_session_id ||
              current.tmux_server_id !== e.tmux_server_id ||
              !entryMatchesSocket(current, opts.socket)
            ) {
              throw new Error('registry entry changed during resurrection');
            }
            if (
              current.tmux_session_id &&
              current.tmux_server_id &&
              findRegistryEntriesByIdentity(
                freshRegistry,
                current.tmux_session_id,
                current.tmux_server_id,
                opts.socket,
              ).length > 1
            ) {
              throw new Error(
                `session "${current.name}" has duplicate registry ownership`,
              );
            }

            const resurrectCmd = current.cmd
              ? normalizeClaudeRemoteControlCommand(current.cmd)
              : null;
            if (current.cmd !== resurrectCmd) {
              current.cmd = resurrectCmd;
              writeRegistryLocked(regPath, freshRegistry);
            }

            // A null cmd is legitimate: `sessions new <name>` without `--cmd`
            // is a deliberate shell session, and restoring it as a shell is
            // correct. It is only surprising for an *agent* session whose row
            // never captured a command — and the two are indistinguishable
            // here — so recreate it either way and flag it in the summary.
            // Recorded, not reported, here: this runs inside the lock and
            // before the repo check and tmuxNewSession, so an entry that goes
            // on to FAIL would otherwise be announced as restored too.
            restoredAsShell = !resurrectCmd;

            // NOTE: we deliberately do NOT re-validate `resurrectCmd` as a
            // simple argv here. It looks like a cheap hardening win — the
            // registry is a plain JSON file and `resurrect` can run unattended
            // at login — but `sessions new --cmd "cd x && npm run dev"` is a
            // documented, supported form that stores raw shell (tmux runs it
            // through `sh -c` either way). A stored command that came from the
            // user and one injected into the JSON are indistinguishable, so
            // the check cannot close the class; it would only break the
            // feature, and at boot time. The capture path guarantees simple
            // argv for what IT writes, which is the part this PR is
            // responsible for. Registry writes remain same-user-trusted,
            // exactly as they were before.

            if (!current.repo || !fs.existsSync(current.repo)) {
              throw new Error('repo missing');
            }

            const tmuxRows = tmuxListSessions(opts.socket);
            const retainedByIdentity =
              current.tmux_session_id && current.tmux_server_id
                ? tmuxRows.find((row) =>
                    row.id === current.tmux_session_id &&
                    row.server_id === current.tmux_server_id
                  )
                : undefined;
            const retainedByName = tmuxRows.find(
              (row) => row.name === current.name,
            );
            if (
              retainedByIdentity &&
              retainedByName &&
              (
                retainedByIdentity.id !== retainedByName.id ||
                retainedByIdentity.server_id !== retainedByName.server_id
              )
            ) {
              throw new SessionCollisionError(
                `tmux session name "${current.name}" is already used by a ` +
                'different retained session',
              );
            }
            const retained = retainedByIdentity ?? retainedByName;
            if (retained) {
              const retainedOwners = findRegistryEntriesByTmuxIdentity(
                freshRegistry,
                retained,
                opts.socket,
              );
              if (retainedOwners.length > 1) {
                throw new Error(
                  `session "${current.name}" has duplicate registry ownership`,
                );
              }
              const retainedOwner = retainedOwners[0];
              if (retainedOwner && retainedOwner[0] !== e.name) {
                throw new Error(
                  `retained tmux session "${retained.name}" is owned by registry ` +
                  `session "${retainedOwner[0]}"; refusing to replace it`,
                );
              }
            }
            if (retained && !retained.pane_dead) {
              throw new SessionCollisionError(
                `tmux session name "${current.name}" is already in use`,
              );
            }
            const retainedMatchesRegistry = Boolean(
              retained &&
              current.tmux_server_id &&
              current.tmux_session_id === retained.id &&
              current.tmux_server_id === retained.server_id,
            );
            if (retained && !retainedMatchesRegistry && !opts.force) {
              throw new Error(
                `retained dead session "${current.name}" has unknown or different ` +
                'tmux provenance; use --force to replace it',
              );
            }
            if (retained?.attached && !opts.force) {
              throw new Error(
                `retained dead session "${current.name}" is attached; use --force to replace it`,
              );
            }

            let backup: {
              id: string;
              server_id: string;
              name: string;
              originalName: string;
            } | null = null;
            if (retained) {
              const backupName = sanitizeSessionName(
                `resurrect-backup-${Date.now().toString(36)}-${process.pid}-${current.name}`,
              );
              tmuxRenameSessionByIdentity(
                retained.id,
                retained.server_id,
                backupName,
                opts.socket,
                {
                  requireDetached: !opts.force,
                  requireAllPanesDead: true,
                  expectedName: retained.name,
                },
              );
              backup = {
                id: retained.id,
                server_id: retained.server_id,
                name: backupName,
                originalName: retained.name,
              };
            }

            let spawned: ReturnType<typeof tmuxNewSession> | null = null;
            try {
              spawned = tmuxNewSession({
                name: current.name,
                cwd: current.repo,
                cmd: resurrectCmd,
                socket: opts.socket,
              });
              try {
                tmuxSetUserOption(current.name, '@purpose', current.task, opts.socket);
              } catch {
                /* best-effort */
              }
              // tmux may briefly retain a pane whose command already exited,
              // especially when remain-on-exit is configured.
              sleepSync(SESSION_READY_DELAY_MS);
              const live = findLiveSpawnedSession(
                current.name,
                spawned.id,
                spawned.server_id,
                opts.socket,
              );
              if (!live) {
                throw new Error('tmux session exited before registration');
              }

              freshRegistry.sessions[e.name] = {
                ...current,
                tmux_session_id: spawned.id,
                tmux_socket: normalizeTmuxSocket(opts.socket),
                tmux_socket_root: currentTmuxSocketRoot(),
                tmux_server_id: spawned.server_id,
                created_at: new Date().toISOString(),
                agent_sessions: [],
              };
              writeRegistryLocked(regPath, freshRegistry);
              const committedBackup = backup;
              backup = null;
              if (committedBackup) {
                try {
                  tmuxKillSessionByIdentity(
                    committedBackup.id,
                    committedBackup.server_id,
                    opts.socket,
                    {
                      requireDetached: !opts.force,
                      requireAllPanesDead: true,
                    },
                  );
                } catch (cleanupErr) {
                  console.warn(
                    `Warning: replacement committed, but retained backup ` +
                    `"${committedBackup.name}" could not be removed: ` +
                    `${(cleanupErr as Error).message}`,
                  );
                }
              }
            } catch (err) {
              let message = (err as Error).message;
              if (spawned) {
                try {
                  cleanupSpawnedTmuxSession(spawned, opts.socket);
                } catch (cleanupErr) {
                  message += `; replacement cleanup failed: ${(cleanupErr as Error).message}`;
                }
              }
              if (backup) {
                try {
                  tmuxRenameSessionByIdentity(
                    backup.id,
                    backup.server_id,
                    backup.originalName,
                    opts.socket,
                    { expectedName: backup.name },
                  );
                } catch (restoreErr) {
                  message +=
                    `; retained session remains as "${backup.name}": ` +
                    `${(restoreErr as Error).message}`;
                }
              }
              throw new Error(message);
            }
          });
          succeeded += 1;
          if (restoredAsShell) shellOnlyRestores.push(e.name);
          // Exclude on a POSITIVELY known non-Claude binary rather than
          // requiring a known-Claude one: the documented raw-shell form
          // `cd /repo && claude --resume y` resolves to null, and that is a
          // real Claude session we must still answer for.
          const restoredBinary = e.cmd ? resolveAgentBinary(e.cmd) : null;
          const knownNonClaude =
            restoredBinary !== null && restoredBinary !== 'claude';
          if (e.cmd && !knownNonClaude) resumeCandidates.push(e.name);
        } catch (err) {
          console.log(`    ${kleur.red('✗')} failed: ${(err as Error).message}`);
          if (isSessionCollisionError(err)) collisionFailures += 1;
          failed += 1;
        }
      }
      if (!opts.dryRun) {
        console.log('');
        console.log(`  ${kleur.green('✔')} ${succeeded} resurrected${failed > 0 ? `, ${kleur.red(failed)} failed` : ''}`);

        // Restored, but as a bare shell — correct for a deliberate shell
        // session, and the signal you need if it was supposed to be an agent.
        if (shellOnlyRestores.length > 0) {
          console.log(
            kleur.yellow(
              `  ⚠ ${shellOnlyRestores.length} restored as a plain shell ` +
              '(no stored command): ' + shellOnlyRestores.join(', '),
            ),
          );
          console.log(
            kleur.dim('      If one of these should run an agent, adopt it ') +
            kleur.dim('while it is running to capture the command.'),
          );
        }

        // A large resumed conversation blocks on Claude's "summary or full?"
        // prompt. Unattended callers (the boot agent) must clear it or the
        // fleet comes back parked.
        if (opts.resumeMode !== 'ask' && resumeCandidates.length > 0) {
          // The budget covers the whole batch, and the sessions were spawned
          // sequentially, so a large fleet on a cold boot needs longer than a
          // fixed 30s — the last Claude to start has barely begun rendering.
          const timeoutMs = Math.min(
            RESUME_DIALOG_MAX_TIMEOUT_MS,
            Math.max(
              RESUME_DIALOG_TIMEOUT_MS,
              resumeCandidates.length * RESUME_DIALOG_PER_SESSION_MS,
            ),
          );
          console.log(
            kleur.dim(`  … watching ${resumeCandidates.length} session(s) for ` +
              `Claude's resume prompt (up to ${Math.round(timeoutMs / 1000)}s)`),
          );
          const outcome = answerResumeDialogs({
            names: resumeCandidates,
            mode: opts.resumeMode,
            timeoutMs,
            // `=name:` — EXACT session, active pane. Without the `=`, tmux
            // falls back to prefix matching, so if a watched session died
            // during the watch and a live session has its name as a prefix
            // (`hermes` vs `hermes-debugging`), capture would return the
            // sibling's frame and Enter would be typed into that unrelated
            // live agent. The trailing colon is still required: a bare name
            // is not a valid send-keys target on tmux 3.x.
            capture: (name) => tmuxCapturePane(`=${name}:`, opts.socket),
            sendKeys: (name, keys) => {
              for (const key of keys) {
                tmuxSendKeysToTarget(`=${name}:`, key, { socket: opts.socket });
              }
            },
            paneAlive: (name) => tmuxSessionExists(name, opts.socket),
            sleep: sleepSync,
            now: () => Date.now(),
          });
          if (outcome.answered.length > 0) {
            console.log(
              `  ${kleur.green('✔')} answered resume prompt (${opts.resumeMode}) ` +
              `for ${outcome.answered.length} session(s)`,
            );
          }
          // Report every other outcome too. An unattended restore that
          // silently answered nothing is indistinguishable from success, and
          // leaves the fleet parked at the prompt — the exact failure this
          // feature exists to prevent.
          // `failed` and `vanished` are hard failures of the thing the caller
          // asked for, so they must reach the exit code — otherwise
          // `resurrect --resume-mode summary && notify-ok` reports success
          // while a session sits parked at the prompt. `unsettled`/`timedOut`
          // deliberately do NOT: a session that never prompted is the normal
          // healthy case, and failing on it would cry wolf on every restore.
          if (outcome.failed.length > 0) {
            console.log(
              `  ${kleur.red('✗')} could not send keys to: ${outcome.failed.join(', ')}`,
            );
            resumeWatchFailures += outcome.failed.length;
          }
          if (outcome.vanished.length > 0) {
            console.log(
              kleur.yellow(`  ⚠ pane disappeared while waiting: ${outcome.vanished.join(', ')}`),
            );
            resumeWatchFailures += outcome.vanished.length;
          }
          if (outcome.timedOut && outcome.unsettled.length > 0) {
            console.log(
              kleur.yellow(
                `  ⚠ timed out after ${Math.round(timeoutMs / 1000)}s with ` +
                `${outcome.unsettled.length} session(s) still unsettled: ` +
                `${outcome.unsettled.join(', ')}`,
              ),
            );
            console.log(
              kleur.dim('      They may still be waiting at the resume prompt — ') +
              kleur.dim('attach and answer it, or re-run with a longer wait.'),
            );
          }
        }

        if (failed > 0) {
          process.exitCode = collisionFailures === failed ? 4 : 1;
        } else if (resumeWatchFailures > 0) {
          // Every session was recreated, but the resume prompt was not
          // answered for some of them.
          process.exitCode = 1;
        }
      }
    });

  sessionsCmd
    .command('setup')
    .description('Interactive triage of existing tmux sessions — name + task per session')
    .option(
      '--auto-adopt-all',
      'Adopt every untracked session with placeholder task (no prompts)',
      false,
    )
    .option('--socket <name>', 'Tmux socket name')
    .action(async (opts: { autoAdoptAll: boolean; socket?: string }) => {
      if (!opts.autoAdoptAll && !process.stdin.isTTY) {
        console.error(
          kleur.red(
            'Error: setup needs an interactive terminal. Use --auto-adopt-all for non-interactive use.',
          ),
        );
        process.exit(2);
      }
      if (!tmuxAvailable()) {
        console.error(kleur.red('Error: tmux is not installed — refusing to run setup.'));
        process.exit(6);
      }
      const { reg, rows } = loadReconciled(opts.socket);
      if (rows.length === 0) {
        console.log(kleur.dim('  No sessions to triage.'));
        return;
      }
      let updated = 0;
      for (const r of rows) {
        // Skip already-known live sessions
        if (r.status === 'live' && r.registry?.task && r.registry.task !== '(unregistered)') continue;

        // Auto-adopt path (no prompts)
        if (opts.autoAdoptAll) {
          if (!r.tmux || r.tmux.pane_dead) continue;
          const tmux = r.tmux;
          const sourceName = r.previous_name ?? r.name;
          const regPath = sessionsRegistryPath();
          withRegistryLock(regPath, () => {
            const fresh = readRegistry(regPath);
            const current = fresh.sessions[sourceName];
            assertEntryAvailableOnSocket(sourceName, current, opts.socket);
            assertEntryDoesNotOwnAnotherTmuxIdentity(
              sourceName,
              current,
              tmux,
              tmuxListSessions(opts.socket),
            );
            const owners = findRegistryEntriesByTmuxIdentity(
              fresh,
              tmux,
              opts.socket,
            );
            assertExpectedRegistryOwner(r.name, owners, sourceName);
            const sameIdentity = Boolean(
              current &&
              current.tmux_session_id === tmux.id &&
              current.tmux_server_id === tmux.server_id,
            );
            const destination = fresh.sessions[r.name];
            if (r.name !== sourceName && destination) {
              throw new Error(`session "${r.name}" is already tracked; choose another name`);
            }
            if (!findLiveSpawnedSession(r.name, tmux.id, tmux.server_id, opts.socket)) {
              throw new Error(`tmux session "${r.name}" changed during setup`);
            }
            if (r.name !== sourceName) delete fresh.sessions[sourceName];
            // Same capture as `adopt`: `setup` is the documented way to
            // onboard a legacy hand-built fleet, so it must produce
            // resurrectable rows too. cmd+repo are chosen as a pair.
            const captured = captureLaunchSpecForPane(r.name, opts.socket);
            const launch = sameIdentity && current!.cmd
              ? { cmd: current!.cmd, repo: current!.repo }
              : captured;
            fresh.sessions[r.name] = {
              name: r.name,
              repo: launch.repo ?? (sameIdentity ? current!.repo : null),
              task: sameIdentity ? current!.task : '(unregistered)',
              host: sameIdentity ? current!.host : os.hostname(),
              created_at: sameIdentity ? current!.created_at : tmux.created_at,
              cmd: launch.cmd,
              tmux_session_id: tmux.id,
              tmux_socket: normalizeTmuxSocket(opts.socket),
              tmux_socket_root: currentTmuxSocketRoot(),
              tmux_server_id: tmux.server_id,
              agent_sessions: sameIdentity ? current!.agent_sessions : [],
            };
            writeRegistryLocked(regPath, fresh);
          });
          updated += 1;
          continue;
        }

        console.log('');
        console.log(`  ${kleur.bold(r.name)}  ${kleur.dim(`(status: ${r.status})`)}`);
        if (r.tmux) {
          console.log(`  ${kleur.dim(`running: ${r.tmux.current_command}, attached=${r.tmux.attached}`)}`);
        }

        const action = await prompts({ type: 'select', name: 'a', message: 'What do you want to do?',
          choices: [
            { title: 'Keep & describe', value: 'keep' },
            { title: 'Rename', value: 'rename' },
            { title: 'Kill', value: 'kill' },
            { title: 'Skip', value: 'skip' },
          ],
        });
        if (action.a === undefined) {
          console.log(kleur.dim('  Cancelled — stopping wizard.'));
          break;   // user pressed Ctrl-C — stop the whole wizard
        }
        if (action.a === 'skip') continue;

        if (action.a === 'kill') {
          const sourceName = r.previous_name ?? r.name;
          const regPath = sessionsRegistryPath();
          withRegistryLock(regPath, () => {
            const fresh = readRegistry(regPath);
            const current = fresh.sessions[sourceName];
            const currentTmux = r.tmux
              ? tmuxListSessions(opts.socket).find(
                  (row) =>
                    row.id === r.tmux!.id &&
                    row.server_id === r.tmux!.server_id,
                )
              : undefined;
            if (r.registry) {
              if (
                !current ||
                !entryMatchesSocket(current, opts.socket) ||
                current.created_at !== r.registry.created_at ||
                current.tmux_session_id !== r.registry.tmux_session_id ||
                current.tmux_server_id !== r.registry.tmux_server_id
              ) {
                throw new Error(`registry session "${sourceName}" changed during setup`);
              }
            } else if (
              current &&
              (
                !entryMatchesSocket(current, opts.socket) ||
                !r.tmux ||
                current.tmux_session_id !== r.tmux.id ||
                current.tmux_server_id !== r.tmux.server_id
              )
            ) {
              throw new Error(`registry session "${sourceName}" changed during setup`);
            }
            if (r.tmux) {
              if (!currentTmux || currentTmux.name !== r.tmux.name) {
                throw new Error(`tmux session "${r.name}" changed during setup`);
              }
              const owners = findRegistryEntriesByTmuxIdentity(
                fresh,
                currentTmux,
                opts.socket,
              );
              assertExpectedRegistryOwner(r.name, owners, sourceName);
              if (
                r.registry &&
                (
                  r.registry.tmux_session_id !== r.tmux.id ||
                  r.registry.tmux_server_id !== r.tmux.server_id
                )
              ) {
                throw new Error(
                  `session "${r.name}" lacks trusted retained-session identity`,
                );
              }
            }
            if (currentTmux && current) {
              const backupName = sanitizeSessionName(
                `setup-kill-backup-${Date.now().toString(36)}-${process.pid}-${currentTmux.name}`,
              );
              commitWithReversibleTmuxRemoval(
                () => {
                  tmuxRenameSessionByIdentity(
                    currentTmux.id,
                    currentTmux.server_id,
                    backupName,
                    opts.socket,
                    {
                      requireDetached: true,
                      requireAllPanesDead: currentTmux.pane_dead,
                      expectedName: currentTmux.name,
                    },
                  );
                },
                () => {
                  delete fresh.sessions[sourceName];
                  writeRegistryLocked(regPath, fresh);
                },
                () => {
                  tmuxKillSessionByIdentity(
                    currentTmux.id,
                    currentTmux.server_id,
                    opts.socket,
                    {
                      requireDetached: true,
                      requireAllPanesDead: currentTmux.pane_dead,
                    },
                  );
                },
                () => {
                  fresh.sessions[sourceName] = current;
                  writeRegistryLocked(regPath, fresh);
                },
                () => {
                  tmuxRenameSessionByIdentity(
                    currentTmux.id,
                    currentTmux.server_id,
                    currentTmux.name,
                    opts.socket,
                    { expectedName: backupName },
                  );
                },
              );
            } else if (currentTmux) {
              tmuxKillSessionByIdentity(
                currentTmux.id,
                currentTmux.server_id,
                opts.socket,
                {
                  requireDetached: true,
                  requireAllPanesDead: currentTmux.pane_dead,
                },
              );
            } else if (current) {
              delete fresh.sessions[sourceName];
              writeRegistryLocked(regPath, fresh);
            }
          });
          updated += 1;
          continue;
        }

        // Collect-then-commit: gather ALL answers BEFORE any mutation
        let newName = r.name;
        if (action.a === 'rename') {
          const ans = await prompts({ type: 'text', name: 'n', message: 'New name:' });
          if (!ans.n) { console.log(kleur.dim('  Skipped (no name).')); continue; }
          newName = sanitizeSessionName(ans.n);
        }
        const task = await prompts({ type: 'text', name: 't', message: 'Task (what is this session for?):' });
        if (task.t === undefined) {
          console.log(kleur.dim('  Cancelled — stopping wizard.'));
          break;
        }
        const repo = await prompts({ type: 'text', name: 'r', message: 'Repo path (optional):',
          initial: r.registry?.repo ?? '' });
        if (repo.r === undefined) {
          console.log(kleur.dim('  Cancelled — stopping wizard.'));
          break;
        }

        // NOW commit changes — every external effect happens here, after all prompts succeeded
        const regPath = sessionsRegistryPath();
        withRegistryLock(regPath, () => {
          const fresh = readRegistry(regPath);
          const sourceName = r.previous_name ?? r.name;
          const storedSource = fresh.sessions[sourceName];
          const currentTmuxRows = tmuxListSessions(opts.socket);
          if (r.tmux) {
            const owners = findRegistryEntriesByTmuxIdentity(
              fresh,
              r.tmux,
              opts.socket,
            );
            assertExpectedRegistryOwner(r.name, owners, sourceName);
          }
          if (
            JSON.stringify(storedSource ?? null) !==
            JSON.stringify(r.registry ?? null)
          ) {
            throw new Error(`registry session "${sourceName}" changed during setup`);
          }
          const current = storedSource;
          const destination = fresh.sessions[newName];
          if (newName !== sourceName && destination) {
            throw new Error(`session "${newName}" is already tracked; choose another name`);
          }
          const tmuxDestination = currentTmuxRows.find(
            (row) => row.name === newName,
          );
          if (
            tmuxDestination &&
            (
              !r.tmux ||
              tmuxDestination.id !== r.tmux.id ||
              tmuxDestination.server_id !== r.tmux.server_id
            )
          ) {
            throw new Error(
              `tmux session "${newName}" already exists; choose another name`,
            );
          }
          const sameIdentity = Boolean(
            current &&
            r.tmux &&
            current.tmux_session_id === r.tmux.id &&
            current.tmux_server_id === r.tmux.server_id,
          );
          const preserveStored = Boolean(current && (!r.tmux || sameIdentity));
          if (r.tmux) {
            if (current && !sameIdentity) {
              throw new Error(
                `session "${r.name}" lacks trusted retained-session identity`,
              );
            }
            if (!currentTmuxRows.some((row) =>
              row.name === r.name &&
              row.id === r.tmux!.id &&
              row.server_id === r.tmux!.server_id
            )) {
              throw new Error(`tmux session "${r.name}" changed during setup`);
            }
          }
          // Capture BEFORE any rename: the commit below can run after
          // `tmuxRenameSessionByIdentity`, at which point `r.name` no longer
          // matches a live pane and the lookup silently returns nulls.
          const captured = r.tmux
            ? captureLaunchSpecForPane(r.name, opts.socket)
            : { cmd: null, repo: null };
          const launch = preserveStored && current!.cmd
            ? { cmd: current!.cmd, repo: current!.repo }
            : captured;
          const commitRegistryUpdate = () => {
            if (current && newName !== sourceName) delete fresh.sessions[sourceName];
            fresh.sessions[newName] = {
              name: newName,
              repo: repo.r
                ? path.resolve(repo.r)
                : launch.repo ?? (preserveStored ? current!.repo : null),
              task: task.t || '(unregistered)',
              host: preserveStored ? current!.host : os.hostname(),
              created_at: preserveStored
                ? current!.created_at
                : r.tmux?.created_at ?? new Date().toISOString(),
              cmd: launch.cmd,
              tmux_session_id: r.tmux?.id ?? (preserveStored ? current!.tmux_session_id : null),
              tmux_socket: r.tmux
                ? normalizeTmuxSocket(opts.socket)
                : preserveStored
                  ? current!.tmux_socket
                  : normalizeTmuxSocket(opts.socket),
              tmux_socket_root: r.tmux
                ? currentTmuxSocketRoot()
                : preserveStored
                  ? current!.tmux_socket_root
                  : currentTmuxSocketRoot(),
              tmux_server_id: r.tmux?.server_id ?? (preserveStored ? current!.tmux_server_id : null),
              agent_sessions: preserveStored ? current!.agent_sessions : [],
            };
            writeRegistryLocked(regPath, fresh);
          };
          if (r.tmux && action.a === 'rename' && newName !== r.tmux.name) {
            commitWithTmuxRenameRollback(
              () => {
                tmuxRenameSessionByIdentity(
                  r.tmux!.id,
                  r.tmux!.server_id,
                  newName,
                  opts.socket,
                  { expectedName: r.tmux!.name },
                );
              },
              commitRegistryUpdate,
              () => {
                tmuxRenameSessionByIdentity(
                  r.tmux!.id,
                  r.tmux!.server_id,
                  r.tmux!.name,
                  opts.socket,
                  { expectedName: newName },
                );
              },
            );
          } else {
            commitRegistryUpdate();
          }
        });
        if (r.tmux) {
          try { tmuxSetUserOption(newName, '@purpose', task.t || '(unregistered)', opts.socket); } catch { /* best-effort */ }
        }
        updated += 1;
      }
      // (final writeRegistry no longer needed — each iteration persists)
      console.log('');
      console.log(`${kleur.green('✔')} Setup complete (${updated} updates)`);
      console.log(kleur.dim('  Run `tomoji sessions list` to see the result.'));
    });

  function attachAgentSubcommand(parent: Command, agentName: string): void {
    const adapter = getAdapter(agentName);
    if (!adapter) return;
    parent
      .command(`${agentName} <name>`)
      .description(adapter.describe)
      .option('--repo <path>', 'Working directory (override adapter default)')
      .option('--task <text>', 'What this session is for', '(unregistered)')
      .option('--resume <target>', 'Pass --resume <target> to the agent')
      .option('--socket <name>', 'Tmux socket name')
      .option('--no-attach', 'Do not attach after creation')
      .option('--force', 'Replace an existing session of the same name', false)
      // Forward unknown flags + extra positionals verbatim to the underlying
      // agent (e.g. `--print`, `-c "prompt"`). Tradeoff: typos like `--rsume`
      // are not caught here and reach the agent as rawArgs. The agent's own
      // arg parser surfaces the error, so failures are still loud — they
      // just point at the agent rather than this CLI.
      .allowUnknownOption(true)
      .allowExcessArguments(true)
      .action(async (rawName: string, opts: any, command: Command) => {
        if (!rawName || !rawName.trim()) {
          console.error(kleur.red('Error: name is required'));
          process.exit(2);
        }
        const name = sanitizeSessionName(rawName);
        // Anything past <name> that wasn't consumed by Commander goes to rawArgs
        const rawArgs = restoreForwardedOptionDelimiter(command.args.slice(1));
        let result;
        try {
          result = adapter.buildSpawn({
            name,
            task: opts.task,
            repo: opts.repo,
            resume: opts.resume,
            rawArgs,
          });
        } catch (err) {
          console.error(kleur.red(`Error: ${(err as Error).message}`));
          process.exit(1);
        }
        if (!fs.existsSync(result.cwd)) {
          console.error(kleur.red(`Error: cwd does not exist: ${result.cwd}`));
          process.exit(1);
        }
        if (!tmuxAvailable()) {
          console.error(kleur.red('Error: tmux is not installed'));
          process.exit(6);
        }
        try {
          launchAndRegisterSession({
            name,
            cwd: result.cwd,
            spawnCmd: result.cmd || null,
            registryCmd: result.registryCmd || null,
            task: opts.task,
            host: normalizeHostname(os.hostname()),
            socket: opts.socket,
            force: opts.force,
            readinessDelayMs: SESSION_READY_DELAY_MS,
            readinessError: `${agentName} exited before the session became ready`,
          });
        } catch (err) {
          console.error(kleur.red(`Error: ${(err as Error).message}`));
          process.exitCode = err instanceof SessionCollisionError ? 4 : 1;
          return;
        }
        // Adapter-defined post-spawn hook (e.g. cursor's workspace-trust
        // accept). Best-effort — failures here don't fail the spawn since
        // the tmux session is already alive. Fire-and-forget; we don't
        // await because some hooks intentionally sleep before sending keys.
        // Wrap in Promise.resolve().then(...) so a future adapter that
        // throws synchronously before returning a promise can't propagate
        // out of this branch and abort the registry write below.
        if (result.postSpawn) {
          Promise.resolve()
            .then(() => result.postSpawn!(name, opts.socket))
            .catch(() => {
              /* best-effort */
            });
        }
        // Migration hint for the --remote-control default flip — only for
        // claude, only when neither --remote-control nor --rc is in the
        // user's raw args. One-line, dim, easy to ignore for users who
        // already know about the change.
        if (
          agentName === 'claude' &&
          !result.remoteControl
        ) {
          console.log(
            kleur.dim(
              `  note: --remote-control no longer auto-added — pass --rc for claude.ai/code session sync.`,
            ),
          );
        }
        console.log(
          `${kleur.green('✔')} Spawned ${kleur.bold(agentName)} session ${kleur.bold(name)} in ${kleur.dim(result.cwd)}`,
        );
        console.log(kleur.dim(`  Task: ${opts.task}`));
        if (opts.attach && process.stdin.isTTY) {
          tmuxAttachOrSwitch(name, opts.socket);
        } else {
          console.log(kleur.dim(`  Attach later: tmux attach -t =${name}`));
        }
      });
  }

  for (const agentName of listAdapterNames()) {
    attachAgentSubcommand(sessionsCmd, agentName);
  }

  return sessionsCmd;
}

// Main-entry detection: works whether called via `bun bin/sessions` (argv[1] = path to cli.ts)
// or via the shebang wrapper in bin/sessions (same thing since bin/sessions execs bun on cli.ts).
const _filename = (() => {
  try {
    return fileURLToPath(import.meta.url);
  } catch {
    return '';
  }
})();

const isMain = _filename !== '' && process.argv[1] === _filename;

if (isMain) {
  void (async () => {
    try {
      await buildSessionsCommand().parseAsync(process.argv);
    } catch (err) {
      console.error(kleur.red(`Error: ${(err as Error).message}`));
      process.exit(isSessionCollisionError(err) ? 4 : 1);
    }
  })();
}
