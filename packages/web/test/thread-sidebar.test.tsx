// R-UI1 (0.7.6): threads are back in the right sidebar beside their parent
// conversation (0.7.5 opened them as workbench tabs). The parent stays in
// the main area; the thread header names it; old persisted thread tabs load
// safely; every entry point (thread link, Needs you, a followed thread, a
// decision card) opens the thread in the sidebar; the sidebar survives the
// conversation tab remounting. edda1fa's scroll + sticky composer stay
// (thread-scroll.test.tsx).
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { fixtureConversations, type FixtureConversations } from '../src/conversations/fixture-conversations.js';
import { createRuntime, HostConversationTab } from '../src/conversations/HostConversations.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { deserializeWorkbench, initialWorkbench, serializeWorkbench } from '../src/workbench/model.js';
import { backspace, caretOf, typeInlineComposer } from './inline-composer-test-utils.js';

beforeAll(() => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
});
beforeEach(() => localStorage.clear());
afterEach(() => clearScopeMemory());

describe('old 0.7.5 thread tabs', () => {
  it('are dropped when the workbench loads; the pane falls back to another tab', () => {
    const stored = {
      v: 1,
      panes: [{ id: 'p1', active: 'thread:build:question', tabs: [
        { ref: { kind: 'chat', sessionId: 'chat-1' }, preview: false },
        { ref: { kind: 'thread', channelId: 'build', rootId: 'question', focusEntryId: 'reply-2' }, preview: false },
      ] }],
      focused: 'p1', split: 0.5,
    };
    const state = deserializeWorkbench(stored);
    expect(state.panes[0]!.tabs.map(tab => tab.id)).toEqual(['chat:chat-1']);
    expect(state.panes[0]!.activeTabId).toBe('chat:chat-1');
    // Round-trips cleanly.
    expect(deserializeWorkbench(JSON.parse(JSON.stringify(serializeWorkbench(state))))).toEqual(state);
  });

  it('a pane that held only a thread tab loads as an empty workbench, without errors', () => {
    const state = deserializeWorkbench({ v: 1, panes: [{ id: 'p1', active: 'thread:build:question',
      tabs: [{ ref: { kind: 'thread', channelId: 'build', rootId: 'question' }, preview: true }] }], focused: 'p1', split: 0.5 });
    expect(state.panes.every(pane => pane.tabs.length === 0)).toBe(true);
    expect(state.panes.every(pane => pane.activeTabId === null)).toBe(true);
    expect(state.panes).toHaveLength(initialWorkbench().panes.length);
  });
});

async function runtimeFor(adapter: FixtureConversations = fixtureConversations()) {
  const store = new ConversationStore(adapter);
  store.start();
  await act(async () => { await store.loadDirectory(); });
  return createRuntime(store, null);
}

/** `im`: with the tabs and the buttons of the app, and its rich composer. */
const tabFor = (runtime: Awaited<ReturnType<typeof runtimeFor>>, channelId: string, im = false) => (
  <LocaleProvider>
    <HostConversationTab runtime={runtime} channelId={channelId} bots={[]} agentOf={() => null} onOpenWorker={() => {}}
                         {...(im ? { onOpenInBot: () => {} } : {})} />
  </LocaleProvider>
);

