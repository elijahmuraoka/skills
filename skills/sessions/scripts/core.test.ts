import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  sessionsRegistryPath,
  sessionsRegistryDir,
  readRegistry,
  reclaimRegistry,
  writeRegistry,
  emptyRegistry,
  REGISTRY_VERSION,
  normalizeHostname,
  currentMachineId,
  __setMachineIdForTests,
  __resetMachineIdForTests,
  sanitizeSessionName,
  reconcile,
  type ReconciledSession,
} from './core.js';
import type { AgentSession } from './agents/types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('sessions-core paths', () => {
  it('places the registry under ~/.tomoji/sessions.json', () => {
    expect(sessionsRegistryPath()).toBe(path.join(os.homedir(), '.tomoji', 'sessions.json'));
  });
  it('places the registry dir at ~/.tomoji', () => {
    expect(sessionsRegistryDir()).toBe(path.join(os.homedir(), '.tomoji'));
  });
});

describe('sessions-core registry I/O', () => {
  let tmpDir: string;
  let regPath: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tomoji-sessions-'));
    regPath = path.join(tmpDir, 'sessions.json');
    // Pin a deterministic machine id so these tests don't depend on the
    // host they run on. Individual tests override as needed.
    __setMachineIdForTests('test-machine-A');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    __resetMachineIdForTests();
  });

  it('returns an empty registry when the file does not exist', () => {
    const reg = readRegistry(regPath);
    expect(reg.sessions).toEqual({});
    expect(reg.version).toBe(REGISTRY_VERSION);
  });

  it('writes the file atomically and reads it back', () => {
    const reg = emptyRegistry();
    reg.sessions['foo'] = {
      name: 'foo', repo: '/tmp/x', task: 't', host: 'h',
      created_at: '2026-04-27T00:00:00Z', cmd: null, tmux_session_id: '$1',
      agent_sessions: [],
    };
    writeRegistry(regPath, reg);
    const round = readRegistry(regPath);
    expect(round.sessions['foo'].name).toBe('foo');
    expect(round.sessions['foo'].tmux_socket).toBeNull();
    expect(round.sessions['foo'].agent_sessions).toEqual([]);
  });

  it('writes with mode 0600', () => {
    writeRegistry(regPath, emptyRegistry());
    const stat = fs.statSync(regPath);
    expect(stat.mode & 0o777).toBe(0o600);
  });

  it('quarantines a corrupt file and starts fresh', () => {
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(regPath, 'not json {{{', 'utf8');
    const reg = readRegistry(regPath);
    expect(reg.sessions).toEqual({});
    const dirEntries = fs.readdirSync(tmpDir);
    expect(dirEntries.some((f) => f.startsWith('sessions.json.corrupt.'))).toBe(true);
  });

  it('propagates registry read errors without quarantining the file', () => {
    const original = JSON.stringify(emptyRegistry());
    fs.writeFileSync(regPath, original);
    const error = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
      throw error;
    });

    expect(() => readRegistry(regPath)).toThrow(error);
    expect(fs.readFileSync(regPath, 'utf8')).toBe(original);
    expect(
      fs.readdirSync(tmpDir).some((file) => file.startsWith('sessions.json.corrupt.')),
    ).toBe(false);
  });

  it('refuses a write whose pretty serialization would exceed the read limit', () => {
    const sessions: Record<string, Record<string, never>> = {};
    for (let index = 0; index < 35_000; index += 1) {
      sessions[`s${index}`] = {};
    }
    const original = JSON.stringify({
      version: REGISTRY_VERSION,
      hostname: normalizeHostname(os.hostname()),
      machineId: 'test-machine-A',
      sessions,
    });
    expect(Buffer.byteLength(original)).toBeLessThan(10 * 1024 * 1024);
    fs.writeFileSync(regPath, original);
    const migrated = readRegistry(regPath);

    expect(() => writeRegistry(regPath, migrated)).toThrow(/10 MiB safety limit/);
    expect(fs.readFileSync(regPath, 'utf8')).toBe(original);
    expect(fs.readdirSync(tmpDir).some((file) => file.includes('.tmp.'))).toBe(false);
  });

  it('refuses a registry written on a different machine (machine id mismatch)', () => {
    __setMachineIdForTests('machine-B');
    const reg = emptyRegistry(); // stamped with machine-B
    __setMachineIdForTests('machine-A'); // we are now machine-A
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(regPath, JSON.stringify(reg), { mode: 0o600 });
    expect(() => readRegistry(regPath)).toThrow(/different machine/i);
  });

  it('points the user at `reclaim` when it refuses', () => {
    __setMachineIdForTests('machine-A');
    const bad = { version: 2, hostname: 'some-other-host', sessions: {} }; // legacy, drifted
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(regPath, JSON.stringify(bad), { mode: 0o600 });
    expect(() => readRegistry(regPath)).toThrow(/reclaim/i);
  });

  it('auto-heals a hostname rename on the same machine (machine id match)', () => {
    __setMachineIdForTests('machine-A');
    const reg = emptyRegistry();
    reg.hostname = 'old-laptop-name'; // simulate a Bonjour rename drift
    reg.sessions['s'] = {
      name: 's', repo: null, task: 't', host: 'old-laptop-name',
      created_at: '2026-01-01T00:00:00Z', cmd: null, tmux_session_id: '$1',
      agent_sessions: [],
    };
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(regPath, JSON.stringify(reg), { mode: 0o600 });
    // Same machine id, drifted hostname → must NOT throw.
    const round = readRegistry(regPath);
    expect(round.sessions['s'].name).toBe('s');
  });

  it('re-stamps the current hostname + machine id on the next write after a rename', () => {
    __setMachineIdForTests('machine-A');
    const reg = emptyRegistry();
    reg.hostname = 'old-laptop-name';
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(regPath, JSON.stringify(reg), { mode: 0o600 });
    writeRegistry(regPath, readRegistry(regPath));
    const persisted = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    expect(persisted.hostname).toBe(normalizeHostname(os.hostname()));
    expect(persisted.machineId).toBe('machine-A');
  });

  describe('legacy registries (no machine id) fall back to the hostname guard', () => {
    it('refuses a legacy registry from another host', () => {
      __setMachineIdForTests('machine-A');
      const bad = { version: 2, hostname: 'some-other-host', sessions: {} }; // no machineId
      fs.mkdirSync(tmpDir, { recursive: true });
      fs.writeFileSync(regPath, JSON.stringify(bad), { mode: 0o600 });
      expect(() => readRegistry(regPath)).toThrow(/different host/i);
    });

    it('refuses a legacy registry with empty hostname', () => {
      __setMachineIdForTests('machine-A');
      const bad = { version: 1, hostname: '', sessions: {} };
      fs.mkdirSync(tmpDir, { recursive: true });
      fs.writeFileSync(regPath, JSON.stringify(bad), { mode: 0o600 });
      expect(() => readRegistry(regPath)).toThrow(/different host/i);
    });

    it('refuses a legacy registry with missing hostname', () => {
      __setMachineIdForTests('machine-A');
      const bad = { version: 1, sessions: {} };
      fs.mkdirSync(tmpDir, { recursive: true });
      fs.writeFileSync(regPath, JSON.stringify(bad), { mode: 0o600 });
      expect(() => readRegistry(regPath)).toThrow(/different host/i);
    });

    it('accepts a legacy registry written on this host and backfills the machine id', () => {
      __setMachineIdForTests('machine-A');
      const legacy = { version: 2, hostname: normalizeHostname(os.hostname()), sessions: {} };
      fs.mkdirSync(tmpDir, { recursive: true });
      fs.writeFileSync(regPath, JSON.stringify(legacy), { mode: 0o600 });
      writeRegistry(regPath, readRegistry(regPath)); // no throw — same host
      const persisted = JSON.parse(fs.readFileSync(regPath, 'utf8'));
      expect(persisted.machineId).toBe('machine-A');
    });
  });

  it('falls back to the hostname guard when no machine id is available on this host', () => {
    __setMachineIdForTests(null); // simulate ioreg/machine-id unavailable
    const bad = { version: 2, hostname: 'some-other-host', machineId: 'irrelevant', sessions: {} };
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(regPath, JSON.stringify(bad), { mode: 0o600 });
    expect(() => readRegistry(regPath)).toThrow(/different host/i);
  });

  it('returns an empty registry when sessions is an array (malformed)', () => {
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(regPath, JSON.stringify({ version: 1, hostname: os.hostname(), sessions: [] }), 'utf8');
    const reg = readRegistry(regPath);
    expect(Array.isArray(reg.sessions)).toBe(false);
    expect(reg.sessions).toEqual({});
  });

  it('tightens directory mode to 0700 even if dir already exists', () => {
    fs.mkdirSync(tmpDir, { recursive: true, mode: 0o755 });
    fs.chmodSync(tmpDir, 0o755);
    writeRegistry(regPath, emptyRegistry());
    const stat = fs.statSync(tmpDir);
    expect(stat.mode & 0o777).toBe(0o700);
  });
});

