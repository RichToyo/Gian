// v0.8.5: the page of a conversation: one head, its tabs, and one pane on the
// right that shows one thing at a time and goes back the way it came. And what
// the timeline says about time and news: the day, the "New" line, and the two
// pills over messages the owner doesn't see.
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { createRuntime, HostConversationTab } from '../src/conversations/HostConversations.js';
import { fixtureConversations, type FixtureConversations } from '../harness/fixtures/fixture-conversations.js';
import { readPane, writePane } from '../src/conversations/scope-memory.js';
import type { ConversationHistory } from '../src/conversations/shared-types.js';

class Eye {
  static all: Eye[] = [];
  targets = new Set<Element>();
  constructor(private readonly said: IntersectionObserverCallback) { Eye.all.push(this); }
  observe(target: Element) { this.targets.add(target); }
  unobserve(target: Element) { this.targets.delete(target); }
  disconnect() { this.targets.clear(); }
  takeRecords() { return []; }
  static says(target: Element, seen: boolean, more: object = {}) {
    act(() => {
      for (const eye of Eye.all) if (eye.targets.has(target)) {
        eye.said([{ target, isIntersecting: seen, intersectionRatio: seen ? 1 : 0, ...more } as unknown as IntersectionObserverEntry], eye as unknown as IntersectionObserver);
      }
    });
  }
}

