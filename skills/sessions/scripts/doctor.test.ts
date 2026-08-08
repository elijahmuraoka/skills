import { describe, expect, it } from 'vitest';
import {
  diagnosePane,
  flushStuck,
  isStuck,
  runDoctorCore,
  type DoctorDeps,
  type DoctorTarget,
  type PaneIO,
} from './doctor.js';

// --- realistic pane fixtures (mirroring real `tmux capture-pane -p` output) ---
// The footer (last few lines) is what classification keys off.

const WORKING = `
  The recursive resolver returns the IP address to the client.
✻ Churned for 15s
────────────────────────────────────────────── mysess ──
❯
──────────────────────────────────────────────
  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt    ◉ xhigh · /effort
`;

const IDLE_EMPTY = `
  Here is the summary you asked for.
✻ Brewed for 43s
────────────────────────────────────────────── llm-seo ──
❯
──────────────────────────────────────────────
  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents                    /rc
`;

const STUCK_DRAFT = `
  Next: go with the hybrid — core skeleton in the main file.
✻ Brewed for 43s
────────────────────────────────────────────── core-agents-md ──
❯ go with your recommendations and finalize the /do prompt
──────────────────────────────────────────────
  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents                    /rc
`;

const STUCK_QUEUED = `
  Answer the 4 red ones and everything else proceeds on rails.
────────────────────────────────────────────── task-manager ──
❯
──────────────────────────────────────────────
  ⏵⏵ auto mode on (shift+tab to cycle) · new task? Press up to edit queued messages
`;

const DIALOG_OPEN = `
────────────────────────────────────────────── mysess ──

  Remote Control

  This session is available in the Claude mobile app and at
  https://claude.ai/code/session_011HGcySzxyyx2cMnjhNHEfP.

    Disconnect this session
    Show QR code  Scan with your phone to open this session
  ❯ Continue

  Enter to select · Esc to continue
`;

const MENU_RESUME = `
────────────────────────────────────────────── mysess ──
❯ 1. Resume from summary (recommended)
    2. Resume full session as-is
    3. Don't ask me again
  Enter to confirm · Esc to cancel
`;

// A tool-permission prompt (the B1 hazard): a numbered selector where a stray
// Enter would auto-approve a live edit. Must NOT be seen as a draft.
const PERMISSION_PROMPT = `
  Claude wants to edit skills/sessions/scripts/cli.ts
  ❯ 1. Yes
    2. Yes, and don't ask again this session
    3. No, and tell Claude what to do differently
  Enter to confirm · Esc to cancel
`;

// The M1 hazard: an idle-empty composer whose TRANSCRIPT quotes every trigger
// word. Footer-scoped classification must still read this as idle-empty.
const TRANSCRIPT_TRAPS = `
  I flushed the queued messages; "esc to interrupt" was showing, and the
  Remote Control dialog with "Disconnect this session" / "Scan with your phone".
  "Press up to edit queued messages" is the footer hint I described.
✻ Brewed for 12s
────────────────────────────────────────────── evals ──
❯
──────────────────────────────────────────────
  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents                    /rc
`;

// Working session that also shows a queued indicator: working must win.
const WORKING_WITH_QUEUE = `
  Reading 1 file…
· Razzle-dazzling… (47s · still thinking)
────────────────────────────────────────────── task-manager ──
❯
──────────────────────────────────────────────
  ⏵⏵ auto mode on · esc to interrupt · new task? Press up to edit queued messages
`;

const BLANK = '\n   \n   \n';

// Real layouts on an 80-col pane: the footer wraps to multiple physical lines
// and the agent-status tray renders BELOW the mode line. A fixed-height footer
// window would miss the composer / "esc to interrupt"; anchoring on the mode
// line must not.
const WRAPPED_FOOTER_DRAFT = `
  Some prior assistant output here.
────────────────────────────────────────────── design-os ──
❯ read the Design Book and reconcile it against what I built
──────────────────────────────────────────────
  ⏵⏵ auto mode on (shift+tab to cycle) ·
  ← for agents · new task? /clear to save 40k tokens
  ⏺ main
  ◯ general-purpose · exploring
`;

