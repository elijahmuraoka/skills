/**
 * Detect and answer Claude Code's resume-choice dialog.
 *
 * Claude Code blocks startup on a two-option prompt — resume from a condensed
 * summary, or replay the entire conversation — whenever a resumed session is
 * large (~100k+ tokens). An unattended `resurrect` (e.g. from a boot agent)
 * must answer it, or the whole fleet comes back parked and unusable. It must
 * also answer it *deliberately*: on 2026-07-28, full-resuming 13 sessions
 * would have replayed ~4.03M tokens against the subscription.
 *
 * Resuming from a summary does not lose anything on disk — the transcript
 * JSONL is untouched and the session keeps appending to it. Only the initial
 * context window differs.
 *
 * Detection safety
 * ----------------
 * Answering means sending keystrokes into a live agent pane, so a false
 * positive is not harmless: a stray Enter submits whatever is in the composer,
 * and if a permission prompt happens to be up, that is an approval. Three
 * guards, none of which is sufficient alone:
 *
 *   1. The option rows and the confirm hint must appear *close together* — a
 *      pane that merely mentions the wording somewhere does not match.
 *   2. Source-comment and quoted-prose lines are stripped before matching, so
 *      a pane displaying code or docs that discuss this dialog (this file
 *      included) does not trip it.
 *   3. The frame is re-read and must be byte-identical before any key is sent,
 *      the same precaution `doctor` takes. This catches a frame caught
 *      mid-transition; it does NOT prove the buffer is fresh — an unrepainted
 *      pane returns identical bytes however long you wait. The real protection
 *      against that is scope: keys go only to panes this same invocation just
 *      created, and only when `--resume-mode` is not the default `ask`.
 *
 * This file deliberately avoids quoting the dialog's literal strings, so that
 * displaying it in a pager cannot match. The verbatim text lives only in
 * `resume-dialog.test.ts` fixtures.
 *
 * What this does NOT protect against: a pane rendering the dialog's exact
 * text as unindented, uncommented content — a raw fixture, a pasted screen
 * capture — is genuinely indistinguishable from the live widget by text alone.
 * Guard 3 is the backstop there, and `--resume-mode ask` (the default) opts
 * out of keystrokes entirely.
 */

/** How the caller wants the dialog answered. */
export type ResumeMode = 'ask' | 'summary' | 'full';

export const RESUME_MODES: ResumeMode[] = ['ask', 'summary', 'full'];

export function isResumeMode(value: string): value is ResumeMode {
  return (RESUME_MODES as string[]).includes(value);
}

/** Max line gap between the first option row and the confirm hint. */
const DIALOG_WINDOW_LINES = 8;

const OPTION_SUMMARY = /(^|\s)Resume from summary/i;
const OPTION_FULL = /(^|\s)Resume full session/i;
const CONFIRM_HINT = /Enter to confirm/i;

/**
 * Lines that are code comments or quoted prose rather than live UI. Stripping
 * these is what stops a pane showing this module's own source, a SKILL.md
 * section, or an incident writeup from being read as a live prompt.
 */
