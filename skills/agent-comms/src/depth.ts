import { makeError } from './errors.js';
import type { AgentError } from './types.js';

export const DEPTH_ENV = "AGENT_COMMS_DEPTH";

export function currentDepth(): number {
  return parseInt(process.env[DEPTH_ENV] ?? "0", 10) || 0;
}

export function childEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...base, [DEPTH_ENV]: String(currentDepth() + 1) };
}

export function checkDepth(limit: number): AgentError | null {
  const d = currentDepth();
  if (d >= limit) {
    return makeError("RECURSION_LIMIT", {
      message: `Recursion depth ${d} exceeds limit ${limit}. Refusing to call another agent.`,
    });
  }
  return null;
}