const WORKING_WITH_TRAY = `
  …generating a long answer…
────────────────────────────────────────────── s ──
❯
──────────────────────────────────────────────
  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt
  ⏺ main
  ◯ general-purpose · exploring the codebase
`;

// MAJOR 1 hazard: a transcript that quotes a footer token, with a fake "❯"
// draft, sitting directly ABOVE a live permission prompt. The footer anchor
// would pick the transcript line; the footer-region selector check must then
// route to menu so --fix never Enters the permission prompt.
const FAKE_ANCHOR_OVER_DIALOG = `
  Pasted capture: "⏵⏵ auto mode on (shift+tab to cycle) · ← for agents · /rc"
❯ this looks like a draft but it is transcript
  Claude wants to run: rm -rf /tmp/scratch
  ❯ 1. Yes
    2. No, tell Claude what to do differently
  Enter to confirm · Esc to cancel
`;

// A real composer whose typed message happens to look like a menu option — it
// is still the user's draft, and must be flushable (a common remote nudge).
const OPTION_LOOKING_DRAFT = `
────────────────────────────────────────────── s ──
❯ 1. Yes, apply this
──────────────────────────────────────────────
  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents
`;

// NEW-1: a pasted capture in NATURAL order (❯ draft ABOVE its quoted ⏵⏵ footer)
// sitting above a real permission prompt that has numbered options and NO
// "Enter to…/Esc to…" hint line. The below-anchor "❯"/numbered lines must give
// it away as a menu so --fix never Enters the prompt.
const PASTED_CAPTURE_OVER_PROMPT = `
❯ what does this footer mean?
  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents · /rc
──────────────────────────────
  Claude wants to run: rm -rf /tmp/scratch
❯ 1. Yes  (enter)
  2. No  (esc)
`;

// NEW-2: a queued indicator AND a non-empty composer. Draft wins (Enter submits
// it and wakes the loop) so /rc is never typed into a non-empty composer.
const QUEUED_WITH_DRAFT = `
  Prior output.
────────────────────────────────────────────── task-manager ──
❯ actually, do the other thing first
──────────────────────────────────────────────
  ⏵⏵ auto mode on (shift+tab to cycle) · new task? Press up to edit queued messages
`;

// NEW-3: the most common stranded remote nudge — a bare "continue".
const CONTINUE_DRAFT = `
  Want me to proceed?
────────────────────────────────────────────── s ──
❯ continue
──────────────────────────────────────────────
  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents
`;

// Round-5 MAJOR-1: modern permission prompts render options inside box-drawing
// ("│ ❯ 1. Yes"). Standalone (no composer footer) → must be menu, not unknown.
const BORDERED_PERMISSION = `
────────────────────────────────────────────── s ──
  Claude wants to edit skills/sessions/scripts/cli.ts
╭──────────────────────────────────────────────╮
│ ❯ 1. Yes                                       │
│   2. No, tell Claude what to do differently    │
╰──────────────────────────────────────────────╯
`;

// A pasted-capture fake anchor sitting above a BORDERED permission prompt.
const PASTED_CAPTURE_OVER_BORDERED = `
❯ what does this footer mean?
  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents · /rc
  Claude wants to run: rm -rf /tmp/scratch
╭──────────────────────╮
│ ❯ 1. Yes             │
│   2. No              │
╰──────────────────────╯
`;

// Round-7 blocker: Claude Code renders a model-SUGGESTED reply as dim "ghost
// text" (SGR 2) in the composer. With `capture-pane -e` we can see the dim, and
// must treat it as empty — it is not a user draft. \x1b[2m = dim, \x1b[22m = reset.
const GHOST_SUGGESTION = `
  Want me to proceed with the migration?
────────────────────────────────────────────── s ──
❯ \x1b[2mgo ahead\x1b[22m
──────────────────────────────────────────────
  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents
`;

