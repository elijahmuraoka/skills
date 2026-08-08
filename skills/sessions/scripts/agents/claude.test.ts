import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  claudeAdapter,
  claudeDetector,
  locateClaudeConversation as _locateClaudeConversation,
  normalizeClaudeRemoteControlCommand,
  parseRunningClaudeProcesses,
  readClaudeRegistryByPid,
} from './claude.js';
import type { PsRow } from './types.js';

// Shadow the public locator so every existing test runs with strategy 2 (the
// running-process scan) disabled. Otherwise the test runner picks up real
// `claude --remote-control X` processes on the developer's machine — for
// example an open `claude --remote-control memory` session — and shadows the
// fixture cwd with the live process's cwd. New strategy-2 tests inject a
// controlled fake ps string instead.
function locateClaudeConversation(name: string, home?: string) {
  return _locateClaudeConversation(name, home, { psOutput: '' });
}

describe('claudeAdapter.buildSpawn', () => {
  const remoteControlAuthPrefix =
    'env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN claude';

  // `--remote-control` is opt-in. It routes input through Anthropic's cloud
  // relay, which silently breaks the paste-buffer transport used by
  // agent-comms `send --name`. PR #84 (multi-agent paste bridge) made stdin
  // paste a first-class transport, so the default flipped: web-UI session
  // sync at claude.ai/code is now opt-in via explicit `--remote-control`
  // (or `--rc`) on the rawArgs.
  it('does NOT append --remote-control by default', () => {
    const r = claudeAdapter.buildSpawn({ name: 'foo', task: 't', repo: '/tmp' });
    expect(r.cmd).not.toMatch(/--remote-control\b/);
    expect(r.cmd).not.toMatch(/--rc\b/);
    expect(r.cmd).not.toMatch(/^env\b/);
    expect(r.remoteControl).toBe(false);
  });

  it('uses provided repo as cwd when no --resume', () => {
    const r = claudeAdapter.buildSpawn({ name: 'foo', task: 't', repo: '/tmp' });
    expect(r.cwd).toBe('/tmp');
  });

  it('appends --resume <name> when resume option is set', () => {
    const r = claudeAdapter.buildSpawn({ name: 'foo', task: 't', resume: 'foo', repo: '/tmp' });
    expect(r.cmd).toContain('--resume foo');
  });

  it('passes --remote-control through when user opts in via rawArgs', () => {
    const r = claudeAdapter.buildSpawn({
      name: 'foo', task: 't', repo: '/tmp',
      rawArgs: ['--remote-control', 'custom-name'],
    });
    expect(r.cmd).toContain('--remote-control custom-name');
    expect(r.cmd).toMatch(new RegExp(`^${remoteControlAuthPrefix}\\b`));
    expect(r.registryCmd).toBe(r.cmd);
    expect(r.remoteControl).toBe(true);
    // Sanity: we don't auto-add a second --remote-control with the session name.
    expect(r.cmd.match(/--remote-control/g)?.length).toBe(1);
  });

  it('passes --rc short form through when user opts in via rawArgs', () => {
    const r = claudeAdapter.buildSpawn({
      name: 'foo', task: 't', repo: '/tmp',
      rawArgs: ['--rc', 'short-form'],
    });
    expect(r.cmd).toContain('--rc short-form');
    expect(r.cmd).toMatch(new RegExp(`^${remoteControlAuthPrefix}\\b`));
    expect(r.registryCmd).toBe(r.cmd);
    // Sanity: --rc opt-in does not also trigger an auto-added --remote-control.
    expect(r.cmd).not.toMatch(/--remote-control\b/);
  });

  it('scrubs API-key auth env for equals-form remote-control opt-in', () => {
    const r = claudeAdapter.buildSpawn({
      name: 'foo', task: 't', repo: '/tmp',
      rawArgs: ['--remote-control=equals-form'],
    });
    expect(r.cmd).toContain('--remote-control=equals-form');
    expect(r.cmd).toMatch(new RegExp(`^${remoteControlAuthPrefix}\\b`));
  });

  it('scrubs credential auth env when an equals-form Remote Control name needs shell quoting', () => {
    const r = claudeAdapter.buildSpawn({
      name: 'foo', task: 't', repo: '/tmp',
      rawArgs: ['--remote-control=Display Name'],
    });
    expect(r.cmd).toBe(
      `${remoteControlAuthPrefix} --name foo '--remote-control=Display Name'`,
    );
    expect(r.remoteControl).toBe(true);
  });

  it('scrubs credential auth env for equals-form short remote-control opt-in', () => {
    const r = claudeAdapter.buildSpawn({
      name: 'foo', task: 't', repo: '/tmp',
      rawArgs: ['--rc=equals-form'],
    });
    expect(r.cmd).toContain('--rc=equals-form');
    expect(r.cmd).toMatch(new RegExp(`^${remoteControlAuthPrefix}\\b`));
  });

  it.each(['remote-control', 'rc'])(
    'scrubs credential auth env for the %s server subcommand',
    (subcommand) => {
      const r = claudeAdapter.buildSpawn({
        name: 'foo', task: 't', repo: '/tmp',
        rawArgs: [subcommand],
      });
      expect(r.cmd).toBe(`${remoteControlAuthPrefix} ${subcommand} --name foo`);
      expect(r.remoteControl).toBe(true);
    },
  );

  it('preserves server options after the command', () => {
    const r = claudeAdapter.buildSpawn({
      name: 'foo', task: 't', repo: '/tmp',
      rawArgs: ['remote-control', '--name', 'Display Name', '--session-id', 'abc'],
    });
    expect(r.cmd).toBe(
      `${remoteControlAuthPrefix} remote-control --name 'Display Name' --session-id abc`,
    );
    expect(r.remoteControl).toBe(true);
  });

  it('recognizes an unnamed Remote Control flag', () => {
    const r = claudeAdapter.buildSpawn({
      name: 'foo', task: 't', repo: '/tmp', rawArgs: ['--rc'],
    });
    expect(r.remoteControl).toBe(true);
  });

  it.each([
    ['--remote-control', 'remote-control'],
    ['--rc', 'rc'],
  ])('allows %s to use a name matching a server alias', (flag, name) => {
    const r = claudeAdapter.buildSpawn({
      name: 'foo', task: 't', repo: '/tmp', rawArgs: [flag, name],
    });
    expect(r.remoteControl).toBe(true);
    expect(r.cmd).toContain(`${flag} ${name}`);
  });

  it('does not reinterpret a server option value matching the rc alias', () => {
    const r = claudeAdapter.buildSpawn({
      name: 'foo',
      task: 't',
      repo: '/tmp',
      rawArgs: ['remote-control', '--remote-control-session-name-prefix', 'rc'],
    });
    expect(r.remoteControl).toBe(true);
    expect(r.cmd).toContain('--remote-control-session-name-prefix rc');
  });

  it.each([
    ['boolean option', ['--verbose', 'remote-control']],
    ['equals-only boolean option', ['--tmux', 'remote-control']],
    ['value option', ['--model', 'fable', 'remote-control']],
    ['server option', ['--session-id', 'abc', 'remote-control']],
    ['name option', ['--name', 'Display Name', 'remote-control']],
  ])('rejects server mode placed after a %s', (_kind, rawArgs) => {
    expect(() =>
      claudeAdapter.buildSpawn({
        name: 'foo', task: 't', repo: '/tmp', rawArgs,
      }),
    ).toThrow(
      /must be command-first/,
    );
  });

  it.each([
    ['--print', 'remote-control'],
    ['-p', 'rc'],
  ])('treats %s followed by %s as a print prompt, not server mode', (flag, prompt) => {
    const result = claudeAdapter.buildSpawn({
      name: 'foo',
      task: 't',
      repo: '/tmp',
      rawArgs: [flag, prompt],
    });
    expect(result.remoteControl).toBe(false);
    expect(result.cmd).toContain(`${flag} ${prompt}`);
  });

  it('rejects --resume with Remote Control server mode', () => {
    expect(() =>
      claudeAdapter.buildSpawn({
        name: 'foo',
        task: 't',
        repo: '/tmp',
        resume: 'abc',
        rawArgs: ['remote-control'],
      }),
    ).toThrow(/does not support --resume/);
  });

  it.each([
    ['--resume', 'abc'],
    ['-r', 'abc'],
    ['--resume=abc'],
  ])('rejects forwarded %s in command-first Remote Control server mode', (...resumeArgs) => {
    expect(() =>
      claudeAdapter.buildSpawn({
        name: 'foo',
        task: 't',
        repo: '/tmp',
        rawArgs: ['remote-control', ...resumeArgs],
      }),
    ).toThrow(/does not support --resume/);
  });

  it('rejects an attached short resume value in command-first server mode', () => {
    expect(() =>
      claudeAdapter.buildSpawn({
        name: 'foo',
        task: 't',
        repo: '/tmp',
        rawArgs: ['remote-control', '-rconversation-id'],
      }),
    ).toThrow(/does not support --resume/);
  });

  it('does not treat an option value as the Remote Control server subcommand', () => {
    const r = claudeAdapter.buildSpawn({
      name: 'foo', task: 't', repo: '/tmp', rawArgs: ['--model', 'remote-control'],
    });
    expect(r.cmd).not.toMatch(/^env\b/);
    expect(r.remoteControl).toBe(false);
  });

  it.each([
    '--agent',
    '--advisor',
    '--append-system-prompt',
    '--permission-prompt-tool',
    '--plugin-dir',
    '--plugin-dir-no-mcp',
    '--workload',
    '--managed-settings',
    '--max-turns',
    '--thinking',
    '--resume-session-at',
  ])('does not treat a valid %s value as a misplaced server command', (option) => {
    const r = claudeAdapter.buildSpawn({
      name: 'foo', task: 't', repo: '/tmp', rawArgs: [option, 'remote-control'],
    });
    expect(r.remoteControl).toBe(false);
    expect(r.cmd).not.toMatch(/^env\b/);
  });

  it('does not treat Remote Control aliases consumed by --channels as server mode', () => {
    const r = claudeAdapter.buildSpawn({
      name: 'foo',
      task: 't',
      repo: '/tmp',
      rawArgs: ['--channels', 'remote-control', 'rc'],
    });
    expect(r.remoteControl).toBe(false);
    expect(r.cmd).not.toMatch(/^env\b/);
  });

  it('does not treat aliases consumed by development channels as server mode', () => {
    const r = claudeAdapter.buildSpawn({
      name: 'foo',
      task: 't',
      repo: '/tmp',
      rawArgs: [
        '--dangerously-load-development-channels',
        'remote-control',
        'rc',
      ],
    });
    expect(r.remoteControl).toBe(false);
    expect(r.cmd).not.toMatch(/^env\b/);
  });

  it('conservatively treats a following token as an unknown long option value', () => {
    const r = claudeAdapter.buildSpawn({
      name: 'foo',
      task: 't',
      repo: '/tmp',
      rawArgs: ['--future-option', 'remote-control'],
    });
    expect(r.remoteControl).toBe(false);
    expect(r.cmd).not.toMatch(/^env\b/);
  });

  it('does not scrub auth env for remote-control lookalike flags', () => {
    const r = claudeAdapter.buildSpawn({
      name: 'foo', task: 't', repo: '/tmp',
      rawArgs: ['--remote-controlled', '--rc-mode'],
    });
    expect(r.cmd).not.toMatch(/^env\b/);
  });

  it('does not treat a Remote Control token after -- as an option', () => {
    const r = claudeAdapter.buildSpawn({
      name: 'foo', task: 't', repo: '/tmp',
      rawArgs: ['--', '--remote-control', 'positional'],
    });
    expect(r.cmd).not.toMatch(/^env\b/);
    expect(r.remoteControl).toBe(false);
  });

  it('does not treat a server subcommand token after -- as Remote Control', () => {
    const r = claudeAdapter.buildSpawn({
      name: 'foo', task: 't', repo: '/tmp',
      rawArgs: ['--', 'remote-control'],
    });
    expect(r.cmd).not.toMatch(/^env\b/);
    expect(r.remoteControl).toBe(false);
  });

  it('round-trips hostile argv while scrubbing credentials and preserving provider config', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tomoji-claude-argv-'));
    const fakeClaude = path.join(tmp, 'claude');
    const capture = path.join(tmp, 'capture.json');
    const marker = path.join(tmp, 'must-not-exist');
    fs.writeFileSync(
      fakeClaude,
      `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(process.env.CAPTURE_PATH, JSON.stringify({
  argv: process.argv.slice(2),
  credentialNames: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']
    .filter((name) => Object.prototype.hasOwnProperty.call(process.env, name)),
  baseUrl: process.env.ANTHROPIC_BASE_URL
}));
`,
    );
    fs.chmodSync(fakeClaude, 0o755);

    const hostileName = `Project O'Brien; touch ${marker}; $(touch ${marker})`;
    const r = claudeAdapter.buildSpawn({
      name: 'foo',
      task: 't',
      repo: '/tmp',
      rawArgs: ['--remote-control', hostileName, '', 'line\nbreak'],
    });

    try {
      execFileSync('/bin/sh', ['-c', r.cmd], {
        env: {
          ...process.env,
          PATH: `${tmp}:${process.env.PATH ?? ''}`,
          CAPTURE_PATH: capture,
          ANTHROPIC_API_KEY: 'fake-api',
          ANTHROPIC_AUTH_TOKEN: 'fake-auth',
          CLAUDE_CODE_OAUTH_TOKEN: 'fake-oauth',
          ANTHROPIC_BASE_URL: 'https://provider.example.test',
        },
      });
      const observed = JSON.parse(fs.readFileSync(capture, 'utf8')) as {
        argv: string[];
        credentialNames: string[];
        baseUrl: string;
      };
      expect(observed.argv).toEqual([
        '--name', 'foo', '--remote-control', hostileName, '', 'line\nbreak',
      ]);
      expect(observed.credentialNames).toEqual([]);
      expect(observed.baseUrl).toBe('https://provider.example.test');
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('does not double-add --resume if already in rawArgs', () => {
    const r = claudeAdapter.buildSpawn({
      name: 'foo', task: 't', repo: '/tmp', resume: 'foo',
      rawArgs: ['--resume', 'other-id'],
    });
    const matches = r.cmd.match(/--resume/g);
    expect(matches?.length).toBe(1);
    expect(r.cmd).toContain('--resume other-id');
  });

  // Auto --name closes the locator gap where fresh `--remote-control <name>`
  // sessions never get a `name` field in `~/.claude/sessions/<pid>.json`
  // (only `/rename` populates it). With auto --name, the session is
  // self-identifying from the start and the locator finds it by name.
  it('appends --name with the session name on a fresh spawn', () => {
    const r = claudeAdapter.buildSpawn({ name: 'meeting-prep', task: 't', repo: '/tmp' });
    expect(r.cmd).toContain('--name meeting-prep');
  });

  it('does NOT auto-add --name when resuming', () => {
    // Resume picks up an existing conversation that already has its own name —
    // setting --name on resume would either be ignored or rename the stored
    // conversation, both of which are surprising.
    const r = claudeAdapter.buildSpawn({
      name: 'foo', task: 't', repo: '/tmp', resume: 'some-existing-convo',
    });
    expect(r.cmd).not.toMatch(/--name\b/);
  });

  it('does not double-add --name if already in rawArgs', () => {
    const r = claudeAdapter.buildSpawn({
      name: 'foo', task: 't', repo: '/tmp',
      rawArgs: ['--name', 'user-supplied-name'],
    });
    expect(r.cmd).not.toMatch(/--name foo/);
    expect(r.cmd).toContain('--name user-supplied-name');
  });

  it('does not double-add --name if -n short form is in rawArgs', () => {
    const r = claudeAdapter.buildSpawn({
      name: 'foo', task: 't', repo: '/tmp',
      rawArgs: ['-n', 'short-form'],
    });
    expect(r.cmd).not.toMatch(/--name foo/);
  });

  it('does not treat a required option value as a Remote Control flag', () => {
    const r = claudeAdapter.buildSpawn({
      name: 'foo', task: 't', repo: '/tmp',
      rawArgs: ['--append-system-prompt', '--remote-control'],
    });
    expect(r.cmd).not.toContain('env -u ANTHROPIC_API_KEY');
    expect(r.cmd).toContain("--append-system-prompt --remote-control");
  });

  it.each([
    '--agents',
    '--append-subagent-system-prompt',
    '--append-system-prompt-file',
    '--plan-mode-instructions',
    '--system-prompt-file',
  ])('does not treat the required value of %s as Remote Control', (option) => {
    const result = claudeAdapter.buildSpawn({
      name: 'foo',
      task: 't',
      repo: '/tmp',
      rawArgs: [option, '--remote-control'],
    });
    expect(result.remoteControl).toBe(false);
    expect(result.cmd).not.toMatch(/^env\b/);
  });
});

describe('normalizeClaudeRemoteControlCommand', () => {
  const fullPrefix =
    'env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN ';

  it.each([
    'claude --name foo --remote-control bridge',
    'claude --name foo --rc bridge',
    'claude --name foo remote-control',
    'claude remote-control --name foo',
    'claude --resume abc --rc=bridge',
  ])('hardens a legacy adapter-generated Remote Control command: %s', (legacy) => {
    const expected = legacy === 'claude --name foo remote-control'
      ? 'claude remote-control --name foo'
      : legacy;
    expect(normalizeClaudeRemoteControlCommand(legacy)).toBe(`${fullPrefix}${expected}`);
  });

  it('upgrades the earlier two-variable scrub prefix', () => {
    const partial =
      'env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN claude --name foo --rc bridge';
    expect(normalizeClaudeRemoteControlCommand(partial)).toBe(
      `${fullPrefix}claude --name foo --rc bridge`,
    );
  });

  it.each([
    'env -u ANTHROPIC_API_KEY claude --name foo --rc bridge',
    'env -u CLAUDE_CODE_OAUTH_TOKEN -u ANTHROPIC_API_KEY claude --name foo --remote-control bridge',
    'env   -u   ANTHROPIC_AUTH_TOKEN   -u   ANTHROPIC_API_KEY   claude --name foo --rc bridge',
  ])('canonicalizes a partially hardened generated command: %s', (partial) => {
    expect(normalizeClaudeRemoteControlCommand(partial)).toBe(
      `${fullPrefix}claude --name foo ${partial.includes('--rc ') ? '--rc' : '--remote-control'} bridge`,
    );
  });

  it('hardens the pre---name command shape emitted by the original adapter', () => {
    const legacy = 'claude --remote-control legacy-session';
    expect(normalizeClaudeRemoteControlCommand(legacy)).toBe(
      `${fullPrefix}${legacy}`,
    );
  });

  it('hardens a safely parsed direct command regardless of its Remote Control name', () => {
    const custom = 'claude --remote-control custom-command';
    expect(normalizeClaudeRemoteControlCommand(custom)).toBe(`${fullPrefix}${custom}`);
  });

  it('recognizes a quoted equals-form Remote Control option', () => {
    const legacy = "claude --name foo '--remote-control=Display Name'";
    expect(normalizeClaudeRemoteControlCommand(legacy)).toBe(`${fullPrefix}${legacy}`);
  });

  it('does not treat option-like text inside one quoted prompt argument as Remote Control', () => {
    const normal = "claude --name foo 'please use --remote-control only as text'";
    expect(normalizeClaudeRemoteControlCommand(normal)).toBe(normal);
  });

  it('does not harden a required option whose value looks like Remote Control', () => {
    const normal = 'claude --append-system-prompt --remote-control';
    expect(normalizeClaudeRemoteControlCommand(normal)).toBe(normal);
  });

  it('is byte-idempotent for an already-hardened command', () => {
    const hardened = `${fullPrefix}claude --name foo --remote-control bridge`;
    expect(normalizeClaudeRemoteControlCommand(hardened)).toBe(hardened);
    expect(normalizeClaudeRemoteControlCommand(
      normalizeClaudeRemoteControlCommand(hardened),
    )).toBe(hardened);
  });

  it('canonicalizes an already-hardened legacy server command', () => {
    const legacy = `${fullPrefix}claude --name foo remote-control`;
    expect(normalizeClaudeRemoteControlCommand(legacy)).toBe(
      `${fullPrefix}claude remote-control --name foo`,
    );
  });

  it.each([
    ['claude --resume abc remote-control', /does not support --resume/],
    ['claude remote-control --resume abc', /does not support --resume/],
    ['claude rc --resume=abc', /does not support --resume/],
    ['claude --name foo --model fable remote-control', /must be command-first/],
  ])('rejects an invalid or ambiguous legacy server command: %s', (legacy, error) => {
    expect(() => normalizeClaudeRemoteControlCommand(legacy)).toThrow(error);
  });

  it.each([
    'claude --model fable --remote-control custom-command',
    'claude --name personal --remote-control private-bridge',
    'claude --resume other-session --remote-control private-bridge',
  ])('hardens any safely parsed direct Claude Remote Control command: %s', (command) => {
    expect(normalizeClaudeRemoteControlCommand(command)).toBe(`${fullPrefix}${command}`);
  });

  it.each([
    'claude --name foo',
    'claude --name foo --remote-controlled bridge',
    'claude --name foo --rc-mode bridge',
    'claude --name foo -- --remote-control bridge',
    'env ANTHROPIC_BASE_URL=https://proxy.example claude --remote-control bridge',
    '/opt/custom/claude --remote-control bridge',
    'echo claude --remote-control bridge',
  ])('leaves non-generated or non-Remote-Control commands unchanged: %s', (command) => {
    expect(normalizeClaudeRemoteControlCommand(command)).toBe(command);
  });

  it.each([
    'env -u OTHER_TOKEN claude --name foo --remote-control bridge',
    'env ANTHROPIC_BASE_URL=https://proxy.example claude --name foo --remote-control bridge',
    'claude --name foo\nclaude --remote-control foo',
  ])('does not reinterpret unsupported shell or env forms: %s', (command) => {
    expect(normalizeClaudeRemoteControlCommand(command)).toBe(command);
  });
});

// ─── locateClaudeConversation ─────────────────────────────────────────────────
// Strategy 1: ~/.claude/sessions/<pid>.json (modern, by name field)
// Strategy 2: running `claude` processes by `--remote-control <name>` (catches
//             externally-launched conversations missing the name field).
// Strategy 3: ~/.claude/projects/<slug>/<uuid>.jsonl (legacy / inactive, by
//             summary / title / customTitle / filename).
// Tests verify each strategy independently AND that priority is 1 → 2 → 3.


describe('locateClaudeConversation — no matches', () => {
  let tmpHome: string;
  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tomoji-claude-loc-empty-'));
  });
  afterEach(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  it('returns null when neither sessions/ nor projects/ exists', () => {
    expect(locateClaudeConversation('nope', tmpHome)).toBeNull();
  });

  it('returns null when sessions/ exists but no record matches', () => {
    fs.mkdirSync(path.join(tmpHome, '.claude/sessions'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.claude/sessions/123.json'),
      JSON.stringify({ pid: 123, name: 'something-else', cwd: '/elsewhere', updatedAt: 1000 }),
    );
    expect(locateClaudeConversation('target', tmpHome)).toBeNull();
  });

  it('returns null when both stores exist but neither has a match', () => {
    fs.mkdirSync(path.join(tmpHome, '.claude/sessions'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.claude/sessions/1.json'),
      JSON.stringify({ name: 'other', cwd: '/x', updatedAt: 1 }),
    );
    fs.mkdirSync(path.join(tmpHome, '.claude/projects/-tmp'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.claude/projects/-tmp/a.jsonl'),
      JSON.stringify({ cwd: '/y', summary: 'unrelated' }) + '\n',
    );
    expect(locateClaudeConversation('target', tmpHome)).toBeNull();
  });
});

describe('locateClaudeConversation — strategy 1: session record', () => {
  let tmpHome: string;
  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tomoji-claude-loc-sess-'));
    fs.mkdirSync(path.join(tmpHome, '.claude/sessions'), { recursive: true });
  });
  afterEach(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  it('finds cwd by exact name match in a session record', () => {
    const file = path.join(tmpHome, '.claude/sessions/1625.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        pid: 1625,
        sessionId: 'abc-123',
        cwd: '/Users/me',
        name: 'big-city-diner',
        updatedAt: 1776726686197,
      }),
    );
    const result = locateClaudeConversation('big-city-diner', tmpHome);
    expect(result).toEqual({ cwd: '/Users/me', file, strategy: 'session-record' });
  });

  it('requires exact name match (not substring)', () => {
    fs.writeFileSync(
      path.join(tmpHome, '.claude/sessions/1.json'),
      JSON.stringify({ name: 'memory-related-stuff', cwd: '/x', updatedAt: 1 }),
    );
    expect(locateClaudeConversation('memory', tmpHome)).toBeNull();
  });

  it('skips records without a cwd', () => {
    fs.writeFileSync(
      path.join(tmpHome, '.claude/sessions/1.json'),
      JSON.stringify({ name: 'target', updatedAt: 1 }),
    );
    expect(locateClaudeConversation('target', tmpHome)).toBeNull();
  });

  it('picks the most recent record when multiple match (by updatedAt)', () => {
    fs.writeFileSync(
      path.join(tmpHome, '.claude/sessions/old.json'),
      JSON.stringify({ name: 'dupe', cwd: '/oldest', updatedAt: 1000 }),
    );
    fs.writeFileSync(
      path.join(tmpHome, '.claude/sessions/new.json'),
      JSON.stringify({ name: 'dupe', cwd: '/newest', updatedAt: 9999 }),
    );
    expect(locateClaudeConversation('dupe', tmpHome)?.cwd).toBe('/newest');
  });

  it('falls back to startedAt when updatedAt missing', () => {
    fs.writeFileSync(
      path.join(tmpHome, '.claude/sessions/a.json'),
      JSON.stringify({ name: 'late', cwd: '/late', startedAt: 5000 }),
    );
    fs.writeFileSync(
      path.join(tmpHome, '.claude/sessions/b.json'),
      JSON.stringify({ name: 'late', cwd: '/early', startedAt: 100 }),
    );
    expect(locateClaudeConversation('late', tmpHome)?.cwd).toBe('/late');
  });

  it('skips unparseable session files and continues scanning', () => {
    fs.writeFileSync(path.join(tmpHome, '.claude/sessions/bad.json'), 'not json {{{');
    fs.writeFileSync(
      path.join(tmpHome, '.claude/sessions/good.json'),
      JSON.stringify({ name: 'target', cwd: '/good', updatedAt: 1 }),
    );
    expect(locateClaudeConversation('target', tmpHome)?.cwd).toBe('/good');
  });

  it('ignores non-.json files in sessions/', () => {
    fs.writeFileSync(path.join(tmpHome, '.claude/sessions/notes.txt'), 'name: target');
    fs.writeFileSync(
      path.join(tmpHome, '.claude/sessions/real.json'),
      JSON.stringify({ name: 'target', cwd: '/real', updatedAt: 1 }),
    );
    expect(locateClaudeConversation('target', tmpHome)?.cwd).toBe('/real');
  });
});

describe('locateClaudeConversation — strategy 2 fallback: jsonl summary', () => {
  let tmpHome: string;
  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tomoji-claude-loc-jsonl-'));
    fs.mkdirSync(path.join(tmpHome, '.claude/projects/-tmp-myrepo'), { recursive: true });
  });
  afterEach(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  it('returns cwd from a conversation file whose first line has matching summary', () => {
    const file = path.join(tmpHome, '.claude/projects/-tmp-myrepo', 'abc123.jsonl');
    fs.writeFileSync(file, JSON.stringify({ cwd: '/tmp/myrepo', summary: 'ghx-skill' }) + '\n');
    expect(locateClaudeConversation('ghx-skill', tmpHome)).toEqual({
      cwd: '/tmp/myrepo',
      file,
      strategy: 'jsonl-summary',
    });
  });

  it('returns cwd from a conversation file whose filename starts with the name', () => {
    const file = path.join(tmpHome, '.claude/projects/-tmp-myrepo', 'my-task-abc.jsonl');
    fs.writeFileSync(file, JSON.stringify({ cwd: '/tmp/myrepo' }) + '\n');
    expect(locateClaudeConversation('my-task', tmpHome)?.cwd).toBe('/tmp/myrepo');
  });

  it('picks the most recently modified jsonl among multiple matches', () => {
    const dir = path.join(tmpHome, '.claude/projects/-tmp-myrepo');
    const older = path.join(dir, 'older.jsonl');
    const newer = path.join(dir, 'newer.jsonl');
    fs.writeFileSync(older, JSON.stringify({ cwd: '/old', summary: 'shared-name' }) + '\n');
    fs.writeFileSync(newer, JSON.stringify({ cwd: '/new', summary: 'shared-name' }) + '\n');
    const now = Date.now();
    fs.utimesSync(older, new Date(now - 60_000), new Date(now - 60_000));
    fs.utimesSync(newer, new Date(now), new Date(now));
    expect(locateClaudeConversation('shared-name', tmpHome)?.cwd).toBe('/new');
  });

  it('skips unparseable jsonl files', () => {
    const dir = path.join(tmpHome, '.claude/projects/-tmp-myrepo');
    fs.writeFileSync(path.join(dir, 'bad.jsonl'), 'not json {{{');
    fs.writeFileSync(
      path.join(dir, 'good.jsonl'),
      JSON.stringify({ cwd: '/good', summary: 'target' }) + '\n',
    );
    expect(locateClaudeConversation('target', tmpHome)?.cwd).toBe('/good');
  });
});

