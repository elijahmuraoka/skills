import type { AgentPasteAdapter } from "./types.ts";

// Adapter registry storage. Iteration order matters: first matching detect()
// wins. We enforce a canonical order independent of import order so direct
// adapter-module imports (in tests) don't shuffle the list relative to
// loading via `./index.ts`.
//
// Canonical order — claude before the node-disambiguated trio because
// claude has the most specific detector (literal binary or version regex);
// node-based adapters have overlapping `node` matches and rely on banner
// disambiguation to be mutually exclusive, so the order among them is
// stable but doesn't affect correctness.
const CANONICAL_ORDER: AgentPasteAdapter["name"][] = [
  "claude",
  "hermes",
  "codex",
  "openclaw",
  "cursor",
];

const adapters: AgentPasteAdapter[] = [];

function canonicalIndex(name: AgentPasteAdapter["name"]): number {
  const i = CANONICAL_ORDER.indexOf(name);
  // Names not in CANONICAL_ORDER (test-only adapters) sort to the end in
  // registration order.
  return i === -1 ? CANONICAL_ORDER.length : i;
}

export function pickAdapter(
  paneCmd: string | null,
  captureSample: string,
): AgentPasteAdapter | null {
  for (const adapter of adapters) {
    if (adapter.detect(paneCmd, captureSample)) return adapter;
  }
  return null;
}

export function listAdapterNames(): AgentPasteAdapter["name"][] {
  return adapters.map((a) => a.name);
}

/**
 * Internal — called by sibling adapter modules at import time. Idempotent:
 * if an adapter with the same `name` is already registered, the call is a
 * no-op. Guards against double-registration from test setups that import
 * individual adapter files directly while the index has also pulled them in.
 *
 * Inserts at the canonical index for stable iteration order regardless of
 * which test file imported which adapter module first.
 */
export function _registerAdapter(adapter: AgentPasteAdapter): void {
  if (adapters.some((a) => a.name === adapter.name)) return;
  const targetIdx = canonicalIndex(adapter.name);
  // Find the insertion point: first existing adapter whose canonical index
  // is greater than this one's. If none, push to the end.
  const insertAt = adapters.findIndex((a) => canonicalIndex(a.name) > targetIdx);
  if (insertAt === -1) adapters.push(adapter);
  else adapters.splice(insertAt, 0, adapter);
}
