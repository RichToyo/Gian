// v0.8.6: where one gets to the Workers of a conversation. The timeline says
// how many there are and can't be clicked for them: the bar under a message is
// its thread's alone, and no row changes when a Worker comes. The way is one
// button in the head of the conversation and of the thread, with Back.
import { readFileSync } from 'node:fs';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { createRuntime, HostConversationTab } from '../src/conversations/HostConversations.js';
import { readPane, writePane } from '../src/conversations/scope-memory.js';
import { countWorkers } from '../src/conversations/workers.js';
import type { TaskView } from '../src/conversations/tasks-model.js';
import type { ConversationHistory, ConversationRoot, TaskProjection } from '../src/conversations/shared-types.js';
import { fixtureConversations } from './fixtures/conversation-host.js';

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } });
  localStorage.clear();
  for (const id of ['build', 'inbox-dm']) writePane(id, null);
});

type Room = { history: ConversationHistory; task: TaskProjection | null };
const NO_REPLIES = { replyCount: 0, latestReply: null, hasUnreadReplies: false };
/** #Build with its thread, a message without replies ("alone") and one that goes on from it ("goes-on"). */
async function mount({ channelId = 'build', started = {} as Record<string, string[]>, waits = [] as string[] } = {}) {
  const adapter = fixtureConversations();
  const build = adapter.scenes[0]! as unknown as Room, sample = build.task!;
  const question = build.history.items.find(item => item.id === 'question') as ConversationRoot;
  build.history.items.push(
    { ...question, id: 'alone', seq: 10, createdAt: 9_000, text: 'Look at the Linux runner.', summary: NO_REPLIES } as ConversationRoot,
    { ...question, id: 'goes-on', seq: 11, createdAt: 9_500, text: 'And pin the Windows one.', summary: NO_REPLIES } as ConversationRoot,
  );
  let now = started, waiting = waits;
  const task = (rootId: string, statuses: string[]): TaskProjection => {
    const { ownerDecision: card, ...rest } = structuredClone(sample) as TaskProjection & { ownerDecision?: object };
    return { ...rest, taskId: `task-${rootId}`, title: `Task of ${rootId}`, status: 'running', origin: { ...rest.origin!, channelId, rootId, triggerId: rootId },
      activity: { ...rest.activity!, taskId: `task-${rootId}`, items: rest.activity!.items.map((row, n) => ({ ...row, at: 60_000 * (n + 1) })) },
      ...(waiting.includes(rootId) ? { decision: rest.decision, ownerDecision: card } : { decision: null }),
      workers: statuses.map((status, n) => ({ ...rest.workers[0]!, sessionId: `${rootId}-${n}`, assignmentId: `${rootId}-${n}`, title: `Worker ${n + 1}`, status })) } as unknown as TaskProjection;
  };
  adapter.tasks = async asked => (asked === channelId ? Object.entries(now).map(([rootId, statuses]) => task(rootId, statuses)) : []);
  const store = new ConversationStore(adapter);
  store.start();
  await act(async () => { await store.loadDirectory(); });
  const runtime = createRuntime(store, null);
  render(
    <LocaleProvider>
      <HostConversationTab runtime={runtime} channelId={channelId} bots={[{ id: 'inbox', name: 'Inbox' } as never]} agentOf={() => null}
                           onOpenWorker={vi.fn()} onOpenInBot={vi.fn()} workerPane={sessionId => <p data-testid="worker">{sessionId}</p>} />
    </LocaleProvider>,
  );
  await screen.findByTestId('timeline');
  await act(async () => { await store.loadTasks(channelId); });
  /** The Host has other news about them. */
  const change = async (next: Record<string, string[]>, needs: string[] = []) => { now = next; waiting = needs; await act(async () => { await store.loadTasks(channelId); }); };
  return { user: userEvent.setup(), change };
}
const row = (id: string) => screen.getByTestId(`post-${id}`);
const bar = () => screen.getByTestId('thread-link-question');
const panes = () => [...document.querySelectorAll('.right-pane')];
const title = () => { expect(panes()).toHaveLength(1); return panes()[0]!.querySelector('h2')!.textContent; };
const listed = () => within(screen.getByTestId('status-tasks')).queryAllByText(/^Task of /).map(item => item.textContent);
const back = () => screen.getByTestId('right-pane-back');
/** Whatever in the timeline a click or a key can start. */
const targets = () => [...screen.getByTestId('timeline').querySelectorAll('button, a, [role="button"], [tabindex]')].map(item => item.getAttribute('data-testid') ?? item.className);

