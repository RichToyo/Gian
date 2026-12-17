/**
 * M4: Later (3b), Drafts (3c) and the merged forward (3a: selection bar,
 * Forward dialog with destination search and merged preview, and the
 * Merged Forward card). Later and Drafts are lists, not conversations:
 * no title menu.
 */
import { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Bookmark, Check, ChevronDown, Forward, Hash, MessagesSquare, PenLine, Search, Trash2, X } from 'lucide-react';
import { DialogShell } from '../../views/workspace-dialog.js';
import {
  MAX_FORWARD, failureMessage, useCompanyImApi, useImAction, useImConversations, useImDrafts, useImLater,
  type ImConversation, type ImForwardCard, type ImMember, type ImMessage,
} from '../index.js';
import { useImView } from './context.js';
import { MessageBody, type LinkHandlers } from './MessageBody.js';
import { conversationTitle, dayLabel, timeLabel } from './model.js';
import { HostBadge, MemberAvatar } from './parts.js';

function where(conversation: ImConversation | undefined, me: string, members: Map<string, ImMember>, threadRoot?: string | null) {
  if (!conversation) return 'a conversation';
  const title = conversationTitle(conversation, me, members);
  const name = conversation.kind === 'channel' ? `#${title}` : title;
  return threadRoot ? `Thread in ${name}` : name;
}
function ago(iso: string) {
  const day = dayLabel(iso);
  return `${day === 'Today' ? '' : `${day}, `}${timeLabel(iso)}`;
}

export function LaterPane({ members }: { members: Map<string, ImMember> }) {
  const view = useImView();
  const later = useImLater();
  const rooms = useImConversations();
  const [showDone, setShowDone] = useState(false);
  const done = useImAction((api, id: string, value: boolean) => api.setLaterDone(id, value));
  const remove = useImAction((api, cid: string, mid: string) => api.setLater(cid, mid, false));
  const byId = new Map((rooms.data?.conversations ?? []).map(r => [r.conversation.id, r.conversation]));
  const items = later.data ?? [];
  const open = items.filter(i => !i.done);
  const completed = items.filter(i => i.done);
  const all = [...members.values()];
  const row = (item: typeof items[number]) => {
    const sender = members.get(item.message.sender_member_id);
    return (
      <article key={item.id} className={`ima-hitem${item.done ? ' done' : ''}`} data-testid="im-later-item">
        <MemberAvatar member={sender} size={32} />
        <div className="ima-hitem-b">
          <div className="ima-hitem-src">{item.message.root_id ? <MessagesSquare aria-hidden /> : <Hash aria-hidden />}
            {where(byId.get(item.conversation_id), view.me, members, item.message.root_id)}</div>
          <div className="ima-msg-meta"><b>{sender?.display_name ?? 'Someone'}</b>{sender && <HostBadge member={sender} />}<span className="ima-time">{ago(item.message.created_at)}</span></div>
          <div className="ima-snippet"><MessageBody body={item.message.body} members={all} links={{}} /></div>
        </div>
        <div className="ima-hitem-acts">
          <button type="button" className="btn sm secondary" onClick={() => view.openConversation(item.conversation_id)}>Open</button>
          <button type="button" className="btn sm ghost" onClick={() => void done.call(item.id, !item.done)} data-testid="im-later-done">
            <Check aria-hidden />{item.done ? 'Not done' : 'Done'}</button>
          <button type="button" className="ima-ibtn" aria-label="Remove from Later" onClick={() => void remove.call(item.conversation_id, item.message.id)}><X /></button>
        </div>
      </article>
    );
  };
  return (
    <div className="ima-pane ima-utility-pane" data-testid="im-later">
      <header className="ima-head"><Bookmark aria-hidden /><h1>Later</h1><span className="ima-head-sub">Messages you saved</span></header>
      <div className="ima-scroll"><div className="ima-home">
        {later.error ? <p className="ima-muted">{later.error.code === 'UNSUPPORTED' ? 'Later isn’t available for company rooms yet.' : failureMessage(later.error)}</p>
          : open.length === 0 && !later.loading ? <p className="ima-muted" data-testid="im-later-empty">Nothing saved for later. Save a message from its hover bar.</p>
          : open.map(row)}
        {completed.length > 0 && (
          <section className="ima-hgroup">
            <button type="button" className="ima-hgroup-k ima-collapse" aria-expanded={showDone} onClick={() => setShowDone(v => !v)} data-testid="im-later-completed">
              <ChevronDown className={showDone ? '' : 'closed'} aria-hidden />Completed<span className="ima-count soft">{completed.length}</span>
            </button>
            {showDone && completed.map(row)}
          </section>
        )}
      </div></div>
    </div>
  );
}