beforeEach(() => {
  Eye.all = [];
  vi.stubGlobal('IntersectionObserver', Eye);
  localStorage.clear();
  for (const id of ['build', 'inbox-dm']) writePane(id, null);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function mount(channelId = 'build', adapter: FixtureConversations = fixtureConversations()) {
  const store = new ConversationStore(adapter);
  store.start();
  await act(async () => { await store.loadDirectory(); });
  const runtime = createRuntime(store, null);
  const openWorker = vi.fn(), openInBot = vi.fn();
  render(
    <LocaleProvider>
      <HostConversationTab runtime={runtime} channelId={channelId} bots={[{ id: 'inbox', name: 'Inbox' } as never]} agentOf={() => null}
                           onOpenWorker={openWorker} onOpenInBot={openInBot}
                           workerPane={sessionId => <p data-testid="worker">{sessionId}</p>} />
    </LocaleProvider>,
  );
  await screen.findByTestId('timeline');
  return { adapter, store, runtime, openWorker, openInBot, user: userEvent.setup() };
}
const tabs = () => within(screen.getByTestId('conversation-tabs')).getAllByRole('button').map(tab => tab.textContent);
const openTab = () => within(screen.getByTestId('conversation-tabs')).getAllByRole('button').filter(tab => tab.getAttribute('aria-pressed') === 'true').map(tab => tab.textContent);
const panes = () => [...document.querySelectorAll('.right-pane')];
const paneTitle = () => { expect(panes()).toHaveLength(1); return panes()[0]!.querySelector('h2')!.textContent; };

describe('the tabs of a conversation', () => {
  it('a channel has its messages and its threads', async () => {
    const { user } = await mount();
    expect([tabs(), openTab()]).toEqual([['Messages', 'Threads'], ['Messages']]);
    await user.click(screen.getByTestId('head-threads'));
    expect([openTab(), paneTitle()]).toEqual([['Threads'], 'Threads']);
    // The open one again closes it, and so does Messages.
    await user.click(screen.getByTestId('head-threads'));
    expect([openTab(), panes()]).toEqual([['Messages'], []]);
    await user.click(screen.getByTestId('head-threads'));
    await user.click(screen.getByTestId('head-messages'));
    expect([openTab(), panes()]).toEqual([['Messages'], []]);
  });

  it('a direct message has the same two: what its bot does is on the bot’s page', async () => {
    const { user, openInBot } = await mount('inbox-dm');
    expect(tabs()).toEqual(['Messages', 'Threads']);
    await user.click(screen.getByTestId('head-threads'));
    expect([openTab(), paneTitle()]).toEqual([['Threads'], 'Threads']);
    const open = screen.getByRole('button', { name: 'Open in Bot' });
    expect(open).toHaveTextContent('Open in Bot');
    await user.click(open);
    expect(openInBot.mock.calls).toEqual([['inbox']]);
    // It stays as it was, for the way back.
    expect(readPane('inbox-dm')).toEqual({ kind: 'threads' });
  });
});

describe('one pane on the right', () => {
  it('Escape in one of its own fields leaves it open, everywhere else it closes it', async () => {
    const { user } = await mount();
    await user.click(screen.getByTestId('head-title-menu'));
    await user.click(await screen.findByTestId('head-menu-details'));
    await user.type(await screen.findByTestId('channel-topic-input'), 'half a topic{Escape}');
    expect(paneTitle()).toBe('Conversation info');
    act(() => (document.activeElement as HTMLElement).blur());
    await user.keyboard('{Escape}');
    expect(panes()).toEqual([]);
  });

  it('gives the keyboard back to what opened it, unless it has gone somewhere else meanwhile', async () => {
    const { user } = await mount();
    const opener = screen.getByTestId('head-threads');
    await user.click(opener);
    await user.click(within(panes()[0] as HTMLElement).getByRole('button', { name: /^Close/ }));
    expect(document.activeElement).toBe(opener);
    await user.click(opener);
    act(() => panes()[0]!.querySelector('button')!.focus());
    await user.keyboard('{Escape}');
    expect([panes(), document.activeElement]).toEqual([[], opener]);
    await user.click(opener);
    act(() => screen.getByTestId('head-messages').focus());
    await user.keyboard('{Escape}');
    expect([panes(), document.activeElement]).toEqual([[], screen.getByTestId('head-messages')]);
  });

  it('shows one thing at a time, and opened from one of its own things it goes back there', async () => {
    const { user } = await mount();
    await user.click(screen.getByTestId('members-toggle'));
    expect(paneTitle()).toBe('Members');
    await user.click(screen.getByTestId('head-search'));
    expect(paneTitle()).toBe('Search');
    // From a button of the page there is no way back, only out.
    expect(screen.queryByTestId('right-pane-back')).toBeNull();
    await user.click(screen.getByTestId('head-threads'));
    await user.click(await screen.findByTestId('conversation-thread-question'));
    expect(paneTitle()).toBe('Thread');
    await user.click(screen.getByTestId('right-pane-back'));
    expect(paneTitle()).toBe('Threads');
    expect(screen.queryByTestId('right-pane-back')).toBeNull();
  });

  it('the Workers of a conversation: the button in its head opens them, a Worker opens in the same pane, and Back leads all the way', async () => {
    const { user, openWorker } = await mount();
    await user.click(await screen.findByRole('button', { name: /^1 Worker\b/ }));
    expect(paneTitle()).toBe('Tasks');
    const tasks = screen.getByTestId('status-tasks');
    expect(within(tasks).getByTestId('task-task')).toBeInTheDocument();
    await user.click(within(tasks).getByTestId('task-worker-open-worker'));
    expect(paneTitle()).toBe('Check build');
    expect(screen.getByTestId('worker')).toHaveTextContent('worker');
    // Beside the conversation, and a click away from a tab of its own.
    expect(openWorker).not.toHaveBeenCalled();
    await user.click(screen.getByTestId('worker-open-tab'));
    expect(openWorker).toHaveBeenCalledWith('worker');
    await user.click(screen.getByTestId('right-pane-back'));
    expect(paneTitle()).toBe('Tasks');
    // The question of a task, and back to it.
    await user.click(await screen.findByTestId('task-go-card-task'));
    expect(paneTitle()).toBe('Thread');
    await user.click(screen.getByTestId('right-pane-back'));
    expect(paneTitle()).toBe('Tasks');
  });

  it('a pane without a tab of its own leaves "Messages" marked, also one opened from it; "Messages" closes it', async () => {
    const { user } = await mount();
    const button = await screen.findByTestId('head-workers');
    await user.click(button);
    expect([paneTitle(), openTab()]).toEqual(['Tasks', ['Messages']]);
    await user.click(within(screen.getByTestId('status-tasks')).getByTestId('task-worker-open-worker'));
    expect([paneTitle(), openTab()]).toEqual(['Check build', ['Messages']]);
    await user.click(screen.getByTestId('head-messages'));
    expect([panes(), openTab()]).toEqual([[], ['Messages']]);
    await user.click(button);
    expect(paneTitle()).toBe('Tasks');
    await user.click(screen.getByTestId('head-messages'));
    expect([panes(), openTab()]).toEqual([[], ['Messages']]);
    // A thread opened from the list of threads still belongs to that tab.
    await user.click(screen.getByTestId('head-threads'));
    await user.click(await screen.findByTestId('conversation-thread-question'));
    expect([paneTitle(), openTab()]).toEqual(['Thread', ['Threads']]);
  });

  it('puts itself away when it covers the message somebody asks for: one the search found, or the first of its thread', async () => {
    const answer = { items: [{ entryId: 'public', rootId: null, senderId: 'review', sender: 'Review', timestamp: new Date(0).toISOString(), snippet: 'Reviewed.' }] };
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const url = new URL(input, 'https://gian.example.test');
      return url.pathname.endsWith('/search') && url.searchParams.has('q') ? new Response(JSON.stringify(answer), { status: 200, headers: { 'Content-Type': 'application/json' } }) : new Response('{}', { status: 400 });
    }));
    let page = 1200;
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) { return this.classList.contains('right-pane-host') ? page : 0; });
    const { user } = await mount();
    const row = () => screen.getByTestId('timeline').querySelector('[data-entry-id="public"]')!, messages = () => screen.getByTestId('timeline').closest('.cv-col');
    for (const wide of [true, false]) {
      act(() => { page = wide ? 1200 : 600; window.dispatchEvent(new Event('resize')); });
      await user.click(screen.getByTestId('head-search'));
      await user.type(screen.getByTestId('conversation-search-input'), 'reviewed');
      await user.click(await screen.findByTestId('search-result-public'));
      await waitFor(() => expect(row()).toHaveAttribute('data-focused', 'true'));
      // Beside the messages the results stay, for the next one.
      if (wide) { expect(paneTitle()).toBe('Search'); await user.click(screen.getByTestId('head-search')); }
      expect(panes()).toEqual([]);
      expect(messages()).not.toHaveAttribute('data-covered');
    }
    await user.click(screen.getByTestId('thread-link-question'));
    expect(messages()).toHaveAttribute('data-covered', 'true');
    await user.click(screen.getByTestId('thread-parent'));
    expect(panes()).toEqual([]);
    await waitFor(() => expect(screen.getByTestId('timeline').querySelector('[data-entry-id="question"]')).toHaveAttribute('data-focused', 'true'));
  });

  it('is there again when the conversation is', async () => {
    const { user } = await mount();
    await user.click(screen.getByTestId('members-toggle'));
    expect(readPane('build')).toEqual({ kind: 'members' });
  });
});

