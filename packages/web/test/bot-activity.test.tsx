/**
 * A bot's Activity, by task (0.7.0 M7): the pill reads task states only, the
 * status panel (0.7.2) lists Needs you / Workers / Working on / Watching /
 * Done with each task's timeline, the Activity pins as a tab, and the bot's
 * conversation shows a "Task started" card. What the Agent leaves out (a
 * plan, a step, a summary) is simply absent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { PaBotActivityView, PaTaskDetail, PaTaskSummary, Session } from '@gian/shared';
import { LocaleProvider } from '../src/i18n/index.js';
import { BotActivityView, BotActivityTab, TaskCard } from '../src/bots/BotActivity.js';
import { StatusHarness } from './status-harness.js';
import { __resetBotsStoreForTests } from '../src/bots/bots-store.js';
import { __resetActivityUiForTests, ActivityActionsContext, type ActivityActions } from '../src/bots/activity-ui.js';
import { activityPill, factChips, stepTime, taskTimeline } from '../src/bots/activity-model.js';
import { EN } from '../src/i18n/en.js';
import { SessionDirectoryContext, type SessionDirectory } from '../src/presentation/session-directory.js';
import { ChatPanelOpenContext } from '../src/presentation/chat-panel.js';
import { mockFetch } from './setup.js';
import { ChatStatus } from '../src/components/ChatStatus.js';
import type { BotDetail } from '../src/bots/bots-client.js';

const t = (key: string) => EN[key] ?? key;
// The clock is pinned to a local midday so "today" / "yesterday" and the
// HH:MM times never depend on when the suite runs (a follow-up 16 minutes
// ahead read "tomorrow" between 23:44 and midnight). Only Date is faked:
// timers stay real for waitFor.
const NOW = new Date(2026, 11, 3, 12, 0, 0, 0).getTime();
const ago = (minutes: number) => NOW - minutes * 60_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

const bot = {
  id: 'lead', name: 'gian-app lead', instructions: '', agentId: 'codex', modelId: null, effort: null, createdAt: 1,
  sessionId: 'lead-chat', workspaceId: null, taskId: null, conversationError: null, homeWorkspaceId: null,
  pausedAt: null, deletedAt: null, activity: 'working', unseenMessages: 0, activeWorkers: 2, openAsks: 1,
  openWorkItems: 2, icon: 'rocket', color: 'plum',
};

function task(overrides: Partial<PaTaskSummary> = {}): PaTaskSummary {
  return {
    id: 't231', botId: 'lead', title: 'Get #231 green before the 15:00 cut', goal: 'CI green on #231',
    state: 'working', startedAt: ago(13), updatedAt: ago(1), finishedAt: null, startedBy: 'owner',
    currentStep: { index: 3, total: 4, title: 'Fix the flaky relay test' },
    workers: { active: 1, total: 2 }, openAsks: 0, outcome: null, historySessionId: null,
    ...overrides,
  };
}

function view(overrides: Partial<PaBotActivityView> = {}): PaBotActivityView {
  return {
    botId: 'lead',
    activity: 'working',
    counts: { working: 2, needsYou: 1, watching: 4 },
    needsYou: [{
      kind: 'ask', id: 'ask-1', title: 'Tidy up merged branches',
      detail: 'Delete 9 merged branches on gian-app? None has an open PR; the oldest is from October.',
      options: ['Delete 9', 'See list', 'Not now'], at: ago(5), taskId: null, sessionId: null, interactionId: null,
    }],
    working: [
      task(),
      task({ id: 'tel', title: 'Bump Electron to 39.2.1', startedAt: ago(3), currentStep: { index: 2, total: 3, title: 'Update package.json and the lockfile' } }),
    ],
    watching: [
      { kind: 'automation', id: 'sch-1', title: 'Morning CI check', detail: 'Weekdays at 09:00', status: 'active', lastFiredAt: ago(300), nextRunAt: NOW + 3_600_000 },
      { kind: 'automation', id: 'sch-2', title: 'Nightly flaky-test sweep', detail: 'Daily at 23:00', status: 'paused', lastFiredAt: null, nextRunAt: null },
      { kind: 'connector', id: 'b-1', title: 'GitHub CI', detail: 'Wakes the bot', status: 'active', lastFiredAt: ago(9), nextRunAt: null },
      { kind: 'connector', id: 'b-2', title: 'GitHub PR reviews', detail: 'Records facts', status: 'active', lastFiredAt: null, nextRunAt: null },
    ],
    done: [task({
      id: 'tci', title: 'Morning CI check', state: 'done', startedBy: 'automation', startedAt: ago(320), finishedAt: ago(300),
      currentStep: null, workers: { active: 0, total: 0 },
      outcome: { summary: 'main is green · PR #231 red on relay and lint', artifacts: {
        filesChanged: null, checks: [], links: [{ kind: 'pull_request', url: 'https://github.com/x/y/pull/231', number: 231 }],
      } },
    })],
    memoryUpdatedAt: ago(20),
    context: { used: 152_000, window: 400_000, updatedAt: ago(1) },
    ...overrides,
  };
}

/** The #231 timeline: a plan of four steps; the bot placed each Worker on
 *  its step (pa.delegate step). */
