import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  answerResumeDialogs,
  isResumeDialog,
  isResumeMode,
  keysForResumeMode,
  stripAnsi,
} from './resume-dialog.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Verbatim shape of the real dialog, captured from a revived pane. */
const DIALOG = `
  https://claude.ai/code/session_01Ty5CJ2kUUVSWtNDAaFmD6t
────────────────────────────────────────── design-os-claude-engineer ──
  This session is 1d 16h old and 281.7k tokens.
  Resuming the full session will consume a substantial portion of your
  usage limits. We recommend resuming from a summary.
  ❯ 1. Resume from summary (recommended)
    2. Resume full session as-is
    3. Don't ask me again
  Enter to confirm · Esc to cancel
`;

const READY_PANE = `
⏺ Ready.
────────────────────────────────────────────────────────────── evals ──
❯
  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents
`;

describe('isResumeMode', () => {
  it.each(['ask', 'summary', 'full'])('accepts %s', (m) => {
    expect(isResumeMode(m)).toBe(true);
  });

  it.each(['', 'SUMMARY', 'yes', 'summary '])('rejects %s', (m) => {
    expect(isResumeMode(m)).toBe(false);
  });
});

describe('keysForResumeMode', () => {
  it('answers summary with a bare Enter (option 1 is preselected)', () => {
    expect(keysForResumeMode('summary')).toEqual(['Enter']);
  });

  it('moves down one row for full', () => {
    expect(keysForResumeMode('full')).toEqual(['Down', 'Enter']);
  });

  it('sends nothing for ask', () => {
    expect(keysForResumeMode('ask')).toEqual([]);
  });
});

describe('stripAnsi', () => {
  it('removes SGR sequences', () => {
    expect(stripAnsi('\x1b[2mdim\x1b[0m')).toBe('dim');
  });

  it('leaves plain text and bracket characters alone', () => {
    expect(stripAnsi('array[0] = x')).toBe('array[0] = x');
  });
});

describe('isResumeDialog', () => {
  it('matches the real dialog', () => {
    expect(isResumeDialog(DIALOG)).toBe(true);
  });

  it('matches when the pane carries SGR colouring', () => {
    const coloured = DIALOG.replace(
      '❯ 1. Resume from summary (recommended)',
      '\x1b[36m❯ 1. Resume from summary\x1b[0m \x1b[2m(recommended)\x1b[0m',
    );
    expect(isResumeDialog(coloured)).toBe(true);
  });

  it('does not match a ready pane', () => {
    expect(isResumeDialog(READY_PANE)).toBe(false);
  });

  it('does not match empty output', () => {
    expect(isResumeDialog('')).toBe(false);
  });

  // The guard that actually matters: a pane displaying source or docs that
  // discuss this dialog must not be mistaken for a live prompt. The previous
  // implementation returned true for its own source file.
  it('does not match this module rendered in a pager', () => {
    const src = fs.readFileSync(path.join(HERE, 'resume-dialog.ts'), 'utf8');
    expect(isResumeDialog(src)).toBe(false);
  });

  it('does not match a code comment block quoting the dialog', () => {
    const commented = DIALOG.split('\n').map((l) => ` * ${l}`).join('\n');
    expect(isResumeDialog(commented)).toBe(false);
  });

  it('does not match a markdown blockquote of the dialog', () => {
    const quoted = DIALOG.split('\n').map((l) => `> ${l}`).join('\n');
    expect(isResumeDialog(quoted)).toBe(false);
  });

  // Adjacency: the phrases must belong to one widget, not be scattered across
  // a long transcript that happens to contain all three.
  it('does not match when the phrases are far apart', () => {
    const scattered = [
      '  ❯ 1. Resume from summary (recommended)',
      ...Array.from({ length: 20 }, (_, i) => `  transcript line ${i}`),
      '    2. Resume full session as-is',
      '  Enter to confirm · Esc to cancel',
    ].join('\n');
    expect(isResumeDialog(scattered)).toBe(false);
  });

  // Some terminals render the selection cursor as ASCII '>' rather than the
  // usual '❯'. Stripping that as a blockquote would miss a live prompt.
  it('matches when the cursor renders as ASCII >', () => {
    expect(isResumeDialog(DIALOG.replace('❯ 1.', '> 1.'))).toBe(true);
  });

  // findIndex took only the FIRST occurrence, so a stray earlier mention hid a
  // real dialog rendered further down.
  it('matches a real dialog below an earlier stray mention', () => {
    const noisy = [
      '  ...as discussed, Resume from summary is the cheaper option.',
      ...Array.from({ length: 16 }, (_, i) => `  transcript line ${i}`),
      DIALOG,
    ].join('\n');
    expect(isResumeDialog(noisy)).toBe(true);
  });

  it('requires the confirm affordance', () => {
    expect(isResumeDialog(DIALOG.replace('  Enter to confirm · Esc to cancel', ''))).toBe(false);
  });

  it('requires both option rows', () => {
    expect(isResumeDialog(DIALOG.replace('    2. Resume full session as-is', ''))).toBe(false);
  });
});

