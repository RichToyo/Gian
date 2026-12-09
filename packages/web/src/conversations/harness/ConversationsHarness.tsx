/**
 * Screenshot harness for the 0.7.4 conversations (dev only,
 * `harness/im-conversations.html`; never imported by the app). It renders
 * the sidebar, a channel or DM, threads, Status › Tasks and a Worker's
 * read-only conversation over `conversationScene()` with no Host.
 *
 * URL: `?scene=channel|thread|dm|dmthread|tasks|worker|active|unread|needs|later|revoked|threads|collapsed
 *   &theme=warm|dark|light&width=wide|narrow`.
 *
 * Followed threads come from the contract fixture (`followedThreadsWithGroups`,
 * followed-threads-fixture.ts); a thread read in a conversation marks its
 * followed row read, as the Host would.
 *
 * The bots and sessions listed besides the fixture's members are sidebar
 * sample rows (web view types), not contract data.
 */
import { useEffect, useMemo, useState } from 'react';
import type { Session } from '@gian/shared';
import { AgentLogo } from '../../components/AgentLogo.js';
import type { BotView } from '../../bots/bots-client.js';
import { ConversationSidebar } from '../ConversationSidebar.js';
import { ConversationView, type RightPane } from '../ConversationView.js';
import { ConversationStore } from '../conversation-store.js';
import { fixtureConversations } from '../fixture-conversations.js';
import { FollowedThreadsStore, loadThreadsUnreadOnly, saveThreadsUnreadOnly } from '../followed-threads.js';
import { fixtureFollowedThreads } from '../followed-threads-fixture.js';
import { FollowedThreadsView } from '../FollowedThreadsView.js';
import { SECTIONS_COLLAPSED_KEY } from '../section-collapse.js';
import { buildSidebar, type SidebarFilter } from '../sidebar-model.js';
import { taskFromProjection } from '../tasks-model.js';
import { WorkerConversation } from '../WorkerConversation.js';
import { TasksSection } from '../TasksSection.js';
import { useSyncExternalStore } from 'react';
import '../../styles/conversations.css';

const params = new URLSearchParams(window.location.search);
const scene = params.get('scene') ?? 'channel';
// Screenshots start from a known fold; `collapsed` folds Channels and Sessions.
try { localStorage.setItem(SECTIONS_COLLAPSED_KEY, JSON.stringify(scene === 'collapsed' ? ['channels', 'repos'] : [])); } catch { /* harness only */ }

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
  ...(scene === 'later' ? [session('shipped', 'Ship the release notes', { status: 'done', later_at: '2026-12-08T10:00:00.000Z', workspace_id: 'gian', proxy_plugin_id: 'claude', agent_name: 'Claude Code' } as Partial<Session>)] : []),
];
const WORKSPACES = [{ id: 'acme', name: 'acme-web' }, { id: 'gian', name: 'gian-app' }];

const agentOf = (sessionId: string) => SESSIONS.find(item => item.id === sessionId)?.proxy_plugin_id ?? null;

type Selection = { kind: 'channel'; channelId: string } | { kind: 'worker'; sessionId: string } | { kind: 'threads' };