function detail231(): PaTaskDetail {
  return {
    task: task(),
    plan: { updatedAt: ago(10), steps: [
      { title: 'Read the failing checks', status: 'done' },
      { title: 'Fix lint drift', status: 'done' },
      { title: 'Fix the flaky relay test', status: 'current' },
      { title: 'Re-run CI and report', status: 'todo' },
    ] },
    entries: [
      { id: 'asked:t231', at: ago(13), kind: 'asked', by: 'owner', text: 'Can you get #231 green before the cut?' },
      { id: 'ws-lint', at: ago(12), kind: 'worker.started', assignmentId: 'as-lint', sessionId: 'w-lint', title: 'Check lint config drift',
        agentId: 'claude', model: null, effort: 'medium', followUp: false, stepIndex: 1 },
      { id: 'ws-relay', at: ago(12), kind: 'worker.started', assignmentId: 'as-relay', sessionId: 'w-relay', title: 'Fix flaky relay test',
        agentId: 'kimi', model: null, effort: null, followUp: false, stepIndex: 2 },
      { id: 'ap-1', at: ago(10), kind: 'approval', decision: 'allowed', sessionId: 'w-lint', assignmentId: 'as-lint',
        workerTitle: 'Check lint config drift', command: 'git push to lead/pr-231', stepIndex: 1 },
      { id: 'wr-lint', at: ago(9), kind: 'worker.result', assignmentId: 'as-lint', sessionId: 'w-lint', title: 'Check lint config drift',
        status: 'completed', durationMs: 180_000, summary: '2 rules changed on main · 4-line fix pushed to lead/pr-231', stepIndex: 1,
        facts: { files: { changed: [{ path: 'eslint.config.js', added: 4, removed: 4 }], total: 1, shared: false }, commands: [],
          checks: [{ kind: 'lint', command: 'pnpm lint', status: 'passed' }], links: [] } },
      { id: 'fu-1', at: ago(11), kind: 'followup', timerId: 'f-1', note: 'Re-check CI on PR #231', dueAt: NOW + 16 * 60_000,
        status: 'scheduled', automationId: 'sch-4', stepIndex: 3 },
    ],
  };
}

const workerSessions: Record<string, Partial<Session>> = {
  'w-lint': { id: 'w-lint', name: 'Check lint config drift', status: 'done', agent_name: 'Claude Code', proxy_plugin_id: 'claude' },
  'w-relay': { id: 'w-relay', name: 'Fix flaky relay test', status: 'running', agent_name: 'Kimi Code', proxy_plugin_id: 'kimi' },
};

interface HostState {
  view: PaBotActivityView | null;
  tasks: Record<string, PaTaskDetail>;
  answers: Array<{ url: string; body: unknown }>;
}

function installHost(state: HostState, detail: { workers?: unknown[]; events?: unknown[] } = {}) {
  mockFetch(async (input, init) => {
    const url = String(input);
    if (url === '/api/pa/bots') {
      return Response.json({ bots: [bot], agents: [
        { id: 'codex', name: 'Codex' }, { id: 'claude', name: 'Claude Code' }, { id: 'kimi', name: 'Kimi Code' },
      ] });
    }
    if (url === '/api/pa/jobs') return Response.json({ jobs: [] });
    if (url === '/api/pa/bots/lead/activity') {
      return state.view ? Response.json(state.view) : new Response('{"error":"Bot activity is unavailable"}', { status: 409 });
    }
    const taskMatch = /^\/api\/pa\/bots\/lead\/tasks\/([^/]+)$/.exec(url);
    if (taskMatch) {
      const found = state.tasks[decodeURIComponent(taskMatch[1]!)];
      return found ? Response.json(found) : new Response('{"error":"Task not found"}', { status: 404 });
    }
    if (url === '/api/pa/bots/lead/asks/ask-1/answer' && init?.method === 'POST') {
      state.answers.push({ url, body: JSON.parse(String(init.body)) });
      if (state.view) {
        state.view = { ...state.view, needsYou: [], counts: { ...state.view.counts, needsYou: 0 } };
      }
      return Response.json({ ask: { id: 'ask-1', status: 'answered' } });
    }
    if (url === '/api/pa/bots/lead') return Response.json({ bot, events: detail.events ?? [], asks: [], workers: detail.workers ?? [] });
    return new Response('{}', { status: 404 });
  });
}