// Whole composer line dim (dim starts before the glyph).
const GHOST_WHOLE_LINE = `
────────────────────────────────────────────── s ──
\x1b[2m❯ send the PR link when the review lands\x1b[22m
──────────────────────────────────────────────
  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents
`;

// Same text as GHOST_SUGGESTION but genuinely typed (non-dim) → a real draft.
const TYPED_DRAFT_NONDIM = `
  Want me to proceed with the migration?
────────────────────────────────────────────── s ──
❯ go ahead
──────────────────────────────────────────────
  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents
`;

// Round-8 BLOCKER 1: on current Claude Code the queued indicator is a DIM
// composer placeholder, not a footer note.
const DIM_QUEUED_PLACEHOLDER = `
  Prior output.
────────────────────────────────────────────── task-manager ──
❯ \x1b[2mPress up to edit queued messages\x1b[22m
──────────────────────────────────────────────
  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents
`;

// The real 2.1.218 ghost shape: a 256-colour set (38;5;246) THEN dim (2).
const REAL_GHOST_256 = `
────────────────────────────────────────────── s ──
\x1b[38;5;246m❯ \x1b[2m\x1b[39mgo ahead and ship it\x1b[0m
──────────────────────────────────────────────
  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents
`;

// A typed draft coloured with palette index 2 (green) — NOT dim → real draft.
const PALETTE_GREEN_DRAFT = `
────────────────────────────────────────────── s ──
\x1b[38;5;2m❯ ship it now\x1b[0m
──────────────────────────────────────────────
  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents
`;

// A slash-command draft (may have a command autocomplete popover open).
const SLASH_COMMAND_DRAFT = `
────────────────────────────────────────────── s ──
❯ /clear
──────────────────────────────────────────────
  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents
`;

