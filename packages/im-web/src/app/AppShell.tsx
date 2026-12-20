import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import '../styles/tokens.css';
import '../styles/app.css';
import type { ConversationSummary, ConversationsResponse, Member, MembersResponse, WebEvent } from '../api/contract';
import { api, isMock } from '../api/http';
import fixture from '../mocks/fixtures/conversations.json';
import { useSession } from '../stores/session';
import { useRouter } from './router';
import { Sidebar } from '../features/sidebar/Sidebar';
import { ConversationView } from '../features/conversation/ConversationView';
import { HomeView } from '../features/home/HomeView';
import { ProfilePage } from '../features/profile/ProfilePage';
import { SessionExpiredModal } from '../features/auth/SessionExpiredModal';
import { connectRealtime, type ConnectionState } from '../realtime/connection';
import { ConnectionBanner } from '../components/ConnectionBanner';
import { MemberAvatar } from '../components/MemberAvatar';

const AdminApp = lazy(() => import('../admin'));

function mergeUpdatedMember(current: Member, updated: Member): Member {
  return {
    ...current,
    ...updated,
    metadata: updated.metadata !== undefined ? updated.metadata : current.metadata,
    presence: updated.presence !== undefined ? updated.presence : current.presence,
  };
}

function applyMemberUpdate(conversations: ConversationSummary[], updated: Member): ConversationSummary[] {
  return conversations.map(conv => {
    const hasMember = conv.members.some(m => m.id === updated.id);
    const hasPeer = conv.peer?.id === updated.id;
    if (!hasMember && !hasPeer) return conv;
    return {
      ...conv,
      members: hasMember ? conv.members.map(m => m.id === updated.id ? mergeUpdatedMember(m, updated) : m) : conv.members,
      peer: hasPeer && conv.peer ? mergeUpdatedMember(conv.peer, updated) : conv.peer,
    };
  });
}

function isConversationEvent(type: WebEvent['type']): boolean {
  return type === 'message.created'
    || type === 'message.updated'
    || type === 'reaction.updated'
    || type === 'read.updated'
    || type.startsWith('ask.');
}

function isThreadEvent(type: WebEvent['type']): boolean {
  return type === 'message.created'
    || type === 'message.updated'
    || type === 'reaction.updated';
}

function isSidebarEvent(type: WebEvent['type']): boolean {
  return isConversationEvent(type)
    || type === 'conversation.created'
    || type === 'conversation.updated'
    || type === 'member.updated';
}

export function AppShell() {
  const { session, refresh, markExpired } = useSession();
  const { path, navigate } = useRouter();
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [membersById, setMembersById] = useState<Record<string, Member>>({});
  const [connection, setConnection] = useState<ConnectionState>('reconnecting');
  const [conversationTicks, setConversationTicks] = useState<Record<string, number>>({});
  const [threadTicks, setThreadTicks] = useState<Record<string, number>>({});
  const [info, setInfo] = useState(false);
  const sessionId = session?.session_id;
  const sessionMemberId = session?.member.id;
  const sessionLatestSeqRef = useRef(session?.latest_seq ?? 0);
  sessionLatestSeqRef.current = session?.latest_seq ?? 0;
  const sessionMemberIdRef = useRef(session?.member.id);
  sessionMemberIdRef.current = session?.member.id;
  const mountedRef = useRef(true);
  const loadScheduledRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const load = useCallback(async () => {
    const response = isMock ? fixture as ConversationsResponse : await api<ConversationsResponse>('/conversations');
    if (mountedRef.current) setConversations(response.conversations);
  }, []);
  const scheduleLoad = useCallback(() => {
    if (loadScheduledRef.current) return;
    loadScheduledRef.current = true;
    queueMicrotask(() => {
      loadScheduledRef.current = false;
      if (mountedRef.current) void load().catch(() => undefined);
    });
  }, [load]);
  const loadMembers = useCallback(async () => {
    if (isMock || !sessionMemberId) return;
    try {
      const response = await api<MembersResponse>('/members');
      const next: Record<string, Member> = {};
      for (const member of response.members) next[member.id] = member;
      if (mountedRef.current) setMembersById(next);
    } catch {
      // Keep previously loaded members on transient errors.
    }
  }, [sessionMemberId]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { void loadMembers(); }, [loadMembers]);
  useEffect(() => sessionId ? connectRealtime(sessionLatestSeqRef.current, event => {
    if (event.conversation_id && isConversationEvent(event.type)) {
      const convId = event.conversation_id;
      setConversationTicks(prev => ({ ...prev, [convId]: (prev[convId] ?? 0) + 1 }));
      if (isThreadEvent(event.type)) {
        setThreadTicks(prev => ({ ...prev, [convId]: (prev[convId] ?? 0) + 1 }));
      }
    }
    if (event.type === 'member.updated') {
      const updated = (event.data as { member?: Member } | null)?.member;
      if (updated?.id) {
        setConversations(prev => applyMemberUpdate(prev, updated));
        setMembersById(prev => ({
          ...prev,
          [updated.id]: prev[updated.id] ? mergeUpdatedMember(prev[updated.id]!, updated) : updated,
        }));
        if (updated.id === sessionMemberIdRef.current) void refresh();
      }
      void loadMembers();
    }
    if (isSidebarEvent(event.type)) scheduleLoad();
  }, setConnection, markExpired) : undefined, [sessionId, scheduleLoad, loadMembers, refresh, markExpired]);
  useEffect(() => {
    if (path === '/' && conversations.length && matchMedia('(min-width: 768px)').matches) {
      const first = (conversations.find(item => item.kind === 'channel') ?? conversations[0])!;
      navigate(`/${first.kind === 'channel' ? 'c' : 'dm'}/${first.id}`, true);
    }
  }, [path, conversations, navigate]);
  const match = path.match(/^\/(c|dm)\/([^/]+)/);
  const active = conversations.find(item => item.id === match?.[2]);
  if (path.startsWith('/admin')) return session?.role === 'owner' ? <Suspense fallback={<div className="loading">Loading Company Admin...</div>}><AdminApp session={session} /></Suspense> : <HomeView />;
  if (path === '/me') return <ProfilePage />;
  if (path === '/home') return <HomeView />;
  if (path === '/threads') return <HomeView threads />;
  return <div className={`app-shell ${active ? 'has-conversation' : ''}`}><Sidebar conversations={conversations} membersById={membersById} activeId={active?.id} onCreated={id => { void load(); const item = conversations.find(item => item.id === id); navigate(`/${item?.kind === 'dm' ? 'dm' : 'c'}/${id}`); }} onRefresh={() => void load()} /><main className="main-pane"><ConnectionBanner state={connection} />{active && session ? <ConversationView key={active.id} conversation={active} membersById={membersById} onInfo={() => setInfo(!info)} realtimeTick={conversationTicks[active.id] ?? 0} threadRealtimeTick={threadTicks[active.id] ?? 0} /> : <div className="welcome"><h1>Welcome to {session?.company.name}</h1><p>Select a conversation to get started.</p></div>}</main>{info && active && <aside className="info-panel"><button onClick={() => setInfo(false)}>Close</button><h2>{active.name ?? 'Conversation details'}</h2><p>{active.topic}</p><h3>Members</h3>{active.members.map(member => <p className="info-member" key={member.id}><MemberAvatar member={member} size="sm" showPresence /><span>{member.display_name}</span><small>{member.presence ?? 'unknown'}</small></p>)}</aside>}<SessionExpiredModal /></div>;
}
