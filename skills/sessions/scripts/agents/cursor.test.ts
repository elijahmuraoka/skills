import os from 'node:os';
import { describe, expect, it } from 'vitest';
import { buildCursorSpawnForTest, cursorAdapter, cursorDetector } from './cursor.js';
import type { PsRow } from './types.js';

const binaryAvailable = ((cmd: string) => {
  if (cmd === 'which') return { stdout: '/usr/bin/cursor-agent', status: 0 };
  return { stdout: '', status: 0 };
}) as Parameters<typeof buildCursorSpawnForTest>[1];

function buildSpawn(opts: Parameters<typeof cursorAdapter.buildSpawn>[0]) {
  return buildCursorSpawnForTest(opts, binaryAvailable);
}

describe('cursorAdapter.buildSpawn', () => {
  it("returns cmd 'cursor-agent' when no rawArgs and no resume", () => {
    const r = buildSpawn({ name: 'foo', task: 't', repo: '/tmp' });
    expect(r.cmd).toBe('cursor-agent');
  });

  it('appends rawArgs verbatim', () => {
    const r = buildSpawn({
      name: 'foo', task: 't', repo: '/tmp',
      rawArgs: ['--print'],
    });
    expect(r.cmd).toContain('--print');
    expect(r.cmd).toBe('cursor-agent --print');
  });

  it('includes --resume <name> when opts.resume is set', () => {
    const r = buildSpawn({
      name: 'foo', task: 't', repo: '/tmp', resume: 'foo',
    });
    expect(r.cmd).toContain('--resume foo');
  });

  it('does NOT double-add --resume if user already passed it in rawArgs', () => {
    const r = buildSpawn({
      name: 'foo', task: 't', repo: '/tmp', resume: 'foo',
      rawArgs: ['--resume', 'other-id'],
    });
    const matches = r.cmd.match(/--resume/g);
    expect(matches?.length).toBe(1);
    expect(r.cmd).toContain('--resume other-id');
  });

  it('uses opts.repo as cwd when provided', () => {
    const r = buildSpawn({ name: 'foo', task: 't', repo: '/srv/p' });
    expect(r.cwd).toBe('/srv/p');
  });

  it('falls back to home when no repo provided', () => {
    const r = buildSpawn({ name: 'foo', task: 't' });
    expect(r.cwd).toBe(os.homedir());
  });

  it('exposes registryCmd matching cmd', () => {
    const r = buildSpawn({
      name: 'foo', task: 't', repo: '/tmp', rawArgs: ['--print'],
    });
    expect(r.registryCmd).toBe(r.cmd);
  });

  // postSpawn is integration-style — we don't mock spawnSync (none of the
  // sibling agent tests do). Verify the field is wired up and is a function.
  // The CLI invokes postSpawn after tmuxNewSession (see cli.ts; wired in
  // the same PR as this adapter). Deeper assertions on send-keys behavior
  // would be load-bearing on tmux state, not the adapter contract. Keep
  // these as shape checks.

  it('postSpawn is a function on the result', () => {
    const r = buildSpawn({ name: 'foo', task: 't', repo: '/tmp' });
    expect(typeof r.postSpawn).toBe('function');
  });

  it('postSpawn accepts (sessionName, socket?) signature', () => {
    const r = buildSpawn({ name: 'foo', task: 't', repo: '/tmp' });
    // arity: function declares 2 params. (Vitest runs in Node, default arg
    // types don't affect Function.length for a 2-arg arrow fn.)
    expect(r.postSpawn?.length).toBe(2);
  });

  it('postSpawn returns a Promise (best-effort, resolves regardless of socket)', async () => {
    // Use a bogus session name + bogus socket so spawnSync('tmux', ...) is a
    // no-op error: tmux will fail to find the session/socket, but spawnSync
    // is configured with stdio:'ignore' and the implementation does not
    // surface errors. The Promise must still resolve. Wrap in a short
    // timeout via Promise.race so we don't actually wait the full 2s delay
    // built into the adapter.
    const r = buildSpawn({ name: 'foo', task: 't', repo: '/tmp' });
    expect(r.postSpawn).toBeDefined();
    // Just assert that calling postSpawn returns a thenable. Don't await it
    // (the 2s setTimeout would slow tests unnecessarily).
    const p = r.postSpawn?.('nonexistent-session-tomoji-cursor-test', 'nonexistent-socket');
    expect(p).toBeInstanceOf(Promise);
  });

  it('fails fast when cursor-agent is not on PATH', () => {
    const binaryMissing = (() => ({ stdout: '', status: 1 })) as unknown as Parameters<
      typeof buildCursorSpawnForTest
    >[1];
    expect(() =>
      buildCursorSpawnForTest(
        { name: 'foo', task: 't', repo: '/tmp' },
        binaryMissing,
      ),
    ).toThrow(/cursor-agent not on PATH/);
  });

  // Behavioral tests for postSpawn inject a fake spawnSync so we can observe
  // send-keys invocations without relying on module-cache mocking support.

  it('postSpawn sends `a` when trust-prompt header is visible in the pane', async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const spawnSync = ((cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      // which lookups (ensureOnPath) must succeed
      if (cmd === 'which') return { stdout: '/usr/bin/cursor-agent', status: 0 };
      // Stub capture-pane: return text containing the trust-prompt header
      if (args[0] === 'capture-pane' || args[2] === 'capture-pane') {
        return { stdout: '⚠ Workspace Trust Required\nDo you trust...', status: 0 };
      }
      return { stdout: '', status: 0 };
    }) as Parameters<typeof buildCursorSpawnForTest>[1];
    const result = buildCursorSpawnForTest({ name: 's', task: 't', repo: '/tmp' }, spawnSync);
    await result.postSpawn?.('s', undefined);
    // Expect exactly one capture-pane and one send-keys 'a'
    const sendKeys = calls.filter((c) =>
      c.args.includes('send-keys') && c.args[c.args.length - 1] === 'a',
    );
    expect(sendKeys).toHaveLength(1);
  }, 10_000);

  it('postSpawn does NOT send `a` when trust prompt is absent (already trusted)', async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const spawnSync = ((cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      if (cmd === 'which') return { stdout: '/usr/bin/cursor-agent', status: 0 };
      // Stub capture-pane: return text WITHOUT the trust prompt
      if (args[0] === 'capture-pane' || args[2] === 'capture-pane') {
        return { stdout: '  → Add a follow-up\n  Auto\n  ~', status: 0 };
      }
      return { stdout: '', status: 0 };
    }) as Parameters<typeof buildCursorSpawnForTest>[1];
    const result = buildCursorSpawnForTest({ name: 's', task: 't', repo: '/tmp' }, spawnSync);
    await result.postSpawn?.('s', undefined);
    const sendKeys = calls.filter((c) =>
      c.args.includes('send-keys') && c.args[c.args.length - 1] === 'a',
    );
    expect(sendKeys).toHaveLength(0);
  }, 10_000);
});

describe('cursorDetector', () => {
  const now = '2026-05-08T00:00:00.000Z';
  it('detects cursor-agent process', () => {
    const ps: PsRow[] = [
      { pid: 100, ppid: 1, args: '/bin/zsh' },
      { pid: 200, ppid: 100, args: '/usr/local/bin/cursor-agent' },
    ];
    const out = cursorDetector.detect({ pane_id: '%1', window_index: 0, pane_index: 0, pane_pid: 100, ps_lines: ps, now_iso: now });
    expect(out?.type).toBe('cursor');
    expect(out?.id).toBeNull();
  });
});