describe('diagnosePane', () => {
  it('classifies a generating session as working', () => {
    expect(diagnosePane(WORKING).health).toBe('working');
  });

  it('working takes precedence over a queued indicator', () => {
    expect(diagnosePane(WORKING_WITH_QUEUE).health).toBe('working');
  });

  it('classifies an idle empty composer as idle-empty', () => {
    expect(diagnosePane(IDLE_EMPTY).health).toBe('idle-empty');
  });

  it('detects a stranded draft and returns its text', () => {
    const d = diagnosePane(STUCK_DRAFT);
    expect(d.health).toBe('stuck-draft');
    expect(d.draft).toBe('go with your recommendations and finalize the /do prompt');
  });

  it('detects an idle queued-but-unflushed message', () => {
    expect(diagnosePane(STUCK_QUEUED).health).toBe('stuck-queued');
  });

  it('does NOT mistake the Remote Control dialog for a draft', () => {
    expect(diagnosePane(DIALOG_OPEN).health).toBe('dialog-open');
  });

  it('does NOT mistake a resume-from-summary menu for a draft', () => {
    expect(diagnosePane(MENU_RESUME).health).toBe('menu');
  });

  it('treats a tool-permission prompt as a menu, never a draft (B1)', () => {
    expect(diagnosePane(PERMISSION_PROMPT).health).toBe('menu');
  });

  it('ignores trigger words that appear only in the transcript (M1)', () => {
    // Every marker is present in the transcript, but the live state is idle.
    expect(diagnosePane(TRANSCRIPT_TRAPS).health).toBe('idle-empty');
  });

  it('reports unknown for a blank/stale capture', () => {
    expect(diagnosePane(BLANK).health).toBe('unknown');
  });

  it('finds the draft even with a wrapped footer and agent-status tray below', () => {
    const d = diagnosePane(WRAPPED_FOOTER_DRAFT);
    expect(d.health).toBe('stuck-draft');
    expect(d.draft).toBe('read the Design Book and reconcile it against what I built');
  });

  it('detects working when "esc to interrupt" sits above tray rows', () => {
    expect(diagnosePane(WORKING_WITH_TRAY).health).toBe('working');
  });

  it('routes a fake footer-anchor sitting above a real permission prompt to menu (MAJOR 1)', () => {
    expect(diagnosePane(FAKE_ANCHOR_OVER_DIALOG).health).toBe('menu');
  });

  it('routes a natural-order pasted capture above a bare numbered prompt to menu (NEW-1)', () => {
    expect(diagnosePane(PASTED_CAPTURE_OVER_PROMPT).health).toBe('menu');
  });

  it('treats an option-looking typed message as a real draft, not a menu (NEW-3)', () => {
    const d = diagnosePane(OPTION_LOOKING_DRAFT);
    expect(d.health).toBe('stuck-draft');
    expect(d.draft).toBe('1. Yes, apply this');
  });

  it('prefers the draft when a composer has both a draft and a queued indicator (NEW-2)', () => {
    const d = diagnosePane(QUEUED_WITH_DRAFT);
    expect(d.health).toBe('stuck-draft');
    expect(d.draft).toBe('actually, do the other thing first');
  });

  it('detects a bare "continue" nudge as a stranded draft (NEW-3)', () => {
    const d = diagnosePane(CONTINUE_DRAFT);
    expect(d.health).toBe('stuck-draft');
    expect(d.draft).toBe('continue');
  });

  it('classifies a standalone box-drawn permission prompt as menu (round-5 MINOR-2)', () => {
    expect(diagnosePane(BORDERED_PERMISSION).health).toBe('menu');
  });

  it('routes a fake anchor above a BORDERED permission prompt to menu (round-5 MAJOR-1)', () => {
    expect(diagnosePane(PASTED_CAPTURE_OVER_BORDERED).health).toBe('menu');
  });

  it('treats a dim ghost suggestion as an empty composer, not a draft (round-7 blocker)', () => {
    expect(diagnosePane(GHOST_SUGGESTION).health).toBe('idle-empty');
  });

  it('treats a fully-dim ghost line as an empty composer', () => {
    expect(diagnosePane(GHOST_WHOLE_LINE).health).toBe('idle-empty');
  });

  it('still detects the same text as a stranded draft when it is NOT dim (typed)', () => {
    const d = diagnosePane(TYPED_DRAFT_NONDIM);
    expect(d.health).toBe('stuck-draft');
    expect(d.draft).toBe('go ahead');
  });

  it('detects the dim composer queued placeholder as stuck-queued (round-8 BLOCKER 1)', () => {
    expect(diagnosePane(DIM_QUEUED_PLACEHOLDER).health).toBe('stuck-queued');
  });

  it('reads the real 256-colour-then-dim ghost shape as empty', () => {
    expect(diagnosePane(REAL_GHOST_256).health).toBe('idle-empty');
  });

  it('does NOT treat a palette-green (38;5;2) typed draft as dim (round-9 nit)', () => {
    const d = diagnosePane(PALETTE_GREEN_DRAFT);
    expect(d.health).toBe('stuck-draft');
    expect(d.draft).toBe('ship it now');
  });

  it('isStuck only covers the two flushable states', () => {
    expect(isStuck('stuck-draft')).toBe(true);
    expect(isStuck('stuck-queued')).toBe(true);
    for (const h of ['working', 'idle-empty', 'dialog-open', 'menu', 'unknown'] as const) {
      expect(isStuck(h)).toBe(false);
    }
  });
});

// --- orchestration with injected deps (no real tmux) ---

interface SentKey {
  paneId: string;
  keys: string;
  enter: boolean;
}

type ActivityArg = number | null | ((paneId: string) => number | null);