describe('reclaimRegistry', () => {
  let tmpDir: string;
  let regPath: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tomoji-reclaim-'));
    regPath = path.join(tmpDir, 'sessions.json');
    __setMachineIdForTests('machine-A');
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    __resetMachineIdForTests();
  });

  it('recovers a legacy registry that drifted before any machine id was recorded', () => {
    // The exact gap the id-based guard can't auto-heal: no machineId + old hostname.
    const legacyDrifted = {
      version: 2, hostname: 'someones-old-imac',
      sessions: { work: { name: 'work', repo: null, task: 't', host: 'someones-old-imac',
        created_at: '2026-01-01T00:00:00Z', cmd: null, tmux_session_id: '$1', agent_sessions: [] } },
    };
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(regPath, JSON.stringify(legacyDrifted), { mode: 0o600 });

    // Before reclaim: locked out.
    expect(() => readRegistry(regPath)).toThrow(/different host/i);

    // Reclaim, then it loads and the session is preserved.
    const reclaimed = reclaimRegistry(regPath);
    expect(Object.keys(reclaimed.sessions)).toEqual(['work']);
    const persisted = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    expect(persisted.hostname).toBe(normalizeHostname(os.hostname()));
    expect(persisted.machineId).toBe('machine-A');
    expect(() => readRegistry(regPath)).not.toThrow();
  });

  it('recovers a registry written on a different machine (id mismatch)', () => {
    __setMachineIdForTests('machine-B');
    const fromOtherMachine = emptyRegistry();
    fromOtherMachine.sessions['x'] = { name: 'x', repo: null, task: 't', host: 'other',
      created_at: '2026-01-01T00:00:00Z', cmd: null, tmux_session_id: '$2', agent_sessions: [] };
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(regPath, JSON.stringify(fromOtherMachine), { mode: 0o600 });

    __setMachineIdForTests('machine-A');
    expect(() => readRegistry(regPath)).toThrow(/different machine/i);

    const reclaimed = reclaimRegistry(regPath);
    expect(Object.keys(reclaimed.sessions)).toEqual(['x']);
    expect(JSON.parse(fs.readFileSync(regPath, 'utf8')).machineId).toBe('machine-A');
    expect(() => readRegistry(regPath)).not.toThrow();
  });

  it('returns a fresh empty registry when there is no file to reclaim', () => {
    const reclaimed = reclaimRegistry(regPath);
    expect(reclaimed.sessions).toEqual({});
    expect(fs.existsSync(regPath)).toBe(true); // persisted
    expect(JSON.parse(fs.readFileSync(regPath, 'utf8')).machineId).toBe('machine-A');
  });

  it('quarantines a corrupt file and reclaims a fresh registry (no data thrown away silently)', () => {
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(regPath, 'not json {{{', 'utf8');
    const reclaimed = reclaimRegistry(regPath);
    expect(reclaimed.sessions).toEqual({});
    // the bad file is set aside, not deleted
    expect(fs.readdirSync(tmpDir).some((f) => f.startsWith('sessions.json.corrupt.'))).toBe(true);
    expect(JSON.parse(fs.readFileSync(regPath, 'utf8')).machineId).toBe('machine-A');
  });
});

