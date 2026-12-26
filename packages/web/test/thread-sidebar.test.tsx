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

const tabFor = (runtime: Awaited<ReturnType<typeof runtimeFor>>, channelId: string) => (
  <LocaleProvider>
    <HostConversationTab runtime={runtime} channelId={channelId} bots={[]} agentOf={() => null} onOpenWorker={() => {}} />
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
    expect(within(pane).getByTestId('thread-parent')).toHaveTextContent('in #Build');
    expect(within(conversation).getByTestId('main-composer')).toBeInTheDocument();
    expect(within(pane).getByTestId('thread-scroll')).toContainElement(within(pane).getByTestId('thread-composer'));
  });

  it('from a DM: named after the DM', async () => {
    const runtime = await runtimeFor();
    const user = userEvent.setup();
    render(tabFor(runtime, 'inbox-dm'));
    const conversation = await screen.findByTestId('conversation-inbox-dm');
    await user.click(await within(conversation).findByTestId('thread-link-update'));
    expect(await within(conversation).findByTestId('thread-parent')).toHaveTextContent('in Inbox');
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

  it('docked: the drawer card heads the thread with its title + close, and the main head shows an active Thread tab', async () => {
    const runtime = await runtimeFor();
    const user = userEvent.setup();
    render(tabFor(runtime, 'build'));
    const conversation = await screen.findByTestId('conversation-build');
    expect(within(conversation).queryByTestId('conversation-side-tabs')).toBeNull();
    await user.click(await within(conversation).findByTestId('thread-link-question'));
    const pane = await within(conversation).findByTestId('thread-pane');
    expect(pane).toHaveAttribute('data-mode', 'docked');
    expect(within(pane).getByTestId('thread-title')).toHaveTextContent('Thread');
    expect(within(pane).getByTestId('thread-close')).toHaveAccessibleName('Close thread (Esc)');
    // The thread's tab sits in the main title row, outside the card.
    const tab = within(conversation).getByTestId('conversation-side-tab-thread');
    expect(tab.closest('.cv-head')).not.toBeNull();
    expect(pane).not.toContainElement(tab);
    expect(tab).toHaveAttribute('aria-pressed', 'true');
    // Clicking the active Thread tab closes the thread.
    await user.click(tab);
    expect(within(conversation).queryByTestId('thread-pane')).toBeNull();
    expect(within(conversation).queryByTestId('conversation-side-tabs')).toBeNull();
  });

  it('closing it leaves the conversation; Status takes the same sidebar', async () => {
    const runtime = await runtimeFor();
    const user = userEvent.setup();
    render(tabFor(runtime, 'build'));
    const conversation = await screen.findByTestId('conversation-build');
    await user.click(await within(conversation).findByTestId('thread-link-question'));
    await user.click(within(await within(conversation).findByTestId('thread-pane')).getByRole('button', { name: 'Close thread (Esc)' }));
    expect(within(conversation).queryByTestId('thread-pane')).toBeNull();
    await user.click(within(conversation).getByTestId('status-toggle'));
    expect(within(conversation).getByTestId('status-pane')).toBeInTheDocument();
  });
});

describe('a thread as a page (v0.8.4)', () => {
  let width = 600;
  const real = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth')!;
  beforeEach(() => {
    width = 600;
    Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get(this: Element) { return this.classList.contains('cv-view') ? width : 0; } });
  });
  afterEach(() => { Object.defineProperty(Element.prototype, 'clientWidth', real); });
  const resize = (next: number) => act(() => { width = next; window.dispatchEvent(new Event('resize')); });
  const open = async (channelId = 'build', root = 'question') => {
    const adapter = fixtureConversations();
    const runtime = await runtimeFor(adapter);
    const user = userEvent.setup();
    render(tabFor(runtime, channelId));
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

  it('covers a narrow conversation, headed by the way back, the conversation and Follow', async () => {
    const { conversation, timeline, pane } = await open();
    expect(pane).toHaveAttribute('data-form', 'page');
    const head = within(pane).getByTestId('thread-page-head');
    expect(within(head).getByRole('heading', { name: 'Thread' })).toHaveFocus();
    expect(within(head).getByRole('button', { name: 'Back to #Build' })).toBe(within(head).getByTestId('thread-back'));
    expect(within(head).getByTestId('thread-page-parent')).toHaveTextContent('Build');
    expect(within(pane).queryByTestId('thread-close')).toBeNull();
    expect(within(conversation).queryByTestId('panel-side-backdrop')).toBeNull();
    expect(screen.queryByTestId('pane-resize-conversation-thread')).toBeNull();
    // The timeline is out of sight and out of reach, not gone.
    expect(timeline).toHaveAttribute('data-covered', 'true');
    expect(timeline).toHaveAttribute('inert');
    expect(within(timeline).getByTestId('main-composer')).toBeInTheDocument();
  });

  it('is named after the person or the bot in a DM', async () => {
    const { pane } = await open('inbox-dm', 'update');
    expect(within(pane).getByRole('button', { name: 'Back to Inbox' })).toBeInTheDocument();
    expect(within(pane).getByTestId('thread-page-parent')).toHaveTextContent('Inbox');
  });

  it('goes back with ‹, Esc and the conversation\u2019s name, to the same place, with focus on the link', async () => {
    const { user, conversation, timeline, show } = await open();
    const scroller = timeline.querySelector<HTMLElement>('.cv-scroll')!;
    scroller.scrollTop = 37;
    const ways = [
      () => user.click(within(conversation).getByTestId('thread-back')),
      () => user.keyboard('{Escape}'),
      () => user.click(within(conversation).getByTestId('thread-page-parent')),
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

  it('is beside the conversation again when both fit, a little later than it covered it', async () => {
    const { pane } = await open();
    const form = () => pane.dataset.form ?? pane.dataset.mode;
    // The narrowest thread (260 px here) beside the narrowest conversation (460 px).
    const seen = [719, 720, 735, 736, 720, 719, 730, 1400, 600].map(next => { resize(next); return form(); });
    expect(seen).toEqual(['page', 'page', 'page', 'docked', 'docked', 'page', 'page', 'docked', 'page']);
  });

  it('keeps the thread and the timeline mounted: the draft, the caret and focus stay', async () => {
    const { user, timeline, pane } = await open();
    const box = within(pane).getByTestId('thread-composer').querySelector<HTMLTextAreaElement>('textarea')!;
    await user.type(box, 'half a sentence');
    box.setSelectionRange(4, 4);
    const body = within(pane).getByTestId('thread-scroll');
    body.scrollTop = 21;
    const row = timeline.querySelector('[data-entry-id]');
    for (const next of [1400, 600, 1400]) {
      resize(next);
      expect(within(pane).getByTestId('thread-composer').querySelector('textarea')).toBe(box);
      expect([box.value, box.selectionStart]).toEqual(['half a sentence', 4]);
      expect(box).toHaveFocus();
      expect(within(pane).getByTestId('thread-scroll')).toBe(body);
      expect(body.scrollTop).toBe(21);
      expect(timeline.querySelector('[data-entry-id]')).toBe(row);
    }
  });

  it('takes the keyboard from the timeline it covers and gives it back', async () => {
    const { timeline } = await open();
    resize(1400);
    const main = within(timeline).getByTestId('main-composer').querySelector<HTMLTextAreaElement>('textarea')!;
    act(() => main.focus());
    resize(600);
    expect(screen.getByTestId('thread-page-title')).toHaveFocus();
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
    await user.click(within(conversation).getByTestId('thread-back'));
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
