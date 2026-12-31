// Owner bug 2026-12-09: "the jump after clicking a system notification".
// A bot's DM reply (a reply in its thread included) notifies with the bot's
// own session as its target (host/src/session/attention.ts
// publishConversationMessages: `session_id` = the bot's session). On a Host
// that serves the conversations, the owner talks to the bot in its DM
// conversation (0.7.4) and its threads (0.7.5 thread tabs) — but the click
// jumped to the bot's own session (the 0.7.3 bot view) instead.
// Desktop path: main focuses/restores the window and sends
// `desktop:navigation`; the renderer's handleDesktopNavigation opens the target.
import { act, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { frontTab, openTabs } from './front-tab.js';
import type { UserAgentStatus, VisibleNotificationSurface, Workspace } from '@gian/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.js';
import { clearScopeMemory } from '../src/conversations/scope-memory.js';
import type { GianDesktopNavigationTarget } from '../src/desktop-bridge.js';
import { __resetFeedback } from '../src/feedback.js';
import { surfaceShowsAttention } from '../src/notifications.js';
import { useSlackBridgeApp } from '../src/settings/slack-bridge/app-bridge.js';
import { fixtureHost } from './fixtures/conversation-host.js';
import { sessionContractFixture, stateSyncFixture } from './fixtures/ws-contract.js';
import { getMockWebSockets, mockFetch } from './setup.js';

const workspace: Workspace = {
  id: 'workspace-nj', name: 'Notification workspace', path: '/tmp/notification-workspace', sort_order: 0, hidden: 0, pinned: 0,
  created_at: '2026-12-09T00:00:00.000Z', updated_at: '2026-12-09T00:00:00.000Z',
};

const agent: UserAgentStatus = {
  id: 'agent-claude-1', name: 'Claude Code', pluginId: 'claude', proxy: 'claude', cliPath: '/bin/fake-claude',
  defaults: { model: '', thinking: '', mode: 'ask' }, proxyName: 'Claude Code', ready: true,
  cli: { state: 'ready', path: '/bin/fake-claude', version: 'fixture-v1', source: 'path' },
  plugin: { state: 'ready', path: '/proxy/fake-claude', version: 'fixture-v1', source: 'development', defaults: { model: '', thinking: '', mode: 'ask' } },
  officialInstallUrl: 'https://example.invalid/claude',
};

const botView = (id: string, name: string, sessionId: string) => ({
  id, name, instructions: '', agentId: 'claude', modelId: null, effort: null, createdAt: 1, sessionId, workspaceId: null, taskId: null,
  conversationError: null, homeWorkspaceId: null, pausedAt: null, deletedAt: null, activity: 'idle', unseenMessages: 0, activeWorkers: 0,
  openAsks: 0, openWorkItems: 0, color: 'green', icon: null,
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** The desktop bridge's navigation: `push` is a notification click. */
function installNavigation() {
  const listeners = new Set<(next: GianDesktopNavigationTarget) => void>();
  const acks: GianDesktopNavigationTarget[] = [];
  return {
    acks,
    api: {
      ready: async () => null,
      acknowledge: async (next: GianDesktopNavigationTarget) => { acks.push(next); return true; },
      onTarget: (listener: (next: GianDesktopNavigationTarget) => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
    push(next: GianDesktopNavigationTarget) {
      for (const listener of [...listeners]) listener(next);
    },
  };
}

/** The desktop bridge's native notifications: `setContext` records what
 *  the renderer reports as on screen. */
function installNotifications() {
  const contexts: Array<{ visibleSessionId: string | null; visibleSurfaces?: unknown; locale?: string }> = [];
  const state = { native: true, permission: 'granted', preferences: { enabled: true, kinds: {} }, registryError: null };
  return {
    contexts,
    api: {
      native: true,
      getState: async () => state,
      updatePreferences: async () => state,
      setContext: async (context: (typeof contexts)[number]) => { contexts.push(context); return true; },
      openSystemSettings: async () => true,
      onStateChanged: () => () => {},
    },
  };
}

/** Review has no DM until the app asks the Host to make its conversation. */
interface BootOptions {
  native?: boolean;
  layout?: unknown;
  /** The Inbox bot's Worker waits for the owner: request `approval-9`. */
  workerRequest?: boolean;
  /** The Inbox bot's own turn waits for approval `approval-2`, and Review, which has no DM, asks something. */
  botsWait?: boolean;
  /** `worker-old`, a Worker of the Inbox bot, is archived. */
  archivedWorker?: boolean;
  /** Who hears from the desktop app that its new Host answers. */
  hostReady?: Set<() => void>;
  /** The click that started the app. */
  early?: GianDesktopNavigationTarget;
}
let reviewDmMade = false;
/** Whether the Worker's request has reached the owner (else the assistant has it). */
let ownerAsked = true;
const ensureCalls: string[] = [];

async function boot({ native = false, layout, workerRequest = false, botsWait = false, archivedWorker = false, hostReady, early }: BootOptions = {}) {
  reviewDmMade = false;
  ownerAsked = true;
  ensureCalls.length = 0;
  if (layout) localStorage.setItem('gian.ide.layout.v1', JSON.stringify(layout));
  const navigation = installNavigation();
  if (early) navigation.api.ready = async () => early as never;
  const notifications = installNotifications();
  window.gianDesktop = { navigation: navigation.api, ...(hostReady ? { onHostReady: listener => { hostReady.add(listener); return () => { hostReady.delete(listener); }; } } : {}), ...(native ? { notifications: notifications.api as never } : {}) };
  const host = fixtureHost({ followed: true });
  const sync = stateSyncFixture();
  sync.config.locale = 'en';
  sync.workspaces = [workspace];
  sync.sessions = [
    sessionContractFixture({ id: 'chat-1', name: 'Plain chat', workspace_id: workspace.id, executor: 'claude' }),
    // A bot's own conversation (the Inbox bot has a DM; Review has none).
    sessionContractFixture({ id: 'inbox-session', name: 'Inbox', workspace_id: workspace.id, executor: 'claude', ...(botsWait ? { status: 'pending' } : {}) }),
    sessionContractFixture({ id: 'review-session', name: 'Review', workspace_id: workspace.id, executor: 'claude' }),
    // A Worker the Inbox bot started.
    sessionContractFixture({ id: 'worker-1', name: 'Check the build output', workspace_id: workspace.id, executor: 'claude', created_by_session_id: 'inbox-session' }),
  ];
  const bots = [botView('inbox', 'Inbox', 'inbox-session'), { ...botView('review', 'Review', 'review-session'), ...(botsWait ? { openAsks: 1, activity: 'needs_you' } : {}) }];
  if (botsWait) {
    sync.approvals = [{ id: 'approval-2', session_id: 'inbox-session', turn_id: 'turn-3', turn_number: 3, category: 'command', title: 'Bash', command: 'git push', reason: null,
      status: 'pending', resolved_by: null, resolved_at: null, created_at: '2026-09-10T00:00:00.000Z' }];
  }
  mockFetch(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === '/api/pa/bots') return json({ bots, agents: [], enabled: true });
    const ensure = /^\/api\/pa\/bots\/([^/]+)\/conversation$/.exec(url);
    if (ensure && init?.method === 'POST') {
      ensureCalls.push(decodeURIComponent(ensure[1]!));
      if (ensure[1] === 'review') reviewDmMade = true;
      return json({ bot: bots.find(bot => bot.id === ensure[1]) });
    }
    if (workerRequest && url === '/api/pa/bots/inbox/activity') {
      return json({
        botId: 'inbox', activity: 'idle', counts: { working: 0, needsYou: ownerAsked ? 1 : 0, watching: 0 }, working: [], watching: [], done: [],
        needsYou: !ownerAsked ? [] : [{ kind: 'approval', id: 'approval-9', title: 'Run the release script', detail: 'Worker: Check the build output', options: [],
          at: 1, taskId: null, sessionId: 'worker-1', interactionId: 'approval-9' }],
        memoryUpdatedAt: null, context: null,
      });
    }
    const activityOf = botsWait ? /^\/api\/pa\/bots\/(inbox|review)\/activity$/.exec(url)?.[1] : undefined;
    if (activityOf) {
      return json({
        botId: activityOf, activity: 'needs_you', counts: { working: 0, needsYou: 1, watching: 0 }, working: [], watching: [], done: [], memoryUpdatedAt: null, context: null,
        needsYou: [activityOf === 'inbox'
          ? { kind: 'approval', id: 'approval-2', title: 'git push', detail: 'command', options: [], at: 1, taskId: null, sessionId: 'inbox-session', interactionId: 'approval-2' }
          : { kind: 'ask', id: 'ask-1', title: 'Merge it?', detail: '', options: ['Yes', 'No'], at: 1, taskId: null, sessionId: 'review-session', interactionId: null }],
      });
    }
    if (workerRequest && url.startsWith('/api/sessions/worker-1/events')) {
      return json({ hasMore: false, nextCursor: null, events: [
        { session_id: 'worker-1', turn: 2, call_id: 'user-2', event: 'user_message', ts: 1, data: { text: 'Check the build output' } },
        { session_id: 'worker-1', turn: 2, call_id: 'ask-9', event: 'approval_requested', ts: 2,
          data: { approvalId: 'approval-9', category: 'command', title: 'Run the release script', subject: './release.sh', risk: 'medium' } },
      ] });
    }
    if (archivedWorker && url === '/api/sessions?archived=true') {
      return json([sessionContractFixture({ id: 'worker-old', name: 'Old check', workspace_id: workspace.id, executor: 'claude', archived: 1, created_by_session_id: 'inbox-session' }),
        sessionContractFixture({ id: 'chat-old', name: 'Old chat', workspace_id: workspace.id, executor: 'claude', archived: 1 })]);
    }
    if (url === '/api/pa/channels?notifications=1' && reviewDmMade) {
      // The Host's reconcile loop has listed Review's new DM.
      const directory = await (await host.fn(input, init)).json() as { items: Array<Record<string, unknown>> };
      const inbox = directory.items.find(item => item.channelId === 'inbox-dm')!;
      const members = (inbox.members as Array<{ kind: string; id: string }>).map(member => (member.kind === 'bot' ? { ...member, id: 'review', name: 'Review' } : member));
      return json({ ...directory, items: [...directory.items, { ...inbox, channelId: 'review-dm', epoch: 'review-epoch', title: 'Review', members }] });
    }
    if (url.startsWith('/api/pa/channels') || url.startsWith('/api/pa/bots/') || url.startsWith('/api/pa/followed-threads') || url.startsWith('/api/pa/decisions/')) {
      return host.fn(input, init);
    }
    if (url === '/api/auth/me') return json({ user: 'fixture-user' });
    if (url === '/api/auth/ws-token') return json({ token: 'fixture-token' });
    if (url === '/api/settings') return json(sync.config);
    if (url === '/api/agents' || url === '/api/agents?refresh=1') return json({ agents: [agent] });
    if (url === '/api/apps') return json({ apps: [] });
    if (url === '/api/workspaces') return json([workspace]);
    if (url === '/api/sessions') return json(sync.sessions);
    if (url === '/api/tasks') return json([]);
    if (url === '/api/working_trees') return json([]);
    return json({ error: `Unexpected fixture request: ${url}` }, 404);
  });
  render(<App />);
  await waitFor(() => expect(getMockWebSockets()).toHaveLength(1));
  const socket = getMockWebSockets()[0]!;
  act(() => socket.fakeOpen());
  act(() => socket.fakeMessage({ type: 'auth_ok', user: 'fixture-user' }));
  act(() => socket.fakeMessage(sync));
  // The conversations are mounted and the DM is in the directory.
  const sidebar = await screen.findByTestId('host-conversations-sidebar');
  await within(sidebar).findByTestId('channel:inbox-dm');
  return { navigation, sidebar, notifications, socket };
}

const allowButton = () => within(document.querySelector<HTMLElement>('[data-transcript-interaction-id="approval-9"]')!).getAllByRole('button', { name: /allow|approve/i })[0]!;
const turnCompleted = (sessionId: string): GianDesktopNavigationTarget => ({ type: 'session', sessionId, turn: 4, kind: 'turn-completed', event: 'turn_complete' });

describe('clicking a system notification', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('gian.gettingStarted.hidden', '1');
  });
  afterEach(() => { delete (window as { gianDesktop?: unknown }).gianDesktop; clearScopeMemory(); });

  it('a bot DM reply opens the DM with the reply’s thread in the sidebar, at the reply — not the bot’s own session', async () => {
    const { navigation } = await boot();
    act(() => navigation.push(turnCompleted('inbox-session')));
    await waitFor(() => expect(frontTab()).toBe('conversation:inbox-dm'));
    const dm = await screen.findByTestId('conversation-inbox-dm');
    // The newest bot message is Inbox's reply "done" in the thread "update"
    // (the Host does not name the entry yet: no channel_entry).
    const pane = await within(dm).findByTestId('thread-pane');
    expect(within(pane).getByTestId('thread-parent')).toHaveAccessibleName('in Inbox');
    await waitFor(() => expect(pane.querySelector('[data-entry-id="done"]')).toHaveAttribute('data-focused', 'true'));
    expect(openTabs()).not.toContain('chat:inbox-session');
    await waitFor(() => expect(navigation.acks).toHaveLength(1));
  });

  it('with something else in the tab, it brings the DM back there (its open thread kept in the sidebar)', async () => {
    const { navigation, sidebar } = await boot();
    const user = userEvent.setup();
    await user.click(within(sidebar).getByTestId('channel:inbox-dm'));
    const dm = await screen.findByTestId('conversation-inbox-dm');
    await user.click(await within(dm).findByTestId('thread-link-update'));
    await within(dm).findByTestId('thread-pane');
    act(() => navigation.push(turnCompleted('chat-1')));
    await waitFor(() => expect(frontTab()).toBe('chat:chat-1'));
    act(() => navigation.push(turnCompleted('inbox-session')));
    await waitFor(() => expect(frontTab()).toBe('conversation:inbox-dm'));
    expect(openTabs()).toEqual(['conversation:inbox-dm']);
    expect(within(await screen.findByTestId('conversation-inbox-dm')).getByTestId('thread-pane')).toBeInTheDocument();
    expect(openTabs()).not.toContain('chat:inbox-session');
  });

  it('an ordinary session that finished, or needs an approval, opens its own chat tab', async () => {
    const { navigation } = await boot();
    act(() => navigation.push(turnCompleted('chat-1')));
    await waitFor(() => expect(frontTab()).toBe('chat:chat-1'));
    act(() => navigation.push({ type: 'session', sessionId: 'chat-1', turn: 5, kind: 'approval', event: 'approval_needed',
      target: { type: 'session', session_id: 'chat-1', turn: 5, interaction_id: 'approval-1' } }));
    await waitFor(() => expect(navigation.acks).toHaveLength(2));
    expect(frontTab()).toBe('chat:chat-1');
  });

  it('a bot without a DM conversation: its DM is made and opened — never the bot’s own session', async () => {
    const { navigation } = await boot();
    act(() => navigation.push(turnCompleted('review-session')));
    await waitFor(() => expect(frontTab()).toBe('conversation:review-dm'), { timeout: 4000 });
    expect(ensureCalls).toEqual(['review']);
    expect(openTabs()).not.toContain('chat:review-session');
  });

  it('while that DM is being made, the tab goes on showing what it shows; Back returns to it', async () => {
    const { navigation } = await boot();
    const user = userEvent.setup();
    act(() => navigation.push(turnCompleted('chat-1')));
    await waitFor(() => expect(frontTab()).toBe('chat:chat-1'));
    const seen = new Set<string | null>();
    const watch = new MutationObserver(() => seen.add(frontTab()));
    watch.observe(document.body, { subtree: true, childList: true, attributes: true });
    act(() => navigation.push(turnCompleted('review-session')));
    await waitFor(() => expect(frontTab()).toBe('conversation:review-dm'), { timeout: 4000 });
    watch.disconnect();
    expect([...seen].sort()).toEqual(['chat:chat-1', 'conversation:review-dm']);
    await user.keyboard('{Meta>}[BracketLeft]{/Meta}');
    await waitFor(() => expect(openTabs()).toEqual(['chat:chat-1']));
  });
});

