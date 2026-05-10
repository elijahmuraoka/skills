import pc from "picocolors";
import type { PrimitiveResult } from '../types.js';

export function emitText(payload: PrimitiveResult): void {
  const mark = payload.status === "ok" ? pc.green("✓") : payload.status === "partial" ? pc.yellow("~") : pc.red("✗");
  process.stdout.write(`${mark} ${pc.bold(payload.primitive)}: ${payload.status}\n`);
  if (payload.error) {
    process.stdout.write(`  ${pc.red(payload.error.code)}: ${payload.error.message}\n`);
    if (payload.error.remediation) process.stdout.write(`  ${pc.dim("Fix:")} ${payload.error.remediation}\n`);
  }
  if (payload.result) process.stdout.write(`  ${pc.dim(JSON.stringify(payload.result))}\n`);
}
