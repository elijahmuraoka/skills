const SHELL_SAFE_TOKEN = /^[A-Za-z0-9_@%+:,./-][A-Za-z0-9_@%+=:,./-]*$/;
const SHELL_SAFE_CHAR = /^[A-Za-z0-9_@%+=:,./-]$/;

/**
 * Quote one argv token for the POSIX-like shell tmux uses to start a command.
 * Keeping safe tokens bare preserves readable registry commands.
 */
export function shellQuote(value: string): string {
  if (value.includes('\0')) {
    throw new Error('Shell arguments cannot contain NUL bytes');
  }
  if (value.length > 0 && SHELL_SAFE_TOKEN.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function shellJoin(argv: string[]): string {
  return argv.map(shellQuote).join(' ');
}

/**
 * Parse the deliberately small shell language emitted by shellJoin and by
 * historical sessions adapters. Compound commands and expandable syntax are
 * rejected so callers never reinterpret arbitrary user-authored shell code.
 */
export function shellSplit(command: string): string[] | null {
  if (command.includes('\0')) return null;

  const argv: string[] = [];
  let token = '';
  let tokenStarted = false;
  let inSingleQuote = false;

  const pushToken = () => {
    if (!tokenStarted) return;
    argv.push(token);
    token = '';
    tokenStarted = false;
  };

  for (let i = 0; i < command.length; i += 1) {
    const char = command[i];
    if (inSingleQuote) {
      if (char === "'") {
        inSingleQuote = false;
      } else {
        token += char;
      }
      continue;
    }

    if (char === "'") {
      inSingleQuote = true;
      tokenStarted = true;
      continue;
    }
    if (char === '\\') {
      const next = command[i + 1];
      if (next === undefined || next === '\n' || next === '\r') return null;
      token += next;
      tokenStarted = true;
      i += 1;
      continue;
    }
    if (char === ' ' || char === '\t') {
      pushToken();
      continue;
    }
    if (!SHELL_SAFE_CHAR.test(char)) return null;

    token += char;
    tokenStarted = true;
  }

  if (inSingleQuote) return null;
  pushToken();
  return argv;
}