// R-UI4 (0.7.6): the Host names the exact entry (`target: channel_entry`) on a
// conversation or thread-reply notification. The desktop bridge hands the
// attention target through on the session navigation target.
const channelEntry = (rootId: string | null, entryId: string, { channelId = 'build', epoch = 'epoch-1' } = {}) => Object.assign(
  turnCompleted('inbox-session'),
  { target: { type: 'channel_entry', channel_id: channelId, epoch, root_id: rootId, entry_id: entryId } },
) as GianDesktopNavigationTarget;

describe('clicking a notification about one conversation entry (R-UI4)', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('gian.gettingStarted.hidden', '1');
  });
  afterEach(() => { delete (window as { gianDesktop?: unknown }).gianDesktop; clearScopeMemory(); });

  it('a thread reply opens its conversation with that thread in the right sidebar, at the reply', async () => {
    const { navigation } = await boot();
    act(() => navigation.push(channelEntry('question', 'private-thread')));
    await waitFor(() => expect(frontTab()).toBe('conversation:build'));
    const conversation = await screen.findByTestId('conversation-build');
    const pane = await within(conversation).findByTestId('thread-pane');
    expect(within(pane).getByTestId('thread-parent')).toHaveAccessibleName('in #Build');
    await waitFor(() => expect(pane.querySelector('[data-entry-id="private-thread"]')).toHaveAttribute('data-focused', 'true'));
    // Not the bot's session, and no thread tab.
    expect(openTabs()).not.toContain('chat:inbox-session');
    expect(openTabs().some(id => id!.startsWith('thread:'))).toBe(false);
    await waitFor(() => expect(navigation.acks).toHaveLength(1));
  });

  it('a DM thread reply, with another tab in front, the same', async () => {
    const { navigation } = await boot();
    act(() => navigation.push(turnCompleted('chat-1')));
    await waitFor(() => expect(frontTab()).toBe('chat:chat-1'));
    act(() => navigation.push(channelEntry('update', 'publishing', { channelId: 'inbox-dm', epoch: 'dm-epoch' })));
    await waitFor(() => expect(frontTab()).toBe('conversation:inbox-dm'));
    const pane = await within(await screen.findByTestId('conversation-inbox-dm')).findByTestId('thread-pane');
    expect(within(pane).getByTestId('thread-parent')).toHaveAccessibleName('in Inbox');
    await waitFor(() => expect(pane.querySelector('[data-entry-id="publishing"]')).toHaveAttribute('data-focused', 'true'));
  });

  it('with the conversation already in front, it opens the thread there', async () => {
    const { navigation, sidebar } = await boot();
    const user = userEvent.setup();
    await user.click(await within(sidebar).findByTestId('channel:build'));
    const conversation = await screen.findByTestId('conversation-build');
    expect(within(conversation).queryByTestId('thread-pane')).toBeNull();
    act(() => navigation.push(channelEntry('question', 'public')));
    const pane = await within(conversation).findByTestId('thread-pane');
    await waitFor(() => expect(pane.querySelector('[data-entry-id="public"]')).toHaveAttribute('data-focused', 'true'));
    expect(openTabs().filter(id => id === 'conversation:build')).toHaveLength(1);
  });

  it('a top-level post opens the conversation at that post (no thread)', async () => {
    const { navigation } = await boot();
    act(() => navigation.push(channelEntry(null, 'question')));
    await waitFor(() => expect(frontTab()).toBe('conversation:build'));
    const conversation = await screen.findByTestId('conversation-build');
    await waitFor(() => expect(within(conversation).getByTestId('timeline').querySelector('[data-entry-id="question"]'))
      .toHaveAttribute('data-focused', 'true'));
    expect(within(conversation).queryByTestId('thread-pane')).toBeNull();
  });

  it('an entry of an earlier epoch (the channel was reset) opens the conversation as it is now', async () => {
    const { navigation } = await boot();
    act(() => navigation.push(channelEntry('question', 'private-thread', { epoch: 'old-epoch' })));
    await waitFor(() => expect(frontTab()).toBe('conversation:build'));
    const conversation = await screen.findByTestId('conversation-build');
    await within(conversation).findByTestId('main-composer');
    expect(within(conversation).queryByTestId('thread-pane')).toBeNull();
  });

  const message = (rootId: string | null, entryId: string, channelId = 'build'): GianDesktopNavigationTarget => ({ type: 'message', inboxRef: { id: `im:${channelId}`, generation: 1 },
    target: { type: 'channel_entry', channel_id: channelId, epoch: 'epoch-1', root_id: rootId, entry_id: entryId } });

  it('v0.8.7: a message opens its conversation at the message, a reply its thread', async () => {
    const { navigation } = await boot();
    act(() => navigation.push(message(null, 'question')));
    await waitFor(() => expect(frontTab()).toBe('conversation:build'));
    const conversation = await screen.findByTestId('conversation-build');
    await waitFor(() => expect(within(conversation).getByTestId('timeline').querySelector('[data-entry-id="question"]')).toHaveAttribute('data-focused', 'true'));
    act(() => navigation.push(message('question', 'private-thread')));
    const pane = await within(conversation).findByTestId('thread-pane');
    await waitFor(() => expect(pane.querySelector('[data-entry-id="private-thread"]')).toHaveAttribute('data-focused', 'true'));
    await waitFor(() => expect(navigation.acks).toHaveLength(2));
  });

  it('v0.8.7: a message of a conversation that is gone says so, once, and the page stays where it is', async () => {
    const { navigation } = await boot();
    act(() => navigation.push(turnCompleted('chat-1')));
    await waitFor(() => expect(frontTab()).toBe('chat:chat-1'));
    act(() => navigation.push(message(null, 'm1', 'gone')));
    expect(await screen.findByText('That conversation is no longer here.')).toBeInTheDocument();
    expect(frontTab()).toBe('chat:chat-1');
    await waitFor(() => expect(navigation.acks).toHaveLength(2));
    act(() => __resetFeedback());
  });

  it('v0.8.7: a click that comes before the page has its conversations waits for them', async () => {
    const early = message(null, 'question');
    const { navigation } = await boot({ early });
    await waitFor(() => expect(frontTab()).toBe('conversation:build'));
    await waitFor(() => expect(navigation.acks).toEqual([early]));
  });

  it.each([['another notification', false], ['the owner, to another page,', true]])('v0.8.7: %s goes elsewhere while the click still waits: the page stays there', async (_who, byHand) => {
    const { navigation } = await boot();
    let answer!: () => void;
    const held = new Promise<void>(done => { answer = done; });
    const before = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => { if (String(input) === '/api/pa/channels?notifications=1') await held; return before(input, init); });
    act(() => navigation.push(message(null, 'm1', 'gone')));
    if (byHand) await userEvent.click(screen.getByTestId('topbar-scope-agents'));
    else act(() => navigation.push(turnCompleted('chat-1')));
    const there = byHand ? undefined : 'chat:chat-1';
    await waitFor(() => expect(frontTab() ?? undefined).toBe(there));
    await act(async () => { answer(); await new Promise(done => { setTimeout(done, 50); }); });
    expect(frontTab() ?? undefined).toBe(there);
    expect(screen.queryByText('That conversation is no longer here.')).toBeNull();
    vi.unstubAllGlobals();
  });

  it('the bot’s own approval opens its DM at its decision; when no message holds it, on to the tab Tasks of its page, where its buttons are (v0.8.5)', async () => {
    const { navigation } = await boot();
    act(() => navigation.push({ type: 'session', sessionId: 'inbox-session', turn: 3, kind: 'approval', event: 'approval_needed',
      target: { type: 'session', session_id: 'inbox-session', turn: 3, interaction_id: 'approval-2' } } as GianDesktopNavigationTarget));
    await waitFor(() => expect(frontTab()).toBe('bot:inbox'));
    expect(await screen.findByTestId('bot-side')).toBeInTheDocument();
    expect(screen.getByTestId('bot-side-tab-task')).toHaveAttribute('aria-pressed', 'true');
    expect(openTabs()).not.toContain('chat:inbox-session');
    // The DM it came through is open in IM, as it was.
    await userEvent.click(screen.getByTestId('topbar-scope-im'));
    expect(frontTab()).toBe('conversation:inbox-dm');
    expect(document.querySelector('.right-pane')).toBeNull();
  });

  it('what the bot’s own turn waits for is allowed on its page, at the card, which has the focus and none of its buttons', async () => {
    const { navigation, sidebar, socket } = await boot({ botsWait: true });
    expect(within(sidebar).getByTestId('channel:inbox-dm:needs')).toHaveTextContent('1');
    act(() => navigation.push({ type: 'session', sessionId: 'inbox-session', turn: 3, kind: 'approval', event: 'approval_needed',
      target: { type: 'session', session_id: 'inbox-session', turn: 3, interaction_id: 'approval-2' } } as GianDesktopNavigationTarget));
    await waitFor(() => expect(frontTab()).toBe('bot:inbox'));
    const card = await screen.findByTestId('botpane-ask-approval-2');
    await waitFor(() => expect(card).toHaveFocus());
    await userEvent.click(within(card).getByRole('button', { name: 'Allow' }));
    expect(socket.sent.map(frame => (typeof frame === 'string' ? JSON.parse(frame) : frame)))
      .toContainEqual(expect.objectContaining({ type: 'approval:resolve', session_id: 'inbox-session', approval_id: 'approval-2', decision: 'allow_once' }));
  });

  it('a bot that asks and has no DM yet: "Needs you" makes the DM and goes on to the question', async () => {
    const { sidebar } = await boot({ botsWait: true });
    const user = userEvent.setup();
    // Each press goes one on: the channel that waits, Inbox, then Review.
    await user.click(within(sidebar).getByTestId('side-needs'));
    await waitFor(() => expect(frontTab()).toBe('conversation:build'));
    await user.click(within(sidebar).getByTestId('side-needs'));
    await waitFor(() => expect(frontTab()).toBe('bot:inbox'));
    await user.click(screen.getByTestId('topbar-scope-im'));
    expect(frontTab()).toBe('conversation:inbox-dm');
    await user.click(await screen.findByTestId('side-needs'));
    await waitFor(() => expect(frontTab()).toBe('bot:review'));
    expect(ensureCalls).toEqual(['review']);
    expect(await screen.findByTestId('botpane-ask-ask-1')).toHaveTextContent('Merge it?');
    await user.click(screen.getByTestId('topbar-scope-im'));
    expect(frontTab()).toBe('conversation:review-dm');
  });

  it('a Worker’s approval keeps opening the Worker’s session', async () => {
    const { navigation } = await boot();
    act(() => navigation.push({ type: 'session', sessionId: 'worker-1', turn: 2, kind: 'approval', event: 'approval_needed',
      target: { type: 'session', session_id: 'worker-1', turn: 2, interaction_id: 'approval-9' } } as GianDesktopNavigationTarget));
    await waitFor(() => expect(frontTab()).toBe('chat:worker-1'));
    expect(openTabs().some(id => id!.startsWith('conversation:'))).toBe(false);
  });

  const workerRequest = (sessionId: string) => ({
    type: 'session', sessionId, turn: 2, kind: 'approval', event: 'approval_needed',
    target: { type: 'session', session_id: sessionId, turn: 2, interaction_id: 'approval-9' },
  }) as GianDesktopNavigationTarget;

  it('a Worker’s approval shows the open request, and the owner can answer it there', async () => {
    const scrolled: Element[] = [];
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function scrollIntoView() { scrolled.push(this); };
    try {
      const { navigation } = await boot({ workerRequest: true });
      act(() => navigation.push(workerRequest('worker-1')));
      await waitFor(() => expect(frontTab()).toBe('chat:worker-1'));
      await waitFor(() => expect(document.querySelector('[data-transcript-interaction-id="approval-9"]')).not.toBeNull());
      await waitFor(() => expect(scrolled.some(element => element.getAttribute('data-transcript-interaction-id') === 'approval-9')).toBe(true));
      await waitFor(() => expect(allowButton()).toBeEnabled());
      // The rest of the Worker's chat stays read-only.
      expect(await screen.findByTestId('worker-readonly')).toBeInTheDocument();
    } finally { HTMLElement.prototype.scrollIntoView = original; }
  });

  it('a request that reaches the owner while the Worker’s chat is open can be answered right away', async () => {
    const { navigation, socket } = await boot({ workerRequest: true });
    ownerAsked = false;
    act(() => navigation.push(turnCompleted('worker-1')));
    await waitFor(() => expect(allowButton()).toBeDisabled());
    ownerAsked = true;
    act(() => socket.fakeMessage({
      type: 'attention', id: 'approval-9', session_id: 'worker-1', turn: 2, kind: 'approval', timestamp: 1, title: 'Check the build output',
      body: 'Approval needed', provider: 'claude', event: 'approval_needed', session_name: 'Check the build output',
      target: { type: 'session', session_id: 'worker-1', turn: 2, interaction_id: 'approval-9' },
    }));
    await waitFor(() => expect(allowButton()).toBeEnabled());
  });

  it('an archived Worker’s approval opens its assistant’s chat', async () => {
    const { navigation } = await boot({ archivedWorker: true });
    act(() => navigation.push(workerRequest('worker-old')));
    await waitFor(() => expect(frontTab()).toBe('conversation:inbox-dm'));
    expect(openTabs()).not.toContain('chat:worker-old');
    await waitFor(() => expect(navigation.acks).toHaveLength(1));
  });

  it('a deleted Worker’s approval opens its assistant’s chat', async () => {
    const { navigation, socket } = await boot();
    act(() => socket.fakeMessage({ type: 'session:deleted', session_id: 'worker-1' }));
    act(() => navigation.push(workerRequest('worker-1')));
    await waitFor(() => expect(frontTab()).toBe('conversation:inbox-dm'));
    expect(openTabs()).not.toContain('chat:worker-1');
  });

  it('an archived ordinary chat still opens read-only', async () => {
    const { navigation } = await boot({ archivedWorker: true });
    act(() => navigation.push(workerRequest('chat-old')));
    await waitFor(() => expect(frontTab()).toBe('chat:chat-old'));
  });
});

