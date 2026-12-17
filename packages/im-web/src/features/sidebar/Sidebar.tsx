import { useState } from 'react';
import { ChevronDown, ChevronRight, Home, LogOut, MessageSquare, Plus, Search, Settings, Shield, ShieldCheck, SunMoon } from 'lucide-react';
import type { ConversationSummary, CreateConversationRequest, CreateDMRequest, ConversationResponse, Member, MembersResponse } from '../../api/contract';
import { api, isMock } from '../../api/http';
import { Link } from '../../app/router';
import { applyTheme, type Theme } from '../../app/providers';
import { MemberAvatar } from '../../components/MemberAvatar';
import { isSecurityConversation, resolveDmLabel, resolveDmPeer } from '../conversation/dm';
import { useSession, hasCapability } from '../../stores/session';

export function Sidebar({ conversations, membersById, activeId, onCreated, onRefresh }: { conversations: ConversationSummary[]; membersById?: Record<string, Member>; activeId?: string; onCreated: (id: string) => void; onRefresh: () => void }) {
  const { session, logout } = useSession();
  const [channelsOpen, setChannelsOpen] = useState(true);
  const [dmsOpen, setDmsOpen] = useState(true);
  const [dialog, setDialog] = useState<'channel' | 'browse' | 'dm' | null>(null);
  const [name, setName] = useState('');
  const [topic, setTopic] = useState('');
  const [query, setQuery] = useState('');
  const [members, setMembers] = useState<MembersResponse['members']>([]);
  if (!session) return null;
  const channels = conversations.filter(item => item.kind === 'channel');
  const dms = conversations.filter(item => item.kind === 'dm');
  const row = (conversation: ConversationSummary) => {
    const security = isSecurityConversation(conversation);
    const peer = resolveDmPeer(conversation, session.member.id, membersById);
    const label = conversation.kind === 'channel' ? (conversation.name ?? '') : resolveDmLabel(conversation, session.member.id, membersById);
    return <Link key={conversation.id} to={`/${conversation.kind === 'channel' ? 'c' : 'dm'}/${conversation.id}`} className={`sidebar-row ${activeId === conversation.id ? 'active' : ''} ${conversation.unread_count ? 'unread' : ''}`}>{conversation.kind === 'channel' ? <span>#</span> : security ? <span className="avatar-wrap small"><span className="avatar small security-avatar" aria-hidden="true"><ShieldCheck size={14} /></span></span> : <MemberAvatar member={peer} fallbackName={label} size="sm" showPresence />}<span>{label}</span>{peer?.kind === 'bot' && <span className="tag">BOT</span>}{conversation.pending_ask_count > 0 && <i className="warn-dot" />}{(conversation.mention_count > 0 || conversation.unread_count > 0) && <b className={conversation.mention_count ? 'mention' : ''}>{conversation.mention_count || conversation.unread_count}</b>}</Link>;
  };
  const openMembers = async () => { setDialog('dm'); if (!isMock) { const response = await api<MembersResponse>('/members'); setMembers(response.members); } else setMembers(conversations.flatMap(item => item.members).filter((member, index, all) => all.findIndex(other => other.id === member.id) === index)); };
  const createChannel = async () => {
    const body: CreateConversationRequest = { name, topic: topic || null, member_ids: [session.member.id], discoverable: true };
    const response = isMock ? { conversation: { ...channels[0], id: `mock-${name}`, name, topic } } : await api<ConversationResponse>('/conversations', { method: 'POST', body: JSON.stringify(body) });
    setDialog(null); onCreated(response.conversation.id);
  };
  return <aside className="sidebar"><header className="company-header"><div className="brand-mark small">G</div><strong>{session.company.name}</strong><button aria-label="New direct message" onClick={() => void openMembers()}><Plus /></button></header><nav>{hasCapability(session, 'home') && <Link className="sidebar-row" to="/home"><Home size={16} />Home</Link>}{hasCapability(session, 'threads') && <Link className="sidebar-row" to="/threads"><MessageSquare size={16} />Threads</Link>}</nav><div className="sidebar-scroll"><section><header className="group-header"><button onClick={() => setChannelsOpen(!channelsOpen)}>{channelsOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}CHANNELS</button><button aria-label="Add channel" onClick={() => setDialog('channel')}><Plus size={16} /></button></header>{channelsOpen && channels.map(row)}<button className="subtle-action" onClick={() => setDialog('browse')}><Search size={14} />Browse channels</button></section><section><header className="group-header"><button onClick={() => setDmsOpen(!dmsOpen)}>{dmsOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}DIRECT MESSAGES</button><button aria-label="Start direct message" onClick={() => void openMembers()}><Plus size={16} /></button></header>{dmsOpen && dms.map(row)}</section></div><footer className="profile-dock"><MemberAvatar member={session.member} showPresence /><div><strong>{session.member.display_name}</strong><small>{session.role === 'owner' ? 'Owner' : 'Member'}</small></div><div className="profile-menu"><label title="Appearance"><SunMoon size={16} /><select aria-label="Appearance" defaultValue={localStorage.getItem('im.theme') ?? 'system'} onChange={event => applyTheme(event.target.value as Theme)}><option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option></select></label><Link to="/me" className="icon-button" aria-label="Profile"><Settings size={16} /></Link>{session.role === 'owner' && <Link to="/admin" className="icon-button" aria-label="Company Admin"><Shield size={16} /></Link>}<button aria-label="Sign out" onClick={() => void logout()}><LogOut size={16} /></button></div></footer>
    {dialog && <div className="modal-backdrop" onClick={() => setDialog(null)}><section className="modal" onClick={event => event.stopPropagation()}><button className="modal-close" onClick={() => setDialog(null)}>Close</button>{dialog === 'channel' && <><h2>Create channel</h2><label>Name<input value={name} onChange={event => setName(event.target.value.toLowerCase().replace(/\s/g, '-'))} /></label><label>Topic<input value={topic} onChange={event => setTopic(event.target.value)} /></label><button className="primary" onClick={() => void createChannel()} disabled={!name}>Create channel</button></>}{dialog === 'browse' && <><h2>Browse channels</h2>{channels.filter(item => item.discoverable).map(item => <button className="sidebar-row" key={item.id} onClick={() => onCreated(item.id)}>#{item.name}<small>{item.topic}</small></button>)}</>}{dialog === 'dm' && <><h2>Start a conversation</h2><input autoFocus placeholder="Search members" value={query} onChange={event => setQuery(event.target.value)} />{members.filter(member => member.id !== session.member.id && `${member.display_name} ${member.handle}`.toLowerCase().includes(query.toLowerCase())).map(member => <button className="sidebar-row" key={member.id} onClick={async () => { const body: CreateDMRequest = { peer_member_id: member.id }; const response = isMock ? { conversation: dms.find(item => item.members.some(item => item.id === member.id)) ?? dms[0]! } : await api<ConversationResponse>('/conversations/dm', { method: 'POST', body: JSON.stringify(body) }); setDialog(null); onCreated(response.conversation.id); onRefresh(); }}><MemberAvatar member={member} size="sm" showPresence /><span>{member.display_name}</span>{member.kind === 'bot' && <span className="tag">BOT</span>}</button>)}</>}</section></div>}
  </aside>;
}
