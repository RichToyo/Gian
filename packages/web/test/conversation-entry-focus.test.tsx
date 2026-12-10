// R-UI4 (0.7.6): a notification about a top-level post opens the
// conversation at that post. The timeline reads the latest page first,
// pages back (at most a few pages) for an older post, and marks it; a post
// it can't find leaves the conversation at its latest.
import { act, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { fixtureConversations } from '../src/conversations/fixture-conversations.js';
import { createRuntime, HostConversationTab } from '../src/conversations/HostConversations.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { requestChannelEntry } from '../src/conversations/notification-target.js';

beforeAll(() => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
});
afterEach(() => clearScopeMemory());

/** Build's history in two pages: the latest without its first post, then that post. */
function pagedAdapter() {
  const base = fixtureConversations();
  const cursors: Array<string | undefined> = [];
  return {
    cursors,
    adapter: {
      ...base,
      async history(channelId: string, query: { cursor?: string }, signal?: AbortSignal) {
        const page = await base.history(channelId, {}, signal) as { items: Array<{ id: string }>; nextCursor: string | null };
        if (channelId !== 'build') return page;
        cursors.push(query.cursor);
        return query.cursor === 'older'
          ? { ...page, items: page.items.slice(0, 1), nextCursor: null }
          : { ...page, items: page.items.slice(1), nextCursor: 'older' };
      },
    } as typeof base,
  };
}

async function mount(adapter: ReturnType<typeof fixtureConversations>, entryId: string) {
  const store = new ConversationStore(adapter);
  store.start();
  await act(async () => { await store.loadDirectory(); });
  const runtime = createRuntime(store, null);
  requestChannelEntry(runtime, { type: 'channel_entry', channel_id: 'build', epoch: 'epoch-1', root_id: null, entry_id: entryId });
  render(
    <LocaleProvider>
      <HostConversationTab runtime={runtime} channelId="build" bots={[]} agentOf={() => null} onOpenWorker={() => {}} />
    </LocaleProvider>,
  );
  return within(await screen.findByTestId('conversation-build'));
}

describe('a requested top-level post', () => {
  it('older than the latest page: the timeline pages back to it and marks it', async () => {
    const { adapter, cursors } = pagedAdapter();
    const view = await mount(adapter, 'question');
    await waitFor(() => expect(view.getByTestId('timeline').querySelector('[data-entry-id="question"]')).toHaveAttribute('data-focused', 'true'));
    expect(cursors).toContain('older');
    expect(view.queryByTestId('thread-pane')).toBeNull();
  });

  it('not there at all: no endless paging; the conversation stays at its latest', async () => {
    const { adapter, cursors } = pagedAdapter();
    const view = await mount(adapter, 'no-such-post');
    await waitFor(() => expect(cursors).toContain('older'));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(cursors.filter(cursor => cursor === 'older')).toHaveLength(1);
    expect(view.getByTestId('timeline').querySelector('[data-focused="true"]')).toBeNull();
  });
});