it('a Worker that a message of another conversation started is in the list here, and no message here says so', () => {
  const task = (channelId: string, rootId: string) => ({ origin: { channelId, rootId, botId: 'inbox' }, workers: [{ state: 'working' }], activity: [], decision: null }) as unknown as TaskView;
  const { all, of } = countWorkers([task('build', 'question'), task('elsewhere', 'question'), { ...task('build', 'none'), workers: [] }], 'build', () => false);
  expect([all.total, [...of].map(([id, { total }]) => [id, total])]).toEqual([2, [['question', 1]]]);
});

describe('in the timeline', () => {
  it('nothing that can be clicked comes or goes with a Worker, and no line does', async () => {
    const { change } = await mount();
    const lines = () => ['question', 'alone', 'goes-on'].map(id => [...row(id).querySelector('.cv-main')!.children].filter(child => !child.classList.contains('visually-hidden')).map(child => child.className));
    const before = { targets: targets(), lines: lines() };
    expect(before.targets).toContain('thread-link-question');
    for (const [started, waits] of [[{ question: ['running'], alone: ['running', 'running'], 'goes-on': ['running'] }, []],
      [{ question: ['waiting'], alone: ['waiting'], 'goes-on': ['waiting'] }, ['question', 'alone', 'goes-on']],
      [{ question: ['done'], alone: ['done'], 'goes-on': ['done'] }, []]] as Array<[Record<string, string[]>, string[]]>) {
      await change(started, waits);
      expect(row('alone')).toHaveTextContent('Worker');
      expect({ targets: targets(), lines: lines() }).toEqual(before);
    }
  });

  it('the bar of the thread says it in words of its own, and a click on them opens the thread', async () => {
    const { user, change } = await mount({ started: { question: ['running', 'running', 'done'] } });
    expect(bar()).toHaveTextContent('2 replies');
    expect(within(bar()).getByText('2 Workers running')).toBeInTheDocument();
    await user.click(within(bar()).getByText('2 Workers running'));
    expect(title()).toBe('Thread');
    await change({ question: ['running'] });
    expect(bar()).toHaveTextContent('1 Worker running');
    await change({ question: ['done', 'done', 'done'] });
    expect(bar()).toHaveTextContent('3 Workers');
    expect(bar()).not.toHaveTextContent('running');
    // What waits for the owner is said in amber, in the one form a status has.
    await change({ question: ['waiting', 'running'] }, ['question']);
    expect(bar().querySelector('.ui-word[data-state="needs"]')).toHaveTextContent('1 needs you');
    await user.click(within(bar()).getByText('1 needs you'));
    expect(title()).toBe('Thread');
  });

  it('under the pointer those words stay where they are: only the time gives its place to what a click does', async () => {
    await mount({ started: { question: ['running'] } });
    const words = bar().querySelector('.cv-tl-also')!;
    expect(words.previousElementSibling).toHaveClass('cv-tl-say');
    expect(words.closest('.cv-tl-say')).toBeNull();
    const css = readFileSync('../chat-ui/styles/message-row.css', 'utf8');
    for (const rule of css.match(/[^}]*:hover[^{]*\{[^}]*\}/g)!) expect(rule.split('{')[0]).not.toContain('cv-tl-also');
  });

  it('a message without replies says it beside its name, in the room that is left there; one that goes on has a sign in its margin', async () => {
    await mount({ started: { question: ['running'], alone: ['running', 'running'], 'goes-on': ['waiting'] }, waits: ['goes-on'] });
    const words = screen.getByTestId('workers-alone');
    expect(words).toHaveTextContent('2 Workers running');
    expect(words.closest('header')).toHaveClass('cv-hd');
    expect(words.closest('button')).toBeNull();
    // Never a second line: it takes no width of its own.
    const css = readFileSync('src/styles/message-row.css', 'utf8');
    expect(/^\.cv-workers \{[^}]*\}/m.exec(css)![0]).toMatch(/flex: 1 1 0; min-width: 0; margin-left: -8px; padding-left: 8px;/);
    const next = row('goes-on');
    expect(next).toHaveAttribute('data-continued', 'true');
    const sign = next.querySelector('.cv-gut .cv-workers-sign')!;
    expect(sign).toHaveAttribute('data-tip', '1 Worker · 1 needs you');
    expect(sign).toHaveAttribute('data-needs', 'true');
    // For a screen reader, words.
    expect(screen.getByTestId('workers-goes-on')).toHaveClass('visually-hidden');
    expect(screen.getByTestId('workers-goes-on')).toHaveTextContent('1 Worker1 needs you');
    // With replies the bar of the thread says it, and nothing says it twice.
    expect(within(row('question')).queryByTestId('workers-question')).toBeNull();
  });

  it('the menu of a message still leads to its own Workers', async () => {
    const { user } = await mount({ started: { alone: ['running'], question: ['done'] } });
    await user.click(screen.getByTestId('act-more-alone'));
    await user.click(await screen.findByRole('menuitem', { name: 'View Workers' }));
    expect([title(), listed()]).toEqual(['Tasks', ['Task of alone']]);
    await user.click(screen.getByTestId('act-more-goes-on'));
    await screen.findByRole('menu');
    expect(screen.queryByRole('menuitem', { name: 'View Workers' })).toBeNull();
  });
});

