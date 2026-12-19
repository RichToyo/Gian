/**
 * The company IM view (M1): sidebar (Home first, then Threads · Later ·
 * Drafts, Channels and one DMs section) and the main pane (Home, a
 * conversation, or the list views), plus the IM empty, disconnected and
 * Access ended views (R6-D10). Everything goes through the adapter hooks.
 *
 * Integration point: mount `<CompanyImView />` in the IM scope; pass
 * `onOpenUrl` / `onOpenPath` to route links into Panel 2 (Browser / Preview)
 * and `onOpenSettings` to open Settings › Company IM.
 */
import { useCallback, useEffect, useMemo, useState, type MouseEvent, type ReactNode } from 'react';
import {
  AtSign, Bookmark, ChevronDown, CircleAlert, Files, Hash, House, Lock, MessagesSquare, PenLine, Plus, Settings, SquarePen, Users, WifiOff,
} from 'lucide-react';
import {
  ACCESS_ENDED_MESSAGE, ACCESS_ENDED_TITLE, CONNECTION_LABEL, failureMessage, useImAction, useImConversations, useImHome, useImMembers,
  useCompanyImApi, useImDrafts, useImLater, useImStatus, type ImEnrolledStatus, type ImHomeItem, type ImMember,
} from '../index.js';
import { hostOf } from '../settings/copy.js';
import { ConversationPane } from './ConversationPane.js';
import { ImViewContext, type ImViewActions } from './context.js';
import { BrowseChannelsPane, DirectoryPane, NewChannelDialog } from './Directory.js';
import { ProfileCard } from './ProfileCard.js';
import { DraftsPane, LaterPane } from './Later.js';
import { ThreadDrawer } from './ThreadDrawer.js';
import { MessageBody, type LinkHandlers } from './MessageBody.js';
import { conversationTitle, dmPeer, isUnread, memberMap, timeLabel, type ImSelection } from './model.js';
import { HostBadge, ImToaster, MemberAvatar, imToast } from './parts.js';
import './company-im-view.css';

export interface CompanyImViewProps extends LinkHandlers {
  onOpenSettings?: () => void;
  initialSelection?: ImSelection;
  /** A local Bot's page in Bots & Sessions. */
  onOpenBot?: (member: ImMember) => void;
}

export function CompanyImView(props: CompanyImViewProps) {
  const status = useImStatus();
  const value = status.data;
  if (!value) {
    return (
      <div className="ima" data-testid="company-im-view" data-state={status.error ? 'error' : 'loading'}>
        {status.error && <StateView icon={<WifiOff />} title="Company IM isn’t reachable" body={failureMessage(status.error)}
                                    action={<button type="button" className="btn sm secondary" onClick={status.reload}>Try again</button>} />}
      </div>
    );
  }
  if (value.state !== 'enrolled') {
    return (
      <div className="ima" data-testid="company-im-view" data-state={value.state}>
        <StateView icon={<MessagesSquare />} title={value.state === 'disabled' ? 'Company IM isn’t available in this build' : 'Company IM isn’t set up'}
                   body="Local IM and your bots work as they are. Company IM connects this Mac to your company’s server, so you can talk with colleagues and their bots."
                   action={value.state === 'unenrolled' && props.onOpenSettings
                     ? <button type="button" className="btn sm primary" onClick={props.onOpenSettings}><Settings />Set up in Settings</button> : null} />
      </div>
    );
  }
  if (value.connectionState === 'auth_failed') {
    return (
      <div className="ima" data-testid="company-im-view" data-state="access-ended">
        <StateView tone="fail" icon={<CircleAlert />} title={ACCESS_ENDED_TITLE} body={ACCESS_ENDED_MESSAGE}
                   action={props.onOpenSettings ? <button type="button" className="btn sm secondary" onClick={props.onOpenSettings}>Open Settings › Company IM</button> : null} />
      </div>
    );
  }
  return <EnrolledIm status={value} {...props} />;
}

function StateView({ icon, title, body, action, tone }: { icon: ReactNode; title: string; body: string; action?: ReactNode; tone?: 'fail' }) {
  return (
    <div className="ima-state" data-tone={tone} data-testid="im-state">
      <span className="ima-state-ic" aria-hidden>{icon}</span>
      <h2>{title}</h2>
      <p>{body}</p>
      {action}
    </div>
  );
}

