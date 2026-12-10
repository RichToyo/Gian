// Published 0.7.4 (work item d8880f44): the owner's "open threads in
// Panel 2" meant a TAB. A thread opened from a DM or a channel opens as its
// own tab in the workbench's tab model (not a split panel); the
// conversation keeps its Status sidebar; the thread tab shows just the
// thread (its replies scroll, its composer docks), and its × closes it.
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { fixtureConversations, type FixtureConversations } from '../src/conversations/fixture-conversations.js';
import { createRuntime, HostConversationTab } from '../src/conversations/HostConversations.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { isPersistable, tabKey } from '../src/workbench/model.js';

beforeAll(() => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
});
beforeEach(() => localStorage.clear());
afterEach(() => clearScopeMemory());

describe('the thread tab in the tab model', () => {
  it('is keyed by channel and root, and is not restored after a restart', () => {
    const ref = { kind: 'thread' as const, channelId: 'build', rootId: 'question', focusEntryId: 'reply-2' };
    expect(tabKey(ref)).toBe('thread:build:question');
    expect(tabKey({ ...ref, focusEntryId: undefined })).toBe('thread:build:question');
    expect(isPersistable(ref)).toBe(false);
  });
});

async function runtimeFor(adapter: FixtureConversations = fixtureConversations()) {
  const store = new ConversationStore(adapter);
  store.start();
  await act(async () => { await store.loadDirectory(); });
  return createRuntime(store, null);
}

describe('a conversation tab opens its threads as tabs', () => {
  it('a thread link opens a thread tab (no thread beside the conversation); Status stays open', async () => {
    const runtime = await runtimeFor();
    const onOpenThread = vi.fn();
    const user = userEvent.setup();
    render(
      <LocaleProvider>
        <HostConversationTab runtime={runtime} channelId="build" bots={[]} agentOf={() => null} onOpenWorker={() => {}} onOpenThread={onOpenThread} />
      </LocaleProvider>,
    );
    const conversation = await screen.findByTestId('conversation-build');
    await user.click(within(conversation).getByTestId('status-toggle'));
    const status = within(conversation).getByTestId('status-pane');
    await user.click(await within(conversation).findByTestId('thread-link-question'));
    expect(onOpenThread).toHaveBeenCalledWith('build', { rootId: 'question' });
    expect(screen.queryByTestId('thread-pane')).toBeNull();
    expect(within(conversation).getByTestId('status-pane')).toBe(status);
  });

  it('a thread request (Needs you, a followed thread, a decision card) opens the thread tab at its reply', async () => {
    const runtime = await runtimeFor();
    const onOpenThread = vi.fn();
    render(
      <LocaleProvider>
        <HostConversationTab runtime={runtime} channelId="build" bots={[]} agentOf={() => null} onOpenWorker={() => {}} onOpenThread={onOpenThread} />
      </LocaleProvider>,
    );
    await screen.findByTestId('conversation-build');
    act(() => runtime.requestPane('build', { kind: 'thread', rootId: 'question', focusEntryId: 'private-thread' }));
    expect(onOpenThread).toHaveBeenCalledWith('build', { rootId: 'question', focusEntryId: 'private-thread' });
    act(() => runtime.requestThread('inbox-dm', 'update'));
    expect(onOpenThread).toHaveBeenCalledTimes(1);
  });
});

describe('Status across a thread tab', () => {
  it('is open again when the owner comes back to the conversation tab', async () => {
    const runtime = await runtimeFor();
    const user = userEvent.setup();
    const tab = () => (
      <LocaleProvider>
        <HostConversationTab runtime={runtime} channelId="build" bots={[]} agentOf={() => null} onOpenWorker={() => {}} onOpenThread={() => {}} />
      </LocaleProvider>
    );
    const first = render(tab());
    await user.click(await screen.findByTestId('status-toggle'));
    expect(screen.getByTestId('status-pane')).toBeInTheDocument();
    // The thread tab takes the pane: the conversation tab unmounts…
    first.unmount();
    // …and mounts again when the owner returns.
    render(tab());
    expect(await screen.findByTestId('status-pane')).toBeInTheDocument();
  });
});

describe('a thread tab', () => {
  it('shows only the thread (replies, composer) and acknowledges only the thread; × closes the tab', async () => {
    const adapter = fixtureConversations();
    const runtime = await runtimeFor(adapter);
    const onCloseThread = vi.fn();
    const user = userEvent.setup();
    render(
      <LocaleProvider>
        <HostConversationTab runtime={runtime} channelId="build" thread={{ rootId: 'question' }} bots={[]} agentOf={() => null}
                             onOpenWorker={() => {}} onOpenThread={() => {}} onCloseThread={onCloseThread} />
      </LocaleProvider>,
    );
    const tab = await screen.findByTestId('thread-tab-build');
    const pane = await within(tab).findByTestId('thread-pane');
    expect(pane).toHaveAttribute('data-mode', 'tab');
    expect(within(pane).getByTestId('thread-scroll')).toContainElement(within(pane).getByTestId('thread-composer'));
    expect(screen.queryByTestId('timeline')).toBeNull();
    expect(screen.queryByTestId('main-composer')).toBeNull();
    await waitFor(() => expect(adapter.writes.some(write => write.op === 'ack')).toBe(true));
    const acks = adapter.writes.filter(write => write.op === 'ack').map(write => (write.input as { rootId: string | null }).rootId);
    expect(acks.every(rootId => rootId === 'question')).toBe(true);
    await user.click(within(pane).getByRole('button', { name: 'Close thread (Esc)' }));
    expect(onCloseThread).toHaveBeenCalledTimes(1);
  });

  it('takes no conversation requests (they belong to the conversation tab)', async () => {
    const runtime = await runtimeFor();
    const onOpenThread = vi.fn();
    render(
      <LocaleProvider>
        <HostConversationTab runtime={runtime} channelId="build" thread={{ rootId: 'question' }} bots={[]} agentOf={() => null}
                             onOpenWorker={() => {}} onOpenThread={onOpenThread} onCloseThread={() => {}} />
      </LocaleProvider>,
    );
    await screen.findByTestId('thread-tab-build');
    act(() => runtime.requestPane('build', { kind: 'thread', rootId: 'question' }));
    expect(onOpenThread).not.toHaveBeenCalled();
    expect(runtime.takePane('build')).toEqual({ kind: 'thread', rootId: 'question' });
  });
});