function directory(open = vi.fn()): SessionDirectory {
  return { find: id => workerSessions[id] as Session | undefined, open, otherSide: 'left' };
}

const botSession = { id: 'lead-chat', name: 'gian-app lead', status: 'running', agent_name: 'Codex' } as Session;

function renderPill(options: { actions?: ActivityActions | null; openPanel?: (request: unknown) => void; open?: ReturnType<typeof vi.fn> } = {}) {
  return render(
    <LocaleProvider locale="en">
      <SessionDirectoryContext.Provider value={directory(options.open)}>
        <ChatPanelOpenContext.Provider value={(options.openPanel ?? vi.fn()) as never}>
          <ActivityActionsContext.Provider value={options.actions ?? null}>
            <StatusHarness session={botSession} items={[]} onShowLastTurn={vi.fn()}>
              <TaskCard botId="lead" taskId="t231" title="Get #231 green before the 15:00 cut" at={ago(13)} />
            </StatusHarness>
          </ActivityActionsContext.Provider>
        </ChatPanelOpenContext.Provider>
      </SessionDirectoryContext.Provider>
    </LocaleProvider>,
  );
}

/** The pill once the bot and its Activity are read. */
async function findPill(): Promise<HTMLElement> {
  await waitFor(() => expect(screen.getByTestId('chat-status')).toHaveAttribute('data-kind', 'bot'));
  await waitFor(() => expect(screen.getByTestId('chat-status').querySelector('[data-part]')
    ?? screen.getByTestId('chat-status').getAttribute('data-empty')).toBeTruthy());
  return screen.getByTestId('chat-status');
}

/** Opens the status panel from the pill. */
async function openPanel(): Promise<HTMLElement> {
  fireEvent.click(await findPill());
  return screen.findByTestId('status-panel');
}

const parts = () => [...screen.getByTestId('chat-status').querySelectorAll('.cs-part')].map(part => part.textContent);

