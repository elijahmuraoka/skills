import { execFileSync, spawn } from 'node:child_process';
import { tmuxCanCreateSession } from './test-support/tmux-capability.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  tmuxListSessions,
  tmuxNewSession,
  tmuxKillSession,
  tmuxKillSessionById,
  tmuxKillSessionByIdentity,
  tmuxSetUserOption,
  tmuxGetUserOption,
  tmuxRenameSession,
  tmuxRenameSessionByIdentity,
  tmuxSendKeys,
  listAllPanes,
} from './tmux.js';

const TEST_SOCKET = 'tomoji-test';
const HAS_TMUX = tmuxCanCreateSession({ socketPrefix: TEST_SOCKET });
const tmuxRun = (args: string[]) =>
  execFileSync('tmux', ['-L', TEST_SOCKET, ...args], { encoding: 'utf8' });

describe.skipIf(!HAS_TMUX)('sessions-tmux integration', () => {
  beforeEach(() => {
    try { tmuxRun(['kill-server']); } catch { /* no server running */ }
  });
  afterEach(() => {
    try { tmuxRun(['kill-server']); } catch { /* server may not exist */ }
  });

  it('returns empty list when no server is running', () => {
    expect(tmuxListSessions(TEST_SOCKET)).toEqual([]);
  });

  it('creates a detached session and lists it', () => {
    const created = tmuxNewSession({ name: 'tomoji-int-1', cwd: '/tmp', cmd: null, socket: TEST_SOCKET });
    const list = tmuxListSessions(TEST_SOCKET);
    expect(list.find((s) => s.name === 'tomoji-int-1')).toMatchObject({
      id: created.id,
      server_id: created.server_id,
    });
  });

  it('sets and reads a user option', () => {
    tmuxNewSession({ name: 'tomoji-int-2', cwd: '/tmp', cmd: null, socket: TEST_SOCKET });
    tmuxSetUserOption('tomoji-int-2', '@purpose', 'fix CI bug', TEST_SOCKET);
    expect(tmuxGetUserOption('tomoji-int-2', '@purpose', TEST_SOCKET)).toBe('fix CI bug');
  });

  it('renames a live session', () => {
    tmuxNewSession({ name: 'tomoji-int-3', cwd: '/tmp', cmd: null, socket: TEST_SOCKET });
    tmuxRenameSession('tomoji-int-3', 'tomoji-int-3-renamed', TEST_SOCKET);
    const list = tmuxListSessions(TEST_SOCKET);
    expect(list.find((s) => s.name === 'tomoji-int-3-renamed')).toBeDefined();
    expect(list.find((s) => s.name === 'tomoji-int-3')).toBeUndefined();
  });

  it('restores raw names containing tmux format syntax literally', () => {
    const rawName = "Raw #S #{session_name} #(printf injected)'s Session";
    const created = tmuxNewSession({
      name: rawName,
      cwd: '/tmp',
      cmd: 'sleep 30',
      socket: TEST_SOCKET,
    });
    tmuxRenameSessionByIdentity(
      created.id,
      created.server_id,
      'temporary-safe-name',
      TEST_SOCKET,
    );
    tmuxRenameSessionByIdentity(
      created.id,
      created.server_id,
      rawName,
      TEST_SOCKET,
    );
    expect(
      tmuxListSessions(TEST_SOCKET).find((session) => session.id === created.id)?.name,
    ).toBe(rawName);
  });

  it('kills a session', () => {
    tmuxNewSession({ name: 'tomoji-int-4', cwd: '/tmp', cmd: null, socket: TEST_SOCKET });
    tmuxKillSession('tomoji-int-4', TEST_SOCKET);
    expect(tmuxListSessions(TEST_SOCKET).find((s) => s.name === 'tomoji-int-4')).toBeUndefined();
  });

  it('kills exactly the session identified by tmux id', () => {
    const first = tmuxNewSession({
      name: 'tomoji-int-id-1', cwd: '/tmp', cmd: null, socket: TEST_SOCKET,
    });
    tmuxNewSession({
      name: 'tomoji-int-id-2', cwd: '/tmp', cmd: null, socket: TEST_SOCKET,
    });
    tmuxKillSessionById(first.id, TEST_SOCKET);
    const list = tmuxListSessions(TEST_SOCKET);
    expect(list.find((s) => s.name === 'tomoji-int-id-1')).toBeUndefined();
    expect(list.find((s) => s.name === 'tomoji-int-id-2')).toBeDefined();
  });

  it('refuses an identity-guarded kill after the server generation changes', () => {
    const created = tmuxNewSession({
      name: 'tomoji-generation-guard', cwd: '/tmp', cmd: null, socket: TEST_SOCKET,
    });
    expect(() =>
      tmuxKillSessionByIdentity(created.id, '0:0', TEST_SOCKET),
    ).toThrow(/server changed/);
    expect(
      tmuxListSessions(TEST_SOCKET).find((s) => s.name === 'tomoji-generation-guard'),
    ).toBeDefined();
  });

  it('round-trips a raw tmux name through an identity-guarded rename', () => {
    const created = tmuxNewSession({
      name: "Raw Name's Session",
      cwd: '/tmp',
      cmd: 'sleep 30',
      socket: TEST_SOCKET,
    });
    tmuxRenameSessionByIdentity(
      created.id,
      created.server_id,
      'temporary-backup',
      TEST_SOCKET,
    );
    tmuxRenameSessionByIdentity(
      created.id,
      created.server_id,
      "Raw Name's Session",
      TEST_SOCKET,
    );
    expect(tmuxListSessions(TEST_SOCKET).find((row) => row.id === created.id)?.name)
      .toBe("Raw Name's Session");
  });

  it('refuses an identity-guarded rename after the expected name changes', () => {
    const created = tmuxNewSession({
      name: 'tomoji-name-guard',
      cwd: '/tmp',
      cmd: 'sleep 30',
      socket: TEST_SOCKET,
    });
    tmuxRenameSession('tomoji-name-guard', 'tomoji-concurrent-name', TEST_SOCKET);
    expect(() =>
      tmuxRenameSessionByIdentity(
        created.id,
        created.server_id,
        'should-not-rename',
        TEST_SOCKET,
        { expectedName: 'tomoji-name-guard' },
      ),
    ).toThrow(/identity-guarded command failed|renamed/);
    expect(tmuxListSessions(TEST_SOCKET).find((row) => row.id === created.id)?.name)
      .toBe('tomoji-concurrent-name');
  });

  it('refuses an all-dead guarded rename when a pane was respawned after observation', () => {
    const created = tmuxNewSession({
      name: 'tomoji-dead-race',
      cwd: '/tmp',
      cmd: null,
      socket: TEST_SOCKET,
    });
    tmuxRun(['set-option', '-g', 'remain-on-exit', 'on']);
    tmuxRun(['send-keys', '-t', 'tomoji-dead-race:0.0', 'exit', 'C-m']);
    const deadline = Date.now() + 2_000;
    while (
      !tmuxListSessions(TEST_SOCKET).find((row) => row.id === created.id)?.pane_dead &&
      Date.now() < deadline
    ) {
      execFileSync('sleep', ['0.02']);
    }
    expect(tmuxListSessions(TEST_SOCKET).find((row) => row.id === created.id)?.pane_dead)
      .toBe(true);

    tmuxRun(['respawn-pane', '-k', '-t', created.id, 'sleep 30']);
    expect(() =>
      tmuxRenameSessionByIdentity(
        created.id,
        created.server_id,
        'should-not-rename',
        TEST_SOCKET,
        { requireAllPanesDead: true },
      ),
    ).toThrow(/became live/);
    expect(tmuxListSessions(TEST_SOCKET).find((row) => row.id === created.id)?.name)
      .toBe('tomoji-dead-race');
  });

  it('allows an all-dead guarded rename only after panes in every window are dead', () => {
    const created = tmuxNewSession({
      name: 'tomoji-dead-windows',
      cwd: '/tmp',
      cmd: null,
      socket: TEST_SOCKET,
    });
    tmuxRun(['set-option', '-g', 'remain-on-exit', 'on']);
    tmuxRun(['new-window', '-d', '-t', 'tomoji-dead-windows', 'exit 0']);
    tmuxRun(['send-keys', '-t', 'tomoji-dead-windows:0.0', 'exit', 'C-m']);
    const deadline = Date.now() + 2_000;
    while (
      !tmuxListSessions(TEST_SOCKET).find((row) => row.id === created.id)?.pane_dead &&
      Date.now() < deadline
    ) {
      execFileSync('sleep', ['0.02']);
    }
    expect(tmuxListSessions(TEST_SOCKET).find((row) => row.id === created.id)?.pane_dead)
      .toBe(true);

    tmuxRenameSessionByIdentity(
      created.id,
      created.server_id,
      'tomoji-dead-windows-renamed',
      TEST_SOCKET,
      { requireAllPanesDead: true },
    );
    expect(tmuxListSessions(TEST_SOCKET).find((row) => row.id === created.id)?.name)
      .toBe('tomoji-dead-windows-renamed');
  });

  it('treats multiple attached clients as attached and refuses a detached-only kill', () => {
    const created = tmuxNewSession({
      name: 'tomoji-attached-guard', cwd: '/tmp', cmd: 'sleep 30', socket: TEST_SOCKET,
    });
    const clientLogs = ['', ''];
    const clients = [
      spawn(
        'expect',
        [
          '-c',
          `set timeout 30; spawn tmux -L ${TEST_SOCKET} attach-session ` +
          '-t tomoji-attached-guard; expect eof',
        ],
        { env: { ...process.env, TERM: 'xterm-256color' } },
      ),
      spawn(
        'expect',
        [
          '-c',
          `set timeout 30; spawn tmux -L ${TEST_SOCKET} attach-session ` +
          '-t tomoji-attached-guard; expect eof',
        ],
        { env: { ...process.env, TERM: 'xterm-256color' } },
      ),
    ];
    clients.forEach((client, index) => {
      client.stdout?.on('data', (chunk) => { clientLogs[index] += String(chunk); });
      client.stderr?.on('data', (chunk) => { clientLogs[index] += String(chunk); });
    });
    try {
      const deadline = Date.now() + 2_000;
      let attachedCount = 0;
      while (attachedCount < 2 && Date.now() < deadline) {
        attachedCount = Number(
          tmuxRun(['display-message', '-p', '-t', 'tomoji-attached-guard', '#{session_attached}']).trim(),
        );
        if (attachedCount < 2) execFileSync('sleep', ['0.05']);
      }
      expect(
        attachedCount,
        `client exits=${clients.map((client) => client.exitCode).join(',')}\n${clientLogs.join('\n')}`,
      ).toBe(2);
      expect(
        tmuxListSessions(TEST_SOCKET).find((s) => s.name === 'tomoji-attached-guard')?.attached,
      ).toBe(true);
      expect(() =>
        tmuxKillSessionByIdentity(
          created.id,
          created.server_id,
          TEST_SOCKET,
          { requireDetached: true },
        ),
      ).toThrow(/attached/);
      expect(
        tmuxListSessions(TEST_SOCKET).find((s) => s.name === 'tomoji-attached-guard'),
      ).toBeDefined();
    } finally {
      for (const client of clients) client.kill('SIGTERM');
    }
  }, 10_000);

  it('marks a session dead only when all of its panes are dead', () => {
    tmuxNewSession({
      name: 'tomoji-multi-pane', cwd: '/tmp', cmd: 'sleep 30', socket: TEST_SOCKET,
    });
    tmuxRun(['set-option', '-g', 'remain-on-exit', 'on']);
    tmuxRun(['split-window', '-d', '-t', 'tomoji-multi-pane', 'exit 0']);
    execFileSync('sleep', ['0.1']);
    expect(
      tmuxListSessions(TEST_SOCKET).find((s) => s.name === 'tomoji-multi-pane')?.pane_dead,
    ).toBe(false);
  });

  it('marks a multi-pane session dead when every pane is dead', () => {
    tmuxNewSession({
      name: 'tomoji-all-panes-dead', cwd: '/tmp', cmd: null, socket: TEST_SOCKET,
    });
    tmuxRun(['set-option', '-g', 'remain-on-exit', 'on']);
    tmuxRun(['split-window', '-d', '-t', 'tomoji-all-panes-dead']);
    tmuxRun(['send-keys', '-t', 'tomoji-all-panes-dead:0.0', 'exit', 'C-m']);
    tmuxRun(['send-keys', '-t', 'tomoji-all-panes-dead:0.1', 'exit', 'C-m']);

    const deadline = Date.now() + 2_000;
    let dead = false;
    while (!dead && Date.now() < deadline) {
      dead = tmuxListSessions(TEST_SOCKET)
        .find((s) => s.name === 'tomoji-all-panes-dead')?.pane_dead ?? false;
    }
    expect(dead).toBe(true);
  });

  it('sends keys to a session and they appear in the pane', () => {
    tmuxNewSession({ name: 'tomoji-int-keys', cwd: '/tmp', cmd: null, socket: TEST_SOCKET });
    tmuxSendKeys('tomoji-int-keys', 'echo "hello-keys-test"', { enter: true, socket: TEST_SOCKET });
    const start = Date.now();
    let captured = '';
    while (Date.now() - start < 2000) {
      captured = execFileSync('tmux', ['-L', TEST_SOCKET, 'capture-pane', '-t', 'tomoji-int-keys', '-p'], { encoding: 'utf8' });
      if (captured.includes('hello-keys-test')) break;
    }
    expect(captured).toContain('hello-keys-test');
  });

  it('lists all panes across all sessions', () => {
    // Create two sessions with panes
    tmuxNewSession({ name: 'tomoji-pane-1', cwd: '/tmp', cmd: null, socket: TEST_SOCKET });
    tmuxNewSession({ name: 'tomoji-pane-2', cwd: '/tmp', cmd: null, socket: TEST_SOCKET });

    const panes = listAllPanes(TEST_SOCKET);
    expect(Array.isArray(panes)).toBe(true);
    expect(panes.length).toBeGreaterThanOrEqual(2);

    // Verify pane shape and expected sessions are present
    const sessionNames = new Set(panes.map(p => p.session_name));
    expect(sessionNames.has('tomoji-pane-1')).toBe(true);
    expect(sessionNames.has('tomoji-pane-2')).toBe(true);

    // Spot-check one pane
    const pane = panes[0];
    expect(typeof pane.session_name).toBe('string');
    expect(typeof pane.window_index).toBe('number');
    expect(typeof pane.pane_index).toBe('number');
    expect(typeof pane.pane_id).toBe('string');
    expect(pane.pane_id.startsWith('%')).toBe(true);
    expect(typeof pane.pane_pid).toBe('number');
    expect(Number.isFinite(pane.pane_pid)).toBe(true);
    expect(typeof pane.pane_tty).toBe('string');
  });
});
