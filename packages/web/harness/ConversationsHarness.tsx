/**
 * Screenshot harness for the 0.7.4 conversations (dev only,
 * `harness/im-conversations.html`; never imported by the app). It renders
 * the sidebar, a channel or DM, threads and Tasks over `conversationScene()`
 * with no Host.
 *
 * URL: `?scene=channel|thread|dm|dmthread|tasks|revoked|threads|collapsed
 *   &theme=warm|dark|light&width=wide|narrow`.
 *
 * Followed threads come from the contract fixture (`followedThreadsWithGroups`,
 * fixtures/followed-threads-fixture.ts); a thread read in a conversation marks its
 * followed row read, as the Host would.
 *
 * The bots and sessions listed besides the fixture's members are sidebar
 * sample rows (web view types), not contract data.
 */
import { useEffect, useMemo, useState } from 'react';
import type { Session } from '@gian/shared';
import type { BotView } from '../src/bots/bots-client.js';
import { ConversationSidebar } from '../src/conversations/ConversationSidebar.js';
import { ConversationView, type RightPane } from '../src/conversations/ConversationView.js';
import { ConversationStore } from '../src/conversations/conversation-store.js';
import { fixtureConversations } from './fixtures/fixture-conversations.js';
import { FollowedThreadsStore, loadThreadsUnreadOnly, saveThreadsUnreadOnly } from '../src/conversations/followed-threads.js';
import { fixtureFollowedThreads } from './fixtures/followed-threads-fixture.js';
import { FollowedThreadsView } from '../src/conversations/FollowedThreadsView.js';
import { SECTIONS_COLLAPSED_KEY } from '../src/conversations/section-collapse.js';
import { buildImSidebar } from '../src/conversations/im-sidebar-model.js';
import { useScreen } from '../src/workbench/on-screen.js';
import { useSyncExternalStore } from 'react';
import '../src/styles/conversations.css';

const params = new URLSearchParams(window.location.search);
const scene = params.get('scene') ?? 'channel';
// Screenshots start from a known fold; `collapsed` folds Channels and Sessions.
try { localStorage.setItem(SECTIONS_COLLAPSED_KEY, JSON.stringify(scene === 'collapsed' ? ['channels', 'dms'] : [])); } catch { /* harness only */ }

function bot(id: string, name: string, extra: Partial<BotView> = {}): BotView {
  return {
    id, name, instructions: '', agentId: 'agent-codex', modelId: null, effort: null, createdAt: 0, sessionId: `chat-${id}`,
    workspaceId: null, taskId: null, conversationError: null, homeWorkspaceId: null, pausedAt: null, deletedAt: null,
    activity: 'idle', unseenMessages: 0, activeWorkers: 0, openAsks: 0, openWorkItems: 0, ...extra,
  };
}

const BOTS: BotView[] = [
  bot('inbox', 'Inbox', { openAsks: 1 }),
  bot('review', 'Review', { activity: 'working' }),
  bot('release-captain', 'Release captain', { icon: 'rocket', color: 'plum' }),
];

function session(id: string, name: string, extra: Partial<Session>): Session {
  return {
    id, name, status: 'idle', archived: 0, type: 'chat', unread: 0, workspace_id: null, task_id: null,
    updated_at: '2026-12-08T09:00:00.000Z', created_at: '2026-12-08T08:00:00.000Z', ...extra,
  } as unknown as Session;
}

const SESSIONS: Session[] = [
  ...BOTS.map(item => session(item.sessionId!, item.name, { updated_at: '2026-12-08T09:30:00.000Z' })),
  session('worker', 'Check build', { status: 'pending', created_by_session_id: 'chat-inbox', proxy_plugin_id: 'codex', agent_name: 'Codex' } as Partial<Session>),
  session('cart', 'Refactor the cart store', { status: 'running', workspace_id: 'acme', proxy_plugin_id: 'codex', agent_name: 'Codex', updated_at: '2026-12-08T09:40:00.000Z' } as Partial<Session>),
  session('playwright', 'Upgrade Playwright', { status: 'done', unread: 1, workspace_id: 'acme', proxy_plugin_id: 'claude', agent_name: 'Claude Code', updated_at: '2026-12-08T08:40:00.000Z' } as Partial<Session>),
  session('dock', 'Dock badge count', { status: 'done', workspace_id: 'gian', proxy_plugin_id: 'kimi', agent_name: 'Kimi Code', updated_at: '2026-12-06T08:40:00.000Z' } as Partial<Session>),
];