describe('sanitizeSessionName', () => {
  it('lowercases and replaces spaces', () => {
    expect(sanitizeSessionName('My Session')).toBe('my-session');
  });
  it('rejects empty', () => {
    expect(() => sanitizeSessionName('')).toThrow();
  });
  it('rejects names that resolve to empty after sanitizing', () => {
    expect(() => sanitizeSessionName('!!!')).toThrow();
  });
  it('replaces dots and colons (tmux-reserved)', () => {
    expect(sanitizeSessionName('foo.bar:baz')).toBe('foo-bar-baz');
  });
  it('truncates to 64 chars', () => {
    const long = 'a'.repeat(80);
    expect(sanitizeSessionName(long)).toHaveLength(64);
  });
  it('preserves underscores and hyphens', () => {
    expect(sanitizeSessionName('foo_bar-baz')).toBe('foo_bar-baz');
  });
  it('does not produce a trailing dash when truncation cuts at an invalid char', () => {
    const input = 'a'.repeat(63) + '!!!suffix';
    const out = sanitizeSessionName(input);
    expect(out.endsWith('-')).toBe(false);
    expect(out.length).toBeLessThanOrEqual(64);
  });
});

describe('reconcile', () => {
  it('marks registry-only sessions as dead', () => {
    const reg = emptyRegistry();
    reg.sessions['ghost'] = {
      name: 'ghost', repo: null, task: 't', host: 'h',
      created_at: '2026-04-27T00:00:00Z', cmd: null, tmux_session_id: '$5',
      agent_sessions: [],
    };
    const result = reconcile(reg, []);
    expect(result.find((r) => r.name === 'ghost')?.status).toBe('dead');
  });

  it('marks tmux-only sessions as untracked', () => {
    const reg = emptyRegistry();
    const tmux = [{
      name: 'random', id: '$1', server_id: 'server-1', attached: false, windows: 1,
      created_at: '2026-04-27T00:00:00Z', current_command: 'zsh', pane_dead: false,
    }];
    const result = reconcile(reg, tmux);
    expect(result.find((r) => r.name === 'random')?.status).toBe('untracked');
  });

  it('includes an untracked retained all-dead tmux session in inventory', () => {
    const result = reconcile(emptyRegistry(), [{
      name: 'retained-untracked',
      id: '$1',
      server_id: 'server-1',
      attached: false,
      windows: 1,
      created_at: '2026-04-27T00:00:00Z',
      current_command: 'zsh',
      pane_dead: true,
    }]);
    expect(result).toEqual([
      expect.objectContaining({
        name: 'retained-untracked',
        status: 'untracked',
        tmux_session_id: '$1',
        tmux: expect.objectContaining({ pane_dead: true }),
      }),
    ]);
  });

  it('marks matching sessions as live', () => {
    const reg = emptyRegistry();
    reg.sessions['x'] = {
      name: 'x', repo: null, task: 't', host: 'h',
      created_at: '2026-04-27T00:00:00Z', cmd: null, tmux_session_id: '$1',
      tmux_server_id: 'server-1',
      agent_sessions: [],
    };
    const tmux = [{
      name: 'x', id: '$1', server_id: 'server-1', attached: false, windows: 1,
      created_at: '2026-04-27T00:00:00Z', current_command: 'zsh', pane_dead: false,
    }];
    const result = reconcile(reg, tmux);
    expect(result.find((r) => r.name === 'x')?.status).toBe('live');
  });

  it('detects rename via stable session_id', () => {
    const reg = emptyRegistry();
    reg.sessions['old'] = {
      name: 'old', repo: null, task: 't', host: 'h',
      created_at: '2026-04-27T00:00:00Z', cmd: null, tmux_session_id: '$1',
      tmux_server_id: 'server-1',
      agent_sessions: [],
    };
    const tmux = [{
      name: 'new', id: '$1', server_id: 'server-1', attached: false, windows: 1,
      created_at: '2026-04-27T00:00:00Z', current_command: 'zsh', pane_dead: false,
    }];
    const result = reconcile(reg, tmux);
    const r = result.find((r) => r.tmux_session_id === '$1');
    expect(r?.status).toBe('renamed');
    expect(r?.name).toBe('new');
    expect(r?.previous_name).toBe('old');
  });

  it('does not match one live tmux identity to duplicate registry entries', () => {
    const reg = emptyRegistry();
    const shared = {
      repo: null,
      task: 't',
      host: 'h',
      created_at: '2026-04-27T00:00:00Z',
      cmd: null,
      tmux_session_id: '$1',
      tmux_server_id: 'server-1',
      agent_sessions: [],
    };
    reg.sessions.first = { ...shared, name: 'first' };
    reg.sessions.second = { ...shared, name: 'second' };
    const result = reconcile(reg, [{
      name: 'first', id: '$1', server_id: 'server-1', attached: false, windows: 1,
      created_at: '2026-04-27T00:00:00Z', current_command: 'zsh', pane_dead: false,
    }]);
    expect(result.filter((row) => row.tmux !== null)).toHaveLength(1);
    expect(result.map((row) => row.status).sort()).toEqual(['dead', 'live']);
  });

  it('treats name-match with stale session_id as live (post-reboot recovery)', () => {
    const reg = emptyRegistry();
    reg.sessions['foo'] = {
      name: 'foo', repo: null, task: 't', host: 'h',
      created_at: '2026-04-27T00:00:00Z', cmd: null, tmux_session_id: '$1',
      agent_sessions: [],
    };
    const tmux = [{ name: 'foo', id: '$2', server_id: 'server-2', attached: false, windows: 1,
      created_at: '2026-04-27T00:00:00Z', current_command: 'zsh', pane_dead: false }];
    const result = reconcile(reg, tmux);
    const foos = result.filter((r) => r.name === 'foo');
    expect(foos).toHaveLength(1);
    expect(foos[0].status).toBe('live');
    expect(foos[0].tmux_session_id).toBe('$2');
  });

  it('does not trust a reused id or name from a different server incarnation', () => {
    const reg = emptyRegistry();
    reg.sessions.foo = {
      name: 'foo', repo: null, task: 't', host: 'h',
      created_at: '2026-04-27T00:00:00Z', cmd: null, tmux_session_id: '$1',
      tmux_server_id: 'old-server', agent_sessions: [],
    };
    const tmux = [{
      name: 'foo', id: '$1', server_id: 'new-server', attached: false, windows: 1,
      created_at: '2026-04-28T00:00:00Z', current_command: 'zsh', pane_dead: false,
    }];
    const result = reconcile(reg, tmux);
    expect(result.map((row) => row.status).sort()).toEqual(['dead', 'untracked']);
  });

  it('uses all-panes-dead as the same dead definition as prune and resurrect', () => {
    const reg = emptyRegistry();
    reg.sessions.foo = {
      name: 'foo', repo: null, task: 't', host: 'h',
      created_at: '2026-04-27T00:00:00Z', cmd: null, tmux_session_id: '$1',
      tmux_server_id: 'server-1', agent_sessions: [],
    };
    const result = reconcile(reg, [{
      name: 'foo', id: '$1', server_id: 'server-1', attached: false, windows: 1,
      created_at: '2026-04-27T00:00:00Z', current_command: 'zsh', pane_dead: true,
    }]);
    expect(result).toHaveLength(1);
    expect(result[0].status).toBe('dead');
  });

  it('retains exact tmux identity and observed name for a raw-renamed dead session', () => {
    const reg = emptyRegistry();
    reg.sessions.before = {
      name: 'before',
      repo: null,
      task: 't',
      host: 'h',
      created_at: '2026-04-27T00:00:00Z',
      cmd: null,
      tmux_session_id: '$1',
      tmux_server_id: 'server-1',
      agent_sessions: [],
    };
    const result = reconcile(reg, [{
      name: 'after',
      id: '$1',
      server_id: 'server-1',
      attached: false,
      windows: 1,
      created_at: '2026-04-27T00:00:00Z',
      current_command: 'zsh',
      pane_dead: true,
    }]);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      name: 'after',
      previous_name: 'before',
      status: 'dead',
      tmux_session_id: '$1',
    });
    expect(result[0].tmux?.pane_dead).toBe(true);
  });
});

