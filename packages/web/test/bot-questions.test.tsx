// What a bot asks the owner, on the bot's own page (v0.8.5): a message with
// buttons where it asked, and a pill over the box that leads back to it while
// its buttons are not on the screen. The Host's answers here are in the form
// the Go Host sends them (internal/pa/types.go `Ask`, stored as "pending").
import type { ReactNode } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaBotActivityView } from '@gian/shared';
import { __resetFeedback, getSnapshot } from '../src/feedback.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { answerBotAsk, hostAsk, loadBot, type BotDetail } from '../src/bots/bots-client.js';
import { __resetBotsStoreForTests, refreshBot, refreshBotActivity } from '../src/bots/bots-store.js';
import { __resetActivityUiForTests, showTask } from '../src/bots/activity-ui.js';
import { BotTaskDrawer } from '../src/botsv8/BotTaskDrawer.js';
import { ConversationPage, type PagePane } from '../src/components/ConversationPage.js';
import { SessionMain } from '../src/views/SessionMain.js';
import type { TranscriptItem } from '../src/types.js';
import { sessionContractFixture } from './fixtures/ws-contract.js';
import { createOperationHarness } from './operation-test-utils.js';
import { mockFetch } from './setup.js';

vi.mock('../src/api.js', async importOriginal => {
  const never = () => new Promise<never>(() => {});
  return {
    ...(await importOriginal<typeof import('../src/api.js')>()),
    loadChanged: never, loadProxyModels: never, loadProxyCapabilities: async () => ({ capabilities: {} }),
    loadSlashCommands: never, loadSessionSlashCommands: never, loadNativeConfig: never, loadAgents: async () => [],
  };
});

const { wrapper: Dispatching } = createOperationHarness();
const inDispatch = (node: ReactNode) => <Dispatching>{node}</Dispatching>;

/** Which buttons are on the screen. */
class Eye {
  static all: Eye[] = [];
  targets = new Set<Element>();
  constructor(private readonly said: IntersectionObserverCallback) { Eye.all.push(this); }
  observe(target: Element) { this.targets.add(target); }
  unobserve(target: Element) { this.targets.delete(target); }
  disconnect() { this.targets.clear(); }
  takeRecords() { return []; }
  static sees(inside: Element, seen: boolean) {
    act(() => {
      for (const eye of Eye.all) for (const target of [...eye.targets]) if (inside.contains(target)) {
        eye.said([{ target, isIntersecting: seen, intersectionRatio: seen ? 1 : 0 } as unknown as IntersectionObserverEntry], eye as unknown as IntersectionObserver);
      }
    });
  }
}

const BOT = {
  id: 'lead', name: 'Lead', instructions: '', agentId: 'a', modelId: null, effort: null, createdAt: 1, sessionId: 'lead-chat', workspaceId: null,
  taskId: null, conversationError: null, homeWorkspaceId: null, pausedAt: null, deletedAt: null, activity: 'idle', unseenMessages: 0,
  activeWorkers: 0, openAsks: 0, openWorkItems: 0,
};
const at = (minute: number) => new Date(Date.UTC(2026, 11, 26, 20, minute)).toISOString();
/** With options, and without: the Go Host leaves out what is empty. */
const WITH = { id: 'ask-1', botId: 'lead', question: 'Ship **2.4** today?', options: ['Ship it', 'Wait'], status: 'pending', createdAt: at(1) };
const WITHOUT = { id: 'ask-2', botId: 'lead', question: 'What is it called?', status: 'pending', createdAt: at(2) };

