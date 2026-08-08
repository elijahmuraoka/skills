import { describe, expect, it } from 'vitest';
import type { AgentAdapter, AgentSpawnOpts, AgentSpawnResult } from './types.js';

describe('AgentAdapter interface', () => {
  it('exports the expected shape via a stub adapter', () => {
    const stub: AgentAdapter = {
      name: 'stub',
      describe: 'A stub agent adapter for tests',
      buildSpawn: (_opts: AgentSpawnOpts): AgentSpawnResult => ({
        cwd: '/tmp',
        cmd: 'echo hello',
        registryCmd: 'echo hello',
      }),
    };
    const result = stub.buildSpawn({ name: 'x', task: 't' });
    expect(result.cmd).toBe('echo hello');
    expect(result.cwd).toBe('/tmp');
  });
});
