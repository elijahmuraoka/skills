import { rmSync, existsSync, readFileSync, writeFileSync, readdirSync, copyFileSync, statSync, realpathSync } from "fs";
import { join, basename } from "path";
import { homedir, tmpdir } from "os";
import { STATE_DIR, BACKUPS_DIR } from '../registry.js';
import { closeDb } from '../state.js';
import type { PrimitiveResult } from '../types.js';

const TARGETS = [
  { path: join(homedir(), ".claude", "settings.json") },
  { path: join(homedir(), ".codex", "config.toml") },
  { path: join(homedir(), ".cursor", "mcp.json") },
];

function latestBackupDir(): string | null {
  if (!existsSync(BACKUPS_DIR)) return null;
  const entries = readdirSync(BACKUPS_DIR)
    .map((d) => ({ d, mtime: statSync(join(BACKUPS_DIR, d)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  return entries.length > 0 ? join(BACKUPS_DIR, entries[0].d) : null;
}

export function handleUninstall(_args: { force?: boolean }): { code: number; payload: PrimitiveResult } {
  const restored: string[] = [];
  const dir = latestBackupDir();
  if (dir) {
    for (const t of TARGETS) {
      const candidate = join(dir, basename(t.path));
      if (existsSync(candidate)) {
        copyFileSync(candidate, t.path);
        restored.push(t.path);
      }
    }
  }
  // Safety: only delete if STATE_DIR resolves to a sane location.
  // Default is `~/.agent-comms`. AGENT_COMMS_STATE_DIR can override (for tests),
  // but uninstall refuses to delete unless it's under $HOME and basename is .agent-comms,
  // OR a path under the system tmpdir (for tests using mkdtempSync).
  const home = homedir();
  const tmp = (() => { try { return realpathSync(tmpdir()); } catch { return "/tmp"; } })();
  let resolved: string;
  try {
    resolved = existsSync(STATE_DIR) ? realpathSync(STATE_DIR) : STATE_DIR;
  } catch {
    resolved = STATE_DIR;
  }
  const basename_ = basename(resolved);
  const underHome = resolved.startsWith(home + "/") && basename_ === ".agent-comms";
  const underTmp = resolved.startsWith(tmp + "/");
  if (!underHome && !underTmp) {
    return {
      code: 1,
      payload: {
        primitive: "uninstall",
        status: "error",
        result: { resolved_path: resolved, refused: true },
        error: {
          code: "EXEC_FAILED",
          message: `Refusing to delete '${resolved}' — STATE_DIR must be under $HOME with basename '.agent-comms', or under /tmp for tests.`,
          remediation: "Unset AGENT_COMMS_STATE_DIR or set it to a path under $HOME/.agent-comms.",
          auto_fixable: false,
        },
      },
    };
  }
  // Close cached DB handle before unlinking the file — otherwise subsequent
  // calls (in tests, or hypothetical post-uninstall ops) hand back a closed
  // handle pointing at a now-unlinked file.
  closeDb();
  if (existsSync(STATE_DIR)) rmSync(STATE_DIR, { recursive: true, force: true });
  return {
    code: 0,
    payload: {
      primitive: "uninstall", status: "ok",
      result: { state_dir_removed: true, mcp_configs_restored: restored },
      error: null,
    },
  };
}
