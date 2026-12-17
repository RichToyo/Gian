import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { ConversationSummary, Member, Message, MessagesResponse, SendMessageRequest } from '../../api/contract';
import { api, isMock } from '../../api/http';
import { mergeMessages, optimisticMessage, reconcileMessage, type LocalMessage } from '../../stores/sendQueue';
import { useSession } from '../../stores/session';
import { ImComposer } from '../composer/ImComposer';
import { MessageRow } from '../conversation/MessageRow';
import { resolveDmLabel } from '../conversation/dm';

function isPersisted(message: LocalMessage): boolean {
  return !message.delivery && !message.id.startsWith('local:');
}

export function ThreadPanel({
  conversation,
  membersById,
  root,
  messages,
  onClose,
  onSend,
  realtimeTick = 0,
}: {
  conversation: ConversationSummary;
  membersById?: Record<string, Member>;
  root: Message;
  messages: LocalMessage[];
  onClose: () => void;
  onSend: (request: SendMessageRequest) => Promise<Message> | void;
  realtimeTick?: number;
}) {
  const { session } = useSession();
  const [replies, setReplies] = useState<LocalMessage[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);

  const scroller = useRef<HTMLDivElement>(null);
  const repliesRef = useRef<LocalMessage[]>([]);
  repliesRef.current = replies;
  const requests = useRef(new Map<string, SendMessageRequest>());
  const threadKey = `${conversation.id}:${root.id}`;
  const mountedKeyRef = useRef(threadKey);
  const loadSeqRef = useRef(0);
  const loadingRef = useRef(false);
  const reloadQueuedRef = useRef(false);
  const loadingOlderRef = useRef(false);
  const preserveScrollRef = useRef(false);
  const prevScrollHeightRef = useRef(0);
  const lastMarkedReadRef = useRef<string | null>(null);
  const realtimeTickRef = useRef(realtimeTick);
  realtimeTickRef.current = realtimeTick;
  const lastHandledTickRef = useRef(realtimeTick);

  const label = conversation.kind === 'channel' ? (conversation.name ?? '') : resolveDmLabel(conversation, session?.member.id, membersById);

  const loadReplies = useCallback(async (mode: 'initial' | 'refresh') => {
    if (isMock) return;
    if (mode === 'refresh' && loadingRef.current) {
      reloadQueuedRef.current = true;
      return;
    }
    const key = `${conversation.id}:${root.id}`;
    const seq = ++loadSeqRef.current;
    loadingRef.current = true;
    try {
      const response = await api<MessagesResponse>(
        `/conversations/${conversation.id}/messages?root_id=${encodeURIComponent(root.id)}`,
      );
      if (seq !== loadSeqRef.current || mountedKeyRef.current !== key) return;
      const incoming = response.messages.filter(
        message => message.conversation_id === conversation.id && message.root_id === root.id,
      );
      if (mode === 'initial') {
        setHasMore(Boolean(response.has_more));
        setReplies(previous => mergeMessages(previous.filter(item => item.delivery), incoming));
      } else {
        setReplies(previous => mergeMessages(previous, incoming));
      }
    } finally {
      if (mountedKeyRef.current === key && seq === loadSeqRef.current) {
        loadingRef.current = false;
        if (reloadQueuedRef.current) {
          reloadQueuedRef.current = false;
          void loadReplies('refresh').catch(() => undefined);
        }
      }
    }
  }, [conversation.id, root.id]);

  const loadOlder = useCallback(async () => {
    if (isMock || loadingOlderRef.current || !hasMore) return;
    const oldest = repliesRef.current.find(isPersisted);
    if (!oldest) return;
    const key = `${conversation.id}:${root.id}`;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      const response = await api<MessagesResponse>(
        `/conversations/${conversation.id}/messages?root_id=${encodeURIComponent(root.id)}&before_id=${encodeURIComponent(oldest.id)}`,
      );
      if (mountedKeyRef.current !== key) return;
      const incoming = response.messages.filter(
        message => message.conversation_id === conversation.id && message.root_id === root.id,
      );
      setHasMore(Boolean(response.has_more));
      if (incoming.length > 0) {
        prevScrollHeightRef.current = scroller.current?.scrollHeight ?? 0;
        preserveScrollRef.current = true;
        setReplies(previous => mergeMessages(previous, incoming));
      }
    } finally {
      if (mountedKeyRef.current === key) {
        loadingOlderRef.current = false;
        setLoadingOlder(false);
      }
    }
  }, [conversation.id, hasMore, root.id]);

  useEffect(() => {
    mountedKeyRef.current = threadKey;
    loadingRef.current = false;
    reloadQueuedRef.current = false;
    loadingOlderRef.current = false;
    preserveScrollRef.current = false;
    lastMarkedReadRef.current = null;
    lastHandledTickRef.current = realtimeTickRef.current;
    setHasMore(false);
    setLoadingOlder(false);
    if (isMock) {
      setReplies(messages.filter(message => message.root_id === root.id));
    } else {
      setReplies([]);
      void loadReplies('initial').catch(() => undefined);
    }
    return () => {
      loadSeqRef.current += 1;
    };
  }, [threadKey, root.id, loadReplies]);

  useEffect(() => {
    if (!isMock) return;
    setReplies(messages.filter(message => message.root_id === root.id));
  }, [messages, root.id]);

  useEffect(() => {
    if (realtimeTick === lastHandledTickRef.current) return;
    lastHandledTickRef.current = realtimeTick;
    void loadReplies('refresh').catch(() => undefined);
  }, [realtimeTick, loadReplies]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !preserveScrollRef.current) return;
    preserveScrollRef.current = false;
    const delta = el.scrollHeight - prevScrollHeightRef.current;
    if (delta > 0) el.scrollTop += delta;
  }, [replies]);

  useEffect(() => {
    if (isMock || !session || document.visibilityState === 'hidden') return;
    let latest: LocalMessage | undefined;
    for (let i = replies.length - 1; i >= 0; i--) {
      const candidate = replies[i]!;
      if (isPersisted(candidate)) {
        latest = candidate;
        break;
      }
    }
    if (!latest || latest.id === lastMarkedReadRef.current) return;
    lastMarkedReadRef.current = latest.id;
    void api(`/conversations/${conversation.id}/threads/${encodeURIComponent(root.id)}/read`, {
      method: 'POST',
      body: JSON.stringify({ last_read_message_id: latest.id }),
    }).catch(() => undefined);
  }, [conversation.id, replies, root.id, session]);

  const dispatchReply = useCallback(async (request: SendMessageRequest) => {
    requests.current.set(request.client_msg_id, request);
    try {
      const server = await onSend(request);
      if (server && mountedKeyRef.current === `${conversation.id}:${root.id}`) {
        setReplies(previous => reconcileMessage(previous, server));
      }
    } catch {
      if (mountedKeyRef.current === `${conversation.id}:${root.id}`) {
        setReplies(previous => previous.map(item => item.client_msg_id === request.client_msg_id ? { ...item, delivery: 'failed' } : item));
      }
    }
  }, [conversation.id, onSend, root.id]);

  const handleSend = (request: SendMessageRequest) => {
    const replyRequest: SendMessageRequest = { ...request, root_id: root.id };
    if (session && !isMock) {
      const local = optimisticMessage(replyRequest, conversation.id, session.member.id);
      setReplies(previous => [...previous, local]);
    }
    void dispatchReply(replyRequest);
  };

  const replyCount = Math.max(root.reply_count, replies.length);

  return (
    <aside className="thread-panel">
      <header>
        <div><strong>Thread</strong><small>in {label}</small></div>
        <button aria-label="Close thread" onClick={onClose}><X /></button>
      </header>
      <div className="thread-messages" ref={scroller}>
        <MessageRow message={root} conversation={conversation} membersById={membersById} onThread={() => undefined} onRetry={() => undefined} onDiscard={() => undefined} onChange={() => undefined} />
        <div className="date-divider">{replyCount} replies</div>
        {hasMore && (
          <div className="load-older-wrap">
            <button type="button" className="text-button load-older-button" onClick={() => void loadOlder().catch(() => undefined)} disabled={loadingOlder}>
              {loadingOlder ? 'Loading older replies...' : 'Load older replies'}
            </button>
          </div>
        )}
        {replies.map(message => (
          <MessageRow
            key={message.id}
            message={message}
            conversation={conversation}
            membersById={membersById}
            onThread={() => undefined}
            onRetry={() => {
              const request = requests.current.get(message.client_msg_id);
              if (request) {
                setReplies(previous => previous.map(item => item.id === message.id ? { ...item, delivery: 'pending' } : item));
                void dispatchReply(request);
              }
            }}
            onDiscard={() => setReplies(previous => previous.filter(item => item.id !== message.id))}
            onChange={next => setReplies(previous => previous.map(item => item.id === next.id ? next : item))}
          />
        ))}
      </div>
      <ImComposer conversationId={conversation.id} rootId={root.id} conversationName="Thread" onSend={handleSend} />
    </aside>
  );
}
