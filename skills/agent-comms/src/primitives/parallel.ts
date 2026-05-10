import { loadRegistry } from '../registry.js';
import { checkDepth } from '../depth.js';
import { handleSend } from './send.js';
import { makeError, exitCodeFor } from '../errors.js';
import type { PrimitiveResult } from '../types.js';

export async function handleParallel(args: { agents: string; message: string; timeout?: number }): Promise<{ code: number; payload: PrimitiveResult }> {
  const reg = loadRegistry();
  const MAX_CONCURRENCY = reg.defaults.max_parallel_concurrency ?? 4;
  const depthErr = checkDepth(reg.defaults.recursion_depth_limit);
  if (depthErr) return { code: exitCodeFor(depthErr.code), payload: { primitive: "send-parallel", status: "error", result: null, error: depthErr } };

  // Parse --agents. Two shapes are supported:
  //   --agents all                         → broadcast to every configured agent
  //   --agents openclaw,claude,codex       → explicit list
  // The literal "all" token expands to every key under `agents:` in the
  // registry. Mixing "all" with explicit names just collapses to all.
  const rawNames = args.agents.split(",").map((s) => s.trim()).filter(Boolean);
  let names: string[];
  if (rawNames.length === 0) {
    const err = makeError("NO_AGENTS");
    return { code: exitCodeFor(err.code), payload: { primitive: "send-parallel", status: "error", result: null, error: err } };
  }
  if (rawNames.includes("all")) {
    names = Object.keys(reg.agents);
    if (names.length === 0) {
      const err = makeError("NO_AGENTS", { message: "--agents all but registry has no configured agents" });
      return { code: exitCodeFor(err.code), payload: { primitive: "send-parallel", status: "error", result: null, error: err } };
    }
  } else {
    names = rawNames;
  }

  const results: Array<{ agent: string; status: string; result: unknown; error: unknown }> = [];
  for (let i = 0; i < names.length; i += MAX_CONCURRENCY) {
    const batch = names.slice(i, i + MAX_CONCURRENCY);
    const settled = await Promise.all(
      batch.map(async (name) => {
        const r = await handleSend({ agent: name, message: args.message, timeout: args.timeout });
        return { agent: name, status: r.payload.status, result: r.payload.result, error: r.payload.error };
      }),
    );
    results.push(...settled);
  }

  const allOk = results.every((r) => r.status === "ok");
  const allErr = results.every((r) => r.status === "error");
  const status: "ok" | "error" | "partial" = allOk ? "ok" : allErr ? "error" : "partial";

  return {
    code: allOk ? 0 : allErr ? 1 : 2,
    payload: {
      primitive: "send-parallel",
      status,
      result: { count: results.length, responses: results },
      error: allErr ? makeError("EXEC_FAILED", { message: "All agents failed" }) : null,
    },
  };
}
