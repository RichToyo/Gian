import { useCallback, useEffect, useState, type JSX } from 'react';
import { ArrowLeft, Bot, Building2, Mail, ShieldCheck, Users } from 'lucide-react';
import type { SessionResponse } from '../api/contract';
import './admin.css';
import { MembersModule } from './Members';
import { InvitesModule } from './Invites';
import { ChannelsBotsModule } from './ChannelsBots';
import { AuditModule } from './Audit';
import { SettingsModule } from './Settings';

export interface AdminShellProps {
  session: SessionResponse;
}

type Section = 'members' | 'invites' | 'channels' | 'audit' | 'settings';
const sections = [
  { id: 'members' as const, label: 'Account & Devices', icon: Users },
  { id: 'invites' as const, label: 'Invites & Registration', icon: Mail },
  { id: 'channels' as const, label: 'Channels & Bots', icon: Bot },
  { id: 'audit' as const, label: 'Audit & Security', icon: ShieldCheck },
  { id: 'settings' as const, label: 'Settings', icon: Building2 },
];
const currentSection = (): Section => {
  const value = location.pathname.split('/')[3];
  return sections.some(section => section.id === value) ? value as Section : 'members';
};
const backToIm = () => {
  let target = '/im/';
  try { target = sessionStorage.getItem('im.lastRoute') || target; } catch { /* storage unavailable */ }
  if (!target.startsWith('/im/') || target.startsWith('/im/admin')) target = '/im/';
  location.assign(target);
};

export default function AdminApp({ session }: AdminShellProps): JSX.Element {
  const [section, setSection] = useState<Section>(currentSection);
  const [toast, setToast] = useState('');
  useEffect(() => {
    const update = () => setSection(currentSection());
    window.addEventListener('popstate', update);
    return () => window.removeEventListener('popstate', update);
  }, []);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(''), 3500);
    return () => clearTimeout(timer);
  }, [toast]);
  const notify = useCallback((message: string) => setToast(message), []);
  if (session.member.role !== 'owner') return <main className="admin-access-denied"><ShieldCheck size={36} /><h1>Access denied — Owner only</h1><p>Company administration is restricted to an active company Owner.</p><button className="admin-button primary" onClick={backToIm}><ArrowLeft size={16} /> Back to IM</button></main>;
  const navigate = (next: Section) => {
    history.pushState({}, '', `/im/admin/${next}`);
    setSection(next);
  };
  return <div className="admin-shell">
    <aside className="admin-sidebar"><button className="admin-back" onClick={backToIm}><ArrowLeft size={16} /> Back to IM</button><div className="admin-nav-label">Company Admin</div>
      <nav aria-label="Company administration">{sections.map(item => <button key={item.id} className={section === item.id ? 'active' : ''} aria-current={section === item.id ? 'page' : undefined} onClick={() => navigate(item.id)}><item.icon size={17} />{item.label}</button>)}</nav>
      <div className="admin-company">{session.company.logo_url ? <img src={session.company.logo_url} alt="" /> : <Building2 size={20} />}<span>{session.company.name}</span></div></aside>
    <main className="admin-main"><div className="admin-mobile-header"><button className="admin-back" onClick={backToIm}><ArrowLeft size={16} /> Back to IM</button><span>Company Admin</span></div>
      <nav className="admin-mobile-tabs" aria-label="Company administration">{sections.map(item => <button key={item.id} className={section === item.id ? 'active' : ''} onClick={() => navigate(item.id)}>{item.label}</button>)}</nav>
      <div className="admin-content">
        {section === 'members' && <MembersModule currentMemberId={session.member.id} notify={notify} />}
        {section === 'invites' && <InvitesModule notify={notify} />}
        {section === 'channels' && <ChannelsBotsModule notify={notify} />}
        {section === 'audit' && <AuditModule />}
        {section === 'settings' && <SettingsModule notify={notify} />}
      </div></main>
    {toast && <div className="admin-toast" role="status">{toast}</div>}
  </div>;
}
