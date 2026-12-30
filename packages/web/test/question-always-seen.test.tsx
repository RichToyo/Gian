// v0.8.5: a bot's question is a message with buttons, and nothing is fixed
// above the composer. So wherever the question is (a closed thread, far up,
// not loaded, behind another pane), a pill over the composer says so and leads
// to it, and the head says it all the time.
import { readFileSync } from 'node:fs';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { createRuntime, HostConversationTab } from '../src/conversations/HostConversations.js';
import { fixtureConversations, type FixtureConversations } from '../harness/fixtures/fixture-conversations.js';
import { LocalImExtrasContext, unsupportedLocalImExtras, type LocalPhase } from '../src/conversations/local-im-extras.js';
import { writePane } from '../src/conversations/scope-memory.js';
import type { ConversationHistory, ConversationMessage, ConversationThread, TaskProjection } from '../src/conversations/shared-types.js';
import type { RightPane } from '../src/conversations/ConversationView.js';
import type { BotView } from '../src/bots/bots-client.js';
import { fakeResizeObserver } from './scroller-layout.js';

class Eye {
  static all: Eye[] = [];
  targets = new Set<Element>();
  constructor(private readonly said: IntersectionObserverCallback, readonly options: IntersectionObserverInit = {}) { Eye.all.push(this); }
  observe(target: Element) { this.targets.add(target); }
  unobserve(target: Element) { this.targets.delete(target); }
  disconnect() { this.targets.clear(); }
  takeRecords() { return []; }
  /** The one that watches the buttons in `inside`. */
  static of(inside: Element) { return Eye.all.find(eye => [...eye.targets].some(target => inside.contains(target)))!; }
  /** The owner sees `inside` (or no longer does), or `share` of its buttons. */
  static sees(inside: Element, seen: boolean, share = seen ? 1 : 0) {
    act(() => {
      for (const eye of Eye.all) for (const target of [...eye.targets]) if (inside.contains(target)) {
        eye.said([{ target, isIntersecting: seen, intersectionRatio: share } as unknown as IntersectionObserverEntry], eye as unknown as IntersectionObserver);
      }
    });
  }
}
const scrolled = vi.fn();
beforeEach(() => {
  Eye.all = [];
  scrolled.mockClear();
  vi.stubGlobal('IntersectionObserver', Eye);
  vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function scrollIntoView(this: HTMLElement) { scrolled(this.dataset.entryId); });
  localStorage.clear();
  writePane('build', null);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

type Room = { history: ConversationHistory; thread: ConversationThread; task: TaskProjection | null; directory: { items: Array<{ needsYou: number }> } };
const room = (adapter: FixtureConversations) => adapter.scenes[0]! as unknown as Room;

async function mount(adapter: FixtureConversations, { pane, phases = [] }: { pane?: RightPane; phases?: LocalPhase[] } = {}) {
  const store = new ConversationStore(adapter);
  store.start();
  await act(async () => { await store.loadDirectory(); });
  const runtime = createRuntime(store, null, { answer: envelope => adapter.answerDecision(envelope) });
  if (pane) runtime.requestPane('build', pane);
  const openInBot = vi.fn();
  const openWorker = vi.fn();
  const extras = { ...unsupportedLocalImExtras, supports: (name: string) => name === 'phases', phases: async () => phases };
  render(
    <LocaleProvider>
      <LocalImExtrasContext.Provider value={extras as typeof unsupportedLocalImExtras}>
        <HostConversationTab runtime={runtime} channelId="build" bots={[{ id: 'inbox', name: 'Inbox' } as never]} agentOf={() => null}
                             onOpenWorker={openWorker} onOpenInBot={openInBot} />
      </LocalImExtrasContext.Provider>
    </LocaleProvider>,
  );
  await screen.findByTestId('timeline');
  return { store, runtime, openInBot, openWorker, user: userEvent.setup() };
}

/** The scene's question, asked in a post of its own instead of in the thread. */
function inTimeline(adapter: FixtureConversations, id = 'asked') {
  const { history, thread, task } = room(adapter);
  const reply = thread.items.find(item => item.decision)!;
  const { decision } = reply;
  delete (reply as { decision?: unknown }).decision;
  const target = { ...decision!.target!, rootId: id, entryId: id };
  const post = { ...structuredClone(history.items[0]!), kind: 'post', id, seq: 90, author: reply.author, text: 'May I run the release check?',
    summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false }, decision: { ...decision!, target } } as unknown as ConversationMessage;
  task!.ownerDecision!.target = target;
  if (task!.decision) task!.decision.target = target;
  return post;
}

