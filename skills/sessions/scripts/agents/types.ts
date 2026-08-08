export interface AgentSpawnOpts {
  name: string;        // tmux session name + likely registry name
  task: string;        // human description, also used as RC title where applicable
  repo?: string;       // user-provided cwd; adapter may ignore or override
  resume?: string;     // resume-target for agents that support it (default: name when --resume flag passed)
  rawArgs?: string[];  // extra args passed by user to forward verbatim
}

export interface AgentSpawnResult {
  cwd: string;          // resolved working directory for tmux new-session -c
  cmd: string;          // shell command for tmux to run (tmux shell-evaluates this)
  registryCmd: string;  // command to persist in registry — used by resurrect; usually equal to cmd
  /** True when this Claude launch explicitly enables Remote Control. */
  remoteControl?: boolean;
  postSpawn?: (sessionName: string, socket?: string) => Promise<void>;
}

export interface AgentAdapter {
  name: string;            // 'claude', 'codex', 'hermes', 'openclaw', 'shell'
  describe: string;        // one-line user-facing description for `--help`
  buildSpawn: (opts: AgentSpawnOpts, home?: string) => AgentSpawnResult;
  detectsExisting?: (name: string, home?: string) => Promise<{ found: boolean; cwd?: string; meta?: unknown }>;
}

/**
 * One agent process running inside one tmux pane.
 *
 * Persistent identity = (window_index, pane_index) plus the agent-specific id.
 * `pane_id` is a runtime cache (tmux %47-style) that resets across server
 * restart; reconciliation refreshes it from live tmux on every list.
 */
export interface AgentSession {
  /** tmux pane id, e.g. "%47". Runtime-only; refreshed on each reconcile. */
  pane_id: string | null;
  /** Persistent pane coordinates within the tmux session. */
  window_index: number;
  pane_index: number;
  /** Detected agent type. */
  type: 'claude' | 'codex' | 'hermes' | 'openclaw' | 'cursor';
  /**
   * Agent-specific session UUID:
   *  - claude: jsonl filename (e.g. "786513af-c877-49ee-a00e-c623ad921c01")
   *  - codex: rollout filename uuid (or null if heuristic disabled / unmatched)
   *  - hermes: null until Hermes exposes durable session ids for live panes
   *  - openclaw: resume name (also the human-facing label)
   *  - cursor: cursor-agent session id (null until cursor exposes one)
   *
   * "pending" is reserved for claude sessions whose ~/.claude/sessions/<pid>.json
   * has not yet been written. Migration tooling treats "pending" the same as null.
   */
  id: string | null | 'pending';
  /** Agent process id used to distinguish a restart in the same tmux pane. */
  process_id?: number | null;
  /** Stable process start timestamp used with process_id to detect PID reuse. */
  process_started_at?: string | null;
  /**
   * Claude bridge name (--remote-control value). null when the session was
   * launched without --remote-control (which is the default — see
   * agent-comms paste-buffer compatibility documentation).
   * Only meaningful for type === 'claude'.
   */
  bridge?: string | null;
  /** cwd of the agent process at launch (for claude --resume scoping). */
  cwd: string | null;
  /** ISO-8601 UTC of detection insert (not process start — we may detect mid-life). */
  detected_at: string;
}

/**
 * Inputs to a detector — everything an adapter needs to identify the agent
 * running in one tmux pane without itself shelling out (callers do the shell
 * work and pass the results in, so detectors are pure functions for testing).
 */
export interface DetectInput {
  /** tmux pane_id (e.g. "%47") — passed back into the AgentSession output. */
  pane_id: string;
  /** Persistent coordinates. */
  window_index: number;
  pane_index: number;
  /** Foreground process pid for the pane. */
  pane_pid: number;
  /**
   * Output of `ps -ax -o pid,ppid,args` for the entire system, captured once
   * by the caller and passed in. Detectors filter this to find the relevant
   * descendant of pane_pid. This way callers run ps once per reconciliation,
   * not once per pane.
   */
  ps_lines: PsRow[];
  /** Now. Caller passes in for deterministic tests. */
  now_iso: string;
}

export interface PsRow {
  pid: number;
  ppid: number;
  /** `ps lstart` value; optional for detector fixtures and legacy callers. */
  started_at?: string;
  args: string;
}

/**
 * Detector contract. Returns null when the adapter does not own this pane
 * (e.g., the claude detector returns null when the pane is running codex).
 * Returns AgentSession when it identifies its agent type for this pane.
 */
export interface AgentDetector {
  detect(input: DetectInput): AgentSession | null;
}

/**
 * Walk descendants of `root_pid` from a flat ps table. Returns pids in
 * BFS order. Used by detectors to find the agent process under a pane shell.
 */
export function descendantsOf(root_pid: number, ps: PsRow[]): PsRow[] {
  const byParent = new Map<number, PsRow[]>();
  for (const row of ps) {
    const arr = byParent.get(row.ppid) ?? [];
    arr.push(row);
    byParent.set(row.ppid, arr);
  }
  const out: PsRow[] = [];
  const queue: number[] = [root_pid];
  while (queue.length) {
    const pid = queue.shift()!;
    for (const child of byParent.get(pid) ?? []) {
      out.push(child);
      queue.push(child.pid);
    }
  }
  return out;
}

/**
 * Common deny-list — desktop helpers, IDE-spawned subprocesses, etc.
 * Detectors apply this filter before claiming a pid.
 */
export function isDeniedBinary(args: string): boolean {
  return /Claude Helper|Claude\.app\/|Cursor Helper|Cursor\.app\/|node\s+\/Applications\//.test(args);
}