let asks: Array<Record<string, unknown>>;
let posts: Array<{ url: string; body: unknown }>;
/** What was read since the last answer. */
let reads: string[];
let activityOf: (() => PaBotActivityView) | null;
/** The older Host puts a name around its answer. */
let named: boolean;
beforeEach(() => {
  localStorage.clear();
  __resetBotsStoreForTests();
  __resetActivityUiForTests();
  Eye.all = [];
  vi.stubGlobal('IntersectionObserver', Eye);
  vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => undefined);
  asks = [];
  posts = [];
  reads = [];
  activityOf = null;
  named = false;
  __resetFeedback();
  mockFetch(async (input, init) => {
    const url = String(input);
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { answer: string };
      posts.push({ url, body });
      const id = url.split('/').at(-2);
      asks = asks.map(ask => (ask.id === id ? { ...ask, status: 'answered', answer: body.answer, answeredAt: at(5) } : ask));
      const ask = asks.find(one => one.id === id);
      reads = [];
      return Response.json(named ? { ask } : ask);
    }
    reads.push(url);
    if (url === '/api/pa/bots/lead/activity' && activityOf) return Response.json(activityOf());
    if (url === '/api/pa/bots') return Response.json({ bots: [BOT], agents: [] });
    if (url === '/api/pa/bots/lead') return Response.json({ bot: BOT, workItems: null, workers: null, followups: null, events: null, automations: null, history: null, asks });
    if (url === '/api/pa/jobs') return Response.json({ jobs: [] });
    return new Response('{}', { status: 404 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers();
  // Whatever a test did: the app showed no error for it.
  expect(getSnapshot().toasts.filter(note => note.kind === 'error')).toEqual([]);
});

const said: TranscriptItem[] = [
  { kind: 'user', id: 'u1', exec: 'codex', text: 'Prepare the release', ts: Date.parse(at(0)), turn: 1 },
  { kind: 'assistant', id: 'a1', exec: 'codex', text: 'I have two questions.', ts: Date.parse(at(0)) + 5_000, turn: 1 },
] as TranscriptItem[];

function page(items = said, over: { pane?: PagePane | null; waiting?: number; onElsewhere?: () => void } = {}) {
  const noop = vi.fn();
  return inDispatch(
    <LocaleProvider locale="en">
      <ConversationPage pane={over.pane ?? null} waiting={over.waiting} onElsewhere={over.onElsewhere} testId="page">
        <SessionMain
          session={sessionContractFixture({ id: 'lead-chat', status: 'done' })} workspace={null} items={items} hydrated pending={false} queue={[]}
          onSend={noop} onSendSkill={noop} onStop={noop} onApprove={noop} onQueueAdd={noop} onQueueRemove={noop} onQueueUpdate={noop} onQueueClear={noop}
          onQueueSendNow={noop} onSteer={noop} onSetMode={noop} onSetModel={noop} onSetEffort={noop} onSetServiceTier={noop} onSetNativeConfig={noop} onShowLastTurnChanges={noop}
        />
      </ConversationPage>
    </LocaleProvider>,
  );
}
const card = (id: string) => screen.findByTestId(`bot-ask-${id}`);

describe('in the Host’s own form', () => {
  it('a question it calls "pending" is open; its times are text, and what is empty is missing', async () => {
    asks = [WITH, WITHOUT, { ...WITH, id: 'ask-3', status: 'answered', answer: 'Wait', answeredAt: at(4) }, { ...WITH, id: 'ask-4', status: 'cancelled' }];
    const { asks: read, workers, events } = await loadBot('lead');
    expect(read[0]).toEqual({
      id: 'ask-1', botId: 'lead', jobId: null, sessionId: null, interactionId: null, question: 'Ship **2.4** today?', options: ['Ship it', 'Wait'],
      status: 'open', answer: null, createdAt: Date.parse(at(1)), answeredAt: null,
    });
    expect(read[1]).toMatchObject({ status: 'open', options: [] });
    expect(read[2]).toMatchObject({ status: 'answered', answer: 'Wait', answeredAt: Date.parse(at(4)) });
    // Taken back: nobody has to answer it any more.
    expect(read[3]).toMatchObject({ status: 'closed', answer: null });
    expect([workers, events]).toEqual([[], []]);
  });

  it('and one from the older Host reads the same', () => {
    expect(hostAsk({ ...WITH, status: 'open', createdAt: Date.parse(at(1)), jobId: null, answer: null, answeredAt: null } as never))
      .toEqual(hostAsk(WITH as never));
  });

  it.each([['itself', false], ['with a name around it, as the older Host sends it', true]])('its answer comes back in it too: the question %s', async (_, wrapped) => {
    asks = [WITH];
    named = wrapped;
    expect(await answerBotAsk('lead', 'ask-1', 'Wait')).toMatchObject({ status: 'answered', answer: 'Wait', answeredAt: Date.parse(at(5)) });
  });
});

describe('in the bot’s conversation', () => {
  it('with options: they are its buttons, the first one main, and other words can be written', async () => {
    asks = [WITH];
    render(page());
    const asked = await card('ask-1');
    expect(asked.closest('.cv-msg')).toHaveAttribute('data-author', 'agent');
    expect(asked).toHaveTextContent('Ship 2.4 today?');
    expect(within(asked).getAllByRole('button').map(button => button.textContent)).toEqual(['Ship it', 'Wait', 'Answer']);
    expect(within(asked).getByRole('button', { name: 'Answer' })).toBeDisabled();
    await userEvent.click(within(asked).getByRole('button', { name: 'Wait' }));
    expect(posts).toEqual([{ url: '/api/pa/bots/lead/asks/ask-1/answer', body: { answer: 'Wait' } }]);
  });

  it('without options: a field, and Enter sends the words', async () => {
    asks = [WITHOUT];
    render(page());
    const asked = await card('ask-2');
    expect(within(asked).getAllByRole('button').map(button => button.textContent)).toEqual(['Answer']);
    await userEvent.type(within(asked).getByRole('textbox', { name: 'Your answer' }), 'Blue whale{Enter}');
    expect(posts).toEqual([{ url: '/api/pa/bots/lead/asks/ask-2/answer', body: { answer: 'Blue whale' } }]);
  });

  it('is answered once, however fast somebody presses', async () => {
    asks = [WITH];
    render(page());
    const asked = await card('ask-1');
    const [ship, wait] = within(asked).getAllByRole('button') as [HTMLElement, HTMLElement];
    fireEvent.click(ship);
    fireEvent.click(wait);
    await waitFor(async () => expect(await card('ask-1')).toHaveTextContent('You answered: Ship it'));
    expect(posts.map(post => post.body)).toEqual([{ answer: 'Ship it' }]);
  });

  it('answered, its words stay where they were asked, with one quiet line under them; and so after a reload', async () => {
    asks = [WITH];
    const first = render(page());
    await userEvent.click(within(await card('ask-1')).getByRole('button', { name: 'Ship it' }));
    await waitFor(async () => expect(await card('ask-1')).toHaveTextContent(/^Ship 2\.4 today\?You answered: Ship it$/));
    expect(within(await card('ask-1')).queryByRole('button')).toBeNull();
    first.unmount();
    __resetBotsStoreForTests();
    render(page());
    expect(await card('ask-1')).toHaveTextContent(/^Ship 2\.4 today\?You answered: Ship it$/);
  });

  it('the answer that the bot got is not told a second time', async () => {
    asks = [{ ...WITH, status: 'answered', answer: 'Ship it', answeredAt: at(3) }];
    render(page([...said, { kind: 'user', id: 'u2', exec: 'codex', turn: 2, ts: Date.parse(at(3)), text: 'Owner answered your question ask-1 "Ship **2.4** today?": Ship it' } as TranscriptItem]));
    await card('ask-1');
    expect(screen.getAllByText(/You answered/)).toHaveLength(1);
    expect(screen.getAllByText(/today\?/)).toHaveLength(1);
  });

  it('one the Host does not list any more is still a line where the answer came', async () => {
    render(page([...said, { kind: 'user', id: 'u2', exec: 'codex', turn: 2, ts: Date.parse(at(3)), text: 'Owner answered your question ask-0 "Ship 2.3?": Ship it' } as TranscriptItem]));
    expect(await screen.findByText('You answered: Ship it')).toBeInTheDocument();
    expect(screen.queryByTestId('bot-ask-ask-0')).toBeNull();
  });

  it('an answer that did not arrive leaves the question open', async () => {
    asks = [WITH];
    render(page());
    const asked = await card('ask-1');
    mockFetch(async (_input, init) => (init?.method === 'POST' ? new Response('{"error":"locked"}', { status: 500 }) : Response.json({ bot: BOT, asks })));
    await userEvent.click(within(asked).getByRole('button', { name: 'Ship it' }));
    await waitFor(() => expect(within(asked).getByRole('button', { name: 'Ship it' })).toBeEnabled());
    expect(asked).toHaveAttribute('data-state', 'open');
    // Here, and only here, an error belongs to it.
    expect(getSnapshot().toasts).toMatchObject([{ kind: 'error', message: 'locked' }]);
    __resetFeedback();
  });
});

describe('the pill over the box', () => {
  const pill = () => screen.queryByTestId('needs-pill');

  it('is not there for a question in front of the owner, not even for a moment', async () => {
    asks = [WITH];
    render(page());
    const asked = await card('ask-1');
    expect(pill()).toBeNull();
    Eye.sees(asked, true);
    await act(async () => { await new Promise(done => { setTimeout(done, 300); }); });
    expect(pill()).toBeNull();
  });

  it('says what is scrolled away, leads back to it with the focus on it, and goes when it is seen', async () => {
    asks = [WITH];
    render(page());
    const asked = await card('ask-1');
    await waitFor(() => expect(pill()).toHaveTextContent('1 needs you'));
    await userEvent.click(pill()!);
    expect(asked).toHaveFocus();
    expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalled();
    Eye.sees(asked, true);
    await waitFor(() => expect(pill()).toBeNull());
  });

  it('counts the one that comes while the page is open', async () => {
    asks = [WITH];
    render(page());
    Eye.sees(await card('ask-1'), true);
    asks = [WITH, WITHOUT];
    await act(async () => { await refreshBot('lead'); });
    Eye.sees(await card('ask-1'), false);
    await waitFor(() => expect(pill()).toHaveTextContent('2 need you'));
  });

  it('of what stands in no message (a Worker’s request) it leads to the bot’s tab Tasks', async () => {
    const onElsewhere = vi.fn();
    render(page(said, { waiting: 1, onElsewhere }));
    await waitFor(() => expect(pill()).toHaveTextContent('1 needs you'));
    await userEvent.click(pill()!);
    expect(onElsewhere).toHaveBeenCalledTimes(1);
  });

  it('is in the pane that covers the messages, and closes it on the way', async () => {
    asks = [WITH];
    const onClose = vi.fn();
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) { return this.classList.contains('right-pane-host') ? 600 : 0; });
    render(page(said, { pane: { widthId: 'x', title: 'Memory', testId: 'pane', onClose, children: <p>notes</p> } }));
    await card('ask-1');
    const over = await within(screen.getByTestId('pane')).findByTestId('needs-pill');
    await userEvent.click(over);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('in the bot’s Tasks', () => {
  const job = (id: string, state: string, at: number) => ({ id, title: `Job ${id}`, goal: `Goal of ${id}`, state, startedAt: at, updatedAt: at, finishedAt: state === 'done' ? at : null, outcome: { summary: `Result of ${id}` } });
  const activity = (over: Partial<PaBotActivityView>) => ({ botId: 'lead', activity: 'idle', counts: { working: 0, needsYou: 0, watching: 0 }, needsYou: [], working: [], watching: [], done: [], memoryUpdatedAt: null, context: null, ...over }) as unknown as PaBotActivityView;
  const drawer = (view: PaBotActivityView) => inDispatch(
    <LocaleProvider locale="en"><BotTaskDrawer botId="lead" detail={{ bot: BOT, workItems: [], workers: [], followups: [], asks: [], automations: [] } as unknown as BotDetail} activity={view} openWorkerId={null} onOpenWorker={vi.fn()} onOpenSession={vi.fn()} /></LocaleProvider>,
  );

  it('a question without options is answered there in words, too', async () => {
    asks = [WITHOUT];
    render(drawer(activity({ needsYou: [{ kind: 'ask', id: 'ask-2', title: 'What is it called?', detail: '', options: [], at: 1, taskId: null, sessionId: null, interactionId: null }] })));
    const asked = screen.getByTestId('botpane-ask-ask-2');
    expect(within(asked).getByRole('button', { name: 'Answer' })).toBeDisabled();
    await userEvent.type(within(asked).getByRole('textbox', { name: 'Your answer' }), ' Blue whale {Enter}');
    expect(posts).toEqual([{ url: '/api/pa/bots/lead/asks/ask-2/answer', body: { answer: 'Blue whale' } }]);
  });

  it.each([['Go', false], ['older', true]])('after an answer in words to the %s Host: no error, and both are read again', async (_, wrapped) => {
    asks = [WITHOUT];
    named = wrapped;
    const waits = { kind: 'ask' as const, id: 'ask-2', title: 'What is it called?', detail: '', options: [], at: 1, taskId: null, sessionId: null, interactionId: null };
    const open = activity({ counts: { working: 0, needsYou: 1, watching: 0 }, needsYou: [waits] });
    activityOf = () => (asks[0]!.status === 'pending' ? open : activity({}));
    await act(() => refreshBotActivity('lead'));
    render(drawer(open));
    await userEvent.type(within(screen.getByTestId('botpane-ask-ask-2')).getByRole('textbox', { name: 'Your answer' }), 'Blue whale{Enter}');
    await waitFor(() => expect(reads).toEqual(expect.arrayContaining(['/api/pa/bots/lead/activity', '/api/pa/bots/lead'])));
    expect(getSnapshot().toasts).toEqual([]);
  });

  it('one with options is answered once there, however fast somebody presses', async () => {
    asks = [WITH];
    render(drawer(activity({ needsYou: [{ kind: 'ask', id: 'ask-1', title: 'Ship 2.4 today?', detail: '', options: ['Ship it', 'Wait'], at: 1, taskId: null, sessionId: null, interactionId: null }] })));
    const [ship, wait] = within(screen.getByTestId('botpane-ask-ask-1')).getAllByRole('button') as [HTMLElement, HTMLElement];
    fireEvent.click(ship);
    // They rest while the answer is on its way.
    expect(wait).toBeDisabled();
    fireEvent.click(wait);
    await waitFor(() => expect(posts).not.toHaveLength(0));
    expect(posts.map(post => post.body)).toEqual([{ answer: 'Ship it' }]);
  });

  it('"Timeline" on a task’s card opens that task, also an old finished one', () => {
    const done = Array.from({ length: 7 }, (_, index) => job(`d${index}`, 'done', 100 - index));
    const view = activity({ working: [job('now', 'working', 200), job('then', 'working', 150)], done } as never);
    const { rerender } = render(drawer(view));
    // The one at the top is open by itself.
    expect(screen.getByText('Goal of now')).toBeInTheDocument();
    expect(screen.queryByText('Goal of then')).toBeNull();
    act(() => showTask('lead', 'then'));
    expect(screen.getByText('Goal of then')).toBeInTheDocument();
    expect(screen.queryByTestId('botpane-completed-d6')).toBeNull();
    act(() => showTask('lead', 'd6'));
    rerender(drawer(view));
    expect(within(screen.getByTestId('botpane-completed-d6')).getByRole('button', { expanded: true })).toBeInTheDocument();
    expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalled();
  });
});