describe('currentMachineId', () => {
  afterEach(() => __resetMachineIdForTests());

  it('resolves to a non-empty string, or null when unavailable', () => {
    __resetMachineIdForTests();
    const id = currentMachineId();
    expect(id === null || (typeof id === 'string' && id.length > 0)).toBe(true);
  });

  it('caches the resolved value across calls', () => {
    __setMachineIdForTests('cached-X');
    expect(currentMachineId()).toBe('cached-X');
    expect(currentMachineId()).toBe('cached-X');
  });

  it('re-resolves from the OS after a reset', () => {
    __setMachineIdForTests('stale');
    expect(currentMachineId()).toBe('stale');
    __resetMachineIdForTests();
    const id = currentMachineId();
    expect(id === null || (typeof id === 'string' && id.length > 0)).toBe(true);
  });
});

describe('normalizeHostname', () => {
  it('strips .local suffix', () => {
    expect(normalizeHostname('Dev-Host.local')).toBe('dev-host');
  });
  it('strips .localdomain suffix', () => {
    expect(normalizeHostname('host.localdomain')).toBe('host');
  });
  it('lowercases', () => {
    expect(normalizeHostname('DEV-HOST.LOCAL')).toBe('dev-host');
  });
  it('passes through plain names', () => {
    expect(normalizeHostname('Host')).toBe('host');
  });
  it('handles already-normalized names', () => {
    expect(normalizeHostname('dev-host')).toBe('dev-host');
  });
});

