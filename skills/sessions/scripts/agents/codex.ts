import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentAdapter, AgentDetector, AgentSession, AgentSpawnOpts, DetectInput } from './types.js';
import { shellJoin } from './shell-command.js';
import { descendantsOf, isDeniedBinary } from './types.js';

export interface LocatedCodexSession {
  cwd: string;
  id: string;
  file: string;
}

export function locateCodexSession(threadName: string, home: string = os.homedir()): LocatedCodexSession | null {
  const indexPath = path.join(home, '.codex', 'session_index.jsonl');
  if (!fs.existsSync(indexPath)) return null;
  const lines = fs.readFileSync(indexPath, 'utf8').split('\n').filter(Boolean);
  let best: { id: string; updated: string } | null = null;
  for (const line of lines) {
    try {
      const entry = JSON.parse(line) as { id: string; thread_name: string; updated_at: string };
      if (entry.thread_name === threadName) {
        if (!best || entry.updated_at > best.updated) {
          best = { id: entry.id, updated: entry.updated_at };
        }
      }
    } catch {
      /* skip unparseable */
    }
  }
  if (!best) return null;
  // Find the session file under ~/.codex/sessions/<year>/<id>.jsonl
  const sessionsRoot = path.join(home, '.codex', 'sessions');
  if (!fs.existsSync(sessionsRoot)) return null;
  let yearDirs: string[];
  try {
    yearDirs = fs.readdirSync(sessionsRoot);
  } catch {
    return null;
  }
  for (const yearDir of yearDirs) {
    const yearPath = path.join(sessionsRoot, yearDir);
    let stat;
    try {
      stat = fs.statSync(yearPath);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    const file = path.join(yearPath, `${best.id}.jsonl`);
    if (!fs.existsSync(file)) continue;
    try {
      const firstLine = fs.readFileSync(file, 'utf8').split('\n', 1)[0];
      const meta = JSON.parse(firstLine) as { type?: string; payload?: { cwd?: string } };
      if (meta.type === 'session_meta' && meta.payload?.cwd) {
        return { cwd: meta.payload.cwd, id: best.id, file };
      }
    } catch {
      /* skip unparseable */
    }
  }
  return null;
}

export const codexAdapter: AgentAdapter = {
  name: 'codex',
  describe: "Spawn OpenAI Codex; with --resume <thread_name>, auto-locates the session's original cwd.",
  buildSpawn: (opts: AgentSpawnOpts, home: string = os.homedir()) => {
    const parts: string[] = ['codex'];
    if (opts.resume) {
      parts.push('resume', opts.resume);
    }
    if (opts.rawArgs && opts.rawArgs.length > 0) {
      parts.push(...opts.rawArgs);
    }
    let cwd = opts.repo ?? os.homedir();
    if (opts.resume) {
      const located = locateCodexSession(opts.resume, home);
      if (located) cwd = located.cwd;
    }
    const cmd = shellJoin(parts);
    return { cwd, cmd, registryCmd: cmd };
  },
};

export const codexDetector: AgentDetector = {
  detect(input: DetectInput): AgentSession | null {
    const root = input.ps_lines.find((r) => r.pid === input.pane_pid);
    const candidates = root ? [root, ...descendantsOf(input.pane_pid, input.ps_lines)] : [];
    // codex CLI is `node /opt/homebrew/bin/codex` or via the package binary.
    const found = candidates.find((r) => {
      if (isDeniedBinary(r.args)) return false;
      return /(^|\/)codex(\s|$)|node .*\/codex/.test(r.args);
    });
    if (!found) return null;
    return {
      pane_id: input.pane_id,
      window_index: input.window_index,
      pane_index: input.pane_index,
      type: 'codex',
      // Phase 6 will extract the rollout uuid via the most-recently-modified
      // ~/.codex/sessions/.../*.jsonl heuristic. For now, leave null.
      id: null,
      cwd: null,
      detected_at: input.now_iso,
    };
  },
};