describe('a question the owner does not see', () => {
  it('in a closed thread: the pill says so and opens the thread at it; seen, the pill goes', async () => {
    const { user } = await mount(fixtureConversations());
    const pill = await screen.findByTestId('needs-pill');
    expect(pill).toHaveTextContent('1 needs you');
    await user.click(pill);
    const pane = await screen.findByTestId('thread-pane');
    const card = await within(pane).findByTestId('decision-occurrence');
    expect(card.closest('[data-entry-id]')).toHaveAttribute('data-focused', 'true');
    // Until it is known to be on the screen, the pill stays.
    expect(screen.getByTestId('needs-pill')).toBeInTheDocument();
    Eye.sees(card, true);
    expect(screen.queryByTestId('needs-pill')).toBeNull();
  });

  it('scrolled away again: the pill is back, and leads there a second time', async () => {
    const { user } = await mount(fixtureConversations());
    await user.click(await screen.findByTestId('needs-pill'));
    const card = await within(await screen.findByTestId('thread-pane')).findByTestId('decision-occurrence');
    Eye.sees(card, true);
    Eye.sees(card, false);
    scrolled.mockClear();
    await user.click(screen.getByTestId('needs-pill'));
    await waitFor(() => expect(scrolled).toHaveBeenCalledWith(card.closest<HTMLElement>('[data-entry-id]')!.dataset.entryId));
  });

  it('in the timeline: no pill while it is on the screen; out of it, the pill leads back without opening a pane', async () => {
    const adapter = fixtureConversations();
    const post = inTimeline(adapter);
    room(adapter).history.items.push(post as never);
    const { user } = await mount(adapter);
    const card = await screen.findByTestId('decision-occurrence');
    Eye.sees(card, true);
    await waitFor(() => expect(screen.queryByTestId('needs-pill')).toBeNull());
    Eye.sees(card, false);
    await user.click(screen.getByTestId('needs-pill'));
    await waitFor(() => expect(scrolled).toHaveBeenCalledWith('asked'));
    expect(screen.queryByTestId('thread-pane')).toBeNull();
  });

  it('far up and not loaded: the pill loads the messages around it', async () => {
    const adapter = fixtureConversations();
    const post = inTimeline(adapter, 'long-ago');
    const latest = adapter.history.bind(adapter);
    adapter.history = async (channelId, query, signal) => {
      const page = await latest(channelId, query, signal) as ConversationHistory;
      return query.around === 'long-ago' ? { ...page, items: [post as never], newerCursor: 'newer' } : page;
    };
    const { user } = await mount(adapter);
    expect(screen.queryByTestId('decision-occurrence')).toBeNull();
    await user.click(await screen.findByTestId('needs-pill'));
    expect(await screen.findByTestId('decision-occurrence')).toBeInTheDocument();
    await waitFor(() => expect(scrolled).toHaveBeenCalledWith('long-ago'));
    // Among older messages it is still said while the question is not seen.
    expect(screen.getByTestId('needs-pill')).toBeInTheDocument();
  });

  it('behind another pane: the pill stays over the composer', async () => {
    const { user } = await mount(fixtureConversations(), { pane: { kind: 'members' } });
    expect(await screen.findByTestId('conversation-members-pane')).toBeInTheDocument();
    await user.click(await screen.findByTestId('needs-pill'));
    expect(await within(await screen.findByTestId('thread-pane')).findByTestId('decision-occurrence')).toBeInTheDocument();
  });

  it('a strip of its buttons at the edge is not enough: the pill stays until most of them are there', async () => {
    const { user } = await mount(fixtureConversations());
    await user.click(await screen.findByTestId('needs-pill'));
    const card = await within(await screen.findByTestId('thread-pane')).findByTestId('decision-occurrence');
    Eye.sees(card, true, .3);
    expect(screen.getByTestId('needs-pill')).toBeInTheDocument();
    Eye.sees(card, true, .7);
    expect(screen.queryByTestId('needs-pill')).toBeNull();
  });

  it('behind the composer of a thread it is not seen, and a composer that grows is looked at again', async () => {
    let high = 94;
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.classList.contains('cv-thread-dock') ? high : 0; });
    const { paint } = fakeResizeObserver();
    const { user } = await mount(fixtureConversations());
    await user.click(await screen.findByTestId('needs-pill'));
    const card = await within(await screen.findByTestId('thread-pane')).findByTestId('decision-occurrence');
    expect(Eye.of(card).options.rootMargin).toBe('0px 0px -94px 0px');
    high = 160;
    paint(document.querySelector('.cv-thread-dock')!);
    expect(Eye.of(card).options.rootMargin).toBe('0px 0px -160px 0px');
  });

  it('under a pane that covers the messages it is not seen: the pill stands over that pane, and leads there', async () => {
    let page = 1200;
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) { return this.classList.contains('right-pane-host') ? page : 0; });
    const adapter = fixtureConversations();
    const post = inTimeline(adapter);
    room(adapter).history.items.push(post as never);
    const { user } = await mount(adapter, { pane: { kind: 'members' } });
    Eye.sees(await screen.findByTestId('decision-occurrence'), true);
    await waitFor(() => expect(screen.queryByTestId('needs-pill')).toBeNull());
    act(() => { page = 600; window.dispatchEvent(new Event('resize')); });
    const pane = screen.getByTestId('conversation-members-pane');
    await user.click(within(pane).getByTestId('needs-pill'));
    expect(screen.queryByTestId('conversation-members-pane')).toBeNull();
    await waitFor(() => expect(scrolled).toHaveBeenCalledWith('asked'));
  });

  it('two at once, one of them on the screen: the pill speaks of the other', async () => {
    const adapter = fixtureConversations();
    room(adapter).directory.items[0]!.needsYou = 2;
    const { user } = await mount(adapter);
    expect(await screen.findByTestId('needs-pill')).toHaveTextContent('2 need you');
    await user.click(screen.getByTestId('needs-pill'));
    Eye.sees(await within(await screen.findByTestId('thread-pane')).findByTestId('decision-occurrence'), true);
    expect(screen.getByTestId('needs-pill')).toHaveTextContent('1 needs you');
  });

  it('without a way to know what is on the screen, the pill always says it', async () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    const { user } = await mount(fixtureConversations());
    await user.click(await screen.findByTestId('needs-pill'));
    await within(await screen.findByTestId('thread-pane')).findByTestId('decision-occurrence');
    expect(screen.getByTestId('needs-pill')).toHaveTextContent('1 needs you');
  });
});