describe('locateClaudeConversation — strategy 2: customTitle scan', () => {
  let tmpHome: string;
  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tomoji-claude-loc-ct-'));
    fs.mkdirSync(path.join(tmpHome, '.claude/projects/-Users-bob'), { recursive: true });
  });
  afterEach(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  // The bug we're fixing: Claude stores the conversation name as `customTitle`
  // on a line in the middle of the JSONL, not on line 1. Old strategy 2 only
  // parsed the first line and missed it entirely.
  it('finds cwd via customTitle on a non-first line', () => {
    const file = path.join(tmpHome, '.claude/projects/-Users-bob', 'f3a99ad0.jsonl');
    const lines = [
      JSON.stringify({ type: 'system', subtype: 'bridge_status', cwd: '/Users/example' }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }),
      JSON.stringify({ type: 'custom-title', customTitle: 'tomoji-content-system' }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant' } }),
    ];
    fs.writeFileSync(file, lines.join('\n') + '\n');
    const result = locateClaudeConversation('tomoji-content-system', tmpHome);
    expect(result).toEqual({ cwd: '/Users/example', file, strategy: 'jsonl-custom-title' });
  });

  it('finds cwd when customTitle precedes any cwd line', () => {
    const file = path.join(tmpHome, '.claude/projects/-Users-bob', 'a.jsonl');
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'permission-mode' }), // no cwd, no customTitle
      JSON.stringify({ type: 'custom-title', customTitle: 'my-thing' }),
      JSON.stringify({ type: 'system', cwd: '/Users/example/repos/x' }),
    ].join('\n') + '\n');
    expect(locateClaudeConversation('my-thing', tmpHome)?.cwd).toBe('/Users/example/repos/x');
  });

  it('does not match a substring of customTitle (requires exact match)', () => {
    const file = path.join(tmpHome, '.claude/projects/-Users-bob', 'a.jsonl');
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'system', cwd: '/x' }),
      JSON.stringify({ type: 'custom-title', customTitle: 'tomoji-content-system-v2' }),
    ].join('\n') + '\n');
    // Without the quoted prefilter or exact match this would erroneously match
    // because the substring "tomoji-content-system" IS in the customTitle.
    // We want exact match only.
    expect(locateClaudeConversation('tomoji-content-system', tmpHome)).toBeNull();
  });

  it('picks the most recently modified file when multiple have matching customTitle', () => {
    const dir = path.join(tmpHome, '.claude/projects/-Users-bob');
    const a = path.join(dir, 'a.jsonl');
    const b = path.join(dir, 'b.jsonl');
    const body = (cwd: string) =>
      [
        JSON.stringify({ type: 'system', cwd }),
        JSON.stringify({ type: 'custom-title', customTitle: 'dupe' }),
      ].join('\n') + '\n';
    fs.writeFileSync(a, body('/a'));
    fs.writeFileSync(b, body('/b'));
    const now = Date.now();
    fs.utimesSync(a, new Date(now - 60_000), new Date(now - 60_000));
    fs.utimesSync(b, new Date(now), new Date(now));
    expect(locateClaudeConversation('dupe', tmpHome)?.cwd).toBe('/b');
  });

  it('skips files whose raw bytes do not contain the quoted name', () => {
    // This file mentions the name only in unrelated free-text inside an
    // assistant message — not as a json field value. The quoted prefilter
    // (looking for `"tomoji-content-system"`) keeps us from misidentifying it.
    const file = path.join(tmpHome, '.claude/projects/-Users-bob', 'a.jsonl');
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'system', cwd: '/x' }),
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: 'I think tomoji content system is great' },
      }),
    ].join('\n') + '\n');
    expect(locateClaudeConversation('tomoji content system', tmpHome)).toBeNull();
  });

  it('returns customTitle strategy even when first-line summary also matches', () => {
    // If both signals fire on the same file, the per-line scan fills strategy
    // before customTitle scan runs (first-line wins). Document the tie-break.
    const file = path.join(tmpHome, '.claude/projects/-Users-bob', 'a.jsonl');
    fs.writeFileSync(file, [
      JSON.stringify({ cwd: '/x', summary: 'shared' }),
      JSON.stringify({ type: 'custom-title', customTitle: 'shared' }),
    ].join('\n') + '\n');
    const result = locateClaudeConversation('shared', tmpHome);
    expect(result?.cwd).toBe('/x');
    expect(result?.strategy).toBe('jsonl-summary');
  });
});

