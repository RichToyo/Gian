import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import type { SessionResponse } from '../api/contract';
import { applyTheme, type Theme } from '../app/providers';
import { useRouter } from '../app/router';
import { useSession } from '../stores/session';
import { adminApi, errorMessage } from './api';
import { ConsoleContext, useConsole, type ConsoleValue } from './context';
import { ApnsDialog, ChangePasswordDialog, CreateInviteDialog, InviteReadyDialog, RecoveryDialog } from './dialogs';
import { confirmName, confirmsById, conversationName, duration, hostState, initials, isZombie, needsAttention, plural } from './model';
import { Palette } from './Palette';
import { AccountSection } from './sections/Account';
import { BotsSection } from './sections/Bots';
import { ChannelsSection } from './sections/Channels';
import { HostsSection } from './sections/Hosts';
import { OverviewSection } from './sections/Overview';
import { Av } from './sections/shared';
import type { AdminBot, AdminDevice, CreateInviteResponse } from './types';
import { ConfirmDialog, Icon, useResource, type ConfirmRequest } from './ui';
import './styles/console.css';

export interface AdminShellProps { session: SessionResponse }

export const SECTIONS = [
  { id: 'overview', label: 'Overview', short: 'Home', icon: 'layout-dashboard' },
  { id: 'hosts', label: 'Hosts & Enrollment', short: 'Hosts', icon: 'laptop' },
  { id: 'bots', label: 'Bot Employees', short: 'Bots', icon: 'bot' },
  { id: 'channels', label: 'Channels & Storage', short: 'Channels', icon: 'hash' },
  { id: 'account', label: 'Account & Security', short: 'Account', icon: 'shield' },
] as const;
export type SectionId = typeof SECTIONS[number]['id'];
const STATUS_POLL_MS = 15000;

const sectionOf = (path: string): SectionId => {
  const value = path.split('/')[2];
  return SECTIONS.some(section => section.id === value) ? value as SectionId : 'overview';
};
const resolvedTheme = (): 'light' | 'dark' => document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';

type Dialog =
  | { kind: 'confirm'; request: ConfirmRequest }
  | { kind: 'invite' }
  | { kind: 'invite-ready'; result: CreateInviteResponse }
  | { kind: 'apns' }
  | { kind: 'password' }
  | { kind: 'recovery' };

export default function AdminApp({ session }: AdminShellProps): JSX.Element {
  const { logout } = useSession();
  if (session.role !== 'owner' || session.member.role === 'member') {
    return <main className="auth"><div className="auth-card" role="alert">
      <span className="mark" aria-hidden="true">{initials(session.company.name)}</span>
      <h1>Owner access only</h1>
      <p>The Gian-IM Admin Console is only for the company Owner. You are signed in as {session.member.display_name}.</p>
      <button type="button" className="btn primary wide" onClick={() => void logout()}><Icon name="log-out" size="sm" />Sign out</button>
    </div></main>;
  }
  return <Console session={session} />;
}