function EnrolledIm({ status, onOpenSettings, initialSelection, onOpenBot, ...links }: CompanyImViewProps & { status: ImEnrolledStatus }) {
  const api = useCompanyImApi();
  const me = status.member.id;
  const conversations = useImConversations();
  const members = useImMembers();
  const home = useImHome();
  const laterList = useImLater(api.supports('later'));
  const draftList = useImDrafts(api.supports('drafts'));
  const laterCount = (laterList.data ?? []).filter(i => !i.done).length;
  const hasDraft = (id: string) => (draftList.data ?? []).some(d => d.conversation_id === id && d.root_id === null);
  const byId = useMemo(() => memberMap(members.data?.members), [members.data]);
  const [selection, setSelectionRaw] = useState<ImSelection>(initialSelection ?? { kind: 'home' });
  const [thread, setThread] = useState<{ conversationId: string; rootId: string } | null>(null);
  const [profile, setProfile] = useState<{ member: ImMember; at: { x: number; y: number } | null } | null>(null);
  const [newChannel, setNewChannel] = useState(false);
  const setSelection = useCallback((next: ImSelection) => {
    setSelectionRaw(next);
    setThread(current => current && next.kind === 'conversation' && next.id === current.conversationId ? current : null);
  }, []);
  const onNewChannel = api.supports('createChannel') ? () => setNewChannel(true) : undefined;
  const onNewMessage = () => setSelection({ kind: 'directory' });
  const actions: ImViewActions = useMemo(() => ({
    me,
    openProfile: (member: ImMember, event?: MouseEvent) => setProfile({ member, at: event ? { x: event.clientX, y: event.clientY } : null }),
    openThread: (conversationId: string, rootId: string) => {
      setSelectionRaw(current => current.kind === 'conversation' && current.id === conversationId ? current : { kind: 'conversation', id: conversationId });
      setThread({ conversationId, rootId });
    },
    openConversation: (id: string) => setSelection({ kind: 'conversation', id }),
    messageMember: (member: ImMember) => {
      setProfile(null);
      void api.openDm(member.id).then(result => {
        if (result.ok) setSelection({ kind: 'conversation', id: result.value.id });
        else imToast(failureMessage(result.error));
      });
    },
    openBot: onOpenBot,
  }), [api, me, onOpenBot, setSelection]);
  const disconnected = status.connectionState === 'disconnected';
  const reconnect = useImAction(api => api.reconnect());
  const rows = conversations.data?.conversations ?? [];
  const homeOpen = (home.data ?? []).filter(item => !item.done);
  const mentionCount = (id: string) => homeOpen.filter(item => item.conversation_id === id && item.kind === 'mention').length;

  // A room that disappears (left, removed) falls back to Home.
  useEffect(() => {
    if (selection.kind === 'conversation' && conversations.data && !rows.some(r => r.conversation.id === selection.id)) setSelection({ kind: 'home' });
  }, [conversations.data]); // eslint-disable-line react-hooks/exhaustive-deps

  const channels = rows.filter(r => r.conversation.kind === 'channel').sort((a, b) => (a.conversation.name ?? '').localeCompare(b.conversation.name ?? ''));
  const dms = rows.filter(r => r.conversation.kind === 'dm');
  const empty = conversations.data && rows.length === 0;

  return (
    <ImViewContext.Provider value={actions}>
    <div className="ima" data-testid="company-im-view" data-state={disconnected ? 'disconnected' : 'enrolled'}>
      <aside className="ima-side" aria-label="Company IM">
        <div className="ima-side-head">
          <b>IM</b>
          <span className="ima-company" title={status.server_url}>{hostOf(status.server_url)}</span>
          <span className="fill" />
          <button type="button" className="ima-ibtn" aria-label="New message" title="New message" onClick={onNewMessage} data-testid="im-new-message"><SquarePen /></button>
        </div>
        <nav className="ima-nav">
          <NavRow icon={<House />} label="Home" active={selection.kind === 'home'} count={homeOpen.length} onClick={() => setSelection({ kind: 'home' })} testId="im-nav-home" />
          <NavRow icon={<MessagesSquare />} label="Threads" active={selection.kind === 'threads'} onClick={() => setSelection({ kind: 'threads' })} testId="im-nav-threads"
                  count={homeOpen.filter(i => i.kind === 'thread_reply').length} />
          <NavRow icon={<Bookmark />} label="Later" active={selection.kind === 'later'} onClick={() => setSelection({ kind: 'later' })} testId="im-nav-later" count={laterCount} />
          <NavRow icon={<Files />} label="Drafts" active={selection.kind === 'drafts'} onClick={() => setSelection({ kind: 'drafts' })} testId="im-nav-drafts" count={draftList.data?.length} />
          <NavRow icon={<Users />} label="Directory" active={selection.kind === 'directory'} onClick={() => setSelection({ kind: 'directory' })} testId="im-nav-directory" />
        </nav>
        <Section title="Channels" testId="im-section-channels" onAdd={onNewChannel} addLabel="New channel">
          {channels.map(({ conversation, last_message, read_cursor }) => {
            const unread = isUnread({ conversation, last_message, read_cursor }, me);
            const mentions = mentionCount(conversation.id);
            return (
              <ConvRow key={conversation.id} active={selection.kind === 'conversation' && selection.id === conversation.id}
                       onClick={() => setSelection({ kind: 'conversation', id: conversation.id })} unread={unread} testId={`im-row-${conversation.id}`}
                       lead={<Hash className="ima-hash" aria-hidden />} label={conversation.name ?? ''}
                       tail={mentions > 0 ? <span className="ima-pill mention">@{mentions}</span> : unread ? <span className="ima-dot" aria-label="Unread" />
                         : hasDraft(conversation.id) ? <PenLine className="ima-draft-ic" aria-label="Draft" /> : null} />
            );
          })}
          {api.supports('browseChannels') && (
            <button type="button" className={`ima-row subtle${selection.kind === 'browse' ? ' on' : ''}`} onClick={() => setSelection({ kind: 'browse' })} data-testid="im-browse-channels">
              <span className="ima-row-lead"><Plus aria-hidden /></span><span className="ima-row-label">Browse channels</span>
            </button>
          )}
        </Section>
        <Section title="DMs" testId="im-section-dms" onAdd={onNewMessage} addLabel="New message">
          {dms.map(({ conversation, last_message, read_cursor }) => {
            const peer = dmPeer(conversation, me, byId);
            const unread = isUnread({ conversation, last_message, read_cursor }, me);
            return (
              <ConvRow key={conversation.id} active={selection.kind === 'conversation' && selection.id === conversation.id}
                       onClick={() => setSelection({ kind: 'conversation', id: conversation.id })} unread={unread} testId={`im-row-${conversation.id}`}
                       dim={peer?.status === 'offboarded'}
                       lead={<MemberAvatar member={peer} size={20} />} label={peer?.display_name ?? 'Direct message'}
                       badge={peer ? <HostBadge member={peer} offline={disconnected} /> : null}
                       tail={unread ? <span className="ima-dot" aria-label="Unread" /> : hasDraft(conversation.id) ? <PenLine className="ima-draft-ic" aria-label="Draft" /> : null} />
            );
          })}
        </Section>
      </aside>
      <main className="ima-main">
        {disconnected && (
          <div className="ima-banner" role="status" data-testid="im-disconnected">
            <WifiOff aria-hidden />
            <span><b>{CONNECTION_LABEL.disconnected}.</b> You’re seeing what this Mac already has. New company messages arrive after it reconnects; sending waits until then.</span>
            <button type="button" className="btn sm primary" disabled={reconnect.pending} onClick={() => void reconnect.call()} data-testid="im-reconnect">
              {reconnect.pending ? 'Reconnecting…' : 'Reconnect'}
            </button>
            {onOpenSettings && <button type="button" className="btn sm secondary" onClick={onOpenSettings}>Settings</button>}
          </div>
        )}
        {conversations.error && !conversations.data ? (
          <StateView icon={<WifiOff />} title="Couldn’t load company conversations" body={failureMessage(conversations.error)}
                     action={<button type="button" className="btn sm secondary" onClick={conversations.reload}>Try again</button>} />
        ) : empty && ['home', 'threads'].includes(selection.kind) ? (
          <StateView icon={<MessagesSquare />} title="No company conversations yet"
                     body={`You’re on ${hostOf(status.server_url)} as @${status.member.handle}. When a colleague adds you to a channel or sends you a message, it shows up here.`}
                     action={(onNewChannel || onNewMessage) ? <span className="ima-state-acts">
                       {onNewMessage && <button type="button" className="btn sm primary" onClick={onNewMessage}>New message</button>}
                       {onNewChannel && <button type="button" className="btn sm secondary" onClick={onNewChannel}>New channel</button>}
                     </span> : null} />
        ) : selection.kind === 'conversation' ? (
          <div className="ima-split">
            <ConversationPane key={selection.id} conversationId={selection.id} members={byId} disconnected={disconnected}
                              links={links} threadOpen={thread?.conversationId === selection.id ? thread.rootId : null} />
            {thread && thread.conversationId === selection.id && (
              <ThreadDrawer key={thread.rootId} conversationId={thread.conversationId} rootId={thread.rootId} members={byId}
                            disconnected={disconnected} links={links} onClose={() => setThread(null)} />
            )}
          </div>
        ) : selection.kind === 'directory' ? (
          <DirectoryPane members={members.data?.members ?? []} />
        ) : selection.kind === 'browse' ? (
          <BrowseChannelsPane />
        ) : selection.kind === 'home' || selection.kind === 'threads' ? (
          <HomePane items={selection.kind === 'home' ? home.data ?? [] : (home.data ?? []).filter(i => i.kind === 'thread_reply')}
                    threadsOnly={selection.kind === 'threads'} loading={home.loading && !home.data} error={home.error?.code === 'UNSUPPORTED' ? 'unsupported' : home.error ? failureMessage(home.error) : null}
                    members={byId} titles={new Map(rows.map(r => [r.conversation.id, conversationTitle(r.conversation, me, byId)]))}
                    kinds={new Map(rows.map(r => [r.conversation.id, r.conversation.kind]))}
                    onOpen={id => setSelection({ kind: 'conversation', id })} links={links} onOpenMember={actions.openProfile} />
        ) : selection.kind === 'later' && api.supports('later') ? (
          <LaterPane members={byId} />
        ) : selection.kind === 'drafts' && api.supports('drafts') ? (
          <DraftsPane members={byId} onResume={(cid, root) => { if (root) actions.openThread(cid, root); else setSelection({ kind: 'conversation', id: cid }); }} />
        ) : (
          <ListPlaceholder kind={selection.kind as 'later' | 'drafts'} />
        )}
      </main>
      {profile && (
        <ProfileCard member={profile.member} me={me} at={profile.at} onClose={() => setProfile(null)}
                     onMessage={() => actions.messageMember(profile.member)}
                     onOpenBot={onOpenBot ? () => { onOpenBot(profile.member); setProfile(null); } : undefined} />
      )}
      {newChannel && (
        <NewChannelDialog members={members.data?.members ?? []} onClose={() => setNewChannel(false)}
                          onCreated={id => { setNewChannel(false); setSelection({ kind: 'conversation', id }); }} />
      )}
      <ImToaster />
    </div>
    </ImViewContext.Provider>
  );
}

