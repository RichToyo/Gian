// A conversation's status: the tab Status of a session in the right pane, and
// the same sections pinned as a tab beside it. Plan, subagents, the last
// turn's files, context and last turn and, for an older assistant's chat, its
// Workers, follow-ups and "Stop".
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Session } from '@gian/shared';
import { chatStateWord, oneLine } from '../src/components/ChatStatus.js';
import { SessionStatusBody, durationWords, lastTurn } from '../src/components/SessionStatus.js';
import { SessionDirectoryContext } from '../src/presentation/session-directory.js';
import { ChatPanelOpenContext } from '../src/presentation/chat-panel.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { EN } from '../src/i18n/en.js';
import type { PaAssignment } from '../src/assistants/pa-client.js';
import type { AgentSpawnItem, DiffItem, MsgItem, TranscriptItem } from '../src/types.js';
import { mockFetch } from './setup.js';

const session = { id: 'chat-1', name: 'Release prep', status: 'running', executor: 'codex' } as Session;

function user(turn = 1): MsgItem {
  return { kind: 'user', id: `u-${turn}`, text: 'go', exec: 'codex', ts: 100, turn };
}

function diff(): DiffItem {
  return {
    kind: 'diff', id: 'd-1', ts: 200, turn: 1,
    files: [
      { path: 'src/a.ts', add: 4, del: 1, hunks: [] },
      { path: 'src/b.ts', add: 2, del: 0, hunks: [] },
    ],
  };
}

function agent(status: AgentSpawnItem['status']): AgentSpawnItem {
  return {
    kind: 'agent-spawn', id: 'ag-1', provider: 'claude', description: 'map the reducer',
    status, startedAt: 150, updatedAt: 160, ts: 150, turn: 1,
  };
}

function assignment(overrides: Partial<PaAssignment>): PaAssignment {
  return {
    id: 'as-1', jobId: 'job-1', sessionId: 'worker-1', title: 'Fix the flaky test',
    agentId: 'codex', modelId: null, effort: null, reason: null, status: 'active',
    createdAt: 1, updatedAt: 2, ...overrides,
  };
}

function renderStatus(items: TranscriptItem[], options: {
  sessions?: Session[];
  open?: (id: string) => void;
  openPanel?: (request: unknown) => void;
  onShowLastTurn?: (turn: number, path: string) => void;
  session?: Session;
  pinned?: boolean;
} = {}) {
  const sessions = options.sessions ?? [];
  render(
    <LocaleProvider locale="en">
      <SessionDirectoryContext.Provider value={{
        find: id => sessions.find(candidate => candidate.id === id),
        open: options.open ?? vi.fn(),
      }}>
        <ChatPanelOpenContext.Provider value={(options.openPanel ?? vi.fn()) as never}>
          <SessionStatusBody
            pinned={options.pinned ?? false}
            session={options.session ?? session}
            items={items}
            onShowLastTurn={options.onShowLastTurn ?? vi.fn()}
          />
        </ChatPanelOpenContext.Provider>
      </SessionDirectoryContext.Provider>
    </LocaleProvider>,
  );
  return screen.getByTestId(options.pinned ? 'chat-status-panel' : 'session-status-body');
}

describe('what the status reads', () => {
  it('the first real line of a Worker report, past markers and label-only lines', () => {
    expect(oneLine('pa.progress:\n- Command: wc -l price.js\n- Output: 5')).toBe('Command: wc -l price.js');
    expect(oneLine('## Result:\n\n> All 12 tests pass')).toBe('All 12 tests pass');
    expect(oneLine('Done:')).toBe('Done:');
    expect(oneLine('Fixed: the flaky retry')).toBe('Fixed: the flaky retry');
    expect(oneLine(undefined)).toBe('');
    expect(oneLine('x'.repeat(130))).toHaveLength(120);
  });

  it('the last turn: how long it took and how it ended', () => {
    const items = [
      { kind: 'turn-start', id: 'ts1', text: '', ts: 1_000, turn: 1 },
      user(1),
      { kind: 'turn-end', id: 'te1', text: '', ts: 61_000, turn: 1 },
      { ...user(2), ts: 100_000 },
      { kind: 'turn-end', id: 'te2', text: '', ts: 112_000, turn: 2, outcome: 'failed' },
    ] as TranscriptItem[];
    expect(lastTurn(items.slice(0, 3))).toEqual({ turn: 1, durationMs: 60_000, endedAt: 61_000, outcome: 'worked' });
    // No turn-start marker: from the turn's first item.
    expect(lastTurn(items)).toEqual({ turn: 2, durationMs: 12_000, endedAt: 112_000, outcome: 'failed' });
    expect(lastTurn([user()])).toBeNull();
    expect(durationWords(45_000)).toBe('45s');
    expect(durationWords(130_000)).toBe('2m 10s');
    expect(durationWords(3_900_000)).toBe('1h 5m');
  });

  it('one word for what the chat does, and none at rest', () => {
    const t = (key: string) => (EN as Record<string, string>)[key] ?? key;
    const started = [{ kind: 'turn-start', id: 'ts', text: '', ts: 1_000, turn: 1 } as TranscriptItem, user()];
    expect(chatStateWord({ status: 'running' }, started, 126_000, t)).toMatchObject({ text: 'Running 2m', tone: 'busy' });
    expect(chatStateWord({ status: 'running' }, [user()], 126_000, t)).toMatchObject({ text: 'Running' });
    expect(chatStateWord({ status: 'pending' }, started, 126_000, t)).toMatchObject({ text: 'Needs you', tone: 'attention' });
    expect(chatStateWord({ status: 'error' }, started, 126_000, t)).toMatchObject({ text: 'Failed', tone: 'failed' });
    // Never "Idle" or "Done" while it is looked at (owner 2026-12-05).
    expect(chatStateWord({ status: 'new' }, started, 126_000, t)).toBeNull();
    expect(chatStateWord({ status: 'done' }, started, 126_000, t)).toBeNull();
  });
});

