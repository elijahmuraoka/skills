import { recentUsage } from '../state.js';
import type { PrimitiveResult } from '../types.js';

export async function handleLogs(args: { agent?: string; errors?: boolean; limit?: number; tail?: boolean; format?: string }): Promise<{ code: number; payload: PrimitiveResult }> {
  if (args.tail) {
    return handleTail(args);
  }
  const rows = recentUsage({
    agent: args.agent,
    errorsOnly: args.errors,
    limit: args.limit ?? 20,
  });
  return {
    code: 0,
    payload: { primitive: "logs", status: "ok", result: { count: rows.length, rows }, error: null },
  };
}

async function handleTail(args: { agent?: string; errors?: boolean }): Promise<{ code: number; payload: PrimitiveResult }> {
  // Seed with the most recent row; only show rows after this one
  const seed = recentUsage({ agent: args.agent, errorsOnly: args.errors, limit: 1 });
  let lastId = seed[0]?.id ?? 0;

  process.stderr.write(`Tailing agent-comms usage (Ctrl-C to stop). Starting from id > ${lastId}\n`);

  // Stream rows as they land. Poll every 500ms.
  // Honors SIGINT/SIGTERM for clean exit.
  let running = true;
  const onSig = () => { running = false; };
  process.on("SIGINT", onSig);
  process.on("SIGTERM", onSig);

  while (running) {
    const rows = recentUsage({ agent: args.agent, errorsOnly: args.errors, limit: 100 })
      .filter((r) => r.id > lastId)
      .reverse(); // oldest first for readable stream order
    for (const r of rows) {
      process.stdout.write(JSON.stringify(r) + "\n");
      lastId = Math.max(lastId, r.id);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  return {
    code: 0,
    payload: { primitive: "logs", status: "ok", result: { tailed: true, last_id: lastId }, error: null },
  };
}
