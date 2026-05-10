import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync } from "fs";
import { join, basename, dirname } from "path";
import { homedir } from "os";
import { parse as parseToml, stringify as stringifyToml } from "@iarna/toml";
import { BACKUPS_DIR, ensureStateDir } from '../registry.js';
import type { PrimitiveResult } from '../types.js';

interface Target {
  name: string;
  path: string;
  format: "json" | "toml";
  serversKey: string;
}

const TARGETS: Target[] = [
  { name: "claude", path: join(homedir(), ".claude", "settings.json"), format: "json", serversKey: "mcpServers" },
  { name: "codex", path: join(homedir(), ".codex", "config.toml"), format: "toml", serversKey: "mcp_servers" },
  { name: "cursor", path: join(homedir(), ".cursor", "mcp.json"), format: "json", serversKey: "mcpServers" },
];

const SERVERS: Record<string, { command: string; args: string[] }> = {
  openclaw: { command: "openclaw", args: ["mcp", "serve"] },
  codex: { command: "codex", args: ["mcp-server"] },
  claude: { command: "claude", args: ["mcp", "serve"] },
};

function readConfig(path: string, format: "json" | "toml"): Record<string, unknown> {
  if (!existsSync(path)) return {};
  const raw = readFileSync(path, "utf8");
  return format === "json" ? (JSON.parse(raw || "{}") as Record<string, unknown>) : (parseToml(raw) as Record<string, unknown>);
}

function writeConfig(path: string, data: Record<string, unknown>, format: "json" | "toml"): void {
  mkdirSync(dirname(path), { recursive: true });
  const content = format === "json" ? JSON.stringify(data, null, 2) : stringifyToml(data as never);
  const tmp = path + ".tmp";
  writeFileSync(tmp, content);
  // atomic rename
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require("fs");
  fs.renameSync(tmp, path);
}

export async function handleSetupMcp(args: { dryRun?: boolean; target?: string; yes?: boolean }): Promise<{ code: number; payload: PrimitiveResult }> {
  ensureStateDir();

  // Running-inside-target detection. If we detect we're running inside one of
  // the targets we're about to modify, warn the user (non-dry-run only) and
  // require --yes to confirm.
  if (!args.dryRun) {
    const insideTargets: string[] = [];
    for (const [envName, target] of [
      ["CLAUDE_CODE_ENTRYPOINT", "claude"],
      ["CLAUDECODE", "claude"],
      ["CODEX_HOME", "codex"],
      ["CODEX_SESSION_ID", "codex"],
      ["CURSOR_TRACE_ID", "cursor"],
    ] as const) {
      if (process.env[envName] && (!args.target || args.target === target)) {
        if (!insideTargets.includes(target)) insideTargets.push(target);
      }
    }
    if (insideTargets.length > 0 && !args.yes) {
      return {
        code: 1,
        payload: {
          primitive: "setup-mcp",
          status: "error",
          result: {
            detected_host: insideTargets,
            message: `Detected running inside ${insideTargets.join(", ")}. Changes require a restart to take effect. Re-run with --yes to proceed, or use --dry-run to preview.`,
          },
          error: {
            code: "EXEC_FAILED",
            message: `setup-mcp refused to modify config of running host: ${insideTargets.join(", ")}`,
            remediation: "Re-run with --yes after confirming you understand the restart is needed.",
            auto_fixable: false,
          },
        },
      };
    }
  }

  const timestamp = String(Date.now());
  const plans: Array<{
    target: string; path: string; format: string;
    servers_added: string[]; servers_already_present: string[];
    backup_path: string | null;
    before: Record<string, unknown>; after: Record<string, unknown>;
  }> = [];

  for (const t of TARGETS) {
    if (args.target && t.name !== args.target) continue;
    const current = readConfig(t.path, t.format);
    const existing = ((current as Record<string, Record<string, unknown>>)[t.serversKey]) ?? {};
    const toAdd: Record<string, { command: string; args: string[] }> = {};
    for (const [name, cfg] of Object.entries(SERVERS)) if (name !== t.name) toAdd[name] = cfg;
    // Preserve user-defined MCP servers — only add ours if a key isn't already present.
    const merged = { ...toAdd, ...existing } as Record<string, unknown>;
    const next: Record<string, unknown> = { ...current, [t.serversKey]: merged };
    const added = Object.keys(toAdd).filter((k) => !(k in existing));
    const alreadyPresent = Object.keys(toAdd).filter((k) => k in existing);

    let backupPath: string | null = null;
    if (!args.dryRun && existsSync(t.path)) {
      const backupDir = join(BACKUPS_DIR, timestamp);
      mkdirSync(backupDir, { recursive: true });
      backupPath = join(backupDir, basename(t.path));
      copyFileSync(t.path, backupPath);
      try {
        const { chmodSync } = require("fs") as typeof import("fs");
        chmodSync(backupPath, 0o600);
      } catch {}
      writeConfig(t.path, next, t.format);
    } else if (!args.dryRun) {
      writeConfig(t.path, next, t.format);
    }

    plans.push({
      target: t.name, path: t.path, format: t.format,
      servers_added: added, servers_already_present: alreadyPresent,
      backup_path: backupPath,
      before: current, after: next,
    });
  }

  return {
    code: 0,
    payload: {
      primitive: "setup-mcp",
      status: "ok",
      result: args.dryRun ? { dry_run: true, plans } : { dry_run: false, applied: plans, next_steps: ["Restart Claude Code / Codex / Cursor to pick up MCP servers", "Verify with: agent-comms health --deep"] },
      error: null,
    },
  };
}
