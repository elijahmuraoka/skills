import os from 'node:os';
import { spawnSync } from 'node:child_process';
import type { AgentAdapter, AgentDetector, AgentSession, DetectInput } from './types.js';
import { shellJoin } from './shell-command.js';
import { descendantsOf, isDeniedBinary } from './types.js';

type SpawnSyncLike = typeof spawnSync;

function ensureOnPath(binary: string, run: SpawnSyncLike): void {
  const r = run('which', [binary], { encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(
      `${binary} not on PATH. Install it before \`tomoji sessions openclaw\`: https://openclaw.com`,
    );
  }
}

function buildOpenClawSpawn(
  opts: Parameters<AgentAdapter['buildSpawn']>[0],
  run: SpawnSyncLike = spawnSync,
) {
  if (opts.resume && opts.resume !== opts.name) {
    throw new Error(
      `openclaw resume requires the session and resume name to match — the tmux session name is the resume key under \`tui --local\`. Got name=${opts.name}, resume=${opts.resume}.`,
    );
  }
  ensureOnPath('openclaw', run);
  const parts = ['openclaw', 'tui', '--local', ...(opts.rawArgs ?? [])];
  const cmd = shellJoin(parts);
  return {
    cwd: opts.repo ?? os.homedir(),
    cmd,
    registryCmd: cmd,
  };
}

export const openclawAdapter: AgentAdapter = {
  name: 'openclaw',
  describe:
    'Spawn an OpenClaw local-TUI session — the tmux session name is the resume key (same name = same session).',
  buildSpawn: (opts) => {
    // `openclaw tui --local` is the local-TUI entry point that accepts
    // arbitrary session names. Bare `openclaw <name>` would require <name>
    // to match a registered openclaw plugin command, which fails for
    // user-chosen freeform session names like `tt-foo-bar`. Resume
    // semantics still work — openclaw restores from tmux session state.
    return buildOpenClawSpawn(opts);
  },
};

export function buildOpenClawSpawnForTest(
  opts: Parameters<AgentAdapter['buildSpawn']>[0],
  run: SpawnSyncLike,
) {
  return buildOpenClawSpawn(opts, run);
}

export const openclawDetector: AgentDetector = {
  detect(input: DetectInput): AgentSession | null {
    const root = input.ps_lines.find((r) => r.pid === input.pane_pid);
    const candidates = root ? [root, ...descendantsOf(input.pane_pid, input.ps_lines)] : [];
    const found = candidates.find((r) => {
      if (isDeniedBinary(r.args)) return false;
      return /\bopenclaw\b/.test(r.args);
    });
    if (!found) return null;
    const m = found.args.match(/openclaw\s+tui\s+--local\s+([^\s]+)/);
    const id = m ? m[1] : null;
    return {
      pane_id: input.pane_id,
      window_index: input.window_index,
      pane_index: input.pane_index,
      type: 'openclaw',
      id,
      cwd: null, // openclaw doesn't expose cwd cheaply; leave null until detection extended
      detected_at: input.now_iso,
    };
  },
};
