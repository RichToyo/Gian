// The mounted conversations' actions (SPEC §A, B2 "Tasks and decisions",
// Followed Threads amendment): a decision chip answers through the existing
// approval path with the exact native option (or opens the Worker when the
// answer needs more), Needs you opens a channel at its waiting decision, the
// Bots menu removes a bot and opens its settings, and the thread pane
// follows / unfollows with a retry that keeps its key.
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ApprovalDecision } from '@gian/shared';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { decisionAction, decisionPane } from '../src/conversations/decision-actions.js';
import { fixtureConversations, type FixtureConversations } from '../src/conversations/fixture-conversations.js';
import { FollowedThreadsStore } from '../src/conversations/followed-threads.js';
import { fixtureFollowedThreads } from '../src/conversations/followed-threads-fixture.js';
import { createRuntime, HostConversationsSidebar, HostConversationTab, type HostSidebarActions } from '../src/conversations/HostConversations.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import { saveSidebarFilter } from '../src/conversations/sidebar-model.js';
import type { TaskProjection } from '../src/conversations/shared-types.js';
import type { BotView } from '../src/bots/bots-client.js';

beforeAll(() => {
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
});
beforeEach(() => localStorage.clear());
afterEach(() => clearScopeMemory());

type Choice = NonNullable<TaskProjection['decision']>['response']['choices'][number];
const native: Choice = { kind: 'native', optionId: 'once', label: 'Allow once', decision: 'allow_once' };
const deny: Choice = { kind: 'decision', decision: 'decline' as ApprovalDecision, label: 'Decline' };
const ask: Choice = { kind: 'ask', optionId: 'ask-1/0', label: 'Yes' };

function task(choices: Choice[], inputs: NonNullable<TaskProjection['decision']>['response']['inputs'] = [], origin = true): TaskProjection {
  const base = fixtureConversations().scenes[0]!.task as unknown as TaskProjection;
  return { ...base, ...(origin ? {} : { origin: null }),
    decision: { ...base.decision!, response: { choices, inputs } } };
}

describe('decision actions', () => {
  it('answers a native choice with its exact option, and a plain decision without one', () => {
    expect(decisionAction([task([native, deny])], 'occurrence', 'once')).toEqual({
      kind: 'resolve', sessionId: 'worker', approvalId: 'interaction', decision: 'allow_once', nativeOptionId: 'once',
    });
    expect(decisionAction([task([native, deny])], 'occurrence', 'decline')).toEqual({
      kind: 'resolve', sessionId: 'worker', approvalId: 'interaction', decision: 'decline',
    });
  });

  it('opens the Worker for an answer with inputs, an ask or an unknown option', () => {
    const inputs = [{ id: 'why', label: 'Why?', type: 'text' as const, required: true }];
    expect(decisionAction([task([native], inputs)], 'occurrence', 'once')).toEqual({ kind: 'open', sessionId: 'worker' });
    expect(decisionAction([task([ask])], 'occurrence', 'ask-1/0')).toEqual({ kind: 'open', sessionId: 'worker' });
    expect(decisionAction([task([native])], 'occurrence', 'forged')).toEqual({ kind: 'open', sessionId: 'worker' });
  });

  it('never guesses a session for an occurrence no task carries', () => {
    expect(decisionAction([task([native])], 'elsewhere', 'once')).toBeNull();
    expect(decisionAction([], 'occurrence', 'once')).toBeNull();
  });

  it('opens Needs you at the card’s entry, else the origin’s thread, else Status', () => {
    expect(decisionPane([task([native])])).toEqual({ kind: 'thread', rootId: 'question', focusEntryId: 'private-thread', channelId: 'build' });
    const untargeted = (origin: boolean): TaskProjection => {
      const { ownerDecision: _card, ...rest } = task([native], [], origin);
      return { ...rest, decision: { ...rest.decision!, target: undefined } } as unknown as TaskProjection;
    };
    expect(decisionPane([untargeted(true)])).toEqual({ kind: 'thread', rootId: 'question' });
    expect(decisionPane([untargeted(false)])).toEqual({ kind: 'status' });
    // An ask carries only the owner card: Needs you still finds it.
    expect(decisionPane([{ ...task([native]), decision: null }])).toEqual({ kind: 'thread', rootId: 'question', focusEntryId: 'private-thread', channelId: 'build' });
    const { ownerDecision: _gone, ...settled } = task([native]);
    expect(decisionPane([{ ...settled, decision: null }])).toBeNull();
  });
});

