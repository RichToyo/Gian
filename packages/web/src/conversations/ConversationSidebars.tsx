import { useEffect, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { hostFetch } from '../api.js';
import { useT } from '../i18n/index.js';
import { PanelSideDrawer, PANEL_SIDE_DEFAULT_WIDTH } from '../components/PanelSideDrawer.js';
import type { ConversationActor, ConversationDirectoryEntry } from './shared-types.js';
import { AuthorAvatar, botLookFor, type BotLook } from './ConversationMessages.js';

export type ConversationInfoTab = 'info' | 'search';
export type ConversationSearchResult = { entryId: string; senderId?: string; sender: string; timestamp: string; snippet: string; rootId: string | null };

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await hostFetch(url, init);
  if (!response.ok) throw new Error(`Request failed (${response.status})`);
  return response.json() as Promise<T>;
}

export function ConversationSidebarContent({ channelId, kind, entry, bots, hostRef, tab, onClose, onOpenMessage, onOpenBot, onChanged }: {
  channelId: string;
  kind: 'dm' | 'group';
  entry: ConversationDirectoryEntry | null;
  bots: ReadonlyMap<string, BotLook>;
  hostRef: React.RefObject<HTMLDivElement | null>;
  tab: ConversationInfoTab;
  onClose: () => void;
  onOpenMessage: (result: ConversationSearchResult) => void;
  onOpenBot?: (botId: string) => void;
  onChanged: () => void;
}) {
  const t = useT();
  return (
    <PanelSideDrawer hostRef={hostRef} storageId={`conversation-${tab}`} scope={`conversation-${tab}`}
                     defaultWidth={PANEL_SIDE_DEFAULT_WIDTH} ariaLabel={t(`im.sidebars.${tab}.title`)}
                     testId={`conversation-${tab}-pane`} className="cv-info-drawer" title={t(`im.sidebars.${tab}.title`)}
                     closeLabel={t('channel.thread.close')} onClose={onClose}>
      {tab === 'search'
        ? <ConversationSearch channelId={channelId} kind={kind} entry={entry} bots={bots} onOpenMessage={onOpenMessage} />
        : <ConversationInfo channelId={channelId} kind={kind} entry={entry} bots={bots} onOpenMessage={onOpenMessage} onOpenBot={onOpenBot} onChanged={onChanged} />}
    </PanelSideDrawer>
  );
}

function ConversationSearch({ channelId, kind, entry, bots, onOpenMessage }: {
  channelId: string;
  kind: 'dm' | 'group';
  entry: ConversationDirectoryEntry | null;
  bots: ReadonlyMap<string, BotLook>;
  onOpenMessage: (result: ConversationSearchResult) => void;
}) {
  const t = useT();
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<ConversationSearchResult[]>([]);
  const [state, setState] = useState<'idle' | 'loading' | 'failed'>('idle');
  useEffect(() => {
    const q = query.trim();
    if (!q) { setItems([]); setState('idle'); return; }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setState('loading');
      const base = kind === 'group' ? `/api/pa/channels/${encodeURIComponent(channelId)}` : `/api/im/conversations/${encodeURIComponent(channelId)}`;
      request<{ items: ConversationSearchResult[] }>(`${base}/search?q=${encodeURIComponent(q)}`, { signal: controller.signal })
        .then(result => { setItems(result.items ?? []); setState('idle'); }, () => { if (!controller.signal.aborted) setState('failed'); });
    }, 200);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [channelId, kind, query]);
  return <div className="cv-side-content">
    <label className="cv-side-search"><span>{t('im.sidebars.search.label')}</span>
      <input autoFocus type="search" value={query} placeholder={t('im.sidebars.search.placeholder')}
             data-testid="conversation-search-input" onChange={event => setQuery(event.target.value)} />
    </label>
    {state === 'failed' && <p role="alert" className="cv-fail">{t('im.sidebars.search.failed')}</p>}
    {state === 'loading' && <p className="cv-loading">{t('im.sidebars.search.loading')}</p>}
    {state === 'idle' && query.trim() && items.length === 0 && <p className="cv-side-empty">{t('im.sidebars.search.empty')}</p>}
    <div className="cv-search-results">
      {items.map(item => {
        const member = entry?.members.find(candidate => candidate.id === item.senderId);
        const bot = item.senderId ? botLookFor(bots, item.senderId) : undefined;
        const author: ConversationActor | null = member || bot
          ? { kind: member?.kind ?? 'bot', id: item.senderId!, name: bot?.name ?? member?.name ?? item.sender }
          : null;
        return <button type="button" className="cv-search-result" key={item.entryId} data-testid={`search-result-${item.entryId}`}
                       onClick={() => onOpenMessage(item)}>
          {author && <AuthorAvatar author={author} bots={bots} size={20} />}
          <span><b>{item.sender}</b><time>{new Date(item.timestamp).toLocaleString()}</time></span>
          <p>{item.snippet}</p>{item.rootId && <small>{t('im.sidebars.search.thread')}</small>}
        </button>;
      })}
    </div>
  </div>;
}