describe('asked for from elsewhere', () => {
  it('"Needs you" in the sidebar leads to the question itself, in the thread it is in', async () => {
    const { runtime } = await mount();
    act(() => runtime.requestQuestion('build'));
    const card = await within(await screen.findByTestId('thread-pane')).findByTestId('decision-occurrence');
    expect(card.closest('[data-entry-id]')).toHaveAttribute('data-focused', 'true');
  });
});

describe('what the timeline says about time and news', () => {
  const DAY = 86_400_000;
  // On another day three days ago may be last year, and says so.
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 16, 12) }); });
  afterEach(() => { vi.useRealTimers(); });
  /** Three days, two messages each; the last is unread. */
  function days(first = 3) {
    const adapter = fixtureConversations();
    const { history } = adapter.scenes[0]! as unknown as { history: ConversationHistory };
    const [one] = history.items;
    const today = new Date(); today.setHours(10, 0, 0, 0);
    history.items.splice(0, history.items.length, ...[first, first, 1, 1, 0, 0].map((ago, at) => ({
      ...one!, id: `m${at}`, seq: at + 1, text: `Message ${at}`, createdAt: today.getTime() - ago * DAY + at * 1000,
      author: { kind: 'bot', id: 'inbox', name: 'Inbox' }, summary: { replyCount: 0, latestReply: null, hasUnreadReplies: false },
    }) as never));
    Object.assign(history, { readThrough: 5, deliveredThrough: 6 });
    return { adapter, history };
  }

  it('each day once, over its first message, and "New" over the first unread one', async () => {
    await mount('build', days().adapter);
    const boxes = [...screen.getByTestId('timeline').querySelectorAll('.cv-daybox')];
    expect(boxes.map(box => [box.querySelector('.cv-day')!.textContent, [...box.querySelectorAll('[data-entry-id]')].map(row => (row as HTMLElement).dataset.entryId)])).toEqual([
      ['Sunday, December 13', ['m0', 'm1']], ['Yesterday', ['m2', 'm3']], ['Today', ['m4', 'm5']],
    ]);
    expect(screen.getAllByRole('separator', { name: 'Today' })).toHaveLength(1);
    const line = screen.getByRole('separator', { name: 'New' });
    expect(line.nextElementSibling).toHaveAttribute('data-entry-id', 'm5');
  });

  it('a day of another year says which', async () => {
    await mount('build', days(800).adapter);
    expect(document.querySelector('.cv-day')).toHaveTextContent(/^\w+ \d+, 20\d\d$/);
  });

  it('messages that came while you were further up: a pill leads down, and goes once you are there', async () => {
    const { adapter, history } = days();
    const { store, user } = await mount('build', adapter);
    const end = document.querySelector('.cv-end')!;
    Eye.says(end, false);
    // Scrolled up, nothing has come: nothing is said.
    expect(screen.queryByTestId('new-below')).toBeNull();
    history.items.push({ ...history.items.at(-1)!, id: 'm6', seq: 7, text: 'Just now' } as never);
    history.deliveredThrough = 7;
    history.revision += 1;
    await act(async () => { await store.loadHistory('build'); });
    const pill = await screen.findByTestId('new-below');
    expect(pill).toHaveTextContent('New messages');
    const list = document.querySelector('.cv-scroll')!;
    Object.defineProperty(list, 'scrollHeight', { value: 4000, configurable: true });
    await user.click(pill);
    expect(list.scrollTop).toBe(4000);
    Eye.says(end, true);
    expect(screen.queryByTestId('new-below')).toBeNull();
  });

  it('your own message is no news to you, wherever you are', async () => {
    const { adapter, history } = days();
    const { store } = await mount('build', adapter);
    Eye.says(document.querySelector('.cv-end')!, false);
    const say = async (id: string, author: object) => {
      history.items.push({ ...history.items.at(-1)!, id, seq: history.items.length + 1, author } as never);
      history.deliveredThrough = history.items.length;
      history.revision += 1;
      await act(async () => { await store.loadHistory('build'); });
      await waitFor(() => expect(screen.getByTestId('timeline').querySelector(`[data-entry-id="${id}"]`)).not.toBeNull());
    };
    await say('mine', { kind: 'owner', id: 'owner', name: 'You' });
    expect(screen.queryByTestId('new-below')).toBeNull();
    await say('theirs', { kind: 'bot', id: 'inbox', name: 'Inbox' });
    expect(screen.getByTestId('new-below')).toBeInTheDocument();
  });

  it('the "New" line seen once: the pill to it is gone for good', async () => {
    await mount('build', days().adapter);
    const line = screen.getByRole('separator', { name: 'New' }), over = { boundingClientRect: { bottom: 10 }, rootBounds: { top: 100 } };
    Eye.says(line, false, over);
    expect(screen.getByTestId('new-above')).toBeInTheDocument();
    // Its lower edge is in the view.
    Eye.says(line, true, { boundingClientRect: { bottom: 100 }, rootBounds: { top: 100 } });
    expect(screen.queryByTestId('new-above')).toBeNull();
    Eye.says(line, false, over);
    expect(screen.queryByTestId('new-above')).toBeNull();
  });

  it('more unread messages than fit: a pill leads up to the "New" line, until you have seen it', async () => {
    const seen = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {});
    const { user } = await mount('build', days().adapter);
    const line = screen.getByRole('separator', { name: 'New' });
    expect(screen.queryByTestId('new-above')).toBeNull();
    Eye.says(line, false, { boundingClientRect: { bottom: 10 }, rootBounds: { top: 100 } });
    const pill = screen.getByTestId('new-above');
    await user.click(pill);
    await waitFor(() => expect(seen.mock.contexts).toContain(line));
    expect(screen.queryByTestId('new-above')).toBeNull();
  });
});
