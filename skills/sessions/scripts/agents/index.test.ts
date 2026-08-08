import { describe, expect, it } from 'vitest';
import { getAdapter, listAdapterNames, detectAgentInPane } from './index.js';
import type { PsRow } from './types.js';

describe('agent registry', () => {
  it('returns the claude adapter by name', () => {
    expect(getAdapter('claude')?.name).toBe('claude');
  });
  it('returns the shell adapter by name', () => {
    expect(getAdapter('shell')?.name).toBe('shell');
  });
  it('returns the codex adapter by name', () => {
    expect(getAdapter('codex')?.name).toBe('codex');
  });
  it('returns the openclaw adapter by name', () => {
    expect(getAdapter('openclaw')?.name).toBe('openclaw');
  });
  it('returns the hermes adapter by name', () => {
    expect(getAdapter('hermes')?.name).toBe('hermes');
  });
  it('returns the cursor adapter by name', () => {
    expect(getAdapter('cursor')?.name).toBe('cursor');
  });
  it('returns null for unknown agents', () => {
    expect(getAdapter('nope')).toBeNull();
  });
  it('lists all six adapter names', () => {
    const names = listAdapterNames();
    expect(names).toContain('shell');
    expect(names).toContain('claude');
    expect(names).toContain('codex');
    expect(names).toContain('hermes');
    expect(names).toContain('openclaw');
    expect(names).toContain('cursor');
    expect(names.length).toBe(6);
  });
});

describe('detectAgentInPane', () => {
  const now = '2026-05-08T00:00:00.000Z';
  const base = { pane_id: '%1', window_index: 0, pane_index: 0, now_iso: now };

  it('claude wins over codex when claude is in the descendant tree', () => {
    const ps: PsRow[] = [
      { pid: 100, ppid: 1, args: '/bin/zsh' },
      { pid: 200, ppid: 100, args: 'claude --resume foo' },
    ];
    const out = detectAgentInPane({ ...base, pane_pid: 100, ps_lines: ps });
    expect(out?.type).toBe('claude');
  });

  it('detects hermes in the descendant tree', () => {
    const ps: PsRow[] = [
      { pid: 100, ppid: 1, args: '/bin/zsh' },
      { pid: 200, ppid: 100, args: '/Users/example/.hermes/hermes-agent/venv/bin/python3 /Users/example/.hermes/hermes-agent/venv/bin/hermes' },
    ];
    const out = detectAgentInPane({ ...base, pane_pid: 100, ps_lines: ps });
    expect(out?.type).toBe('hermes');
  });

  it('returns null for plain shell pane', () => {
    const ps: PsRow[] = [{ pid: 100, ppid: 1, args: '/bin/zsh' }];
    const out = detectAgentInPane({ ...base, pane_pid: 100, ps_lines: ps });
    expect(out).toBeNull();
  });
});
