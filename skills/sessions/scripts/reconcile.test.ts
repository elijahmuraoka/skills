import { describe, expect, it } from 'vitest';
import {
  mergeDetectedAgentSession,
  reconcileAgentSessions,
} from './reconcile.js';
import type { Registry } from './core.js';
import type { PsRow } from './agents/types.js';
import type { TmuxPaneRow } from './tmux.js';

const NOW = '2026-05-08T00:00:00.000Z';

const baseEntry = {
  name: 'foo', repo: null, task: '', host: 'mac-mini',
  created_at: '2026-01-01T00:00:00.000Z', cmd: null, tmux_session_id: '$1',
  agent_sessions: [],
};

describe('reconcileAgentSessions', () => {
  it('adds an entry when a pane has a claude process not previously recorded', () => {
    const reg: Registry = { version: 2, hostname: 'mac-mini', sessions: { foo: { ...baseEntry } } };
    const panes: TmuxPaneRow[] = [
      { session_name: 'foo', window_index: 0, pane_index: 0, pane_id: '%5', pane_pid: 100, pane_tty: '/dev/ttys001' },
    ];
    const ps: PsRow[] = [
      { pid: 100, ppid: 1, args: '/bin/zsh' },
      { pid: 200, ppid: 100, args: 'claude --resume abc --remote-control foo' },
    ];
    const out = reconcileAgentSessions(reg, panes, ps, NOW);
    expect(out.sessions.foo.agent_sessions).toHaveLength(1);
    expect(out.sessions.foo.agent_sessions[0].type).toBe('claude');
    expect(out.sessions.foo.agent_sessions[0].bridge).toBe('foo');
  });

  it('removes an entry when its pane is gone', () => {
    const reg: Registry = {
      version: 2, hostname: 'mac-mini',
      sessions: { foo: {
        ...baseEntry,
        agent_sessions: [{ pane_id: '%5', window_index: 0, pane_index: 0, type: 'claude', id: 'x', bridge: null, cwd: null, detected_at: NOW }],
      } },
    };
    const out = reconcileAgentSessions(reg, /* panes */ [], /* ps */ [], NOW);
    expect(out.sessions.foo.agent_sessions).toEqual([]);
  });

  it('preserves detected_at when the same agent stays in place (id matches)', () => {
    const earlier = '2026-04-01T00:00:00.000Z';
    const reg: Registry = {
      version: 2, hostname: 'mac-mini',
      sessions: { foo: {
        ...baseEntry,
        agent_sessions: [{
          pane_id: '%5',
          window_index: 0,
          pane_index: 0,
          type: 'claude',
          id: 'pending',
          process_id: 200,
          process_started_at: 'Sat Jul 26 00:00:00 2026',
          bridge: 'foo',
          cwd: null,
          detected_at: earlier,
        }],
      } },
    };
    const panes: TmuxPaneRow[] = [
      { session_name: 'foo', window_index: 0, pane_index: 0, pane_id: '%99', pane_pid: 100, pane_tty: '/dev/ttys001' },
    ];
    const ps: PsRow[] = [
      { pid: 100, ppid: 1, args: '/bin/zsh' },
      {
        pid: 200,
        ppid: 100,
        started_at: 'Sat Jul 26 00:00:00 2026',
        args: 'claude --remote-control foo',
      },
    ];
    const out = reconcileAgentSessions(reg, panes, ps, NOW);
    // Detected id will be 'pending' (no live ~/.claude/sessions/200.json).
    // Prior id was also 'pending'. Same type, same id → detected_at preserved.
    expect(out.sessions.foo.agent_sessions[0].detected_at).toBe(earlier);
    // pane_id refreshed to current.
    expect(out.sessions.foo.agent_sessions[0].pane_id).toBe('%99');
  });

  it('preserves a concrete prior Claude id when detection is temporarily pending', () => {
    const earlier = '2026-04-01T00:00:00.000Z';
    const reg: Registry = {
      version: 2, hostname: 'mac-mini',
      sessions: { foo: {
        ...baseEntry,
        agent_sessions: [{
          pane_id: '%5',
          window_index: 0,
          pane_index: 0,
          type: 'claude',
          id: 'conversation-123',
          process_id: 200,
          process_started_at: 'Sat Jul 26 00:00:00 2026',
          bridge: 'foo',
          cwd: '/tmp',
          detected_at: earlier,
        }],
      } },
    };
    const panes: TmuxPaneRow[] = [
      {
        session_name: 'foo',
        window_index: 0,
        pane_index: 0,
        pane_id: '%99',
        pane_pid: 100,
        pane_tty: '/dev/ttys001',
      },
    ];
    const ps: PsRow[] = [
      { pid: 100, ppid: 1, args: '/bin/zsh' },
      {
        pid: 200,
        ppid: 100,
        started_at: 'Sat Jul 26 00:00:00 2026',
        args: 'claude --remote-control foo',
      },
    ];
    const out = reconcileAgentSessions(reg, panes, ps, NOW);
    expect(out.sessions.foo.agent_sessions[0]).toMatchObject({
      id: 'conversation-123',
      process_id: 200,
      process_started_at: 'Sat Jul 26 00:00:00 2026',
      pane_id: '%99',
      detected_at: earlier,
    });
  });

  it('does not preserve a concrete Claude id across a process replacement in the same pane', () => {
    const earlier = '2026-04-01T00:00:00.000Z';
    const reg: Registry = {
      version: 2,
      hostname: 'mac-mini',
      sessions: {
        foo: {
          ...baseEntry,
          agent_sessions: [{
            pane_id: '%5',
            window_index: 0,
            pane_index: 0,
            type: 'claude',
            id: 'old-conversation',
            process_id: 200,
            bridge: 'old',
            cwd: '/old',
            detected_at: earlier,
          }],
        },
      },
    };
    const panes: TmuxPaneRow[] = [{
      session_name: 'foo',
      window_index: 0,
      pane_index: 0,
      pane_id: '%5',
      pane_pid: 100,
      pane_tty: '/dev/ttys001',
    }];
    const ps: PsRow[] = [
      { pid: 100, ppid: 1, args: '/bin/zsh' },
      { pid: 201, ppid: 100, args: 'claude --remote-control new' },
    ];

    expect(reconcileAgentSessions(reg, panes, ps, NOW).sessions.foo.agent_sessions[0])
      .toMatchObject({
        id: 'pending',
        process_id: 201,
        bridge: 'new',
        detected_at: NOW,
      });
  });

  it('does not preserve a concrete Claude id when the PID is reused', () => {
    const reg: Registry = {
      version: 2,
      hostname: 'mac-mini',
      sessions: {
        foo: {
          ...baseEntry,
          agent_sessions: [{
            pane_id: '%5',
            window_index: 0,
            pane_index: 0,
            type: 'claude',
            id: 'old-conversation',
            process_id: 200,
            process_started_at: 'Sat Jul 26 00:00:00 2026',
            bridge: 'old',
            cwd: '/old',
            detected_at: '2026-07-26T00:00:00.000Z',
          }],
        },
      },
    };
    const panes: TmuxPaneRow[] = [{
      session_name: 'foo',
      window_index: 0,
      pane_index: 0,
      pane_id: '%5',
      pane_pid: 100,
      pane_tty: '/dev/ttys001',
    }];
    const ps: PsRow[] = [
      { pid: 100, ppid: 1, args: '/bin/zsh' },
      {
        pid: 200,
        ppid: 100,
        started_at: 'Sat Jul 26 01:00:00 2026',
        args: 'claude --remote-control new',
      },
    ];

    expect(reconcileAgentSessions(reg, panes, ps, NOW).sessions.foo.agent_sessions[0])
      .toMatchObject({
        id: 'pending',
        process_id: 200,
        process_started_at: 'Sat Jul 26 01:00:00 2026',
        bridge: 'new',
        detected_at: NOW,
      });
  });

  it('does not preserve stale RC metadata when the same conversation resumes in a new process', () => {
    const result = mergeDetectedAgentSession(
      {
        pane_id: '%5',
        window_index: 0,
        pane_index: 0,
        type: 'claude',
        id: 'same-conversation',
        process_id: 200,
        process_started_at: 'Sat Jul 26 00:00:00 2026',
        bridge: 'old-remote-control',
        cwd: '/old',
        detected_at: '2026-07-26T00:00:00.000Z',
      },
      {
        pane_id: '%6',
        window_index: 0,
        pane_index: 0,
        type: 'claude',
        id: 'same-conversation',
        process_id: 201,
        process_started_at: 'Sat Jul 26 01:00:00 2026',
        bridge: null,
        cwd: '/new',
        detected_at: NOW,
      },
    );
    expect(result).toMatchObject({
      id: 'same-conversation',
      pane_id: '%6',
      process_id: 201,
      process_started_at: 'Sat Jul 26 01:00:00 2026',
      bridge: null,
      cwd: '/new',
      detected_at: NOW,
    });
  });
});