describe('readRegistry hostname normalization', () => {
  let tmpDir: string;
  let regPath: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tomoji-sessions-hostnorm-'));
    regPath = path.join(tmpDir, 'sessions.json');
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  it('accepts a registry stamped with the same host in different forms', () => {
    const reg = emptyRegistry();
    // Mock-stamp with raw form: should still match os.hostname() after normalization
    // Note: this test is sensitive to the actual hostname of the test machine.
    // Use a hostname that normalizes to whatever os.hostname() normalizes to.
    const realHost = os.hostname();
    const realNormalized = realHost.toLowerCase().replace(/\.(local|localdomain)$/, '');
    // Stamp with the un-normalized FQDN form — should still match after our normalization
    reg.hostname = `${realNormalized}.local`;
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.writeFileSync(regPath, JSON.stringify(reg), { mode: 0o600 });
    expect(() => readRegistry(regPath)).not.toThrow();
  });
});

describe('writeRegistry advisory lock', () => {
  let tmpDir: string;
  let regPath: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-lock-test-'));
    regPath = path.join(tmpDir, 'sessions.json');
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  it('serializes concurrent writes from sibling processes (no lost update)', async () => {
    // Seed empty registry
    const seed = emptyRegistry();
    writeRegistry(regPath, seed);

    const corePath = path.resolve(__dirname, 'core.ts');

    // Spawn 5 concurrent child processes each adding their own session
    const { spawn } = await import('node:child_process');
    const procs = await Promise.all(Array.from({ length: 5 }, (_, i) =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = spawn('bun', [
          '-e',
          `
          import {
            readRegistry,
            withRegistryLock,
            writeRegistryLocked,
          } from "${corePath}";
          withRegistryLock("${regPath}", () => {
            const reg = readRegistry("${regPath}");
            const start = Date.now();
            while (Date.now() - start < 20) { /* hold lock to force contention */ }
            reg.sessions["session-${i}"] = {
              name: "session-${i}",
              repo: "/tmp",
              task: "concurrent test ${i}",
              host: "test",
              created_at: new Date().toISOString(),
              cmd: null,
              tmux_session_id: null,
              tmux_socket: null,
              tmux_server_id: null,
              agent_sessions: [],
            };
            writeRegistryLocked("${regPath}", reg);
          });
          `,
        ]);
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => { stdout += String(chunk); });
        child.stderr.on('data', (chunk) => { stderr += String(chunk); });
        child.on('close', (status) => resolve({ status, stdout, stderr }));
        child.on('error', (err) => resolve({ status: 1, stdout, stderr: String(err) }));
      }),
    ));

    // All children must succeed
    for (const p of procs) {
      if (p.status !== 0) {
        // Surface stderr/stdout for debugging
        // eslint-disable-next-line no-console
        console.error('child stderr:', p.stderr);
        console.error('child stdout:', p.stdout);
      }
      expect(p.status).toBe(0);
    }

    // Final registry must contain all 5 sessions (no lost updates)
    const final = readRegistry(regPath);
    for (let i = 0; i < 5; i++) {
      expect(final.sessions[`session-${i}`]).toBeDefined();
    }
  }, 30_000);

  it('reclaims an orphaned main lock while holding a fresh recovery lock', () => {
    const lockPath = `${regPath}.lock`;
    fs.mkdirSync(path.dirname(regPath), { recursive: true });
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999_999_991, token: 'dead-main' }));
    const stale = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, stale, stale);

    writeRegistry(regPath, emptyRegistry());
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('does not reclaim a stale lock whose owner record is malformed', () => {
    const lockPath = `${regPath}.lock`;
    fs.mkdirSync(path.dirname(regPath), { recursive: true });
    fs.writeFileSync(lockPath, '');
    const stale = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, stale, stale);

    expect(() => writeRegistry(regPath, emptyRegistry())).toThrow(
      /Could not acquire registry lock/,
    );
    expect(fs.existsSync(lockPath)).toBe(true);
  }, 10_000);

  it('cleans a partial lock when writing its owner record fails', () => {
    const lockPath = `${regPath}.lock`;
    const writeSpy = vi.spyOn(fs, 'writeSync').mockImplementationOnce(() => {
      throw new Error('injected lock write failure');
    });
    try {
      expect(() => writeRegistry(regPath, emptyRegistry())).toThrow(/injected lock/);
      expect(fs.existsSync(lockPath)).toBe(false);
    } finally {
      writeSpy.mockRestore();
    }
  });
});

