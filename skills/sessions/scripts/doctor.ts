/**
 * Session "doctor" — detect (and optionally flush) Claude sessions whose input
 * has been *stranded*: an idle session that is sitting on an unsubmitted message.
 *
 * Background: a message delivered over remote-control to a detached (never
 * attached) Claude session can land in the composer or the queue but never get
 * submitted — the session looks alive but silently ignores you. A live
 * remote-control *bridge* does not prove messages actually flow, so this
 * detector reads the pane and classifies the actual on-screen state.
 *
 * Two hazards shape the implementation:
 *  - `capture-pane -p` returns the whole visible pane, *including transcript
 *    text*. So classification anchors on the composer's footer/mode line (the
 *    "⏵⏵ …" row that always renders just below the input box); transcript text
 *    above it — which may quote any of these markers — can never drive it.
 *  - captures on unattached panes can be STALE. So `--fix` guards every action
 *    behind a server-side pane-activity check and a two-read stability check,
 *    and refuses to touch anything that looks like a menu / permission prompt.
 *
 * Everything is pure / dependency-injected so it can be unit-tested without a
 * real tmux server (see doctor.test.ts).
 */

export type PaneHealth =
  | 'working' // agent is generating ("esc to interrupt") — never touch
  | 'idle-empty' // idle, empty composer — healthy
  | 'stuck-draft' // idle, non-empty composer — a typed message never submitted
  | 'stuck-queued' // idle, "Press up to edit queued messages" — queued, not flushed
  | 'dialog-open' // the Remote Control dialog is open
  | 'menu' // a selection / permission prompt is open (never flushable)
  | 'unknown'; // no recognizable composer/menu (blank / stale capture)

export interface PaneDiagnosis {
  health: PaneHealth;
  /** For stuck-draft: the unsubmitted text (first line, trimmed). */
  draft?: string;
}

const PROMPT_GLYPH = '❯'; // U+276F, Claude Code's composer prompt

// Strip leading whitespace AND box-drawing verticals so a boxed option line like
// "│ ❯ 1. Yes" (modern permission/plan prompts) is recognized the same as a bare
// "❯ 1. Yes". Genuine footer/tray lines never start with these, so this only
// adds detection, never false positives.
function stripLead(line: string): string {
  return line.replace(/^[\s│┃║╎╏┆┇┊┋|]+/u, '');
}

