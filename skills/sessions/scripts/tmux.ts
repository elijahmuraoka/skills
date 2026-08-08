import { execFileSync, spawnSync } from 'node:child_process';

export interface TmuxSessionRow {
  name: string;
  id: string;
  server_id: string;
  attached: boolean;
  windows: number;
  created_at: string;
  current_command: string;
  pane_dead: boolean;
}

export function tmuxAvailable(): boolean {
  const r = spawnSync('tmux', ['-V'], { stdio: 'ignore' });
  return r.status === 0;
}

function tmuxArgs(socket: string | undefined, args: string[]): string[] {
  return socket ? ['-L', socket, ...args] : args;
}

export function tmuxListSessions(socket?: string): TmuxSessionRow[] {
  const fmt =
    '#{session_name}\t#{session_id}\t#{pid}:#{start_time}\t#{session_attached}\t#{session_windows}\t#{session_created}\t#{pane_current_command}';
  const r = spawnSync('tmux', tmuxArgs(socket, ['list-sessions', '-F', fmt]), { encoding: 'utf8' });
  if (r.status !== 0) {
    const stderr = r.stderr || '';
    // tmux emits different messages depending on version and socket type:
    //   "no server running on ..." — default socket, tmux < 3.x
    //   "error connecting to ... (No such file or directory)" — named socket or newer tmux
    if (stderr.includes('no server running') || stderr.includes('No such file or directory')) {
      return [];
    }
    throw new Error(`tmux list-sessions failed: ${stderr}`);
  }
  const paneStates = spawnSync(
    'tmux',
    tmuxArgs(socket, ['list-panes', '-a', '-F', '#{pid}:#{start_time}\t#{session_id}\t#{pane_dead}']),
    { encoding: 'utf8' },
  );
  if (paneStates.status !== 0) {
    throw new Error(`tmux list-panes failed: ${paneStates.stderr || paneStates.stdout}`);
  }
  const allPanesDead = new Map<string, boolean>();
  for (const line of paneStates.stdout.split('\n').filter(Boolean)) {
    const [serverId, sessionId, dead] = line.split('\t');
    const key = `${serverId}\0${sessionId}`;
    allPanesDead.set(
      key,
      (allPanesDead.get(key) ?? true) && dead === '1',
    );
  }

  return r.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [name, id, serverId, attached, windows, created, cmd] = line.split('\t');
      const paneDead = allPanesDead.get(`${serverId}\0${id}`);
      if (paneDead === undefined) {
        throw new Error('tmux server changed while listing sessions');
      }
      return {
        name,
        id,
        server_id: serverId,
        attached: Number(attached) > 0,
        windows: Number(windows),
        created_at: new Date(Number(created) * 1000).toISOString(),
        current_command: cmd,
        pane_dead: paneDead,
      };
    });
}

export interface NewSessionOpts {
  name: string;
  cwd: string;
  cmd: string | null;
  socket?: string;
}

export interface CreatedTmuxSession {
  id: string;
  server_id: string;
}

