import { realpathSync } from "fs";
import { SKILL_DIR } from "../registry.js";
import type { PrimitiveResult } from '../types.js';

export function handleUpdate(_args: Record<string, never>): { code: number; payload: PrimitiveResult } {
  let resolvedSkill: string | null = null;

  try {
    resolvedSkill = realpathSync(SKILL_DIR);
  } catch {
    resolvedSkill = SKILL_DIR;
  }

  const command = "Pull the Git repository that contains this skill, then run bun install in its skills/agent-comms directory.";

  return {
    code: 0,
    payload: {
      primitive: "update",
      status: "ok",
      result: {
        install_method: "manual",
        skill_path: resolvedSkill,
        suggested_command: command,
      },
      error: null,
    },
  };
}
