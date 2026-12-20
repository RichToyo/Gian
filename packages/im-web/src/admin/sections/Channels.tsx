import { useState, type CSSProperties } from 'react';
import { adminApi, errorMessage } from '../api';
import { useConsole } from '../context';
import { ago, backupHealth, bytes, conversationName, date, num, plural, storageUsage, type BackupHealth } from '../model';
import type { AdminConversation, Backup, StorageCategory } from '../types';
import { Gate, Icon, PageHead, Pill, Switch } from '../ui';
import { Av, Card, useJumpTarget } from './shared';

type Tab = 'channel' | 'dm' | 'archived';
const SERIES = ['var(--series-1)', 'var(--series-2)', 'var(--series-3)', 'var(--series-4)'];
const RECLAIMABLE = 'var(--series-other)';
const seg = (color: string, width?: string) => ({ '--seg-c': color, ...(width ? { width } : {}) }) as CSSProperties;

export function ChannelsSection() {
  const { conversations, storage, ownerId } = useConsole();
  const [tab, setTab] = useState<Tab>('channel');
  const [query, setQuery] = useState('');
  const [testOnly, setTestOnly] = useState(false);
  const list = conversations.res.data ?? [];
  const counts: Record<Tab, number> = {
    channel: list.filter(item => item.kind === 'channel' && !item.archived_at).length,
    dm: list.filter(item => item.kind === 'dm' && !item.archived_at).length,
    archived: list.filter(item => item.archived_at).length,
  };
  const q = query.trim().toLowerCase();
  const shown = list.filter(item => (tab === 'archived' ? Boolean(item.archived_at) : item.kind === tab && !item.archived_at)
    && (!testOnly || item.is_test) && (!q || `${conversationName(item, ownerId)} ${item.topic ?? ''}`.toLowerCase().includes(q)));
  const hasCounts = list.some(item => typeof item.message_count === 'number');

  return <div className="page">
    <PageHead title="Channels, DMs & Storage" sub={[conversations.res.data && `${plural(counts.channel, 'channel')}${hasCounts ? ` · ${plural(counts.dm, 'DM')}` : ''}${counts.archived ? ` · ${counts.archived} archived` : ''}`, storage.res.data && `${bytes(storage.res.data.total_bytes)} of attachments`].filter(Boolean).join(' · ') || 'Conversations, attachments and backups'} />
    <Gate res={conversations.res} what="Conversations" onRetry={() => void conversations.reload()}>{() => <>
      <div className="toolbar"><div className="seg" role="radiogroup" aria-label="Conversation type">{([['channel', 'Channels'], ['dm', 'DMs'], ['archived', 'Archived']] as const).map(([id, label]) =>
        <button type="button" role="radio" aria-checked={tab === id} key={id} className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>{label} {counts[id]}</button>)}</div>
        <label className="field"><Icon name="search" size="sm" /><input value={query} onChange={event => setQuery(event.target.value)} placeholder="Filter conversations" aria-label="Filter conversations" /></label>
        <div className="r"><button type="button" className={`btn sm ${testOnly ? '' : 'ghost'}`} aria-pressed={testOnly} onClick={() => setTestOnly(!testOnly)}><Icon name="flask" size="sm" />Test conversations only</button></div></div>
      {!hasCounts && list.length > 0 && <div className="na" role="note"><Icon name="cloud-off" /><div><b>Counts and DMs are not available on this server yet</b>This server only lists channels. Message counts, attachment sizes and DMs need a newer Gian-IM server.</div></div>}
      <section className="card pad0" aria-label="Conversations">
        <div className="lhead" aria-hidden="true"><span className="main">{tab === 'dm' ? 'Direct message' : 'Conversation'}</span><span className="col w80">Members</span><span className="col w80">Messages</span><span className="col">Last activity</span><span className="col w80">Files</span><span className="col w80">Discover</span><span className="col w80">Test</span><span className="acts-sp" /></div>
        {shown.length ? <div className="list">{shown.map(item => <ConversationRow key={item.id} conversation={item} />)}</div>
          : <div className="empty sm"><p>{list.length ? 'Nothing matches these filters.' : 'No conversations yet.'}</p></div>}
      </section>
    </>}</Gate>
    <div className="grid g2">
      <Storage />
      <Backups />
    </div>
  </div>;
}