describe('migrateRegistry — legacy → current', () => {
  it('adds agent_sessions: [] to every entry when reading a v1 file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-mig-'));
    const regPath = path.join(dir, 'sessions.json');
    const v1 = {
      version: 1,
      hostname: normalizeHostname(os.hostname()),
      sessions: {
        foo: {
          name: 'foo',
          repo: null,
          task: 'legacy',
          host: normalizeHostname(os.hostname()),
          created_at: '2026-01-01T00:00:00.000Z',
          cmd: null,
          tmux_session_id: null,
        },
      },
    };
    fs.writeFileSync(regPath, JSON.stringify(v1));
    const reg = readRegistry(regPath);
    expect(reg.version).toBe(REGISTRY_VERSION);
    expect(reg.sessions.foo.agent_sessions).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('preserves v2 agent metadata and adds null tmux provenance', () => {
    const sample: AgentSession = {
      pane_id: '%47',
      window_index: 1,
      pane_index: 1,
      type: 'claude',
      id: 'abc123',
      bridge: 'foo',
      cwd: '/tmp',
      detected_at: '2026-05-08T00:00:00.000Z',
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-mig-'));
    const regPath = path.join(dir, 'sessions.json');
    const v2 = {
      version: 2,
      hostname: normalizeHostname(os.hostname()),
      sessions: {
        foo: {
          name: 'foo', repo: null, task: '',
          host: normalizeHostname(os.hostname()),
          created_at: '2026-05-08T00:00:00.000Z',
          cmd: null, tmux_session_id: null,
          agent_sessions: [sample],
        },
      },
    };
    fs.writeFileSync(regPath, JSON.stringify(v2));
    const reg = readRegistry(regPath);
    expect(reg.version).toBe(REGISTRY_VERSION);
    expect(reg.sessions.foo.agent_sessions).toEqual([sample]);
    expect(reg.sessions.foo.tmux_socket).toBeNull();
    expect(reg.sessions.foo.tmux_server_id).toBeNull();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('uses a deterministic timestamp for legacy entries missing created_at', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-mig-'));
    const regPath = path.join(dir, 'sessions.json');
    fs.writeFileSync(regPath, JSON.stringify({
      version: 1,
      hostname: normalizeHostname(os.hostname()),
      sessions: {
        legacy: {
          name: 'legacy',
          task: '',
          host: normalizeHostname(os.hostname()),
          cmd: null,
          tmux_session_id: null,
        },
      },
    }));
    const first = readRegistry(regPath).sessions.legacy.created_at;
    const second = readRegistry(regPath).sessions.legacy.created_at;
    expect(first).toBe('1970-01-01T00:00:00.000Z');
    expect(second).toBe(first);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('refuses a registry from a newer schema version', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-mig-'));
    const regPath = path.join(dir, 'sessions.json');
    fs.writeFileSync(regPath, JSON.stringify({
      version: REGISTRY_VERSION + 1,
      hostname: normalizeHostname(os.hostname()),
      sessions: {},
    }));
    expect(() => readRegistry(regPath)).toThrow(/newer schema/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('refuses read and reclaim before validating a newer schema shape', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-mig-'));
    const regPath = path.join(dir, 'sessions.json');
    const future = {
      version: REGISTRY_VERSION + 1,
      hostname: normalizeHostname(os.hostname()),
      sessions: ['future-shape'],
    };
    fs.writeFileSync(regPath, JSON.stringify(future));
    expect(() => readRegistry(regPath)).toThrow(/newer schema/);
    expect(() => reclaimRegistry(regPath)).toThrow(/newer schema/);
    expect(JSON.parse(fs.readFileSync(regPath, 'utf8'))).toEqual(future);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('leaves an oversized future-schema registry untouched on read and reclaim', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-mig-'));
    const regPath = path.join(dir, 'sessions.json');
    const future = JSON.stringify({
      version: REGISTRY_VERSION + 1,
      hostname: normalizeHostname(os.hostname()),
      sessions: {},
      padding: 'x'.repeat(10 * 1024 * 1024),
    });
    fs.writeFileSync(regPath, future);

    expect(() => readRegistry(regPath)).toThrow(/10 MiB safety limit/);
    expect(() => reclaimRegistry(regPath)).toThrow(/10 MiB safety limit/);
    expect(fs.readFileSync(regPath, 'utf8')).toBe(future);
    expect(
      fs.readdirSync(dir).some((file) => file.startsWith('sessions.json.corrupt.')),
    ).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('drops malformed agent_sessions (non-array) and replaces with [] without losing the entry', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessions-mig-'));
    const regPath = path.join(dir, 'sessions.json');
    fs.writeFileSync(regPath, JSON.stringify({
      version: 2,
      hostname: normalizeHostname(os.hostname()),
      sessions: {
        foo: {
          name: 'foo',
          task: '',
          host: normalizeHostname(os.hostname()),
          created_at: 'x',
          cmd: null,
          tmux_session_id: null,
          agent_sessions: 'broken',
        },
      },
    }));
    const reg = readRegistry(regPath);
    expect(reg.sessions.foo.agent_sessions).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