describe('the button in the head of the conversation', () => {
  it('is there with the first Worker, counts those that run, and has an amber mark while one waits', async () => {
    const { change } = await mount();
    expect(screen.queryByTestId('head-workers')).toBeNull();
    await change({ question: ['running', 'done'], alone: ['running'] });
    const button = screen.getByTestId('head-workers');
    expect(button).toHaveAccessibleName('3 Workers · 2 running');
    expect(button).toHaveAttribute('data-tip', '3 Workers · 2 running');
    expect(button).toHaveTextContent(/^2$/);
    expect(button.querySelector('.ui-dot')).toBeNull();
    await change({ question: ['waiting', 'done'], alone: ['running'] }, ['question']);
    expect(button).toHaveAccessibleName('3 Workers · 1 running · 1 needs you');
    expect(button.querySelector('.ui-dot[data-state="needs"]')).not.toBeNull();
    // When none runs there is no number, and it says when they last did something.
    await change({ question: ['done', 'done'], alone: ['done'] });
    expect(button).toHaveTextContent(/^$/);
    expect(button.getAttribute('aria-label')).toMatch(/^3 Workers · Last active \S/);
  });

  it('stands before Members and Search, so its coming moves neither, and the keyboard reaches it there', async () => {
    const { user } = await mount({ started: { question: ['running'] } });
    const head = [...document.querySelectorAll('.content-head-actions > button')].map(item => item.getAttribute('data-testid'));
    expect(head.slice(head.indexOf('head-workers'))).toEqual(['head-workers', 'members-toggle', 'head-search', 'head-more']);
    act(() => screen.getByTestId('members-toggle').focus());
    await user.tab({ shift: true });
    expect(screen.getByTestId('head-workers')).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(title()).toBe('Tasks');
  });

  it('opens the list of all of them, says that it is open, and closes it again', async () => {
    const { user } = await mount({ started: { question: ['running'], alone: ['done'] } });
    const button = screen.getByTestId('head-workers');
    expect(button).toHaveAttribute('aria-pressed', 'false');
    await user.click(button);
    expect([title(), listed().sort(), button.getAttribute('aria-pressed')]).toEqual(['Tasks', ['Task of alone', 'Task of question'], 'true']);
    expect(screen.queryByTestId('right-pane-back')).toBeNull();
    await user.click(button);
    expect([panes(), button.getAttribute('aria-pressed')]).toEqual([[], 'false']);
  });

  it('over a thread it leads back to the thread, also from a Worker, and going round makes the way back no longer', async () => {
    const { user } = await mount({ started: { question: ['running'], alone: ['running'] } });
    const button = screen.getByTestId('head-workers');
    await user.click(bar());
    await user.click(button);
    expect(title()).toBe('Tasks');
    expect(back()).toHaveAccessibleName('Back to Thread');
    await user.click(screen.getByTestId('task-worker-open-question-0'));
    expect(title()).toBe('Worker 1');
    // From a Worker: the list again, and from there the thread.
    await user.click(button);
    expect(title()).toBe('Tasks');
    await user.click(back());
    expect(title()).toBe('Thread');
    await user.click(button);
    const once = JSON.stringify(readPane('build'));
    for (let round = 0; round < 3; round += 1) {
      await user.click(within(screen.getByTestId('status-tasks')).getAllByRole('button', { name: /Started from/ })[0]!);
      expect(title()).toBe('Thread');
      await user.click(button);
      expect(title()).toBe('Tasks');
    }
    expect(JSON.stringify(readPane('build'))).toBe(once);
  });

  it('is in a direct message too, beside "Open in Bot"', async () => {
    const { user } = await mount({ channelId: 'inbox-dm', started: { update: ['running', 'running'] } });
    expect(screen.getByTestId('thread-link-update')).toHaveTextContent('2 Workers running');
    const button = screen.getByTestId('head-workers');
    expect(button.nextElementSibling).toBe(screen.getByTestId('head-open-in-bot'));
    await user.click(button);
    expect(listed()).toEqual(['Task of update']);
  });
});

