import { loadRegistry } from '../registry.js';
import { recentUsage } from '../state.js';
import type { PrimitiveResult } from '../types.js';

export function handleStatus(): { code: number; payload: PrimitiveResult } {
  const reg = loadRegistry();
  const oneHourAgo = Date.now() - 60 * 60 * 1000;
  const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);

  const perAgent = Object.keys(reg.agents).map((name) => {
    const hour = recentUsage({ agent: name, sinceMs: oneHourAgo, limit: 1000 });
    const today = recentUsage({ agent: name, sinceMs: todayStart.getTime(), limit: 1000 });
    const hourErrors = hour.filter((r) => r.status === "error").length;
    return {
      agent: name,
      available: reg.agents[name].available,
      last_hour_calls: hour.length,
      last_hour_errors: hourErrors,
      today_calls: today.length,
      note: hourErrors >= 3 ? `${name} errored ${hourErrors} times in last hour; consider a different agent` : null,
    };
  });

  return {
    code: 0,
    payload: { primitive: "status", status: "ok", result: { agents: perAgent }, error: null },
  };
}