export function tmuxNewSession(opts: NewSessionOpts): CreatedTmuxSession {
  const args = [
    'new-session',
    '-d',
    '-P',
    '-F',
    '#{session_id}\t#{pid}:#{start_time}',
    '-s',
    opts.name,
    '-c',
    opts.cwd,
  ];
  if (opts.cmd) args.push(opts.cmd);
  const r = spawnSync('tmux', tmuxArgs(opts.socket, args), { encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(`tmux new-session failed: ${r.stderr || r.stdout}`);
  }
  const [id, serverId] = r.stdout.trim().split('\t');
  if (!id || !serverId) {
    throw new Error('tmux new-session did not return session and server ids');
  }
  return { id, server_id: serverId };
}

export function tmuxKillSession(name: string, socket?: string): void {
  execFileSync('tmux', tmuxArgs(socket, ['kill-session', '-t', `=${name}`]), { encoding: 'utf8' });
}

export function tmuxKillSessionById(id: string, socket?: string): void {
  execFileSync('tmux', tmuxArgs(socket, ['kill-session', '-t', id]), { encoding: 'utf8' });
}

function tmuxIdentityCondition(
  id: string,
  serverId: string,
  requireDetached: boolean,
  requireAllPanesDead: boolean,
): string {
  if (!/^\d+:\d+$/.test(serverId)) {
    throw new Error(`invalid tmux server incarnation: ${serverId}`);
  }
  const conditions = [
    `#{==:#{session_id},${id}}`,
    `#{==:#{pid}:#{start_time},${serverId}}`,
  ];
  if (requireDetached) conditions.push('#{==:#{session_attached},0}');
  if (requireAllPanesDead) {
    conditions.push('#{m/r:^1+$,#{W:#{P:#{pane_dead}}}}');
  }
  return conditions.reduce((left, right) => `#{&&:${left},${right}}`);
}

function quoteTmuxCommandArg(value: string): string {
  if (!value || value.includes('\0') || value.includes('\n') || value.includes('\r')) {
    throw new Error('invalid tmux command argument');
  }
  const formatEscaped = value.replace(/#/g, '##');
  return `'${formatEscaped.replace(/'/g, `'\\''`)}'`;
}

function runIdentityGuardedCommand(
  id: string,
  serverId: string,
  command: string,
  socket?: string,
  requireDetached = false,
  requireAllPanesDead = false,
  expectedName?: string,
): void {
  const r = spawnSync(
    'tmux',
    tmuxArgs(socket, [
      'if-shell',
      '-t',
      expectedName === undefined ? id : `=${expectedName}:`,
      '-F',
      tmuxIdentityCondition(id, serverId, requireDetached, requireAllPanesDead),
      command,
      'display-message -p IDENTITY_GUARD_FAILED',
    ]),
    { encoding: 'utf8' },
  );
  if (r.status !== 0) {
    throw new Error(`tmux identity-guarded command failed: ${r.stderr || r.stdout}`);
  }
  if (r.stdout.includes('IDENTITY_GUARD_FAILED')) {
    throw new Error(
      requireAllPanesDead
        ? 'tmux target became live, attached, renamed, or the server changed before the operation could complete'
        : requireDetached
          ? 'tmux target became attached, renamed, or the server changed before the operation could complete'
          : 'tmux target was renamed or the server changed before the operation could complete',
    );
  }
}

export function tmuxKillSessionByIdentity(
  id: string,
  serverId: string,
  socket?: string,
  options: { requireDetached?: boolean; requireAllPanesDead?: boolean } = {},
): void {
  if (!/^\$\d+$/.test(id)) throw new Error(`invalid tmux session id: ${id}`);
  runIdentityGuardedCommand(
    id,
    serverId,
    `kill-session -t ${id}`,
    socket,
    options.requireDetached,
    options.requireAllPanesDead,
  );
}

export function tmuxRenameSession(oldName: string, newName: string, socket?: string): void {
  execFileSync('tmux', tmuxArgs(socket, ['rename-session', '-t', `=${oldName}`, newName]), { encoding: 'utf8' });
}

export function tmuxRenameSessionById(id: string, newName: string, socket?: string): void {
  execFileSync('tmux', tmuxArgs(socket, ['rename-session', '-t', id, newName]), { encoding: 'utf8' });
}

export function tmuxRenameSessionByIdentity(
  id: string,
  serverId: string,
  newName: string,
  socket?: string,
  options: {
    requireDetached?: boolean;
    requireAllPanesDead?: boolean;
    expectedName?: string;
  } = {},
): void {
  if (!/^\$\d+$/.test(id)) throw new Error(`invalid tmux session id: ${id}`);
  runIdentityGuardedCommand(
    id,
    serverId,
    `rename-session -t ${id} ${quoteTmuxCommandArg(newName)}`,
    socket,
    options.requireDetached,
    options.requireAllPanesDead,
    options.expectedName,
  );
}

export function tmuxSetUserOption(session: string, key: string, value: string, socket?: string): void {
  // set-option and show-option do not support the '=NAME' exact-match syntax on tmux 3.x;
  // session names are already sanitized to [a-z0-9_-] so fuzzy matching is not a concern.
  execFileSync('tmux', tmuxArgs(socket, ['set-option', '-t', session, key, value]), { encoding: 'utf8' });
}

export function tmuxGetUserOption(session: string, key: string, socket?: string): string {
  const out = execFileSync('tmux', tmuxArgs(socket, ['show-option', '-vt', session, key]), { encoding: 'utf8' });
  return out.trimEnd();
}

export function tmuxSessionExists(name: string, socket?: string): boolean {
  const r = spawnSync('tmux', tmuxArgs(socket, ['has-session', '-t', `=${name}`]));
  return r.status === 0;
}

export function tmuxAttachOrSwitch(name: string, socket?: string): void {
  const inside = !!process.env.TMUX;
  const sub = inside ? 'switch-client' : 'attach-session';
  execFileSync('tmux', tmuxArgs(socket, [sub, '-t', `=${name}`]), { stdio: 'inherit' });
}

export interface SendKeysOpts {
  enter?: boolean;
  socket?: string;
}

/**
 * Send keys to an explicit tmux target (a pane id like `%47`, or `session:`).
 * `keys` is passed as a single argument, so a recognized key name (e.g.
 * `Escape`, `Enter`) is sent as that key while other strings are sent literally.
 */
export function tmuxSendKeysToTarget(target: string, keys: string, opts: SendKeysOpts = {}): void {
  const args = ['send-keys', '-t', target, keys];
  if (opts.enter) args.push('Enter');
  execFileSync('tmux', tmuxArgs(opts.socket, args), { encoding: 'utf8' });
}

export function tmuxSendKeys(session: string, keys: string, opts: SendKeysOpts = {}): void {
  // send-keys targets a pane; use "session:" to address the default window/pane.
  // The "=NAME" exact-match prefix is not supported by send-keys on tmux 3.x.
  tmuxSendKeysToTarget(`${session}:`, keys, opts);
}

/**
 * Epoch seconds of the window's last activity (server-tracked output), or null
 * if unavailable. Unlike `capture-pane`, this is not subject to render staleness
 * on unattached panes, so it is a reliable "is this still producing output"
 * signal. Uses `#{window_activity}` — note `#{pane_activity}` is NOT a real tmux
 * format (it silently expands to empty). Per-window is coarser than per-pane but
 * only ever more conservative (any pane's output marks the window).
 */
export function tmuxWindowActivityEpoch(target: string, socket?: string): number | null {
  const r = spawnSync('tmux', tmuxArgs(socket, ['display-message', '-p', '-t', target, '#{window_activity}']), {
    encoding: 'utf8',
  });
  if (r.status !== 0) return null;
  const v = Number(r.stdout.trim());
  return Number.isFinite(v) && v > 0 ? v : null;
}

/**
 * `tmux capture-pane -t <target> -p` — the pane's currently rendered text.
 * `target` may be a pane id (`%47`) or a session/window/pane spec. Returns ''
 * when the server isn't running or the target no longer exists (never throws
 * for those expected cases).
 */
export function tmuxCapturePane(target: string, socket?: string): string {
  // -e keeps SGR escape sequences so callers can tell dim "ghost text" (a
  // model-suggested reply) from a real typed draft.
  const r = spawnSync('tmux', tmuxArgs(socket, ['capture-pane', '-e', '-p', '-t', target]), { encoding: 'utf8' });
  if (r.status !== 0) {
    const stderr = r.stderr || '';
    if (
      stderr.includes('no server running') ||
      stderr.includes('No such file or directory') ||
      stderr.includes("can't find")
    ) {
      return '';
    }
    throw new Error(`tmux capture-pane failed: ${stderr}`);
  }
  return r.stdout;
}

export interface TmuxPaneRow {
  session_name: string;
  session_id?: string;
  server_id?: string;
  window_index: number;
  pane_index: number;
  pane_id: string;       // %47-style
  pane_pid: number;
  pane_tty: string;
  /**
   * tmux's view of the pane's working directory. Used as a fallback when a
   * process's own cwd can't be read, so an adopted session still records a
   * directory to resurrect from.
   */
  pane_current_path?: string;
}

/**
 * `tmux list-panes -a -F ...`. Returns one row per pane across all sessions.
 * Empty array if tmux server not running.
 */
export function listAllPanes(socket?: string): TmuxPaneRow[] {
  const fmt =
    '#{session_name}\t#{session_id}\t#{pid}:#{start_time}\t#{window_index}\t#{pane_index}\t#{pane_id}\t#{pane_pid}\t#{pane_tty}\t#{pane_current_path}';
  const r = spawnSync('tmux', tmuxArgs(socket, ['list-panes', '-a', '-F', fmt]), { encoding: 'utf8' });
  if (r.status !== 0) {
    const stderr = r.stderr || '';
    // Same handling as tmuxListSessions: no server running returns empty array
    if (stderr.includes('no server running') || stderr.includes('No such file or directory')) {
      return [];
    }
    throw new Error(`tmux list-panes failed: ${stderr}`);
  }
  return r.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [
        session_name, session_id, server_id, w, p, pane_id, pid, pane_tty,
        pane_current_path,
      ] = line.split('\t');
      return {
        session_name,
        session_id,
        server_id,
        window_index: Number(w),
        pane_index: Number(p),
        pane_id,
        pane_pid: Number(pid),
        pane_tty,
        // Older tmux builds that don't emit the field yield undefined, not ''.
        pane_current_path: pane_current_path || undefined,
      };
    });
}