/** The scene's Worker asks in the thread: its first reply carries the decision. */
function withDecision(adapter: FixtureConversations, choices: Choice[], inputs: unknown[] = []) {
  const scene = adapter.scenes[0]! as unknown as {
    thread: { items: Array<Record<string, unknown>> };
    task: { decision: { response: unknown } };
  };
  scene.task.decision.response = { choices, inputs };
  scene.thread.items[0]!.decision = { occurrenceId: 'occurrence', workerName: 'Verifier', response: { choices, inputs } };
}

async function tab(adapter: FixtureConversations, followed: FollowedThreadsStore | null = null) {
  const store = new ConversationStore(adapter);
  await act(async () => { await store.loadDirectory(); await store.loadTasks('build'); });
  const runtime = createRuntime(store, followed);
  runtime.requestThread('build', 'question');
  const onResolve = vi.fn();
  const onOpenWorker = vi.fn();
  render(
    <LocaleProvider>
      <HostConversationTab runtime={runtime} channelId="build" bots={[]} agentOf={() => null} onOpenWorker={onOpenWorker} onResolve={onResolve} />
    </LocaleProvider>,
  );
  const pane = await screen.findByTestId('thread-pane');
  await within(pane).findByText('Build passed.');
  return { pane, onResolve, onOpenWorker, user: userEvent.setup() };
}

describe('decisions in a mounted conversation', () => {
  it('answers through the approval path with the native option and disables the card', async () => {
    const adapter = fixtureConversations();
    withDecision(adapter, [native, deny]);
    const { pane, onResolve, onOpenWorker, user } = await tab(adapter);
    const card = within(pane).getByTestId('decision-occurrence');
    await user.click(within(card).getByRole('button', { name: 'Allow once' }));
    expect(onResolve).toHaveBeenCalledTimes(1);
    expect(onResolve).toHaveBeenCalledWith({ kind: 'resolve', sessionId: 'worker', approvalId: 'interaction', decision: 'allow_once', nativeOptionId: 'once' });
    expect(onOpenWorker).not.toHaveBeenCalled();
    for (const chip of within(card).getAllByRole('button')) expect(chip).toBeDisabled();
  });

  it('opens the Worker when the answer needs more than a choice', async () => {
    const adapter = fixtureConversations();
    withDecision(adapter, [native], [{ id: 'why', label: 'Why?', type: 'text', required: true }]);
    const { pane, onResolve, onOpenWorker, user } = await tab(adapter);
    await user.click(within(within(pane).getByTestId('decision-occurrence')).getByRole('button', { name: 'Allow once' }));
    expect(onOpenWorker).toHaveBeenCalledWith('worker');
    expect(onResolve).not.toHaveBeenCalled();
  });
});

