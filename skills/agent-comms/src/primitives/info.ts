import { loadRegistry, REGISTRY_PATH } from '../registry.js';
import { listSessions, recentUsage } from '../state.js';
import type { PrimitiveResult } from '../types.js';

export function handleInfo(): { code: number; payload: PrimitiveResult } {
  const reg = loadRegistry();
  const sessions = listSessions({});
  const agents = Object.entries(reg.agents).map(([name, a]) => {
    const last = recentUsage({ agent: name, limit: 1 })[0];
    const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
    const today = recentUsage({ agent: name, sinceMs: todayStart.getTime(), limit: 1000 });
    return {
      name,
      available: a.available,
      last_verified_version: a.last_verified_version,
      last_used_at: last?.called_at ?? null,
      today_count: today.length,
    };
  });
  return {
    code: 0,
    payload: {
      primitive: "info", status: "ok",
      result: {
        version: "0.1.0",
        registry_path: REGISTRY_PATH,
        agents,
        active_sessions: sessions.length,
      },
      error: null,
    },
  };
}