describe('a question that is in no message', () => {
  it('of a Worker: the pill opens the Worker', async () => {
    const adapter = fixtureConversations();
    const { task, thread } = room(adapter);
    delete (thread.items.find(item => item.decision) as { decision?: unknown }).decision;
    delete (task as { ownerDecision?: unknown }).ownerDecision;
    delete (task!.decision as { target?: unknown }).target;
    (task as { origin: unknown }).origin = null;
    const { user, openWorker } = await mount(adapter);
    await user.click(await screen.findByTestId('needs-pill'));
    await waitFor(() => expect(openWorker).toHaveBeenCalledWith('worker'));
  });

  it('of a bot that only says it waits: the pill names no message and opens the bot', async () => {
    const adapter = fixtureConversations();
    const { history, thread, directory } = room(adapter);
    directory.items[0]!.needsYou = 0;
    (adapter.scenes[0] as unknown as Room).task = null;
    delete (thread.items.find(item => item.decision) as { decision?: unknown }).decision;
    const last = history.items.at(-1)!;
    const { user, openInBot } = await mount(adapter, { phases: [{ entryId: last.id, botId: 'inbox', phase: 'needs_you' } as LocalPhase] });
    const pill = await screen.findByTestId('needs-pill');
    expect(pill).toHaveTextContent('1 needs you');
    expect(screen.getByTestId('needs-jump')).toHaveTextContent('1');
    await user.click(pill);
    expect(openInBot.mock.calls).toEqual([['inbox', { tab: 'task', card: true }]]);
  });
});

/**
 * What the Go Host sends today: `needsYou` 0 for every conversation, no
 * decision on a message and no tasks. Only the bot says that it waits, and
 * the buttons are on its page, in the tab "Tasks".
 */