/** Build deps where each pane returns a scripted sequence of captures. */
function makeDeps(
  script: Record<string, string[]>,
  targets: DoctorTarget[],
  activity: ActivityArg = 999_999,
  throwFor?: string,
): { deps: DoctorDeps; sent: SentKey[]; sleeps: number[] } {
  const queues: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(script)) queues[k] = [...v];
  const sent: SentKey[] = [];
  const sleeps: number[] = [];
  const deps: DoctorDeps = {
    targets,
    capture: (paneId) => {
      if (throwFor && paneId === throwFor) throw new Error(`capture failed for ${paneId}`);
      const q = queues[paneId];
      if (!q || q.length === 0) throw new Error(`no more scripted captures for ${paneId}`);
      return q.length > 1 ? (q.shift() as string) : q[0]; // repeat last once drained
    },
    sendKeys: (paneId, keys, enter) => sent.push({ paneId, keys, enter }),
    sleep: (ms) => sleeps.push(ms),
    activityAgeMs: (paneId) => (typeof activity === 'function' ? activity(paneId) : activity),
  };
  return { deps, sent, sleeps };
}

describe('runDoctorCore (detect only)', () => {
  it('reports each session health without sending any keys', () => {
    const targets: DoctorTarget[] = [
      { name: 'a', bridge: 'a', paneId: '%1' },
      { name: 'b', bridge: 'b', paneId: '%2' },
      { name: 'c', bridge: 'c', paneId: '%3' },
    ];
    const { deps, sent } = makeDeps(
      { '%1': [WORKING], '%2': [STUCK_DRAFT], '%3': [IDLE_EMPTY] },
      targets,
    );
    const findings = runDoctorCore(deps, { fix: false });
    expect(findings.map((f) => f.health)).toEqual(['working', 'stuck-draft', 'idle-empty']);
    expect(findings.map((f) => f.initialHealth)).toEqual(['working', 'stuck-draft', 'idle-empty']);
    expect(findings[1].draft).toBe('go with your recommendations and finalize the /do prompt');
    expect(sent).toHaveLength(0);
  });

  it('reclassifies a stuck-looking pane as working when it is actively producing output (round-8 BLOCKER 2)', () => {
    const targets: DoctorTarget[] = [{ name: 'a', bridge: 'a', paneId: '%1' }];
    const { deps } = makeDeps({ '%1': [STUCK_DRAFT] }, targets, 300); // busy: activity < ACTIVE_WINDOW_MS
    const findings = runDoctorCore(deps, { fix: false });
    expect(findings[0].health).toBe('working'); // not falsely reported as stranded
  });

  it('isolates a capture failure to a single target (m2)', () => {
    const targets: DoctorTarget[] = [
      { name: 'a', bridge: 'a', paneId: '%1' },
      { name: 'b', bridge: 'b', paneId: '%2' },
    ];
    const { deps } = makeDeps({ '%1': [WORKING], '%2': [IDLE_EMPTY] }, targets, 999_999, '%1');
    const findings = runDoctorCore(deps, { fix: false });
    expect(findings[0].health).toBe('unknown'); // %1 threw → unknown, not a crash
    expect(findings[1].health).toBe('idle-empty');
  });
});

