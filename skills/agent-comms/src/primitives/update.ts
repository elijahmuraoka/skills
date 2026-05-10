import { existsSync, realpathSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import { SKILL_DIR } from "../registry.js";
import type { PrimitiveResult } from '../types.js';

export function handleUpdate(_args: Record<string, never>): { code: number; payload: PrimitiveResult } {
  const homeDir = homedir();
  let method: "tomoji-toolkit" | "standalone" | "unknown" = "unknown";
  let resolvedSkill: string | null = null;

  try {
    resolvedSkill = realpathSync(SKILL_DIR);
  } catch {
    resolvedSkill = SKILL_DIR;
  }

  const tomojiClone = join(homeDir, "repos", "tomoji-toolkit");
  const standaloneClone = join(homeDir, ".agent-comms-install", "tomoji-toolkit");

  if (resolvedSkill.startsWith(tomojiClone)) method = "tomoji-toolkit";
  else if (resolvedSkill.startsWith(standaloneClone)) method = "standalone";

  const commands = {
    "tomoji-toolkit": "cd ~/repos/tomoji-toolkit && tomoji update --sync-only",
    "standalone": `cd ${standaloneClone} && git pull && bun install`,
    "unknown": "Could not auto-detect install method. Run git pull in your agent-comms clone, then bun install. Bun is required.",
  };

  return {
    code: 0,
    payload: {
      primitive: "update",
      status: "ok",
      result: {
        install_method: method,
        skill_path: resolvedSkill,
        suggested_command: commands[method],
      },
      error: null,
    },
  };
}
