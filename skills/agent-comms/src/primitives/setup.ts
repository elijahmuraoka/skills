import { handleDiscover } from "./discover.ts";
import { handleHealth } from "./health.ts";
import { handleTest } from "./test.ts";
import { handleAdoptSessions } from "./adopt.ts";
import type { PrimitiveResult } from "../types.ts";

export interface SetupArgs {
  withMcp?: boolean;
  /** Skip the auto-adopt step. Default: adopt runs on every setup so existing
   *  agent sessions become reachable via continue-session out of the box. */
  skipAdopt?: boolean;
}

export async function handleSetup(args: SetupArgs = {}): Promise<{ code: number; payload: PrimitiveResult }> {
  const disc = await handleDiscover();
  const health = await handleHealth({ deep: true });
  const test = await handleTest({});

  // Backfill native sessions from each agent's own store so the user can
  // immediately `continue-session --name <adopted-name>` without re-creating
  // anything. Idempotent — re-running setup never duplicates.
  const adopt = args.skipAdopt ? null : await handleAdoptSessions({});

  // Surface failures from any sub-step. A first-time setup that says "ok"
  // when health/test failed is a setup that lies. Codex caught: just looking
  // at payload.error misses cases where a sub-step returns code:1 or
  // status:"partial"/"error" without filling in payload.error. Now we check
  // all three signals (non-zero code, non-"ok" status, AND payload.error).
  const subErrors: { step: string; code?: string; message: string; status?: string; sub_code?: number }[] = [];
  const stepsToCheck: { step: string; result: { code: number; payload: PrimitiveResult } | null }[] = [
    { step: "discover", result: disc },
    { step: "health", result: health },
    { step: "test", result: test },
    { step: "adopt", result: adopt },
  ];
  for (const { step, result } of stepsToCheck) {
    if (!result) continue;
    const errored = result.code !== 0
      || (result.payload.status && result.payload.status !== "ok")
      || result.payload.error !== null;
    if (errored) {
      subErrors.push({
        step,
        code: result.payload.error?.code,
        message: result.payload.error?.message ?? `${step} returned non-ok (code=${result.code}, status=${result.payload.status})`,
        status: result.payload.status ?? undefined,
        sub_code: result.code,
      });
    }
  }

  const setupOk = subErrors.length === 0;

  // Setup never auto-configures MCP. The opt-in flag exists so a wrapping
  // CLI can chain `agent-comms setup-mcp` after a yes/no prompt — the primitive
  // itself stays declarative.
  return {
    code: setupOk ? 0 : 1,
    payload: {
      primitive: "setup",
      status: setupOk ? "ok" : "error",
      result: {
        discover: disc.payload.result,
        health: health.payload.result,
        test: test.payload.result,
        adopt: adopt?.payload.result ?? { skipped: true },
        mcp_configured: false,
        mcp_next_step: args.withMcp
          ? "Run 'agent-comms setup-mcp' to write MCP config (CLI wrapper should chain this)."
          : "MCP not configured. Run 'agent-comms setup-mcp' anytime to enable native tool calls.",
        sub_errors: subErrors.length > 0 ? subErrors : undefined,
      },
      error: setupOk ? null : {
        code: "SETUP_PARTIAL_FAILURE",
        message: `Setup completed with ${subErrors.length} sub-step issue(s): ${subErrors.map((e) => `${e.step}=${e.code ?? e.status ?? `code:${e.sub_code}`}`).join(", ")}`,
        remediation: "Review result.sub_errors for details. Re-run failed steps individually (agent-comms health, agent-comms test, etc.).",
        auto_fixable: false,
      },
    },
  };
}