describe('a question only the bot itself knows, in its DM', () => {
  const AT_THE_CARD = ['inbox', { tab: 'task', card: true }];
  async function dm({ waits, ask, channelId = 'inbox-dm' }: { waits: number; ask?: boolean; channelId?: string }) {
    const adapter = fixtureConversations();
    for (const scene of adapter.scenes as unknown as Room[]) for (const item of scene.directory.items) item.needsYou = 0;
    adapter.tasks = async () => { throw new Error('The task list does not fit'); };
    writePane(channelId, null);
    const store = new ConversationStore(adapter);
    store.start();
    await act(async () => { await store.loadDirectory(); });
    const runtime = createRuntime(store, null);
    if (ask) runtime.requestQuestion(channelId);
    const openInBot = vi.fn();
    const page = (n: number) => (
      <LocaleProvider>
        <HostConversationTab runtime={runtime} channelId={channelId} bots={[{ id: 'inbox', name: 'Inbox', openAsks: n } as unknown as BotView]} waits={new Map([['inbox', n]])}
                             agentOf={() => null} onOpenWorker={vi.fn()} onOpenInBot={openInBot} />
      </LocaleProvider>
    );
    const view = render(page(waits));
    await screen.findByTestId('timeline');
    return { runtime, openInBot, user: userEvent.setup(), now: (n: number) => act(async () => { view.rerender(page(n)); }) };
  }

  it('the pill and the head say it, and both lead to its card on the bot’s page, though the tasks can’t be read', async () => {
    const { user, openInBot } = await dm({ waits: 2 });
    expect(await screen.findByTestId('needs-pill')).toHaveTextContent('2 need you');
    expect(screen.getByTestId('needs-jump')).toHaveTextContent('2');
    expect(openInBot).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('needs-pill'));
    await user.click(screen.getByTestId('needs-jump'));
    expect(openInBot.mock.calls).toEqual([AT_THE_CARD, AT_THE_CARD]);
    // The DM stays as it was.
    expect(document.querySelector('.right-pane')).toBeNull();
  });

  it('answered: nothing says any more that something waits', async () => {
    const { now } = await dm({ waits: 1 });
    expect(await screen.findByTestId('needs-pill')).toBeInTheDocument();
    await now(0);
    expect(screen.queryByTestId('needs-pill')).toBeNull();
    expect(screen.queryByTestId('needs-jump')).toBeNull();
  });

  it('asked for from the sidebar or by a notification: it goes on to the card, once', async () => {
    const { runtime, openInBot, now } = await dm({ waits: 1, ask: true });
    await waitFor(() => expect(openInBot.mock.calls).toEqual([AT_THE_CARD]));
    await now(2);
    expect(openInBot).toHaveBeenCalledTimes(1);
    act(() => runtime.requestQuestion('inbox-dm'));
    await waitFor(() => expect(openInBot).toHaveBeenCalledTimes(2));
  });

  it('in a channel nothing of it is said: the bot’s own DM does', async () => {
    await dm({ waits: 1, channelId: 'build' });
    expect(screen.queryByTestId('needs-pill')).toBeNull();
    expect(screen.queryByTestId('needs-jump')).toBeNull();
  });
});

describe('two questions, and one of the two reads fails', () => {
  it('one answered, the count already lower, the tasks not read again: the other is still said', async () => {
    const adapter = fixtureConversations();
    const here = room(adapter);
    const second = structuredClone(here.task!) as unknown as { taskId: string; ownerDecision: { occurrenceId: string; target?: unknown }; decision: { occurrenceId: string; target?: unknown } | null };
    second.taskId = 'second';
    delete (second as { activity?: unknown }).activity;
    second.ownerDecision.occurrenceId = 'other';
    if (second.decision) second.decision.occurrenceId = 'other';
    const tasks = adapter.tasks.bind(adapter);
    let fails = false;
    adapter.tasks = async (...args: Parameters<typeof tasks>) => {
      if (fails) throw new Error('offline');
      const read = await tasks(...args);
      return args[0] === 'build' ? [...read, second as unknown as TaskProjection] : read;
    };
    here.directory.items[0]!.needsYou = 2;
    const { store, user } = await mount(adapter);
    await act(async () => { await store.loadTasks('build'); });
    expect(screen.getByTestId('thread-link-question')).toHaveTextContent('2 need you');
    await user.click(await screen.findByTestId('needs-pill'));
    const card = await within(await screen.findByTestId('thread-pane')).findByTestId('decision-occurrence');
    fails = true;
    here.directory.items[0]!.needsYou = 1;
    await user.click(within(card).getAllByRole('button')[0]!);
    expect(await screen.findByTestId('decision-answered-occurrence')).toBeInTheDocument();
    await act(async () => { await store.loadDirectory(); });
    expect(screen.getByTestId('needs-pill')).toHaveTextContent('1 needs you');
    expect(screen.getByTestId('needs-jump')).toHaveTextContent('1');
    expect(screen.getByTestId('thread-link-question')).toHaveTextContent('1 needs you');
  });
});