export function DraftsPane({ members, onResume }: { members: Map<string, ImMember>; onResume: (conversationId: string, rootId: string | null) => void }) {
  const view = useImView();
  const drafts = useImDrafts();
  const rooms = useImConversations();
  const discard = useImAction((api, cid: string, root: string | null) => api.saveDraft(cid, root, ''));
  const byId = new Map((rooms.data?.conversations ?? []).map(r => [r.conversation.id, r.conversation]));
  const list = drafts.data ?? [];
  return (
    <div className="ima-pane ima-utility-pane" data-testid="im-drafts">
      <header className="ima-head"><PenLine aria-hidden /><h1>Drafts</h1><span className="ima-head-sub">Saved on this Mac’s Host as you type</span></header>
      <div className="ima-scroll"><div className="ima-home">
        {drafts.error ? <p className="ima-muted">{drafts.error.code === 'UNSUPPORTED' ? 'Drafts aren’t available for company rooms yet.' : failureMessage(drafts.error)}</p>
          : list.length === 0 && !drafts.loading ? <p className="ima-muted" data-testid="im-drafts-empty">No drafts.</p>
          : list.map(draft => (
            <article key={`${draft.conversation_id}:${draft.root_id ?? ''}`} className="ima-hitem" data-testid="im-draft-item">
              <span className="ima-chan-ic"><PenLine aria-hidden /></span>
              <div className="ima-hitem-b">
                <div className="ima-hitem-src">{draft.root_id ? <MessagesSquare aria-hidden /> : <Hash aria-hidden />}
                  {where(byId.get(draft.conversation_id), view.me, members, draft.root_id)}<span className="ima-time">· edited {ago(draft.updated_at)}</span></div>
                <div className="ima-snippet">{draft.body}</div>
              </div>
              <div className="ima-hitem-acts">
                <button type="button" className="btn sm secondary" onClick={() => onResume(draft.conversation_id, draft.root_id)} data-testid="im-draft-resume">Resume</button>
                <button type="button" className="ima-ibtn" aria-label="Discard draft" onClick={() => void discard.call(draft.conversation_id, draft.root_id)} data-testid="im-draft-discard"><Trash2 /></button>
              </div>
            </article>
          ))}
      </div></div>
    </div>
  );
}

/** The composer's place while messages are selected: "N selected · Merge & Forward · Cancel". */
export function SelectionBar({ count, onForward, onCancel }: { count: number; onForward: () => void; onCancel: () => void }) {
  return (
    <div className="ima-selbar" data-testid="im-selection-bar">
      <b>{count} selected</b><span className="ima-muted-inline">Up to {MAX_FORWARD}</span><span className="fill" />
      <button type="button" className="btn sm ghost" onClick={onCancel}>Cancel</button>
      <button type="button" className="btn sm primary" disabled={count === 0} onClick={onForward} data-testid="im-merge-forward"><Forward aria-hidden />Merge &amp; Forward</button>
    </div>
  );
}

