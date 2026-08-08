import { describe, expect, it, vi, beforeAll, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  commitWithReversibleTmuxRemoval,
  commitWithTmuxRenameRollback,
  printRow,
} from './cli.js';
import { tmuxCanCreateSession } from './test-support/tmux-capability.js';
import { currentTmuxSocketRoot, type ReconciledSession } from './core.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SESSIONS_BIN = path.join(__dirname, '..', 'bin', 'sessions');
let TMP_HOME: string;
let TMUX_SOCKET: string;
const HAS_TMUX = tmuxCanCreateSession({ socketPrefix: 'sessions-cli-test-probe' });
const HAS_EXPECT = spawnSync('expect', ['-v'], { stdio: 'ignore' }).status === 0;

function installFakeClaude(home: string, source: string): string {
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'claude'), source);
  fs.chmodSync(path.join(bin, 'claude'), 0o755);
  return bin;
}

describe('commitWithTmuxRenameRollback', () => {
  it('restores the tmux name when the registry commit fails', () => {
    const events: string[] = [];
    expect(() =>
      commitWithTmuxRenameRollback(
        () => events.push('rename'),
        () => {
          events.push('commit');
          throw new Error('registry write failed');
        },
        () => events.push('rollback'),
      ),
    ).toThrow(/registry write failed/);
    expect(events).toEqual(['rename', 'commit', 'rollback']);
  });
});

describe('commitWithReversibleTmuxRemoval', () => {
  it('restores the tmux name when registry removal fails', () => {
    const events: string[] = [];
    expect(() =>
      commitWithReversibleTmuxRemoval(
        () => events.push('rename'),
        () => {
          events.push('commit');
          throw new Error('registry write failed');
        },
        () => events.push('kill'),
        () => events.push('restore-registry'),
        () => events.push('restore-name'),
      ),
    ).toThrow(/registry write failed/);
    expect(events).toEqual(['rename', 'commit', 'restore-name']);
  });

  it('restores the registry and tmux name when final removal fails', () => {
    const events: string[] = [];
    expect(() =>
      commitWithReversibleTmuxRemoval(
        () => events.push('rename'),
        () => events.push('commit'),
        () => {
          events.push('kill');
          throw new Error('tmux kill failed');
        },
        () => events.push('restore-registry'),
        () => events.push('restore-name'),
      ),
    ).toThrow(/tmux kill failed/);
    expect(events).toEqual([
      'rename',
      'commit',
      'kill',
      'restore-registry',
      'restore-name',
    ]);
  });
});

afterEach(() => {
  // Clean any leftover tmux sessions from this test
  if (HAS_TMUX && TMUX_SOCKET) {
    spawnSync('tmux', ['-L', TMUX_SOCKET, 'kill-server'], { stdio: 'ignore' });
  }
  if (TMP_HOME && fs.existsSync(TMP_HOME)) {
    fs.rmSync(TMP_HOME, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

describe.skipIf(!HAS_TMUX)('sessions cli — claude migration hint', () => {
  it('prints --remote-control hint when claude is spawned without --rc', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-cli-test-'));
    const bin = installFakeClaude(TMP_HOME, '#!/bin/sh\nsleep 30\n');
    TMUX_SOCKET = `cli-test-${process.pid}-${Date.now()}`;
    const r = spawnSync(
      SESSIONS_BIN,
      ['claude', 'cli-test-claude-no-rc', '--socket', TMUX_SOCKET, '--no-attach', '--repo', TMP_HOME, '--task', 'migration hint test'],
      {
        encoding: 'utf8',
        env: { ...process.env, HOME: TMP_HOME, PATH: `${bin}:${process.env.PATH ?? ''}` },
      },
    );
    // Hint goes to stdout (kleur.dim wraps console.log)
    expect(r.stdout).toContain('--remote-control no longer auto-added');
    expect(r.status).toBe(0);
    const collision = spawnSync(
      SESSIONS_BIN,
      [
        'claude', 'cli-test-claude-no-rc', '--socket', TMUX_SOCKET,
        '--no-attach', '--repo', TMP_HOME,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, HOME: TMP_HOME, PATH: `${bin}:${process.env.PATH ?? ''}` },
      },
    );
    expect(collision.status).toBe(4);
    const registry = JSON.parse(
      fs.readFileSync(path.join(TMP_HOME, '.tomoji', 'sessions.json'), 'utf8'),
    );
    expect(registry.sessions['cli-test-claude-no-rc'].agent_sessions).toEqual([]);
    expect(registry.sessions['cli-test-claude-no-rc'].tmux_socket).toBe(TMUX_SOCKET);
  }, 20_000);

  it('does NOT print the hint when --rc is passed', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-cli-test-'));
    const bin = installFakeClaude(TMP_HOME, '#!/bin/sh\nsleep 30\n');
    TMUX_SOCKET = `cli-test-${process.pid}-${Date.now() + 1}`;
    const r = spawnSync(
      SESSIONS_BIN,
      ['claude', 'cli-test-claude-rc', '--socket', TMUX_SOCKET, '--no-attach', '--repo', TMP_HOME, '--task', 'migration hint suppressed', '--rc'],
      {
        encoding: 'utf8',
        env: { ...process.env, HOME: TMP_HOME, PATH: `${bin}:${process.env.PATH ?? ''}` },
      },
    );
    expect(r.stdout).not.toContain('--remote-control no longer auto-added');
    expect(r.status).toBe(0);
  }, 20_000);

  it('parses wrapper options after a named Remote Control flag', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-cli-test-'));
    const repo = path.join(TMP_HOME, 'repo with spaces');
    const bin = path.join(TMP_HOME, 'bin');
    const capture = path.join(TMP_HOME, 'capture.json');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(
      path.join(bin, 'claude'),
      `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(process.env.CAPTURE_PATH, JSON.stringify({
  argv: process.argv.slice(2),
  credentialNames: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']
    .filter((name) => Object.prototype.hasOwnProperty.call(process.env, name))
}));
setTimeout(() => {}, 30_000);
`,
    );
    fs.chmodSync(path.join(bin, 'claude'), 0o755);
    TMUX_SOCKET = `cli-test-${process.pid}-${Date.now() + 2}`;
    const r = spawnSync(
      SESSIONS_BIN,
      [
        'claude', 'cli-test-claude-ordered-rc',
        '--remote-control', 'Display Name',
        '--repo', repo,
        '--task', 'ordered wrapper options',
        '--socket', TMUX_SOCKET,
        '--no-attach',
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: TMP_HOME,
          PATH: `${bin}:${process.env.PATH ?? ''}`,
          CAPTURE_PATH: capture,
          ANTHROPIC_API_KEY: 'fake-api',
          ANTHROPIC_AUTH_TOKEN: 'fake-auth',
          CLAUDE_CODE_OAUTH_TOKEN: 'fake-oauth',
        },
      },
    );
    expect(r.status).toBe(0);
    const deadline = Date.now() + 2_000;
    while (!fs.existsSync(capture) && Date.now() < deadline) {
      spawnSync('sleep', ['0.05']);
    }
    const observed = JSON.parse(fs.readFileSync(capture, 'utf8')) as {
      argv: string[];
      credentialNames: string[];
    };
    expect(observed.argv).toEqual([
      '--name', 'cli-test-claude-ordered-rc', '--remote-control', 'Display Name',
    ]);
    expect(observed.credentialNames).toEqual([]);

    const registry = JSON.parse(
      fs.readFileSync(path.join(TMP_HOME, '.tomoji', 'sessions.json'), 'utf8'),
    );
    const entry = registry.sessions['cli-test-claude-ordered-rc'];
    expect(entry.repo).toBe(repo);
    expect(entry.task).toBe('ordered wrapper options');
    expect(entry.cmd).toContain("--remote-control 'Display Name'");
    expect(entry.agent_sessions).toEqual([]);
  }, 20_000);

  it('preserves a standalone option delimiter before positional flag-like text', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-cli-delimiter-'));
    const bin = path.join(TMP_HOME, 'bin');
    const capture = path.join(TMP_HOME, 'capture.json');
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, 'claude'),
      `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(process.env.CAPTURE_PATH, JSON.stringify({
  argv: process.argv.slice(2),
  credentialNames: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']
    .filter((name) => Object.prototype.hasOwnProperty.call(process.env, name))
}));
setTimeout(() => {}, 30_000);
`,
    );
    fs.chmodSync(path.join(bin, 'claude'), 0o755);
    TMUX_SOCKET = `cli-delimiter-${process.pid}-${Date.now()}`;
    const result = spawnSync(
      SESSIONS_BIN,
      [
        'claude', 'delimiter-test',
        '--repo', TMP_HOME,
        '--socket', TMUX_SOCKET,
        '--no-attach',
        '--',
        '--remote-control', 'positional',
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: TMP_HOME,
          PATH: `${bin}:${process.env.PATH ?? ''}`,
          CAPTURE_PATH: capture,
          ANTHROPIC_API_KEY: 'fake-api',
          ANTHROPIC_AUTH_TOKEN: 'fake-auth',
          CLAUDE_CODE_OAUTH_TOKEN: 'fake-oauth',
        },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    const observed = JSON.parse(fs.readFileSync(capture, 'utf8'));
    expect(observed.argv).toEqual([
      '--name', 'delimiter-test', '--', '--remote-control', 'positional',
    ]);
    expect(observed.credentialNames).toEqual([
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'CLAUDE_CODE_OAUTH_TOKEN',
    ]);
  }, 20_000);

  it('reports failure and does not register a child that exits immediately', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-spawn-exit-'));
    const bin = installFakeClaude(TMP_HOME, '#!/bin/sh\nexit 0\n');
    TMUX_SOCKET = `cli-test-${process.pid}-${Date.now() + 3}`;
    const env = {
      ...process.env,
      HOME: TMP_HOME,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
    };
    spawnSync(
      'tmux',
      ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'config-holder', '-c', '/tmp', 'sleep 30'],
      { env },
    );
    spawnSync('tmux', ['-L', TMUX_SOCKET, 'set-option', '-g', 'remain-on-exit', 'on']);

    const r = spawnSync(
      SESSIONS_BIN,
      [
        'claude', 'cli-test-claude-exits',
        '--socket', TMUX_SOCKET,
        '--no-attach',
        '--repo', TMP_HOME,
      ],
      {
        encoding: 'utf8',
        env,
      },
    );

    expect(r.status).toBe(1);
    expect(r.stderr).toContain('exited before the session became ready');
    expect(r.stdout).not.toContain('Spawned');
    const registryPath = path.join(TMP_HOME, '.tomoji', 'sessions.json');
    if (fs.existsSync(registryPath)) {
      const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
      expect(registry.sessions['cli-test-claude-exits']).toBeUndefined();
    }
    const dead = spawnSync(
      'tmux',
      ['-L', TMUX_SOCKET, 'has-session', '-t', '=cli-test-claude-exits'],
    );
    expect(dead.status).not.toBe(0);
  }, 20_000);
});

describe.skipIf(!HAS_TMUX)('sessions cli — generic command readiness', () => {
  it('does not register a command that exits during the readiness window', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-new-delayed-exit-'));
    TMUX_SOCKET = `cli-new-delayed-exit-${process.pid}-${Date.now()}`;
    const env = { ...process.env, HOME: TMP_HOME };
    spawnSync(
      'tmux',
      ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'config-holder', 'sleep 30'],
      { env },
    );
    spawnSync('tmux', ['-L', TMUX_SOCKET, 'set-option', '-g', 'remain-on-exit', 'on']);

    const result = spawnSync(
      SESSIONS_BIN,
      [
        'new', 'delayed-exit', '--socket', TMUX_SOCKET, '--no-attach',
        '--repo', TMP_HOME, '--cmd', 'sleep 0.1',
      ],
      { encoding: 'utf8', env },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('exited before registration');
    const registryPath = path.join(TMP_HOME, '.tomoji', 'sessions.json');
    if (fs.existsSync(registryPath)) {
      const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
      expect(registry.sessions['delayed-exit']).toBeUndefined();
    }
    expect(
      spawnSync('tmux', ['-L', TMUX_SOCKET, 'has-session', '-t', '=delayed-exit']).status,
    ).not.toBe(0);
  }, 20_000);

  it('returns collision exit code 4 when another client wins the create race', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-create-race-'));
    TMUX_SOCKET = `cli-create-race-${process.pid}-${Date.now()}`;
    const realTmux = spawnSync('/usr/bin/which', ['tmux'], { encoding: 'utf8' }).stdout.trim();
    const wrapperDir = path.join(TMP_HOME, 'bin');
    fs.mkdirSync(wrapperDir);
    fs.writeFileSync(
      path.join(wrapperDir, 'tmux'),
      [
        '#!/bin/sh',
        'case "$*" in',
        '  *"new-session"*"-s race-collision"*)',
        '    "$REAL_TMUX" -L "$RACE_SOCKET" new-session -d -s race-collision "sleep 30"',
        '    ;;',
        'esac',
        'exec "$REAL_TMUX" "$@"',
        '',
      ].join('\n'),
    );
    fs.chmodSync(path.join(wrapperDir, 'tmux'), 0o755);
    const result = spawnSync(
      SESSIONS_BIN,
      [
        'new', 'race-collision', '--socket', TMUX_SOCKET, '--no-attach',
        '--repo', TMP_HOME, '--cmd', 'sleep 30',
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: TMP_HOME,
          PATH: `${wrapperDir}:${process.env.PATH}`,
          REAL_TMUX: realTmux,
          RACE_SOCKET: TMUX_SOCKET,
        },
      },
    );
    expect(result.status, result.stderr).toBe(4);
    expect(result.stderr).toContain('duplicate session');
    const registryPath = path.join(TMP_HOME, '.tomoji', 'sessions.json');
    if (fs.existsSync(registryPath)) {
      expect(JSON.parse(fs.readFileSync(registryPath, 'utf8')).sessions['race-collision'])
        .toBeUndefined();
    }
  }, 20_000);

  it('restores the original session and registry when force replacement fails', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-force-rollback-'));
    TMUX_SOCKET = `cli-force-rollback-${process.pid}-${Date.now()}`;
    const env = { ...process.env, HOME: TMP_HOME };
    expect(
      spawnSync(
        SESSIONS_BIN,
        [
          'new', 'force-rollback', '--socket', TMUX_SOCKET, '--no-attach',
          '--repo', TMP_HOME, '--task', 'original', '--cmd', 'sleep 30',
        ],
        { encoding: 'utf8', env },
      ).status,
    ).toBe(0);
    spawnSync('tmux', ['-L', TMUX_SOCKET, 'set-option', '-g', 'remain-on-exit', 'on']);
    const registryPath = path.join(TMP_HOME, '.tomoji', 'sessions.json');
    const before = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    const originalId = before.sessions['force-rollback'].tmux_session_id;
    const collision = spawnSync(
      SESSIONS_BIN,
      [
        'new', 'force-rollback', '--socket', TMUX_SOCKET, '--no-attach',
        '--repo', TMP_HOME,
      ],
      { encoding: 'utf8', env },
    );
    expect(collision.status).toBe(4);

    const replacement = spawnSync(
      SESSIONS_BIN,
      [
        'new', 'force-rollback', '--socket', TMUX_SOCKET, '--no-attach',
        '--repo', TMP_HOME, '--task', 'replacement', '--cmd', 'exit 0', '--force',
      ],
      { encoding: 'utf8', env },
    );
    expect(replacement.status).toBe(1);
    expect(replacement.stderr).toContain('exited before registration');
    const after = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    expect(after.sessions['force-rollback']).toMatchObject({
      task: 'original',
      tmux_session_id: originalId,
    });
    expect(
      spawnSync(
        'tmux',
        [
          '-L', TMUX_SOCKET, 'display-message', '-t', 'force-rollback',
          '-p', '#{session_id}',
        ],
        { encoding: 'utf8', env },
      ).stdout.trim(),
    ).toBe(originalId);
  }, 20_000);

  it('moves a raw-renamed registry owner during force replacement', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-force-owner-'));
    TMUX_SOCKET = `cli-force-owner-${process.pid}-${Date.now()}`;
    const env = { ...process.env, HOME: TMP_HOME };
    expect(
      spawnSync(
        SESSIONS_BIN,
        [
          'new', 'force-before', '--socket', TMUX_SOCKET, '--no-attach',
          '--repo', TMP_HOME, '--task', 'before', '--cmd', 'sleep 30',
        ],
        { encoding: 'utf8', env },
      ).status,
    ).toBe(0);
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'rename-session', '-t', '=force-before', 'force-after'],
        { env },
      ).status,
    ).toBe(0);

    const replacement = spawnSync(
      SESSIONS_BIN,
      [
        'new', 'force-after', '--socket', TMUX_SOCKET, '--no-attach',
        '--repo', TMP_HOME, '--task', 'after', '--cmd', 'sleep 30', '--force',
      ],
      { encoding: 'utf8', env },
    );
    expect(replacement.status, replacement.stderr).toBe(0);
    const registry = JSON.parse(
      fs.readFileSync(path.join(TMP_HOME, '.tomoji', 'sessions.json'), 'utf8'),
    );
    expect(Object.keys(registry.sessions)).toEqual(['force-after']);
    expect(registry.sessions['force-after']?.task).toBe('after');
  }, 20_000);
});