describe('what the app reports as on screen, for notification suppression (R-UI4)', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('gian.gettingStarted.hidden', '1');
  });
  afterEach(() => { delete (window as { gianDesktop?: unknown }).gianDesktop; clearScopeMemory(); });

  it('the conversation and its open thread in front — not the last-selected session behind them', async () => {
    const { navigation, notifications } = await boot({ native: true });
    const last = () => notifications.contexts.at(-1);
    const user = userEvent.setup();
    act(() => navigation.push(turnCompleted('chat-1')));
    await waitFor(() => expect(frontTab()).toBe('chat:chat-1'));
    await waitFor(() => expect(last()).toMatchObject({ visibleSessionId: 'chat-1', visibleSurfaces: [{ kind: 'session', sessionId: 'chat-1' }] }));

    // The jump went to Bots; the channel is in IM.
    await user.click(screen.getByTestId('topbar-scope-im'));
    await waitFor(() => expect(last()).toMatchObject({ visibleSessionId: null, visibleSurfaces: [] }));
    await user.click(await screen.findByTestId('channel:build'));
    await waitFor(() => expect(last()).toMatchObject({ visibleSessionId: null,
      visibleSurfaces: [{ kind: 'conversation', channelId: 'build', threadRootId: null }] }));

    const conversation = await screen.findByTestId('conversation-build');
    await user.click(await within(conversation).findByTestId('thread-link-question'));
    await waitFor(() => expect(last()).toMatchObject({ visibleSessionId: null,
      visibleSurfaces: [{ kind: 'conversation', channelId: 'build', threadRootId: 'question' }, { kind: 'conversation', channelId: 'build', threadRootId: null }] }));

    await user.click(within(await within(conversation).findByTestId('thread-pane')).getByRole('button', { name: 'Close thread' }));
    await waitFor(() => expect(last()).toMatchObject({ visibleSurfaces: [{ kind: 'conversation', channelId: 'build', threadRootId: null }] }));
  });

  it('v0.8.5: a conversation under its thread isn’t — its messages come with a notification until both fit', async () => {
    let page = 600;
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) { return this.classList.contains('right-pane-host') ? page : 0; });
    const { notifications } = await boot({ native: true });
    const user = userEvent.setup();
    const quiet = (rootId: string | null) => surfaceShowsAttention((notifications.contexts.at(-1)?.visibleSurfaces ?? []) as VisibleNotificationSurface[],
      { session_id: 'inbox-session', target: { type: 'channel_entry', channel_id: 'build', epoch: 'build-epoch', root_id: rootId, entry_id: 'later' } });
    await user.click(await screen.findByTestId('channel:build'));
    const conversation = await screen.findByTestId('conversation-build');
    await waitFor(() => expect(quiet(null)).toBe(true));
    await user.click(await within(conversation).findByTestId('thread-link-question'));
    await within(conversation).findByTestId('right-pane-back');
    await waitFor(() => expect(quiet('question')).toBe(true));
    expect(quiet(null)).toBe(false);

    page = 1000;
    act(() => { window.dispatchEvent(new Event('resize')); });
    await waitFor(() => expect(quiet(null)).toBe(true));
    expect(quiet('question')).toBe(true);
    page = 600;
    act(() => { window.dispatchEvent(new Event('resize')); });
    await waitFor(() => expect(quiet(null)).toBe(false));
    await user.click(within(conversation).getByTestId('right-pane-back'));
    await waitFor(() => expect(quiet(null)).toBe(true));
    expect(quiet('question')).toBe(false);
  });
});