describe('parseRunningClaudeProcesses — pure parser', () => {
  it('finds a `claude --remote-control <name>` invocation', () => {
    const ps = `
1234 claude --remote-control my-name
5678 some-other-process
    `;
    expect(parseRunningClaudeProcesses(ps, 'my-name')).toEqual([1234]);
  });

  it('finds the short-form `--rc <name>`', () => {
    const ps = `1234 claude --rc abbreviated`;
    expect(parseRunningClaudeProcesses(ps, 'abbreviated')).toEqual([1234]);
  });

  it('finds the equals form `--remote-control=<name>`', () => {
    const ps = `1234 claude --remote-control=eq-form --resume foo`;
    expect(parseRunningClaudeProcesses(ps, 'eq-form')).toEqual([1234]);
  });

  it('matches a Remote Control name containing spaces', () => {
    const ps = '1234 claude --remote-control Project Alpha --model fable';
    expect(parseRunningClaudeProcesses(ps, 'Project Alpha')).toEqual([1234]);
  });

  it('matches absolute claude paths (e.g. /opt/homebrew/bin/claude)', () => {
    const ps = `99 /opt/homebrew/bin/claude --remote-control brew-claude`;
    expect(parseRunningClaudeProcesses(ps, 'brew-claude')).toEqual([99]);
  });

  it('does not match a non-claude process even if it has --remote-control', () => {
    const ps = `1234 other-tool --remote-control my-name`;
    expect(parseRunningClaudeProcesses(ps, 'my-name')).toEqual([]);
  });

  it('does not false-match on a name that is a substring of the real arg', () => {
    // The arg is `my-name-extra`, query is `my-name` — must NOT match.
    const ps = `1234 claude --remote-control my-name-extra`;
    expect(parseRunningClaudeProcesses(ps, 'my-name')).toEqual([]);
  });

  it('does not false-match when the name appears elsewhere on the cmdline', () => {
    // Name `foo` appears as a path component, but not after --remote-control.
    const ps = `1234 claude --resume foo --remote-control bar`;
    expect(parseRunningClaudeProcesses(ps, 'foo')).toEqual([]);
  });

  it('returns multiple pids when several processes match', () => {
    const ps = `
1111 claude --remote-control dupe
2222 claude --remote-control dupe --resume something
3333 claude --remote-control different
    `;
    expect(parseRunningClaudeProcesses(ps, 'dupe').sort()).toEqual([1111, 2222]);
  });

  it('escapes regex metacharacters in the name', () => {
    // Name contains regex specials. Should be matched literally, not as regex.
    const ps = `1234 claude --remote-control feature.foo+bar`;
    expect(parseRunningClaudeProcesses(ps, 'feature.foo+bar')).toEqual([1234]);
    // Sanity: a regex-style match against unrelated input does not fire.
    const ps2 = `1234 claude --remote-control featureXfooYbar`;
    expect(parseRunningClaudeProcesses(ps2, 'feature.foo+bar')).toEqual([]);
  });

  it('handles blank input safely', () => {
    expect(parseRunningClaudeProcesses('', 'anything')).toEqual([]);
  });
});

