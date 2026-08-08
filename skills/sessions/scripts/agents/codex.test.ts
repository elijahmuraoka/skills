import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { codexAdapter, codexDetector, locateCodexSession } from './codex.js';
import type { PsRow } from './types.js';

describe('codexAdapter.buildSpawn', () => {
  it('runs codex with no extra args by default', () => {
    const r = codexAdapter.buildSpawn({ name: 'x', task: 't', repo: '/tmp' });
    expect(r.cmd).toBe('codex');
  });
  it('forwards rawArgs', () => {
    const r = codexAdapter.buildSpawn({ name: 'x', task: 't', repo: '/tmp', rawArgs: ['--auto'] });
    expect(r.cmd).toContain('--auto');
  });
  it('appends `resume <name>` when --resume is set', () => {
    const r = codexAdapter.buildSpawn({ name: 'x', task: 't', repo: '/tmp', resume: 'my-thread' });
    expect(r.cmd).toContain('codex resume my-thread');
  });
  it('uses repo as cwd when no resume', () => {
    const r = codexAdapter.buildSpawn({ name: 'x', task: 't', repo: '/srv/p' });
    expect(r.cwd).toBe('/srv/p');
  });
});

describe('locateCodexSession', () => {
  let tmpHome: string;
  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tomoji-codex-loc-'));
    fs.mkdirSync(path.join(tmpHome, '.codex/sessions/2026'), { recursive: true });
  });
  afterEach(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  it('returns null when index is missing', () => {
    expect(locateCodexSession('nope', tmpHome)).toBeNull();
  });

  it('returns null when no thread_name matches', () => {
    fs.writeFileSync(
      path.join(tmpHome, '.codex/session_index.jsonl'),
      JSON.stringify({ id: 'abc', thread_name: 'other', updated_at: '2026-01-01T00:00:00Z' }) + '\n',
    );
    expect(locateCodexSession('nope', tmpHome)).toBeNull();
  });

  it('finds cwd from the session_meta line of the matching session file', () => {
    fs.writeFileSync(
      path.join(tmpHome, '.codex/session_index.jsonl'),
      JSON.stringify({ id: 'abc-123', thread_name: 'my-thread', updated_at: '2026-04-01T00:00:00Z' }) + '\n',
    );
    fs.writeFileSync(
      path.join(tmpHome, '.codex/sessions/2026/abc-123.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: { cwd: '/work/project' } }) + '\n' +
        JSON.stringify({ type: 'response_item', payload: { text: 'hi' } }) + '\n',
    );
    expect(locateCodexSession('my-thread', tmpHome)).toEqual({
      cwd: '/work/project',
      id: 'abc-123',
      file: path.join(tmpHome, '.codex/sessions/2026/abc-123.jsonl'),
    });
  });

  it('picks the most recent matching session when there are duplicates', () => {
    const indexPath = path.join(tmpHome, '.codex/session_index.jsonl');
    fs.writeFileSync(
      indexPath,
      [
        JSON.stringify({ id: 'old', thread_name: 'dupe', updated_at: '2026-01-01T00:00:00Z' }),
        JSON.stringify({ id: 'new', thread_name: 'dupe', updated_at: '2026-04-01T00:00:00Z' }),
      ].join('\n') + '\n',
    );
    fs.writeFileSync(
      path.join(tmpHome, '.codex/sessions/2026/new.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: { cwd: '/newest' } }) + '\n',
    );
    fs.writeFileSync(
      path.join(tmpHome, '.codex/sessions/2026/old.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: { cwd: '/oldest' } }) + '\n',
    );
    expect(locateCodexSession('dupe', tmpHome)?.cwd).toBe('/newest');
  });

  it('skips unparseable index entries', () => {
    const indexPath = path.join(tmpHome, '.codex/session_index.jsonl');
    fs.writeFileSync(
      indexPath,
      'not json {{{\n' +
        JSON.stringify({ id: 'good', thread_name: 'target', updated_at: '2026-04-01T00:00:00Z' }) + '\n',
    );
    fs.writeFileSync(
      path.join(tmpHome, '.codex/sessions/2026/good.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: { cwd: '/parsed' } }) + '\n',
    );
    expect(locateCodexSession('target', tmpHome)?.cwd).toBe('/parsed');
  });
});

describe('codexAdapter.buildSpawn with resume + auto-locate', () => {
  let tmpHome: string;
  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tomoji-codex-spawn-'));
    fs.mkdirSync(path.join(tmpHome, '.codex/sessions/2026'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.codex/session_index.jsonl'),
      JSON.stringify({ id: 'abc-123', thread_name: 'fix-bug', updated_at: '2026-04-01T00:00:00Z' }) + '\n',
    );
    fs.writeFileSync(
      path.join(tmpHome, '.codex/sessions/2026/abc-123.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: { cwd: '/work/p' } }) + '\n',
    );
  });
  afterEach(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  it('overrides cwd with the resumed session\'s cwd when --resume is set', () => {
    const r = codexAdapter.buildSpawn({
      name: 'x', task: 't', resume: 'fix-bug', repo: '/some/other/repo',
    }, tmpHome);
    expect(r.cwd).toBe('/work/p');
    expect(r.cmd).toContain('codex resume fix-bug');
  });

  it('falls back to provided repo when resume target not found', () => {
    const r = codexAdapter.buildSpawn({
      name: 'x', task: 't', resume: 'nonexistent', repo: '/some/repo',
    }, tmpHome);
    expect(r.cwd).toBe('/some/repo');
  });
});

describe('codexDetector', () => {
  const now = '2026-05-08T00:00:00.000Z';
  it('detects node-wrapped codex binary', () => {
    const ps: PsRow[] = [
      { pid: 100, ppid: 1, args: '/bin/zsh' },
      { pid: 200, ppid: 100, args: 'node /opt/homebrew/bin/codex' },
    ];
    const out = codexDetector.detect({ pane_id: '%1', window_index: 0, pane_index: 0, pane_pid: 100, ps_lines: ps, now_iso: now });
    expect(out?.type).toBe('codex');
    expect(out?.id).toBeNull();
  });
});
