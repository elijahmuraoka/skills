import { loadRegistry, withRegistryLock } from '../registry.js';
import { runCommand } from '../subprocess.js';
import type { PrimitiveResult } from '../types.js';

export async function handleDiscover(): Promise<{ code: number; payload: PrimitiveResult }> {
  // Probe each agent without holding the registry lock — version_probe shells out.
  const reg = loadRegistry();
  const results: Array<{ agent: string; installed: boolean; version: string | null }> = [];
  for (const [name, agent] of Object.entries(reg.agents)) {
    const r = await runCommand({ cmd: agent.version_probe.split(" "), timeoutMs: 10000 });
    const installed = r.exitCode === 0;
    const version = installed ? r.stdout.split("\n")[0].slice(0, 200) : null;
    results.push({ agent: name, installed, version });
  }

  // Apply probe results atomically — same lock prevents lost-update against concurrent health.
  const now = Math.floor(Date.now() / 1000);
  await withRegistryLock<void>((current) => {
    for (const r of results) {
      const a = current.agents[r.agent];
      if (!a) continue;
      a.available = r.installed;
      if (r.installed) {
        a.last_verified_version = r.version;
        a.last_verified_at = now;
      }
    }
    return { reg: current, result: undefined };
  });

  return {
    code: 0,
    payload: { primitive: "discover", status: "ok", result: { agents: results }, error: null },
  };
}