describe('a thread opens in the right sidebar beside its conversation', () => {
  it('from a channel: the conversation stays, the header names it', async () => {
    const runtime = await runtimeFor();
    const user = userEvent.setup();
    render(tabFor(runtime, 'build'));
    const conversation = await screen.findByTestId('conversation-build');
    await user.click(await within(conversation).findByTestId('thread-link-question'));
    const pane = await within(conversation).findByTestId('thread-pane');
    expect(within(pane).getByTestId('thread-parent')).toHaveAccessibleName('in #Build');
    expect(within(conversation).getByTestId('main-composer')).toBeInTheDocument();
    expect(within(pane).getByTestId('thread-scroll')).toContainElement(within(pane).getByTestId('thread-composer'));
  });

  it('from a DM: named after the DM', async () => {
    const runtime = await runtimeFor();
    const user = userEvent.setup();
    render(tabFor(runtime, 'inbox-dm'));
    const conversation = await screen.findByTestId('conversation-inbox-dm');
    await user.click(await within(conversation).findByTestId('thread-link-update'));
    expect(await within(conversation).findByTestId('thread-parent')).toHaveAccessibleName('in Inbox');
  });

  it('a request (Needs you, a followed thread, a decision card) opens it at its reply', async () => {
    const runtime = await runtimeFor();
    render(tabFor(runtime, 'build'));
    const conversation = await screen.findByTestId('conversation-build');
    act(() => runtime.requestPane('build', { kind: 'thread', rootId: 'question', focusEntryId: 'private-thread' }));
    const pane = await within(conversation).findByTestId('thread-pane');
    await waitFor(() => expect(pane.querySelector('[data-entry-id="private-thread"]')).toHaveAttribute('data-focused', 'true'));
  });

  it('a request made before the conversation opens (a notification, a followed thread row) is taken on mount', async () => {
    const runtime = await runtimeFor();
    runtime.requestThread('build', 'question');
    render(tabFor(runtime, 'build'));
    expect(await within(await screen.findByTestId('conversation-build')).findByTestId('thread-pane')).toBeInTheDocument();
  });

  it('stays open when the owner comes back to the conversation tab (it remounts)', async () => {
    const runtime = await runtimeFor();
    const user = userEvent.setup();
    const first = render(tabFor(runtime, 'build'));
    await user.click(await within(await screen.findByTestId('conversation-build')).findByTestId('thread-link-question'));
    await screen.findByTestId('thread-pane');
    first.unmount();
    render(tabFor(runtime, 'build'));
    expect(await within(await screen.findByTestId('conversation-build')).findByTestId('thread-pane')).toBeInTheDocument();
  });

  it('beside the conversation: under its head and tabs, with a head of its own, and still on Messages', async () => {
    const runtime = await runtimeFor();
    const user = userEvent.setup();
    render(tabFor(runtime, 'build', true));
    const conversation = await screen.findByTestId('conversation-build');
    expect(within(conversation).getByTestId('head-messages')).toHaveAttribute('aria-pressed', 'true');
    await user.click(await within(conversation).findByTestId('thread-link-question'));
    const pane = await within(conversation).findByTestId('thread-pane');
    expect(pane).toHaveAttribute('data-form', 'beside');
    expect(within(pane).getByTestId('thread-title')).toHaveTextContent(/^Thread$/);
    expect(within(pane).getByTestId('thread-close')).toHaveAccessibleName('Close thread');
    expect(within(pane).queryByTestId('right-pane-back')).toBeNull();
    // The head and the tabs go over the whole page, the pane included.
    expect(within(conversation).getByTestId('conversation-head').nextElementSibling).toBe(within(conversation).getByTestId('conversation-tabs'));
    expect(within(conversation).getByTestId('conversation-tabs').nextElementSibling).toContainElement(pane);
    // It came from a message: the tab stays on the messages, and closes it.
    const tab = within(conversation).getByTestId('head-messages');
    expect(tab).toHaveAttribute('aria-pressed', 'true');
    expect(within(conversation).getByTestId('head-threads')).toHaveAttribute('aria-pressed', 'false');
    await user.click(tab);
    expect(within(conversation).queryByTestId('thread-pane')).toBeNull();
    expect(within(conversation).getByTestId('head-messages')).toHaveAttribute('aria-pressed', 'true');
  });

  it('opened from the list of threads, it goes back to it', async () => {
    const runtime = await runtimeFor();
    const user = userEvent.setup();
    render(tabFor(runtime, 'build', true));
    const conversation = await screen.findByTestId('conversation-build');
    await within(conversation).findByTestId('thread-link-question');
    await user.click(within(conversation).getByTestId('head-threads'));
    await user.click(within(within(conversation).getByTestId('threads-pane')).getByTestId('conversation-thread-question'));
    const pane = await within(conversation).findByTestId('thread-pane');
    await user.click(within(pane).getByRole('button', { name: 'Back to Threads' }));
    expect(within(conversation).getByTestId('conversation-thread-question')).toBeInTheDocument();
  });

  it('closing it leaves the conversation; Search takes the same pane', async () => {
    const runtime = await runtimeFor();
    const user = userEvent.setup();
    render(tabFor(runtime, 'build', true));
    const conversation = await screen.findByTestId('conversation-build');
    await user.click(await within(conversation).findByTestId('thread-link-question'));
    await user.click(within(await within(conversation).findByTestId('thread-pane')).getByRole('button', { name: 'Close thread' }));
    expect(within(conversation).queryByTestId('thread-pane')).toBeNull();
    await user.click(within(conversation).getByTestId('thread-link-question'));
    await user.click(within(conversation).getByTestId('head-search'));
    expect(within(conversation).getByTestId('conversation-search-pane')).toBeInTheDocument();
    expect(within(conversation).queryByTestId('thread-pane')).toBeNull();
  });
});

