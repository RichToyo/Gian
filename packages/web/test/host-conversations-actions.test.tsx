// The mounted conversations' actions (SPEC §A, B2 "Tasks and decisions",
// Followed Threads amendment): a decision chip answers through the existing
// approval path with the exact native option (or opens the Worker when the
// answer needs more), and the thread pane follows / unfollows with a retry
// that keeps its key. 0.8 (lane B, S03): the IM sidebar (Home, Channels,
// DMs), Home answering in place, the DM title jump and the bot profile.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ApprovalDecision } from '@gian/shared';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../src/i18n/index.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { decisionAction, decisionPane } from '../src/conversations/decision-actions.js';
import { fixtureConversations, type FixtureConversations } from '../harness/fixtures/fixture-conversations.js';
import { FollowedThreadsStore } from '../src/conversations/followed-threads.js';
import { fixtureFollowedThreads } from '../harness/fixtures/followed-threads-fixture.js';
import { MenuProvider } from '../src/ui/index.js';
import { createRuntime, HostConversationsSidebar, HostConversationTab, type HostSidebarActions } from '../src/conversations/HostConversations.js';
import { LocalImExtrasContext } from '../src/conversations/local-im-extras.js';
import { createMockLocalImExtras, fixtureMentions } from '../harness/fixtures/local-im-extras-mock.js';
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
      kind: 'resolve', sessionId: 'worker', approvalId: 'interaction', decision: undefined, nativeOptionId: 'once',
    });
    expect(decisionAction([task([native, deny])], 'occurrence', 'decline')).toEqual({
      kind: 'resolve', sessionId: 'worker', approvalId: 'interaction', decision: 'decline',
    });
  });

  // The Host writes `allow_once` on every option it doesn't know.
  it.each([
    ['rejected', 'allow_once', 'decline'], ['approved', 'allow_once', 'allow_once'], ['opt-2', 'allow_once', undefined],
    ['opt-2', 'decline', 'decline'], ['acceptForSession', 'allow_session', 'allow_session'],
  ] as const)('sends option %s, which the Host calls %s, as %s', (optionId, called, decision) => {
    expect(decisionAction([task([{ kind: 'native', optionId, label: 'x', decision: called }])], 'occurrence', optionId)).toEqual({
      kind: 'resolve', sessionId: 'worker', approvalId: 'interaction', decision, nativeOptionId: optionId,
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

  it('opens Needs you at the card’s entry, else the origin’s thread, else Tasks', () => {
    expect(decisionPane([task([native])])).toEqual({ kind: 'thread', rootId: 'question', focusEntryId: 'private-thread', channelId: 'build' });
    const untargeted = (origin: boolean): TaskProjection => {
      const { ownerDecision: _card, ...rest } = task([native], [], origin);
      return { ...rest, decision: { ...rest.decision!, target: undefined } } as unknown as TaskProjection;
    };
    expect(decisionPane([untargeted(true)])).toEqual({ kind: 'thread', rootId: 'question' });
    expect(decisionPane([untargeted(false)])).toEqual({ kind: 'tasks' });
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
  it('answers through the approval path with the native option, and leaves nothing to press', async () => {
    const adapter = fixtureConversations();
    withDecision(adapter, [native, deny]);
    const { pane, onResolve, onOpenWorker, user } = await tab(adapter);
    const card = within(pane).getByTestId('decision-occurrence');
    await user.click(within(card).getByRole('button', { name: 'Allow once' }));
    expect(onResolve).toHaveBeenCalledTimes(1);
    expect(onResolve).toHaveBeenCalledWith({ kind: 'resolve', sessionId: 'worker', approvalId: 'interaction', decision: undefined, nativeOptionId: 'once' });
    expect(onOpenWorker).not.toHaveBeenCalled();
    expect(within(card).queryAllByRole('button')).toEqual([]);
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

async function sidebar(actions: Partial<HostSidebarActions> = {}, extras = createMockLocalImExtras({ mentions: fixtureMentions(Date.now()) }),
  { bots = [inbox], waits, needsYou }: { bots?: BotView[]; waits?: ReadonlyMap<string, number>; /** What the Host counts, in every conversation. */ needsYou?: number } = {}) {
  const adapter = fixtureConversations();
  if (needsYou !== undefined) for (const scene of adapter.scenes as unknown as Array<{ directory: { items: Array<{ needsYou: number }> } }>) for (const item of scene.directory.items) item.needsYou = needsYou;
  const store = new ConversationStore(adapter);
  await act(async () => { await store.loadDirectory(); await store.loadTasks('build'); });
  const runtime = createRuntime(store, null);
  const all: HostSidebarActions = { openChannel: vi.fn(), openThreads: vi.fn(), openBotDm: vi.fn(), openBotQuestion: vi.fn(), ...actions };
  render(
    <LocaleProvider>
      <LocalImExtrasContext.Provider value={extras}>
        <MenuProvider><HostConversationsSidebar runtime={runtime} bots={bots} {...(waits ? { waits } : {})} activeKey={null} actions={all} /></MenuProvider>
      </LocalImExtrasContext.Provider>
    </LocaleProvider>,
  );
  return { runtime, actions: all, user: userEvent.setup() };
}

describe('mounted IM sidebar (0.8 PRD §4.2)', () => {
  it('has utility entries, then Channels and DMs; no filters, Workers or repositories', async () => {
    const { actions, user } = await sidebar();
    const nav = await screen.findByTestId('conversation-sidebar');
    expect(within(nav).queryByTestId('sidebar-filters')).toBeNull();
    expect(within(nav).queryByTestId('section-sessions')).toBeNull();
    expect(within(nav).queryByTestId('section-bots')).toBeNull();
    // Build both waits for the owner and mentions them: the row says what waits.
    await waitFor(() => expect(within(nav).getByTestId('channel:build:needs')).toHaveTextContent('1'));
    expect(within(nav).queryByTestId('channel:build:mentions')).toBeNull();
    await user.click(within(nav).getByTestId('channel:build'));
    expect(actions.openChannel).toHaveBeenCalledWith('build');
    await user.click(within(nav).getByTestId('channel:inbox-dm'));
    expect(actions.openChannel).toHaveBeenCalledWith('inbox-dm');
  });

  it('says what a bot has waiting in the row of its DM and in "Needs you", though the Host counts none, and leads there', async () => {
    const { runtime, actions, user } = await sidebar({}, undefined, { needsYou: 0, waits: new Map([['inbox', 2]]) });
    const nav = await screen.findByTestId('conversation-sidebar');
    expect(within(nav).getByTestId('channel:inbox-dm:needs')).toHaveTextContent('2');
    const row = within(nav).getByTestId('side-needs');
    expect(row).toHaveTextContent('2');
    await user.click(row);
    expect(actions.openChannel).toHaveBeenCalledWith('inbox-dm');
    // The conversation is asked for the question itself, not only opened.
    expect(runtime.takeQuestion('inbox-dm')).toBe(true);
  });

  it('a bot without a DM yet: "Needs you" makes it and asks for the question there', async () => {
    const { actions, user } = await sidebar({}, undefined, { needsYou: 0, bots: [inbox, review], waits: new Map([['review', 1]]) });
    await user.click(within(await screen.findByTestId('conversation-sidebar')).getByTestId('side-needs'));
    expect(actions.openBotQuestion).toHaveBeenCalledWith('review');
    expect(actions.openBotDm).not.toHaveBeenCalled();
  });

  it('the menu of a bot’s row leads to its page; a channel has no such entry, nor has an app without that page', async () => {
    const openInBot = vi.fn();
    const { user } = await sidebar({ openInBot }, undefined, { bots: [inbox, review] });
    const menuOf = async (testId: string) => {
      fireEvent.contextMenu(within(await screen.findByTestId('conversation-sidebar')).getByTestId(testId));
      return (await screen.findAllByRole('menuitem')).map(item => item.textContent);
    };
    expect(await menuOf('channel:build')).not.toContain('Open in Bot');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menuitem')).toBeNull());
    expect(await menuOf('channel:inbox-dm')).toContain('Open in Bot');
    await user.click(screen.getByRole('menuitem', { name: 'Open in Bot' }));
    expect(openInBot.mock.calls).toEqual([['inbox']]);
    cleanup();
    await sidebar({}, undefined, { bots: [inbox, review] });
    expect(await menuOf('channel:inbox-dm')).not.toContain('Open in Bot');
  });

  it('counts what mentions the owner, and again when something changes in IM', async () => {
    const extras = createMockLocalImExtras({ mentions: fixtureMentions(Date.now()) });
    const { runtime } = await sidebar({}, extras, { needsYou: 0 });
    const nav = await screen.findByTestId('conversation-sidebar');
    await waitFor(() => expect(within(nav).getByTestId('channel:build:mentions')).toHaveTextContent('1'));
    vi.spyOn(extras, 'mentions').mockResolvedValue([]);
    await act(async () => { await runtime.store.loadDirectory(); });
    await waitFor(() => expect(within(nav).queryByTestId('channel:build:mentions')).toBeNull());
  });

  it('counts none that the owner had marked as done on the old Home page', async () => {
    localStorage.setItem('gian.im.home.done', JSON.stringify(['mention:mention-build']));
    const extras = createMockLocalImExtras({ mentions: fixtureMentions(Date.now()) });
    await sidebar({}, extras, { needsYou: 0 });
    const nav = await screen.findByTestId('conversation-sidebar');
    await waitFor(() => expect(extras.calls).toContain('mentions'));
    expect(within(nav).queryByTestId('channel:build:mentions')).toBeNull();
    localStorage.removeItem('gian.im.home.done');
  });

  it('leaves Mentions out (Needs you stays) while the Host serves none', async () => {
    const extras = createMockLocalImExtras({ without: ['mentions'], mentions: fixtureMentions() });
    await sidebar({}, extras);
    const nav = await screen.findByTestId('conversation-sidebar');
    expect(within(nav).queryByTestId('channel:build:mentions')).toBeNull();
    expect(extras.calls).not.toContain('mentions');
  });
});

describe('bot profile and DM header (M1.6, PRD §4.3)', () => {
  async function conversation(channelId: string, bots: BotView[] = [inbox]) {
    const store = new ConversationStore(fixtureConversations());
    await act(async () => { await store.loadDirectory(); });
    const runtime = createRuntime(store, null);
    const onOpenInBot = vi.fn();
    const onMessageBot = vi.fn();
    render(
      <LocaleProvider>
        <HostConversationTab runtime={runtime} channelId={channelId} bots={bots} agentOf={() => null} onOpenWorker={vi.fn()}
                             onOpenInBot={onOpenInBot} onMessageBot={onMessageBot} />
      </LocaleProvider>,
    );
    return { onOpenInBot, onMessageBot, user: userEvent.setup(), view: await screen.findByTestId(`conversation-${channelId}`) };
  }

  it('a local bot’s DM leads to the bot’s page from its head, its two menus and its details, by one name', async () => {
    const { view, onOpenInBot, user } = await conversation('inbox-dm');
    expect(within(view).getByRole('heading', { name: 'Inbox' })).toBeInTheDocument();
    await user.click(within(view).getByRole('button', { name: 'Open in Bot' }));
    for (const opener of ['head-title-menu', 'head-more']) {
      await user.click(within(view).getByTestId(opener));
      const item = await screen.findByTestId('head-menu-open-in-bot');
      expect(item).toHaveTextContent('Open in Bot');
      await user.click(item);
    }
    await user.click(within(view).getByTestId('head-title-menu'));
    await user.click(await screen.findByTestId('head-menu-details'));
    const details = await within(view).findByTestId('details-open-in-bot');
    expect(details).toHaveTextContent('Open in Bot');
    await user.click(details);
    expect(onOpenInBot.mock.calls).toEqual([['inbox'], ['inbox'], ['inbox'], ['inbox']]);
    expect(document.body).not.toHaveTextContent(/Open in Bots|Bot settings/);
  });

  it('the bot’s face in its DM, in the head and at its messages, opens the same small window as in a channel', async () => {
    const { view, onOpenInBot, onMessageBot, user } = await conversation('inbox-dm');
    const face = within(view).getByRole('button', { name: 'Profile of Inbox' });
    expect(face).toHaveAttribute('aria-haspopup', 'dialog');
    for (const opener of [face, (await within(view).findAllByTestId(/^author-/)).find(button => button.textContent === 'Inbox')!]) {
      await user.click(opener);
      const card = await screen.findByTestId('bot-profile-inbox');
      expect(within(card).getByTestId('bot-profile-status')).toHaveTextContent('This Mac');
      await user.click(within(card).getByTestId('bot-profile-open-in-bot'));
      expect(onOpenInBot).toHaveBeenLastCalledWith('inbox');
      expect(screen.queryByTestId('bot-profile-inbox')).toBeNull();
    }
    expect(onOpenInBot).toHaveBeenCalledTimes(2);
    // "Message" in its own DM: the box, not this DM once more.
    await user.click(face);
    await user.click(within(await screen.findByTestId('bot-profile-inbox')).getByTestId('bot-profile-message'));
    expect(onMessageBot).not.toHaveBeenCalled();
    expect(view.contains(document.activeElement) && document.activeElement?.closest('[data-testid="main-composer"]')).toBeTruthy();
    await user.click(face);
    await user.keyboard('{Escape}');
    expect(face).toHaveFocus();
  });

  it('the DM of a bot this Gian does not have leads nowhere', async () => {
    const { view, user } = await conversation('inbox-dm', []);
    expect(within(view).queryByRole('button', { name: 'Open in Bot' })).toBeNull();
    await user.click(within(view).getByTestId('head-title-menu'));
    expect(await screen.findByTestId('head-menu-details')).toBeInTheDocument();
    expect(screen.queryByTestId('head-menu-open-in-bot')).toBeNull();
    await user.click(screen.getByTestId('head-menu-details'));
    expect(within(view).queryByTestId('details-open-in-bot')).toBeNull();
  });

  it('opens a local bot’s profile from its name in a channel, with Open in Bot and Message', async () => {
    const { view, onOpenInBot, onMessageBot, user } = await conversation('build', [inbox, review]);
    const author = await within(view).findAllByTestId(/^author-/);
    const fromReview = author.find(button => button.textContent === 'Review')!;
    await user.click(fromReview);
    const card = await screen.findByTestId('bot-profile-review');
    expect(within(card).getByTestId('bot-profile-charter')).toHaveTextContent('Review pull requests before release.');
    expect(within(card).getByTestId('bot-profile-status')).toHaveTextContent('This Mac');
    expect(card).toHaveTextContent('Build');
    await user.click(within(card).getByTestId('bot-profile-open-in-bot'));
    expect(onOpenInBot).toHaveBeenCalledWith('review');
    await user.click(fromReview);
    await user.click(within(await screen.findByTestId('bot-profile-review')).getByTestId('bot-profile-message'));
    expect(onMessageBot).toHaveBeenCalledWith('review');
  });

  it('shows no jump for a bot this Gian does not have', async () => {
    const { view, user } = await conversation('build', [inbox]);
    const author = (await within(view).findAllByTestId(/^author-/)).find(button => button.textContent === 'Review')!;
    await user.click(author);
    const card = await screen.findByTestId('bot-profile-review');
    expect(within(card).queryByTestId('bot-profile-open-in-bot')).toBeNull();
    // Escape closes it, and the keyboard goes on where it was.
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('bot-profile-review')).toBeNull();
    expect(author).toHaveFocus();
  });

  it('opens a profile over the name when there is no room below it', async () => {
    const { view, user } = await conversation('build', [inbox, review]);
    const author = (await within(view).findAllByTestId(/^author-/)).find(button => button.textContent === 'Review')!;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function box(this: HTMLElement) {
      return this === author ? new DOMRect(120, innerHeight - 90, 60, 20) : new DOMRect(0, 0, 300, 200);
    });
    await user.click(author);
    expect(await screen.findByTestId('bot-profile-review')).toHaveStyle({ left: '120px', top: `${innerHeight - 90 - 6 - 200}px` });
    vi.restoreAllMocks();
  });
});