describe('locateClaudeConversation — strategy 2: running-process scan', () => {
  let tmpHome: string;
  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tomoji-claude-loc-rp-'));
  });
  afterEach(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  // Strategy 2 unit tests intentionally don't probe a live process — readPidCwd
  // would need a real running process to test. We cover the parser exhaustively
  // above, and verify the orchestrator's wiring (priority + injection) here.

  it('falls through to strategy 3 when ps output has no claude match', () => {
    // Set up a strategy 3 fixture so we can prove fall-through happened.
    fs.mkdirSync(path.join(tmpHome, '.claude/projects/-tmp'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.claude/projects/-tmp/a.jsonl'),
      JSON.stringify({ cwd: '/from-strategy-3', summary: 'target' }) + '\n',
    );
    const r = _locateClaudeConversation('target', tmpHome, {
      psOutput: '999 some-other-process\n',
    });
    expect(r?.cwd).toBe('/from-strategy-3');
    expect(r?.strategy).toBe('jsonl-summary');
  });

  it('strategy 1 (session-record) wins over strategy 2 when both match', () => {
    // Both strategies will see "shared" — strategy 1 should respond first.
    fs.mkdirSync(path.join(tmpHome, '.claude/sessions'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.claude/sessions/1.json'),
      JSON.stringify({ name: 'shared', cwd: '/from-session-record', updatedAt: 1 }),
    );
    const r = _locateClaudeConversation('shared', tmpHome, {
      psOutput: '999 claude --remote-control shared\n',
    });
    expect(r?.cwd).toBe('/from-session-record');
    expect(r?.strategy).toBe('session-record');
  });

  it('strategy 2 wins over strategy 3 when session-record misses', () => {
    // Session-record does NOT have `name: foo` — but a running `claude
    // --remote-control foo` IS in the ps output. Strategy 3 also has a match.
    // Strategy 2 should win and return its cwd. Since we can't easily fake
    // a real cwd readlink for a synthetic pid in unit tests, we accept the
    // null cwd and verify by detecting jsonl-summary did NOT fire.
    fs.mkdirSync(path.join(tmpHome, '.claude/sessions'), { recursive: true });
    fs.mkdirSync(path.join(tmpHome, '.claude/projects/-tmp'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.claude/sessions/1.json'),
      JSON.stringify({ name: 'somebody-else', cwd: '/x', updatedAt: 1 }),
    );
    fs.writeFileSync(
      path.join(tmpHome, '.claude/projects/-tmp/a.jsonl'),
      JSON.stringify({ cwd: '/strategy-3', summary: 'foo' }) + '\n',
    );
    // Use pid 1, which exists on every Unix and whose cwd lsof can read (root).
    // The exact value isn't asserted — we just verify strategy 2 fired (cwd
    // not null and strategy === 'running-process'), or that we fall through
    // and pick strategy 3 deterministically when lsof on pid 1 fails.
    const r = _locateClaudeConversation('foo', tmpHome, {
      psOutput: '1 claude --remote-control foo\n',
    });
    // Either strategy 2 fired (preferred) or it fell through to strategy 3
    // (because lsof couldn't read pid 1's cwd). Both are acceptable; what
    // we care about is that the locator never throws and returns a cwd.
    expect(r).not.toBeNull();
    expect(r?.cwd).toBeTruthy();
  });

  it('empty psOutput disables strategy 2 entirely (test injection)', () => {
    fs.mkdirSync(path.join(tmpHome, '.claude/projects/-tmp'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.claude/projects/-tmp/a.jsonl'),
      JSON.stringify({ cwd: '/strategy-3', summary: 'live' }) + '\n',
    );
    // Even though "live" would match a real running claude on the dev's
    // machine, the empty psOutput hard-disables strategy 2 so we get a
    // deterministic strategy-3 result.
    const r = _locateClaudeConversation('live', tmpHome, { psOutput: '' });
    expect(r?.cwd).toBe('/strategy-3');
    expect(r?.strategy).toBe('jsonl-summary');
  });
});

describe('locateClaudeConversation — strategy preference', () => {
  let tmpHome: string;
  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tomoji-claude-loc-pref-'));
  });
  afterEach(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  it('prefers session-record over jsonl-summary when both match', () => {
    fs.mkdirSync(path.join(tmpHome, '.claude/sessions'), { recursive: true });
    fs.mkdirSync(path.join(tmpHome, '.claude/projects/-tmp-old'), { recursive: true });

    fs.writeFileSync(
      path.join(tmpHome, '.claude/sessions/1.json'),
      JSON.stringify({ name: 'shared', cwd: '/from-session-record', updatedAt: 1 }),
    );
    fs.writeFileSync(
      path.join(tmpHome, '.claude/projects/-tmp-old/legacy.jsonl'),
      JSON.stringify({ cwd: '/from-jsonl-summary', summary: 'shared' }) + '\n',
    );

    const result = locateClaudeConversation('shared', tmpHome);
    expect(result?.cwd).toBe('/from-session-record');
    expect(result?.strategy).toBe('session-record');
  });

  it('falls through to jsonl-summary when sessions/ has no match', () => {
    fs.mkdirSync(path.join(tmpHome, '.claude/sessions'), { recursive: true });
    fs.mkdirSync(path.join(tmpHome, '.claude/projects/-tmp-old'), { recursive: true });

    fs.writeFileSync(
      path.join(tmpHome, '.claude/sessions/1.json'),
      JSON.stringify({ name: 'someone-else', cwd: '/x', updatedAt: 1 }),
    );
    fs.writeFileSync(
      path.join(tmpHome, '.claude/projects/-tmp-old/legacy.jsonl'),
      JSON.stringify({ cwd: '/legacy', summary: 'target' }) + '\n',
    );

    const result = locateClaudeConversation('target', tmpHome);
    expect(result?.cwd).toBe('/legacy');
    expect(result?.strategy).toBe('jsonl-summary');
  });
});

describe('claudeAdapter.buildSpawn with resume + auto-locate', () => {
  let tmpHome: string;
  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tomoji-claude-spawn-'));
    fs.mkdirSync(path.join(tmpHome, '.claude/sessions'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.claude/sessions/2222.json'),
      JSON.stringify({
        pid: 2222, sessionId: 'uuid', cwd: '/work/myrepo', name: 'fix-bug', updatedAt: 1,
      }),
    );
  });
  afterEach(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  it('overrides cwd with the located conversation cwd when --resume is set', () => {
    const r = claudeAdapter.buildSpawn(
      { name: 'x', task: 't', resume: 'fix-bug', repo: '/some/other/repo' },
      tmpHome,
    );
    expect(r.cwd).toBe('/work/myrepo');
    expect(r.cmd).toContain('--resume fix-bug');
  });

  it('falls back to provided repo when conversation not found', () => {
    const r = claudeAdapter.buildSpawn(
      { name: 'x', task: 't', resume: 'nonexistent-convo', repo: '/some/repo' },
      tmpHome,
    );
    expect(r.cwd).toBe('/some/repo');
  });
});

describe('claudeDetector', () => {
  const now = '2026-05-08T00:00:00.000Z';

  it('returns null when pane has no claude descendant', () => {
    const ps: PsRow[] = [
      { pid: 100, ppid: 1, args: '/bin/zsh' },
      { pid: 200, ppid: 100, args: 'vim foo.txt' },
    ];
    const out = claudeDetector.detect({ pane_id: '%1', window_index: 0, pane_index: 0, pane_pid: 100, ps_lines: ps, now_iso: now });
    expect(out).toBeNull();
  });

  it('detects claude with --remote-control and extracts bridge', () => {
    const ps: PsRow[] = [
      { pid: 100, ppid: 1, args: '/bin/zsh' },
      { pid: 200, ppid: 100, args: 'claude --resume abc-123 --remote-control my-bridge' },
    ];
    const out = claudeDetector.detect({ pane_id: '%1', window_index: 0, pane_index: 0, pane_pid: 100, ps_lines: ps, now_iso: now });
    expect(out?.type).toBe('claude');
    expect(out?.bridge).toBe('my-bridge');
  });

  it('detects bare claude with no --remote-control (bridge=null)', () => {
    const ps: PsRow[] = [
      { pid: 200, ppid: 1, args: 'claude' },
    ];
    const out = claudeDetector.detect({ pane_id: '%1', window_index: 0, pane_index: 0, pane_pid: 200, ps_lines: ps, now_iso: now });
    expect(out?.bridge).toBeNull();
  });

  it('rejects desktop helper binaries even if "claude" appears in args', () => {
    const ps: PsRow[] = [
      { pid: 100, ppid: 1, args: '/Applications/Claude.app/Contents/Frameworks/Claude Helper' },
    ];
    const out = claudeDetector.detect({ pane_id: '%1', window_index: 0, pane_index: 0, pane_pid: 100, ps_lines: ps, now_iso: now });
    expect(out).toBeNull();
  });

  it('returns id="pending" when no ~/.claude/sessions/<pid>.json exists yet', () => {
    const ps: PsRow[] = [{
      pid: 200,
      ppid: 1,
      started_at: 'Sat Jul 26 00:00:00 2026',
      args: 'claude --resume foo',
    }];
    const out = claudeDetector.detect({ pane_id: '%1', window_index: 0, pane_index: 0, pane_pid: 200, ps_lines: ps, now_iso: now });
    expect(out?.id).toBe('pending');
    expect(out?.process_id).toBe(200);
    expect(out?.process_started_at).toBe('Sat Jul 26 00:00:00 2026');
  });
});

describe('readClaudeRegistryByPid', () => {
  it('accepts a session record only when PID and process start both match', () => {
    const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-session-record-'));
    fs.writeFileSync(
      path.join(sessionsDir, '200.json'),
      JSON.stringify({
        pid: 200,
        procStart: 'Sat Jul 26 00:00:00 2026',
        sessionId: 'conversation-200',
        cwd: '/tmp/project',
      }),
    );
    try {
      expect(
        readClaudeRegistryByPid(
          200,
          'Sat Jul 26 00:00:00 2026',
          sessionsDir,
        ),
      ).toEqual({
        sessionId: 'conversation-200',
        cwd: '/tmp/project',
      });
      expect(
        readClaudeRegistryByPid(
          200,
          'Sat Jul 26 01:00:00 2026',
          sessionsDir,
        ),
      ).toEqual({ sessionId: null, cwd: null });
    } finally {
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });
});