describe('bot Activity (by task)', () => {
  let host: HostState;
  beforeEach(() => {
    __resetBotsStoreForTests();
    __resetActivityUiForTests();
    host = { view: view(), tasks: { t231: detail231() }, answers: [] };
    installHost(host);
  });
  afterEach(() => {
    __resetBotsStoreForTests();
    __resetActivityUiForTests();
  });

  it('labels the Jobs action Thread and passes its thread root', () => {
    const focus = { kind: 'job', rootId: 'root-231', botId: 'lead' } as const;
    const onFocus = vi.fn();
    render(<LocaleProvider><BotActivityView bot={bot} variant="panel" channel={{ onFocus }}
      view={view({ working: [task({ focus })] })} /></LocaleProvider>);
    const jobs = screen.getByTestId('activity-jobs');
    fireEvent.click(within(jobs).getByRole('button', { name: /Get #231 green.*Thread/ }));
    expect(onFocus).toHaveBeenCalledWith(focus);
  });

  it('the pill reads task states only, running and needs you (amber)', async () => {
    renderPill();
    await waitFor(() => expect(parts()).toEqual(['2 running', '1 needs you', 'watching 4']));
    expect(screen.getByTestId('chat-status').querySelector('[data-part="needs"]')!.getAttribute('data-tone')).toBe('attention');
    expect(screen.getByTestId('chat-status').textContent).not.toMatch(/Worker/);
  });

  it('never reads "Idle": "Watching 2" with nothing running, "Paused" for a paused bot, else no word', async () => {
    const rest = view({ activity: 'idle', counts: { working: 0, needsYou: 0, watching: 2 } });
    expect(activityPill(rest, t).map(part => part.text)).toEqual(['Watching 2']);
    expect(activityPill({ ...rest, activity: 'paused' }, t).map(part => part.text)).toEqual(['Paused', 'watching 2']);
    expect(activityPill({ ...rest, counts: { working: 0, needsYou: 0, watching: 0 } }, t)).toEqual([]);
    // With nothing to say, the pill is only the way into the status panel.
    host.view = view({ activity: 'idle', counts: { working: 0, needsYou: 0, watching: 0 }, needsYou: [], working: [], watching: [] });
    renderPill();
    await waitFor(() => expect(screen.getByTestId('chat-status')).toHaveAttribute('data-kind', 'bot'));
    await waitFor(() => expect(screen.getByTestId('chat-status').textContent).toBe(''));
    const pill = screen.getByTestId('chat-status');
    expect(pill.getAttribute('aria-label')).toBe('Show status');
    fireEvent.click(pill);
    expect(screen.getByTestId('status-panel').textContent).not.toMatch(/Idle/);
    // Nothing being worked on: no empty "Working on" box.
    expect(screen.queryByTestId('activity-working')).toBeNull();
  });

  it('keeps the pill and the task card while the Activity loads or on a Host without it', async () => {
    host.view = null;
    renderPill();
    await new Promise(resolve => setTimeout(resolve, 20));
    // The pill is there all the same (the bot's Workers, here none).
    const pill = screen.getByTestId('chat-status');
    expect(pill.querySelector('[data-part="needs"]')).toBeNull();
    fireEvent.click(pill);
    expect(screen.getByTestId('status-panel')).toBeTruthy();
    expect(screen.queryByTestId('bot-activity-panel')).toBeNull();
    // The task card still names the task, without progress or a Timeline link.
    const card = screen.getByTestId('bot-task-card');
    expect(card.textContent).toContain('Get #231 green before the 15:00 cut');
    expect(card.textContent).not.toContain('Timeline');
  });

  it('the panel lists Needs you, Working on, Watching, Done, memory and context', async () => {
    renderPill();
    const panel = await openPanel();
    expect(within(panel).getByTestId('status-overview').textContent).toContain('gian-app lead');
    expect(within(panel).getByTestId('status-overview').textContent).toContain('Codex');
    const needs = within(panel).getByTestId('activity-needs-you');
    expect(needs.textContent).toContain('Tidy up merged branches');
    expect(within(needs).getByText('Delete 9')).toBeTruthy();
    const working = within(panel).getByTestId('activity-working');
    expect(working.textContent).toContain('Working on· 2');
    expect(within(working).getByTestId('activity-task-t231').textContent).toContain('Step 3 of 4 · Fix the flaky relay test');
    expect(within(working).getByTestId('activity-task-t231').textContent).toContain('13m');
    const watching = within(panel).getByTestId('activity-watching');
    expect(watching.textContent).toContain('Morning CI checkWeekdays at 09:00');
    expect(watching.textContent).toContain('Nightly flaky-test sweepPaused');
    expect(watching.textContent).toContain('GitHub CIWakes the bot');
    const done = within(panel).getByTestId('activity-done');
    expect(done.textContent).toContain('main is green · PR #231 red on relay and lint');
    expect(done.textContent).toContain('PR #231');
    // Started by an Automation: it says so, and when it finished.
    expect(done.textContent).toContain('Automation');
    expect(done.textContent).toMatch(/(today|yesterday) \d\d:\d\d/);
    // The context reads once, in the overview.
    expect(within(panel).getByTestId('status-context').textContent).toBe('Context38% · 152k of 400k');
    expect(within(panel).queryByTestId('activity-context')).toBeNull();
    expect(within(panel).getByTestId('activity-memory').textContent).toMatch(/^Memory · updated/);
    expect(panel.textContent).not.toMatch(/undefined|null|NaN/);
  });

  // 0.8.3 WS-1: a result chip's URL takes the shared Option-click path to
  // the default browser; a plain click keeps the Activity route.
  it('opens a result chip URL in the default browser on Option-click only', async () => {
    const openExternalUrl = vi.fn().mockResolvedValue(true);
    window.gianDesktop = { openExternalUrl };
    const openUrl = vi.fn();
    try {
      render(
        <LocaleProvider locale="en">
          <ActivityActionsContext.Provider value={{ openUrl } as ActivityActions}>
            <BotActivityView bot={bot} variant="panel" view={view()} />
          </ActivityActionsContext.Provider>
        </LocaleProvider>,
      );
      const chip = [...screen.getByTestId('activity-done').querySelectorAll<HTMLButtonElement>('button.av-chip')]
        .find(button => button.textContent?.includes('PR #231'))!;
      expect(chip).toBeTruthy();
      expect(fireEvent.click(chip, { altKey: true })).toBe(false);
      await waitFor(() => expect(openExternalUrl).toHaveBeenCalledWith('https://github.com/x/y/pull/231'));
      expect(openUrl).not.toHaveBeenCalled();
      fireEvent.click(chip);
      expect(openUrl).toHaveBeenCalledWith('https://github.com/x/y/pull/231', false);
      expect(openExternalUrl).toHaveBeenCalledTimes(1);
    } finally {
      delete window.gianDesktop;
    }
  });

  it("lists the bot's Workers and what each is doing", async () => {
    installHost(host, {
      workers: [
        { id: 'as-relay', jobId: 't231', sessionId: 'w-relay', title: 'Fix flaky relay test', agentId: 'kimi', modelId: null,
          effort: null, reason: null, status: 'active', createdAt: ago(12), updatedAt: ago(1) },
        { id: 'as-lint', jobId: 't231', sessionId: 'w-lint', title: 'Check lint config drift', agentId: 'claude', modelId: null,
          effort: 'medium', reason: null, status: 'completed', createdAt: ago(12), updatedAt: ago(9) },
      ],
      events: [{ id: 'ev-1', botId: 'lead', jobId: 't231', source: 'worker', kind: 'worker.progress', key: 'k1',
        payload: { assignmentId: 'as-relay', note: 'Re-running the relay suite 20 times' }, wake: false, state: 'done',
        error: null, createdAt: ago(2), seenAt: null, delivery: 'seen' }],
    });
    const open = vi.fn();
    renderPill({ open });
    const panel = await openPanel();
    const workers = await within(panel).findByTestId('cs-workers');
    expect(workers.textContent).toContain('1 working · 1 done');
    const rows = workers.querySelectorAll('.cs-worker');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain('Fix flaky relay test');
    expect(rows[0]!.textContent).toContain('Re-running the relay suite 20 times');
    expect(rows[0]!.textContent).toContain('Working');
    expect(rows[1]!.textContent).toContain('Done');
    // Workers come right after Needs you.
    const order = [...panel.querySelectorAll('[data-testid="activity-needs-you"], [data-testid="cs-workers"], [data-testid="activity-working"]')]
      .map(node => node.getAttribute('data-testid'));
    expect(order).toEqual(['activity-needs-you', 'cs-workers', 'activity-working']);
    fireEvent.click(rows[0]!);
    expect(open).toHaveBeenCalledWith('w-relay');
  });

  it('a Worker whose message was set aside waits for a decision and does not count as working', async () => {
    installHost(host, {
      workers: [
        { id: 'as-lint', jobId: 't231', sessionId: 'w-lint', title: 'Check lint config drift', agentId: 'claude', modelId: null, effort: null, reason: null,
          status: 'active', waitingForDecision: 'Waited since before the last start of Gian.', createdAt: ago(120), updatedAt: ago(120) },
      ],
      events: [{ id: 'ev-1', botId: 'lead', jobId: 't231', source: 'worker', kind: 'worker.progress', key: 'k1',
        payload: { assignmentId: 'as-lint', note: 'An older note' }, wake: false, state: 'done',
        error: null, createdAt: ago(200), seenAt: null, delivery: 'seen' }],
    });
    renderPill();
    const workers = await within(await openPanel()).findByTestId('cs-workers');
    expect(workers.textContent).toContain('0 working');
    const row = workers.querySelector('.cs-worker')!;
    expect(row.querySelector('.cs-state')).toHaveTextContent('Waits for a decision');
    expect(row).toHaveTextContent('A message to it was set aside and isn’t sent by itself');
    expect(row).not.toHaveTextContent('An older note');
  });

  it('answers a question in place; the pill drops "needs you"', async () => {
    renderPill();
    await openPanel();
    fireEvent.click(screen.getByTestId('activity-need-option-Delete 9'));
    await waitFor(() => expect(host.answers).toEqual([{ url: '/api/pa/bots/lead/asks/ask-1/answer', body: { answer: 'Delete 9' } }]));
    await waitFor(() => expect(parts()).toEqual(['2 running', 'watching 4']));
    expect(screen.queryByTestId('activity-needs-you')).toBeNull();
    expect(screen.getByTestId('activity-answered-ask-1').textContent).toBe('Tidy up merged branches: Delete 9');
  });

  it('a Worker’s approval opens the Worker’s chat at the request; the bot’s own stays in the bot’s conversation', () => {
    const approval = (sessionId: string) => ({ kind: 'approval' as const, id: `ap-${sessionId}`, title: 'Run the release script', detail: 'command',
      options: [], at: ago(2), taskId: null, sessionId, interactionId: `ap-${sessionId}` });
    const open = vi.fn();
    const onShowConversation = vi.fn();
    const onLeave = vi.fn();
    render(
      <LocaleProvider locale="en">
        <SessionDirectoryContext.Provider value={{ find: () => undefined, open }}>
          <BotActivityView bot={bot} variant="panel" onLeave={onLeave} onShowConversation={onShowConversation}
                           view={view({ needsYou: [approval('w-lint'), approval('lead-chat')] })} />
        </SessionDirectoryContext.Provider>
      </LocaleProvider>,
    );
    const show = (id: string) => fireEvent.click(within(screen.getByTestId(`activity-need-${id}`)).getByRole('button', { name: 'Show in conversation' }));
    show('ap-w-lint');
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith('w-lint', { interactionId: 'ap-w-lint', unavailable: expect.any(Function) });
    expect(onLeave).toHaveBeenCalledTimes(1);
    expect(onShowConversation).not.toHaveBeenCalled();
    // The Worker's chat is gone: the bot's conversation, as before.
    open.mock.calls[0]![1].unavailable();
    expect(onShowConversation).toHaveBeenCalledTimes(1);

    show('ap-lead-chat');
    expect(open).toHaveBeenCalledTimes(1);
    expect(onShowConversation).toHaveBeenCalledTimes(2);
  });

  it('a task opens to its timeline: steps, the Worker per step, what came back, approvals and follow-ups', async () => {
    const open = vi.fn();
    renderPill({ open });
    await openPanel();
    // The first task being worked on shows its timeline; the others are closed.
    expect(within(screen.getByTestId('activity-task-t231')).getByRole('button', { expanded: true })).toBeTruthy();
    expect(within(screen.getByTestId('activity-task-tel')).getByRole('button', { expanded: false })).toBeTruthy();
    const timeline = await screen.findByTestId('activity-timeline-t231');
    expect(timeline.textContent).toMatch(/^You asked at \d\d:\d\d · running 13m/);
    expect(['done', 'done', 'current', 'todo'].map((status, index) =>
      screen.getByTestId(`activity-step-${index}`).classList.contains(status))).toEqual([true, true, true, true]);
    const lintStep = screen.getByTestId('activity-step-1');
    expect(lintStep.textContent).toContain('2. Fix lint drift');
    const lint = within(lintStep).getByTestId('activity-worker-w-lint');
    expect(lint.textContent).toBe('Check lint config driftClaude Code · MediumDone');
    expect(lintStep.textContent).toContain('2 rules changed on main · 4-line fix pushed to lead/pr-231');
    expect(lintStep.textContent).toContain('1 file changed');
    expect(lintStep.textContent).toContain('Lint passes');
    expect(within(lintStep).getByTestId('activity-approval').textContent)
      .toMatch(/^Allowed git push to lead\/pr-231 for Check lint config drift · \d\d:\d\d$/);
    // The current step: its Worker still working, no result yet.
    const relayStep = screen.getByTestId('activity-step-2');
    expect(within(relayStep).getByTestId('activity-worker-w-relay').textContent).toBe('Fix flaky relay testKimi Code · DefaultWorking');
    expect(relayStep.textContent).toMatch(/since \d\d:\d\d/);
    expect(within(screen.getByTestId('activity-step-3')).getByTestId('activity-followup').textContent)
      .toMatch(/^Scheduled: Re-check CI on PR #231 · today \d\d:\d\d$/);
    // A Worker opens in the other pane; the floating panel makes way.
    fireEvent.click(lint);
    expect(open).toHaveBeenCalledWith('w-lint');
    expect(screen.queryByTestId('status-panel')).toBeNull();
  });

  it('without a plan lists the Workers by time with no step headers, and leaves out what is missing', async () => {
    const plain = detail231();
    plain.plan = null;
    plain.entries = plain.entries
      .map(entry => ({ ...entry, stepIndex: undefined }))
      .map(entry => (entry.kind === 'worker.result' ? { ...entry, summary: undefined, facts: null } : entry));
    host.tasks.t231 = plain;
    host.view = view({ working: [task({ currentStep: null })] });
    renderPill();
    await openPanel();
    const row = screen.getByTestId('activity-task-t231');
    // No step line: the row says what is going on instead.
    expect(row.textContent).toContain('1 Worker running');
    expect(row.textContent).not.toContain('Step');
    const timeline = await screen.findByTestId('activity-timeline-t231');
    expect(within(timeline).queryByTestId('activity-step-0')).toBeNull();
    const loose = within(timeline).getByTestId('activity-loose');
    const workers = [...loose.querySelectorAll('[data-testid^="activity-worker-"]')].map(node => node.getAttribute('data-testid'));
    expect(workers).toEqual(['activity-worker-w-lint', 'activity-worker-w-relay']);
    expect(loose.querySelector('.av-res svg + span')?.textContent ?? '').not.toContain('2 rules');
    expect(loose.querySelector('.av-chips')).toBeNull();
    expect(timeline.textContent).not.toMatch(/undefined|null|NaN|\d\. $/);
    // The task card without a plan: title and state, no progress bar.
    const card = screen.getByTestId('bot-task-card');
    expect(card.querySelector('.tk-bar')).toBeNull();
    expect(card.textContent).not.toContain('Step');
  });

  it('the task card shows step progress and opens the status panel at its timeline', async () => {
    renderPill();
    const card = await screen.findByTestId('bot-task-card');
    await waitFor(() => expect(card.textContent).toContain('Step 3 of 4 · Fix the flaky relay test'));
    expect(card.textContent).toMatch(/^Task started · \d\d:\d\d/);
    expect(card.textContent).toContain('Working · 13m');
    expect(card.textContent).toContain('Timeline');
    expect([...card.querySelectorAll('.tk-bar i')].map(bar => bar.className)).toEqual(['done', 'done', 'current', 'todo']);
    expect(screen.queryByTestId('status-panel')).toBeNull();
    fireEvent.click(within(card).getByRole('button'));
    const panel = await screen.findByTestId('status-panel');
    expect(await within(panel).findByTestId('activity-timeline-t231')).toBeTruthy();
  });

  it('pins: the panel pin opens the Activity tab; a pinned Activity takes the task card', async () => {
    const pin = vi.fn();
    const { unmount } = renderPill({ actions: { pinned: false, pin } });
    await openPanel();
    fireEvent.click(screen.getByTestId('status-panel-pin'));
    expect(pin).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('status-panel')).toBeNull();
    unmount();

    const pinAgain = vi.fn();
    renderPill({ actions: { pinned: true, pin: pinAgain } });
    // The pill always toggles the status panel.
    await openPanel();
    expect(pinAgain).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('chat-status'));
    expect(screen.queryByTestId('status-panel')).toBeNull();
    // The task card shows the pinned tab.
    await waitFor(() => expect(within(screen.getByTestId('bot-task-card')).getByRole('button')).toBeTruthy());
    fireEvent.click(within(screen.getByTestId('bot-task-card')).getByRole('button'));
    await waitFor(() => expect(pinAgain).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('status-panel')).toBeNull();
  });

  it('without the app actions, the panel pin asks the chat panel for the Activity', async () => {
    const openPanelRequest = vi.fn();
    renderPill({ openPanel: openPanelRequest });
    await openPanel();
    fireEvent.click(screen.getByTestId('status-panel-pin'));
    expect(openPanelRequest).toHaveBeenCalledWith({ kind: 'activity' });
  });

  it('the pinned tab shows the Activity in two columns; Unpin closes it', async () => {
    const onUnpin = vi.fn();
    render(
      <LocaleProvider locale="en">
        <SessionDirectoryContext.Provider value={directory()}>
          <BotActivityTab sessionId="lead-chat" onUnpin={onUnpin} />
        </SessionDirectoryContext.Provider>
      </LocaleProvider>,
    );
    const pinned = await screen.findByTestId('bot-activity-pinned');
    expect(pinned.querySelector('.av-cols > .av-c1 [data-testid="activity-working"]')).toBeTruthy();
    expect(pinned.querySelector('.av-cols > .av-c2 [data-testid="activity-watching"]')).toBeTruthy();
    expect(pinned.querySelector('.av-cols > .av-c2 [data-testid="activity-done"]')).toBeTruthy();
    expect(screen.queryByTestId('bot-activity-pin')).toBeNull();
    fireEvent.click(screen.getByTestId('bot-activity-unpin'));
    expect(onUnpin).toHaveBeenCalled();
  });
});

describe('the bot Summary line (shown while the Activity loads)', () => {
  const detail = (activity: string): BotDetail => ({
    bot: { ...bot, activity } as BotDetail['bot'], workItems: [], workers: [], followups: [], asks: [],
    interactions: [], events: [], automations: [], history: [],
  });
  const line = (activity: string, status: Session['status']) => {
    const { unmount } = render(
      <LocaleProvider locale="en">
        <ChatStatus variant="panel" session={{ id: 'lead-chat', name: 'gian-app lead', status, agent_name: 'Codex' } as Session}
                    items={[]} onShowLastTurn={vi.fn()} bot={detail(activity)} />
      </LocaleProvider>,
    );
    const text = screen.getByTestId('chat-status-panel').querySelector('.cs-top-text span')?.textContent ?? '';
    unmount();
    return text;
  };
  it('says Running, Needs you or Paused, and nothing at rest (never "Idle")', () => {
    expect(line('working', 'running')).toBe(' · Codex · Running');
    expect(line('needs_you', 'pending')).toBe(' · Codex · Needs you');
    expect(line('idle', 'done')).toBe(' · Codex');
  });
});

describe('activity model', () => {
  it('groups a timeline under the plan steps and leaves unplaced entries loose', () => {
    const detail = detail231();
    detail.entries.push({ id: 'm-1', at: ago(2), kind: 'memory', files: [{ path: 'MEMORY.md', change: 'modified' }] });
    const model = taskTimeline(detail);
    expect(model.steps.map(step => step.nodes.map(node => node.id))).toEqual([
      [], ['worker:as-lint'], ['worker:as-relay'], ['fu-1'],
    ]);
    const lint = model.steps[1]!.nodes[0]!;
    expect(lint.kind === 'worker' && lint.notes.map(note => note.id)).toEqual(['ap-1']);
    expect(model.loose.map(node => node.id)).toEqual(['m-1']);
    expect(stepTime(model.steps[0]!, t)).toBeNull();
    expect(stepTime(model.steps[1]!, t)).toMatch(/^\d\d:\d\d–\d\d:\d\d$/);
    expect(stepTime(model.steps[2]!, t)).toMatch(/^since \d\d:\d\d$/);
    expect(stepTime(model.steps[3]!, t)).toBeNull();
  });

  it('reads Worker facts as chips: files, checks with counts, links', () => {
    expect(factChips({
      files: { changed: [{ path: 'a.ts', added: 1, removed: 0 }, { path: 'b.ts', added: 2, removed: 1 }], total: 2, shared: true },
      commands: [],
      checks: [
        { kind: 'test', command: 'pnpm test', status: 'failed', failed: 3 },
        { kind: 'typecheck', command: 'tsc -b', status: 'passed' },
        { kind: 'build', command: 'vite build', status: 'running' },
      ],
      links: [{ kind: 'merge_request', url: 'https://gitlab.com/x/-/merge_requests/12', number: 12 }],
    }, t).map(chip => [chip.label, chip.tone])).toEqual([
      ['2 files changed', undefined],
      ['3 tests fail', 'bad'],
      ['Types check', 'ok'],
      ['Building', 'running'],
      ['MR !12', undefined],
    ]);
    expect(factChips({ files: { changed: [], total: 0, shared: false }, commands: [], checks: [], links: [] }, t)).toEqual([]);
    expect(factChips(null, t)).toEqual([]);
  });
});

describe('task card fallbacks', () => {
  beforeEach(() => {
    __resetBotsStoreForTests();
    mockFetch(async () => new Response('{}', { status: 404 }));
  });
  it('a task the Activity does not list shows its title only', async () => {
    render(<LocaleProvider locale="en"><TaskCard botId="lead" taskId={null} title="Ship 0.7" at={ago(1)} /></LocaleProvider>);
    const card = screen.getByTestId('bot-task-card');
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    expect(card.textContent).toMatch(/^Task started · \d\d:\d\dShip 0\.7$/);
    expect(card.querySelector('button')).toBeNull();
  });
});
