import { writeFileSync } from "fs";
import { join } from "path";
import { RESPONSES_DIR, ensureStateDir } from './registry.js';

export interface TruncateResult {
  text: string;
  truncated: boolean;
  full_response_path: string | null;
}

export function truncateResponse(text: string, maxBytes: number, agent: string): TruncateResult {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false, full_response_path: null };
  }
  ensureStateDir();
  const path = join(RESPONSES_DIR, `${Date.now()}-${agent}.txt`);
  writeFileSync(path, text);
  // Walk backwards to a UTF-8 codepoint boundary so we don't emit U+FFFD
  // for a partial char. UTF-8 continuation bytes have top bits 10xxxxxx (0x80-0xBF).
  let cut = maxBytes;
  while (cut > 0 && (buf[cut] & 0xc0) === 0x80) {
    cut--;
  }
  const head = buf.subarray(0, cut).toString("utf8");
  return {
    text: head + `\n\n[TRUNCATED: ${buf.byteLength} bytes, full response at ${path}]`,
    truncated: true,
    full_response_path: path,
  };
}
