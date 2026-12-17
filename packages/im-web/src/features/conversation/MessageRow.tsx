import { useCallback, useMemo, useState } from 'react';
import { Copy, MessageSquare, Pencil, ShieldCheck } from 'lucide-react';
import type { AnswerAskRequest, ConversationSummary, Member, Message, Reaction } from '../../api/contract';
import { api, isMock } from '../../api/http';
import { MarkdownText } from '../../components/markdown/MarkdownText';
import { MemberAvatar } from '../../components/MemberAvatar';
import { useSession, hasCapability } from '../../stores/session';
import { AskCard } from '../ask/AskCard';
import { useAnswerAsk } from '../ask/useAnswerAsk';
import { AttachmentGrid } from '../attachments/AttachmentGrid';
import { Reactions } from '../reactions/ReactionPicker';
import { SecurityNoticeCard } from '../security/SecurityNoticeCard';
import type { LocalMessage } from '../../stores/sendQueue';

export function MessageRow({ message, conversation, membersById, onThread, onRetry, onDiscard, onChange }: {
  message: LocalMessage;
  conversation: ConversationSummary;
  membersById?: Record<string, Member>;
  onThread: () => void;
  onRetry: () => void;
  onDiscard: () => void;
  onChange: (message: Message) => void;
}) {
  const { session } = useSession();
  const [copied, setCopied] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const isSecurityNotice = message.kind === 'security_notice';
  const member = isSecurityNotice
    ? undefined
    : (conversation.members.find(item => item.id === message.sender_member_id)
      ?? membersById?.[message.sender_member_id]
      ?? (message.sender_member_id === session?.member.id ? session?.member : undefined));
  const answerAsk = useAnswerAsk(message.ask?.id ?? '');
  const answer = useCallback(async (request: AnswerAskRequest) => {
    if (!isMock) await answerAsk(request);
  }, [answerAsk]);
  const serverTimeOffsetMs = useMemo(() => session ? Date.parse(session.server_time) - Date.now() : 0, [session]);
  const react = (reactions: Reaction[]) => onChange({ ...message, reactions });
  const quickReact = async (emoji: string) => {
    const current = message.reactions.find(item => item.emoji === emoji);
    const on = !current?.mine;
    react(on ? current ? message.reactions.map(item => item.emoji === emoji ? { ...item, mine: true, count: item.count + 1 } : item) : [...message.reactions, { emoji, count: 1, mine: true, member_ids: [] }] : message.reactions.map(item => item.emoji === emoji ? { ...item, mine: false, count: Math.max(0, item.count - 1) } : item).filter(item => item.count));
    if (!isMock) { const result = await api<{ reactions: Reaction[] }>(`/conversations/${message.conversation_id}/messages/${message.id}/reactions`, { method: 'PUT', body: JSON.stringify({ emoji, on }) }); react(result.reactions); }
  };
  return <article className={`message-row ${message.delivery ?? ''} ${actionsOpen ? 'sheet-open' : ''}`} onContextMenu={event => { event.preventDefault(); setActionsOpen(true); }}>
    {isSecurityNotice ? <span className="avatar-wrap"><span className="avatar security-avatar" aria-hidden="true"><ShieldCheck size={18} /></span></span> : <MemberAvatar member={member} showPresence={member?.kind === 'bot'} />}<div className="message-content"><header><strong>{isSecurityNotice ? 'Gian Security' : (member?.display_name ?? 'Unknown member')}</strong>{!isSecurityNotice && member?.kind === 'bot' && <span className="tag">BOT</span>}<time>{new Date(message.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>{message.edited_at && <small>(edited)</small>}</header>
      {message.kind === 'security_notice' ? <SecurityNoticeCard message={message} /> : message.kind === 'ask' && message.ask && hasCapability(session, 'asks') ? <AskCard ask={message.ask} onAnswer={answer} serverTimeOffsetMs={serverTimeOffsetMs} onResolved={ask => onChange({ ...message, ask })} /> : <MarkdownText>{message.body}</MarkdownText>}
      <AttachmentGrid attachments={message.attachments} />
      {hasCapability(session, 'reactions') && !message.delivery && <Reactions conversationId={message.conversation_id} messageId={message.id} reactions={message.reactions} onChange={react} />}
      {message.delivery === 'failed' && <div className="send-error">Not sent <button onClick={onRetry}>Retry</button><button onClick={onDiscard}>Discard</button></div>}
      {message.reply_count > 0 && !message.root_id && <button className="thread-summary" onClick={onThread}>{message.reply_count} replies</button>}
    </div><div className="message-actions">{hasCapability(session, 'reactions') && <><button aria-label="React thumbs up" onClick={() => void quickReact('👍')}>👍</button><button aria-label="React done" onClick={() => void quickReact('✅')}>✅</button><button aria-label="React eyes" onClick={() => void quickReact('👀')}>👀</button></>}{!message.root_id && <button aria-label="Reply in thread" onClick={onThread}><MessageSquare size={16} /></button>}<button aria-label="Copy message" onClick={() => { void navigator.clipboard?.writeText(message.body); setCopied(true); setTimeout(() => setCopied(false), 1200); }}><Copy size={16} />{copied && <span>Copied</span>}</button>{hasCapability(session, 'edit') && message.sender_member_id === session?.member.id && <button aria-label="Edit message" onClick={async () => { const body = prompt('Edit message', message.body); if (!body || isMock) return; const result = await api<{ message: Message }>(`/conversations/${message.conversation_id}/messages/${message.id}`, { method: 'PATCH', body: JSON.stringify({ body, mentions: [] }) }); onChange(result.message); }}><Pencil size={16} /></button>}{actionsOpen && <button className="sheet-cancel" onClick={() => setActionsOpen(false)}>Cancel</button>}</div>
  </article>;
}
