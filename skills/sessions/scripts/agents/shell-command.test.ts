import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { shellJoin, shellQuote, shellSplit } from './shell-command.js';

describe('shellQuote', () => {
  it('leaves shell-safe tokens readable', () => {
    expect(shellQuote('--model=claude-fable-5')).toBe('--model=claude-fable-5');
  });

  it('quotes spaces, substitutions, separators, quotes, and newlines', () => {
    expect(shellQuote("a b;$(touch nope)`id`'c\nnext"))
      .toBe("'a b;$(touch nope)`id`'\\''c\nnext'");
  });

  it('preserves an empty argument', () => {
    expect(shellQuote('')).toBe("''");
  });

  it('rejects NUL bytes that a shell command cannot represent', () => {
    expect(() => shellQuote('before\0after')).toThrow(/NUL/);
  });

  it('handles oversized input without truncation', () => {
    const value = `two words ${'x'.repeat(10_000)}`;
    expect(shellQuote(value)).toBe(`'${value}'`);
  });
});

describe('shellJoin', () => {
  it('renders argv without changing safe existing commands', () => {
    expect(shellJoin(['claude', '--name', 'foo'])).toBe('claude --name foo');
  });

  it('keeps every input token as a distinct shell argument', () => {
    expect(shellJoin(['claude', '--name', 'Two Words', '', "O'Brien"]))
      .toBe("claude --name 'Two Words' '' 'O'\\''Brien'");
  });

  it.each(['/bin/sh', '/bin/zsh'])('round-trips leading equals through %s', (shell) => {
    const command = shellJoin([
      'node',
      '-e',
      'process.stdout.write(JSON.stringify(process.argv.slice(1)))',
      '=ls',
      '--flag=value',
    ]);
    expect(JSON.parse(execFileSync(shell, ['-c', command], { encoding: 'utf8' })))
      .toEqual(['=ls', '--flag=value']);
  });
});

describe('shellSplit', () => {
  it('round-trips commands emitted by shellJoin', () => {
    const argv = [
      'claude',
      '--name',
      "Project O'Brien",
      '--remote-control=Display Name',
      '',
      'line\nbreak',
      '$(touch must-not-run)',
    ];
    expect(shellSplit(shellJoin(argv))).toEqual(argv);
  });

  it.each([
    "claude 'unterminated",
    'claude --name foo; rm -rf /',
    'claude --name foo\nrm -rf /',
    'claude --name \"$EXPANDS\"',
    'claude --name `expands`',
    'claude --name *',
  ])('rejects unsupported or compound shell syntax: %s', (command) => {
    expect(shellSplit(command)).toBeNull();
  });
});
