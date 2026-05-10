import type { PrimitiveResult } from '../types.js';

export function emitJson(payload: PrimitiveResult): void {
  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
}
