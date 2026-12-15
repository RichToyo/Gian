/**
 * The Thread drawer (M3) in the shared right slot: the root, its replies
 * (S6 GET …/threads/:rootId) and a reply composer with "Also send to
 * #channel". In a narrow window it overlays the conversation (Q24).
 */
import { useMemo, useState } from 'react';
import { X } from 'lucide-react';
import {
  failureMessage, useCompanyImApi, useImAction, useImConversation, useImDrafts, useImMessages, useImThread, type ImDelivery, type ImMember,
} from '../index.js';
import { DeliveryLine, MessageRow, sendBlock } from './ConversationPane.js';
import { useImView } from './context.js';
import type { LinkHandlers } from './MessageBody.js';
import { MessageComposer } from './MessageComposer.js';
import { conversationTitle, dmPeer, mentionsIn, startsGroup } from './model.js';
import { imToast } from './parts.js';

export function ThreadDrawer({ conversationId, rootId, members, disconnected, links, onClose }: {
  conversationId: string; rootId: string; members: Map<string, ImMember>; disconnected: boolean; links: LinkHandlers; onClose: () => void;
}) {
  const api = useCompanyImApi();
  const view = useImView();
  const details = useImConversation(conversationId);
  const thread = useImThread(conversationId, rootId);
  const top = useImMessages(conversationId, 100);
  const [alsoSend, setAlsoSend] = useState(false);
  const drafts = useImDrafts(api.supports('drafts'));
  const initialDraft = drafts.data?.find(d => d.conversation_id === conversationId && d.root_id === rootId)?.body;
  const [editing, setEditing] = useState<string | null>(null);
  const [delivery, setDelivery] = useState<Record<string, { state: ImDelivery; body: string }>>({});
  const all = useMemo(() => [...members.values()], [members]);
  const reply = useImAction((a, body: string, mentions: string[], also: boolean) =>
    a.send(conversationId, { body, mentions, root_id: rootId, also_send_to_channel: also }));
  const edit = useImAction((a, id: string, body: string) => a.edit(conversationId, id, body));
  const conversation = details.data?.conversation;
  const root = top.data?.messages.find(m => m.id === rootId);
  const replies = thread.data?.messages ?? [];
  const title = conversation ? conversationTitle(conversation, view.me, members) : '';
  const channel = conversation?.kind === 'channel';
  const blocked = sendBlock({ canSend: api.supports('send'), disconnected, me: members.get(view.me),
    peer: conversation?.kind === 'dm' ? dmPeer(conversation, view.me, members) : undefined });

  async function submit(markdown: string) {
    const result = await reply.call(markdown, mentionsIn(markdown, all), alsoSend);
    if (!result.ok) { imToast(failureMessage(result.error)); return false; }
    if (result.value.delivery !== 'sent') setDelivery(d => ({ ...d, [result.value.message.id]: { state: result.value.delivery, body: markdown } }));
    return true;
  }
  const row = (message: typeof replies[number], grouped: boolean) => (
    <MessageRow key={message.id} message={message} grouped={grouped} sender={members.get(message.sender_member_id)} inThread
                mine={message.sender_member_id === view.me} members={all} links={links} editing={editing === message.id}
                onEdit={() => setEditing(message.id)} onCancelEdit={() => setEditing(null)}
                onSaveEdit={async body => {
                  const result = await edit.call(message.id, body);
                  if (result.ok) setEditing(null); else imToast(failureMessage(result.error));
                  return result.ok;
                }}
                footer={delivery[message.id] && <DeliveryLine state={delivery[message.id]!.state}
                  onSendAgain={() => void submit(delivery[message.id]!.body)}
                  onDismiss={() => setDelivery(d => { const next = { ...d }; delete next[message.id]; return next; })} />} />
  );

  return (
    <aside className="ima-drawer" aria-label="Thread" data-testid="im-thread">
      <header className="ima-drawer-head">
        <b>Thread</b><span className="ima-muted-inline">{channel ? `#${title}` : title}</span><span className="fill" />
        <button type="button" className="ima-ibtn" aria-label="Close thread" onClick={onClose} data-testid="im-thread-close"><X /></button>
      </header>
      <div className="ima-scroll">
        <div className="ima-messages">
          {root && row(root, false)}
          <div className="ima-thread-count">{replies.length} {replies.length === 1 ? 'reply' : 'replies'}</div>
          {thread.error && <p className="ima-muted">{failureMessage(thread.error)}</p>}
          {replies.map((message, i) => row(message, !startsGroup(message, replies[i - 1]) && i > 0))}
        </div>
      </div>
      <div className="ima-composer">
        <MessageComposer key={drafts.data ? 'ready' : 'loading'} draftRoot={rootId} initialDraft={initialDraft}
                         conversationId={conversationId} placeholder="Reply…" onSubmit={submit} disabled={Boolean(blocked)} disabledNote={blocked}
                         testId="im-thread-composer"
                         extra={channel && !blocked ? (
                           <label className="ima-also"><input type="checkbox" checked={alsoSend} onChange={e => setAlsoSend(e.target.checked)} data-testid="im-also-send" />
                             Also send to #{title}</label>
                         ) : null} />
      </div>
    </aside>
  );
}