// 0.7.6 (owner): nothing opens the old bot session page (the 0.7.3 bot
// view) any more; every way in goes to the bot's DM, made when missing.
describe('the old bot view is never opened', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('gian.gettingStarted.hidden', '1');
  });
  afterEach(() => { delete (window as { gianDesktop?: unknown }).gianDesktop; clearScopeMemory(); });

  it('the sidebar row of a bot without a DM makes the DM and opens it', async () => {
    const { sidebar } = await boot();
    const user = userEvent.setup();
    await user.click(await within(sidebar).findByTestId('bot:review'));
    await waitFor(() => expect(frontTab()).toBe('conversation:review-dm'), { timeout: 4000 });
    expect(ensureCalls).toEqual(['review']);
    expect(openTabs()).not.toContain('chat:review-session');
  });

  it('a bot tab restored from 0.7.5 comes back as the bot’s DM', async () => {
    await boot({ layout: { workbench: { v: 1, focused: 'p1', split: 0.5, panes: [{ id: 'p1', active: 'chat:inbox-session',
      tabs: [{ ref: { kind: 'chat', sessionId: 'chat-1' }, preview: false }, { ref: { kind: 'chat', sessionId: 'inbox-session' }, preview: false }] }] } } });
    await waitFor(() => expect(openTabs()).toContain('conversation:inbox-dm'));
    // In IM, on screen as it was; the session beside it stays in Bots.
    await waitFor(() => expect([openTabs(), frontTab()]).toEqual([['conversation:inbox-dm'], 'conversation:inbox-dm']));
    await userEvent.setup().click(screen.getByTestId('topbar-scope-bots'));
    expect(openTabs()).toEqual(['chat:chat-1']);
    expect(ensureCalls).toEqual([]);
  });

  it('a Worker’s “Open in Bot” opens the bot’s page, not its DM', async () => {
    const { navigation } = await boot();
    const user = userEvent.setup();
    act(() => navigation.push(turnCompleted('worker-1')));
    await waitFor(() => expect(frontTab()).toBe('chat:worker-1'));
    const origin = await screen.findByTestId('worker-origin');
    await user.click(within(origin).getByRole('button', { name: 'Open in Bot' }));
    await waitFor(() => expect(frontTab()).toBe('bot:inbox'));
    expect(openTabs()).not.toContain('conversation:inbox-dm');
    await user.keyboard('{Meta>}[BracketLeft]{/Meta}');
    await waitFor(() => expect(frontTab()).toBe('chat:worker-1'));
  });
});

