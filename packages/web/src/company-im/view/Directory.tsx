/**
 * M3 + R6-D10 room-level screens: the member directory (people and Bots on
 * the server; everyone on the server is listed, Rev 6), browsing channels
 * to opt in to, and New channel.
 */
import { useState } from 'react';
import { createPortal } from 'react-dom';
import { Hash, MessageSquare, Search, Users } from 'lucide-react';
import { DialogShell } from '../../views/workspace-dialog.js';
import { failureMessage, useImAction, useImBrowseChannels, type ImConversation, type ImMember } from '../index.js';
import { useImView } from './context.js';
import { MemberAvatar, MemberTags } from './parts.js';

export function DirectoryPane({ members }: { members: ImMember[] }) {
  const view = useImView();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'human' | 'bot'>('all');
  const q = query.trim().toLowerCase();
  const list = members
    .filter(m => filter === 'all' || m.kind === filter)
    .filter(m => !q || m.display_name.toLowerCase().includes(q) || m.handle.toLowerCase().includes(q) || (m.host_label ?? '').toLowerCase().includes(q))
    .sort((a, b) => Number(a.status === 'offboarded') - Number(b.status === 'offboarded') || a.display_name.localeCompare(b.display_name));
  return (
    <div className="ima-pane" data-testid="im-directory">
      <header className="ima-head"><Users aria-hidden /><h1>Directory</h1><span className="ima-head-sub">Everyone on the company server</span></header>
      <div className="ima-dir-tools">
        <label className="ima-search wide"><Search aria-hidden />
          <input value={query} onChange={event => setQuery(event.target.value)} placeholder="Search people and bots" aria-label="Search people and bots" data-testid="im-directory-search" />
        </label>
        <div className="ima-chips" role="tablist">
          {(['all', 'human', 'bot'] as const).map(kind => (
            <button key={kind} type="button" role="tab" aria-selected={filter === kind} className={filter === kind ? 'on' : ''} onClick={() => setFilter(kind)}>
              {kind === 'all' ? 'All' : kind === 'human' ? 'People' : 'Bots'}
            </button>
          ))}
        </div>
      </div>
      <div className="ima-scroll">
        <ul className="ima-dir">
          {list.map(member => (
            <li key={member.id} className={`ima-dir-row${member.status === 'offboarded' ? ' gone' : ''}`} data-testid="im-directory-row">
              <button type="button" className="ima-dir-who" onClick={event => view.openProfile(member, event)}>
                <MemberAvatar member={member} size={32} />
                <span className="ima-dir-names"><b>{member.display_name}{member.id === view.me ? ' (you)' : ''}</b><span>@{member.handle}</span></span>
                <MemberTags member={member} />
              </button>
              {member.id !== view.me && (
                <button type="button" className="btn sm secondary" disabled={member.status === 'offboarded'} onClick={() => view.messageMember(member)}
                        data-testid={`im-directory-message-${member.handle}`}>
                  <MessageSquare aria-hidden />Message
                </button>
              )}
            </li>
          ))}
          {list.length === 0 && <li className="ima-muted">No one matches “{query}”.</li>}
        </ul>
      </div>
    </div>
  );
}

export function BrowseChannelsPane() {
  const view = useImView();
  const channels = useImBrowseChannels();
  const join = useImAction((api, id: string) => api.joinChannel(id));
  return (
    <div className="ima-pane" data-testid="im-browse">
      <header className="ima-head"><Hash aria-hidden /><h1>Browse channels</h1><span className="ima-head-sub">Channels you can join on the server</span></header>
      <div className="ima-scroll">
        <ul className="ima-dir">
          {channels.error && <li className="ima-muted">{channels.error.code === 'UNSUPPORTED' ? 'Browsing channels isn’t available from the Host yet.' : failureMessage(channels.error)}</li>}
          {channels.data?.length === 0 && <li className="ima-muted">You’re in every channel you can see.</li>}
          {channels.data?.map((channel: ImConversation) => (
            <li key={channel.id} className="ima-dir-row" data-testid="im-browse-row">
              <span className="ima-dir-who static"><span className="ima-chan-ic"><Hash aria-hidden /></span>
                <span className="ima-dir-names"><b>{channel.name}</b><span>{channel.topic ?? ''} · {channel.member_ids.length} members</span></span></span>
              <button type="button" className="btn sm primary" disabled={join.pending} data-testid={`im-join-${channel.id}`}
                      onClick={() => void join.call(channel.id).then(result => { if (result.ok) view.openConversation(channel.id); })}>Join</button>
            </li>
          ))}
        </ul>
        {join.error && <p className="coim-error" role="alert">{failureMessage(join.error)}</p>}
      </div>
    </div>
  );
}

export function NewChannelDialog({ members, onClose, onCreated }: { members: ImMember[]; onClose: () => void; onCreated: (id: string) => void }) {
  const view = useImView();
  const [name, setName] = useState('');
  const [topic, setTopic] = useState('');
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const create = useImAction((api, input: { name: string; topic: string; member_ids: string[] }) => api.createChannel(input));
  const slug = name.trim().toLowerCase().replace(/^#/, '').replace(/\s+/g, '-');
  const valid = /^[a-z0-9][a-z0-9_-]{0,63}$/.test(slug);
  const people = members.filter(m => m.id !== view.me && m.status === 'active');
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!valid) return;
    const result = await create.call({ name: slug, topic, member_ids: [...chosen] });
    if (result.ok) onCreated(result.value.id);
  }
  return createPortal(
    <DialogShell title="New channel" busy={create.pending} onClose={onClose}>
      <form className="assistant-form ima-newchan" onSubmit={event => { void submit(event); }} data-testid="im-new-channel">
        <label className="field"><span className="field-lbl">Name</span>
          <input className="input" value={name} onChange={e => setName(e.target.value)} placeholder="release-notes" autoFocus data-testid="im-new-channel-name" />
          {name && !valid && <span className="assistant-form-note">Lowercase letters, numbers, - and _.</span>}
        </label>
        <label className="field"><span className="field-lbl">Topic</span>
          <input className="input" value={topic} onChange={e => setTopic(e.target.value)} placeholder="Optional" />
        </label>
        <div className="field"><span className="field-lbl">Members</span>
          <div className="ima-newchan-list">
            {people.map(member => (
              <label key={member.id} className="ima-newchan-row">
                <input type="checkbox" checked={chosen.has(member.id)} onChange={() => setChosen(prev => {
                  const next = new Set(prev);
                  if (next.has(member.id)) next.delete(member.id); else next.add(member.id);
                  return next;
                })} />
                <MemberAvatar member={member} size={20} /><span>{member.display_name}</span><MemberTags member={member} />
              </label>
            ))}
          </div>
        </div>
        <p className="coim-muted">Everyone in the channel sees its history. Bots in it reply only when @mentioned.</p>
        {create.error && <p className="assistant-form-error" role="alert">{failureMessage(create.error)}</p>}
        <div className="wsn-actions">
          <button type="button" className="btn sm ghost" onClick={onClose} disabled={create.pending}>Cancel</button>
          <button type="submit" className="btn sm primary" disabled={!valid || create.pending} data-testid="im-new-channel-create">Create</button>
        </div>
      </form>
    </DialogShell>,
    document.body,
  );
}