export function ForwardDialog({ sourceId, selected, members, onClose, onSent }: {
  sourceId: string; selected: ImMessage[]; members: Map<string, ImMember>; onClose: () => void; onSent: (destination: string) => void;
}) {
  const view = useImView();
  const rooms = useImConversations();
  const [query, setQuery] = useState('');
  const [target, setTarget] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const forward = useImAction((api, destination: string) => api.forward({
    source_conversation_id: sourceId, message_ids: selected.map(m => m.id), destination_conversation_id: destination, note,
  }));
  const list = (rooms.data?.conversations ?? []).map(r => r.conversation);
  const source = list.find(c => c.id === sourceId);
  const q = query.trim().toLowerCase();
  const options = list.filter(c => !q || conversationTitle(c, view.me, members).toLowerCase().includes(q));
  const participants = useMemo(() => [...new Set(selected.map(m => members.get(m.sender_member_id)?.display_name ?? 'Someone'))], [selected, members]);
  const group = (kind: 'dm' | 'channel', label: string) => {
    const rows = options.filter(c => c.kind === kind);
    if (!rows.length) return null;
    return (
      <div className="ima-fwd-group"><div className="ima-fwd-k">{label}</div>
        {rows.map(c => (
          <button key={c.id} type="button" className={`ima-fwd-dest${target === c.id ? ' on' : ''}`} onClick={() => setTarget(c.id)} data-testid={`im-forward-to-${c.id}`}>
            {c.kind === 'channel' ? <Hash aria-hidden /> : <MemberAvatar member={members.get(c.member_ids.find(id => id !== view.me) ?? '')} size={18} />}
            <span>{conversationTitle(c, view.me, members)}</span>{target === c.id && <Check aria-hidden className="ima-fwd-check" />}
          </button>
        ))}
      </div>
    );
  };
  return createPortal(
    <DialogShell title="Forward" busy={forward.pending} onClose={onClose}>
      <div className="ima-fwd" data-testid="im-forward-dialog">
        <label className="ima-search"><Search aria-hidden /><input value={query} onChange={e => setQuery(e.target.value)} placeholder="Search people and channels" aria-label="Destination" autoFocus /></label>
        <div className="ima-fwd-list">{group('dm', 'Direct messages')}{group('channel', 'Channels')}</div>
        <div className="ima-fwd-preview" data-testid="im-forward-preview">
          <div className="ima-fwd-k">Merged context · from {source ? where(source, view.me, members) : ''} · {selected.length} messages · {participants.join(', ')}</div>
          {selected.map(m => (
            <div key={m.id} className="ima-fwd-line"><b>{members.get(m.sender_member_id)?.display_name ?? 'Someone'}</b><span>{m.body.split('\n')[0]}</span></div>
          ))}
        </div>
        <textarea className="input ima-fwd-note" value={note} onChange={e => setNote(e.target.value)} placeholder="Add a note (optional, @mentions work)" rows={2} data-testid="im-forward-note" />
        <p className="coim-muted">Bots in the destination receive the full transcript.</p>
        {forward.error && <p className="coim-error" role="alert">{failureMessage(forward.error)}</p>}
        <div className="wsn-actions">
          <button type="button" className="btn sm ghost" onClick={onClose} disabled={forward.pending}>Cancel</button>
          <button type="button" className="btn sm primary" disabled={!target || forward.pending} data-testid="im-forward-send"
                  onClick={() => void forward.call(target!).then(result => { if (result.ok) onSent(target!); })}>Forward</button>
        </div>
      </div>
    </DialogShell>,
    document.body,
  );
}

export function ForwardCardView({ card, members, links }: { card: ImForwardCard; members: Map<string, ImMember>; links: LinkHandlers }) {
  const view = useImView();
  const [open, setOpen] = useState(false);
  const all = [...members.values()];
  return (
    <div className="ima-fcard" data-testid="im-forward-card">
      <div className="ima-fcard-h"><Forward aria-hidden /><b>Merged forward</b><span className="ima-muted-inline">from {card.source_title} · {card.messages.length} messages</span>
        <span className="fill" /><button type="button" className="ima-linkbtn" onClick={() => view.openConversation(card.source_conversation_id)}>Open in {card.source_title}</button></div>
      {(open ? card.messages : card.messages.slice(0, 2)).map((m, i) => (
        <div key={i} className="ima-fcard-line"><b>{members.get(m.sender_member_id)?.display_name ?? 'Someone'}</b>
          {open ? <MessageBody body={m.body} members={all} links={links} /> : <span>{m.body.split('\n')[0]}</span>}</div>
      ))}
      <button type="button" className="ima-linkbtn" onClick={() => setOpen(v => !v)} data-testid="im-forward-expand">
        {open ? 'Hide the full transcript' : 'Show the full transcript'}</button>
    </div>
  );
}

export function useLaterSupported(): boolean {
  return useCompanyImApi().supports('setLater');
}
