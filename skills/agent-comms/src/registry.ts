import { openSync, closeSync, readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import YAML from "yaml";
import type { Registry } from './types.js';

// Paths are computed lazily so AGENT_COMMS_STATE_DIR can be overridden by tests
// after the module loads (ESM hoists imports above local statements).
function stateDir(): string {
  return process.env.AGENT_COMMS_STATE_DIR ?? join(homedir(), ".agent-comms");
}
function registryPath(): string { return join(stateDir(), "registry.yaml"); }
function responsesDir(): string { return join(stateDir(), "responses"); }
function backupsDir(): string { return join(stateDir(), "backups"); }

export const SKILL_DIR = new URL("..", import.meta.url).pathname;
export const TEMPLATE_REGISTRY_PATH = join(SKILL_DIR, "templates", "registry.yaml");

// Backwards-compat: some callers still import these as constants. They evaluate
// at module load. Tests that set AGENT_COMMS_STATE_DIR before import still work;
// tests that set it after import should use stateDir()/registryPath() helpers.
export const STATE_DIR = stateDir();
export const REGISTRY_PATH = registryPath();
export const RESPONSES_DIR = responsesDir();
export const BACKUPS_DIR = backupsDir();

export function ensureStateDir(): void {
  for (const dir of [stateDir(), responsesDir(), backupsDir()]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  // Enforce 0700 even if the dir already existed with looser perms.
  // Best-effort; ignore errors (cross-platform safety).
  try {
    const { chmodSync } = require("fs") as typeof import("fs");
    chmodSync(stateDir(), 0o700);
  } catch {}
}

export function loadRegistry(): Registry {
  return readRegistryFromDisk();
}

async function acquireLock(): Promise<number> {
  const lockPath = registryPath() + ".lock";
  const maxAttempts = 30;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return openSync(lockPath, "wx");
    } catch (e: unknown) {
      const err = e as NodeJS.ErrnoException;
      if (err.code !== "EEXIST") throw e;
      // Stale lock check: if lock is older than 30s, force-remove
      try {
        const { statSync, unlinkSync: unlink } = require("fs") as typeof import("fs");
        const age = Date.now() - statSync(lockPath).mtimeMs;
        if (age > 30_000) unlink(lockPath);
      } catch {}
      // Wait 100ms before retry (async sleep, no CPU spin)
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(`Could not acquire registry lock at ${lockPath} after ${maxAttempts} attempts`);
}

function releaseLock(fd: number): void {
  const lockPath = registryPath() + ".lock";
  try { closeSync(fd); } catch {}
  try { unlinkSync(lockPath); } catch {}
}

function readTemplateRegistry(): Registry {
  return YAML.parse(readFileSync(TEMPLATE_REGISTRY_PATH, "utf8")) as Registry;
}

function mergeMissingTemplateAgents(registry: Registry): { registry: Registry; changed: boolean } {
  const template = readTemplateRegistry();
  let changed = false;
  const agents = { ...(registry.agents ?? {}) };

  for (const [name, config] of Object.entries(template.agents ?? {})) {
    if (agents[name]) continue;
    agents[name] = config;
    changed = true;
  }

  if (!changed) return { registry, changed: false };
  return { registry: { ...registry, agents }, changed: true };
}

function readRegistryFromDisk(): Registry {
  ensureStateDir();
  const path = registryPath();
  if (!existsSync(path)) {
    const template = readFileSync(TEMPLATE_REGISTRY_PATH, "utf8");
    writeFileSync(path, template);
  }

  const parsed = YAML.parse(readFileSync(path, "utf8")) as Registry;
  const { registry, changed } = mergeMissingTemplateAgents(parsed);
  if (changed) writeRegistryToDisk(registry);
  return registry;
}

function writeRegistryToDisk(data: Registry): void {
  const path = registryPath();
  const tmp = path + ".tmp";
  try {
    writeFileSync(tmp, YAML.stringify(data));
    renameSync(tmp, path);
  } finally {
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch {}
  }
}

export async function writeRegistry(data: Registry): Promise<void> {
  ensureStateDir();
  const fd = await acquireLock();
  try {
    writeRegistryToDisk(data);
  } finally {
    releaseLock(fd);
  }
}

/**
 * Run fn under a single registry lock that wraps load → mutate → write.
 * Eliminates the lost-update race that occurs when separate loadRegistry()
 * and writeRegistry() calls interleave between concurrent processes.
 *
 * fn receives a fresh Registry read from disk inside the lock. Whatever
 * registry it returns is written back. fn must be synchronous-ish — keep
 * the work tight to minimize lock hold time. Long-running probes should
 * happen BEFORE this call; the closure just applies the resulting deltas.
 */
export async function withRegistryLock<T>(
  fn: (reg: Registry) => { reg: Registry; result: T } | Promise<{ reg: Registry; result: T }>,
): Promise<T> {
  ensureStateDir();
  const fd = await acquireLock();
  try {
    const reg = readRegistryFromDisk();
    const { reg: nextReg, result } = await fn(reg);
    writeRegistryToDisk(nextReg);
    return result;
  } finally {
    releaseLock(fd);
  }
}
