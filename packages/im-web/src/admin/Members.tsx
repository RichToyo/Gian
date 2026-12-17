import { useCallback, useEffect, useState } from 'react';
import { Monitor, Smartphone, Users } from 'lucide-react';
import type { AdminMember, Device, WebSession } from '../api/contract';
import { adminApi, type AdminMembersResponse, type DevicesResponse, type WebSessionsResponse } from './api';
import { Badge, ConfirmDangerDialog, Empty, errorMessage, formatDate, Loading, Notice, type DangerRequest } from './ui';

export function MembersModule({ currentMemberId, notify }: { currentMemberId: string; notify: (message: string) => void }) {
  const [members, setMembers] = useState<AdminMember[]>([]);
  const [selected, setSelected] = useState<AdminMember | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  const [sessions, setSessions] = useState<WebSession[]>([]);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [error, setError] = useState('');
  const [danger, setDanger] = useState<DangerRequest | null>(null);

  const load = useCallback(async () => {
    setError('');
    try {
      const response = await adminApi<AdminMembersResponse>('/admin/members');
      setMembers(response.members);
      setSelected(current => current ? response.members.find(item => item.member.id === current.member.id) ?? null : response.members.find(item => item.member.kind === 'human') ?? null);
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const loadDetails = useCallback(async (memberId: string) => {
    setDetailsLoading(true);
    try {
      const [deviceResponse, sessionResponse] = await Promise.all([
        adminApi<DevicesResponse>(`/admin/members/${memberId}/devices`),
        adminApi<WebSessionsResponse>(`/admin/members/${memberId}/sessions`),
      ]);
      setDevices(deviceResponse.devices);
      setSessions(sessionResponse.sessions);
    } catch (reason) { notify(errorMessage(reason)); }
    finally { setDetailsLoading(false); }
  }, [notify]);
  useEffect(() => { if (selected) void loadDetails(selected.member.id); }, [selected, loadDetails]);

  const isOwner = (role: string | null | undefined) => role?.toLowerCase() === 'owner';
  const filtered = members.filter(item => `${item.member.display_name} ${item.member.handle}`.toLowerCase().includes(query.toLowerCase()));
  const activeOwners = members.filter(item => isOwner(item.member.role) && item.member.status === 'active').length;
  const activeSessionCount = members.reduce((sum, item) => sum + item.session_count, 0);
  const removeReason = (item: AdminMember) => {
    if (item.member.id === currentMemberId) return 'You cannot offboard yourself.';
    if (isOwner(item.member.role) && activeOwners <= 1) return 'The last Owner cannot be offboarded.';
    return '';
  };
  const complete = async (message: string, memberId?: string) => {
    notify(`${message} Recorded in the audit log.`);
    await load();
    if (memberId) await loadDetails(memberId);
  };
  const revokeAll = () => setDanger({
    title: 'Sign out all Web sessions?',
    impact: `This will immediately sign out all browser sessions for all members, including this one. Gian Desktop devices are not affected.`,
    confirmLabel: 'Sign out all', totp: true,
    onConfirm: async totp => {
      await adminApi('/admin/sessions/revoke-all', { method: 'POST', body: JSON.stringify({ totp_code: totp }) });
      window.location.assign('/im/login?reason=all-sessions-revoked');
    },
  });
  const offboard = (item: AdminMember) => setDanger({
    title: `Offboard ${item.member.display_name}?`,
    impact: 'This revokes all devices and Web sessions, disables their Bots, and preserves message history. This member will lose access immediately.',
    confirmLabel: 'Offboard member', totp: true, confirmationText: item.member.handle, confirmationLabel: `Type @${item.member.handle} to confirm`,
    onConfirm: async totp => {
      await adminApi(`/admin/members/${item.member.id}/offboard`, { method: 'POST', body: JSON.stringify({ totp_code: totp, confirm_handle: item.member.handle }) });
      await complete('Member offboarded.', item.member.id);
    },
  });
  const revokeSession = (session: WebSession) => setDanger({
    title: session.current ? 'Sign out of this device?' : 'Revoke this Web session?',
    impact: session.current ? 'This is your current session. You will be signed out immediately.' : `The browser session ${session.device_label} will lose access immediately.`,
    confirmLabel: session.current ? 'Sign out this device' : 'Revoke session',
    onConfirm: async () => {
      await adminApi(`/admin/sessions/${session.id}/revoke`, { method: 'POST' });
      if (session.current) window.location.assign('/im/login?reason=session-revoked');
      else await complete('Web session revoked.', session.member_id);
    },
  });
  const revokeDevice = (device: Device) => setDanger({
    title: `Revoke ${device.label}?`,
    impact: `This signed Desktop device and its ${device.bot_count} Bot${device.bot_count === 1 ? '' : 's'} will go offline until the device is enrolled again.`,
    confirmLabel: 'Revoke device',
    onConfirm: async () => {
      await adminApi(`/admin/devices/${device.id}/revoke`, { method: 'POST' });
      await complete('Device revoked.', device.member_id);
    },
  });

  if (loading) return <Loading />;
  return <>
    <div className="admin-page-heading"><div><h1>Account & Devices</h1><p>{members.length} {members.length === 1 ? 'account' : 'accounts'} · {activeSessionCount} active {activeSessionCount === 1 ? 'session' : 'sessions'}</p></div>
      <button className="admin-button danger" onClick={revokeAll}>Sign out all Web sessions</button></div>
    {error && <Notice>{error} <button className="admin-link" onClick={() => void load()}>Retry</button></Notice>}
    <div className="admin-toolbar"><input aria-label="Filter members" placeholder="Filter members..." value={query} onChange={event => setQuery(event.target.value)} /></div>
    {!filtered.length ? <Empty><Users size={24} /><p>No members match this filter.</p></Empty> : <>
      <div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>Member</th><th>Role</th><th>Status</th><th>Devices</th><th>Last active</th><th /></tr></thead>
        <tbody>{filtered.map(item => <tr key={item.member.id} className={selected?.member.id === item.member.id ? 'selected' : ''} onClick={() => setSelected(item)}>
          <td><strong>{item.member.display_name}</strong><span className="admin-subline">@{item.member.handle}{item.current ? ' · You' : ''}</span></td>
          <td>{isOwner(item.member.role) ? 'Owner' : 'Member'}</td><td><Badge tone={item.member.status === 'active' ? 'success' : 'neutral'}>{item.member.status === 'active' ? item.member.presence ?? 'Active' : 'Offboarded'}</Badge></td>
          <td>{item.device_count}</td><td>{formatDate(item.member.last_active_at)}</td><td><button className="admin-link" aria-label={`View ${item.member.display_name}`}>View</button></td></tr>)}</tbody></table></div>
      <div className="admin-card-list">{filtered.map(item => <button className="admin-card admin-card-button" key={item.member.id} onClick={() => setSelected(item)}>
        <strong>{item.member.display_name} <Badge>{isOwner(item.member.role) ? 'Owner' : 'Member'}</Badge></strong><span>@{item.member.handle} · {item.member.presence ?? item.member.status}</span><span>{item.device_count} devices · {item.session_count} Web sessions</span>
      </button>)}</div>
    </>}
    {selected && <section className="admin-detail" aria-label={`${selected.member.display_name} details`}>
      <div className="admin-section-heading"><div><h2>{selected.member.display_name}</h2><p>Devices and active Remote Web sessions</p></div>
        <button className="admin-button danger" disabled={Boolean(removeReason(selected)) || selected.member.status === 'offboarded'} title={removeReason(selected)} onClick={() => offboard(selected)}>Offboard member</button></div>
      {removeReason(selected) && <p className="admin-helper">{removeReason(selected)}</p>}
      {detailsLoading ? <Loading /> : <>
        <h3><Monitor size={16} /> Gian Desktop devices</h3>
        {!devices.length ? <p className="admin-helper">No active registered devices.</p> : <div className="admin-resource-list">{devices.map(device => <div className="admin-resource" key={device.id}>
          <div><strong>{device.label}</strong><span>{device.platform} · {device.bot_count} Bots · Last active {formatDate(device.last_active_at)}</span></div>
          <button className="admin-button danger" onClick={() => revokeDevice(device)}>Revoke device</button></div>)}</div>}
        <h3><Smartphone size={16} /> Remote Web sessions</h3>
        {!sessions.length ? <p className="admin-helper">No active Web sessions.</p> : <div className="admin-resource-list">{sessions.map(session => <div className="admin-resource" key={session.id}>
          <div><strong>{session.device_label} {session.current && <Badge tone="accent">Current session</Badge>}</strong><span>{session.ip ?? 'IP unavailable'} · Last active {formatDate(session.last_active_at)}</span></div>
          <button className="admin-button danger" onClick={() => revokeSession(session)}>{session.current ? 'Sign out this device' : 'Revoke session'}</button></div>)}</div>}
      </>}
    </section>}
    {danger && <ConfirmDangerDialog request={danger} onClose={() => setDanger(null)} />}
  </>;
}