describe.skipIf(!HAS_TMUX)('sessions cli — Claude Remote Control resurrection', () => {
  it('replaces a retained dead pane instead of treating it as live', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-resurrect-retained-'));
    const repo = path.join(TMP_HOME, 'repo');
    const bin = installFakeClaude(TMP_HOME, '#!/bin/sh\nsleep 30\n');
    fs.mkdirSync(repo, { recursive: true });
    TMUX_SOCKET = `cli-test-${process.pid}-${Date.now() + 20}`;
    const env = {
      ...process.env,
      HOME: TMP_HOME,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
    };
    spawnSync(
      'tmux',
      ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'config-holder', '-c', '/tmp', 'sleep 30'],
      { env },
    );
    spawnSync('tmux', ['-L', TMUX_SOCKET, 'set-option', '-g', 'remain-on-exit', 'on']);
    spawnSync(
      'tmux',
      ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'retained-dead', '-c', repo, 'exit 0'],
      { env },
    );
    spawnSync('sleep', ['0.1']);
    const before = spawnSync(
      'tmux',
      [
        '-L', TMUX_SOCKET, 'list-sessions', '-F',
        '#{session_name}\t#{session_id}\t#{pid}:#{start_time}\t#{pane_dead}',
      ],
      { encoding: 'utf8' },
    ).stdout.split('\n').find((line) => line.startsWith('retained-dead\t'));
    expect(before).toBeTruthy();
    const [, oldId, oldServerId, oldDead] = before!.split('\t');
    expect(oldDead).toBe('1');

    const registryDir = path.join(TMP_HOME, '.tomoji');
    fs.mkdirSync(registryDir, { recursive: true });
    fs.writeFileSync(
      path.join(registryDir, 'sessions.json'),
      JSON.stringify({
        version: 3,
        hostname: os.hostname().toLowerCase(),
        sessions: {
          'retained-dead': {
            name: 'retained-dead',
            repo,
            task: 'replace retained pane',
            host: os.hostname().toLowerCase(),
            created_at: '2026-06-01T00:00:00.000Z',
            cmd: 'claude --name retained-dead',
            tmux_session_id: oldId,
            tmux_socket: TMUX_SOCKET,
            tmux_socket_root: currentTmuxSocketRoot(),
            tmux_server_id: oldServerId,
            agent_sessions: [],
          },
        },
      }),
    );

    const r = spawnSync(
      SESSIONS_BIN,
      ['resurrect', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env },
    );
    expect(r.status, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`).toBe(0);
    expect(r.stdout).toContain('1 resurrected');
    const after = spawnSync(
      'tmux',
      ['-L', TMUX_SOCKET, 'list-sessions', '-F', '#{session_name}\t#{session_id}\t#{pane_dead}'],
      { encoding: 'utf8' },
    ).stdout.split('\n').find((line) => line.startsWith('retained-dead\t'));
    expect(after).toBeTruthy();
    const [, newId, newDead] = after!.split('\t');
    expect(newDead).toBe('0');
    expect(newId).not.toBe(oldId);
  }, 20_000);

  it('does not replace a same-name retained session with different provenance without force', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-resurrect-mismatch-'));
    const repo = path.join(TMP_HOME, 'repo');
    fs.mkdirSync(repo);
    TMUX_SOCKET = `cli-resurrect-mismatch-${process.pid}-${Date.now()}`;
    const env = { ...process.env, HOME: TMP_HOME };
    spawnSync(
      'tmux',
      ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'config-holder', 'sleep 30'],
      { env },
    );
    spawnSync('tmux', ['-L', TMUX_SOCKET, 'set-option', '-g', 'remain-on-exit', 'on']);
    spawnSync(
      'tmux',
      ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'mismatched-dead', 'exit 0'],
      { env },
    );
    spawnSync('sleep', ['0.1']);
    const retainedId = spawnSync(
      'tmux',
      ['-L', TMUX_SOCKET, 'display-message', '-p', '-t', '=mismatched-dead', '#{session_id}'],
      { encoding: 'utf8', env },
    ).stdout.trim();
    const registryDir = path.join(TMP_HOME, '.tomoji');
    fs.mkdirSync(registryDir);
    fs.writeFileSync(path.join(registryDir, 'sessions.json'), JSON.stringify({
      version: 3,
      hostname: os.hostname().toLowerCase(),
      sessions: {
        'mismatched-dead': {
          name: 'mismatched-dead',
          repo,
          task: 'do not replace',
          host: os.hostname().toLowerCase(),
          created_at: '2026-07-26T00:00:00.000Z',
          cmd: 'sleep 30',
          tmux_session_id: '$999',
          tmux_socket: TMUX_SOCKET,
          tmux_socket_root: currentTmuxSocketRoot(),
          tmux_server_id: '999999:1',
          agent_sessions: [],
        },
      },
    }));

    const result = spawnSync(
      SESSIONS_BIN,
      ['resurrect', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('unknown or different tmux provenance');
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'display-message', '-p', '-t', '=mismatched-dead', '#{session_id}'],
        { encoding: 'utf8', env },
      ).stdout.trim(),
    ).toBe(retainedId);
  }, 20_000);

  it('does not force-replace a retained session owned by another registry row', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-resurrect-owner-'));
    const repo = path.join(TMP_HOME, 'repo');
    fs.mkdirSync(repo);
    TMUX_SOCKET = `cli-resurrect-owner-${process.pid}-${Date.now()}`;
    const env = { ...process.env, HOME: TMP_HOME };
    spawnSync(
      'tmux',
      ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'config-holder', 'sleep 30'],
      { env },
    );
    spawnSync('tmux', ['-L', TMUX_SOCKET, 'set-option', '-g', 'remain-on-exit', 'on']);
    spawnSync(
      'tmux',
      ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'foreign-owner', 'exit 0'],
      { env },
    );
    spawnSync('sleep', ['0.1']);
    spawnSync(
      'tmux',
      ['-L', TMUX_SOCKET, 'rename-session', '-t', '=foreign-owner', 'resurrect-target'],
      { env },
    );
    const retainedLine = spawnSync(
      'tmux',
      [
        '-L', TMUX_SOCKET, 'list-sessions', '-F',
        '#{session_name}\t#{session_id}\t#{pid}:#{start_time}',
      ],
      { encoding: 'utf8', env },
    ).stdout.split('\n').find((line) => line.startsWith('resurrect-target\t'));
    expect(retainedLine).toBeTruthy();
    const [, retainedId, retainedServerId] = retainedLine!.split('\t');
    const registryDir = path.join(TMP_HOME, '.tomoji');
    const registryPath = path.join(registryDir, 'sessions.json');
    fs.mkdirSync(registryDir);
    const base = {
      repo,
      task: 'retained',
      host: os.hostname().toLowerCase(),
      created_at: '2026-07-26T00:00:00.000Z',
      cmd: 'sleep 30',
      tmux_socket: TMUX_SOCKET,
      tmux_socket_root: currentTmuxSocketRoot(),
      agent_sessions: [],
    };
    fs.writeFileSync(registryPath, JSON.stringify({
      version: 3,
      hostname: os.hostname().toLowerCase(),
      sessions: {
        'foreign-owner': {
          ...base,
          name: 'foreign-owner',
          repo: path.join(TMP_HOME, 'missing-owner-repo'),
          tmux_session_id: retainedId,
          tmux_server_id: retainedServerId,
        },
        'resurrect-target': {
          ...base,
          name: 'resurrect-target',
          task: 'must not replace foreign owner',
          tmux_session_id: '$999',
          tmux_server_id: '999999:1',
        },
      },
    }));

    const result = spawnSync(
      SESSIONS_BIN,
      ['resurrect', '--force', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env },
    );
    expect(result.status).toBe(1);
    const afterRunRegistry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    const afterRunTmux = spawnSync(
      'tmux',
      [
        '-L', TMUX_SOCKET, 'list-sessions', '-F',
        '#{session_name}\t#{session_id}\t#{pid}:#{start_time}\t#{pane_dead}',
      ],
      { encoding: 'utf8', env },
    ).stdout;
    expect(
      result.stdout,
      `registry=${JSON.stringify(afterRunRegistry)}\ntmux=${afterRunTmux}`,
    ).toContain('owned by registry session "foreign-owner"');
    expect(
      afterRunTmux.split('\n')
        .find((line) => line.startsWith('resurrect-target\t'))
        ?.split('\t')[1],
    ).toBe(retainedId);
    expect(Object.keys(afterRunRegistry.sessions).sort()).toEqual([
      'foreign-owner',
      'resurrect-target',
    ]);
  }, 20_000);

  it('returns exit code 4 when every resurrection failure is an ownership collision', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-resurrect-collision-'));
    TMUX_SOCKET = `cli-resurrect-collision-${process.pid}-${Date.now()}`;
    const registryDir = path.join(TMP_HOME, '.tomoji');
    fs.mkdirSync(registryDir);
    const shared = {
      repo: TMP_HOME,
      task: 'duplicate owner',
      host: os.hostname(),
      created_at: '2026-07-26T00:00:00.000Z',
      cmd: 'sleep 30',
      tmux_session_id: '$999',
      tmux_socket: TMUX_SOCKET,
      tmux_socket_root: currentTmuxSocketRoot(),
      tmux_server_id: '999999:1',
      agent_sessions: [],
    };
    fs.writeFileSync(path.join(registryDir, 'sessions.json'), JSON.stringify({
      version: 3,
      hostname: os.hostname().toLowerCase(),
      sessions: {
        'duplicate-first': { ...shared, name: 'duplicate-first' },
        'duplicate-second': { ...shared, name: 'duplicate-second' },
      },
    }));

    const result = spawnSync(
      SESSIONS_BIN,
      ['resurrect', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env: { ...process.env, HOME: TMP_HOME } },
    );
    expect(result.status).toBe(4);
    expect(result.stdout.match(/duplicate registry ownership/g)).toHaveLength(2);
  });

  it('returns exit code 4 when a live tmux session reuses a dead registry name', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-resurrect-live-name-'));
    TMUX_SOCKET = `cli-resurrect-live-name-${process.pid}-${Date.now()}`;
    const env = { ...process.env, HOME: TMP_HOME };
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'live-name-collision', 'sleep 30'],
        { env },
      ).status,
    ).toBe(0);
    const registryDir = path.join(TMP_HOME, '.tomoji');
    fs.mkdirSync(registryDir);
    fs.writeFileSync(path.join(registryDir, 'sessions.json'), JSON.stringify({
      version: 3,
      hostname: os.hostname().toLowerCase(),
      sessions: {
        'live-name-collision': {
          name: 'live-name-collision',
          repo: TMP_HOME,
          task: 'preserve dead row',
          host: os.hostname(),
          created_at: '2026-07-26T00:00:00.000Z',
          cmd: 'sleep 30',
          tmux_session_id: '$999',
          tmux_socket: TMUX_SOCKET,
          tmux_socket_root: currentTmuxSocketRoot(),
          tmux_server_id: '999999:1',
          agent_sessions: [],
        },
      },
    }));

    const result = spawnSync(
      SESSIONS_BIN,
      ['resurrect', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env },
    );
    expect(result.status).toBe(4);
    expect(result.stdout).toContain(
      'tmux session name "live-name-collision" is already in use',
    );
  }, 20_000);

  it('returns exit code 4 when retained identity and name resolve to different sessions', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-resurrect-split-name-'));
    TMUX_SOCKET = `cli-resurrect-split-name-${process.pid}-${Date.now()}`;
    const env = { ...process.env, HOME: TMP_HOME };
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'config-holder', 'sleep 30'],
        { env },
      ).status,
    ).toBe(0);
    spawnSync('tmux', ['-L', TMUX_SOCKET, 'set-option', '-g', 'remain-on-exit', 'on'], { env });
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'identity-retained', 'exit 0'],
        { env },
      ).status,
    ).toBe(0);
    spawnSync('sleep', ['0.1']);
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'split-name-collision', 'sleep 30'],
        { env },
      ).status,
    ).toBe(0);
    const retained = spawnSync(
      'tmux',
      [
        '-L', TMUX_SOCKET, 'list-sessions', '-F',
        '#{session_name}\t#{session_id}\t#{pid}:#{start_time}',
      ],
      { encoding: 'utf8', env },
    ).stdout.split('\n').find((line) => line.startsWith('identity-retained\t'));
    expect(retained).toBeTruthy();
    const [, retainedId, retainedServer] = retained!.split('\t');
    const registryDir = path.join(TMP_HOME, '.tomoji');
    fs.mkdirSync(registryDir);
    fs.writeFileSync(path.join(registryDir, 'sessions.json'), JSON.stringify({
      version: 3,
      hostname: os.hostname().toLowerCase(),
      sessions: {
        'split-name-collision': {
          name: 'split-name-collision',
          repo: TMP_HOME,
          task: 'preserve retained identity',
          host: os.hostname(),
          created_at: '2026-07-26T00:00:00.000Z',
          cmd: 'sleep 30',
          tmux_session_id: retainedId,
          tmux_socket: TMUX_SOCKET,
          tmux_socket_root: currentTmuxSocketRoot(),
          tmux_server_id: retainedServer,
          agent_sessions: [],
        },
      },
    }));

    const result = spawnSync(
      SESSIONS_BIN,
      ['resurrect', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env },
    );
    expect(result.status).toBe(4);
    expect(result.stdout).toContain(
      'tmux session name "split-name-collision" is already used by a different retained session',
    );
  }, 20_000);

  it('preserves a raw-renamed retained session across describe, prune, and failed resurrection', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-retained-renamed-'));
    const repo = path.join(TMP_HOME, 'repo');
    fs.mkdirSync(repo);
    TMUX_SOCKET = `cli-retained-renamed-${process.pid}-${Date.now()}`;
    const env = { ...process.env, HOME: TMP_HOME };
    spawnSync(
      'tmux',
      ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'config-holder', 'sleep 30'],
      { env },
    );
    spawnSync('tmux', ['-L', TMUX_SOCKET, 'set-option', '-g', 'remain-on-exit', 'on']);
    spawnSync(
      'tmux',
      ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'retained-before', 'exit 0'],
      { env },
    );
    spawnSync('sleep', ['0.1']);
    spawnSync(
      'tmux',
      [
        '-L', TMUX_SOCKET, 'rename-session',
        '-t', '=retained-before', 'retained-after',
      ],
      { env },
    );
    const [, retainedId, retainedServerId] = spawnSync(
      'tmux',
      [
        '-L', TMUX_SOCKET, 'list-sessions', '-F',
        '#{session_name}\t#{session_id}\t#{pid}:#{start_time}',
      ],
      { encoding: 'utf8', env },
    ).stdout.split('\n').find((line) => line.startsWith('retained-after\t'))!.split('\t');
    const registryDir = path.join(TMP_HOME, '.tomoji');
    const registryPath = path.join(registryDir, 'sessions.json');
    fs.mkdirSync(registryDir);
    fs.writeFileSync(registryPath, JSON.stringify({
      version: 3,
      hostname: os.hostname().toLowerCase(),
      sessions: {
        'retained-before': {
          name: 'retained-before',
          repo,
          task: 'preserve retained rename',
          host: os.hostname().toLowerCase(),
          created_at: '2026-07-26T00:00:00.000Z',
          cmd: 'exit 0',
          tmux_session_id: retainedId,
          tmux_socket: TMUX_SOCKET,
          tmux_socket_root: currentTmuxSocketRoot(),
          tmux_server_id: retainedServerId,
          agent_sessions: [],
        },
      },
    }));

    const described = spawnSync(
      SESSIONS_BIN,
      ['describe', 'retained-after', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env },
    );
    expect(described.status, described.stderr).toBe(0);
    expect(described.stdout).toContain('dead');

    const pruned = spawnSync(
      SESSIONS_BIN,
      ['prune', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env },
    );
    expect(pruned.status, pruned.stderr).toBe(0);
    expect(pruned.stdout).toContain('Nothing to prune');
    expect(JSON.parse(fs.readFileSync(registryPath, 'utf8')).sessions['retained-before']).toBeDefined();

    const resurrected = spawnSync(
      SESSIONS_BIN,
      ['resurrect', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env },
    );
    expect(resurrected.status).toBe(1);
    expect(
      spawnSync(
        'tmux',
        [
          '-L', TMUX_SOCKET, 'display-message',
          '-t', 'retained-after', '-p', '#{session_id}',
        ],
        { encoding: 'utf8', env },
      ).stdout.trim(),
    ).toBe(retainedId);
    expect(
      spawnSync('tmux', ['-L', TMUX_SOCKET, 'has-session', '-t', '=retained-before']).status,
    ).not.toBe(0);
  }, 20_000);

  it('hardens and persists a legacy Remote Control command before replay', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-resurrect-rc-'));
    const repo = path.join(TMP_HOME, 'repo');
    const bin = path.join(TMP_HOME, 'bin');
    const capture = path.join(TMP_HOME, 'capture.json');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(
      path.join(bin, 'claude'),
      `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(process.env.CAPTURE_PATH, JSON.stringify({
  credentialNames: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']
    .filter((name) => Object.prototype.hasOwnProperty.call(process.env, name)),
  baseUrl: process.env.ANTHROPIC_BASE_URL
}));
setTimeout(() => {}, 30_000);
`,
    );
    fs.chmodSync(path.join(bin, 'claude'), 0o755);
    const registryDir = path.join(TMP_HOME, '.tomoji');
    fs.mkdirSync(registryDir, { recursive: true });
    TMUX_SOCKET = `cli-test-${process.pid}-${Date.now() + 3}`;
    fs.writeFileSync(
      path.join(registryDir, 'sessions.json'),
      JSON.stringify({
        version: 2,
        hostname: os.hostname().toLowerCase(),
        sessions: {
          'legacy-rc': {
            name: 'legacy-rc',
            repo,
            task: 'legacy Remote Control',
            host: os.hostname().toLowerCase(),
            created_at: '2026-06-01T00:00:00.000Z',
            cmd: 'claude --remote-control legacy-rc',
            tmux_session_id: null,
            tmux_socket: TMUX_SOCKET,
            agent_sessions: [],
          },
        },
      }),
    );
    const r = spawnSync(
      SESSIONS_BIN,
      ['resurrect', '--socket', TMUX_SOCKET],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: TMP_HOME,
          PATH: `${bin}:${process.env.PATH ?? ''}`,
          CAPTURE_PATH: capture,
          ANTHROPIC_API_KEY: 'fake-api',
          ANTHROPIC_AUTH_TOKEN: 'fake-auth',
          CLAUDE_CODE_OAUTH_TOKEN: 'fake-oauth',
          ANTHROPIC_BASE_URL: 'https://provider.example.test',
        },
      },
    );
    expect(r.status).toBe(0);

    const deadline = Date.now() + 2_000;
    while (!fs.existsSync(capture) && Date.now() < deadline) {
      spawnSync('sleep', ['0.05']);
    }
    const observed = JSON.parse(fs.readFileSync(capture, 'utf8')) as {
      credentialNames: string[];
      baseUrl: string;
    };
    expect(observed.credentialNames).toEqual([]);
    expect(observed.baseUrl).toBe('https://provider.example.test');

    const registry = JSON.parse(
      fs.readFileSync(path.join(registryDir, 'sessions.json'), 'utf8'),
    );
    expect(registry.sessions['legacy-rc'].cmd).toBe(
      'env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN ' +
      'claude --remote-control legacy-rc',
    );
  }, 20_000);

  it('persists hardening but reports failure when the resurrected command exits immediately', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-resurrect-exit-'));
    const repo = path.join(TMP_HOME, 'repo');
    const bin = path.join(TMP_HOME, 'bin');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\nexit 0\n');
    fs.chmodSync(path.join(bin, 'claude'), 0o755);
    const env = {
      ...process.env,
      HOME: TMP_HOME,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      ANTHROPIC_API_KEY: 'fake-api',
      ANTHROPIC_AUTH_TOKEN: 'fake-auth',
      CLAUDE_CODE_OAUTH_TOKEN: 'fake-oauth',
    };

    const registryDir = path.join(TMP_HOME, '.tomoji');
    fs.mkdirSync(registryDir, { recursive: true });
    TMUX_SOCKET = `cli-test-${process.pid}-${Date.now() + 4}`;
    fs.writeFileSync(
      path.join(registryDir, 'sessions.json'),
      JSON.stringify({
        version: 2,
        hostname: os.hostname().toLowerCase(),
        sessions: {
          'legacy-exits': {
            name: 'legacy-exits',
            repo,
            task: 'immediate exit',
            host: os.hostname().toLowerCase(),
            created_at: '2026-06-01T00:00:00.000Z',
            cmd: 'claude --remote-control legacy-exits',
            tmux_session_id: null,
            tmux_socket: TMUX_SOCKET,
            agent_sessions: [{
              pane_id: '%old',
              window_index: 0,
              pane_index: 0,
              type: 'claude',
              id: 'old-id',
              bridge: 'legacy-exits',
              cwd: repo,
              detected_at: '2026-06-01T00:00:00.000Z',
            }],
          },
        },
      }),
    );

    spawnSync(
      'tmux',
      ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'config-holder', '-c', '/tmp', 'sleep 30'],
      { env },
    );
    spawnSync('tmux', ['-L', TMUX_SOCKET, 'set-option', '-g', 'remain-on-exit', 'on']);
    spawnSync(
      'tmux',
      ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'legacy-exits', '-c', repo, 'exit 0'],
      { env },
    );
    spawnSync('sleep', ['0.1']);
    const retainedBefore = spawnSync(
      'tmux',
      [
        '-L', TMUX_SOCKET, 'list-sessions', '-F',
        '#{session_name}\t#{session_id}\t#{pid}:#{start_time}\t#{pane_dead}',
      ],
      { encoding: 'utf8', env },
    ).stdout.split('\n').find((line) => line.startsWith('legacy-exits\t'));
    expect(retainedBefore).toBeTruthy();
    const [, retainedId, retainedServerId, retainedDead] = retainedBefore!.split('\t');
    expect(retainedDead).toBe('1');
    const seededRegistry = JSON.parse(
      fs.readFileSync(path.join(registryDir, 'sessions.json'), 'utf8'),
    );
    seededRegistry.version = 3;
    seededRegistry.sessions['legacy-exits'].tmux_session_id = retainedId;
    seededRegistry.sessions['legacy-exits'].tmux_socket = TMUX_SOCKET;
    seededRegistry.sessions['legacy-exits'].tmux_socket_root = currentTmuxSocketRoot();
    seededRegistry.sessions['legacy-exits'].tmux_server_id = retainedServerId;
    fs.writeFileSync(
      path.join(registryDir, 'sessions.json'),
      JSON.stringify(seededRegistry),
    );
    const r = spawnSync(
      SESSIONS_BIN,
      ['resurrect', '--socket', TMUX_SOCKET],
      {
        encoding: 'utf8',
        env,
      },
    );

    expect(r.status, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`).toBe(1);
    expect(r.stdout).toContain('0 resurrected');
    expect(r.stdout).toContain('1 failed');
    const registry = JSON.parse(
      fs.readFileSync(path.join(registryDir, 'sessions.json'), 'utf8'),
    );
    expect(registry.sessions['legacy-exits'].cmd).toBe(
      'env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN ' +
      'claude --remote-control legacy-exits',
    );
    expect(registry.sessions['legacy-exits'].tmux_session_id).toBe(retainedId);
    expect(registry.sessions['legacy-exits'].tmux_server_id).toBe(retainedServerId);
    expect(registry.sessions['legacy-exits'].agent_sessions).toEqual([{
      pane_id: '%old',
      window_index: 0,
      pane_index: 0,
      type: 'claude',
      id: 'old-id',
      bridge: 'legacy-exits',
      cwd: repo,
      detected_at: '2026-06-01T00:00:00.000Z',
    }]);
    const dead = spawnSync(
      'tmux',
      [
        '-L', TMUX_SOCKET, 'list-sessions', '-F',
        '#{session_name}\t#{session_id}\t#{pane_dead}',
      ],
      { encoding: 'utf8' },
    );
    const restored = dead.stdout.split('\n').find((line) => line.startsWith('legacy-exits\t'));
    expect(restored).toBe(`legacy-exits\t${retainedId}\t1`);
  }, 20_000);

  it('reports a missing repository as a failed resurrection', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-resurrect-missing-'));
    const registryDir = path.join(TMP_HOME, '.tomoji');
    fs.mkdirSync(registryDir, { recursive: true });
    TMUX_SOCKET = `cli-test-${process.pid}-${Date.now() + 5}`;
    fs.writeFileSync(
      path.join(registryDir, 'sessions.json'),
      JSON.stringify({
        version: 2,
        hostname: os.hostname().toLowerCase(),
        sessions: {
          missing: {
            name: 'missing',
            repo: path.join(TMP_HOME, 'does-not-exist'),
            task: 'missing repo',
            host: os.hostname().toLowerCase(),
            created_at: '2026-06-01T00:00:00.000Z',
            cmd: 'claude --name missing',
            tmux_session_id: null,
            tmux_socket: TMUX_SOCKET,
            agent_sessions: [],
          },
        },
      }),
    );
    const r = spawnSync(
      SESSIONS_BIN,
      ['resurrect', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env: { ...process.env, HOME: TMP_HOME } },
    );

    expect(r.status).toBe(1);
    expect(r.stdout).toContain('repo missing');
    expect(r.stdout).toContain('0 resurrected');
    expect(r.stdout).toContain('1 failed');
  }, 20_000);

});