const COMMENT_LINE = /^\s*(\*|\/\/|#|\d+\s*[|:]\s*\*)/;

/**
 * Markdown blockquote — treated as quoted prose UNLESS the rest of the line
 * looks like an option row. Some terminals render the selection cursor as
 * ASCII `>` rather than `❯`, and stripping a real option row would make us
 * miss a live prompt and leave the fleet parked.
 */
const QUOTE_LINE = /^\s*>(?!\s*\d+\s*\.)/;

/**
 * True when the captured pane is showing the live resume-choice dialog.
 *
 * Requires both option rows and the confirm hint to occur within
 * `DIALOG_WINDOW_LINES` of each other, after comment/quote lines are removed.
 */
export function isResumeDialog(paneText: string): boolean {
  const lines = stripAnsi(paneText)
    .split('\n')
    .filter((line) => !COMMENT_LINE.test(line) && !QUOTE_LINE.test(line));

  // Check EVERY occurrence, not just the first: a stray earlier mention of the
  // phrase would otherwise hide a real dialog rendered further down the pane.
  for (let i = 0; i < lines.length; i += 1) {
    if (!OPTION_SUMMARY.test(lines[i])) continue;
    const window = lines.slice(i, i + DIALOG_WINDOW_LINES + 1);
    if (
      window.some((l) => OPTION_FULL.test(l)) &&
      window.some((l) => CONFIRM_HINT.test(l))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Keystrokes that answer the dialog for a given mode.
 *
 * The summary option is preselected, so that mode is a bare Enter; the full
 * option is one row down. We deliberately do not type the digit: in Claude
 * Code's list widgets a digit can both select and submit, and the extra Enter
 * would then leak into the composer.
 *
 * Returns an empty array for `ask`, meaning "leave it alone".
 */
export function keysForResumeMode(mode: ResumeMode): string[] {
  switch (mode) {
    case 'summary':
      return ['Enter'];
    case 'full':
      return ['Down', 'Enter'];
    case 'ask':
    default:
      return [];
  }
}

/** Strip SGR/CSI sequences so matching works on `capture-pane -e` output too. */
export function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;:?]*[ -/]*[@-~]/g, '');
}

export interface AnswerResumeDialogsInput {
  /** Session names to watch (only those just resurrected). */
  names: string[];
  mode: ResumeMode;
  /** Read a pane's current contents. Returns '' when the pane is gone. */
  capture: (name: string) => string;
  /** Send keystrokes to a session. */
  sendKeys: (name: string, keys: string[]) => void;
  /** Block for n milliseconds. */
  sleep: (ms: number) => void;
  /** Monotonic clock, injected for tests. */
  now: () => number;
  /** Total time to wait for a dialog to appear, per batch. */
  timeoutMs?: number;
  /** Gap between polls. */
  pollMs?: number;
  /** Floor before a stable pane may settle. Tests override this. */
  minWatchMs?: number;
  /**
   * True when the session's pane still exists. Consulted before declaring a
   * silent pane dead, so a slow-loading agent is not mistaken for one that
   * exited. When omitted, the empty-capture count and the floor decide alone.
   */
  paneAlive?: (name: string) => boolean;
}

export interface AnswerResumeDialogsResult {
  answered: string[];
  /** Sessions that never showed a dialog — normal for small conversations. */
  noDialog: string[];
  /** Sessions whose pane disappeared while polling. */
  vanished: string[];
  /** Sessions where the dialog was found but the keystroke send failed. */
  failed: string[];
  /** Sessions that never reached a stable frame before the deadline. */
  unsettled: string[];
  /** True when the deadline expired with sessions that never stabilized. */
  timedOut: boolean;
}

/** Consecutive empty captures before a pane is treated as gone. */
const EMPTY_CAPTURES_BEFORE_VANISHED = 3;

/**
 * Consecutive identical non-dialog frames before a pane counts as *stabilized*.
 *
 * This controls REPORTING, not retirement. Measured on an idle machine, a
 * resumed Claude paints at ~0.75-1.75s, holds a stable frame for ~7s, then
 * repaints again at ~9.5s, ~16.5s and ~23.5s — so "three identical 500ms
 * frames" is not a reliable "finished rendering" signal, and dropping a pane
 * on it would stop watching before a late prompt appears. Panes therefore stay
 * under watch until the deadline; stabilizing only means their silence is
 * *expected*, so a healthy restore reports no warning.
 */
const STABLE_FRAMES_BEFORE_SETTLED = 3;

/**
 * Floor on how long a pane is watched before it may settle, regardless of
 * frame stability.
 *
 * A freshly spawned agent has not printed anything yet, and `capture-pane`
 * returns an EMPTY string for such a pane (measured, not assumed). So a
 * booting agent looks exactly like a dead one, and both the settle and the
 * vanish heuristics would retire it about a second in — before its prompt
 * renders — which silently defeats the unattended restore this module exists
 * for. Sequential spawning makes the last-created panes the most exposed, and
 * node plus the agent bundle rarely paint in under 1.5s on a cold boot.
 */
const MIN_WATCH_MS = 10_000;

/**
 * Poll the given sessions until each either shows the dialog (and is answered)
 * or the timeout expires. Sessions that never prompt are reported, not failed:
 * a small conversation resumes without asking, which is the common case.
 *
 * Every outcome is reported so an unattended caller can log it — a silent
 * no-op is indistinguishable from success, which is the failure this whole
 * feature exists to prevent.
 */
export function answerResumeDialogs(
  input: AnswerResumeDialogsInput,
): AnswerResumeDialogsResult {
  const {
    names, mode, capture, sendKeys, sleep, now,
    timeoutMs = 30_000, pollMs = 500, minWatchMs = MIN_WATCH_MS,
    paneAlive,
  } = input;

  const answered: string[] = [];
  const vanished: string[] = [];
  const failed: string[] = [];
  if (mode === 'ask' || names.length === 0) {
    return {
      answered, noDialog: [...names], vanished, failed, unsettled: [], timedOut: false,
    };
  }

  const keys = keysForResumeMode(mode);
  const pending = new Set(names);
  const stabilized = new Set<string>();
  const emptyCaptures = new Map<string, number>();
  const lastFrame = new Map<string, string>();
  const stableFrames = new Map<string, number>();
  const watchStart = now();
  const deadline = watchStart + timeoutMs;

  while (pending.size > 0 && now() < deadline) {
    for (const name of [...pending]) {
      let text: string;
      try {
        text = capture(name);
      } catch {
        // Pane vanished (session died) — stop tracking it.
        pending.delete(name);
        vanished.push(name);
        continue;
      }
      // tmuxCapturePane returns '' rather than throwing for a dead pane, so
      // repeated blanks are the real "session died" signal.
      if (text === '') {
        const n = (emptyCaptures.get(name) ?? 0) + 1;
        emptyCaptures.set(name, n);
        // An empty capture means "booting" just as often as "dead". The floor
        // alone cannot tell them apart — and it is a fixed 10s inside a budget
        // deliberately scaled to 30-180s, so a large transcript (exactly the
        // kind that shows the prompt, and the slowest to load) could be
        // retired while still starting. Ask tmux instead of guessing.
        if (
          n >= EMPTY_CAPTURES_BEFORE_VANISHED &&
          now() - watchStart >= minWatchMs &&
          !(paneAlive?.(name) ?? false)
        ) {
          pending.delete(name);
          vanished.push(name);
        }
        continue;
      }
      emptyCaptures.set(name, 0);
      if (!isResumeDialog(text)) {
        // A pane that has rendered the same non-dialog frame several times in
        // a row has finished resuming and will not prompt.
        const stable = lastFrame.get(name) === text
          ? (stableFrames.get(name) ?? 0) + 1
          : 0;
        lastFrame.set(name, text);
        stableFrames.set(name, stable);
        // Stabilized panes are NOT removed from `pending`: a late repaint
        // can still be the prompt. This only records that their silence is
        // expected, so they are not reported as a problem at the deadline.
        if (
          stable + 1 >= STABLE_FRAMES_BEFORE_SETTLED &&
          now() - watchStart >= minWatchMs
        ) {
          stabilized.add(name);
        }
        continue;
      }

      // Stability re-read: an unattached pane can hand back a stale frame, so
      // require two identical captures before typing into a live agent.
      let confirm: string;
      try {
        confirm = capture(name);
      } catch {
        pending.delete(name);
        vanished.push(name);
        continue;
      }
      if (confirm !== text || !isResumeDialog(confirm)) continue;

      try {
        sendKeys(name, keys);
        answered.push(name);
      } catch {
        failed.push(name);
      }
      pending.delete(name);
    }
    if (pending.size > 0) sleep(pollMs);
  }

  // Everything still pending simply never prompted — normal for a small
  // conversation. Only panes that never even reached a stable frame are worth
  // flagging: those are the ones that may still be mid-render or wedged.
  const unsettled = [...pending].filter((name) => !stabilized.has(name));
  return {
    answered,
    noDialog: [...pending],
    vanished,
    failed,
    unsettled,
    timedOut: unsettled.length > 0,
  };
}
