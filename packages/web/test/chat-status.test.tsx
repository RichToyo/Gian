// Chat status (top right of Panel 2): the pill is always there in a Chat or
// a Bot and toggles the status panel (plan, sub-agents, the last turn's
// files, context and last turn and, for an assistant, its Workers).
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Session } from '@gian/shared';
import { ChatStatus, oneLine, workerState } from '../src/components/ChatStatus.js';
import { durationWords, lastTurn } from '../src/components/StatusPanel.js';
import { StatusHarness } from './status-harness.js';
import { SessionDirectoryContext } from '../src/presentation/session-directory.js';
import { ChatPanelOpenContext } from '../src/presentation/chat-panel.js';
import { LocaleProvider } from '../src/i18n/index.js';
import type { PaAssignment } from '../src/assistants/pa-client.js';
import type { AgentSpawnItem, DiffItem, MsgItem, TranscriptItem } from '../src/types.js';
import { mockFetch } from './setup.js';

const session = { id: 'chat-1', name: 'Release prep', status: 'running' } as Session;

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
} = {}) {
  const sessions = options.sessions ?? [];
  return render(
    <LocaleProvider locale="en">
      <SessionDirectoryContext.Provider value={{
        find: id => sessions.find(candidate => candidate.id === id),
        open: options.open ?? vi.fn(),
      }}>
        <ChatPanelOpenContext.Provider value={(options.openPanel ?? vi.fn()) as never}>
          <StatusHarness
            session={options.session ?? session}
            items={items}
            onShowLastTurn={options.onShowLastTurn ?? vi.fn()}
          />
        </ChatPanelOpenContext.Provider>
      </SessionDirectoryContext.Provider>
    </LocaleProvider>,
  );
}

/** The pill alone, as the header renders it. */
function renderPill(props: Partial<Parameters<typeof ChatStatus>[0]> & { session: Session }) {
  const onToggle = vi.fn();
  const view = render(
    <LocaleProvider locale="en">
      <ChatStatus items={[user()]} onShowLastTurn={vi.fn()} job={null} onToggle={onToggle} {...props} />
    </LocaleProvider>,
  );
  return { ...view, onToggle, pill: screen.getByTestId('chat-status') };
}

describe('the status pill', () => {
  beforeEach(() => {
    mockFetch(async () => new Response(JSON.stringify({ jobs: [] }), { status: 200 }));
  });

  it('is there and clickable in every state of a chat, at rest with only the panel icon', async () => {
    const actor = userEvent.setup();
    for (const status of ['new', 'done'] as const) {
      const { pill, onToggle, unmount } = renderPill({ session: { ...session, status } as Session });
      expect(pill).toHaveAttribute('data-kind', 'chat');
      expect(pill).toHaveAttribute('data-empty', 'true');
      expect(pill).toHaveAttribute('aria-expanded', 'false');
      // Never "Idle" or "Done" while it is looked at (owner 2026-12-05).
      expect(pill.textContent).toBe('');
      expect(pill).toHaveAccessibleName('Show status');
      expect(pill.querySelector('.chat-status-icon')).not.toBeNull();
      await actor.click(pill);
      expect(onToggle).toHaveBeenCalledTimes(1);
      unmount();
    }
    const cases: Array<[Session['status'], string, string]> = [
      ['running', 'Running', 'busy'],
      ['pending', 'Needs you', 'attention'],
      ['error', 'Failed', 'failed'],
    ];
    for (const [status, word, tone] of cases) {
      const { pill, onToggle, unmount } = renderPill({ session: { ...session, status } as Session });
      expect(pill).toHaveTextContent(word);
      expect(pill).toHaveAttribute('data-tone', tone);
      expect(pill.getAttribute('title')).toBe(`${word} — Show status`);
      await actor.click(pill);
      expect(onToggle).toHaveBeenCalledTimes(1);
      unmount();
    }
  });

  it('says how long a running chat has been at it, and that the panel is open', () => {
    const started = Date.now() - 125_000;
    const { pill } = renderPill({
      session,
      items: [{ kind: 'turn-start', id: 'ts', text: '', ts: started, turn: 1 } as TranscriptItem, user()],
      open: true,
    });
    expect(pill).toHaveTextContent('Running 2m');
    expect(pill).toHaveAttribute('data-tone', 'busy');
    expect(pill).toHaveAttribute('aria-expanded', 'true');
    expect(pill.getAttribute('title')).toBe('Running 2m — Hide status');
  });

  it('for a bot, reads its Activity by task, and stays clickable when there is nothing to say', async () => {
    const actor = userEvent.setup();
    const botDetail = {
      bot: { id: 'lead', name: 'Lead', activity: 'working', sessionId: 'chat-1' },
      workItems: [], workers: [], followups: [], asks: [], interactions: [], events: [], automations: [], history: [],
    } as unknown as import('../src/bots/bots-client.js').BotDetail;
    const busy = {
      botId: 'lead', activity: 'working', counts: { working: 2, needsYou: 1, watching: 4 },
      needsYou: [], working: [], watching: [], done: [], memoryUpdatedAt: null, context: null,
    } as import('@gian/shared').PaBotActivityView;
    const first = renderPill({ session: { ...session, status: 'running' } as Session, bot: botDetail, activity: busy });
    expect(first.pill).toHaveAttribute('data-kind', 'bot');
    expect([...first.pill.querySelectorAll('.cs-part')].map(part => part.textContent))
      .toEqual(['2 running', '1 needs you', 'watching 4']);
    expect(first.pill).toHaveAttribute('data-tone', 'busy');
    first.unmount();

    const rest = renderPill({
      session: { ...session, status: 'done' } as Session,
      bot: botDetail,
      activity: { ...busy, activity: 'idle', counts: { working: 0, needsYou: 0, watching: 0 } },
    });
    expect(rest.pill.textContent).toBe('');
    expect(rest.pill).toHaveAccessibleName('Show status');
    await actor.click(rest.pill);
    expect(rest.onToggle).toHaveBeenCalledTimes(1);
    rest.unmount();

    // Before the Activity is read (or on a Host without it): its Workers.
    const fallback = renderPill({
      session: { ...session, status: 'done' } as Session,
      bot: { ...botDetail, workers: [assignment({ status: 'completed' })] } as never,
      activity: null,
    });
    expect(fallback.pill).toHaveTextContent('1 done');
  });
});