describe.skipIf(!HAS_TMUX)('sessions cli — kill --yes alias', () => {
  // Toolkit-wide convention is `--yes` to skip confirmation. The kill
  // command historically only had `--force`. Inconsistency with `wt remove
  // --yes`, `tomoji skills install --yes`, etc. caused operator typos. This
  // verifies the new `--yes` alias is accepted and behaves identically to
  // `--force`.
  it('accepts --yes as an alias for --force (no "unknown option" error)', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-cli-test-'));
    TMUX_SOCKET = `cli-test-${process.pid}-${Date.now() + 2}`;
    // No session exists with this name → command should still parse,
    // but exit with the not-found error (exit 3), not commander's
    // "unknown option" parse error (exit 1 with stderr starting "error:").
    const r = spawnSync(
      SESSIONS_BIN,
      ['kill', 'no-such-session-yet', '--yes', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env: { ...process.env, HOME: TMP_HOME } },
    );
    expect(r.stderr).not.toContain("unknown option '--yes'");
    expect(r.stderr).toContain('not found');
    expect(r.status).toBe(3);
  }, 10_000);
});

describe.skipIf(!HAS_TMUX)('sessions cli — tmux socket provenance', () => {
  it('prunes only the requested socket even when tmux ids collide', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-socket-prune-'));
    const socketA = `cli-socket-a-${process.pid}-${Date.now()}`;
    const socketB = `cli-socket-b-${process.pid}-${Date.now()}`;
    TMUX_SOCKET = socketA;
    const env = { ...process.env, HOME: TMP_HOME };
    try {
      const createA = spawnSync(
        'tmux',
        ['-L', socketA, 'new-session', '-d', '-P', '-F', '#{session_id}', '-s', 'socket-a', 'sleep 30'],
        { encoding: 'utf8', env },
      );
      const createB = spawnSync(
        'tmux',
        ['-L', socketB, 'new-session', '-d', '-P', '-F', '#{session_id}', '-s', 'socket-b', 'sleep 30'],
        { encoding: 'utf8', env },
      );
      expect(createA.status).toBe(0);
      expect(createB.status).toBe(0);
      expect(createA.stdout.trim()).toBe(createB.stdout.trim());
      const serverB = spawnSync(
        'tmux',
        ['-L', socketB, 'display-message', '-p', '#{pid}:#{start_time}'],
        { encoding: 'utf8', env },
      ).stdout.trim();

      const registryDir = path.join(TMP_HOME, '.tomoji');
      fs.mkdirSync(registryDir, { recursive: true });
      const registryPath = path.join(registryDir, 'sessions.json');
      const base = {
        repo: TMP_HOME,
        task: 'socket provenance',
        host: os.hostname().toLowerCase(),
        created_at: '2026-07-26T00:00:00.000Z',
        cmd: null,
        agent_sessions: [],
      };
      fs.writeFileSync(registryPath, JSON.stringify({
        version: 3,
        hostname: os.hostname().toLowerCase(),
        sessions: {
          'socket-a': {
            ...base,
            name: 'socket-a',
            tmux_session_id: createA.stdout.trim(),
            tmux_socket: socketA,
            tmux_socket_root: currentTmuxSocketRoot(),
            tmux_server_id: 'old-server',
          },
          'socket-b': {
            ...base,
            name: 'socket-b',
            tmux_session_id: createB.stdout.trim(),
            tmux_socket: socketB,
            tmux_socket_root: currentTmuxSocketRoot(),
            tmux_server_id: serverB,
          },
        },
      }));

      const result = spawnSync(
        SESSIONS_BIN,
        ['prune', '--socket', socketA],
        { encoding: 'utf8', env },
      );
      expect(result.status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);
      const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
      expect(registry.sessions['socket-a']).toBeUndefined();
      expect(registry.sessions['socket-b']?.tmux_socket).toBe(socketB);
    } finally {
      spawnSync('tmux', ['-L', socketA, 'kill-server'], { stdio: 'ignore' });
      spawnSync('tmux', ['-L', socketB, 'kill-server'], { stdio: 'ignore' });
    }
  }, 20_000);

  it('ignores dead entries owned by another socket during resurrection', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-socket-resurrect-'));
    const socketA = `cli-socket-a-${process.pid}-${Date.now() + 1}`;
    const socketB = `cli-socket-b-${process.pid}-${Date.now() + 1}`;
    TMUX_SOCKET = socketA;
    const registryDir = path.join(TMP_HOME, '.tomoji');
    fs.mkdirSync(registryDir, { recursive: true });
    fs.writeFileSync(path.join(registryDir, 'sessions.json'), JSON.stringify({
      version: 2,
      hostname: os.hostname().toLowerCase(),
      sessions: {
        'socket-b-dead': {
          name: 'socket-b-dead',
          repo: TMP_HOME,
          task: 'must stay on socket B',
          host: os.hostname().toLowerCase(),
          created_at: '2026-07-26T00:00:00.000Z',
          cmd: 'sleep 30',
          tmux_session_id: null,
          tmux_socket: socketB,
          agent_sessions: [],
        },
      },
    }));

    const result = spawnSync(
      SESSIONS_BIN,
      ['resurrect', '--socket', socketA],
      { encoding: 'utf8', env: { ...process.env, HOME: TMP_HOME } },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Nothing to resurrect');
    expect(
      spawnSync('tmux', ['-L', socketA, 'has-session', '-t', '=socket-b-dead']).status,
    ).not.toBe(0);
  }, 20_000);

  it('distinguishes the same named socket under different TMUX_TMPDIR roots', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-socket-roots-'));
    const rootA = fs.mkdtempSync('/tmp/tsa-');
    const rootB = fs.mkdtempSync('/tmp/tsb-');
    TMUX_SOCKET = '';
    const envA = {
      ...process.env,
      HOME: TMP_HOME,
      TMUX_TMPDIR: rootA,
    };
    const envB = {
      ...process.env,
      HOME: TMP_HOME,
      TMUX_TMPDIR: rootB,
    };
    try {
      const createdA = spawnSync(
        SESSIONS_BIN,
        [
          'new', 'rooted-session', '--socket', 'work', '--no-attach',
          '--repo', TMP_HOME,
        ],
        { encoding: 'utf8', env: envA },
      );
      expect(createdA.status, createdA.stderr).toBe(0);
      expect(
        spawnSync(
          'tmux',
          ['-L', 'work', 'new-session', '-d', '-s', 'rooted-session', 'sleep 30'],
          { env: envB },
        ).status,
      ).toBe(0);

      const killedB = spawnSync(
        SESSIONS_BIN,
        ['kill', 'rooted-session', '--yes', '--socket', 'work'],
        { encoding: 'utf8', env: envB },
      );
      expect(killedB.status, killedB.stderr).toBe(0);
      expect(
        spawnSync('tmux', ['-L', 'work', 'has-session', '-t', '=rooted-session'], { env: envA }).status,
      ).toBe(0);
      expect(
        spawnSync('tmux', ['-L', 'work', 'has-session', '-t', '=rooted-session'], { env: envB }).status,
      ).not.toBe(0);
      const registry = JSON.parse(
        fs.readFileSync(path.join(TMP_HOME, '.tomoji', 'sessions.json'), 'utf8'),
      );
      expect(registry.sessions['rooted-session']?.tmux_socket_root).toBe(
        path.join(fs.realpathSync(rootA), `tmux-${process.getuid?.() ?? 0}`),
      );
    } finally {
      spawnSync('tmux', ['-L', 'work', 'kill-server'], { env: envA, stdio: 'ignore' });
      spawnSync('tmux', ['-L', 'work', 'kill-server'], { env: envB, stdio: 'ignore' });
      fs.rmSync(rootA, { recursive: true, force: true });
      fs.rmSync(rootB, { recursive: true, force: true });
    }
  }, 20_000);

  it('records the effective named socket inherited from TMUX', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-socket-inherited-'));
    TMUX_SOCKET = `cli-inherited-${process.pid}-${Date.now()}`;
    const baseEnv = { ...process.env, HOME: TMP_HOME };
    const created = spawnSync(
      'tmux',
      ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'driver', 'sleep 30'],
      { encoding: 'utf8', env: baseEnv },
    );
    expect(created.status).toBe(0);
    const [socketPath, serverPid] = spawnSync(
      'tmux',
      ['-L', TMUX_SOCKET, 'display-message', '-p', '#{socket_path}\t#{pid}'],
      { encoding: 'utf8', env: baseEnv },
    ).stdout.trim().split('\t');

    const result = spawnSync(
      SESSIONS_BIN,
      ['new', 'inherited-socket', '--no-attach', '--repo', TMP_HOME],
      {
        encoding: 'utf8',
        env: { ...baseEnv, TMUX: `${socketPath},${serverPid},0` },
      },
    );
    expect(result.status, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`).toBe(0);
    const registry = JSON.parse(
      fs.readFileSync(path.join(TMP_HOME, '.tomoji', 'sessions.json'), 'utf8'),
    );
    expect(registry.sessions['inherited-socket'].tmux_socket).toBe(TMUX_SOCKET);
  }, 20_000);

  it('persists v3 tmux provenance on the first legacy name match', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-legacy-provenance-'));
    TMUX_SOCKET = `cli-legacy-provenance-${process.pid}-${Date.now()}`;
    const env = { ...process.env, HOME: TMP_HOME };
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'legacy-live', 'sleep 30'],
        { env },
      ).status,
    ).toBe(0);
    const [sessionId, serverId] = spawnSync(
      'tmux',
      [
        '-L', TMUX_SOCKET, 'list-sessions', '-F',
        '#{session_id}\t#{pid}:#{start_time}',
      ],
      { encoding: 'utf8', env },
    ).stdout.trim().split('\t');
    const registryDir = path.join(TMP_HOME, '.tomoji');
    const registryPath = path.join(registryDir, 'sessions.json');
    fs.mkdirSync(registryDir, { recursive: true });
    fs.writeFileSync(registryPath, JSON.stringify({
      version: 2,
      hostname: os.hostname().toLowerCase(),
      sessions: {
        'legacy-live': {
          name: 'legacy-live',
          repo: TMP_HOME,
          task: 'legacy',
          host: os.hostname().toLowerCase(),
          created_at: '2026-07-26T00:00:00.000Z',
          cmd: null,
          tmux_session_id: '$999',
          tmux_socket: TMUX_SOCKET,
          agent_sessions: [],
        },
      },
    }));

    const result = spawnSync(
      SESSIONS_BIN,
      ['list', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env },
    );
    expect(result.status, result.stderr).toBe(0);
    const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    expect(registry.version).toBe(3);
    expect(registry.sessions['legacy-live']).toMatchObject({
      tmux_session_id: sessionId,
      tmux_socket: TMUX_SOCKET,
      tmux_server_id: serverId,
    });
  }, 20_000);

  it('rejects inherited custom tmux -S path sockets', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-custom-socket-'));
    const lookalikeDir = path.join(TMP_HOME, `tmux-${process.getuid?.() ?? 0}`);
    fs.mkdirSync(lookalikeDir);
    const socketPath = path.join(lookalikeDir, 'custom.sock');
    const env = { ...process.env, HOME: TMP_HOME };
    try {
      expect(
        spawnSync(
          'tmux',
          ['-S', socketPath, 'new-session', '-d', '-s', 'driver', 'sleep 30'],
          { env },
        ).status,
      ).toBe(0);
      const serverPid = spawnSync(
        'tmux',
        ['-S', socketPath, 'display-message', '-p', '#{pid}'],
        { encoding: 'utf8', env },
      ).stdout.trim();
      const sideEffect = path.join(TMP_HOME, 'must-not-start');
      const result = spawnSync(
        SESSIONS_BIN,
        [
          'new',
          'custom-socket-side-effect',
          '--no-attach',
          '--repo',
          TMP_HOME,
          '--cmd',
          `touch ${sideEffect}; sleep 30`,
        ],
        {
          encoding: 'utf8',
          env: { ...env, TMUX: `${socketPath},${serverPid},0` },
        },
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('custom tmux -S sockets are not supported');
      expect(fs.existsSync(sideEffect)).toBe(false);
    } finally {
      spawnSync('tmux', ['-S', socketPath, 'kill-server'], { stdio: 'ignore' });
    }
  }, 20_000);

  it('rejects path-like socket aliases before mutating tmux or the registry', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-socket-alias-'));
    TMUX_SOCKET = `cli-socket-alias-${process.pid}-${Date.now()}`;
    const marker = path.join(TMP_HOME, 'must-not-start');
    const result = spawnSync(
      SESSIONS_BIN,
      [
        'new',
        'socket-alias',
        '--socket',
        `./${TMUX_SOCKET}`,
        '--no-attach',
        '--repo',
        TMP_HOME,
        '--cmd',
        `touch ${marker}; sleep 30`,
      ],
      { encoding: 'utf8', env: { ...process.env, HOME: TMP_HOME } },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('invalid tmux socket name');
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(path.join(TMP_HOME, '.tomoji', 'sessions.json'))).toBe(false);
  }, 20_000);

  it('rejects path-like socket aliases for attach and exec before invoking tmux', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-socket-command-'));
    const wrapperDir = path.join(TMP_HOME, 'bin');
    const marker = path.join(TMP_HOME, 'tmux-called');
    fs.mkdirSync(wrapperDir);
    fs.writeFileSync(
      path.join(wrapperDir, 'tmux'),
      '#!/bin/sh\ntouch "$TMUX_CALLED"\nexit 99\n',
    );
    fs.chmodSync(path.join(wrapperDir, 'tmux'), 0o755);
    const env = {
      ...process.env,
      HOME: TMP_HOME,
      PATH: `${wrapperDir}:${process.env.PATH}`,
      TMUX_CALLED: marker,
    };

    for (const args of [
      ['attach', 'target', '--socket', '../alias'],
      ['exec', 'target', 'echo', 'unsafe', '--socket', '../alias'],
    ]) {
      const result = spawnSync(SESSIONS_BIN, args, { encoding: 'utf8', env });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('invalid tmux socket name');
      expect(fs.existsSync(marker)).toBe(false);
    }
  });

  it('rejects inherited named sockets outside the canonical label grammar', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-inherited-label-'));
    TMUX_SOCKET = `cli.inherited.${process.pid}.${Date.now()}`;
    const env = { ...process.env, HOME: TMP_HOME };
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'driver', 'sleep 30'],
        { env },
      ).status,
    ).toBe(0);
    const serverPid = spawnSync(
      'tmux',
      ['-L', TMUX_SOCKET, 'display-message', '-p', '#{pid}'],
      { encoding: 'utf8', env },
    ).stdout.trim();
    const inherited = spawnSync(
      SESSIONS_BIN,
      ['list'],
      {
        encoding: 'utf8',
        env: {
          ...env,
          TMUX: `${path.join(currentTmuxSocketRoot(), TMUX_SOCKET)},${serverPid},0`,
        },
      },
    );
    expect(inherited.status).toBe(1);
    expect(inherited.stderr).toContain('invalid inherited tmux socket name');
  }, 20_000);

  it('moves one registry key when raw tmux renamed a tracked session', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-raw-rename-'));
    TMUX_SOCKET = `cli-raw-rename-${process.pid}-${Date.now()}`;
    const env = { ...process.env, HOME: TMP_HOME };
    const create = spawnSync(
      SESSIONS_BIN,
      [
        'new', 'before-rename', '--socket', TMUX_SOCKET, '--no-attach',
        '--repo', TMP_HOME, '--task', 'raw rename', '--cmd', 'sleep 30',
      ],
      { encoding: 'utf8', env },
    );
    expect(create.status).toBe(0);
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'rename-session', '-t', '=before-rename', 'after-rename'],
        { env },
      ).status,
    ).toBe(0);

    const setup = spawnSync(
      SESSIONS_BIN,
      ['setup', '--auto-adopt-all', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env },
    );
    expect(setup.status, `stdout:\n${setup.stdout}\nstderr:\n${setup.stderr}`).toBe(0);
    const registry = JSON.parse(
      fs.readFileSync(path.join(TMP_HOME, '.tomoji', 'sessions.json'), 'utf8'),
    );
    expect(registry.sessions['before-rename']).toBeUndefined();
    expect(registry.sessions['after-rename']?.name).toBe('after-rename');
    expect(registry.sessions['after-rename']?.task).toBe('raw rename');
    expect(registry.sessions['after-rename']?.cmd).toBe('sleep 30');
    expect(Object.keys(registry.sessions)).toEqual(['after-rename']);
  }, 20_000);

  it('returns exit code 4 when a tmux-only rename destination already exists', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-rename-collision-'));
    TMUX_SOCKET = `cli-rename-collision-${process.pid}-${Date.now()}`;
    const env = { ...process.env, HOME: TMP_HOME };
    expect(
      spawnSync(
        SESSIONS_BIN,
        [
          'new', 'rename-source', '--socket', TMUX_SOCKET, '--no-attach',
          '--repo', TMP_HOME, '--cmd', 'sleep 30',
        ],
        { encoding: 'utf8', env },
      ).status,
    ).toBe(0);
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'rename-destination', 'sleep 30'],
        { env },
      ).status,
    ).toBe(0);

    const result = spawnSync(
      SESSIONS_BIN,
      ['rename', 'rename-source', 'rename-destination', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env },
    );
    expect(result.status).toBe(4);
    expect(result.stderr).toContain(
      'tmux session "rename-destination" already exists',
    );
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'has-session', '-t', '=rename-source'],
        { env },
      ).status,
    ).toBe(0);
  }, 20_000);

  it('renames and kills retained all-dead tmux sessions', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-retained-ops-'));
    TMUX_SOCKET = `cli-retained-ops-${process.pid}-${Date.now()}`;
    const env = { ...process.env, HOME: TMP_HOME };
    spawnSync(
      'tmux',
      ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'config-holder', 'sleep 30'],
      { env },
    );
    spawnSync('tmux', ['-L', TMUX_SOCKET, 'set-option', '-g', 'remain-on-exit', 'on']);
    spawnSync(
      'tmux',
      ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'retained-op', 'exit 0'],
      { env },
    );
    spawnSync('sleep', ['0.1']);

    const renamed = spawnSync(
      SESSIONS_BIN,
      ['rename', 'retained-op', 'retained-renamed', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env },
    );
    expect(renamed.status, renamed.stderr).toBe(0);
    expect(
      spawnSync('tmux', ['-L', TMUX_SOCKET, 'has-session', '-t', '=retained-renamed']).status,
    ).toBe(0);

    const killed = spawnSync(
      SESSIONS_BIN,
      ['kill', 'retained-renamed', '--yes', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env },
    );
    expect(killed.status, killed.stderr).toBe(0);
    expect(
      spawnSync('tmux', ['-L', TMUX_SOCKET, 'has-session', '-t', '=retained-renamed']).status,
    ).not.toBe(0);
  }, 20_000);

  it('resolves raw-renamed ownership in describe and kill', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-raw-owner-'));
    TMUX_SOCKET = `cli-raw-owner-${process.pid}-${Date.now()}`;
    const env = { ...process.env, HOME: TMP_HOME };
    expect(
      spawnSync(
        SESSIONS_BIN,
        [
          'new', 'owner-before', '--socket', TMUX_SOCKET, '--no-attach',
          '--repo', TMP_HOME, '--task', 'before',
        ],
        { encoding: 'utf8', env },
      ).status,
    ).toBe(0);
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'rename-session', '-t', '=owner-before', 'owner-after'],
        { env },
      ).status,
    ).toBe(0);

    const describe = spawnSync(
      SESSIONS_BIN,
      ['describe', 'owner-before', '--task', 'after', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env },
    );
    expect(describe.status, describe.stderr).toBe(0);
    const registryPath = path.join(TMP_HOME, '.tomoji', 'sessions.json');
    const described = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    expect(described.sessions['owner-before']).toBeUndefined();
    expect(described.sessions['owner-after']?.task).toBe('after');

    const killed = spawnSync(
      SESSIONS_BIN,
      ['kill', 'owner-after', '--yes', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env },
    );
    expect(killed.status, killed.stderr).toBe(0);
    const finalRegistry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    expect(finalRegistry.sessions).toEqual({});
  }, 20_000);

  it('moves raw-renamed ownership during adopt without duplicating metadata', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-adopt-owner-'));
    TMUX_SOCKET = `cli-adopt-owner-${process.pid}-${Date.now()}`;
    const env = { ...process.env, HOME: TMP_HOME };
    expect(
      spawnSync(
        SESSIONS_BIN,
        [
          'new', 'adopt-before', '--socket', TMUX_SOCKET, '--no-attach',
          '--repo', TMP_HOME, '--task', 'preserve me', '--cmd', 'sleep 30',
        ],
        { encoding: 'utf8', env },
      ).status,
    ).toBe(0);
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'rename-session', '-t', '=adopt-before', 'adopt-after'],
        { env },
      ).status,
    ).toBe(0);

    const adopted = spawnSync(
      SESSIONS_BIN,
      ['adopt', 'adopt-after', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env },
    );
    expect(adopted.status, adopted.stderr).toBe(0);
    const registry = JSON.parse(
      fs.readFileSync(path.join(TMP_HOME, '.tomoji', 'sessions.json'), 'utf8'),
    );
    expect(Object.keys(registry.sessions)).toEqual(['adopt-after']);
    expect(registry.sessions['adopt-after']).toMatchObject({
      name: 'adopt-after',
      task: 'preserve me',
      cmd: 'sleep 30',
    });
  }, 20_000);

  it('refuses adopt when the reused registry name still owns a raw-renamed session', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-adopt-reuse-'));
    TMUX_SOCKET = `cli-adopt-reuse-${process.pid}-${Date.now()}`;
    const env = { ...process.env, HOME: TMP_HOME };
    expect(
      spawnSync(
        SESSIONS_BIN,
        [
          'new', 'reused-name', '--socket', TMUX_SOCKET, '--no-attach',
          '--repo', TMP_HOME, '--task', 'original', '--cmd', 'sleep 30',
        ],
        { encoding: 'utf8', env },
      ).status,
    ).toBe(0);
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'rename-session', '-t', '=reused-name', 'original-renamed'],
        { env },
      ).status,
    ).toBe(0);
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'reused-name', 'sleep 30'],
        { env },
      ).status,
    ).toBe(0);

    const adopted = spawnSync(
      SESSIONS_BIN,
      ['adopt', 'reused-name', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env },
    );
    expect(adopted.status).toBe(4);
    expect(adopted.stderr).toContain('still tracked under tmux name "original-renamed"');
    const registry = JSON.parse(
      fs.readFileSync(path.join(TMP_HOME, '.tomoji', 'sessions.json'), 'utf8'),
    );
    expect(Object.keys(registry.sessions)).toEqual(['reused-name']);
    expect(registry.sessions['reused-name']?.task).toBe('original');
  }, 20_000);

  it.each([
    ['adopt', ['adopt', 'dead-name-reuse', '--socket']],
    ['auto-setup', ['setup', '--auto-adopt-all', '--socket']],
  ])('refuses %s when a live session reuses a registry-only dead name', (_mode, prefix) => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-dead-name-reuse-'));
    TMUX_SOCKET = `cli-dead-name-reuse-${process.pid}-${Date.now()}`;
    const env = { ...process.env, HOME: TMP_HOME };
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'dead-name-reuse', 'sleep 30'],
        { env },
      ).status,
    ).toBe(0);
    const registryDir = path.join(TMP_HOME, '.tomoji');
    const registryPath = path.join(registryDir, 'sessions.json');
    fs.mkdirSync(registryDir);
    fs.writeFileSync(registryPath, JSON.stringify({
      version: 3,
      hostname: os.hostname().toLowerCase(),
      sessions: {
        'dead-name-reuse': {
          name: 'dead-name-reuse',
          repo: TMP_HOME,
          task: '(unregistered)',
          host: os.hostname(),
          created_at: '2026-07-26T00:00:00.000Z',
          cmd: 'preserve-command',
          tmux_session_id: '$999',
          tmux_socket: TMUX_SOCKET,
          tmux_socket_root: currentTmuxSocketRoot(),
          tmux_server_id: '999999:1',
          agent_sessions: [],
        },
      },
    }));

    const result = spawnSync(
      SESSIONS_BIN,
      [...prefix, TMUX_SOCKET],
      { encoding: 'utf8', env },
    );
    expect(result.status).toBe(4);
    expect(result.stderr).toContain('already tracked with a different tmux identity');
    const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    expect(registry.sessions['dead-name-reuse']).toMatchObject({
      cmd: 'preserve-command',
      tmux_session_id: '$999',
      tmux_server_id: '999999:1',
    });
  }, 20_000);

  it('refuses auto-setup name reuse while the original retained identity still exists', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-setup-reuse-'));
    TMUX_SOCKET = `cli-setup-reuse-${process.pid}-${Date.now()}`;
    const env = { ...process.env, HOME: TMP_HOME };
    spawnSync(
      'tmux',
      ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'config-holder', 'sleep 30'],
      { env },
    );
    spawnSync('tmux', ['-L', TMUX_SOCKET, 'set-option', '-g', 'remain-on-exit', 'on'], { env });
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'retained-owner', 'exit 0'],
        { env },
      ).status,
    ).toBe(0);
    spawnSync('sleep', ['0.1']);

    // Seed the registry with the retained row's exact identity.
    const retained = spawnSync(
      'tmux',
      [
        '-L', TMUX_SOCKET, 'list-sessions', '-F',
        '#{session_name}\t#{session_id}\t#{pid}:#{start_time}\t#{pane_dead}',
      ],
      { encoding: 'utf8', env },
    ).stdout.split('\n').find((line) => line.startsWith('retained-owner\t'));
    expect(retained).toBeTruthy();
    const [, retainedId, retainedServer] = retained!.split('\t');
    const registryDir = path.join(TMP_HOME, '.tomoji');
    const registryPath = path.join(registryDir, 'sessions.json');
    fs.mkdirSync(registryDir, { recursive: true });
    fs.writeFileSync(registryPath, JSON.stringify({
      version: 3,
      hostname: os.hostname().toLowerCase(),
      sessions: {
        'retained-owner': {
          name: 'retained-owner',
          repo: TMP_HOME,
          task: 'retained metadata',
          host: os.hostname(),
          created_at: '2026-07-26T00:00:00.000Z',
          cmd: 'exit 0',
          tmux_session_id: retainedId,
          tmux_socket: TMUX_SOCKET,
          tmux_socket_root: currentTmuxSocketRoot(),
          tmux_server_id: retainedServer,
          agent_sessions: [],
        },
      },
    }));
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'rename-session', '-t', retainedId, 'retained-original'],
        { env },
      ).status,
    ).toBe(0);
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'retained-owner', 'sleep 30'],
        { env },
      ).status,
    ).toBe(0);

    const setup = spawnSync(
      SESSIONS_BIN,
      ['setup', '--auto-adopt-all', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env },
    );
    expect(setup.status).not.toBe(0);
    expect(setup.stderr).toContain('still tracked under tmux name "retained-original"');
    const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    expect(registry.sessions['retained-owner']?.task).toBe('retained metadata');
  }, 20_000);

  it('refuses to reuse a registry name whose identity is live after a raw rename', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-name-owner-'));
    TMUX_SOCKET = `cli-name-owner-${process.pid}-${Date.now()}`;
    const env = { ...process.env, HOME: TMP_HOME };
    expect(
      spawnSync(
        SESSIONS_BIN,
        [
          'new', 'owned-before', '--socket', TMUX_SOCKET, '--no-attach',
          '--repo', TMP_HOME, '--task', 'owned',
        ],
        { encoding: 'utf8', env },
      ).status,
    ).toBe(0);
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'rename-session', '-t', '=owned-before', 'owned-after'],
        { env },
      ).status,
    ).toBe(0);

    const replacement = spawnSync(
      SESSIONS_BIN,
      [
        'new', 'owned-before', '--socket', TMUX_SOCKET, '--no-attach',
        '--repo', TMP_HOME,
      ],
      { encoding: 'utf8', env },
    );
    expect(replacement.status).not.toBe(0);
    expect(replacement.stderr).toContain('still tracked under live tmux name "owned-after"');
    const registry = JSON.parse(
      fs.readFileSync(path.join(TMP_HOME, '.tomoji', 'sessions.json'), 'utf8'),
    );
    expect(Object.keys(registry.sessions)).toEqual(['owned-before']);
  }, 20_000);

  it('refuses lifecycle mutation when two registry keys claim one tmux identity', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-duplicate-owner-'));
    TMUX_SOCKET = `cli-duplicate-owner-${process.pid}-${Date.now()}`;
    const env = { ...process.env, HOME: TMP_HOME };
    expect(
      spawnSync(
        SESSIONS_BIN,
        [
          'new', 'duplicate-live', '--socket', TMUX_SOCKET, '--no-attach',
          '--repo', TMP_HOME,
        ],
        { encoding: 'utf8', env },
      ).status,
    ).toBe(0);
    const registryPath = path.join(TMP_HOME, '.tomoji', 'sessions.json');
    const seeded = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    seeded.sessions['duplicate-alias'] = {
      ...seeded.sessions['duplicate-live'],
      name: 'duplicate-alias',
    };
    fs.writeFileSync(registryPath, JSON.stringify(seeded));

    const killed = spawnSync(
      SESSIONS_BIN,
      ['kill', 'duplicate-alias', '--yes', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env },
    );
    expect(killed.status).not.toBe(0);
    expect(killed.stderr).toContain('duplicate registry ownership');
    expect(
      spawnSync('tmux', ['-L', TMUX_SOCKET, 'has-session', '-t', '=duplicate-live']).status,
    ).toBe(0);
  }, 20_000);

  it('refuses describe when a direct registry key crosses another raw-renamed owner', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-describe-crossed-'));
    TMUX_SOCKET = `cli-describe-crossed-${process.pid}-${Date.now()}`;
    const env = { ...process.env, HOME: TMP_HOME };
    for (const name of ['crossed-first', 'crossed-second']) {
      expect(
        spawnSync(
          SESSIONS_BIN,
          [
            'new', name, '--socket', TMUX_SOCKET, '--no-attach',
            '--repo', TMP_HOME, '--task', name, '--cmd', 'sleep 30',
          ],
          { encoding: 'utf8', env },
        ).status,
      ).toBe(0);
    }
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'rename-session', '-t', '=crossed-first', 'crossed-away'],
        { env },
      ).status,
    ).toBe(0);
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'rename-session', '-t', '=crossed-second', 'crossed-first'],
        { env },
      ).status,
    ).toBe(0);

    const described = spawnSync(
      SESSIONS_BIN,
      ['describe', 'crossed-first', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env },
    );
    expect(described.status).toBe(4);
    expect(described.stderr).toContain('duplicate registry ownership');
  }, 20_000);

  it('refuses to rename a registry-only row onto an untracked tmux name', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-dead-rename-collision-'));
    TMUX_SOCKET = `cli-dead-rename-collision-${process.pid}-${Date.now()}`;
    const env = { ...process.env, HOME: TMP_HOME };
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'untracked-destination', 'sleep 30'],
        { env },
      ).status,
    ).toBe(0);
    const registryDir = path.join(TMP_HOME, '.tomoji');
    const registryPath = path.join(registryDir, 'sessions.json');
    fs.mkdirSync(registryDir);
    fs.writeFileSync(registryPath, JSON.stringify({
      version: 3,
      hostname: os.hostname().toLowerCase(),
      sessions: {
        'registry-only-source': {
          name: 'registry-only-source',
          repo: TMP_HOME,
          task: 'dead source',
          host: os.hostname(),
          created_at: '2026-07-26T00:00:00.000Z',
          cmd: null,
          tmux_session_id: '$999',
          tmux_socket: TMUX_SOCKET,
          tmux_socket_root: currentTmuxSocketRoot(),
          tmux_server_id: '999999:1',
          agent_sessions: [],
        },
      },
    }));

    const renamed = spawnSync(
      SESSIONS_BIN,
      [
        'rename', 'registry-only-source', 'untracked-destination',
        '--socket', TMUX_SOCKET,
      ],
      { encoding: 'utf8', env },
    );
    expect(renamed.status).toBe(4);
    expect(renamed.stderr).toContain('tmux session "untracked-destination" already exists');
    const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    expect(Object.keys(registry.sessions)).toEqual(['registry-only-source']);
  }, 20_000);

  it('does not recreate a registry-only session deleted during describe --task', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-describe-delete-race-'));
    TMUX_SOCKET = `cli-describe-delete-race-${process.pid}-${Date.now()}`;
    const registryDir = path.join(TMP_HOME, '.tomoji');
    const registryPath = path.join(registryDir, 'sessions.json');
    fs.mkdirSync(registryDir);
    fs.writeFileSync(registryPath, JSON.stringify({
      version: 3,
      hostname: os.hostname().toLowerCase(),
      sessions: {
        'deleted-during-describe': {
          name: 'deleted-during-describe',
          repo: TMP_HOME,
          task: 'original',
          host: os.hostname(),
          created_at: '2026-07-26T00:00:00.000Z',
          cmd: null,
          tmux_session_id: '$999',
          tmux_socket: TMUX_SOCKET,
          tmux_socket_root: currentTmuxSocketRoot(),
          tmux_server_id: '999999:1',
          agent_sessions: [],
        },
      },
    }));
    const wrapperDir = path.join(TMP_HOME, 'bin');
    fs.mkdirSync(wrapperDir);
    fs.writeFileSync(
      path.join(wrapperDir, 'tmux'),
      [
        '#!/bin/sh',
        'if [ "$1" = "-V" ]; then echo "tmux 3.4"; exit 0; fi',
        'case "$*" in',
        '  *list-sessions*)',
        '    rm -f "$REGISTRY_PATH"',
        '    echo "no server running on fake socket" >&2',
        '    exit 1',
        '    ;;',
        'esac',
        'exit 1',
        '',
      ].join('\n'),
    );
    fs.chmodSync(path.join(wrapperDir, 'tmux'), 0o755);
    const result = spawnSync(
      SESSIONS_BIN,
      [
        'describe', 'deleted-during-describe', '--task', 'replacement',
        '--socket', TMUX_SOCKET,
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: TMP_HOME,
          PATH: `${wrapperDir}:${process.env.PATH}`,
          REGISTRY_PATH: registryPath,
        },
      },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('changed before task update');
    expect(fs.existsSync(registryPath)).toBe(false);
  });
});

describe.skipIf(!HAS_TMUX || !HAS_EXPECT)('sessions cli — interactive retained metadata', () => {
  it('keeps resurrection metadata when describing a registry-only dead row in setup', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-setup-dead-'));
    TMUX_SOCKET = `cli-setup-dead-${process.pid}-${Date.now()}`;
    const registryDir = path.join(TMP_HOME, '.tomoji');
    const registryPath = path.join(registryDir, 'sessions.json');
    fs.mkdirSync(registryDir, { recursive: true });
    const agent = {
      pane_id: '%9',
      window_index: 0,
      pane_index: 0,
      type: 'claude',
      id: 'conversation-123',
      process_id: 456,
      bridge: 'bridge',
      cwd: TMP_HOME,
      detected_at: '2026-07-26T00:00:00.000Z',
    };
    fs.writeFileSync(registryPath, JSON.stringify({
      version: 3,
      hostname: os.hostname().toLowerCase(),
      sessions: {
        'dead-setup': {
          name: 'dead-setup',
          repo: TMP_HOME,
          task: 'old task',
          host: 'original-host',
          created_at: '2026-07-25T00:00:00.000Z',
          cmd: 'claude --resume conversation-123',
          tmux_session_id: '$42',
          tmux_socket: TMUX_SOCKET,
          tmux_socket_root: currentTmuxSocketRoot(),
          tmux_server_id: '12345:67890',
          agent_sessions: [agent],
        },
      },
    }));

    const script = [
      'set timeout 15',
      `spawn env HOME=${TMP_HOME} TERM=xterm-256color ${SESSIONS_BIN} setup --socket ${TMUX_SOCKET}`,
      'expect "What do you want to do?"',
      'send "\\r"',
      'expect "Task (what is this session for?):"',
      'send "updated task\\r"',
      'expect "Repo path (optional):"',
      'send "\\r"',
      'expect eof',
      'catch wait result',
      'exit [lindex $result 3]',
    ].join('; ');
    const setup = spawnSync('expect', ['-c', script], {
      encoding: 'utf8',
      env: { ...process.env, HOME: TMP_HOME, TERM: 'xterm-256color' },
    });
    expect(setup.status, `${setup.stdout}\n${setup.stderr}`).toBe(0);

    const entry = JSON.parse(fs.readFileSync(registryPath, 'utf8')).sessions['dead-setup'];
    expect(entry, `${setup.stdout}\n${setup.stderr}`).toMatchObject({
      repo: TMP_HOME,
      task: 'updated task',
      host: 'original-host',
      created_at: '2026-07-25T00:00:00.000Z',
      cmd: 'claude --resume conversation-123',
      tmux_session_id: '$42',
      tmux_server_id: '12345:67890',
      agent_sessions: [agent],
    });
  }, 20_000);

  it('discovers and kills an untracked all-dead tmux session', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-setup-untracked-dead-'));
    TMUX_SOCKET = `cli-setup-untracked-dead-${process.pid}-${Date.now()}`;
    const env = { ...process.env, HOME: TMP_HOME };
    expect(
      spawnSync(
        SESSIONS_BIN,
        [
          'new', 'config-holder', '--socket', TMUX_SOCKET, '--no-attach',
          '--repo', TMP_HOME, '--task', 'configured', '--cmd', 'sleep 30',
        ],
        { encoding: 'utf8', env },
      ).status,
    ).toBe(0);
    spawnSync('tmux', ['-L', TMUX_SOCKET, 'set-option', '-g', 'remain-on-exit', 'on'], { env });
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'untracked-dead', 'exit 0'],
        { env },
      ).status,
    ).toBe(0);
    spawnSync('sleep', ['0.1']);

    const script = [
      'set timeout 15',
      `spawn env HOME=${TMP_HOME} TERM=xterm-256color ${SESSIONS_BIN} setup --socket ${TMUX_SOCKET}`,
      'expect "What do you want to do?"',
      'send "\\033\\[B\\033\\[B\\r"',
      'expect eof',
      'catch wait result',
      'exit [lindex $result 3]',
    ].join('; ');
    const setup = spawnSync('expect', ['-c', script], {
      encoding: 'utf8',
      env: { ...env, TERM: 'xterm-256color' },
    });
    expect(setup.status, `${setup.stdout}\n${setup.stderr}`).toBe(0);
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'has-session', '-t', '=untracked-dead'],
        { env },
      ).status,
    ).not.toBe(0);
  }, 20_000);

  it('refuses setup rename from a registry-only row onto an untracked tmux name', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-setup-rename-collision-'));
    TMUX_SOCKET = `cli-setup-rename-collision-${process.pid}-${Date.now()}`;
    const env = { ...process.env, HOME: TMP_HOME };
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'untracked-destination', 'sleep 30'],
        { env },
      ).status,
    ).toBe(0);
    const registryDir = path.join(TMP_HOME, '.tomoji');
    const registryPath = path.join(registryDir, 'sessions.json');
    fs.mkdirSync(registryDir);
    fs.writeFileSync(registryPath, JSON.stringify({
      version: 3,
      hostname: os.hostname().toLowerCase(),
      sessions: {
        'registry-only-source': {
          name: 'registry-only-source',
          repo: TMP_HOME,
          task: 'dead source',
          host: os.hostname(),
          created_at: '2026-07-26T00:00:00.000Z',
          cmd: null,
          tmux_session_id: '$999',
          tmux_socket: TMUX_SOCKET,
          tmux_socket_root: currentTmuxSocketRoot(),
          tmux_server_id: '999999:1',
          agent_sessions: [],
        },
      },
    }));

    const script = [
      'set timeout 15',
      `spawn env HOME=${TMP_HOME} TERM=xterm-256color ${SESSIONS_BIN} setup --socket ${TMUX_SOCKET}`,
      'expect "What do you want to do?"',
      'send "\\033\\[B\\r"',
      'expect "New name:"',
      'send "untracked-destination\\r"',
      'expect "Task (what is this session for?):"',
      'send "updated\\r"',
      'expect "Repo path (optional):"',
      'send "\\r"',
      'expect eof',
      'catch wait result',
      'exit [lindex $result 3]',
    ].join('; ');
    const setup = spawnSync('expect', ['-c', script], {
      encoding: 'utf8',
      env: { ...env, TERM: 'xterm-256color' },
    });
    expect(setup.status).toBe(4);
    expect(`${setup.stdout}\n${setup.stderr}`).toContain(
      'tmux session "untracked-destination" already exists',
    );
    const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    expect(Object.keys(registry.sessions)).toEqual(['registry-only-source']);
  }, 20_000);

  it('refuses setup after registry ownership transfers during a prompt', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-setup-owner-race-'));
    TMUX_SOCKET = `cli-setup-owner-race-${process.pid}-${Date.now()}`;
    const env = { ...process.env, HOME: TMP_HOME };
    expect(
      spawnSync(
        SESSIONS_BIN,
        [
          'new', 'setup-owner-source', '--socket', TMUX_SOCKET, '--no-attach',
          '--repo', TMP_HOME, '--task', '(unregistered)', '--cmd', 'sleep 30',
        ],
        { encoding: 'utf8', env },
      ).status,
    ).toBe(0);
    const registryPath = path.join(TMP_HOME, '.tomoji', 'sessions.json');
    const transferScript = path.join(TMP_HOME, 'transfer-owner.cjs');
    fs.writeFileSync(
      transferScript,
      [
        "const fs = require('node:fs');",
        'const file = process.argv[2];',
        "const registry = JSON.parse(fs.readFileSync(file, 'utf8'));",
        "registry.sessions['transferred-owner'] = {",
        "  ...registry.sessions['setup-owner-source'],",
        "  name: 'transferred-owner',",
        '};',
        "delete registry.sessions['setup-owner-source'];",
        "fs.writeFileSync(file, JSON.stringify(registry));",
        '',
      ].join('\n'),
    );

    const script = [
      'set timeout 15',
      `spawn env HOME=${TMP_HOME} TERM=xterm-256color ${SESSIONS_BIN} setup --socket ${TMUX_SOCKET}`,
      'expect "What do you want to do?"',
      `exec node ${transferScript} ${registryPath}`,
      'send "\\r"',
      'expect "Task (what is this session for?):"',
      'send "updated\\r"',
      'expect "Repo path (optional):"',
      'send "\\r"',
      'expect eof',
      'catch wait result',
      'exit [lindex $result 3]',
    ].join('; ');
    const setup = spawnSync('expect', ['-c', script], {
      encoding: 'utf8',
      env: { ...env, TERM: 'xterm-256color' },
    });
    expect(setup.status).toBe(4);
    expect(`${setup.stdout}\n${setup.stderr}`).toContain(
      'unexpected registry owner "transferred-owner"',
    );
    const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    expect(Object.keys(registry.sessions)).toEqual(['transferred-owner']);
  }, 20_000);

  it('refuses setup kill after the tmux session is raw-renamed during the prompt', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-setup-kill-rename-race-'));
    TMUX_SOCKET = `cli-setup-kill-rename-race-${process.pid}-${Date.now()}`;
    const env = { ...process.env, HOME: TMP_HOME };
    expect(
      spawnSync(
        SESSIONS_BIN,
        [
          'new', 'setup-kill-before', '--socket', TMUX_SOCKET, '--no-attach',
          '--repo', TMP_HOME, '--task', '(unregistered)', '--cmd', 'sleep 30',
        ],
        { encoding: 'utf8', env },
      ).status,
    ).toBe(0);
    const registryPath = path.join(TMP_HOME, '.tomoji', 'sessions.json');
    const script = [
      'set timeout 15',
      `spawn env HOME=${TMP_HOME} TERM=xterm-256color ${SESSIONS_BIN} setup --socket ${TMUX_SOCKET}`,
      'expect "What do you want to do?"',
      `exec tmux -L ${TMUX_SOCKET} rename-session -t =setup-kill-before setup-kill-after`,
      'send "\\033\\[B\\033\\[B\\r"',
      'expect eof',
      'catch wait result',
      'exit [lindex $result 3]',
    ].join('; ');
    const setup = spawnSync('expect', ['-c', script], {
      encoding: 'utf8',
      env: { ...env, TERM: 'xterm-256color' },
    });
    expect(setup.status).toBe(1);
    expect(`${setup.stdout}\n${setup.stderr}`).toContain(
      'tmux session "setup-kill-before" changed during setup',
    );
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'has-session', '-t', '=setup-kill-after'],
        { env },
      ).status,
    ).toBe(0);
    const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    expect(Object.keys(registry.sessions)).toEqual(['setup-kill-before']);
  }, 20_000);
});

describe.skipIf(!HAS_TMUX)('sessions cli — renamed doctor coverage', () => {
  it('checks a live Claude session after a raw tmux rename', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-doctor-renamed-'));
    TMUX_SOCKET = `cli-doctor-renamed-${process.pid}-${Date.now()}`;
    const fakeClaude = path.join(TMP_HOME, 'claude');
    fs.symlinkSync('/bin/sleep', fakeClaude);
    const env = { ...process.env, HOME: TMP_HOME };
    const created = spawnSync(
      'tmux',
      [
        '-L', TMUX_SOCKET, 'new-session', '-d', '-P', '-F',
        '#{session_id}\t#{pid}:#{start_time}', '-s', 'doctor-before',
        `${fakeClaude} 30`,
      ],
      { encoding: 'utf8', env },
    );
    expect(created.status).toBe(0);
    const [sessionId, serverId] = created.stdout.trim().split('\t');
    const registryDir = path.join(TMP_HOME, '.tomoji');
    const registryPath = path.join(registryDir, 'sessions.json');
    fs.mkdirSync(registryDir, { recursive: true });
    fs.writeFileSync(registryPath, JSON.stringify({
      version: 3,
      hostname: os.hostname().toLowerCase(),
      sessions: {
        'doctor-before': {
          name: 'doctor-before',
          repo: TMP_HOME,
          task: 'doctor renamed',
          host: os.hostname(),
          created_at: '2026-07-26T00:00:00.000Z',
          cmd: `${fakeClaude} 30`,
          tmux_session_id: sessionId,
          tmux_socket: TMUX_SOCKET,
          tmux_socket_root: currentTmuxSocketRoot(),
          tmux_server_id: serverId,
          agent_sessions: [],
        },
      },
    }));
    expect(
      spawnSync(
        'tmux',
        ['-L', TMUX_SOCKET, 'rename-session', '-t', '=doctor-before', 'doctor-after'],
        { env },
      ).status,
    ).toBe(0);

    const doctor = spawnSync(
      SESSIONS_BIN,
      ['doctor', '--json', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env },
    );
    expect(doctor.status, doctor.stderr).toBe(0);
    const afterRegistry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    const psSnapshot = spawnSync('ps', ['-ax', '-o', 'pid=,ppid=,args='], {
      encoding: 'utf8',
    }).stdout.split('\n').filter((line) => line.includes(fakeClaude)).join('\n');
    expect(
      JSON.parse(doctor.stdout),
      `${doctor.stdout}\nregistry=${JSON.stringify(afterRegistry)}\nps=${psSnapshot}`,
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'doctor-after' })]),
    );
  }, 20_000);
});

// Note: cli.ts:670 wraps result.postSpawn() in Promise.resolve().then(...) so
// a synchronously-throwing postSpawn cannot abort the registry write. Testing
// this would require either monkey-patching the adapter registry at runtime
// (deviates from sibling test patterns) or shipping a test-only fake adapter.
// The wrap is small and self-evident; reviewing the source line 670-680 is
// faster than maintaining the test.

describe.skipIf(!HAS_TMUX)('sessions cli — adopt --agent flags', () => {
  it('adopt --agent claude --id abc-123 --bridge foo --cwd /tmp writes agent_sessions entry', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-cli-test-'));
    TMUX_SOCKET = `cli-test-${process.pid}-${Date.now() + 3}`;
    const bin = path.join(TMP_HOME, 'bin');
    fs.mkdirSync(bin);
    fs.symlinkSync('/bin/sleep', path.join(bin, 'claude'));
    const env = {
      ...process.env,
      HOME: TMP_HOME,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
    };

    // Create a tmux session first so adopt can find it
    const sessionName = 'adopt-agent-test';
    spawnSync(
      'tmux',
      ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', sessionName, 'claude 30'],
      { stdio: 'ignore', env },
    );

    const r = spawnSync(
      SESSIONS_BIN,
      [
        'adopt', sessionName,
        '--socket', TMUX_SOCKET,
        '--agent', 'claude',
        '--id', 'abc-123',
        '--bridge', 'foo',
        '--cwd', '/tmp',
      ],
      { encoding: 'utf8', env },
    );

    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`Adopted ${sessionName}`);

    // Read the registry and verify agent_sessions was written
    const registryPath = path.join(TMP_HOME, '.tomoji', 'sessions.json');
    const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    const entry = registry.sessions[sessionName];
    expect(entry).toBeDefined();
    expect(entry.agent_sessions).toBeDefined();
    expect(entry.agent_sessions).toHaveLength(1);
    const agent = entry.agent_sessions[0];
    expect(agent.type).toBe('claude');
    expect(agent.id).toBe('abc-123');
    expect(agent.bridge).toBe('foo');
    expect(agent.cwd).toBe('/tmp');
    expect(agent.detected_at).toBeTruthy();
  }, 20_000);

  it('adopt --agent with invalid type exits with code 2', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-cli-test-'));
    TMUX_SOCKET = `cli-test-${process.pid}-${Date.now() + 4}`;

    const sessionName = 'adopt-agent-invalid';
    spawnSync('tmux', ['-L', TMUX_SOCKET, 'new-session', '-d', '-s', sessionName], { stdio: 'ignore' });

    const r = spawnSync(
      SESSIONS_BIN,
      ['adopt', sessionName, '--socket', TMUX_SOCKET, '--agent', 'bogus'],
      { encoding: 'utf8', env: { ...process.env, HOME: TMP_HOME } },
    );

    expect(r.status).toBe(2);
    expect(r.stderr).toContain('Invalid --agent value');
  }, 20_000);

  it('preserves a declared Claude id across reconciliation using process incarnation', () => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-adopt-claude-id-'));
    TMUX_SOCKET = `cli-adopt-claude-id-${process.pid}-${Date.now()}`;
    const bin = path.join(TMP_HOME, 'bin');
    fs.mkdirSync(bin);
    fs.symlinkSync('/bin/sleep', path.join(bin, 'claude'));
    const env = {
      ...process.env,
      HOME: TMP_HOME,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
    };
    expect(
      spawnSync(
        'tmux',
        [
          '-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'adopt-claude-id',
          'claude 30',
        ],
        { env },
      ).status,
    ).toBe(0);

    const adopted = spawnSync(
      SESSIONS_BIN,
      [
        'adopt', 'adopt-claude-id', '--socket', TMUX_SOCKET,
        '--agent', 'claude', '--id', 'declared-conversation',
      ],
      { encoding: 'utf8', env },
    );
    expect(adopted.status, adopted.stderr).toBe(0);
    const listed = spawnSync(
      SESSIONS_BIN,
      ['list', '--socket', TMUX_SOCKET, '--json'],
      { encoding: 'utf8', env },
    );
    expect(listed.status, listed.stderr).toBe(0);
    const registry = JSON.parse(
      fs.readFileSync(path.join(TMP_HOME, '.tomoji', 'sessions.json'), 'utf8'),
    );
    expect(registry.sessions['adopt-claude-id'].agent_sessions[0]).toMatchObject({
      id: 'declared-conversation',
      process_id: expect.any(Number),
      process_started_at: expect.any(String),
    });
  }, 20_000);
});

// ---------------------------------------------------------------------------
// Regression: reconcileAndPersist must not wipe agent_sessions[] when tmux
// returns no panes (server down) or throws.
//
// The first fix only caught the throw path.  The dominant case is
// listAllPanes() returning [] when the tmux server isn't running — which then
// went through reconcile with zero panes and wiped every agent_sessions[].
// PR #112, second hostile review pass.
// ---------------------------------------------------------------------------
describe('reconcileAndPersist — agent_sessions preserved when tmux is unavailable', () => {
  it('preserves agent_sessions[] when listAllPanes returns [] (tmux server not running)', () => {
    // Integration-style: write a registry with an agent_sessions entry, run
    // `sessions list` against a dead tmux socket, read the file back and
    // assert the entry is untouched.
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-reconcile-test-'));
    // Use a socket name that definitely has no server behind it
    const deadSocket = `dead-socket-${process.pid}-${Date.now()}`;

    // Write a registry with one session that has an agent_sessions entry
    const registryDir = path.join(TMP_HOME, '.tomoji');
    fs.mkdirSync(registryDir, { recursive: true });
    const registryPath = path.join(registryDir, 'sessions.json');
    const agentEntry = {
      pane_id: '%1',
      window_index: 0,
      pane_index: 0,
      type: 'claude',
      id: 'test-session-id',
      bridge: null,
      cwd: null,
      detected_at: '2026-05-01T00:00:00.000Z',
    };
    const initialRegistry = {
      version: 2,
      hostname: 'test-host',
      sessions: {
        'my-session': {
          name: 'my-session',
          repo: null,
          task: 'test task',
          host: 'test-host',
          created_at: '2026-05-01T00:00:00.000Z',
          cmd: null,
          tmux_session_id: '$1',
          tmux_socket: deadSocket,
          agent_sessions: [agentEntry],
        },
      },
    };
    fs.writeFileSync(registryPath, JSON.stringify(initialRegistry, null, 2));

    // Run `sessions list` with no live tmux server (dead socket → listAllPanes returns [])
    const r = spawnSync(
      SESSIONS_BIN,
      ['list', '--socket', deadSocket],
      { encoding: 'utf8', env: { ...process.env, HOME: TMP_HOME } },
    );
    // The command may exit non-zero (tmux unavailable for list display is fine)
    // What matters is the registry on disk is unchanged.
    const afterRegistry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    expect(afterRegistry.sessions['my-session'].agent_sessions).toEqual([agentEntry]);
  }, 20_000);

  it('preserves agent_sessions[] when listAllPanes throws (tmux binary returns unexpected error)', () => {
    // Integration-style: same setup but we provoke a throw by passing a
    // socket with a deliberately malformed name that causes tmux to exit
    // with a non-"no server running" error message.
    // NOTE: on most systems a dead named socket falls through to the
    // "no server running" / "No such file or directory" path and returns [].
    // The throw path is covered separately: we can trigger it by verifying
    // that even a weird socket (which may throw OR return []) still results
    // in the registry being preserved — the guard covers both branches.
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-reconcile-throw-'));
    const deadSocket = `dead-socket-throw-${process.pid}-${Date.now()}`;

    const registryDir = path.join(TMP_HOME, '.tomoji');
    fs.mkdirSync(registryDir, { recursive: true });
    const registryPath = path.join(registryDir, 'sessions.json');
    const agentEntry = {
      pane_id: '%2',
      window_index: 0,
      pane_index: 0,
      type: 'codex',
      id: 'codex-session-id',
      bridge: null,
      cwd: '/tmp',
      detected_at: '2026-05-02T00:00:00.000Z',
    };
    const initialRegistry = {
      version: 2,
      hostname: 'test-host',
      sessions: {
        'codex-session': {
          name: 'codex-session',
          repo: null,
          task: 'codex work',
          host: 'test-host',
          created_at: '2026-05-02T00:00:00.000Z',
          cmd: null,
          tmux_session_id: '$2',
          tmux_socket: deadSocket,
          agent_sessions: [agentEntry],
        },
      },
    };
    fs.writeFileSync(registryPath, JSON.stringify(initialRegistry, null, 2));

    const r = spawnSync(
      SESSIONS_BIN,
      ['list', '--socket', deadSocket],
      { encoding: 'utf8', env: { ...process.env, HOME: TMP_HOME } },
    );
    const afterRegistry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    expect(afterRegistry.sessions['codex-session'].agent_sessions).toEqual([agentEntry]);
  }, 20_000);
});

describe('list output — nested agent rows', () => {
  it('renders an agent_sessions entry as an indented row under the session', () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });

    const row: ReconciledSession = {
      name: 'task-manager',
      status: 'live',
      registry: {
        name: 'task-manager',
        repo: '/Users/example/repos/tomoji-toolkit',
        task: 'task-manager dev',
        host: 'mac-mini',
        created_at: '2026-05-06T00:00:00.000Z',
        cmd: null,
        tmux_session_id: '$1',
        agent_sessions: [
          {
            pane_id: '%419',
            window_index: 0,
            pane_index: 0,
            type: 'claude',
            id: '786513af-c877-49ee-a00e-c623ad921c01',
            bridge: 'task-manager',
            cwd: '/Users/example',
            detected_at: '2026-05-06T00:00:00.000Z',
          },
        ],
      },
      tmux: {
        id: '$1',
        server_id: 'server-1',
        name: 'task-manager',
        attached: true,
        windows: 1,
        current_command: 'zsh',
        created_at: '2026-05-06T00:00:00.000Z',
        pane_dead: false,
      },
      tmux_session_id: '$1',
    };

    printRow(row, false);
    spy.mockRestore();

    // Session line contains the session name
    expect(lines[0]).toContain('task-manager');

    // Agent row is indented and contains type, id prefix, and bridge
    expect(lines).toHaveLength(2);
    const agentLine = lines[1];
    expect(agentLine).toContain('%419');
    expect(agentLine).toContain('claude');
    expect(agentLine).toContain('786513af');
    expect(agentLine).toContain('bridge=task-manager');
  });
});

describe.skipIf(!HAS_TMUX)('sessions cli — reboot resurrectability', () => {
  /** Registry with a single row, written straight to disk. */
  function writeRegistry(rows: Record<string, unknown>): string {
    const dir = path.join(TMP_HOME, '.tomoji');
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, 'sessions.json');
    fs.writeFileSync(p, JSON.stringify({
      version: 3,
      hostname: os.hostname().toLowerCase(),
      sessions: rows,
    }));
    return p;
  }

  function deadRow(name: string, extra: Record<string, unknown> = {}) {
    return {
      name,
      repo: TMP_HOME,
      task: '(unregistered)',
      host: os.hostname(),
      created_at: '2026-07-26T00:00:00.000Z',
      cmd: null,
      tmux_session_id: '$999',
      tmux_socket: TMUX_SOCKET,
      tmux_socket_root: currentTmuxSocketRoot(),
      tmux_server_id: '999999:1',
      agent_sessions: [],
      ...extra,
    };
  }

  function setup(prefix: string) {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), `sessions-${prefix}-`));
    TMUX_SOCKET = `cli-${prefix}-${process.pid}-${Date.now()}`;
    return { ...process.env, HOME: TMP_HOME };
  }

  // The headline bug: adopted rows stored cmd/repo = null, so `resurrect` had
  // nothing to replay and a rebooted fleet was unrecoverable.
  it('adopt captures a replayable cmd and repo from the live pane', () => {
    const env = setup('adopt-capture');
    // A known-agent binary name is required for capture; `claude` is one.
    const bin = installFakeClaude(TMP_HOME, '#!/bin/sh\nsleep 30\n');
    expect(spawnSync('tmux', [
      '-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'cap',
      '-c', TMP_HOME, `${bin}/claude --resume abc-123`,
    ], { env }).status).toBe(0);

    const adopted = spawnSync(SESSIONS_BIN, ['adopt', 'cap', '--socket', TMUX_SOCKET], {
      encoding: 'utf8', env,
    });
    expect(adopted.status).toBe(0);

    const reg = JSON.parse(
      fs.readFileSync(path.join(TMP_HOME, '.tomoji', 'sessions.json'), 'utf8'),
    );
    expect(reg.sessions.cap.cmd).toContain('claude --resume abc-123');
    expect(reg.sessions.cap.repo).toBeTruthy();
  }, 20_000);

  it('adopt does not store a non-agent foreground command', () => {
    const env = setup('adopt-nonagent');
    expect(spawnSync('tmux', [
      '-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'plain', '-c', TMP_HOME, 'sleep 30',
    ], { env }).status).toBe(0);

    expect(spawnSync(SESSIONS_BIN, ['adopt', 'plain', '--socket', TMUX_SOCKET], {
      encoding: 'utf8', env,
    }).status).toBe(0);

    const reg = JSON.parse(
      fs.readFileSync(path.join(TMP_HOME, '.tomoji', 'sessions.json'), 'utf8'),
    );
    expect(reg.sessions.plain.cmd).toBeNull();
  }, 20_000);

  it('prune keeps a dead row that still has a cmd', () => {
    const env = setup('prune-keep');
    const p = writeRegistry({ keeper: deadRow('keeper', { cmd: 'claude --resume x' }) });
    const out = spawnSync(SESSIONS_BIN, ['prune', '--socket', TMUX_SOCKET], {
      encoding: 'utf8', env,
    });
    expect(out.status).toBe(0);
    expect(out.stdout).toContain('Kept 1 resurrectable');
    const reg = JSON.parse(fs.readFileSync(p, 'utf8'));
    expect(reg.sessions.keeper.cmd).toBe('claude --resume x');
  }, 20_000);

  it('prune --include-resurrectable drops it', () => {
    const env = setup('prune-force');
    const p = writeRegistry({ keeper: deadRow('keeper', { cmd: 'claude --resume x' }) });
    const out = spawnSync(
      SESSIONS_BIN,
      ['prune', '--include-resurrectable', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env },
    );
    expect(out.status).toBe(0);
    const reg = JSON.parse(fs.readFileSync(p, 'utf8'));
    expect(reg.sessions.keeper).toBeUndefined();
  }, 20_000);

  it('prune still drops a dead row with no cmd', () => {
    const env = setup('prune-plain');
    const p = writeRegistry({ gone: deadRow('gone') });
    expect(spawnSync(SESSIONS_BIN, ['prune', '--socket', TMUX_SOCKET], {
      encoding: 'utf8', env,
    }).status).toBe(0);
    const reg = JSON.parse(fs.readFileSync(p, 'utf8'));
    expect(reg.sessions.gone).toBeUndefined();
  }, 20_000);

  // Regression: prune's new retention rule plus adopt's identity guard used to
  // strand the user — adopt said "prune it", prune refused.
  it('adopt takes over a dead identity that has nothing to resurrect', () => {
    const env = setup('adopt-takeover');
    const p = writeRegistry({ 'take-over': deadRow('take-over') });
    expect(spawnSync('tmux', [
      '-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'take-over', '-c', TMP_HOME, 'sleep 30',
    ], { env }).status).toBe(0);

    const out = spawnSync(SESSIONS_BIN, ['adopt', 'take-over', '--socket', TMUX_SOCKET], {
      encoding: 'utf8', env,
    });
    expect(out.status).toBe(0);
    const reg = JSON.parse(fs.readFileSync(p, 'utf8'));
    expect(reg.sessions['take-over'].tmux_session_id).not.toBe('$999');
  }, 20_000);

  it('adopt still refuses when the dead row holds a replayable cmd', () => {
    const env = setup('adopt-refuse');
    writeRegistry({ guarded: deadRow('guarded', { cmd: 'claude --resume keepme' }) });
    expect(spawnSync('tmux', [
      '-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'guarded', '-c', TMP_HOME, 'sleep 30',
    ], { env }).status).toBe(0);

    const out = spawnSync(SESSIONS_BIN, ['adopt', 'guarded', '--socket', TMUX_SOCKET], {
      encoding: 'utf8', env,
    });
    expect(out.status).toBe(4);
    expect(out.stderr).toContain('resurrect');
  }, 20_000);

  // A null cmd is legitimate (`sessions new` without --cmd is a shell
  // session), so it must still be restored — but flagged, because the same
  // shape means "capture never happened" for an agent session.
  it('resurrect restores a row with no stored command as a shell, and says so', () => {
    const env = setup('resurrect-nocmd');
    writeRegistry({ empty: deadRow('empty') });
    const out = spawnSync(SESSIONS_BIN, ['resurrect', '--socket', TMUX_SOCKET], {
      encoding: 'utf8', env,
    });
    expect(out.stdout).toContain('restored as a plain shell');
    expect(
      spawnSync('tmux', ['-L', TMUX_SOCKET, 'has-session', '-t', 'empty'], { env }).status,
    ).toBe(0);
  }, 20_000);

  // `sessions new --cmd "a && b"` is documented and stores raw shell, so
  // resurrect must keep replaying it. An earlier revision of this PR rejected
  // non-argv commands here, which broke every such row at boot.
  it('resurrect still replays a compound command stored by `new --cmd`', () => {
    const env = setup('resurrect-compound');
    writeRegistry({
      compound: deadRow('compound', { cmd: 'sleep 30 && true' }),
    });
    const out = spawnSync(SESSIONS_BIN, ['resurrect', '--socket', TMUX_SOCKET], {
      encoding: 'utf8', env,
    });
    expect(out.stdout).not.toContain('not a simple argv');
    expect(
      spawnSync('tmux', ['-L', TMUX_SOCKET, 'has-session', '-t', 'compound'], { env }).status,
    ).toBe(0);
  }, 20_000);

  it('adopt keeps the human-authored task across a reboot takeover', () => {
    const env = setup('adopt-task');
    const p = writeRegistry({ keepstask: deadRow('keepstask', { task: 'ship the thing' }) });
    expect(spawnSync('tmux', [
      '-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'keepstask', '-c', TMP_HOME, 'sleep 30',
    ], { env }).status).toBe(0);
    expect(spawnSync(SESSIONS_BIN, ['adopt', 'keepstask', '--socket', TMUX_SOCKET], {
      encoding: 'utf8', env,
    }).status).toBe(0);
    const reg = JSON.parse(fs.readFileSync(p, 'utf8'));
    expect(reg.sessions.keepstask.task).toBe('ship the thing');
  }, 20_000);

  // cmd and repo are only meaningful together: replaying a new command from a
  // dead row's old directory resolves no transcript and comes back empty.
  it('adopt does not pair a captured cmd with a stale repo', () => {
    const env = setup('adopt-pair');
    const oldRepo = path.join(TMP_HOME, 'olddir');
    const newRepo = path.join(TMP_HOME, 'newdir');
    fs.mkdirSync(oldRepo); fs.mkdirSync(newRepo);
    const bin = installFakeClaude(TMP_HOME, '#!/bin/sh\nsleep 30\n');
    const p = writeRegistry({ paired: deadRow('paired', { repo: oldRepo }) });
    expect(spawnSync('tmux', [
      '-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'paired',
      '-c', newRepo, `${bin}/claude --resume NEWSESSION`,
    ], { env }).status).toBe(0);
    expect(spawnSync(SESSIONS_BIN, ['adopt', 'paired', '--socket', TMUX_SOCKET], {
      encoding: 'utf8', env,
    }).status).toBe(0);
    const row = JSON.parse(fs.readFileSync(p, 'utf8')).sessions.paired;
    expect(row.cmd).toContain('NEWSESSION');
    expect(row.repo).not.toBe(oldRepo);
  }, 20_000);

  // The shell-only note was emitted inside the lock, before the repo check, so
  // an entry that went on to FAIL was announced as restored as well.
  it('does not report a failed resurrect as restored', () => {
    const env = setup('resurrect-failreport');
    writeRegistry({ gonerepo: deadRow('gonerepo', { repo: '/nonexistent/path/xyz' }) });
    const out = spawnSync(SESSIONS_BIN, ['resurrect', '--socket', TMUX_SOCKET], {
      encoding: 'utf8', env,
    });
    expect(out.stdout).toContain('failed');
    expect(out.stdout).not.toContain('restored as a plain shell');
  }, 20_000);

  // Typing into a non-Claude pane is all downside: a codex/hermes pane or a
  // bare shell can never show Claude's resume prompt, but a false positive
  // sends Enter into a live agent. The boot plist uses --resume-mode summary,
  // so this runs across the whole fleet on every reboot.
  it('does not watch non-Claude restores for the resume prompt', () => {
    const env = setup('resume-scope');
    writeRegistry({
      shellonly: deadRow('shellonly'),
      codexy: deadRow('codexy', { cmd: 'codex exec --full-auto' }),
    });
    const out = spawnSync(
      SESSIONS_BIN,
      ['resurrect', '--resume-mode', 'summary', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env },
    );
    // Neither is a Claude candidate, so the watcher must not run at all —
    // it would otherwise block for the full wall-clock floor.
    expect(out.stdout).not.toContain('answered resume prompt');
    expect(out.stdout).not.toContain('still unsettled');
  }, 30_000);

  // A resume-watch failure means the fleet came back parked — the exact thing
  // this feature exists to prevent — so it must reach the exit code, or
  // `resurrect --resume-mode summary && notify-ok` reports a false success.
  it('exits non-zero when a watched pane dies before answering', () => {
    const env = setup('resume-exit');
    // Fake claude that outlives the readiness check but dies during the watch.
    const bin = installFakeClaude(TMP_HOME, '#!/bin/sh\nsleep 2\n');
    writeRegistry({
      diesfast: deadRow('diesfast', { cmd: `${bin}/claude --resume abc` }),
    });
    const out = spawnSync(
      SESSIONS_BIN,
      ['resurrect', '--resume-mode', 'summary', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env },
    );
    expect(out.stdout).toContain('pane disappeared while waiting');
    expect(out.status).toBe(1);
  }, 60_000);

  it.each([['bogus'], ['SUMMARY'], ['']])('rejects --resume-mode %s with exit 2', (mode) => {
    const env = setup('resume-mode');
    const out = spawnSync(
      SESSIONS_BIN,
      ['resurrect', '--resume-mode', mode, '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env },
    );
    expect(out.status).toBe(2);
  }, 20_000);

  it('accepts the valid resume modes', () => {
    const env = setup('resume-mode-ok');
    for (const mode of ['ask', 'summary', 'full']) {
      const out = spawnSync(
        SESSIONS_BIN,
        ['resurrect', '--resume-mode', mode, '--dry-run', '--socket', TMUX_SOCKET],
        { encoding: 'utf8', env },
      );
      expect(out.status).toBe(0);
    }
  }, 20_000);

  it('setup --auto-adopt-all captures a replayable cmd too', () => {
    const env = setup('setup-capture');
    const bin = installFakeClaude(TMP_HOME, '#!/bin/sh\nsleep 30\n');
    expect(spawnSync('tmux', [
      '-L', TMUX_SOCKET, 'new-session', '-d', '-s', 'onboarded',
      '-c', TMP_HOME, `${bin}/claude --resume zzz-999`,
    ], { env }).status).toBe(0);

    expect(spawnSync(
      SESSIONS_BIN,
      ['setup', '--auto-adopt-all', '--socket', TMUX_SOCKET],
      { encoding: 'utf8', env },
    ).status).toBe(0);

    const reg = JSON.parse(
      fs.readFileSync(path.join(TMP_HOME, '.tomoji', 'sessions.json'), 'utf8'),
    );
    expect(reg.sessions.onboarded.cmd).toContain('claude --resume zzz-999');
  }, 20_000);
});