describe('the tab Status of a session', () => {
  beforeEach(() => {
    // An ordinary chat: the Host has no assistant job for it.
    mockFetch(async () => new Response(JSON.stringify({ jobs: [] }), { status: 200 }));
  });

  it('shows the overview and only the sections that have something', () => {
    const panel = renderStatus([
      { kind: 'turn-start', id: 'ts', text: '', ts: Date.now() - 70_000, turn: 1 } as TranscriptItem,
      user(), diff(),
      { kind: 'turn-end', id: 'te', text: '', ts: Date.now() - 5_000, turn: 1, outcome: 'worked' } as TranscriptItem,
    ], {
      session: {
        ...session, status: 'done', agent_name: 'Codex', model: 'gpt-5.5', thinking_effort: 'high',
        context_tokens_used: 152_000, context_window_tokens: 400_000,
        conversation_usage_complete: 1, conversation_total_tokens: 1_250_000,
        conversation_input_tokens: 1_000_000, conversation_output_tokens: 250_000,
      } as Session,
    });
    const overview = within(panel).getByTestId('status-overview');
    expect(overview).toHaveTextContent('Codex');
    expect(overview).toHaveTextContent('gpt-5.5 · High');
    // At rest: no state word.
    expect(within(overview).queryByTestId('status-state')).toBeNull();
    expect(within(overview).getByTestId('status-context')).toHaveTextContent('38% · 152k of 400k');
    expect(within(overview).getByTestId('status-last-turn')).toHaveTextContent(/^Last turnWorked for 1m 5s · \d\d:\d\d$/);
    expect(within(overview).getByTestId('status-tokens')).toHaveTextContent('1.3m in this conversation');
    expect(within(panel).getByTestId('cs-changes')).toHaveTextContent('2 files in the last turn');
    // Nothing to show: no box at all.
    for (const id of ['cs-plan', 'cs-agents', 'cs-workers', 'cs-usage', 'cs-followups', 'cs-stop-job']) {
      expect(within(panel).queryByTestId(id)).toBeNull();
    }
    expect(panel.textContent).not.toMatch(/undefined|null|NaN|Idle/);
  });

  it('lists subagents and changed files, and each row leads on', async () => {
    const actor = userEvent.setup();
    const onShowLastTurn = vi.fn();
    const openPanel = vi.fn();
    const panel = renderStatus([user(), agent('running'), diff()], { onShowLastTurn, openPanel });
    expect(within(panel).getByTestId('status-state')).toHaveTextContent('Running');
    const changes = within(panel).getByTestId('cs-changes');
    expect(changes).toHaveTextContent('+6');
    await actor.click(within(changes).getByText('2 files in the last turn'));
    expect(onShowLastTurn).toHaveBeenCalledWith(1, 'src/a.ts');
    await actor.click(within(within(panel).getByTestId('cs-agents')).getByText('map the reducer'));
    expect(openPanel).toHaveBeenCalledWith(expect.objectContaining({ kind: 'agent' }));
  });

  it('for the chat of an older assistant, shows its Workers and what each is doing, and opens a Worker', async () => {
    const actor = userEvent.setup();
    const due = Date.now() + 60 * 60 * 1000;
    const job = {
      id: 'job-1', botId: 'bot-1', title: 'Ship 0.7', goal: '', sessionId: 'chat-1',
      status: 'working', createdAt: 1, updatedAt: 2,
    };
    mockFetch(async input => {
      const url = String(input);
      if (url === '/api/pa/jobs') return new Response(JSON.stringify({ jobs: [job] }), { status: 200 });
      if (url === '/api/pa/jobs/job-1') {
        return new Response(JSON.stringify({
          job,
          assignments: [
            assignment({ id: 'as-1', sessionId: 'worker-1', title: 'Fix the flaky test' }),
            assignment({ id: 'as-2', sessionId: 'worker-2', title: 'Write release notes' }),
            assignment({ id: 'as-3', sessionId: 'worker-3', title: 'Bump versions', status: 'completed' }),
            assignment({ id: 'as-4', sessionId: 'worker-4', title: 'Plan the beta', status: 'completed' }),
            assignment({ id: 'as-5', sessionId: 'worker-5', title: 'Clean the cache', status: 'unknown' }),
          ],
          events: [{ kind: 'worker.completed', payload: { assignmentId: 'as-4', awaitingReply: true } }],
          timers: [{ id: 'tm-1', key: 'k', dueAt: due, note: 'Check CI', assignmentId: null, status: 'scheduled' }],
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });
    const open = vi.fn();
    renderStatus([user()], {
      open,
      sessions: [
        { id: 'worker-1', status: 'running', agent_name: 'Codex', proxy_plugin_id: 'codex' } as Session,
        { id: 'worker-2', status: 'pending', agent_name: 'Claude Code', proxy_plugin_id: 'claude' } as Session,
      ],
    });
    const workers = await screen.findByTestId('cs-workers');
    expect(workers).toHaveTextContent('1 working · 1 done');
    const rows = workers.querySelectorAll('[data-testid^="cs-worker-"]');
    expect(rows).toHaveLength(5);
    expect(rows[0]).toHaveTextContent('Fix the flaky test');
    expect(rows[0]).toHaveTextContent('Codex');
    expect(rows[0]).toHaveTextContent('Running');
    expect(rows[1]).toHaveTextContent('Needs you');
    expect(rows[2]).toHaveTextContent('Done');
    // Its Bot answers it, not you; and of the last nobody knows how it went.
    expect(rows[3]).toHaveTextContent('Waits for a reply');
    expect(rows[4]).toHaveTextContent('Ended');
    expect([...rows].map(row => row.querySelector('.ui-word')!.getAttribute('data-state'))).toEqual(['running', 'needs', 'done', 'waiting', 'ended']);
    // Amber is the word of the one that waits for you, and no other.
    expect([...rows].map(row => row.querySelector('.ui-tone-warning') !== null)).toEqual([false, true, false, false, false]);
    expect(screen.getByTestId('cs-followups')).toHaveTextContent('Check CI');
    expect(screen.getByTestId('cs-stop-job')).toBeEnabled();

    await actor.click(rows[1] as HTMLElement);
    expect(open).toHaveBeenCalledWith('worker-2');
  });

  it('a failed Worker is red, not amber: nobody waits for you', async () => {
    const job = { id: 'job-1', botId: 'bot-1', title: 'Ship 0.7', goal: '', sessionId: 'chat-1', status: 'working', createdAt: 1, updatedAt: 2 };
    mockFetch(async input => {
      const url = String(input);
      if (url === '/api/pa/jobs') return new Response(JSON.stringify({ jobs: [job] }), { status: 200 });
      if (url === '/api/pa/jobs/job-1') return new Response(JSON.stringify({ job, assignments: [assignment({ status: 'failed' })], timers: [] }), { status: 200 });
      return new Response('{}', { status: 404 });
    });
    renderStatus([user()]);
    const row = (await screen.findByTestId('cs-workers')).querySelector('[data-testid^="cs-worker-"]')!;
    expect(row.querySelector('.ui-word')).toHaveAttribute('data-state', 'failed');
    expect(row.querySelector('.ui-tone-warning')).toBeNull();
  });
});

describe('the Summary pinned as a tab beside the chat', () => {
  beforeEach(() => {
    mockFetch(async () => new Response(JSON.stringify({ jobs: [] }), { status: 200 }));
  });

  it('shows the sections directly', () => {
    const panel = renderStatus([user(), diff()], { pinned: true });
    expect(within(panel).getByTestId('cs-changes')).toHaveTextContent('2 files in the last turn');
  });

  it('or says there is nothing yet', () => {
    expect(renderStatus([user()], { pinned: true })).toHaveTextContent('Nothing to show yet');
  });
});