describe('runDoctorCore --fix', () => {
  it('flushes a stuck DRAFT by submitting it (Enter), never /rc', () => {
    const targets: DoctorTarget[] = [{ name: 'a', bridge: 'a', paneId: '%1' }];
    // initial, flush-first, stability, after
    const { deps, sent } = makeDeps({ '%1': [STUCK_DRAFT, STUCK_DRAFT, STUCK_DRAFT, IDLE_EMPTY] }, targets);
    const findings = runDoctorCore(deps, { fix: true });
    expect(sent).toEqual([{ paneId: '%1', keys: 'Enter', enter: false }]);
    expect(findings[0].fixed).toBe(true);
    expect(findings[0].initialHealth).toBe('stuck-draft');
    expect(findings[0].health).toBe('idle-empty');
    expect(findings[0].draft).toBeUndefined();
  });

  it('flushes a stuck QUEUED message with /rc then Esc', () => {
    const targets: DoctorTarget[] = [{ name: 'a', bridge: 'a', paneId: '%1' }];
    // initial, flush-first, stability, mid(dialog), after
    const { deps, sent } = makeDeps(
      { '%1': [STUCK_QUEUED, STUCK_QUEUED, STUCK_QUEUED, DIALOG_OPEN, IDLE_EMPTY] },
      targets,
    );
    const findings = runDoctorCore(deps, { fix: true });
    expect(sent).toEqual([
      { paneId: '%1', keys: '/rc', enter: true },
      { paneId: '%1', keys: 'Escape', enter: false },
    ]);
    expect(findings[0].fixed).toBe(true);
    expect(findings[0].initialHealth).toBe('stuck-queued');
    expect(findings[0].health).toBe('idle-empty');
  });

  it('never sends keys to a working session', () => {
    const targets: DoctorTarget[] = [{ name: 'a', bridge: 'a', paneId: '%1' }];
    const { deps, sent } = makeDeps({ '%1': [WORKING] }, targets);
    const findings = runDoctorCore(deps, { fix: true });
    expect(sent).toHaveLength(0);
    expect(findings[0].fixed).toBeUndefined();
    expect(findings[0].health).toBe('working');
  });

  it('flushStuck skips (busy) a stuck pane that produced output recently, keeping its draft (M2, finding 3)', () => {
    // (Via runDoctorCore a busy pane is reclassified to working before the flush
    // path; this exercises flushStuck's own busy guard directly.)
    const { deps } = makeDeps({ '%1': [STUCK_DRAFT] }, [], 500); // active < ACTIVE_WINDOW_MS
    const res = flushStuck(deps, '%1');
    expect(res.acted).toBe(false);
    expect(res.skipped).toBe('busy');
    // A skipped result must still carry what it is sitting on.
    expect(res.draft).toBe('go with your recommendations and finalize the /do prompt');
  });

  it('flushes a queued message that clears without opening a dialog (no stray Esc)', () => {
    const targets: DoctorTarget[] = [{ name: 'a', bridge: 'a', paneId: '%1' }];
    // initial, flush-first, stability, mid(already cleared), after
    const { deps, sent } = makeDeps({ '%1': [STUCK_QUEUED, STUCK_QUEUED, STUCK_QUEUED, IDLE_EMPTY] }, targets);
    const findings = runDoctorCore(deps, { fix: true });
    expect(sent).toEqual([{ paneId: '%1', keys: '/rc', enter: true }]); // no Escape
    expect(findings[0].fixed).toBe(true);
  });

  it('does not claim "fixed" for a session that self-resolved before acting (finding 6)', () => {
    const targets: DoctorTarget[] = [{ name: 'a', bridge: 'a', paneId: '%1' }];
    // detected stuck, but by the flush re-read it is already idle
    const { deps, sent } = makeDeps({ '%1': [STUCK_DRAFT, IDLE_EMPTY] }, targets);
    const findings = runDoctorCore(deps, { fix: true });
    expect(sent).toHaveLength(0);
    expect(findings[0].health).toBe('idle-empty');
    expect(findings[0].fixed).toBeUndefined(); // no keystroke touched it
    expect(findings[0].skipped).toBeUndefined();
  });

  it('skips (unstable) when the frame changes between the two reads (M2)', () => {
    const targets: DoctorTarget[] = [{ name: 'a', bridge: 'a', paneId: '%1' }];
    // activity unknown (null) → fall through to the stability read, which flips to working
    const { deps, sent } = makeDeps({ '%1': [STUCK_DRAFT, STUCK_DRAFT, WORKING] }, targets, null);
    const findings = runDoctorCore(deps, { fix: true });
    expect(sent).toHaveLength(0);
    expect(findings[0].skipped).toBe('unstable');
  });

  it('skips (unstable) when the draft text changes between reads — being edited (Codex hardening)', () => {
    const targets: DoctorTarget[] = [{ name: 'a', bridge: 'a', paneId: '%1' }];
    const edited = STUCK_DRAFT.replace('finalize the /do prompt', 'finalize the /do prompt now');
    const { deps, sent } = makeDeps({ '%1': [STUCK_DRAFT, STUCK_DRAFT, edited] }, targets, null);
    const findings = runDoctorCore(deps, { fix: true });
    expect(sent).toHaveLength(0);
    expect(findings[0].skipped).toBe('unstable'); // same health (stuck-draft) but text differs
  });

  it('re-checks activity right before acting and skips if the pane just went busy (Codex hardening)', () => {
    let checks = 0;
    const sent: { keys: string }[] = [];
    const io: PaneIO = {
      capture: () => STUCK_DRAFT,
      sendKeys: (_p, keys) => sent.push({ keys }),
      sleep: () => {},
      activityAgeMs: () => (++checks <= 1 ? 999_999 : 300), // idle at entry, busy at the pre-act re-check
    };
    const res = flushStuck(io, '%1');
    expect(sent).toHaveLength(0);
    expect(res.skipped).toBe('busy');
  });

  it('reports still-stuck when the flush does not clear it', () => {
    const targets: DoctorTarget[] = [{ name: 'a', bridge: 'a', paneId: '%1' }];
    const { deps, sent } = makeDeps({ '%1': [STUCK_DRAFT, STUCK_DRAFT, STUCK_DRAFT, STUCK_DRAFT] }, targets);
    const findings = runDoctorCore(deps, { fix: true });
    expect(sent).toEqual([{ paneId: '%1', keys: 'Enter', enter: false }]); // draft remedy attempted
    expect(findings[0].fixed).toBe(false);
    expect(isStuck(findings[0].health)).toBe(true);
  });
});

