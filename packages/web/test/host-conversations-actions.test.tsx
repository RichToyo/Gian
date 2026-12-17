// The mounted conversations' actions (SPEC §A, B2 "Tasks and decisions",
// Followed Threads amendment): a decision chip answers through the existing
// approval path with the exact native option (or opens the Worker when the
// answer needs more), and the thread pane follows / unfollows with a retry
// that keeps its key. 0.8 (lane B, S03): the IM sidebar (Home, Channels,
// DMs), Home answering in place, the DM title jump and the bot profile.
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
import { createRuntime, HostConversationsSidebar, HostConversationTab, HostHomeTab, type HostSidebarActions } from '../src/conversations/HostConversations.js';
import { LocalImExtrasContext } from '../src/conversations/local-im-extras.js';
import { createMockLocalImExtras, fixtureMentions } from '../src/conversations/local-im-extras-mock.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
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

const inbox = { id: 'inbox', name: 'Inbox', icon: null, color: null, sessionId: 'inbox-session', pausedAt: null, deletedAt: null,
  activity: 'idle', activeWorkers: 0, openAsks: 0, instructions: '# Triage the inbox\nMore detail here.' } as unknown as BotView;

const review = { ...inbox, id: 'review', name: 'Review', sessionId: 'review-session', instructions: 'Review pull requests before release.' } as unknown as BotView;

async function sidebar(actions: Partial<HostSidebarActions> = {}, extras = createMockLocalImExtras({ mentions: fixtureMentions(Date.now()) })) {
  const store = new ConversationStore(fixtureConversations());
  await act(async () => { await store.loadDirectory(); await store.loadTasks('build'); });
  const runtime = createRuntime(store, null);
  const all: HostSidebarActions = { openChannel: vi.fn(), openThreads: vi.fn(), openBotDm: vi.fn(), ...actions };
  render(
    <LocaleProvider>
      <LocalImExtrasContext.Provider value={extras}>
        <HostConversationsSidebar runtime={runtime} bots={[inbox]} activeKey={null} actions={all} />
      </LocalImExtrasContext.Provider>
    </LocaleProvider>,
  );
  return { runtime, actions: all, user: userEvent.setup() };
}

describe('mounted IM sidebar (0.8 PRD §4.2)', () => {
  it('has utility entries without Home, then Channels and DMs; no filters, Workers or repositories', async () => {
    const { actions, user } = await sidebar();
    const nav = await screen.findByTestId('conversation-sidebar');
    expect(within(nav).queryByTestId('im-home-entry')).toBeNull();
    expect(within(nav).queryByTestId('im-home-count')).toBeNull();
    expect(within(nav).queryByTestId('sidebar-filters')).toBeNull();
    expect(within(nav).queryByTestId('section-sessions')).toBeNull();
    expect(within(nav).queryByTestId('section-bots')).toBeNull();
    await waitFor(() => expect(within(nav).getByTestId('channel:build:mentions')).toHaveTextContent('1'));
    await user.click(within(nav).getByTestId('channel:build'));
    expect(actions.openChannel).toHaveBeenCalledWith('build');
    await user.click(within(nav).getByTestId('channel:inbox-dm'));
    expect(actions.openChannel).toHaveBeenCalledWith('inbox-dm');
  });

  it('leaves Mentions out (Needs you stays) while the Host serves none', async () => {
    const extras = createMockLocalImExtras({ without: ['mentions'], mentions: fixtureMentions() });
    await sidebar({}, extras);
    const nav = await screen.findByTestId('conversation-sidebar');
    expect(within(nav).queryByTestId('channel:build:mentions')).toBeNull();
    expect(extras.calls).not.toContain('mentions');
  });
});

async function home(extras = createMockLocalImExtras({ mentions: fixtureMentions(Date.now()) })) {
  const adapter = fixtureConversations();
  const store = new ConversationStore(adapter);
  await act(async () => { await store.loadDirectory(); await store.loadTasks('build'); await store.loadTasks('inbox-dm'); await store.loadThread('build', 'question'); });
  const runtime = createRuntime(store, null, { answer: envelope => adapter.answerDecision(envelope) });
  const onOpenAt = vi.fn();
  const onOpenWorker = vi.fn();
  render(
    <LocaleProvider>
      <LocalImExtrasContext.Provider value={extras}>
        <HostHomeTab runtime={runtime} bots={[inbox]} onOpenAt={onOpenAt} onOpenWorker={onOpenWorker} />
      </LocalImExtrasContext.Provider>
    </LocaleProvider>,
  );
  return { runtime, adapter, onOpenAt, onOpenWorker, user: userEvent.setup(), view: await screen.findByTestId('im-home') };
}

