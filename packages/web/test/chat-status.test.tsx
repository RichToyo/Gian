// Chat status (top right of Panel 2) and its Summary: plan, sub-agents, the
// last turn's files and, for an assistant chat, its Workers.
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Session } from '@gian/shared';
import { ChatStatus, oneLine, workerState } from '../src/components/ChatStatus.js';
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
          <ChatStatus
            session={options.session ?? session}
            items={items}
            onShowLastTurn={options.onShowLastTurn ?? vi.fn()}
          />
        </ChatPanelOpenContext.Provider>
      </SessionDirectoryContext.Provider>
    </LocaleProvider>,
  );
}

describe('workerState', () => {
  it('reads a finished assignment as its result and a live one from its chat', () => {
    expect(workerState(assignment({ status: 'completed' }), undefined)).toBe('done');
    expect(workerState(assignment({ status: 'failed' }), undefined)).toBe('failed');
    expect(workerState(assignment({ status: 'stopped' }), undefined)).toBe('stopped');
    expect(workerState(assignment({ status: 'unknown' }), undefined)).toBe('ended');
    expect(workerState(assignment({}), { status: 'pending' } as Session)).toBe('needs-you');
    expect(workerState(assignment({}), { status: 'running' } as Session)).toBe('working');
    expect(workerState(assignment({}), { status: 'done' } as Session)).toBe('waiting');
  });
});

describe('ChatStatus', () => {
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

  it('renders nothing when an idle chat has no plan, sub-agents, changes or Workers', () => {
    const { container } = renderStatus([user()], { session: { ...session, status: 'idle' } as Session });
    expect(container.querySelector('[data-testid="chat-status"]')).toBeNull();
  });

  it('says a running chat is working, for how long since its turn started', () => {
    const started = Date.now() - 125_000;
    renderStatus([{ kind: 'turn-start', id: 'ts', text: '', ts: started, turn: 1 } as TranscriptItem, user()]);
    const pill = screen.getByTestId('chat-status');
    expect(pill).toHaveTextContent('Working 2m');
    expect(pill).toHaveAttribute('data-tone', 'busy');
  });

  it('sums up sub-agents and changed files in the pill, and lists them in the Summary', async () => {
    const actor = userEvent.setup();
    const onShowLastTurn = vi.fn();
    const openPanel = vi.fn();
    renderStatus([user(), agent('running'), diff()], { onShowLastTurn, openPanel });
    const pill = screen.getByTestId('chat-status');
    // Segments as in the mockup: "Working | 1 running | 2 files +6 −…".
    expect(pill.getAttribute('title')).toMatch(/^Working · 1 running · 2 files \+\d+ −\d+ — /);
    expect(pill.querySelectorAll('.cs-sep')).toHaveLength(2);
    expect(pill.querySelector('.add')).toHaveTextContent(/^\+\d+$/);
    expect(pill).toHaveAttribute('data-tone', 'busy');
    expect(screen.queryByTestId('chat-status-summary')).toBeNull();

    await actor.click(pill);
    const summary = screen.getByTestId('chat-status-summary');
    expect(within(summary).getByTestId('cs-agents')).toHaveTextContent('map the reducer');
    // Mockup Summary: who works here and how it is going on top, then one
    // Changes line.
    expect(summary.querySelector('.cs-top')).toHaveTextContent('Working');
    const changes = within(summary).getByTestId('cs-changes');
    expect(changes).toHaveTextContent('2 files in the last turn');
    expect(changes).toHaveTextContent('+6');

    await actor.click(within(changes).getByText('2 files in the last turn'));
    expect(onShowLastTurn).toHaveBeenCalledWith(1, 'src/a.ts');
    expect(screen.queryByTestId('chat-status-summary')).toBeNull();

    await actor.click(pill);
    await actor.click(within(screen.getByTestId('cs-agents')).getByText('map the reducer'));
    expect(openPanel).toHaveBeenCalledWith(expect.objectContaining({ kind: 'agent' }));
  });

  it('closes the Summary on Escape and on a click outside it', async () => {
    const actor = userEvent.setup();
    renderStatus([user(), diff()]);
    await actor.click(screen.getByTestId('chat-status'));
    expect(screen.getByTestId('chat-status-summary')).toBeInTheDocument();
    await actor.keyboard('{Escape}');
    expect(screen.queryByTestId('chat-status-summary')).toBeNull();
    await actor.click(screen.getByTestId('chat-status'));
    await actor.click(document.body);
    expect(screen.queryByTestId('chat-status-summary')).toBeNull();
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
    expect(screen.getByTestId('chat-status-summary')).toHaveTextContent('Ship 0.7');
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

  it('pins the Summary beside the chat, where it renders without the pill', async () => {
    const actor = userEvent.setup();
    const openPanel = vi.fn();
    renderStatus([user(), diff()], { openPanel });
    await actor.click(screen.getByTestId('chat-status'));
    await actor.click(screen.getByTestId('cs-pin'));
    expect(openPanel).toHaveBeenCalledWith({ kind: 'summary' });
    expect(screen.queryByTestId('chat-status-summary')).toBeNull();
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

