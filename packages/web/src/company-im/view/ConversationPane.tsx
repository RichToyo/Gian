/**
 * One company conversation (M1 + M3): header with the title ▾ menu (no
 * header buttons, no divider; Members opens under the title), the message
 * surface with the hover bar and inline edit, pending / unknown send
 * states, and the composer with the @ picker. Operations the adapter
 * can't run are hidden (`api.supports`).
 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Bookmark, BookmarkCheck, ChevronDown, CircleAlert, Copy, Forward, Hash, LoaderCircle, Link2, MessagesSquare, Pencil, SmilePlus, Users } from 'lucide-react';
import {
  failureMessage, invalidateCompanyIm, useCompanyImApi, useImAction, useImConversation, useImMessages, useImReactions, useImReceipts, useImDrafts, useImLater,
  type ImDelivery, type ImMember, type ImMessage, type ImReaction, type ImReceipt,
} from '../index.js';
import { useImView } from './context.js';
import { ImRichComposer } from './ImRichComposer.js';
import { MembersPopover } from './MembersPopover.js';
import { MessageBody, type LinkHandlers } from './MessageBody.js';
import { MessageComposer } from './MessageComposer.js';
import { conversationTitle, dayLabel, dmPeer, mentionsIn, startsGroup, timeLabel } from './model.js';
import { MemberAvatar, MemberTags, imToast } from './parts.js';
import { DispatchLines, ReceiptChips, WorkingBar } from './Receipts.js';
import { ForwardCardView, ForwardDialog, SelectionBar } from './Later.js';

const QUICK = ['👍', '✅', '👀'];
const PICKER = ['👍', '❤️', '😂', '🎉', '👀', '✅', '🙏'];

/** Why you can't post here, or null. */
export function sendBlock({ canSend, disconnected, me, peer }: { canSend: boolean; disconnected: boolean; me?: ImMember; peer?: ImMember }) {
  if (disconnected) return 'Sending waits until company IM reconnects.';
  if (me?.access === 'read_only') return 'You have read-only access on this server.';
  if (peer?.status === 'offboarded') return `${peer.display_name}’s account was deactivated. You can read this conversation but not reply.`;
  if (!canSend) return 'Sending from Gian isn’t available for company rooms yet.';
  return null;
}

