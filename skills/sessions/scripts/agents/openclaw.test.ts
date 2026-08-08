import { describe, expect, it } from 'vitest';
import {
  buildOpenClawSpawnForTest,
  openclawAdapter,
  openclawDetector,
} from './openclaw.js';
import type { PsRow } from './types.js';

const binaryAvailable = ((cmd: string) => {
  if (cmd === 'which') return { stdout: '/usr/bin/openclaw', status: 0 };
  return { stdout: '', status: 0 };
}) as Parameters<typeof buildOpenClawSpawnForTest>[1];

function buildSpawn(opts: Parameters<typeof openclawAdapter.buildSpawn>[0]) {
  return buildOpenClawSpawnForTest(opts, binaryAvailable);
}

describe('openclawAdapter', () => {
  it('spawns the local-TUI entry point (name is carried by the tmux session, not the cmd)', () => {
    const r = buildSpawn({ name: 'roadmap', task: 't', repo: '/tmp' });
    expect(r.cmd).toBe('openclaw tui --local');
  });
  it('forwards extra rawArgs after the tui --local entry point', () => {
    const r = buildSpawn({
      name: 'roadmap', task: 't', repo: '/tmp', rawArgs: ['--verbose'],
    });
    expect(r.cmd).toBe('openclaw tui --local --verbose');
  });
  it('forwards --debug rawArgs after the tui --local entry point', () => {
    const r = buildSpawn({
      name: 'roadmap', task: 't', repo: '/tmp', rawArgs: ['--debug'],
    });
    expect(r.cmd).toBe('openclaw tui --local --debug');
  });
  it('honors provided repo as the spawn cwd', () => {
    const r = buildSpawn({ name: 'roadmap', task: 't', repo: '/srv/p' });
    expect(r.cwd).toBe('/srv/p');
  });
  it('treats --resume as a no-op when it matches the session name', () => {
    const r1 = buildSpawn({ name: 'roadmap', task: 't', resume: 'roadmap' });
    const r2 = buildSpawn({ name: 'roadmap', task: 't' });
    expect(r1.cmd).toBe(r2.cmd);
  });
  it('rejects --resume with a different name (the name IS the resume key)', () => {
    expect(() =>
      buildSpawn({ name: 'one', task: 't', resume: 'two' }),
    ).toThrow(/name/i);
  });

  it('fails fast when openclaw is not on PATH', () => {
    const binaryMissing = (() => ({ stdout: '', status: 1 })) as unknown as Parameters<
      typeof buildOpenClawSpawnForTest
    >[1];
    expect(() =>
      buildOpenClawSpawnForTest(
        { name: 'roadmap', task: 't', repo: '/tmp' },
        binaryMissing,
      ),
    ).toThrow(/openclaw not on PATH/);
  });
});

describe('openclawDetector', () => {
  const now = '2026-05-08T00:00:00.000Z';
  it('returns null when no openclaw descendant', () => {
    const ps: PsRow[] = [{ pid: 100, ppid: 1, args: '/bin/zsh' }];
    expect(openclawDetector.detect({ pane_id: '%1', window_index: 0, pane_index: 0, pane_pid: 100, ps_lines: ps, now_iso: now })).toBeNull();
  });
  it('extracts the local resume name from openclaw tui --local <name>', () => {
    const ps: PsRow[] = [
      { pid: 100, ppid: 1, args: '/bin/zsh' },
      { pid: 200, ppid: 100, args: 'openclaw tui --local main-3' },
    ];
    const out = openclawDetector.detect({ pane_id: '%1', window_index: 0, pane_index: 0, pane_pid: 100, ps_lines: ps, now_iso: now });
    expect(out?.type).toBe('openclaw');
    expect(out?.id).toBe('main-3');
  });
});