describe('thread Follow', () => {
  it('unfollows, follows again and retries a failed change with the same key', async () => {
    const source = fixtureFollowedThreads({ groups: true });
    const followed = new FollowedThreadsStore(source);
    await act(async () => { await followed.load(); });
    const { pane, user } = await tab(fixtureConversations(), followed);
    const button = within(pane).getByTestId('thread-follow');
    expect(button).toHaveAttribute('aria-pressed', 'true');
    expect(button).toHaveTextContent('Following');

    await user.click(button);
    await waitFor(() => expect(source.writes).toHaveLength(1));
    expect(source.writes[0]!.params).toEqual({ channelId: 'build', epoch: 'epoch-1', rootId: 'question', following: false });
    await waitFor(() => expect(within(pane).getByTestId('thread-follow')).toHaveAttribute('aria-pressed', 'false'));
    expect(followed.getSnapshot().threads.some(row => row.root.id === 'question')).toBe(false);

    source.failNext(1);
    await user.click(within(pane).getByTestId('thread-follow'));
    await waitFor(() => expect(within(pane).getByTestId('thread-follow')).toHaveAttribute('data-state', 'failed'));
    expect(within(pane).getByTestId('thread-follow')).toHaveTextContent('Retry');
    await user.click(within(pane).getByTestId('thread-follow'));
    await waitFor(() => expect(within(pane).getByTestId('thread-follow')).toHaveAttribute('aria-pressed', 'true'));
    expect(source.writes.map(write => write.params.following)).toEqual([false, true, true]);
    expect(source.writes[2]!.idempotency_key).toBe(source.writes[1]!.idempotency_key);
    expect(source.writes[1]!.idempotency_key).not.toBe(source.writes[0]!.idempotency_key);
    await waitFor(() => expect(followed.getSnapshot().threads.some(row => row.channelId === 'build' && row.root.id === 'question')).toBe(true));
  });

  it('has no Follow control without a followed-threads source', async () => {
    const { pane } = await tab(fixtureConversations());
    expect(within(pane).queryByTestId('thread-follow')).toBeNull();
  });
});

const inbox = { id: 'inbox', name: 'Inbox', icon: null, color: null, sessionId: 'inbox-session', pausedAt: null } as unknown as BotView;

async function sidebar(filter: 'all' | 'needs', actions: Partial<HostSidebarActions> = {}) {
  saveSidebarFilter(filter);
  const store = new ConversationStore(fixtureConversations());
  await act(async () => { await store.loadDirectory(); await store.loadTasks('build'); });
  const runtime = createRuntime(store, null);
  const all: HostSidebarActions = {
    openChannel: vi.fn(), openThreads: vi.fn(), openWorker: vi.fn(), openSession: vi.fn(), newSession: vi.fn(), ...actions,
  };
  render(
    <LocaleProvider>
      <HostConversationsSidebar runtime={runtime} bots={[inbox]} sessions={[]} workspaces={[]} activeKey={null} actions={all} />
    </LocaleProvider>,
  );
  return { runtime, actions: all, user: userEvent.setup() };
}

describe('mounted sidebar', () => {
  it('opens a channel from Needs you at its waiting decision', async () => {
    const { runtime, actions, user } = await sidebar('needs');
    await user.click(await screen.findByTestId('channel:build'));
    expect(actions.openChannel).toHaveBeenCalledWith('build');
    expect(runtime.takePane('build')).toEqual({ kind: 'thread', rootId: 'question', focusEntryId: 'private-thread' });
  });

  it('opens a channel from All without a pane', async () => {
    const { runtime, actions, user } = await sidebar('all');
    await user.click(await screen.findByTestId('channel:build'));
    expect(actions.openChannel).toHaveBeenCalledWith('build');
    expect(runtime.takePane('build')).toBeNull();
  });

  it('removes a bot and opens its settings from the Bots menu', async () => {
    const removeBot = vi.fn(async () => undefined);
    const openBotSettings = vi.fn();
    const { user } = await sidebar('all', { removeBot, openBotSettings });
    await user.click(await screen.findByTestId('bot:inbox:menu'));
    await user.click(screen.getByRole('menuitem', { name: 'Bot settings' }));
    expect(openBotSettings).toHaveBeenCalledWith('inbox');
    await user.click(screen.getByTestId('bot:inbox:menu'));
    await user.click(screen.getByTestId('bot:inbox:remove'));
    expect(removeBot).toHaveBeenCalledWith('inbox');
  });
});