function NavRow({ icon, label, active, count, onClick, testId }: { icon: ReactNode; label: string; active: boolean; count?: number; onClick: () => void; testId: string }) {
  return (
    <button type="button" className={`ima-navrow${active ? ' on' : ''}`} aria-current={active ? 'page' : undefined} onClick={onClick} data-testid={testId}>
      <span className="ima-navic" aria-hidden>{icon}</span><span className="ima-navlabel">{label}</span>
      {count ? <span className="ima-count">{count}</span> : null}
    </button>
  );
}

function Section({ title, children, onAdd, addLabel, testId }: { title: string; children: ReactNode; onAdd?: () => void; addLabel: string; testId: string }) {
  const [open, setOpen] = useState(true);
  return (
    <section className="ima-sec" data-testid={testId}>
      <div className="ima-sec-head">
        <button type="button" className="ima-sec-toggle" aria-expanded={open} onClick={() => setOpen(v => !v)}>
          <ChevronDown className={open ? '' : 'closed'} aria-hidden />{title}
        </button>
        {onAdd && <button type="button" className="ima-ibtn" aria-label={addLabel} title={addLabel} onClick={onAdd} data-testid={`${testId}-add`}><Plus /></button>}
      </div>
      {open && <div className="ima-sec-body">{children}</div>}
    </section>
  );
}

