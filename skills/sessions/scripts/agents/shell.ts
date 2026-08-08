import os from 'node:os';
import type { AgentAdapter } from './types.js';

export const shellAdapter: AgentAdapter = {
  name: 'shell',
  describe: 'Plain interactive shell (tmux default-shell).',
  buildSpawn: (opts) => ({
    cwd: opts.repo ?? os.homedir(),
    cmd: '',
    registryCmd: '',
  }),
};