describe('the status panel', () => {
  beforeEach(() => {
    // An ordinary chat: the Host has no assistant job for it.
    mockFetch(async () => new Response(JSON.stringify({ jobs: [] }), { status: 200 }));
  });

  it('reads the first real line of a Worker report, past markers and label-only lines', () => {
    expect(oneLine('pa.progress:\n- Command: wc -l price.js\n- Output: 5')).toBe('Command: wc -l price.js');
    expect(oneLine('## Result:\n\n> All 12 tests pass')).toBe('All 12 tests pass');
    expect(oneLine('Done:')).toBe('Done:');
    expect(oneLine('Fixed: the flaky retry')).toBe('Fixed: the flaky retry');
    expect(oneLine(undefined)).toBe('');
    expect(oneLine('x'.repeat(130))).toHaveLength(120);
  });

  it('reads the last turn: how long it took and how it ended', () => {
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

  it('opens from the pill with the overview and only the sections that have something', async () => {
    const actor = userEvent.setup();
    renderStatus([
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
    expect(screen.queryByTestId('status-panel')).toBeNull();
    await actor.click(screen.getByTestId('chat-status'));
    const panel = screen.getByTestId('status-panel');
    expect(screen.getByTestId('chat-status')).toHaveAttribute('aria-expanded', 'true');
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
    for (const id of ['cs-plan', 'cs-agents', 'cs-workers', 'cs-usage', 'cs-followups']) {
      expect(within(panel).queryByTestId(id)).toBeNull();
    }
    expect(panel.textContent).not.toMatch(/undefined|null|NaN|Idle/);
    // The pill closes it again.
    await actor.click(screen.getByTestId('chat-status'));
    expect(screen.queryByTestId('status-panel')).toBeNull();
  });

  it('floating over a narrow conversation, goes away on Escape or a click elsewhere', async () => {
    const actor = userEvent.setup();
    renderStatus([user(), diff()]);
    await actor.click(screen.getByTestId('chat-status'));
    expect(screen.getByTestId('status-panel')).toHaveAttribute('data-mode', 'overlay');
    await actor.keyboard('{Escape}');
    expect(screen.queryByTestId('status-panel')).toBeNull();
    await actor.click(screen.getByTestId('chat-status'));
    await actor.click(screen.getByTestId('outside'));
    expect(screen.queryByTestId('status-panel')).toBeNull();
    await actor.click(screen.getByTestId('chat-status'));
    await actor.click(screen.getByTestId('status-panel-close'));
    expect(screen.queryByTestId('status-panel')).toBeNull();
  });

  it('sums up sub-agents and changed files in the pill, and each row of the panel leads on', async () => {
    const actor = userEvent.setup();
    const onShowLastTurn = vi.fn();
    const openPanel = vi.fn();
    renderStatus([user(), agent('running'), diff()], { onShowLastTurn, openPanel });
    const pill = screen.getByTestId('chat-status');
    // Segments as in the mockup: "Running | 1 running | 2 files +6 −…".
    expect(pill.getAttribute('title')).toMatch(/^Running · 1 running · 2 files \+\d+ −\d+ — Show status$/);
    expect(pill.querySelectorAll('.cs-sep')).toHaveLength(2);
    expect(pill.querySelector('.add')).toHaveTextContent(/^\+\d+$/);
    expect(pill).toHaveAttribute('data-tone', 'busy');

    await actor.click(pill);
    const panel = screen.getByTestId('status-panel');
    expect(within(panel).getByTestId('cs-agents')).toHaveTextContent('map the reducer');
    expect(within(panel).getByTestId('status-state')).toHaveTextContent('Running');
    const changes = within(panel).getByTestId('cs-changes');
    expect(changes).toHaveTextContent('+6');
    await actor.click(within(changes).getByText('2 files in the last turn'));
    expect(onShowLastTurn).toHaveBeenCalledWith(1, 'src/a.ts');
    // Floating, it makes way for what it opened.
    expect(screen.queryByTestId('status-panel')).toBeNull();

    await actor.click(pill);
    await actor.click(within(screen.getByTestId('cs-agents')).getByText('map the reducer'));
    expect(openPanel).toHaveBeenCalledWith(expect.objectContaining({ kind: 'agent' }));
  });

  it('for an assistant chat, shows its Workers and what each is doing, and opens a Worker', async () => {
    const actor = userEvent.setup();
    const due = Date.now() + 60 * 60 * 1000;
    mockFetch(async input => {
      const url = String(input);
      if (url === '/api/pa/jobs') {
        return new Response(JSON.stringify({
          jobs: [{ id: 'job-1', botId: 'bot-1', title: 'Ship 0.7', goal: '', sessionId: 'chat-1',
            status: 'working', createdAt: 1, updatedAt: 2 }],
        }), { status: 200 });
      }
      if (url === '/api/pa/jobs/job-1') {
        return new Response(JSON.stringify({
          job: { id: 'job-1', botId: 'bot-1', title: 'Ship 0.7', goal: '', sessionId: 'chat-1',
            status: 'working', createdAt: 1, updatedAt: 2 },
          assignments: [
            assignment({ id: 'as-1', sessionId: 'worker-1', title: 'Fix the flaky test' }),
            assignment({ id: 'as-2', sessionId: 'worker-2', title: 'Write release notes' }),
            assignment({ id: 'as-3', sessionId: 'worker-3', title: 'Bump versions', status: 'completed' }),
          ],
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
    const pill = await screen.findByTestId('chat-status');
    await waitFor(() => expect(pill.getAttribute('title')).toMatch(/^1 working · 1 done · 1 needs you · next /));
    expect(pill.querySelector('[data-tone="attention"]')).toHaveTextContent('1 needs you');
    expect(pill).toHaveAttribute('data-tone', 'attention');

    await actor.click(pill);
    const workers = screen.getByTestId('cs-workers');
    expect(workers).toHaveTextContent('1 working · 1 done');
    const rows = workers.querySelectorAll('.cs-worker');
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent('Fix the flaky test');
    expect(rows[0]).toHaveTextContent('Codex');
    expect(rows[0]).toHaveTextContent('Working');
    expect(rows[1]).toHaveTextContent('Needs you');
    expect(rows[2]).toHaveTextContent('Done');
    expect(screen.getByTestId('cs-followups')).toHaveTextContent('Check CI');

    await actor.click(rows[1] as HTMLElement);
    expect(open).toHaveBeenCalledWith('worker-2');
  });

  it('pins the Summary as a tab beside the chat and closes', async () => {
    const actor = userEvent.setup();
    const openPanel = vi.fn();
    renderStatus([user(), diff()], { openPanel });
    await actor.click(screen.getByTestId('chat-status'));
    await actor.click(screen.getByTestId('status-panel-pin'));
    expect(openPanel).toHaveBeenCalledWith({ kind: 'summary' });
    expect(screen.queryByTestId('status-panel')).toBeNull();
  });

  it('as a pinned panel shows the sections directly, or says there is nothing yet', () => {
    const { unmount } = render(
      <LocaleProvider locale="en">
        <ChatStatus variant="panel" session={session} items={[user(), diff()]} onShowLastTurn={vi.fn()} />
      </LocaleProvider>,
    );
    const panel = screen.getByTestId('chat-status-panel');
    expect(within(panel).getByTestId('cs-changes')).toHaveTextContent('2 files in the last turn');
    expect(screen.queryByTestId('chat-status')).toBeNull();
    unmount();
    render(
      <LocaleProvider locale="en">
        <ChatStatus variant="panel" session={session} items={[user()]} onShowLastTurn={vi.fn()} />
      </LocaleProvider>,
    );
    expect(screen.getByTestId('chat-status-panel')).toHaveTextContent('Nothing to show yet');
  });
});

