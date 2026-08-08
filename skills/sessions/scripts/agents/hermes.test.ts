import { describe, expect, it } from 'vitest';
import { hermesAdapter, hermesDetector, looksLikeHermesProcess } from './hermes.js';
import type { PsRow } from './types.js';

describe('hermesAdapter.buildSpawn', () => {
  it('runs hermes with no extra args by default', () => {
    const r = hermesAdapter.buildSpawn({ name: 'x', task: 't', repo: '/tmp' });
    expect(r.cwd).toBe('/tmp');
    expect(r.cmd).toBe('hermes');
    expect(r.registryCmd).toBe('hermes');
  });

  it('forwards resume and rawArgs', () => {
    const r = hermesAdapter.buildSpawn({
      name: 'x',
      task: 't',
      repo: '/tmp',
      resume: 'thread-1',
      rawArgs: ['--model', 'fast'],
    });
    expect(r.cmd).toBe('hermes --resume thread-1 --model fast');
  });
});

describe('looksLikeHermesProcess', () => {
  it('matches the hermes binary directly', () => {
    expect(looksLikeHermesProcess('hermes')).toBe(true);
    expect(looksLikeHermesProcess('/opt/homebrew/bin/hermes chat')).toBe(true);
  });

  it('matches the python wrapper entrypoint', () => {
    expect(
      looksLikeHermesProcess(
        '/Users/example/.hermes/hermes-agent/venv/bin/python3 /Users/example/.hermes/hermes-agent/venv/bin/hermes',
      ),
    ).toBe(true);
  });

  it('does not match arbitrary commands mentioning hermes as data', () => {
    expect(looksLikeHermesProcess('rg hermes')).toBe(false);
    expect(looksLikeHermesProcess('node script.js hermes')).toBe(false);
  });
});

describe('hermesDetector', () => {
  const now = '2026-05-08T00:00:00.000Z';

  it('returns null when no hermes descendant exists', () => {
    const ps: PsRow[] = [
      { pid: 100, ppid: 1, args: '/bin/zsh' },
      { pid: 200, ppid: 100, args: 'rg hermes' },
    ];
    expect(
      hermesDetector.detect({
        pane_id: '%1',
        window_index: 0,
        pane_index: 0,
        pane_pid: 100,
        ps_lines: ps,
        now_iso: now,
      }),
    ).toBeNull();
  });

  it('detects the direct hermes binary', () => {
    const ps: PsRow[] = [
      { pid: 100, ppid: 1, args: '/bin/zsh' },
      { pid: 200, ppid: 100, args: 'hermes' },
    ];
    const out = hermesDetector.detect({
      pane_id: '%1',
      window_index: 0,
      pane_index: 0,
      pane_pid: 100,
      ps_lines: ps,
      now_iso: now,
    });
    expect(out?.type).toBe('hermes');
    expect(out?.id).toBeNull();
  });

  it('detects the python wrapper entrypoint', () => {
    const ps: PsRow[] = [
      { pid: 100, ppid: 1, args: '/bin/zsh' },
      {
        pid: 200,
        ppid: 100,
        args: '/Users/example/.hermes/hermes-agent/venv/bin/python3 /Users/example/.hermes/hermes-agent/venv/bin/hermes',
      },
    ];
    const out = hermesDetector.detect({
      pane_id: '%9',
      window_index: 1,
      pane_index: 2,
      pane_pid: 100,
      ps_lines: ps,
      now_iso: now,
    });
    expect(out).toMatchObject({
      pane_id: '%9',
      window_index: 1,
      pane_index: 2,
      type: 'hermes',
      id: null,
      cwd: null,
      detected_at: now,
    });
  });
});