describe('the sign in the head', () => {
  it('is the amber count of the sidebar, there while the question waits, and leads to it', async () => {
    const { user } = await mount(fixtureConversations());
    const sign = await screen.findByTestId('needs-jump');
    expect(sign.querySelector('.ui-count[data-kind="needs"]')).toHaveTextContent('1');
    await user.click(sign);
    const card = await within(await screen.findByTestId('thread-pane')).findByTestId('decision-occurrence');
    Eye.sees(card, true);
    expect(screen.getByTestId('needs-jump')).toBeInTheDocument();
  });
});

describe('the pill and the last message', () => {
  it('makes room for itself at the end of the list, so it covers no message', async () => {
    await mount(fixtureConversations());
    await screen.findByTestId('needs-pill');
    expect(document.querySelector('.cv-scroll')).toHaveAttribute('data-asked', 'true');
    const css = readFileSync('src/styles/message-row.css', 'utf8');
    expect(css).toContain('.cv-scroll[data-asked="true"] .cv-end { height: 28px; }');
    // And it is solid: the words under it don't show through.
    expect(/\.cv-pill-needs \{[^}]*\}/.exec(css)![0]).toContain('linear-gradient(var(--st-warn-fill) 0 0), var(--surface)');
    // In a thread the composer makes the room, and what passes there can be clicked.
    const dock = /\.cv-thread-dock:has\(> \.cv-pills > \.cv-pill-needs\) \{([^}]*)\}/.exec(css)![1];
    expect(dock).toMatch(/border-top: 28px solid transparent;.*pointer-events: none;/);
    expect(css).toContain('.cv-thread-dock:has(> .cv-pills > .cv-pill-needs) > * { pointer-events: auto; }');
  });
});

describe('the question itself', () => {
  it('while it waits, the bar of its thread and the Workers in both heads say so; answered, none of them does', async () => {
    const adapter = fixtureConversations();
    const { user } = await mount(adapter);
    await waitFor(() => expect(screen.getByTestId('thread-link-question')).toHaveTextContent('1 needs you'));
    const mark = (at: string) => screen.getByTestId(at).querySelector('.ui-dot[data-state="needs"]');
    expect(mark('head-workers')).not.toBeNull();
    await user.click(await screen.findByTestId('needs-pill'));
    const card = await within(await screen.findByTestId('thread-pane')).findByTestId('decision-occurrence');
    expect(mark('thread-workers')).not.toBeNull();
    await user.click(within(card).getAllByRole('button')[0]!);
    await screen.findByTestId('decision-answered-occurrence');
    expect([mark('head-workers'), mark('thread-workers')]).toEqual([null, null]);
    expect(screen.getByTestId('thread-link-question')).not.toHaveTextContent('needs you');
  });

  it('answered: the buttons go, one line says what was chosen, and nothing says that something waits', async () => {
    const adapter = fixtureConversations();
    const { user } = await mount(adapter);
    await user.click(await screen.findByTestId('needs-pill'));
    const card = await within(await screen.findByTestId('thread-pane')).findByTestId('decision-occurrence');
    room(adapter).directory.items[0]!.needsYou = 0;
    await user.click(within(card).getAllByRole('button')[0]!);
    expect(await screen.findByTestId('decision-answered-occurrence')).toBeInTheDocument();
    expect(within(screen.getByTestId('decision-occurrence')).queryAllByRole('button')).toEqual([]);
    await waitFor(() => expect(screen.queryByTestId('needs-pill')).toBeNull());
  });
});