describe('answerResumeDialogs', () => {
  const noSleep = () => {};

  const clock = () => {
    let t = 0;
    return () => (t += 100);
  };

  it('does nothing in ask mode', () => {
    const sent: string[] = [];
    const out = answerResumeDialogs({
      names: ['a'],
      mode: 'ask',
      capture: () => DIALOG,
      sendKeys: (n) => sent.push(n),
      sleep: noSleep,
      now: clock(),
    });
    expect(sent).toEqual([]);
    expect(out.answered).toEqual([]);
    expect(out.noDialog).toEqual(['a']);
    expect(out.timedOut).toBe(false);
  });

  it('answers a dialog and records it', () => {
    const sent: Array<[string, string[]]> = [];
    const out = answerResumeDialogs({
      names: ['a'],
      mode: 'summary',
      capture: () => DIALOG,
      sendKeys: (n, k) => sent.push([n, k]),
      sleep: noSleep,
      now: clock(),
    });
    expect(sent).toEqual([['a', ['Enter']]]);
    expect(out.answered).toEqual(['a']);
    expect(out.timedOut).toBe(false);
  });

  it('sends Down+Enter in full mode', () => {
    const sent: Array<[string, string[]]> = [];
    answerResumeDialogs({
      names: ['a'],
      mode: 'full',
      capture: () => DIALOG,
      sendKeys: (n, k) => sent.push([n, k]),
      sleep: noSleep,
      now: clock(),
    });
    expect(sent).toEqual([['a', ['Down', 'Enter']]]);
  });

  // Two captures must agree before keys are sent, because captures on
  // unattached panes can be momentarily stale.
  it('does not send keys when the frame is not stable', () => {
    const frames = [DIALOG, READY_PANE];
    const sent: string[] = [];
    let i = 0;
    const out = answerResumeDialogs({
      names: ['a'],
      mode: 'summary',
      capture: () => frames[Math.min(i++, frames.length - 1)],
      sendKeys: (n) => sent.push(n),
      sleep: noSleep,
      now: clock(),
      timeoutMs: 400,
    });
    expect(sent).toEqual([]);
    expect(out.answered).toEqual([]);
  });

  it('handles a mixed batch', () => {
    const sent: string[] = [];
    const out = answerResumeDialogs({
      names: ['dlg', 'ready'],
      mode: 'summary',
      capture: (n) => (n === 'dlg' ? DIALOG : READY_PANE),
      sendKeys: (n) => sent.push(n),
      sleep: noSleep,
      now: clock(),
      timeoutMs: 400,
      minWatchMs: 0,
    });
    expect(sent).toEqual(['dlg']);
    expect(out.answered).toEqual(['dlg']);
    expect(out.noDialog).toEqual(['ready']);
    // 'ready' stays under watch to the deadline (a late repaint could be the
    // prompt) but stabilized, so it is not reported as a problem.
    expect(out.timedOut).toBe(false);
    expect(out.unsettled).toEqual([]);
  });

  // Measured: a resumed Claude holds a stable frame for ~7s and then repaints
  // at ~9.5s / 16.5s / 23.5s. Retiring on frame-stability alone stopped
  // watching before a late prompt could appear.
  it('still answers a prompt that appears after the frame stabilized', () => {
    let poll = 0;
    const out = answerResumeDialogs({
      names: ['late'],
      mode: 'summary',
      // Long stable non-dialog stretch, then the dialog.
      capture: () => (poll++ < 30 ? READY_PANE : DIALOG),
      sendKeys: () => {},
      sleep: noSleep,
      now: clock(),
      timeoutMs: 120_000,
      // Floor at 0 so the pane genuinely stabilizes well before the late
      // prompt — that is the case being covered.
      minWatchMs: 0,
      paneAlive: () => true,
    });
    expect(out.answered).toEqual(['late']);
  });

  // A pane that stabilized and simply never prompted is the common healthy
  // case: reported, but not as a problem.
  it('does not warn about a stabilized pane that never prompts', () => {
    const out = answerResumeDialogs({
      names: ['quiet'],
      mode: 'summary',
      capture: () => READY_PANE,
      sendKeys: () => {},
      sleep: noSleep,
      now: clock(),
      timeoutMs: 20_000,
      minWatchMs: 0,
      paneAlive: () => true,
    });
    expect(out.noDialog).toEqual(['quiet']);
    expect(out.unsettled).toEqual([]);
    expect(out.timedOut).toBe(false);
  });

  // A pane whose frame keeps changing has not finished resuming; it must stay
  // pending and be reported at the deadline rather than silently settling.
  it('reports a never-settling pane as unsettled', () => {
    let i = 0;
    const out = answerResumeDialogs({
      names: ['churn'],
      mode: 'summary',
      capture: () => `still starting ${i++}`,
      sendKeys: () => {},
      sleep: noSleep,
      now: clock(),
      timeoutMs: 600,
      minWatchMs: 0,
    });
    expect(out.unsettled).toEqual(['churn']);
    expect(out.timedOut).toBe(true);
  });

  // A freshly spawned agent renders a CONSTANT blank frame for seconds before
  // it prompts. Settling on frame-stability alone retired the session at ~1s
  // and the prompt was never answered — silently defeating the boot restore.
  it('waits for a slow pane to render its prompt instead of settling early', () => {
    let poll = 0;
    const blank = '\n'.repeat(24);
    const out = answerResumeDialogs({
      names: ['slow'],
      mode: 'summary',
      capture: () => (poll++ < 6 ? blank : DIALOG),
      sendKeys: () => {},
      sleep: noSleep,
      now: clock(),
      timeoutMs: 30_000,
    });
    expect(out.answered).toEqual(['slow']);
    expect(out.noDialog).toEqual([]);
  });

  // Measured: `capture-pane` returns an EMPTY string for a pane whose process
  // has not printed yet — identical to a dead pane. Retiring on that alone
  // dropped every slow-booting agent ~1s in, before its prompt rendered.
  it('does not declare a slow-booting pane vanished before it renders', () => {
    let poll = 0;
    const out = answerResumeDialogs({
      names: ['booting'],
      mode: 'summary',
      capture: () => (poll++ < 6 ? '' : DIALOG),
      sendKeys: () => {},
      sleep: noSleep,
      now: clock(),
      timeoutMs: 65_000,
    });
    expect(out.vanished).toEqual([]);
    expect(out.answered).toEqual(['booting']);
  });

  // The floor is a fixed 10s but the batch budget scales to 30-180s, so a
  // large transcript — exactly the kind that shows the prompt, and the slowest
  // to load — could be retired while still starting. tmux is the tiebreaker.
  it('does not declare a silent but live pane vanished', () => {
    let poll = 0;
    const out = answerResumeDialogs({
      names: ['slowload'],
      mode: 'summary',
      capture: () => (poll++ < 40 ? '' : DIALOG),
      sendKeys: () => {},
      sleep: noSleep,
      now: clock(),
      timeoutMs: 120_000,
      paneAlive: () => true,
    });
    expect(out.vanished).toEqual([]);
    expect(out.answered).toEqual(['slowload']);
  });

  it('still declares a silent pane vanished once tmux says it is gone', () => {
    const out = answerResumeDialogs({
      names: ['reallydead'],
      mode: 'summary',
      capture: () => '',
      sendKeys: () => {},
      sleep: noSleep,
      now: clock(),
      timeoutMs: 120_000,
      paneAlive: () => false,
    });
    expect(out.vanished).toEqual(['reallydead']);
  });

  it('reports a timeout with the unanswered sessions', () => {
    const out = answerResumeDialogs({
      names: ['a'],
      mode: 'summary',
      capture: () => READY_PANE,
      sendKeys: () => {},
      sleep: noSleep,
      now: clock(),
      timeoutMs: 300,
    });
    expect(out.noDialog).toEqual(['a']);
    expect(out.timedOut).toBe(true);
  });

  // tmuxCapturePane returns '' rather than throwing for a dead pane, so the
  // empty-string path is the one production actually takes.
  it('treats repeated empty captures as a vanished pane', () => {
    const out = answerResumeDialogs({
      names: ['a'],
      mode: 'summary',
      capture: () => '',
      sendKeys: () => {},
      sleep: noSleep,
      now: clock(),
      timeoutMs: 5_000,
      minWatchMs: 0,
    });
    expect(out.vanished).toEqual(['a']);
    expect(out.noDialog).toEqual([]);
    expect(out.timedOut).toBe(false);
  });

  it('treats a throwing capture as a vanished pane', () => {
    const out = answerResumeDialogs({
      names: ['a'],
      mode: 'summary',
      capture: () => { throw new Error('no server running'); },
      sendKeys: () => {},
      sleep: noSleep,
      now: clock(),
    });
    expect(out.vanished).toEqual(['a']);
    expect(out.answered).toEqual([]);
  });

  it('records a failed keystroke send instead of losing it', () => {
    const out = answerResumeDialogs({
      names: ['a'],
      mode: 'summary',
      capture: () => DIALOG,
      sendKeys: () => { throw new Error('send-keys failed'); },
      sleep: noSleep,
      now: clock(),
    });
    expect(out.failed).toEqual(['a']);
    expect(out.answered).toEqual([]);
    expect(out.noDialog).toEqual([]);
  });

  it('returns immediately for an empty name list', () => {
    const out = answerResumeDialogs({
      names: [],
      mode: 'summary',
      capture: () => DIALOG,
      sendKeys: () => { throw new Error('should not be called'); },
      sleep: noSleep,
      now: clock(),
    });
    expect(out.answered).toEqual([]);
    expect(out.timedOut).toBe(false);
  });
});
