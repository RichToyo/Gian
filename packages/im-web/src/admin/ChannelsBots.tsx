import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Bot as BotIcon, Hash, Lock, Plus } from 'lucide-react';
import type { Bot, ConversationResponse, ConversationSummary } from '../api/contract';
import { adminApi, type AdminChannelsResponse, type BotResponse, type BotsResponse } from './api';
import { Badge, ConfirmDangerDialog, Empty, errorMessage, formatDate, Loading, Notice, type DangerRequest } from './ui';

export function ChannelsBotsModule({ notify }: { notify: (message: string) => void }) {
  const [tab, setTab] = useState<'channels' | 'bots'>('channels');
  const [refresh, setRefresh] = useState(0);
  return <>
    <div className="admin-page-heading"><div><h1>Channels & Bots</h1><p>Company channel controls and read-only Bot presence</p></div>{tab === 'channels' && <CreateChannel onCreated={() => { notify('Channel created.'); setRefresh(value => value + 1); }} />}</div>
    <div className="admin-tabs" role="tablist"><button role="tab" aria-selected={tab === 'channels'} onClick={() => setTab('channels')}>Channels</button><button role="tab" aria-selected={tab === 'bots'} onClick={() => setTab('bots')}>Bots</button></div>
    {tab === 'channels' ? <Channels key={refresh} notify={notify} /> : <Bots notify={notify} />}
  </>;
}