export function ConversationsHarness() {
  const adapter = useMemo(() => fixtureConversations(), []);
  const store = useMemo(() => new ConversationStore(adapter), [adapter]);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const followedSource = useMemo(() => fixtureFollowedThreads({ groups: true }), []);
  const followed = useMemo(() => new FollowedThreadsStore(followedSource), [followedSource]);
  const followedSnapshot = useSyncExternalStore(followed.subscribe, followed.getSnapshot);
  const [unreadOnly, setUnreadOnly] = useState(loadThreadsUnreadOnly);
  const initialFilter: SidebarFilter = scene === 'active' || scene === 'unread' || scene === 'needs' || scene === 'later' ? scene : 'all';
  const [filter, setFilter] = useState<SidebarFilter>(initialFilter);
  const dmScene = scene === 'dm' || scene === 'dmthread';
  const [selection, setSelection] = useState<Selection>(scene === 'worker' ? { kind: 'worker', sessionId: 'worker' }
    : scene === 'threads' ? { kind: 'threads' } : { kind: 'channel', channelId: dmScene ? 'inbox-dm' : 'build' });
  const [pane, setPane] = useState<RightPane>(scene === 'thread' || scene === 'dmthread' ? { kind: 'thread', rootId: 'question' }
    : scene === 'tasks' || scene === 'channel' || scene === 'worker' ? { kind: 'status' } : null);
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

  const workers = useMemo(() => [...snapshot.channels.values()].flatMap(state => state.tasks.flatMap(task => task.workers))
    .filter((worker, index, all) => all.findIndex(item => item.sessionId === worker.sessionId) === index), [snapshot]);
  const activeKey = selection.kind === 'worker' ? `worker:${selection.sessionId}` : selection.kind === 'threads' ? 'threads' : `channel:${selection.channelId}`;
  const model = useMemo(() => buildSidebar({ directory: snapshot.directory, bots: BOTS, sessions: SESSIONS, workspaces: WORKSPACES,
    workers, activeKey }), [snapshot.directory, workers, activeKey]);
  const looks = useMemo(() => new Map(BOTS.map(item => [item.id, { id: item.id, name: item.name, icon: item.icon ?? null, color: item.color ?? null }])), []);
  const tasks = [...snapshot.channels.values()].flatMap(state => state.tasks.map(task => taskFromProjection(task, { agentOf })))
    .filter((task, index, all) => all.findIndex(item => item.id === task.id) === index);
  const workerTask = selection.kind === 'worker' ? tasks.find(task => task.workers.some(worker => worker.sessionId === selection.sessionId)) ?? null : null;
  const worker = workerTask?.workers.find(item => selection.kind === 'worker' && item.sessionId === selection.sessionId) ?? null;

  return (
    <div className="hx-app" data-width={narrow ? 'narrow' : 'wide'}>
      <aside className="hx-side">
        <div className="hx-side-hd">Messages</div>
        <ConversationSidebar model={model} filter={filter} onFilter={setFilter} activeKey={activeKey}
                             initiallyOpen={['bot:inbox']}
                             threads={{ unread: followedSnapshot.unreadThreadCount, active: selection.kind === 'threads',
                               onOpen: () => { setSelection({ kind: 'threads' }); setPane(null); } }}
                             actions={{
                               openChannel: channelId => { setSelection({ kind: 'channel', channelId }); setPane(null); },
                               openBot: botId => {
                                 const dm = model.bots.find(row => row.bot.id === botId)?.dm;
                                 if (dm) setSelection({ kind: 'channel', channelId: dm.channelId });
                               },
                               openWorker: sessionId => setSelection({ kind: 'worker', sessionId }),
                               openSession: () => undefined,
                               addBot: () => undefined,
                               removeBot: () => undefined,
                               openBotSettings: () => undefined,
                               newSession: () => undefined,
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
        ) : selection.kind === 'channel' ? (
          <ConversationView key={selection.channelId} store={store} channelId={selection.channelId} bots={looks}
                            pane={pane} onPane={setPane} mode={narrow ? 'float' : 'side'}
                            onOpenWorker={sessionId => setSelection({ kind: 'worker', sessionId })}
                            onDecide={{ answer: () => undefined, retry: () => undefined, takesInputs: () => true }} agentOf={agentOf} />
        ) : (
          <div className="cv-view" data-pane={pane ? (narrow ? 'float' : 'side') : undefined}>
            <div className="cv-col">
              <WorkerConversation title={worker?.title ?? selection.sessionId} botName="Inbox" state={worker?.state ?? 'waiting'}
                                  agent={<AgentLogo proxy="codex" fallback="Codex" size={20} />}
                                  onOpenTask={() => setPane({ kind: 'status' })}
                                  onOpenOrigin={() => { setSelection({ kind: 'channel', channelId: workerTask?.origin?.channelId ?? 'build' }); setPane({ kind: 'thread', rootId: workerTask?.origin?.rootId ?? 'question' }); }}>
                <ol className="cv-activity cv-worker-lines">
                  {(workerTask?.activity ?? []).filter(line => line.workerSessionId === selection.sessionId).map(line => (
                    <li key={line.id}><span><b>{line.from.name}:</b> {line.text}</span></li>
                  ))}
                </ol>
              </WorkerConversation>
            </div>
            {pane?.kind === 'status' && (
              <aside className="cv-pane" data-mode={narrow ? 'float' : 'side'} aria-label="Status" data-testid="status-pane">
                <header className="cv-pane-hd"><b>Status</b><span className="cv-pane-sub">Inbox</span></header>
                <div className="cv-pane-body">
                  <TasksSection tasks={tasks} initiallyOpen={tasks.map(task => task.id)}
                                originLabel={() => '#Build · your message'}
                                actions={{ openOrigin: task => { setSelection({ kind: 'channel', channelId: task.origin?.channelId ?? 'build' }); setPane({ kind: 'thread', rootId: task.origin?.rootId ?? 'question' }); },
                                  openWorker: sessionId => setSelection({ kind: 'worker', sessionId }) }} />
                </div>
              </aside>
            )}
          </div>
        )}
      </main>
    </div>
  );
}