describe('Home (M1.1, screen 3d)', () => {
  it('groups Needs you then Mentions, answers the decision in place and opens the exact message', async () => {
    const { view, onOpenAt, user } = await home();
    const needs = await within(view).findByTestId('im-home-group-needs');
    const mentions = within(view).getByTestId('im-home-group-mention');
    expect(needs.compareDocumentPosition(mentions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const item = within(needs).getByTestId('im-home-item-needs:occurrence');
    expect(item).toHaveTextContent('Thread in #Build');
    // No Done on a decision: it leaves Home once answered.
    expect(within(item).queryByTestId('im-home-done-needs:occurrence')).toBeNull();
    await user.click(within(item).getByTestId('im-home-open-needs:occurrence'));
    expect(onOpenAt).toHaveBeenCalledWith('build', { rootId: 'question', entryId: 'private-thread' });
    const card = within(item).getByTestId('decision-occurrence');
    const choice = within(card).getAllByRole('button')[0]!;
    await user.click(choice);
    await waitFor(() => expect(within(view).queryByTestId('im-home-item-needs:occurrence')).toBeNull());
  });

  it('opens a mention at its entry and clears it with Done (kept across a remount)', async () => {
    const { view, onOpenAt, user } = await home();
    const row = await within(view).findByTestId('im-home-item-mention:mention-build');
    await user.click(within(row).getByTestId('im-home-open-mention:mention-build'));
    expect(onOpenAt).toHaveBeenCalledWith('build', { rootId: null, entryId: 'question' });
    await user.click(within(row).getByTestId('im-home-done-mention:mention-build'));
    expect(within(view).queryByTestId('im-home-item-mention:mention-build')).toBeNull();
    expect(JSON.parse(localStorage.getItem('gian.im.home.done')!)).toEqual(['mention:mention-build']);
  });

  it('refreshes mentions when the conversation store receives an IM change', async () => {
    const extras = createMockLocalImExtras({ mentions: fixtureMentions(Date.now()) });
    const { view, runtime } = await home(extras);
    expect(await within(view).findByTestId('im-home-item-mention:mention-build')).toBeInTheDocument();
    vi.spyOn(extras, 'mentions').mockResolvedValue([]);
    await act(async () => { await runtime.store.loadDirectory(); });
    await waitFor(() => expect(within(view).queryByTestId('im-home-item-mention:mention-build')).toBeNull());
  });

  it('says mentions are not reported yet when the Host has no mentions route', async () => {
    const { view } = await home(createMockLocalImExtras({ without: ['mentions'] }));
    expect(await within(view).findByTestId('im-home-mentions-gated')).toBeInTheDocument();
    expect(within(view).queryByTestId('im-home-group-mention')).toBeNull();
  });
});

describe('bot profile and DM header (M1.6, PRD §4.3)', () => {
  async function conversation(channelId: string, bots: BotView[] = [inbox]) {
    const store = new ConversationStore(fixtureConversations());
    await act(async () => { await store.loadDirectory(); });
    const runtime = createRuntime(store, null);
    const onOpenInBots = vi.fn();
    const onMessageBot = vi.fn();
    render(
      <LocaleProvider>
        <HostConversationTab runtime={runtime} channelId={channelId} bots={bots} agentOf={() => null} onOpenWorker={vi.fn()}
                             onOpenInBots={onOpenInBots} onMessageBot={onMessageBot} />
      </LocaleProvider>,
    );
    return { onOpenInBots, onMessageBot, user: userEvent.setup(), view: await screen.findByTestId(`conversation-${channelId}`) };
  }

  it('renders a plain local bot DM title without the Bots & Sessions menu or Status pane', async () => {
    const { view, onOpenInBots } = await conversation('inbox-dm');
    expect(within(view).queryByTestId('status-toggle')).toBeNull();
    expect(within(view).getByRole('heading', { name: 'Inbox' })).toBeInTheDocument();
    expect(within(view).queryByTestId('conversation-title-menu')).toBeNull();
    expect(within(view).queryByTestId('conversation-open-in-bots')).toBeNull();
    expect(within(view).queryByText('Open in Bots & Sessions')).toBeNull();
    expect(onOpenInBots).not.toHaveBeenCalled();
  });

  it('opens a local bot’s profile from its name in a channel, with Open in Bots and Message', async () => {
    const { view, onOpenInBots, onMessageBot, user } = await conversation('build', [inbox, review]);
    const author = await within(view).findAllByTestId(/^author-/);
    const fromReview = author.find(button => button.textContent === 'Review')!;
    await user.click(fromReview);
    const card = await screen.findByTestId('bot-profile-review');
    expect(within(card).getByTestId('bot-profile-charter')).toHaveTextContent('Review pull requests before release.');
    expect(within(card).getByTestId('bot-profile-status')).toHaveTextContent('This Mac');
    expect(card).toHaveTextContent('Build');
    await user.click(within(card).getByTestId('bot-profile-open-bots'));
    expect(onOpenInBots).toHaveBeenCalledWith('review');
    await user.click(fromReview);
    await user.click(within(await screen.findByTestId('bot-profile-review')).getByTestId('bot-profile-message'));
    expect(onMessageBot).toHaveBeenCalledWith('review');
  });

  it('shows no jump for a bot this Gian does not have', async () => {
    const { view, user } = await conversation('build', [inbox]);
    const author = (await within(view).findAllByTestId(/^author-/)).find(button => button.textContent === 'Review')!;
    await user.click(author);
    const card = await screen.findByTestId('bot-profile-review');
    expect(within(card).queryByTestId('bot-profile-open-bots')).toBeNull();
  });
});
