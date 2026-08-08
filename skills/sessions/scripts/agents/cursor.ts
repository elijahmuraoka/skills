import os from 'node:os';
import { spawnSync as nodeSpawnSync } from 'node:child_process';
import type { AgentAdapter, AgentDetector, AgentSession, AgentSpawnOpts, AgentSpawnResult, DetectInput } from './types.js';
import { alreadyHasFlag } from './flags.js';
import { shellJoin } from './shell-command.js';
import { descendantsOf, isDeniedBinary } from './types.js';

type SpawnSyncLike = typeof nodeSpawnSync;

function ensureOnPath(binary: string, spawnSync: SpawnSyncLike = nodeSpawnSync): void {
  const r = spawnSync('which', [binary], { encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(
      `${binary} not on PATH. Install it before \`tomoji sessions cursor\`: https://docs.cursor.com/agent/cli`,
    );
  }
}

/**
 * Prepend `-L <socket>` to a tmux argv when a non-default socket is in
 * use, otherwise return rest as-is. Avoids the inline ternary repeated
 * across capture-pane / send-keys / kill-session calls.
 */
function tmuxArgs(socket: string | undefined, ...rest: string[]): string[] {
  return socket ? ['-L', socket, ...rest] : rest;
}

function buildCursorSpawn(opts: AgentSpawnOpts, spawnSync: SpawnSyncLike = nodeSpawnSync): AgentSpawnResult {
  ensureOnPath('cursor-agent', spawnSync);
  const cwd = opts.repo ?? os.homedir();
  const parts = ['cursor-agent'];

  // Resume handling — cursor-agent may not support --resume yet, but if it
  // does, we forward the name. If user already passed it in rawArgs, don't
  // double-add.
  if (opts.resume && !alreadyHasFlag(opts.rawArgs, '--resume')) {
    parts.push('--resume', opts.resume);
  }

  if (opts.rawArgs && opts.rawArgs.length > 0) {
    parts.push(...opts.rawArgs);
  }

  const cmd = shellJoin(parts);

  return {
    cwd,
    cmd,
    registryCmd: cmd,
    postSpawn: async (sessionName, socket) => {
      // Cursor renders a workspace-trust prompt on first run in an
      // untrusted cwd. Accept keystroke is `a` (single char — cursor's
      // TUI accepts on keypress). Detect the prompt before sending so we
      // don't leave a stray `a` in the post-trust input box when the cwd
      // is already trusted (which happens whenever the user has run
      // cursor-agent in the same dir before).
      //
      // 4s settle is empirically enough for the prompt to render on a
      // developer workstation; CI may need more but the whole hook is
      // best-effort.
      await new Promise((r) => setTimeout(r, 4000));

      const captureArgs = tmuxArgs(socket, 'capture-pane', '-t', sessionName, '-p');
      const captureResult = spawnSync('tmux', captureArgs, { encoding: 'utf8' });
      const paneText = captureResult.stdout ?? '';
      const trustPromptShown =
        paneText.includes('Workspace Trust Required') ||
        paneText.includes('Do you trust the contents');

      if (!trustPromptShown) return;

      const sendArgs = tmuxArgs(socket, 'send-keys', '-t', sessionName, 'a');
      spawnSync('tmux', sendArgs, { stdio: 'ignore' });
    },
  };
}

export const cursorAdapter: AgentAdapter = {
  name: 'cursor',
  describe:
    'Spawn Cursor Agent CLI; auto-accepts the workspace-trust prompt on first run.',
  buildSpawn: (opts: AgentSpawnOpts) => buildCursorSpawn(opts),
};

export function buildCursorSpawnForTest(opts: AgentSpawnOpts, spawnSync: SpawnSyncLike): AgentSpawnResult {
  return buildCursorSpawn(opts, spawnSync);
}

export const cursorDetector: AgentDetector = {
  detect(input: DetectInput): AgentSession | null {
    const root = input.ps_lines.find((r) => r.pid === input.pane_pid);
    const candidates = root ? [root, ...descendantsOf(input.pane_pid, input.ps_lines)] : [];
    const found = candidates.find((r) => {
      if (isDeniedBinary(r.args)) return false;
      return /(^|\/)cursor-agent(\s|$)/.test(r.args);
    });
    if (!found) return null;
    return {
      pane_id: input.pane_id,
      window_index: input.window_index,
      pane_index: input.pane_index,
      type: 'cursor',
      id: null, // cursor-agent's session id model is not yet documented; phase 6.
      cwd: null,
      detected_at: input.now_iso,
    };
  },
};