// eslint-disable-next-line no-control-regex
const SGR_RE = /\x1b\[[0-9;]*m/g;
export function stripSgr(s: string): string {
  return s.replace(SGR_RE, '');
}

/**
 * On a RAW (SGR-preserving) composer line, is the text after "❯" rendered dim
 * (SGR 2)? Claude Code shows a *model-suggested reply* as dim "ghost text" in the
 * composer; that is NOT a user draft, so a dim composer line must read as empty.
 * Walks the line tracking dim state and returns the state of the first visible
 * draft character after the prompt glyph.
 */
export function draftIsDim(rawLine: string): boolean {
  // eslint-disable-next-line no-control-regex
  const tok = /\x1b\[([0-9;]*)m|([^\x1b])/g;
  let dim = false;
  let pastGlyph = false;
  let m: RegExpExecArray | null;
  while ((m = tok.exec(rawLine)) !== null) {
    if (m[1] !== undefined) {
      const codes = (m[1] === '' ? '0' : m[1]).split(';').map(Number);
      for (let i = 0; i < codes.length; i++) {
        const c = codes[i];
        // 38/48 = extended fg/bg colour: skip its params so a value like the 2
        // in "38;5;2" (palette green) is never mistaken for SGR 2 (dim).
        if (c === 38 || c === 48) {
          i += codes[i + 1] === 5 ? 2 : codes[i + 1] === 2 ? 4 : 0;
          continue;
        }
        if (c === 2) dim = true;
        else if (c === 0 || c === 22) dim = false;
      }
    } else {
      const ch = m[2] as string;
      if (!pastGlyph) {
        if (ch === PROMPT_GLYPH) pastGlyph = true;
        continue;
      }
      if (ch.trim() === '') continue; // spaces between glyph and draft
      return dim; // first visible draft char decides
    }
  }
  return false;
}

// The composer's footer/mode line ("⏵⏵ auto mode on … · esc to interrupt / ←
// for agents"). It renders just below the input box, so wrapped footer rows and
// the agent-status tray appear at or below it — never transcript. A fixed-height
// window breaks when the footer wraps or a tray appears, so we FIND this line.
const MODE_SIG = /⏵⏵|⏸|esc to interrupt|shift\+tab to cycle|\? for shortcuts/i;
// Wide enough to clear a wrapped footer plus a tall agent-status tray (parallel
// fan-outs are common). Safe to widen because we take the LOWEST match, which is
// always the real footer — a transcript quote higher up is never chosen over it.
const MODE_WINDOW = 30;
const DIALOG_LINES = 20; // window used to identify a dialog/menu

interface Chrome {
  hasComposer: boolean; // a composer footer/mode line was found near the bottom
  footerText: string; // the mode line and everything below it (wrapped footer + tray)
  footerBelow: string; // strictly below the mode line (a genuine footer has no ❯ / "N." here)
  aboveModeText: string; // a few lines directly above the mode line (composer area)
  dialogText: string; // last DIALOG_LINES non-empty lines (for dialog/menu id)
  composerText: string; // stripped text after the composer's "❯" (may be a ghost/placeholder)
  composerDim: boolean; // is that text dim? (a suggestion/placeholder, not a typed draft)
  tailPrompt: string | null; // last "❯" in the tail (for selector detection)
}

function readChrome(text: string): Chrome {
  // Keep raw (SGR-preserving) and stripped lines in parallel, dropping lines that
  // are blank once stripped. Classification uses `stripped`; the composer
  // dim/ghost check needs `raw`.
  const raw: string[] = [];
  const stripped: string[] = [];
  for (const rl of text.split('\n')) {
    const s = stripSgr(rl).replace(/\s+$/, '');
    if (s.trim() === '') continue;
    raw.push(rl);
    stripped.push(s);
  }
  const n = stripped.length;

  // Lowest line (closest to the bottom) that carries the footer signature. The
  // real footer is always the lowest such line, so a transcript that quotes
  // "esc to interrupt" higher up is ignored.
  let modeIdx = -1;
  for (let i = n - 1; i >= Math.max(0, n - MODE_WINDOW); i--) {
    if (MODE_SIG.test(stripped[i])) {
      modeIdx = i;
      break;
    }
  }

  let composerText = '';
  let composerDim = false;
  let footerText = '';
  let footerBelow = '';
  let aboveModeText = '';
  if (modeIdx >= 0) {
    footerText = stripped.slice(modeIdx).join('\n');
    footerBelow = stripped.slice(modeIdx + 1).join('\n');
    aboveModeText = stripped.slice(Math.max(0, modeIdx - 6), modeIdx).join('\n');
    // The composer's own "❯" line is the lowest prompt line ABOVE the mode line;
    // transcript "❯" lines are higher up and get shadowed. Keep its text AND
    // whether it is dim — a dim line is a suggestion/placeholder, not a draft.
    for (let i = 0; i < modeIdx; i++) {
      const t = stripLead(stripped[i]);
      if (t.startsWith(PROMPT_GLYPH)) {
        composerText = t.slice(PROMPT_GLYPH.length).trim();
        composerDim = draftIsDim(raw[i]);
      }
    }
  }

  let tailPrompt: string | null = null;
  for (let i = Math.max(0, n - DIALOG_LINES); i < n; i++) {
    const t = stripLead(stripped[i]);
    if (t.startsWith(PROMPT_GLYPH)) tailPrompt = t.slice(PROMPT_GLYPH.length).trim();
  }

  return {
    hasComposer: modeIdx >= 0,
    footerText,
    footerBelow,
    aboveModeText,
    dialogText: stripped.slice(-DIALOG_LINES).join('\n'),
    composerText,
    composerDim,
    tailPrompt,
  };
}

/** A highlighted menu option ("❯ 1. Yes", "❯ Continue") — never a draft. */
function looksLikeOption(s: string | null): boolean {
  return s !== null && (/^\d+\.\s/.test(s) || /^(Yes|No|Continue|Disconnect)\b/i.test(s));
}

/** The "Enter to select · Esc to cancel"-style hint that only a menu/dialog shows. */
function selectorPresent(text: string): boolean {
  return (
    /Enter to (select|confirm|choose)/i.test(text) ||
    /Esc to (cancel|continue|exit|go back|dismiss)/i.test(text)
  );
}

function dialogOrMenu(text: string): PaneDiagnosis {
  if (/Remote Control/i.test(text) && /(Disconnect this session|Scan with your phone|Show QR code)/i.test(text)) {
    return { health: 'dialog-open' };
  }
  return { health: 'menu' };
}

/**
 * A genuine footer region (the mode line and everything below it) is only
 * wrapped footer text plus the ⏺/◯ agent-status tray — it never contains a
 * prompt glyph or a numbered option. If it does, we anchored on transcript text
 * that quotes a footer while a real dialog/menu sits BELOW it.
 */
function hasPromptOrOptionBelow(footerBelow: string): boolean {
  return footerBelow.split('\n').some((l) => {
    const t = stripLead(l);
    return t.startsWith(PROMPT_GLYPH) || /^\d+\.\s/.test(t);
  });
}

/**
 * Classify a captured pane. When a composer footer is present, only the footer
 * region and the composer's own "❯" line drive the result — so a menu option or
 * transcript text is never mistaken for an unsubmitted draft.
 */
export function diagnosePane(text: string): PaneDiagnosis {
  const c = readChrome(text);

  if (c.hasComposer) {
    // The mode line we anchored on is only trustworthy if the region below it is
    // a real footer/tray. A selector hint, or a "❯"/numbered line below the mode
    // line, means the anchor was transcript quoting a footer that sits ABOVE a
    // real dialog/menu — route there so --fix never submits a draft into, or
    // Enters an option on, a prompt.
    if (
      selectorPresent(c.footerText) ||
      selectorPresent(c.aboveModeText) || // a menu that (theoretically) keeps a footer below it
      hasPromptOrOptionBelow(c.footerBelow)
    ) {
      return dialogOrMenu(c.dialogText);
    }
    if (/esc to interrupt/i.test(c.footerText)) return { health: 'working' };
    // Queued-but-unflushed shows as a DIM composer placeholder on current builds
    // ("❯ ⟨dim⟩Press up to edit queued messages").
    if (c.composerDim && /Press up to edit queued messages/i.test(c.composerText)) {
      return { health: 'stuck-queued' };
    }
    // A genuine typed draft (non-dim, non-empty) wins even over a legacy footer
    // queued note — Enter submits it AND wakes the loop, flushing the queue too.
    // Dim text is a model suggestion or placeholder, not a user message.
    if (c.composerText.length > 0 && !c.composerDim) return { health: 'stuck-draft', draft: c.composerText };
    // Older renders put the queued note in the footer.
    if (/Press up to edit queued messages/i.test(c.footerText)) return { health: 'stuck-queued' };
    return { health: 'idle-empty' };
  }

  // No composer footer — a dialog / menu, or a blank / stale capture.
  if (selectorPresent(c.dialogText) || looksLikeOption(c.tailPrompt)) {
    return dialogOrMenu(c.dialogText);
  }
  return { health: 'unknown' };
}

/** The two states that hold an unsubmitted user message. */
export function isStuck(h: PaneHealth): boolean {
  return h === 'stuck-draft' || h === 'stuck-queued';
}

// ---------------------------------------------------------------------------
// Remediation (dependency-injected, so it is unit-testable without tmux)
// ---------------------------------------------------------------------------

export interface PaneIO {
  /** Read a pane's rendered text. */
  capture: (paneId: string) => string;
  /** Send keys to a pane. When `enter` is true, append the Enter key. A bare
   *  key name (e.g. 'Enter', 'Escape') is sent as that key. */
  sendKeys: (paneId: string, keys: string, enter: boolean) => void;
  /** Blocking sleep (ms) — lets the TUI open/repaint a dialog. */
  sleep: (ms: number) => void;
  /** ms since the pane last produced output, or null if unknown. A non-capture
   *  signal (tmux tracks it server-side), trustworthy even when a capture frame
   *  is stale — used to avoid poking a busy pane. */
  activityAgeMs: (paneId: string) => number | null;
}

export interface DoctorTarget {
  name: string;
  bridge: string | null;
  paneId: string;
}

export type DoctorDeps = PaneIO & { targets: DoctorTarget[] };

export interface DoctorFinding {
  name: string;
  bridge: string | null;
  paneId: string;
  /** Current health (post-fix when --fix ran). */
  health: PaneHealth;
  /** Health at first read (retained so --fix output shows what was flushed). */
  initialHealth: PaneHealth;
  draft?: string;
  /** Only set when --fix actually acted on this target. */
  fixed?: boolean;
  /** Set when --fix declined to act (busy pane / unstable frame). */
  skipped?: 'busy' | 'unstable' | 'unsafe';
}

export interface DoctorOptions {
  fix: boolean;
}

// Timings. Not exported: tests inject `sleep`, so real durations never run.
const ACTIVE_WINDOW_MS = 2000; // pane changed this recently ⇒ treat as busy, don't poke
const STABILITY_WAIT_MS = 250; // gap between the two anti-stale reads
const FLUSH_DIALOG_WAIT_MS = 1200; // wait for /rc to open the dialog
const FLUSH_DISMISS_WAIT_MS = 400; // wait for Esc to close it

/** `fixed` should mean "resolved to a healthy state", not merely "not stuck". */
function isHealthy(h: PaneHealth): boolean {
  return h === 'idle-empty' || h === 'working';
}

/** Recent server-side output ⇒ the pane is busy (or actively flushing). */
function isBusy(io: PaneIO, paneId: string): boolean {
  const age = io.activityAgeMs(paneId);
  return age !== null && age < ACTIVE_WINDOW_MS;
}

/** Key for the two-read stability compare: strip only SGR color/attributes
 *  (which can flicker on an otherwise-static pane) and require everything else —
 *  whitespace, blank lines, all of it — to be byte-identical. */
function stabilityKey(s: string): string {
  return stripSgr(s);
}

export interface FlushResult {
  before: PaneHealth;
  after: PaneHealth;
  acted: boolean;
  skipped?: 'busy' | 'unstable' | 'unsafe';
  draft?: string;
}

/**
 * Attempt to flush a single stuck pane. Safety layers, in order:
 *   1. re-diagnose; bail unless still stuck;
 *   2. activity guard — recent output ⇒ busy, leave it alone;
 *   3. stability guard — a second read must agree, else the frame is changing;
 *   4. remedy by kind: `stuck-draft` → Enter (submit the composed message; never
 *      `/rc`, which would append into the draft); `stuck-queued` → `/rc` to poke
 *      the loop, then Esc to dismiss the dialog it opens.
 * All Esc sends re-check activity so a just-flushed turn is never interrupted.
 */
export function flushStuck(io: PaneIO, paneId: string): FlushResult {
  const cap1 = io.capture(paneId);
  const first = diagnosePane(cap1);
  if (!isStuck(first.health)) {
    return { before: first.health, after: first.health, acted: false, draft: first.draft };
  }

  if (isBusy(io, paneId)) {
    return { before: first.health, after: first.health, acted: false, skipped: 'busy', draft: first.draft };
  }

  io.sleep(STABILITY_WAIT_MS);
  const cap2 = io.capture(paneId);
  const second = diagnosePane(cap2);
  // Genuinely still: same classification AND byte-identical render. A draft
  // being typed, or a working frame catching up, changes the text between reads.
  if (second.health !== first.health || stabilityKey(cap1) !== stabilityKey(cap2)) {
    return { before: first.health, after: second.health, acted: false, skipped: 'unstable', draft: first.draft };
  }

  // Re-check activity right before acting — the stability sleep opened a window
  // in which the pane could have started producing output.
  if (isBusy(io, paneId)) {
    return { before: second.health, after: second.health, acted: false, skipped: 'busy', draft: second.draft };
  }

  if (second.health === 'stuck-draft') {
    const draft = second.draft ?? '';
    // A "/…" slash command or "@…" file-mention may have an autocomplete/command
    // popover open (which keeps the composer footer but shows no selector hint).
    // Pressing Enter would run the command or pick a menu item, so never
    // auto-submit it — report it and leave it for a human.
    if (/^[/@]/.test(draft)) {
      return { before: second.health, after: second.health, acted: false, skipped: 'unsafe', draft };
    }
    io.sendKeys(paneId, 'Enter', false); // submit the message already in the composer
    io.sleep(FLUSH_DISMISS_WAIT_MS);
    let after = diagnosePane(io.capture(paneId));
    // If Enter opened a dialog, the draft was itself a slash command (e.g. "/rc")
    // — self-caused, so dismiss it. A real turn would read 'working', not a dialog.
    if (after.health === 'dialog-open') {
      io.sendKeys(paneId, 'Escape', false);
      io.sleep(FLUSH_DISMISS_WAIT_MS);
      after = diagnosePane(io.capture(paneId));
    }
    return { before: second.health, after: after.health, acted: true, draft: after.draft };
  }

  // stuck-queued: the message sits in the queue behind an empty composer. `/rc`
  // opens the Remote Control dialog, poking the loop so the queue flushes. That
  // dialog is provably ours, so dismiss it UNCONDITIONALLY (retry once): `/rc`'s
  // own repaint refreshes pane-activity, so an activity-guarded Esc would skip
  // forever and leave the session parked on the dialog.
  io.sendKeys(paneId, '/rc', true);
  io.sleep(FLUSH_DIALOG_WAIT_MS);
  for (let attempt = 0; attempt < 2; attempt++) {
    if (diagnosePane(io.capture(paneId)).health !== 'dialog-open') break;
    io.sendKeys(paneId, 'Escape', false);
    io.sleep(FLUSH_DISMISS_WAIT_MS);
  }
  const after = diagnosePane(io.capture(paneId));
  return { before: second.health, after: after.health, acted: true, draft: after.draft };
}

/**
 * Diagnose every target; optionally flush the stuck ones. Each target is
 * isolated: a capture failure on one pane becomes `unknown` and never aborts
 * the run.
 */
export function runDoctorCore(deps: DoctorDeps, opts: DoctorOptions): DoctorFinding[] {
  const findings: DoctorFinding[] = [];
  for (const t of deps.targets) {
    let diag: PaneDiagnosis;
    try {
      diag = diagnosePane(deps.capture(t.paneId));
    } catch {
      diag = { health: 'unknown' };
    }
    // A composer draft mid-turn can lack the "esc to interrupt" footer, so a busy
    // pane may read stuck-*. The server-side activity signal is authoritative:
    // recent output ⇒ it is working, not stranded. (Applies to detect too, not
    // just the flush path.)
    if (isStuck(diag.health) && isBusy(deps, t.paneId)) {
      diag = { health: 'working' };
    }
    const finding: DoctorFinding = {
      name: t.name,
      bridge: t.bridge,
      paneId: t.paneId,
      health: diag.health,
      initialHealth: diag.health,
      ...(diag.draft ? { draft: diag.draft } : {}),
    };

    if (opts.fix && isStuck(diag.health)) {
      try {
        const res = flushStuck(deps, t.paneId);
        finding.health = res.after;
        if (res.skipped) finding.skipped = res.skipped;
        else if (res.acted) finding.fixed = isHealthy(res.after);
        // not acted && not skipped ⇒ self-resolved: leave `fixed` unset.
        if (res.draft) finding.draft = res.draft;
        else delete finding.draft;
      } catch {
        finding.fixed = false; // a tmux failure mid-flush; keep the initial diagnosis
      }
    }
    findings.push(finding);
  }
  return findings;
}