export function ConversationPane({ conversationId, members, disconnected, links, threadOpen }: {
  conversationId: string; members: Map<string, ImMember>; disconnected: boolean; links: LinkHandlers; threadOpen?: string | null;
}) {
  const api = useCompanyImApi();
  const view = useImView();
  const me = view.me;
  const details = useImConversation(conversationId);
  const messages = useImMessages(conversationId);
  const [editing, setEditing] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const [delivery, setDelivery] = useState<Record<string, { state: ImDelivery; body: string }>>({});
  const scrollRef = useRef<HTMLDivElement>(null);
  const marked = useRef<string | null>(null);
  const send = useImAction((a, body: string, mentions: string[]) => a.send(conversationId, { body, mentions }));
  const edit = useImAction((a, id: string, body: string) => a.edit(conversationId, id, body));
  const conversation = details.data?.conversation;
  const roomMembers = details.data?.members ?? [];
  const all = useMemo(() => [...members.values()], [members]);
  const list = messages.data?.messages ?? [];
  const last = list.at(-1);
  const peer = conversation?.kind === 'dm' ? dmPeer(conversation, me, members) : undefined;
  const receipts = useImReceipts(api.supports('receipts') ? conversationId : null);
  const drafts = useImDrafts(api.supports('drafts'));
  const later = useImLater(api.supports('later'));
  const saved = useMemo(() => new Set((later.data ?? []).filter(i => !i.done).map(i => i.message.id)), [later.data]);
  const initialDraft = drafts.data?.find(d => d.conversation_id === conversationId && d.root_id === null)?.body;
  const [selecting, setSelecting] = useState<Set<string> | null>(null);
  const [forwarding, setForwarding] = useState(false);
  const toggleSelect = (id: string) => setSelecting(current => {
    const next = new Set(current ?? []);
    if (next.has(id)) next.delete(id); else if (next.size < 50) next.add(id);
    return next;
  });
  const receiptsFor = useMemo(() => {
    const map = new Map<string, ImReceipt[]>();
    for (const r of receipts.data ?? []) map.set(r.message_id, [...(map.get(r.message_id) ?? []), r]);
    return map;
  }, [receipts.data]);

  // Mark read through the newest message once it's on screen (S6 POST …/read).
  useEffect(() => {
    if (!last || marked.current === last.id || disconnected) return;
    marked.current = last.id;
    void api.markRead(conversationId, last.id).then(result => { if (result.ok) invalidateCompanyIm(); });
  }, [api, conversationId, last, disconnected]);
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [list.length, conversationId]);

  const title = conversation ? conversationTitle(conversation, me, members) : '';
  const blocked = sendBlock({ canSend: api.supports('send'), disconnected, me: members.get(me), peer });

  async function submit(markdown: string) {
    const result = await send.call(markdown, mentionsIn(markdown, all));
    if (!result.ok) { imToast(failureMessage(result.error)); return false; }
    if (result.value.delivery !== 'sent') setDelivery(d => ({ ...d, [result.value.message.id]: { state: result.value.delivery, body: markdown } }));
    return true;
  }

  return (
    <div className="ima-pane" data-testid="im-conversation" data-conversation={conversationId}>
      <header className="ima-head conv">
        {conversation?.kind === 'channel' ? <Hash aria-hidden className="ima-head-hash" />
          : peer ? <button type="button" className="ima-av-btn" onClick={event => view.openProfile(peer, event)} aria-label={`${peer.display_name} profile`}><MemberAvatar member={peer} size={26} /></button> : null}
        <div className="ima-title-wrap">
          <button type="button" className="ima-title" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu(v => !v)} data-testid="im-title">
            <h1>{title}</h1><ChevronDown aria-hidden />
          </button>
          {menu && (
            <div className="ima-menu" role="menu" data-testid="im-title-menu" onMouseLeave={() => setMenu(false)}>
              {conversation?.kind === 'channel' && (
                <button type="button" role="menuitem" onClick={() => { setMembersOpen(true); setMenu(false); }} data-testid="im-menu-members"><Users />Members · {roomMembers.length}</button>
              )}
              {peer && <button type="button" role="menuitem" onClick={event => { view.openProfile(peer, event); setMenu(false); }}><Users />View profile</button>}
              <button type="button" role="menuitem" onClick={() => { void navigator.clipboard?.writeText(conversation?.kind === 'channel' ? `#${title}` : title); setMenu(false); imToast('Name copied'); }}><Copy />Copy name</button>
              <button type="button" role="menuitem" onClick={() => { void navigator.clipboard?.writeText(`gian://im/company/${conversationId}`); setMenu(false); imToast('Link copied'); }}><Link2 />Copy link</button>
            </div>
          )}
          {membersOpen && conversation?.kind === 'channel' && (
            <MembersPopover conversationId={conversationId} members={roomMembers} directory={all} onClose={() => setMembersOpen(false)} />
          )}
        </div>
        {peer && <MemberTags member={peer} />}
        {conversation?.topic && <span className="ima-head-sub">{conversation.topic}</span>}
      </header>
      <div className="ima-scroll" ref={scrollRef}>
        <div className="ima-messages" data-testid="im-messages">
          {messages.error && <p className="ima-muted">{failureMessage(messages.error)}</p>}
          {messages.data?.has_more && <div className="ima-earlier">Earlier messages are on the server</div>}
          {list.map((message, i) => {
            const previous = list[i - 1];
            const showDay = !previous || dayLabel(previous.created_at) !== dayLabel(message.created_at);
            const state = delivery[message.id];
            return (
              <Fragment key={message.id}>
                {showDay && <div className="ima-day"><span>{dayLabel(message.created_at)}</span></div>}
                <MessageRow message={message} grouped={!showDay && !startsGroup(message, previous)} sender={members.get(message.sender_member_id)}
                            mine={message.sender_member_id === me} members={all} links={links} editing={editing === message.id}
                            selected={threadOpen === message.id || Boolean(selecting?.has(message.id))}
                            saved={saved.has(message.id)}
                            selectable={selecting !== null} onToggleSelect={() => toggleSelect(message.id)}
                            onForward={api.supports('forward') ? () => setSelecting(new Set([message.id])) : undefined}
                            memberMap={members}
                            receipts={receiptsFor.has(message.id) ? <>
                              <ReceiptChips receipts={receiptsFor.get(message.id)!} members={members} />
                              <DispatchLines conversationId={conversationId} receipts={receiptsFor.get(message.id)!} members={members} />
                            </> : null}
                            onEdit={() => setEditing(message.id)} onCancelEdit={() => setEditing(null)}
                            onSaveEdit={async body => {
                              const result = await edit.call(message.id, body);
                              if (result.ok) setEditing(null); else imToast(failureMessage(result.error));
                              return result.ok;
                            }}
                            footer={state && <DeliveryLine state={state.state} onSendAgain={() => {
                              setDelivery(d => { const next = { ...d }; delete next[message.id]; return next; });
                              void submit(state.body);
                            }} onDismiss={() => setDelivery(d => { const next = { ...d }; delete next[message.id]; return next; })} />} />
              </Fragment>
            );
          })}
        </div>
      </div>
      <div className="ima-composer">
        {selecting ? (
          <SelectionBar count={selecting.size} onCancel={() => setSelecting(null)} onForward={() => setForwarding(true)} />
        ) : <>
          <WorkingBar receipts={receipts.data ?? []} members={members} />
          <MessageComposer key={drafts.data ? 'ready' : 'loading'} conversationId={conversationId}
                           placeholder={conversation?.kind === 'channel' ? `Message #${title}` : `Message ${title}`}
                           onSubmit={submit} disabled={Boolean(blocked)} disabledNote={blocked} testId="im-composer"
                           draftRoot={null} initialDraft={initialDraft} />
        </>}
      </div>
      {forwarding && selecting && (
        <ForwardDialog sourceId={conversationId} selected={list.filter(m => selecting.has(m.id))} members={members}
                       onClose={() => setForwarding(false)}
                       onSent={destination => { setForwarding(false); setSelecting(null); view.openConversation(destination); }} />
      )}
    </div>
  );
}