const agentOf = (sessionId: string) => SESSIONS.find(item => item.id === sessionId)?.proxy_plugin_id ?? null;

type Selection = { kind: 'channel'; channelId: string } | { kind: 'threads' };

export function ConversationsHarness() {
  const adapter = useMemo(() => fixtureConversations(), []);
  const store = useMemo(() => new ConversationStore(adapter), [adapter]);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const followedSource = useMemo(() => fixtureFollowedThreads({ groups: true }), []);
  const followed = useMemo(() => new FollowedThreadsStore(followedSource), [followedSource]);
  const followedSnapshot = useSyncExternalStore(followed.subscribe, followed.getSnapshot);
  const [unreadOnly, setUnreadOnly] = useState(loadThreadsUnreadOnly);
  const dmScene = scene === 'dm' || scene === 'dmthread';
  const [selection, setSelection] = useState<Selection>(scene === 'threads' ? { kind: 'threads' } : { kind: 'channel', channelId: dmScene ? 'inbox-dm' : 'build' });
  const [pane, setPane] = useState<RightPane>(scene === 'thread' || scene === 'dmthread' ? { kind: 'thread', rootId: 'question' }
    : scene === 'tasks' || scene === 'channel' ? { kind: 'tasks' } : null);
  const narrow = params.get('width') === 'narrow';

  useEffect(() => {
    store.start();
    followed.start();
    void followed.load();
    // Reading a thread clears its followed row's unread replies (the Host's job).
    const unread = adapter.subscribe(raw => {
      const event = raw as { reason?: string; channelId?: string; rootId?: string };
      if (event.reason === 'attention' && event.channelId && event.rootId) followedSource.markRead(event.channelId, event.rootId);
    });
    void store.loadDirectory().then(() => Promise.all([store.loadTasks('build'), store.loadTasks('inbox-dm')])).then(() => {
      if (scene === 'revoked') adapter.emit(adapter.scenes[0]!.revoked);
    });
    return () => { unread(); store.stop(); followed.stop(); };
  }, [store, adapter, followed, followedSource]);

  const activeKey = selection.kind === 'threads' ? 'threads' : `channel:${selection.channelId}`;
  const { conversations: shown } = useScreen();
  const model = useMemo(() => buildImSidebar({ directory: snapshot.directory, bots: BOTS, shown }), [snapshot.directory, shown]);
  const looks = useMemo(() => new Map(BOTS.map(item => [item.id, { id: item.id, name: item.name, icon: item.icon ?? null, color: item.color ?? null }])), []);

  return (
    <div className="hx-app" data-width={narrow ? 'narrow' : 'wide'}>
      <aside className="hx-side">
        <div className="hx-side-hd">IM</div>
        <ConversationSidebar model={model} activeKey={activeKey}
                             threads={{ unread: followedSnapshot.unreadThreadCount, active: selection.kind === 'threads',
                               onOpen: () => { setSelection({ kind: 'threads' }); setPane(null); } }}
                             actions={{
                               openChannel: channelId => { setSelection({ kind: 'channel', channelId }); setPane(null); },
                               openBot: () => undefined,
                               startDm: () => undefined,
                             }} />
      </aside>
      <main className="hx-main">
        {selection.kind === 'threads' ? (
          <FollowedThreadsView threads={followedSnapshot.threads} loaded={followedSnapshot.loaded} error={followedSnapshot.error}
                               unreadOnly={unreadOnly} onUnreadOnly={next => { setUnreadOnly(next); saveThreadsUnreadOnly(next); }} bots={looks}
                               onOpen={thread => { setSelection({ kind: 'channel', channelId: thread.channelId }); setPane({ kind: 'thread', rootId: thread.root.id }); }}
                               unreadThreadCount={followedSnapshot.unreadThreadCount} pending={followedSnapshot.pending}
                               onUnfollow={thread => { void followed.unfollow(thread); }}
                               onRetry={thread => { void followed.retry(thread); }} />
        ) : (
          <ConversationView key={selection.channelId} store={store} channelId={selection.channelId} bots={looks}
                            pane={pane} onPane={setPane}
                            onOpenWorker={() => undefined}
                            onDecide={{ answer: () => undefined, retry: () => undefined, takesInputs: () => true }} agentOf={agentOf} />
        )}
      </main>
    </div>
  );
}