describe('which DM a bot-session notification opens', () => {
  const bots = [{ id: 'inbox', sessionId: 'inbox-session' }, { id: 'review', sessionId: 'review-session' }];
  const directory = [
    { channelId: 'build', kind: 'group' as const, members: [{ kind: 'bot', id: 'inbox' }] },
    { channelId: 'inbox-dm', kind: 'dm' as const, members: [{ kind: 'owner', id: 'me' }, { kind: 'bot', id: 'inbox' }] },
  ];
  const store = (loaded: boolean) => {
    let snapshot = { directory: loaded ? directory : [], directoryLoaded: loaded };
    const listeners = new Set<() => void>();
    return {
      getSnapshot: () => snapshot as never,
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      load() { snapshot = { directory, directoryLoaded: true }; for (const listener of listeners) listener(); },
    };
  };

  it('is the bot’s DM; not a group it is in; none for an ordinary session, a bot without a DM, or no conversations', async () => {
    const { notificationDmChannel } = await import('../src/conversations/notification-target.js');
    expect(notificationDmChannel('inbox-session', bots, store(true))).toBe('inbox-dm');
    expect(notificationDmChannel('review-session', bots, store(true))).toBeNull();
    expect(notificationDmChannel('chat-1', bots, store(true))).toBeNull();
    expect(notificationDmChannel('inbox-session', bots, null)).toBeNull();
    expect(notificationDmChannel('inbox-session', null, store(true))).toBeNull();
  });

  it('a cold start waits for the directory; a directory that never comes falls back to the session', async () => {
    const { notificationDmChannel } = await import('../src/conversations/notification-target.js');
    const cold = store(false);
    const pending = notificationDmChannel('inbox-session', bots, cold);
    expect(pending).toBeInstanceOf(Promise);
    cold.load();
    await expect(pending).resolves.toBe('inbox-dm');
    vi.useFakeTimers();
    try {
      const never = notificationDmChannel('inbox-session', bots, store(false)) as Promise<string | null>;
      vi.advanceTimersByTime(5_000);
      await expect(never).resolves.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('what the app does for its pages and its Host', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('gian.gettingStarted.hidden', '1');
  });
  afterEach(() => { delete (window as { gianDesktop?: unknown }).gianDesktop; clearScopeMemory(); });

  it('Open on the Slack Bridge page opens the conversation in its tab', async () => {
    await boot();
    const { result } = renderHook(() => useSlackBridgeApp());
    act(() => result.current.openConversation!('build'));
    await waitFor(() => expect(frontTab()).toBe('conversation:build'));
  });

  it('connects at once when the desktop app says that the new Host answers', async () => {
    const hostReady = new Set<() => void>();
    const { socket } = await boot({ hostReady });
    expect(hostReady.size).toBe(1);
    act(() => socket.close());
    expect(getMockWebSockets()).toHaveLength(1);
    act(() => hostReady.forEach(listener => listener()));
    expect(getMockWebSockets()).toHaveLength(2);
  });
});

// A browser window (no desktop app) shows the notification itself; the desktop app reads the item in its main process.
describe('clicking a notification the window showed itself', () => {
  const shown: Array<{ onclick: (() => void) | null }> = [];
  const original = globalThis.Notification;
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('gian.gettingStarted.hidden', '1');
    shown.length = 0;
    class Shown { static permission = 'granted'; onclick: (() => void) | null = null; close(): void {} constructor() { shown.push(this); } }
    vi.stubGlobal('Notification', Shown);
    vi.spyOn(window, 'focus').mockImplementation(() => undefined);
  });
  afterEach(() => { vi.unstubAllGlobals(); globalThis.Notification = original; delete (window as { gianDesktop?: unknown }).gianDesktop; clearScopeMemory(); });

  it.each([
    ['of a session', { session_id: 'chat-1', turn: 5, kind: 'approval', event: 'approval_needed', session_name: 'Plain chat',
      target: { type: 'session', session_id: 'chat-1', turn: 5, interaction_id: 'approval-1' } }, 'chat:chat-1'],
    ['that asks to confirm a Timer', { session_id: 'chat-1', kind: 'approval', event: 'schedule_confirmation', session_name: 'Plain chat',
      target: { type: 'schedule_confirmation', confirmation_id: 'confirm-1' } }, null],
  ])('marks exactly the item %s as read, once, and says nothing when it moved on', async (_name, message, opens) => {
    const { socket } = await boot();
    const posts: Array<[string, unknown]> = [];
    const answer = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST' && String(input).startsWith('/api/inbox')) {
        posts.push([String(input), JSON.parse(String(init.body))]);
        return json({ error: 'stale', message: 'The item moved on.' }, 409);
      }
      return answer(input, init);
    });
    act(() => socket.fakeMessage({ type: 'attention', id: 'gian:attention:1', timestamp: 1, title: 'Plain chat', body: '', provider: 'claude',
      inbox_ref: { id: 'item-1', generation: 4 }, ...message } as never));
    expect(shown).toHaveLength(1);
    expect(posts).toEqual([]);
    act(() => shown[0]!.onclick!());
    await waitFor(() => expect(frontTab()).toBe(opens));
    await act(async () => { await new Promise(done => { setTimeout(done, 50); }); });
    expect(posts).toEqual([['/api/inbox/item-1/read', { generation: 4 }]]);
    expect(screen.queryByText(/moved on/)).toBeNull();
  });
});
