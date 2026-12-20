import { useState } from 'react';
import { adminApi, errorMessage } from '../api';
import { useConsole } from '../context';
import { ago, colorFor, initials, isZombie, num, plural } from '../model';
import type { AdminBot, DmVisibility } from '../types';
import { Gate, Icon, PageHead, Pill, Switch } from '../ui';
import { Av, hostIcon, useJumpTarget } from './shared';

type Filter = 'all' | 'online' | 'offline' | 'zombie';

export function BotsSection() {
  const { bots, devices } = useConsole();
  const [filter, setFilter] = useState<Filter>('all');
  const [host, setHost] = useState('');
  const [query, setQuery] = useState('');
  const list = (bots.res.data ?? []).filter(bot => bot.member.status !== 'offboarded');
  const zombie = (bot: AdminBot) => isZombie(bot, devices.res.data);
  const online = list.filter(bot => bot.presence === 'online').length;
  const zombies = list.filter(zombie).length;
  const hosts = [...new Set(list.map(bot => bot.host_label).filter(Boolean))];
  const q = query.trim().toLowerCase();
  const shown = list.filter(bot => (filter === 'all' || (filter === 'online' ? bot.presence === 'online' : filter === 'offline' ? bot.presence !== 'online' : zombie(bot)))
    && (!host || bot.host_label === host)
    && (!q || `${bot.member.display_name} ${bot.member.handle} ${bot.host_label}`.toLowerCase().includes(q)));
  const counts: Record<Filter, number> = { all: list.length, online, offline: list.length - online, zombie: zombies };

  return <div className="page">
    <PageHead title="Bot Employees" sub={bots.res.data ? `${plural(list.length, 'bot')} on ${plural(hosts.length, 'Host')} · ${online} online` : 'AI bot employees across your Hosts'}
      actions={zombies ? <button type="button" className="btn" onClick={() => setFilter('zombie')}><Icon name="sparkles" />Clean up {plural(zombies, 'zombie')}</button> : undefined} />
    <Gate res={bots.res} what="The bot directory" onRetry={() => void bots.reload()}>{() => <>
      <div className="toolbar"><label className="field"><Icon name="search" size="sm" /><input value={query} onChange={event => setQuery(event.target.value)} placeholder="Search bots, handles, Hosts" aria-label="Search bots" /></label>
        <div className="seg" role="radiogroup" aria-label="Filter bots">{(['all', 'online', 'offline', 'zombie'] as const).map(id =>
          <button type="button" role="radio" aria-checked={filter === id} key={id} className={filter === id ? 'on' : ''} onClick={() => setFilter(id)}>{id[0]!.toUpperCase() + id.slice(1)} {counts[id]}</button>)}</div>
        {hosts.length > 1 && <div className="r"><div className="seg hide-m" role="radiogroup" aria-label="Filter by Host">
          <button type="button" role="radio" aria-checked={!host} className={!host ? 'on' : ''} onClick={() => setHost('')}>All Hosts</button>
          {hosts.map(label => <button type="button" role="radio" aria-checked={host === label} key={label} className={host === label ? 'on' : ''} onClick={() => setHost(label)}>{label}</button>)}</div></div>}</div>
      <section className="card pad0" aria-label="Bots">
        <div className="lhead" aria-hidden="true"><span className="main">Bot</span><span className="col">Host</span><span className="col">Status</span><span className="col">Remote DM</span><span className="col">Ext. channels</span><span className="col w80">Convs</span><span className="acts-sp" /></div>
        {shown.length ? <div className="list">{shown.map(bot => <BotRow key={bot.member.id} bot={bot} zombie={zombie(bot)} />)}</div>
          : <div className="empty sm"><p>{list.length ? 'No bots match these filters.' : 'No bots yet. Bots appear here when an enrolled Host runs them.'}</p></div>}
      </section>
      <div className="callout"><Icon name="info" /><div><b>Remote DM visibility and external channels are separate</b>
        Remote DM decides who can message a bot from Gian iOS and other Hosts: public bots can be messaged remotely, private bots answer only on their own Host.
        External channels decides whether the bot may join channels outside its Host; a change stays <i>Pending</i> until that Host confirms it.</div></div>
    </>}</Gate>
  </div>;
}