function Console({ session }: AdminShellProps) {
  const { path, navigate } = useRouter();
  const { logout } = useSession();
  const ownerId = session.member.id;
  const section = sectionOf(path);
  const [highlight, setHighlight] = useState<string | null>(() => location.hash.slice(1) || null);
  const [toast, setToast] = useState('');
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [palette, setPalette] = useState(false);
  const [themeChoice, setThemeChoice] = useState<Theme>(() => (localStorage.getItem('im.theme') as Theme) ?? 'system');
  const [theme, setResolved] = useState(resolvedTheme);
  const sheet = useRef<HTMLElement>(null);

  const statusRes = useResource(() => adminApi.status(), []);
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const devices = useResource(() => adminApi.devices(ownerId), [ownerId]);
  const bots = useResource(() => adminApi.bots(), []);
  const conversations = useResource(() => adminApi.conversations(), []);
  const storage = useResource(() => adminApi.storage(), []);
  const backups = useResource(() => adminApi.backups(), []);
  const apns = useResource(() => adminApi.apns(), []);
  const settings = useResource(() => adminApi.settings(), []);
  const invites = useResource(() => adminApi.invites(), []);

  useEffect(() => { if (statusRes.res.state !== 'loading') setCheckedAt(Date.now()); }, [statusRes.res]);
  useEffect(() => {
    if (statusRes.res.state === 'missing') return;
    const timer = setInterval(() => { if (document.visibilityState !== 'hidden') void statusRes.reload(); }, STATUS_POLL_MS);
    return () => clearInterval(timer);
  }, [statusRes.reload, statusRes.res.state]);

  useEffect(() => { if (path === '/admin' || !path.startsWith('/admin/')) navigate('/admin/overview', true); }, [path, navigate]);
  useEffect(() => { sheet.current?.scrollTo?.({ top: 0 }); }, [section]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(''), 4000);
    return () => clearTimeout(timer);
  }, [toast]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPalette(open => !open);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => {
    const media = window.matchMedia?.('(prefers-color-scheme: dark)') as MediaQueryList | undefined;
    const update = () => setResolved(resolvedTheme());
    media?.addEventListener?.('change', update);
    return () => media?.removeEventListener?.('change', update);
  }, []);

  const go = useCallback((to: string) => {
    const [target, hash] = to.split('#');
    setHighlight(hash || null);
    navigate(`${target}${hash ? `#${hash}` : ''}`);
  }, [navigate]);
  const notify = useCallback((message: string) => setToast(message), []);
  const confirm = useCallback((request: ConfirmRequest) => setDialog({ kind: 'confirm', request }), []);
  const setTheme = useCallback((next: Theme) => { applyTheme(next); setThemeChoice(next); setResolved(resolvedTheme()); }, []);

  const unenroll = useCallback((device: AdminDevice) => {
    const hosted = (bots.res.data ?? []).filter(bot => bot.host_device_id === device.id && bot.member.status !== 'offboarded');
    confirm({
      title: `Unenroll ${device.label}?`, icon: 'unplug', confirmLabel: 'Unenroll device',
      body: 'The device’s credentials are revoked right away. It can only come back with a new enrollment code.',
      consequences: [
        { icon: 'wifi-off', text: 'Its WebSocket is closed and it can’t sign requests' },
        { icon: 'bot', text: hosted.length ? <>{plural(hosted.length, 'bot')} go{hosted.length === 1 ? 'es' : ''} offline for good: <b>{hosted.map(bot => bot.member.display_name).join(', ')}</b></> : 'No bots run on it' },
        { icon: 'message-square', text: 'Messages it sent stay in history' },
      ],
      onConfirm: async () => {
        await adminApi.unenrollDevice(device.id);
        notify(`${device.label} was unenrolled`);
        void devices.reload(); void bots.reload(); void statusRes.reload();
      },
    });
  }, [bots.res.data, confirm, notify, devices, bots, statusRes]);

  const offboard = useCallback((bot: AdminBot) => {
    confirm({
      title: `Offboard ${bot.member.display_name}?`, icon: 'user-minus', confirmLabel: 'Offboard bot', totp: true,
      confirmText: bot.member.handle, confirmTextLabel: `Type ${bot.member.handle} to confirm`,
      body: `@${bot.member.handle} is retired from ${session.company.name}.${bot.host_label ? ` Its Host is ${bot.host_label}.` : ''}`,
      consequences: [
        { icon: 'user-minus', text: 'Status becomes offboarded and it leaves all channels' },
        { icon: 'lock', text: 'Its sessions are revoked' },
        { icon: 'message-square', text: 'Its DMs and messages stay readable' },
      ],
      onConfirm: async ({ totp, text }) => {
        await adminApi.offboard(bot.member.id, { totp_code: totp, confirm_handle: text });
        notify(`${bot.member.display_name} was offboarded`);
        void bots.reload(); void conversations.reload();
      },
    });
  }, [confirm, notify, bots, conversations, session.company.name]);

  const value: ConsoleValue = useMemo(() => ({
    session, ownerId, section, highlight,
    status: { ...statusRes, checkedAt },
    devices, bots, conversations, storage, backups, apns, settings, invites,
    go, notify, confirm, openPalette: () => setPalette(true), theme, setTheme, themeChoice,
    actions: {
      newInvite: () => setDialog({ kind: 'invite' }),
      unenroll, offboard,
      backupNow: async () => {
        try { await adminApi.createBackup(); notify('Backup started'); }
        catch (error) { notify(errorMessage(error)); }
        void backups.reload();
      },
      testPush: async () => {
        const phone = (devices.res.data ?? []).find(device => device.platform === 'ios' && !device.revoked_at);
        try {
          const result = await adminApi.testPush(phone ? { device_id: phone.id } : {});
          notify(result.ok ? `Test push sent${phone ? ` to ${phone.label}` : ''}` : `Test push failed: ${result.detail || 'no detail'}`);
        } catch (error) { notify(errorMessage(error)); }
        void apns.reload();
      },
      editApns: () => setDialog({ kind: 'apns' }),
      deleteConversation: conversation => {
        const isDm = conversation.kind === 'dm';
        const name = isDm ? conversationName(conversation, ownerId) : (conversation.name ?? '');
        // DELETE A/channels/{id} wants confirm_name = the name, or the
        // conversation id when it has no name (every DM).
        const expected = confirmName(conversation);
        const byId = confirmsById(conversation);
        confirm({
          title: `Delete ${isDm ? `DM with ${name}` : name ? `#${name}` : 'this channel'}?`, icon: 'trash-2', confirmLabel: 'Delete for everyone', totp: true,
          confirmText: expected, confirmTextCopy: byId,
          confirmTextLabel: byId ? 'This conversation has no name. Type its ID to confirm' : `Type ${expected} to confirm`,
          body: 'This permanently deletes the conversation, its messages and its attachments for every member. It can’t be undone.',
          consequences: [
            { icon: 'message-square', text: `${conversation.message_count !== undefined ? plural(conversation.message_count, 'message') : 'All messages'} are deleted` },
            { icon: 'hard-drive', text: 'Its attachments are removed from disk' },
          ],
          onConfirm: async ({ totp, text }) => {
            await adminApi.deleteConversation(conversation.id, { confirm_name: text, totp_code: totp });
            notify(`${isDm ? 'DM' : name ? `#${name}` : 'Channel'} was deleted`);
            void conversations.reload(); void storage.reload();
          },
        });
      },
      changePassword: () => setDialog({ kind: 'password' }),
      regenerateRecovery: () => setDialog({ kind: 'recovery' }),
      signOutAll: () => confirm({
        title: 'Sign out all Web sessions?', icon: 'log-out', confirmLabel: 'Sign out all', totp: true,
        body: 'Every browser and Gian iOS session signs out, including this one. You’ll need your password and authenticator to sign back in.',
        onConfirm: async ({ totp }) => { await adminApi.revokeAllSessions(totp); await logout(); },
      }),
      signOut: () => void logout(),
      refreshAll: () => { for (const item of [statusRes, devices, bots, conversations, storage, backups, apns, settings, invites]) void item.reload(); },
    },
  }), [session, ownerId, section, highlight, statusRes, checkedAt, devices, bots, conversations, storage, backups, apns, settings, invites, go, notify, confirm, theme, setTheme, themeChoice, unenroll, offboard, logout]);

  const attention = useMemo(() => needsAttention({
    devices: devices.res.data, bots: bots.res.data, conversations: conversations.res.data, backups: backups.res.data,
    apns: apns.res.data, storage: storage.res.data, ownerId,
  }), [devices.res.data, bots.res.data, conversations.res.data, backups.res.data, apns.res.data, storage.res.data, ownerId]);

  const page = section === 'hosts' ? <HostsSection /> : section === 'bots' ? <BotsSection /> : section === 'channels' ? <ChannelsSection />
    : section === 'account' ? <AccountSection /> : <OverviewSection attention={attention} />;

  return <ConsoleContext.Provider value={value}>
    <div className="app">
      <Sidebar attention={attention.length} />
      <main className="sheet" ref={sheet} aria-label={SECTIONS.find(item => item.id === section)?.label}>
        <MobileHead />
        {page}
      </main>
      <nav className="tabbar" aria-label="Sections">{SECTIONS.map(item =>
        <button type="button" key={item.id} className={section === item.id ? 'on' : ''} aria-current={section === item.id ? 'page' : undefined} onClick={() => go(`/admin/${item.id}`)}><Icon name={item.icon} size="lg" />{item.short}</button>)}</nav>
    </div>
    {palette && <Palette onClose={() => setPalette(false)} />}
    {dialog?.kind === 'confirm' && <ConfirmDialog request={dialog.request} onClose={() => setDialog(null)} />}
    {dialog?.kind === 'invite' && <CreateInviteDialog onClose={() => setDialog(null)} onCreated={result => { setDialog({ kind: 'invite-ready', result }); void invites.reload(); }} />}
    {dialog?.kind === 'invite-ready' && <InviteReadyDialog result={dialog.result} onClose={() => setDialog(null)} onRevoke={async () => {
      try { await adminApi.revokeInvite(dialog.result.invite.id); notify('Code revoked'); setDialog(null); } catch (error) { notify(errorMessage(error)); }
      void invites.reload();
    }} />}
    {dialog?.kind === 'apns' && <ApnsDialog current={apns.res.data} onClose={() => setDialog(null)} onSaved={config => { apns.set(() => config); setDialog(null); notify('Push configuration saved'); }} />}
    {dialog?.kind === 'password' && <ChangePasswordDialog onClose={() => setDialog(null)} onDone={() => { setDialog(null); notify('Password changed'); }} />}
    {dialog?.kind === 'recovery' && <RecoveryDialog onClose={() => setDialog(null)} />}
    {toast && <div className="toast" role="status"><Icon name="check" size="sm" />{toast}</div>}
  </ConsoleContext.Provider>;
}

export function healthOf(value: Pick<ConsoleValue, 'status'>) {
  const { res, checkedAt } = value.status;
  if (res.state === 'missing') return { tone: '', text: 'Status not available', short: 'Status n/a' };
  if (res.state === 'error') return { tone: 'danger', text: `Unreachable · ${errorMessage(res.error).startsWith('Can’t') ? 'retrying' : 'error'}`, short: 'Unreachable' };
  if (!res.data) return { tone: '', text: 'Checking server…', short: 'Checking' };
  const s = res.data;
  const dbBad = s.db?.status && s.db.status !== 'ok';
  if (s.status !== 'ok' || dbBad) return { tone: 'warn', text: `Degraded${dbBad ? ' · database' : ''}`, short: 'Degraded' };
  return { tone: 'ok', text: `Healthy · up ${duration(s.uptime_seconds)}`, short: 'Healthy', checkedAt };
}

function HealthLine() {
  const value = useConsole();
  const health = healthOf(value);
  return <button type="button" className={`health ${health.tone === 'danger' ? 'danger' : health.tone === 'warn' ? 'warn' : ''}`} onClick={() => value.go('/admin/overview')}
    title={value.status.checkedAt ? `Checked ${new Date(value.status.checkedAt).toLocaleTimeString('en-US')}` : undefined} aria-label={`Server status: ${health.text}`} data-testid="health-line">
    <span className={`dot ${health.tone}`} aria-hidden="true" /><span>{health.text}</span></button>;
}

function Sidebar({ attention }: { attention: number }) {
  const value = useConsole();
  const { session, section, devices, bots, conversations } = value;
  const stale = (devices.res.data ?? []).filter(device => hostState(device) === 'stale').length;
  const zombies = (bots.res.data ?? []).filter(bot => isZombie(bot, devices.res.data)).length;
  const activeDevices = (devices.res.data ?? []).filter(device => !device.revoked_at).length;
  const activeBots = (bots.res.data ?? []).filter(bot => bot.member.status !== 'offboarded').length;
  const count: Record<string, JSX.Element | null> = {
    overview: attention ? <span className="n warn" title={`${plural(attention, 'item')} need attention`}>{attention}</span> : null,
    hosts: stale ? <span className="n warn" title={`${stale} stale`}>{stale}</span> : devices.res.data ? <span className="n">{activeDevices}</span> : null,
    bots: zombies ? <span className="n warn" title={`${plural(zombies, 'zombie')}`}>{zombies}</span> : bots.res.data ? <span className="n">{activeBots}</span> : null,
    channels: conversations.res.data ? <span className="n">{conversations.res.data.length}</span> : null,
    account: null,
  };
  const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
  return <aside className="side" aria-label="Admin Console">
    <div className="brand"><span className="mark" aria-hidden="true">{initials(session.company.name)}</span><div><b>{session.company.name}</b><HealthLine /></div></div>
    <button type="button" className="nav search" onClick={value.openPalette} aria-label="Search or run a command" aria-keyshortcuts={mac ? 'Meta+K' : 'Control+K'}><Icon name="search" />Search<span className="kbd">{mac ? '⌘K' : 'Ctrl K'}</span></button>
    <nav aria-label="Sections">{SECTIONS.map(item =>
      <button type="button" key={item.id} className={`nav${section === item.id ? ' on' : ''}`} aria-current={section === item.id ? 'page' : undefined} onClick={() => value.go(`/admin/${item.id}`)}>
        <Icon name={item.icon} />{item.label}{count[item.id]}</button>)}</nav>
    <div className="cap">Server</div>
    <button type="button" className="nav" onClick={() => value.go('/admin/account#audit')}><Icon name="history" />Audit log</button>
    <div className="grow" />
    <div className="me"><Av className="round" color="var(--c-ember)" text={initials(session.member.display_name)} src={session.member.avatar_url} alt={session.member.display_name} />
      <div><b>{session.member.display_name}</b><small>@{session.member.handle} · Owner</small></div>
      <button type="button" className="btn ghost icon sm tg" onClick={() => value.setTheme(value.theme === 'dark' ? 'light' : 'dark')} aria-label={value.theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'} title="Theme"><Icon name={value.theme === 'dark' ? 'sun' : 'moon'} size="sm" /></button>
    </div>
  </aside>;
}

function MobileHead() {
  const value = useConsole();
  const health = healthOf(value);
  return <div className="mhead"><span className="mark" aria-hidden="true">{initials(value.session.company.name)}</span><b>{value.session.company.name}</b>
    <span className={`dot ${health.tone}`} role="img" aria-label={`Server status: ${health.text}`} />
    <div className="r">
      <button type="button" className="btn ghost icon sm" onClick={value.openPalette} aria-label="Search or run a command"><Icon name="search" size="sm" /></button>
      <button type="button" className="btn ghost icon sm" onClick={() => value.setTheme(value.theme === 'dark' ? 'light' : 'dark')} aria-label={value.theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}><Icon name={value.theme === 'dark' ? 'sun' : 'moon'} size="sm" /></button>
      <Av className="sm round" color="var(--c-ember)" text={initials(value.session.member.display_name)} src={value.session.member.avatar_url} alt={value.session.member.display_name} />
    </div></div>;
}

