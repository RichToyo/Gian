// Panel 2's Thread view (the right tools panel): a thread opened from a DM
// or a channel shows in Panel 2; the conversation's Status sidebar stays
// open at its own width while the thread opens and closes; one thread at a
// time; Panel 2 leaving the Thread view closes the thread.
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { fixtureConversations } from '../src/conversations/fixture-conversations.js';
import { createRuntime, HostConversationTab } from '../src/conversations/HostConversations.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { ThreadPanelContext, ThreadPanelHost, useThreadPanelState } from '../src/workbench/thread-panel.js';
import { parseIdeLayout } from '../src/workbench/use-ide-layout.js';

beforeAll(() => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
});
beforeEach(() => localStorage.clear());
afterEach(() => clearScopeMemory());

/** App's Panel 2, reduced: its view, the Thread host, and a Terminal switch. */
function Panel2({ children }: { children: ReactNode }) {
  const [view, setView] = useState<string | null>(null);
  const { panel, setHost } = useThreadPanelState(view, next => setView(next));
  return (
    <ThreadPanelContext.Provider value={panel}>
      <output data-testid="panel2-view">{view ?? 'closed'}</output>
      <button type="button" onClick={() => setView('terminal')}>Terminal</button>
      <main>{children}</main>
      <aside data-testid="panel2"><ThreadPanelHost setHost={setHost} hidden={view !== 'thread'} /></aside>
    </ThreadPanelContext.Provider>
  );
}

async function setup(channels: string[]) {
  const store = new ConversationStore(fixtureConversations());
  store.start();
  await act(async () => { await store.loadDirectory(); });
  const runtime = createRuntime(store, null);
  render(
    <LocaleProvider>
      <Panel2>
        {channels.map(channelId => (
          <HostConversationTab key={channelId} runtime={runtime} channelId={channelId} bots={[]} agentOf={() => null} onOpenWorker={() => {}} />
        ))}
      </Panel2>
    </LocaleProvider>,
  );
  return { user: userEvent.setup() };
}

const view = () => screen.getByTestId('panel2-view').textContent;
const statusWidth = (channelId: string) => screen.getByTestId(`conversation-${channelId}`).style.getPropertyValue('--cv-pane-width');

describe('a thread in Panel 2', () => {
  it.each([['build', 'question'], ['inbox-dm', 'update']])('opens from %s in Panel 2; Status keeps its sidebar and width', async (channelId, rootId) => {
    const { user } = await setup([channelId]);
    const conversation = screen.getByTestId(`conversation-${channelId}`);
    await user.click(await within(conversation).findByTestId('status-toggle'));
    const status = within(conversation).getByTestId('status-pane');
    const before = statusWidth(channelId);
    expect(before).toBe('380px');
    await user.click(await within(conversation).findByTestId(`thread-link-${rootId}`));
    const pane = await within(screen.getByTestId('panel2')).findByTestId('thread-pane');
    expect(view()).toBe('thread');
    // Not beside the conversation: in Panel 2, with the shared IM composer.
    expect(within(conversation).queryByTestId('thread-pane')).toBeNull();
    expect(within(pane).getByTestId('thread-composer')).toBeInTheDocument();
    expect(within(pane).getByRole('button', { name: 'Add an image' })).toBeInTheDocument();
    expect(within(conversation).getByTestId('status-pane')).toBe(status);
    expect(statusWidth(channelId)).toBe(before);
    expect(screen.queryByTestId('pane-resize-conversation-thread')).toBeNull();
    // Closing the thread closes Panel 2; Status stays as it was.
    await user.click(within(pane).getByRole('button', { name: 'Close thread (Esc)' }));
    await waitFor(() => expect(screen.queryByTestId('thread-pane')).toBeNull());
    expect(view()).toBe('closed');
    expect(within(conversation).getByTestId('status-pane')).toBe(status);
    expect(statusWidth(channelId)).toBe(before);
  });

  it('a widened Status sidebar keeps its width while a thread opens and closes', async () => {
    localStorage.setItem('gian.pane.width.conversation-status', '520');
    const { user } = await setup(['build']);
    const conversation = screen.getByTestId('conversation-build');
    await user.click(await within(conversation).findByTestId('status-toggle'));
    expect(statusWidth('build')).toBe('520px');
    await user.click(await within(conversation).findByTestId('thread-link-question'));
    await within(screen.getByTestId('panel2')).findByTestId('thread-pane');
    expect(statusWidth('build')).toBe('520px');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('thread-pane')).toBeNull());
    expect(statusWidth('build')).toBe('520px');
  });

  it('switching Panel 2 to another tool closes the thread', async () => {
    const { user } = await setup(['build']);
    await user.click(await screen.findByTestId('thread-link-question'));
    await within(screen.getByTestId('panel2')).findByTestId('thread-pane');
    await user.click(screen.getByRole('button', { name: 'Terminal' }));
    await waitFor(() => expect(screen.queryByTestId('thread-pane')).toBeNull());
    expect(view()).toBe('terminal');
    // Opening it again brings the Thread view back.
    await user.click(screen.getByTestId('thread-link-question'));
    await within(screen.getByTestId('panel2')).findByTestId('thread-pane');
    expect(view()).toBe('thread');
  });

  it('one thread at a time: another conversation’s thread takes Panel 2 over', async () => {
    const { user } = await setup(['build', 'inbox-dm']);
    await user.click(await within(screen.getByTestId('conversation-build')).findByTestId('thread-link-question'));
    const panel = screen.getByTestId('panel2');
    await within(panel).findByText('Check the build', { selector: '.cv-pane-sub' });
    await user.click(await within(screen.getByTestId('conversation-inbox-dm')).findByTestId('thread-link-update'));
    await within(panel).findByText('Release notes?', { selector: '.cv-pane-sub' });
    expect(within(panel).getAllByTestId('thread-pane')).toHaveLength(1);
    expect(view()).toBe('thread');
  });

  it('is never restored after a restart', () => {
    expect(parseIdeLayout({ right: { view: 'thread', width: 400 } }).right.view).toBeNull();
    expect(parseIdeLayout({ right: { view: 'terminal', width: 400 } }).right.view).toBe('terminal');
  });
});