/** Pending (accepted here, not yet confirmed) and unknown (ambiguous outcome) sends. */
export function DeliveryLine({ state, onSendAgain, onDismiss }: { state: ImDelivery; onSendAgain: () => void; onDismiss: () => void }) {
  if (state === 'sent') return null;
  if (state === 'pending') {
    return <div className="ima-delivery" data-state="pending" data-testid="im-delivery"><LoaderCircle className="spin" aria-hidden />Sending… it goes out when the server confirms.</div>;
  }
  return (
    <div className="ima-delivery" data-state="unknown" data-testid="im-delivery">
      <CircleAlert aria-hidden />Not confirmed. The server may or may not have it; check before sending again.
      <button type="button" className="ima-linkbtn" onClick={onSendAgain}>Send again</button>
      <button type="button" className="ima-linkbtn" onClick={onDismiss}>Dismiss</button>
    </div>
  );
}

function ReactionPicker({ reactions, me, returnTo, onPick, onClose }: {
  reactions: ImReaction[]; me: string; returnTo: RefObject<HTMLButtonElement | null>;
  onPick: (emoji: string) => void; onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLButtonElement>('button')?.focus();
    const onDown = (event: PointerEvent) => {
      if (ref.current?.contains(event.target as Node) || returnTo.current?.contains(event.target as Node)) return;
      onClose();
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [onClose, returnTo]);
  return (
    <div ref={ref} className="ima-reaction-picker" role="dialog" aria-label="Pick a reaction" data-testid="im-reaction-picker"
         onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); } }}>
      {PICKER.map(emoji => (
        <button key={emoji} type="button" aria-label={`React ${emoji}`}
                aria-pressed={Boolean(reactions.find(r => r.emoji === emoji)?.member_ids.includes(me))}
                onClick={() => { onPick(emoji); onClose(); }}>{emoji}</button>
      ))}
    </div>
  );
}