describe('flushStuck safety', () => {
  it('aborts without sending keys if the pane is not stuck', () => {
    const { deps, sent } = makeDeps({ '%1': [WORKING] }, []);
    const result = flushStuck(deps, '%1');
    expect(result.acted).toBe(false);
    expect(result.after).toBe('working');
    expect(sent).toHaveLength(0);
  });

  it('never auto-submits a slash-command draft — reports unsafe (Codex round-9)', () => {
    // Detection still flags it as stranded, but --fix must not press Enter (which
    // would run the command / pick an autocomplete item).
    expect(diagnosePane(SLASH_COMMAND_DRAFT).health).toBe('stuck-draft');
    const { deps, sent } = makeDeps({ '%1': [SLASH_COMMAND_DRAFT] }, []);
    const res = flushStuck(deps, '%1');
    expect(sent).toHaveLength(0);
    expect(res.skipped).toBe('unsafe');
    expect(res.draft).toBe('/clear');
  });

  it('sweeps a late-opening dialog so the session is never left parked on one', () => {
    // draft remedy sends Enter, but the final read shows a dialog → one more Esc.
    const { deps, sent } = makeDeps({ '%1': [STUCK_DRAFT, STUCK_DRAFT, DIALOG_OPEN, IDLE_EMPTY] }, []);
    const result = flushStuck(deps, '%1');
    expect(sent).toEqual([
      { paneId: '%1', keys: 'Enter', enter: false },
      { paneId: '%1', keys: 'Escape', enter: false },
    ]);
    expect(result.after).toBe('idle-empty');
  });

  it('dismisses its own /rc dialog even though /rc refreshed pane activity (MAJOR 2)', () => {
    // With a functional clock, /rc's repaint makes the pane look "active"; a
    // guarded Esc would skip forever. The queued path must dismiss unconditionally.
    const caps = [STUCK_QUEUED, STUCK_QUEUED, DIALOG_OPEN, IDLE_EMPTY];
    let ci = 0;
    const sent: { keys: string }[] = [];
    let rcSent = false;
    const io: PaneIO = {
      capture: () => caps[Math.min(ci++, caps.length - 1)],
      sendKeys: (_p, keys) => {
        sent.push({ keys });
        if (keys === '/rc') rcSent = true;
      },
      sleep: () => {},
      activityAgeMs: () => (rcSent ? 300 : 999_999), // recent activity right after /rc
    };
    const res = flushStuck(io, '%1');
    expect(sent.filter((s) => s.keys === 'Escape')).toHaveLength(1);
    expect(res.after).toBe('idle-empty');
  });
});
