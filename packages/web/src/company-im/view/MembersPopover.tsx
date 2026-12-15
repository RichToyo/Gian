/**
 * Channel members (M3): who's in the room, Remove, and Add people or Bots
 * from the company directory. Hosted Bots show where they run; everyone
 * on the server can find a published Bot (Rev 6), so no extra opt-in here.
 */
import { useState } from 'react';
import { Search, UserPlus, X } from 'lucide-react';
import { failureMessage, useCompanyImApi, useImAction, type ImMember } from '../index.js';
import { useImView } from './context.js';
import { MemberAvatar, MemberTags } from './parts.js';

export function MembersPopover({ conversationId, members, directory, onClose }: {
  conversationId: string; members: ImMember[]; directory: ImMember[]; onClose: () => void;
}) {
  const api = useCompanyImApi();
  const view = useImView();
  const [query, setQuery] = useState('');
  const add = useImAction((a, ids: string[]) => a.addMembers(conversationId, ids));
  const remove = useImAction((a, id: string) => a.removeMember(conversationId, id));
  const inRoom = new Set(members.map(m => m.id));
  const q = query.trim().toLowerCase();
  const candidates = directory
    .filter(m => !inRoom.has(m.id) && m.status === 'active')
    .filter(m => !q || m.display_name.toLowerCase().includes(q) || m.handle.toLowerCase().includes(q))
    .slice(0, 6);
  const canAdd = api.supports('addMembers');
  const canRemove = api.supports('removeMember');
  const error = add.error ?? remove.error;
  return (
    <div className="ima-members" role="dialog" aria-label="Members" data-testid="im-members">
      <div className="ima-members-head"><b>Members · {members.length}</b><span className="fill" />
        <button type="button" className="ima-ibtn" aria-label="Close" onClick={onClose}><X /></button></div>
      <ul className="ima-members-list">
        {members.map(member => (
          <li key={member.id} className="ima-members-row" data-testid="im-member-row">
            <button type="button" className="ima-members-who" onClick={event => view.openProfile(member, event)}>
              <MemberAvatar member={member} size={24} /><span className="ima-members-name">{member.display_name}{member.id === view.me ? ' (you)' : ''}</span>
              <MemberTags member={member} />
            </button>
            {canRemove && member.id !== view.me && (
              <button type="button" className="btn sm ghost" disabled={remove.pending} onClick={() => void remove.call(member.id)}>Remove</button>
            )}
          </li>
        ))}
      </ul>
      {canAdd && (
        <div className="ima-members-add">
          <label className="ima-search"><Search aria-hidden />
            <input value={query} onChange={event => setQuery(event.target.value)} placeholder="Add people or bots" aria-label="Add people or bots" data-testid="im-members-search" />
          </label>
          {candidates.map(member => (
            <div key={member.id} className="ima-members-row cand">
              <span className="ima-members-who static"><MemberAvatar member={member} size={24} /><span className="ima-members-name">{member.display_name}</span><MemberTags member={member} /></span>
              <button type="button" className="btn sm secondary" disabled={add.pending} onClick={() => void add.call([member.id])} data-testid={`im-members-add-${member.handle}`}>
                <UserPlus aria-hidden />Add
              </button>
            </div>
          ))}
        </div>
      )}
      {error && <p className="coim-error" role="alert">{failureMessage(error)}</p>}
    </div>
  );
}