describe('a thread in a conversation too narrow for both', () => {
  let width = 600;
  const real = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth')!;
  beforeEach(() => {
    width = 600;
    Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get(this: Element) { return this.classList.contains('cv-cols') ? width : 0; } });
  });
  afterEach(() => { Object.defineProperty(Element.prototype, 'clientWidth', real); });
  const resize = (next: number) => act(() => { width = next; window.dispatchEvent(new Event('resize')); });
  const open = async (channelId = 'build', root = 'question', im = false) => {
    const adapter = fixtureConversations();
    const runtime = await runtimeFor(adapter);
    const user = userEvent.setup();
    render(tabFor(runtime, channelId, im));
    const conversation = await screen.findByTestId(`conversation-${channelId}`);
    const link = await within(conversation).findByTestId(`thread-link-${root}`);
    const timeline = link.closest<HTMLElement>('.cv-col')!;
    const show = async () => { await user.click(within(conversation).getByTestId(`thread-link-${root}`)); return within(conversation).findByTestId('thread-pane'); };
    return { adapter, runtime, user, conversation, timeline, show, pane: await show() };
  };

  /** A new top-level message comes in. */
  const arrive = async (adapter: FixtureConversations, runtime: Awaited<ReturnType<typeof runtimeFor>>) => {
    await adapter.send({ action: 'post', channelId: 'build', epoch: runtime.store.channel('build').epoch!, text: 'Something new', clientKey: 'elsewhere', mentionedBotIds: [] });
    const { history } = adapter.scenes.find(scene => scene.history.channelId === 'build')! as { history: { deliveredThrough: number; items: readonly { seq: number }[] } };
    history.deliveredThrough = history.items.at(-1)!.seq;
    await runtime.store.loadHistory('build');
  };

  it('is in the place of the messages, under the head and the tabs, headed by the way back, the conversation and Follow', async () => {
    const { conversation, timeline, pane } = await open('build', 'question', true);
    expect(pane).toHaveAttribute('data-form', 'over');
    const head = within(pane).getByTestId('thread-pane-head');
    expect(within(head).getByRole('heading', { name: 'Thread' })).toHaveFocus();
    expect(within(head).getByRole('button', { name: 'Back to #Build' })).toBe(within(head).getByTestId('right-pane-back'));
    expect(within(head).getByTestId('thread-parent')).toHaveTextContent('Build');
    expect(screen.queryByTestId('pane-resize-conversation-thread')).toBeNull();
    // The timeline is out of sight and out of reach, not gone; the head and the tabs are neither.
    expect(timeline).toHaveAttribute('data-covered', 'true');
    expect(timeline).toHaveAttribute('inert');
    expect(within(timeline).getByTestId('main-composer')).toBeInTheDocument();
    for (const id of ['conversation-head', 'conversation-tabs']) expect(within(conversation).getByTestId(id)).not.toHaveAttribute('inert');
  });

  it('on a phone it is in the place of the head and the tabs too', async () => {
    const { conversation, pane } = await open('build', 'question', true);
    resize(390);
    expect(pane).toHaveAttribute('data-form', 'page');
    for (const id of ['conversation-head', 'conversation-tabs']) expect(within(conversation).getByTestId(id)).toHaveAttribute('inert');
  });

  it('is named after the person or the bot in a DM', async () => {
    const { pane } = await open('inbox-dm', 'update');
    expect(within(pane).getByRole('button', { name: 'Back to Inbox' })).toBeInTheDocument();
    expect(within(pane).getByTestId('thread-parent')).toHaveTextContent('Inbox');
  });

  it('goes back with ‹, Close and Esc, to the same place, with focus on the link', async () => {
    const { user, conversation, timeline, show } = await open();
    const scroller = timeline.querySelector<HTMLElement>('.cv-scroll')!;
    scroller.scrollTop = 37;
    const ways = [
      () => user.click(within(conversation).getByTestId('right-pane-back')),
      () => user.keyboard('{Escape}'),
      () => user.click(within(conversation).getByTestId('thread-close')),
    ];
    for (const [i, back] of ways.entries()) {
      if (i) await show();
      await back();
      expect(within(conversation).queryByTestId('thread-pane')).toBeNull();
      expect(timeline).not.toHaveAttribute('inert');
      expect(timeline).not.toHaveAttribute('data-covered');
      expect(within(conversation).getByTestId('thread-link-question')).toHaveFocus();
      expect(timeline.querySelector('.cv-scroll')).toBe(scroller);
      expect(scroller.scrollTop).toBe(37);
    }
  });

  it('the conversation\u2019s name shows the thread\u2019s first message there', async () => {
    const { user, conversation, timeline } = await open();
    await user.click(within(conversation).getByTestId('thread-parent'));
    expect(within(conversation).queryByTestId('thread-pane')).toBeNull();
    await waitFor(() => expect(timeline.querySelector('[data-entry-id="question"]')).toHaveAttribute('data-focused', 'true'));
  });

  it('is beside the conversation again when both fit, a little later than it covered it', async () => {
    const { pane } = await open();
    const seen = [689, 690, 705, 706, 690, 689, 700, 1400, 600, 480, 479, 490, 496].map(next => { resize(next); return pane.dataset.form; });
    expect(seen).toEqual(['over', 'over', 'over', 'beside', 'beside', 'over', 'over', 'beside', 'over', 'over', 'page', 'page', 'over']);
  });

  it('keeps the thread and the timeline mounted: the draft, the caret and focus stay', async () => {
    const { user, timeline, pane } = await open();
    const box = within(pane).getByTestId('thread-composer-input');
    typeInlineComposer(box, 'half a sentence');
    backspace(box, 4);
    const body = within(pane).getByTestId('thread-scroll');
    body.scrollTop = 21;
    const row = timeline.querySelector('[data-entry-id]');
    for (const next of [1400, 600, 1400]) {
      resize(next);
      expect(within(pane).getByTestId('thread-composer-input')).toBe(box);
      expect([box.textContent, caretOf(box)]).toEqual(['half a sent', 11]);
      expect(box).toHaveFocus();
      expect(within(pane).getByTestId('thread-scroll')).toBe(body);
      expect(body.scrollTop).toBe(21);
      expect(timeline.querySelector('[data-entry-id]')).toBe(row);
    }
  });

  it('takes the keyboard from the timeline it covers and gives it back', async () => {
    const { timeline } = await open();
    resize(1400);
    const main = within(timeline).getByTestId('main-composer-input');
    act(() => main.focus());
    resize(600);
    expect(screen.getByTestId('thread-title')).toHaveFocus();
    resize(1400);
    expect(main).toHaveFocus();
  });

  it('messages in the covered timeline are not read until it shows again', async () => {
    const { adapter, runtime, user, conversation } = await open();
    const reads = () => adapter.writes.flatMap(write => (write.op === 'ack' && write.input.rootId === null ? [write.input.throughSeq] : []));
    const before = reads();
    await act(async () => {
      await arrive(adapter, runtime);
    });
    expect(await within(conversation).findByText('Something new')).toBeInTheDocument();
    expect(reads()).toEqual(before);
    await user.click(within(conversation).getByTestId('right-pane-back'));
    await waitFor(() => expect(reads().length).toBe(before.length + 1));
    expect(reads().at(-1)).toBeGreaterThan(before.at(-1) ?? 0);
  });

  it('beside the conversation the timeline is read as it comes in', async () => {
    width = 1400;
    const { adapter, runtime } = await open();
    const reads = () => adapter.writes.filter(write => write.op === 'ack' && write.input.rootId === null).length;
    const before = reads();
    await act(async () => {
      await arrive(adapter, runtime);
    });
    await waitFor(() => expect(reads()).toBe(before + 1));
  });
});