function Channels({ notify }: { notify: (message: string) => void }) {
  const [channels, setChannels] = useState<ConversationSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [danger, setDanger] = useState<DangerRequest | null>(null);
  const load = useCallback(async () => {
    try { const response = await adminApi<AdminChannelsResponse>('/admin/channels'); setChannels(response.channels); setError(''); }
    catch (reason) { setError(errorMessage(reason)); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const patch = async (channel: ConversationSummary, discoverable: boolean) => {
    try {
      const response = await adminApi<ConversationResponse>(`/admin/channels/${channel.id}`, { method: 'PATCH', body: JSON.stringify({ discoverable }) });
      setChannels(items => items.map(item => item.id === channel.id ? response.conversation : item));
      notify(discoverable ? 'Channel is public and discoverable.' : 'Channel is private. Existing members are unaffected.');
    } catch (reason) { notify(errorMessage(reason)); }
  };
  const archive = async (channel: ConversationSummary) => {
    try {
      const response = await adminApi<ConversationResponse>(`/admin/channels/${channel.id}/archive`, { method: 'POST' });
      setChannels(items => items.map(item => item.id === channel.id ? response.conversation : item));
      notify(channel.archived_at ? 'Channel restored.' : 'Channel archived.');
    } catch (reason) { notify(errorMessage(reason)); }
  };
  const remove = (channel: ConversationSummary) => setDanger({
    title: `Delete #${channel.name}?`,
    impact: 'This soft-deletes the channel and removes it from member views. Use your authenticator and type the exact channel name to confirm.',
    confirmLabel: 'Delete channel', totp: true, confirmationText: channel.name ?? '', confirmationLabel: `Type #${channel.name} to confirm`,
    onConfirm: async totp => {
      await adminApi(`/admin/channels/${channel.id}`, { method: 'DELETE', body: JSON.stringify({ totp_code: totp, confirm_name: channel.name }) });
      notify('Channel deleted. Recorded in the audit log.');
      await load();
    },
  });
  if (loading) return <Loading />;
  if (error) return <Notice>{error} <button className="admin-link" onClick={() => void load()}>Retry</button></Notice>;
  if (!channels.length) return <Empty>No channels yet.</Empty>;
  return <>
    <div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>Channel</th><th>Topic</th><th>Visibility</th><th>Status</th><th>Actions</th></tr></thead><tbody>{channels.map(channel => <tr key={channel.id}>
      <td><strong>{channel.discoverable ? <Hash size={15} /> : <Lock size={15} />} {channel.name}</strong></td><td>{channel.topic ?? 'No topic'}</td>
      <td><button className={`admin-toggle ${channel.discoverable ? 'on' : ''}`} role="switch" aria-checked={channel.discoverable} aria-label={`Public ${channel.name}`} onClick={() => void patch(channel, !channel.discoverable)}><span /></button></td>
      <td><Badge>{channel.archived_at ? 'Archived' : 'Active'}</Badge></td><td><div className="admin-row-actions"><button className="admin-link" onClick={() => void archive(channel)}>{channel.archived_at ? 'Restore' : 'Archive'}</button><button className="admin-link danger-text" onClick={() => remove(channel)}>Delete</button></div></td></tr>)}</tbody></table></div>
    <div className="admin-card-list">{channels.map(channel => <article className="admin-card" key={channel.id}><strong>#{channel.name} <Badge>{channel.archived_at ? 'Archived' : 'Active'}</Badge></strong><span>{channel.topic ?? 'No topic'}</span><label>Public and discoverable <input type="checkbox" checked={channel.discoverable} onChange={() => void patch(channel, !channel.discoverable)} /></label><div className="admin-row-actions"><button className="admin-button" onClick={() => void archive(channel)}>{channel.archived_at ? 'Restore' : 'Archive'}</button><button className="admin-button danger" onClick={() => remove(channel)}>Delete</button></div></article>)}</div>
    {danger && <ConfirmDangerDialog request={danger} onClose={() => setDanger(null)} />}
  </>;
}

function CreateChannel({ onCreated }: { onCreated: () => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [topic, setTopic] = useState('');
  const [discoverable, setDiscoverable] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (event: FormEvent) => {
    event.preventDefault(); setBusy(true);
    try {
      await adminApi<ConversationResponse>('/admin/channels', { method: 'POST', body: JSON.stringify({ name, topic: topic || null, member_ids: [], discoverable }) });
      setOpen(false); onCreated();
    } catch (reason) { setError(errorMessage(reason)); setBusy(false); }
  };
  return <><button className="admin-button primary" onClick={() => setOpen(true)}><Plus size={16} /> Create channel</button>{open && <div className="admin-modal-backdrop"><section className="admin-modal" role="dialog" aria-modal="true" aria-labelledby="create-channel-title"><h2 id="create-channel-title">Create channel</h2><form onSubmit={submit}>
    <label className="admin-field">Channel name<input required minLength={1} maxLength={80} value={name} onChange={event => setName(event.target.value.toLowerCase().replace(/\s/g, '-'))} /></label>
    <label className="admin-field">Topic (optional)<input value={topic} onChange={event => setTopic(event.target.value)} /></label>
    <label className="admin-check"><input type="checkbox" checked={discoverable} onChange={event => setDiscoverable(event.target.checked)} /> Public and discoverable</label>
    {error && <Notice>{error}</Notice>}<div className="admin-modal-actions"><button type="button" className="admin-button" onClick={() => setOpen(false)}>Cancel</button><button className="admin-button primary" disabled={busy || !name}>Create</button></div></form></section></div>}</>;
}

function Bots({ notify }: { notify: (message: string) => void }) {
  const [bots, setBots] = useState<Bot[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => { void adminApi<BotsResponse>('/admin/bots').then(response => setBots(response.bots)).catch(reason => setError(errorMessage(reason))).finally(() => setLoading(false)); }, []);
  const toggle = async (bot: Bot) => {
    try {
      const response = await adminApi<BotResponse>(`/admin/bots/${bot.member.id}/external-channels`, { method: 'PATCH', body: JSON.stringify({ allowed: !bot.external_channels_allowed }) });
      setBots(items => items.map(item => item.member.id === bot.member.id ? response.bot : item));
    } catch (reason) { notify(errorMessage(reason)); }
  };
  if (loading) return <Loading />;
  if (error) return <Notice>{error}</Notice>;
  return <><div className="admin-table-wrap"><table className="admin-table"><thead><tr><th>Bot</th><th>Presence</th><th>Host device</th><th>Last active</th><th>External channels</th></tr></thead><tbody>{bots.map(bot => <tr key={bot.member.id}>
    <td><strong><BotIcon size={16} /> {bot.member.display_name}</strong><span className="admin-subline">@{bot.member.handle}</span></td><td><Badge tone={bot.presence === 'online' ? 'success' : 'neutral'}>{bot.presence}</Badge></td><td>{bot.host_label}</td><td>{formatDate(bot.last_active_at)}</td>
    <td><div className="admin-policy"><button className={`admin-toggle ${bot.external_channels_allowed ? 'on' : ''}`} role="switch" aria-checked={bot.external_channels_allowed} aria-label={`Allow external channels for ${bot.member.display_name}`} onClick={() => void toggle(bot)}><span /></button>{bot.external_channels_pending && <Badge tone="warning">Pending sync</Badge>}</div></td></tr>)}</tbody></table></div>
    <div className="admin-card-list">{bots.map(bot => <article className="admin-card" key={bot.member.id}><strong>{bot.member.display_name} <Badge>{bot.presence}</Badge></strong><span>Host: {bot.host_label}</span><label>Allow external channels <input type="checkbox" checked={bot.external_channels_allowed} onChange={() => void toggle(bot)} /></label>{bot.external_channels_pending && <Badge tone="warning">Pending sync</Badge>}</article>)}</div>
    <p className="admin-helper">Bot configuration is managed on its Gian Desktop host. Pending changes take effect after the host acknowledges them.</p></>;
}
