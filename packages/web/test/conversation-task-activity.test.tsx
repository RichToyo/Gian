// Status › Tasks shows a task's private bot ↔ Worker exchange (contracts
// 1e2e1ff `taskActivity`): both speakers in task order, later pages by
// cursor, refreshed on a tasks invalidation without folding up the pages the
// owner opened. Against the fixture until Core serves the read.
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { httpConversations } from '../src/conversations/conversations-http.js';
import { fixtureConversations, type FixtureConversations } from '../src/conversations/fixture-conversations.js';
import { createRuntime, HostConversationTab } from '../src/conversations/HostConversations.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import type { TaskActivityPage, TaskProjection } from '../src/conversations/shared-types.js';
import { fixtureHost } from './fixtures/conversation-host.js';
import { mockFetch } from './setup.js';

beforeAll(() => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
});
beforeEach(() => localStorage.clear());
afterEach(() => clearScopeMemory());

const log = (adapter: FixtureConversations) => (adapter.scenes[0]!.task as unknown as TaskProjection).activity!;

async function status(adapter: FixtureConversations) {
  const store = new ConversationStore(adapter);
  store.start();
  await act(async () => { await store.loadDirectory(); });
  const runtime = createRuntime(store, null);
  runtime.requestPane('build', { kind: 'tasks' });
  render(
    <LocaleProvider>
      <HostConversationTab runtime={runtime} channelId="build" bots={[]} agentOf={() => 'codex'} onOpenWorker={() => {}} />
    </LocaleProvider>,
  );
  const list = await screen.findByTestId('task-activity-task');
  return { store, list, user: userEvent.setup() };
}

const lines = (list: HTMLElement) => within(list).getAllByRole('listitem').map(item => [item.dataset.from, item.textContent?.replace(/^\w+ \d+, \d{4}, \d\d:\d\d/, '')]);

describe('Tasks activity', () => {
  it('shows both speakers in order and pages on with Show more', async () => {
    const adapter = fixtureConversations();
    adapter.pageActivity(2);
    const read = vi.spyOn(adapter, 'taskActivity');
    const { list, user } = await status(adapter);
    expect(lines(list)).toEqual([['bot', 'Inbox: Check the build output.'], ['worker', 'Check build: Found the signing step.']]);
    await user.click(screen.getByTestId('task-activity-more-task'));
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(3));
    expect(lines(list)[2]).toEqual(['worker', 'Check build: Awaiting approval']);
    expect(read).toHaveBeenCalledWith('inbox', 'task', 'activity:3:2', undefined);
    expect(screen.queryByTestId('task-activity-more-task')).toBeNull();
  });

  it('says when a page did not load, and Retry loads it', async () => {
    const adapter = fixtureConversations();
    adapter.pageActivity(2);
    adapter.failActivity(1);
    const { list, user } = await status(adapter);
    await user.click(screen.getByTestId('task-activity-more-task'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load more activity.');
    expect(screen.getByTestId('task-activity-more-task')).toHaveTextContent('Retry');
    await user.click(screen.getByTestId('task-activity-more-task'));
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(3));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('refreshes on a tasks invalidation and keeps the pages the owner opened', async () => {
    const adapter = fixtureConversations();
    adapter.pageActivity(2);
    const { list, user } = await status(adapter);
    await user.click(screen.getByTestId('task-activity-more-task'));
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(3));
    // The exchange moves on: a new revision with the bot's next line.
    const page = log(adapter);
    page.items.push({ id: 'answer', seq: 4, at: 2600, assignmentId: 'assignment', workerSessionId: 'worker',
      from: { kind: 'bot', id: 'inbox', name: 'Inbox' }, tone: 'info', text: 'Owner allowed it once.' });
    page.revision += 1;
    act(() => adapter.emit({ channelId: 'build', epoch: 'epoch-1', revision: 9, reason: 'tasks' }));
    await waitFor(() => expect(screen.getByTestId('task-activity-task').querySelectorAll('li')).toHaveLength(4));
    expect(lines(screen.getByTestId('task-activity-task')).map(([, text]) => text)).toEqual([
      'Inbox: Check the build output.', 'Check build: Found the signing step.', 'Check build: Awaiting approval', 'Inbox: Owner allowed it once.',
    ]);
    expect(screen.queryByTestId('task-activity-more-task')).toBeNull();
  });

  it('an older projection without the log shows the Worker’s latest progress', async () => {
    const adapter = fixtureConversations();
    delete (adapter.scenes[0]!.task as unknown as { activity?: unknown }).activity;
    const { list } = await status(adapter);
    expect(lines(list)).toEqual([['worker', 'Check build: Awaiting approval']]);
    expect(screen.queryByTestId('task-activity-more-task')).toBeNull();
  });
});

describe('the activity read', () => {
  it('reads a later page from the task’s activity route and refuses another task’s page', async () => {
    const page: TaskActivityPage = { botId: 'inbox', taskId: 'task', revision: 3, nextCursor: null, items: [
      { id: 'later', seq: 9, at: 3000, assignmentId: 'assignment', workerSessionId: 'worker', from: { kind: 'worker', id: 'worker', name: 'Check build' }, tone: 'done', text: 'Signed.' },
    ] };
    const host = fixtureHost();
    const calls: string[] = [];
    mockFetch(async (input, init) => {
      const url = String(input);
      if (!url.includes('/activity')) return host.fn(input, init);
      calls.push(url);
      return new Response(JSON.stringify(url.includes('other') ? { ...page, taskId: 'task' } : page), { headers: { 'content-type': 'application/json' } });
    });
    const adapter = httpConversations();
    expect(await adapter.taskActivity('inbox', 'task', 'c1')).toEqual(page);
    expect(calls).toEqual(['/api/pa/bots/inbox/tasks/task/activity?cursor=c1']);
    await expect(adapter.taskActivity('inbox', 'other', 'c2')).rejects.toThrow('Activity for another task');
  });
});
