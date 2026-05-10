import { loadRegistry, withRegistryLock } from '../registry.js';
import { runCommand } from '../subprocess.js';
import { runViaCli } from '../transports/cli.js';
import { insertHealthLog } from '../state.js';
import type { AgentConfig, PrimitiveResult } from '../types.js';

interface ProbeResult {
  agent: string;
  installed: boolean;
  version: string | null;
  auth_ok: boolean;
  auth_error: string | null;
  contract_ok: boolean | null;
  contract_error: string | null;
}

async function probeInstalled(agent: AgentConfig): Promise<{ installed: boolean; version: string | null }> {
  const parts = agent.version_probe.split(" ");
  const result = await runCommand({ cmd: parts, timeoutMs: 10000 });
  if (result.exitCode !== 0) return { installed: false, version: null };
  return { installed: true, version: result.stdout.split("\n")[0].slice(0, 200) };
}

async function probeAuth(agent: AgentConfig): Promise<{ ok: boolean; err: string | null }> {
  if (!agent.auth_probe) return { ok: true, err: null };
  const parts = agent.auth_probe.split(" ");
  const result = await runCommand({ cmd: parts, timeoutMs: 15000 });
  if (result.exitCode === 0) return { ok: true, err: null };
  return { ok: false, err: (result.stderr || result.stdout).slice(0, 500) };
}

async function probeContract(name: string, agent: AgentConfig): Promise<{ ok: boolean; err: string | null }> {
  try {
    const r = await runViaCli({ agentName: name, agent, message: "Reply with: OK", timeoutMs: 30000 });
    return r.error ? { ok: false, err: r.error.message } : { ok: !!r.text, err: null };
  } catch (e) {
    return { ok: false, err: String(e) };
  }
}

export async function handleHealth(args: { deep?: boolean; dryRun?: boolean; agent?: string }): Promise<{ code: number; payload: PrimitiveResult }> {
  const reg = loadRegistry();
  const agents = args.agent ? { [args.agent]: reg.agents[args.agent] } : reg.agents;

  if (args.dryRun) {
    return {
      code: 0,
      payload: {
        primitive: "health", status: "ok",
        result: { dry_run: true, mode: args.deep ? "deep" : "quick", would_check: Object.keys(agents) },
        error: null,
      },
    };
  }

  // Probe everything FIRST without holding the registry lock — probes can take 30+s
  // and we don't want to block other agent-comms processes the whole time.
  const results: ProbeResult[] = [];
  for (const [name, agent] of Object.entries(agents)) {
    if (!agent) continue;
    const { installed, version } = await probeInstalled(agent);
    let auth_ok = false; let auth_error: string | null = null;
    let contract_ok: boolean | null = null; let contract_error: string | null = null;
    if (installed) {
      const a = await probeAuth(agent);
      auth_ok = a.ok; auth_error = a.err;
      if (args.deep && auth_ok) {
        const c = await probeContract(name, agent);
        contract_ok = c.ok; contract_error = c.err;
      }
    }
    insertHealthLog({ agent: name, version, auth_ok, contract_ok, error_message: auth_error || contract_error });
    results.push({ agent: name, installed, version, auth_ok, auth_error, contract_ok, contract_error });
  }

  // Apply the probe results under a single lock to avoid lost-update with concurrent
  // health/discover runs. The lock window is small — just YAML stringify + atomic rename.
  const now = Math.floor(Date.now() / 1000);
  await withRegistryLock<void>((current) => {
    for (const r of results) {
      const a = current.agents[r.agent];
      if (!a) continue;
      a.available = r.installed && r.auth_ok && (r.contract_ok !== false);
      a.last_verified_version = r.version;
      a.last_verified_at = now;
    }
    return { reg: current, result: undefined };
  });

  const allOk = results.every((r) => r.installed && r.auth_ok && r.contract_ok !== false);
  return {
    code: allOk ? 0 : 1,
    payload: {
      primitive: "health",
      status: allOk ? "ok" : "partial",
      result: { mode: args.deep ? "deep" : "quick", agents: results },
      error: null,
    },
  };
}