function BotRow({ bot, zombie }: { bot: AdminBot; zombie: boolean }) {
  const { actions, highlight, bots, devices, notify } = useConsole();
  const ref = useJumpTarget(highlight === bot.member.id);
  const host = devices.res.data?.find(device => device.id === bot.host_device_id);
  const known = bot.dm_visibility === 'public' || bot.dm_visibility === 'private';
  const patch = (update: Partial<AdminBot>) => bots.set(list => list.map(item => item.member.id === bot.member.id ? { ...item, ...update } : item));
  const setDm = async (next: DmVisibility) => {
    const previous = bot.dm_visibility;
    patch({ dm_visibility: next });
    try { const result = await adminApi.setDmVisibility(bot.member.id, next); if (result?.bot) patch(result.bot); notify(`@${bot.member.handle} is now ${next} for remote DMs`); }
    catch (error) { patch({ dm_visibility: previous }); notify(errorMessage(error)); }
  };
  const setExternal = async (next: boolean) => {
    const previous = { external_channels_allowed: bot.external_channels_allowed, external_channels_pending: bot.external_channels_pending };
    patch({ external_channels_allowed: next, external_channels_pending: true });
    try { const result = await adminApi.setExternalChannels(bot.member.id, next); if (result?.bot) patch(result.bot); }
    catch (error) { patch(previous); notify(errorMessage(error)); }
  };
  const status = bot.presence === 'online' ? 'Online' : bot.last_active_at ? ago(bot.last_active_at) : 'Offline';
  return <div className={`li${zombie ? ' dim' : ''}${highlight === bot.member.id ? ' sel' : ''}`} ref={ref} id={bot.member.id}>
    <Av text={initials(bot.member.display_name)} color={colorFor(bot.member.handle)} src={bot.member.avatar_url} alt={bot.member.display_name} />
    <div className="main"><b>{bot.member.display_name}{zombie && <Pill tone="danger">Zombie</Pill>}</b><small>@{bot.member.handle}</small>
      <small className="m-meta">{bot.host_label || 'No Host'} · {status} · remote DM {known ? bot.dm_visibility : 'n/a'}</small></div>
    <span className="col"><Pill tone="info" icon={hostIcon({ platform: host?.platform ?? 'macos', label: bot.host_label ?? '' })}>{bot.host_label || 'Unknown'}</Pill></span>
    <span className="col"><span className="ch"><span className={`dot ${bot.presence === 'online' ? 'ok' : ''}`} />{status}</span></span>
    <span className="col"><span className="ch"><Switch on={bot.dm_visibility === 'public'} label={`Remote DM for ${bot.member.display_name}`} disabled={!known} title={known ? undefined : 'Not available on this server yet'}
      onChange={known ? next => void setDm(next ? 'public' : 'private') : undefined} /><span className={bot.dm_visibility === 'public' ? '' : 'muted'}>{known ? bot.dm_visibility === 'public' ? 'Public' : 'Private' : '—'}</span></span></span>
    <span className="col"><span className="ch"><Switch on={Boolean(bot.external_channels_allowed)} pending={bot.external_channels_pending} label={`External channels for ${bot.member.display_name}`} onChange={next => void setExternal(next)} />
      {bot.external_channels_pending ? <Pill tone="warn">Pending</Pill> : <span className={bot.external_channels_allowed ? '' : 'muted'}>{bot.external_channels_allowed ? 'Allowed' : 'Off'}</span>}</span></span>
    <span className="col w80">{num(bot.conversation_count)}</span>
    <span className="acts wrap-m"><button type="button" className={`btn sm ${zombie || bot.presence !== 'online' ? 'danger' : 'ghost'}`} onClick={() => actions.offboard(bot)}>Offboard</button></span>
  </div>;
}