export function MessageRow({ message, grouped, sender, mine, members, links, editing, selected, onEdit, onCancelEdit, onSaveEdit, footer, inThread, receipts: receiptSlot,
  saved, selectable, onToggleSelect, onForward, memberMap: byId }: {
  message: ImMessage; grouped: boolean; sender: ImMember | undefined; mine: boolean; members: ImMember[]; links: LinkHandlers;
  editing: boolean; selected?: boolean; onEdit: () => void; onCancelEdit: () => void; onSaveEdit: (body: string) => Promise<boolean>;
  footer?: ReactNode; inThread?: boolean;
  /** M2 receipt chips and dispatch lines: shown before reactions (R4). */
  receipts?: ReactNode;
  /** M4: saved for later, multi-select for a merged forward. */
  saved?: boolean; selectable?: boolean; onToggleSelect?: () => void; onForward?: () => void;
  memberMap?: Map<string, ImMember>;
}) {
  const canLater = useCompanyImApi().supports('setLater');
  const later = useImAction((a, on: boolean) => a.setLater(message.conversation_id, message.id, on));
  const api = useCompanyImApi();
  const view = useImView();
  const canReact = api.supports('react');
  const canEdit = mine && api.supports('edit');
  const react = useImAction((a, emoji: string, on: boolean) => a.react(message.conversation_id, message.id, emoji, on));
  const reactions = useImReactions(canReact ? message.conversation_id : null, canReact ? message.id : null);
  const [optimisticReactions, setOptimisticReactions] = useState<ImReaction[] | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickerButton = useRef<HTMLButtonElement>(null);
  const reactionRequest = useRef(0);
  const currentReactions = optimisticReactions ?? reactions.data ?? [];
  const closePicker = useCallback(() => { setPickerOpen(false); pickerButton.current?.focus(); }, []);
  useEffect(() => setOptimisticReactions(null), [reactions.data]);
  const toggle = (emoji: string) => {
    const before = currentReactions;
    const on = !before.find(r => r.emoji === emoji)?.member_ids.includes(view.me);
    const next = before
      .map(r => ({ ...r, member_ids: r.member_ids.filter(id => id !== view.me) }))
      .filter(r => r.member_ids.length > 0);
    if (on) {
      const entry = next.find(r => r.emoji === emoji);
      if (entry) entry.member_ids.push(view.me); else next.push({ emoji, member_ids: [view.me] });
    }
    setOptimisticReactions(next);
    const request = ++reactionRequest.current;
    void react.call(emoji, on).then(result => {
      if (request !== reactionRequest.current) return;
      if (result.ok) setOptimisticReactions(result.value);
      else { setOptimisticReactions(before); imToast(failureMessage(result.error)); }
    });
  };
  const openSender = (event: React.MouseEvent) => { if (sender) view.openProfile(sender, event); };
  return (
    <article className={`ima-msg${grouped ? ' grouped' : ''}${editing ? ' editing' : ''}${selected ? ' selected' : ''}${saved ? ' saved' : ''}${selectable ? ' selectable' : ''}`}
             data-testid="im-message" data-message={message.id} onClick={selectable ? onToggleSelect : undefined}>
      {selectable && <span className={`coim-cbx ima-select${selected ? ' on' : ''}`} role="checkbox" aria-checked={Boolean(selected)} aria-label="Select message" data-testid="im-select">{selected && '✓'}</span>}
      <div className="ima-msg-gutter">{grouped ? <span className="ima-msg-hover-time">{timeLabel(message.created_at)}</span>
        : <button type="button" className="ima-av-btn" onClick={openSender} aria-label={`${sender?.display_name ?? 'Member'} profile`} tabIndex={-1}><MemberAvatar member={sender} size={32} /></button>}</div>
      <div className="ima-msg-main">
        {saved && <div className="ima-saved" data-testid="im-saved"><Bookmark aria-hidden />Saved for later</div>}
        {!grouped && (
          <div className="ima-msg-meta">
            <button type="button" className={`ima-sender${sender?.status === 'offboarded' ? ' gone' : ''}`} onClick={openSender} data-testid="im-sender">
              {sender?.display_name ?? 'Unknown member'}
            </button>
            {sender && <MemberTags member={sender} />}
            <span className="ima-time">{timeLabel(message.created_at)}</span>
          </div>
        )}
        {editing ? (
          <ImRichComposer mode="edit" placeholder="Edit message" initialMarkdown={message.body} onSubmit={onSaveEdit} onCancel={onCancelEdit} testId="im-edit" />
        ) : (
          <>
            <MessageBody body={message.body} members={members} links={{ ...links, onOpenMember: member => view.openProfile(member) }} />
            {message.edited_at && <span className="ima-edited">(edited)</span>}
            {message.forward && byId && <ForwardCardView card={message.forward} members={byId} links={links} />}
          </>
        )}
        {receiptSlot}
        {currentReactions.length > 0 && (
          <div className="ima-reactions">
            {currentReactions.map(r => (
              <button key={r.emoji} type="button" className={`ima-reaction${r.member_ids.includes(view.me) ? ' mine' : ''}`}
                      aria-label={`React ${r.emoji}`} aria-pressed={r.member_ids.includes(view.me)} onClick={() => toggle(r.emoji)}>
                {r.emoji}<span>{r.member_ids.length}</span>
              </button>
            ))}
          </div>
        )}
        {!inThread && message.reply_count > 0 && (
          <button type="button" className="ima-replies" data-testid="im-replies" data-root={message.id}
                  onClick={() => view.openThread(message.conversation_id, message.id)}>
            <MessagesSquare aria-hidden />{message.reply_count} {message.reply_count === 1 ? 'reply' : 'replies'}
            {message.last_reply_at && <span className="ima-time">Last reply {timeLabel(message.last_reply_at)}</span>}
          </button>
        )}
        {footer}
      </div>
      {!editing && !selectable && (
        <div className="ima-hover" role="toolbar" aria-label="Message actions" data-testid="im-hover-bar">
          {canReact && QUICK.map(emoji => <button key={emoji} type="button" aria-label={`React ${emoji}`} onClick={() => toggle(emoji)}>{emoji}</button>)}
          {canReact && <>
            <button ref={pickerButton} type="button" aria-label="Add reaction" title="Add reaction" aria-expanded={pickerOpen}
                    aria-haspopup="dialog" data-testid="im-hover-react" onClick={() => setPickerOpen(open => !open)}><SmilePlus /></button>
            {pickerOpen && <ReactionPicker reactions={currentReactions} me={view.me} returnTo={pickerButton}
                                           onPick={toggle} onClose={closePicker} />}
          </>}
          {!inThread && (
            <button type="button" aria-label="Reply in thread" title="Reply in thread" data-testid="im-hover-thread"
                    onClick={() => view.openThread(message.conversation_id, message.id)}><MessagesSquare /></button>
          )}
          <button type="button" aria-label="Copy" title="Copy" onClick={() => { void navigator.clipboard?.writeText(message.body); imToast('Copied'); }}><Copy /></button>
          {canEdit && <button type="button" aria-label="Edit" title="Edit" onClick={onEdit} data-testid="im-hover-edit"><Pencil /></button>}
          {canLater && !inThread && (
            <button type="button" aria-label={saved ? 'Remove from Later' : 'Save for later'} title={saved ? 'Remove from Later' : 'Save for later'}
                    data-testid="im-hover-later" onClick={() => void later.call(!saved)}>{saved ? <BookmarkCheck /> : <Bookmark />}</button>
          )}
          {onForward && <button type="button" aria-label="Forward" title="Forward" onClick={onForward} data-testid="im-hover-forward"><Forward /></button>}
        </div>
      )}
    </article>
  );
}
