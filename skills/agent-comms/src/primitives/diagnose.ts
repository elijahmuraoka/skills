import { handleHealth } from './health.js';
import { ERROR_CATALOG } from '../errors.js';
import type { PrimitiveResult } from '../types.js';

export async function handleDiagnose(args: { agent?: string }): Promise<{ code: number; payload: PrimitiveResult }> {
  const h = await handleHealth({ agent: args.agent, deep: true });
  const per = (h.payload.result as { agents: Array<{ agent: string; installed: boolean; auth_ok: boolean; contract_ok: boolean | null; auth_error: string | null; contract_error: string | null }> })?.agents ?? [];
  const diagnoses = per.map((r) => {
    if (!r.installed) return { agent: r.agent, issue: "AGENT_NOT_INSTALLED", remediation: ERROR_CATALOG.AGENT_NOT_INSTALLED.remediation };
    if (!r.auth_ok) {
      const err = (r.auth_error ?? "").toLowerCase();
      if (err.includes("keychain")) return { agent: r.agent, issue: "KEYCHAIN_LOCKED", remediation: ERROR_CATALOG.KEYCHAIN_LOCKED.remediation };
      return { agent: r.agent, issue: "AUTH_FAILED", remediation: ERROR_CATALOG.AUTH_FAILED.remediation };
    }
    if (r.contract_ok === false) return { agent: r.agent, issue: "RESPONSE_PARSE_FAILED", remediation: ERROR_CATALOG.RESPONSE_PARSE_FAILED.remediation };
    return { agent: r.agent, issue: null, remediation: null };
  });

  return {
    code: 0,
    payload: { primitive: "diagnose", status: "ok", result: { diagnoses }, error: null },
  };
}