function ConversationRow({ conversation: c }: { conversation: AdminConversation }) {
  const { actions, conversations, notify, ownerId, highlight } = useConsole();
  const ref = useJumpTarget(highlight === c.id);
  const name = conversationName(c, ownerId);
  const patch = (update: Partial<AdminConversation>) => conversations.set(list => list.map(item => item.id === c.id ? { ...item, ...update } : item));
  const update = async (field: 'discoverable' | 'is_test', next: boolean) => {
    patch({ [field]: next });
    try { await adminApi.updateConversation(c.id, { [field]: next }); notify(`${name}: ${field === 'is_test' ? (next ? 'marked as test' : 'no longer a test conversation') : next ? 'discoverable' : 'hidden from browse'}`); }
    catch (error) { patch({ [field]: !next }); notify(errorMessage(error)); }
  };
  const archive = async () => {
    try { await adminApi.archiveConversation(c.id); notify(`${name} ${c.archived_at ? 'restored' : 'archived'}`); } catch (error) { notify(errorMessage(error)); }
    void conversations.reload();
  };
  return <div className={`li${c.archived_at ? ' dim' : ''}${highlight === c.id ? ' sel' : ''}`} ref={ref} id={c.id}>
    <Av icon={c.archived_at ? 'archive' : c.kind === 'dm' ? 'message-square' : 'hash'} />
    <div className="main"><b>{name}{c.is_test && <Pill tone="warn">Test</Pill>}{c.archived_at && <Pill>Archived</Pill>}</b>
      <small>{c.kind === 'dm' ? (c.members ?? []).map(member => member.display_name).join(' · ') || 'Direct message' : c.topic || 'No topic'}</small>
      <small className="m-meta">{num(c.member_count)} members · {num(c.message_count)} msgs · {ago(c.last_activity_at)}</small></div>
    <span className="col w80">{num(c.member_count)}</span><span className="col w80">{num(c.message_count)}</span>
    <span className="col">{c.last_activity_at ? ago(c.last_activity_at) : '—'}</span><span className="col w80">{bytes(c.attachment_bytes)}</span>
    <span className="col w80">{c.kind === 'channel' ? <Switch on={c.discoverable} label={`Discoverable: ${name}`} onChange={next => void update('discoverable', next)} /> : <span className="muted">—</span>}</span>
    <span className="col w80"><Switch on={c.is_test} label={`Test conversation: ${name}`} onChange={next => void update('is_test', next)} /></span>
    <span className="acts wrap-m">
      {c.kind === 'channel' && <button type="button" className="btn ghost sm" onClick={() => void archive()}>{c.archived_at ? 'Restore' : 'Archive'}</button>}
      <button type="button" className={`btn sm ${c.is_test ? 'danger' : 'ghost'}`} onClick={() => actions.deleteConversation(c)} aria-label={`Delete ${name}`}>Delete</button>
    </span>
  </div>;
}

function Storage() {
  const { storage, conversations, notify, confirm, highlight } = useConsole();
  const [picked, setPicked] = useState<string[] | null>(null);
  const ref = useJumpTarget(highlight === 'storage');
  return <div ref={ref}><Card title="Attachment storage" icon="hard-drive" id="storage" className={highlight === 'storage' ? 'sel' : ''} right={storage.res.data?.attachment_root ? <span className="muted mono">{storage.res.data.attachment_root}</span> : null}>
    <Gate res={storage.res} what="Storage usage and cleanup" onRetry={() => void storage.reload()}>{data => {
      // Categories partition total_bytes, so the bar and the file count include
      // every category: kept ones in series colors, reclaimable ones hatched.
      const usage = storageUsage(data);
      const reclaimableBytes = usage.reclaimable.reduce((sum, category) => sum + category.bytes, 0);
      const reclaimable = usage.reclaimable.filter(category => category.bytes > 0);
      const selected = picked ?? reclaimable.map(category => category.id);
      const chosen = reclaimable.filter(category => selected.includes(category.id));
      const total = chosen.reduce((sum, category) => sum + category.bytes, 0);
      const color = (index: number, category: StorageCategory) => category.id === 'other' || index >= SERIES.length ? 'var(--series-other)' : SERIES[index]!;
      const clean = () => confirm({
        title: `Clean up ${bytes(total)}?`, icon: 'trash-2', confirmLabel: `Delete ${plural(chosen.reduce((sum, category) => sum + category.file_count, 0), 'file')}`,
        body: 'These attachment files are deleted from disk. Messages stay, but their files show as removed. This can’t be undone.',
        consequences: chosen.map(category => ({ icon: 'hard-drive', text: <>{category.label}: <b>{bytes(category.bytes)}</b> · {plural(category.file_count, 'file')}</> })),
        onConfirm: async () => {
          const result = await adminApi.cleanupStorage(chosen.map(category => category.id));
          notify(`Reclaimed ${bytes(result?.reclaimed_bytes)} · ${plural(result?.deleted_files ?? 0, 'file')} deleted`);
          setPicked(null); void storage.reload(); void conversations.reload();
        },
      });
      return <>
        <div className="stat"><div className="v">{bytes(data.total_bytes)}<small>{usage.files ? plural(usage.files, 'file') : ''}</small></div></div>
        {data.total_bytes > 0 && usage.kept.length + usage.reclaimable.length > 0 && <><div className="bar" role="img" aria-label="Attachment usage by category">
          {usage.kept.map((category, index) => <i key={category.id} data-testid={`seg-${category.id}`} style={seg(color(index, category), `${(category.bytes / data.total_bytes * 100).toFixed(1)}%`)} />)}
          {usage.reclaimable.map(category => <i key={category.id} className="rc" data-testid={`seg-${category.id}`} style={seg(RECLAIMABLE, `${(category.bytes / data.total_bytes * 100).toFixed(1)}%`)} />)}</div>
          <div className="legend">{usage.kept.map((category, index) => <span key={category.id}><i className="sq" style={seg(color(index, category))} />{category.label}<b>{bytes(category.bytes)}</b></span>)}
            {usage.reclaimable.length > 0 && <span><i className="sq rc" style={seg(RECLAIMABLE)} />Reclaimable<b>{bytes(reclaimableBytes)}</b></span>}</div></>}
        {reclaimable.length ? <>
          <div className="lbl">Reclaimable</div>
          <div className="list noav">{reclaimable.map(category => <label className="li pick" key={category.id}>
            <input type="checkbox" checked={selected.includes(category.id)} onChange={event => setPicked(event.target.checked ? [...selected, category.id] : selected.filter(id => id !== category.id))} />
            <div className="main"><b>{category.label}</b><small>{plural(category.file_count ?? 0, 'file')}</small></div><span className="col w80 r">{bytes(category.bytes)}</span></label>)}</div>
          <div className="toolbar"><button type="button" className="btn primary sm" disabled={!chosen.length} onClick={clean}><Icon name="trash-2" size="sm" />Clean up {bytes(total)}</button><span className="muted">Asks to confirm first</span></div>
        </> : <div className="muted">Nothing to reclaim right now.</div>}
      </>;
    }}</Gate>
  </Card></div>;
}