it('in a narrow pane it takes no room from a name: the second way to the title’s menu goes, and Following keeps its word for a screen reader', () => {
  const read = (sheet: string) => readFileSync(`src/styles/${sheet}.css`, 'utf8');
  const [, narrow] = /@container content-head \(max-width: 340px\) \{([\s\S]*?)\n\}/.exec(read('content-head'))!;
  expect(narrow).toContain('.cv-workers-go ~ .cv-head-more { display: none; }');
  const [, follow] = /@container right-pane-head \(max-width: 380px\) \{ \.cv-workers-go ~ \.cv-follow \{([^}]*)\}/.exec(read('conversations'))!;
  expect(follow).toContain('font-size: 0');
  expect(follow).not.toMatch(/display|visibility/);
  // In the bar the time of the last reply gives way, to all but a screen reader; the count of replies never does.
  const row = readFileSync('../chat-ui/styles/message-row.css', 'utf8');
  expect(row).toContain('@container chat-pane (max-width: 420px) { .cv-tl-say:has(+ .cv-tl-also) { flex: 0 0 0; margin-left: -6px; } }');
  expect(row).toContain('.cv-threadlink:has(> .cv-tl-also) > b { flex: none; }');
  expect(read('right-pane')).toMatch(/\.right-pane-head \{\s*container: right-pane-head \/ inline-size;/);
});

describe('the button in the head of the thread', () => {
  it('leads to the Workers of its first message and back, and is not there without any', async () => {
    const { user, change } = await mount({ started: { alone: ['running'] } });
    await user.click(bar());
    expect(title()).toBe('Thread');
    expect(screen.queryByTestId('thread-workers')).toBeNull();
    await change({ alone: ['running'], question: ['waiting', 'running', 'running'] }, ['question']);
    const button = within(panes()[0] as HTMLElement).getByRole('button', { name: '3 Workers · 2 running · 1 needs you' });
    expect(button).toHaveTextContent(/^2$/);
    expect(button.querySelector('.ui-dot[data-state="needs"]')).not.toBeNull();
    await user.click(button);
    expect([title(), listed()]).toEqual(['Tasks', ['Task of question']]);
    // Only a part of them: the button of the conversation isn't pressed, and shows all.
    expect(screen.getByTestId('head-workers')).toHaveAttribute('aria-pressed', 'false');
    await user.click(screen.getByTestId('head-workers'));
    expect(listed().sort()).toEqual(['Task of alone', 'Task of question']);
    await user.click(back());
    expect(title()).toBe('Thread');
  });

  it('is there for a message that has no reply yet', async () => {
    const { user } = await mount({ started: { alone: ['running'] } });
    await user.click(within(row('alone')).getByRole('button', { name: 'Reply in thread' }));
    await user.click(await screen.findByTestId('thread-workers'));
    await waitFor(() => expect(listed()).toEqual(['Task of alone']));
    expect(back()).toHaveAccessibleName('Back to Thread');
  });
});
