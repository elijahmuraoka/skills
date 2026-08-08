import os from 'node:os';
import type { AgentAdapter, AgentDetector, AgentSession, AgentSpawnOpts, DetectInput } from './types.js';
import { shellJoin } from './shell-command.js';
import { descendantsOf, isDeniedBinary } from './types.js';

function basename(token: string): string {
  const cleaned = token.replace(/^['"]|['"]$/g, '');
  return cleaned.split('/').pop() ?? cleaned;
}

function isPythonBinary(token: string): boolean {
  return /^python(?:3(?:\.\d+)?)?$/.test(basename(token));
}

export function looksLikeHermesProcess(args: string): boolean {
  const parts = args.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return false;

  const first = basename(parts[0]);
  if (first === 'hermes') return true;

  if (!isPythonBinary(parts[0])) return false;
  return parts.slice(1).some((part) => basename(part) === 'hermes');
}

export const hermesAdapter: AgentAdapter = {
  name: 'hermes',
  describe: 'Spawn Hermes CLI in a named tmux session.',
  buildSpawn: (opts: AgentSpawnOpts) => {
    const cwd = opts.repo ?? os.homedir();
    const parts = ['hermes'];
    if (opts.resume) {
      parts.push('--resume', opts.resume);
    }
    if (opts.rawArgs && opts.rawArgs.length > 0) {
      parts.push(...opts.rawArgs);
    }
    const cmd = shellJoin(parts);
    return { cwd, cmd, registryCmd: cmd };
  },
};

export const hermesDetector: AgentDetector = {
  detect(input: DetectInput): AgentSession | null {
    const root = input.ps_lines.find((r) => r.pid === input.pane_pid);
    const candidates = root ? [root, ...descendantsOf(input.pane_pid, input.ps_lines)] : [];
    const found = candidates.find((r) => {
      if (isDeniedBinary(r.args)) return false;
      return looksLikeHermesProcess(r.args);
    });
    if (!found) return null;
    return {
      pane_id: input.pane_id,
      window_index: input.window_index,
      pane_index: input.pane_index,
      type: 'hermes',
      id: null,
      cwd: null,
      detected_at: input.now_iso,
    };
  },
};