const BACKUP_PILL: Record<BackupHealth, { tone?: 'ok' | 'info' | 'danger'; label: string; latest: string }> = {
  ok: { tone: 'ok', label: 'OK', latest: 'Last backup OK' },
  empty: { label: 'Empty', latest: 'Last backup empty' },
  running: { tone: 'info', label: 'Running', latest: 'Running' },
  failed: { tone: 'danger', label: 'Failed', latest: 'Last backup failed' },
  unknown: { label: '', latest: '' },
};
const backupPill = (backup: Backup, latest = false) => {
  const health = backupHealth(backup);
  const pill = BACKUP_PILL[health];
  const label = health === 'unknown' ? String(backup.status || 'Unknown') : latest ? pill.latest : pill.label;
  return <Pill tone={pill.tone} icon={latest && health === 'ok' ? 'check' : undefined}>{label}</Pill>;
};

function Backups() {
  const { backups, actions } = useConsole();
  const [busy, setBusy] = useState(false);
  const latest = backups.res.data?.backups[0];
  const empty = (backups.res.data?.backups ?? []).slice(0, 6).some(backup => backupHealth(backup) === 'empty');
  return <Card title="Database backups" icon="database" right={latest ? backupPill(latest, true) : null}>
    <Gate res={backups.res} what="Database backups" onRetry={() => void backups.reload()}>{data => <>
      <dl className="kv"><dt>Schedule</dt><dd>{data.schedule || '—'}</dd><dt>Keeps</dt><dd>{typeof data.retention_days === 'number' ? `${plural(data.retention_days, 'day')}` : '—'}</dd><dt>Location</dt><dd className="mono">{data.backup_dir || '—'}</dd></dl>
      {data.backups.length ? <div className="list noav">{data.backups.slice(0, 6).map(backup => <div className="li" key={backup.id}><div className="main"><b>{date(backup.created_at, true)}</b><small className="mono">{backup.filename}</small></div>
        <span className="col w80 r hide-m">{backup.trigger === 'manual' ? 'Manual' : 'Scheduled'}</span><span className="col w80 r">{backupHealth(backup) === 'failed' ? '—' : bytes(backup.size_bytes)}</span>
        <span className="col w80 r">{backupPill(backup)}</span></div>)}</div>
        : <div className="muted">No backups yet.</div>}
      {empty && <p className="muted" data-testid="backup-empty-hint">An empty backup finished but wrote 0 bytes. If the database already has data, run a backup now and check its size.</p>}
      <div className="toolbar"><button type="button" className="btn sm" disabled={busy} onClick={async () => { setBusy(true); await actions.backupNow(); setBusy(false); }}><Icon name="database" size="sm" />{busy ? 'Starting…' : 'Back up now'}</button></div>
    </>}</Gate>
  </Card>;
}
