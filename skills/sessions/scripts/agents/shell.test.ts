import os from 'node:os';
import { describe, expect, it } from 'vitest';
import { shellAdapter } from './shell.js';

describe('shellAdapter', () => {
  it('uses provided repo as cwd', () => {
    const r = shellAdapter.buildSpawn({ name: 'x', task: 't', repo: '/tmp' });
    expect(r.cwd).toBe('/tmp');
  });
  it('falls back to home directory when no repo provided', () => {
    const r = shellAdapter.buildSpawn({ name: 'x', task: 't' });
    expect(r.cwd).toBe(os.homedir());
  });
  it('cmd is empty (default tmux shell)', () => {
    const r = shellAdapter.buildSpawn({ name: 'x', task: 't' });
    expect(r.cmd).toBe('');
  });
});