function ConvRow({ lead, label, badge, tail, unread, active, dim, onClick, testId }: {
  lead: ReactNode; label: string; badge?: ReactNode; tail?: ReactNode; unread: boolean; active: boolean; dim?: boolean; onClick: () => void; testId: string;
}) {
  return (
    <button type="button" className={`ima-row${active ? ' on' : ''}${unread ? ' unread' : ''}${dim ? ' dim' : ''}`} onClick={onClick}
            aria-current={active ? 'page' : undefined} data-testid={testId}>
      <span className="ima-row-lead">{lead}</span><span className="ima-row-label">{label}</span>{badge}<span className="fill" />{tail}
    </button>
  );
}

const HOME_GROUPS: Array<{ kind: ImHomeItem['kind']; title: string; icon: ReactNode }> = [
  { kind: 'needs_you', title: 'Needs you', icon: <CircleAlert /> },
  { kind: 'mention', title: 'Mentions', icon: <AtSign /> },
  { kind: 'thread_reply', title: 'Thread replies', icon: <MessagesSquare /> },
];

function HomePane({ items, threadsOnly, loading, error, members, titles, kinds, onOpen, links, onOpenMember }: {
  items: ImHomeItem[]; threadsOnly: boolean; loading: boolean; error: string | null; members: Map<string, ImMember>;
  titles: Map<string, string>; kinds: Map<string, 'channel' | 'dm'>; onOpen: (id: string) => void; links: LinkHandlers;
  onOpenMember: (member: ImMember) => void;
}) {
  const done = useImAction((api, id: string) => api.setHomeDone(id, true));
  const open = items.filter(item => !item.done);
  const all = [...members.values()];
  return (
    <div className="ima-pane" data-testid={threadsOnly ? 'im-threads' : 'im-home'}>
      <header className="ima-head">
        {threadsOnly ? <MessagesSquare aria-hidden /> : <House aria-hidden />}
        <h1>{threadsOnly ? 'Threads' : 'Home'}</h1>
        <span className="ima-head-sub">{threadsOnly ? 'Replies in threads you’re in' : 'What needs you, mentions and thread replies'}</span>
      </header>
      <div className="ima-scroll">
        <div className="ima-home">
          {error === 'unsupported' ? <p className="ima-muted">Home isn’t available from the Host yet.</p>
            : error ? <p className="ima-muted">{error}</p>
            : loading ? <p className="ima-muted">Loading…</p>
            : open.length === 0 ? <p className="ima-muted" data-testid="im-home-empty">You’re all caught up.</p>
            : HOME_GROUPS.map(group => {
              const list = open.filter(item => item.kind === group.kind);
              if (!list.length) return null;
              return (
                <section key={group.kind} className="ima-hgroup">
                  {!threadsOnly && <div className="ima-hgroup-k">{group.icon}{group.title}<span className="ima-count soft">{list.length}</span></div>}
                  {list.map(item => {
                    const sender = members.get(item.message.sender_member_id);
                    const where = titles.get(item.conversation_id) ?? 'a conversation';
                    const channel = kinds.get(item.conversation_id) === 'channel';
                    return (
                      <article key={item.id} className="ima-hitem" data-testid="im-home-item">
                        <MemberAvatar member={sender} size={32} />
                        <div className="ima-hitem-b">
                          <div className="ima-hitem-src">{item.message.root_id ? <MessagesSquare aria-hidden /> : <Hash aria-hidden />}
                            {item.message.root_id ? `Thread in ${channel ? '#' : ''}${where}` : where}</div>
                          <div className="ima-msg-meta"><b>{sender?.display_name ?? 'Someone'}</b>{sender && <HostBadge member={sender} />}<span className="ima-time">{timeLabel(item.message.created_at)}</span></div>
                          <MessageBody body={item.message.body} members={all} links={{ ...links, onOpenMember }} />
                        </div>
                        <div className="ima-hitem-acts">
                          <button type="button" className="btn sm secondary" onClick={() => onOpen(item.conversation_id)}>Open</button>
                          <button type="button" className="btn sm ghost" disabled={done.pending} onClick={() => void done.call(item.id)} data-testid="im-home-done">Done</button>
                        </div>
                      </article>
                    );
                  })}
                </section>
              );
            })}
        </div>
      </div>
    </div>
  );
}

function ListPlaceholder({ kind }: { kind: 'later' | 'drafts' }) {
  return (
    <div className="ima-pane" data-testid={`im-${kind}`}>
      <header className="ima-head">{kind === 'later' ? <Bookmark aria-hidden /> : <PenLine aria-hidden />}<h1>{kind === 'later' ? 'Later' : 'Drafts'}</h1></header>
      <StateView icon={kind === 'later' ? <Bookmark /> : <Lock />} title={kind === 'later' ? 'Nothing saved for later' : 'No drafts'}
                 body={kind === 'later' ? 'Save a message from its hover bar to come back to it here.' : 'Unsent messages show up here while you type.'} />
    </div>
  );
}
