import { loadRegistry } from '../registry.js';
import { handleSend } from './send.js';
import type { PrimitiveResult } from '../types.js';

export async function handleTest(_args: Record<string, never>): Promise<{ code: number; payload: PrimitiveResult }> {
  const reg = loadRegistry();
  const results: Array<{ agent: string; status: string; duration_ms: number | null; error_code: string | null }> = [];
  for (const [name, agent] of Object.entries(reg.agents)) {
    if (agent.available !== true) { results.push({ agent: name, status: "skipped", duration_ms: null, error_code: "AGENT_UNAVAILABLE" }); continue; }
    const start = Date.now();
    const r = await handleSend({ agent: name, message: "Reply with: OK" });
    const durationMs = Date.now() - start;
    results.push({
      agent: name,
      status: r.payload.status,
      duration_ms: durationMs,
      error_code: r.payload.error?.code ?? null,
    });
  }
  return {
    code: 0,
    payload: { primitive: "test", status: "ok", result: { results }, error: null },
  };
}
