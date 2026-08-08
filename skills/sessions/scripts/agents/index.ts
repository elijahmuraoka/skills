import type { AgentAdapter, AgentSession, DetectInput } from './types.js';
import { shellAdapter } from './shell.js';
import { claudeAdapter } from './claude.js';
import { codexAdapter } from './codex.js';
import { hermesAdapter } from './hermes.js';
import { openclawAdapter } from './openclaw.js';
import { cursorAdapter } from './cursor.js';
import { claudeDetector } from './claude.js';
import { codexDetector } from './codex.js';
import { hermesDetector } from './hermes.js';
import { openclawDetector } from './openclaw.js';
import { cursorDetector } from './cursor.js';

const REGISTRY: Record<string, AgentAdapter> = {
  shell: shellAdapter,
  claude: claudeAdapter,
  codex: codexAdapter,
  hermes: hermesAdapter,
  openclaw: openclawAdapter,
  cursor: cursorAdapter,
};

export function getAdapter(name: string): AgentAdapter | null {
  return REGISTRY[name] ?? null;
}

export function listAdapterNames(): string[] {
  return Object.keys(REGISTRY);
}

const DETECTORS = [claudeDetector, codexDetector, hermesDetector, openclawDetector, cursorDetector];

/**
 * Run every detector against a pane; return the first non-null match.
 * Order matters when binaries overlap (e.g., a node process that wraps
 * codex must be claimed by codex, not as a generic "node"). Detectors
 * are responsible for being specific enough to avoid false positives.
 */
export function detectAgentInPane(input: DetectInput): AgentSession | null {
  for (const det of DETECTORS) {
    const result = det.detect(input);
    if (result) return result;
  }
  return null;
}

export { shellAdapter, claudeAdapter, codexAdapter, hermesAdapter, openclawAdapter, cursorAdapter };
export type { AgentAdapter, AgentSpawnOpts, AgentSpawnResult } from './types.js';