function ConversationInfo({ channelId, kind, entry, bots, onOpenMessage, onOpenBot, onChanged }: {
  channelId: string; kind: 'dm' | 'group'; entry: ConversationDirectoryEntry | null; bots: ReadonlyMap<string, BotLook>;
  onOpenMessage: (result: ConversationSearchResult) => void; onOpenBot?: (botId: string) => void; onChanged: () => void;
}) {
  const t = useT();
  const counterpart = kind === 'dm' ? entry?.members.find(member => member.kind === 'bot') ?? entry?.members.find(member => member.kind !== 'owner') : null;
  const [name, setName] = useState(entry?.title ?? '');
  const [topic, setTopic] = useState('');
  const [pins, setPins] = useState<Array<{ id?: string; message_id?: string; body?: string; message?: { id: string; body: string } }>>([]);
  const [newMember, setNewMember] = useState('');
  const [error, setError] = useState('');
  const base = kind === 'group' ? `/api/pa/channels/${encodeURIComponent(channelId)}` : `/api/im/conversations/${encodeURIComponent(channelId)}`;
  useEffect(() => {
    setName(entry?.title ?? ''); setError('');
    const controller = new AbortController();
    void request<{ items?: typeof pins; pins?: typeof pins }>(`/api/im/conversations/${encodeURIComponent(channelId)}/pins`, { signal: controller.signal })
      .then(result => setPins(result.items ?? result.pins ?? []), () => undefined);
    if (kind === 'group') {
      void request<{ conversation?: { topic?: string } }>(`/api/im/conversations/${encodeURIComponent(channelId)}`, { signal: controller.signal })
        .then(result => setTopic(result.conversation?.topic ?? ''), () => undefined);
    }
    return () => controller.abort();
  }, [channelId, kind, entry?.title]);
  const save = async () => {
    setError('');
    try {
      await request(base, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(kind === 'group' ? { name, topic } : {}) });
      onChanged();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  const removeMember = async (id: string) => {
    try {
      if (kind === 'group') await request(`${base}/members/${encodeURIComponent(id)}`, { method: 'DELETE' });
      else await request(`/api/im/conversations/${encodeURIComponent(channelId)}/members/${encodeURIComponent(id)}`, { method: 'DELETE' });
      onChanged();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  const addMember = async () => {
    const id = newMember.trim(); if (!id) return;
    try {
      if (kind === 'group') await request(`${base}/members/${encodeURIComponent(id)}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'add' }) });
      else await request(`/api/im/conversations/${encodeURIComponent(channelId)}/members`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ member_ids: [id] }) });
      setNewMember(''); onChanged();
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  const archive = async () => {
    try { await request(`/api/im/conversations/${encodeURIComponent(channelId)}/archive`, { method: 'POST', body: '{}' }); onChanged(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  const leave = async () => {
    const owner = entry?.members.find(member => member.kind === 'owner'); if (!owner) return;
    try { await request(`/api/im/conversations/${encodeURIComponent(channelId)}/members/${encodeURIComponent(owner.id)}`, { method: 'DELETE' }); onChanged(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  return <div className="cv-side-content">
    {kind === 'dm' ? <>
      <section className="cv-side-section cv-dm-details">
        {counterpart && <AuthorAvatar author={counterpart} bots={bots} size={32} />}
        <h3>{counterpart?.name ?? entry?.title}</h3>
        <p>{counterpart?.remote ? t('im.sidebars.info.remote') : t('im.sidebars.info.local')}</p>
        <p>{t('im.sidebars.info.status')}: {counterpart?.remote?.connected === false ? t('im.sidebars.info.offline') : t('im.sidebars.info.active')}</p>
        <p>{t('im.sidebars.info.dmPolicy')}</p>
        {counterpart && !counterpart.remote && onOpenBot && <button type="button" className="cv-li-btn" onClick={() => onOpenBot(counterpart.id)}><ArrowUpRight aria-hidden />{t('im.sidebars.info.openBot')}</button>}
      </section>
    </> : <>
      <section className="cv-side-section"><h3>{t('im.sidebars.info.details')}</h3>
        <label>{t('im.sidebars.info.name')}<input value={name} data-testid="channel-name-input" onChange={event => setName(event.target.value)} /></label>
        <label>{t('im.sidebars.info.topic')}<textarea value={topic} data-testid="channel-topic-input" onChange={event => setTopic(event.target.value)} /></label>
        <button type="button" className="cv-li-btn primary" data-testid="channel-info-save" disabled={!name.trim()} onClick={() => void save()}>{t('im.sidebars.info.save')}</button>
      </section>
      <section className="cv-side-section"><h3>{t('im.sidebars.info.members')}</h3>
        <ul className="cv-member-list">{entry?.members.map(member => <li key={member.id}><AuthorAvatar author={member} bots={bots} size={20} /><span>{botLookFor(bots, member.id)?.name ?? member.name}<small>{member.remote ? ` · ${member.remote.environmentName}` : ''}</small></span>
          {member.kind === 'bot' && <button type="button" aria-label={`${t('im.sidebars.info.removeMember')} ${member.name}`} onClick={() => void removeMember(member.id)}>×</button>}</li>)}</ul>
        <div className="cv-add-member"><input value={newMember} placeholder={t('im.sidebars.info.memberId')} onChange={event => setNewMember(event.target.value)} />
          <button type="button" className="cv-li-btn" onClick={() => void addMember()}>{t('im.sidebars.info.addMember')}</button></div>
      </section>
      <section className="cv-side-section"><button type="button" className="cv-li-btn" onClick={() => void archive()}>{t('im.sidebars.info.archive')}</button>
        <button type="button" className="cv-li-btn" onClick={() => void leave()}>{t('im.sidebars.info.leave')}</button></section>
    </>}
    <section className="cv-side-section"><h3>{t('im.sidebars.info.pinned')}</h3>
      {pins.length === 0 ? <p className="cv-side-empty">{t('im.sidebars.info.noPins')}</p> : pins.map((pin, index) => {
        const entryId = pin.message?.id ?? pin.message_id ?? pin.id ?? String(index); const snippet = pin.message?.body ?? pin.body ?? '';
        return <button type="button" className="cv-pin" key={entryId} onClick={() => onOpenMessage({ entryId, snippet, sender: '', timestamp: '', rootId: null })}>{snippet || entryId}</button>;
      })}
    </section>
    {error && <p className="cv-fail" role="alert">{error}</p>}
  </div>;
}
