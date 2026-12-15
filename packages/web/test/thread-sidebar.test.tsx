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

  it('floating: the card omits its title row; the exposed Thread tab and Escape close it', async () => {
    const runtime = await runtimeFor();
    const user = userEvent.setup();
    const width = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth')!;
    Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get(this: Element) {
      return this.classList.contains('cv-view') ? 600 : 0;
    } });
    try {
      render(tabFor(runtime, 'build'));
      const conversation = await screen.findByTestId('conversation-build');
      await user.click(await within(conversation).findByTestId('thread-link-question'));
      const pane = await within(conversation).findByTestId('thread-pane');
      expect(pane).toHaveAttribute('data-mode', 'overlay');
      expect(pane).toHaveAttribute('data-head', 'none');
      expect(within(pane).queryByTestId('thread-title')).toBeNull();
      expect(within(pane).queryByTestId('thread-close')).toBeNull();
      // The context line (parent + Follow) still leads the thread.
      expect(within(pane).getByTestId('thread-parent')).toHaveTextContent('in #Build');
      await user.click(within(conversation).getByTestId('conversation-side-tab-thread'));
      expect(within(conversation).queryByTestId('thread-pane')).toBeNull();
      await user.click(await within(conversation).findByTestId('thread-link-question'));
      expect(await within(conversation).findByTestId('thread-pane')).toBeInTheDocument();
      await user.keyboard('{Escape}');
      expect(within(conversation).queryByTestId('thread-pane')).toBeNull();
    } finally {
      Object.defineProperty(Element.prototype, 'clientWidth', width);
    }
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
