import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, Info, Search, ShieldCheck } from 'lucide-react';
import { Link } from '../../app/router';
import type { ConversationSummary, Member, Message, MessageResponse, MessagesResponse, SendMessageRequest } from '../../api/contract';
import { api, isMock } from '../../api/http';
import fixture from '../../mocks/fixtures/messages.json';
import { useSession, hasCapability } from '../../stores/session';
import { MemberAvatar } from '../../components/MemberAvatar';
import { mergeMessages, optimisticMessage, reconcileMessage, type LocalMessage } from '../../stores/sendQueue';
import { ImComposer } from '../composer/ImComposer';
import { BotOfflineNotice } from '../bots/BotOfflineNotice';
import { MessageRow } from './MessageRow';
import { isSecurityConversation, resolveDmLabel, resolveDmPeer } from './dm';
import { ThreadPanel } from '../thread/ThreadPanel';

const NEAR_BOTTOM_PX = 120;
const LOAD_OLDER_TOP_PX = 80;

function isPersisted(message: LocalMessage): boolean {
  return !message.delivery && !message.id.startsWith('local:');
}

export function ConversationView({
  conversation,
  membersById,
  onInfo,
  realtimeTick = 0,
  threadRealtimeTick = 0,
}: {
  conversation: ConversationSummary;
  membersById?: Record<string, Member>;
  onInfo: () => void;
  realtimeTick?: number;
  threadRealtimeTick?: number;
}) {
  const { session } = useSession();
  const [messages, setMessages] = useState<LocalMessage[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [nearBottom, setNearBottom] = useState(true);
  const [thread, setThread] = useState<Message | null>(null);
  const [search, setSearch] = useState(false);
  const [query, setQuery] = useState('');

  const scroller = useRef<HTMLDivElement>(null);
  const requests = useRef(new Map<string, SendMessageRequest>());
  const messagesRef = useRef<LocalMessage[]>([]);
  messagesRef.current = messages;
  const nearBottomRef = useRef(true);
  const mountedConvRef = useRef(conversation.id);
  const loadSeqRef = useRef(0);
  const loadingRef = useRef(false);
  const reloadQueuedRef = useRef(false);
  const loadingOlderRef = useRef(false);
  const initialLoadedRef = useRef(false);
  const pendingScrollRef = useRef<'none' | 'jump-bottom' | 'preserve-older'>('none');
  const prevScrollHeightRef = useRef(0);
  const realtimeTickRef = useRef(realtimeTick);
  realtimeTickRef.current = realtimeTick;
  const lastHandledTickRef = useRef(realtimeTick);
  const readCursorIdRef = useRef<string | null>(conversation.read_cursor?.last_read_message_id ?? null);
  readCursorIdRef.current = conversation.read_cursor?.last_read_message_id ?? null;
  const lastMarkedReadRef = useRef<string | null>(conversation.read_cursor?.last_read_message_id ?? null);

  const security = isSecurityConversation(conversation);
  const dmPeer = resolveDmPeer(conversation, session?.member.id, membersById);
  const name = conversation.kind === 'channel' ? `#${conversation.name}` : resolveDmLabel(conversation, session?.member.id, membersById);
  const dmSubtitle = (() => {
    if (security) return 'System notifications';
    if (dmPeer) {
      const parts: string[] = [];
      if (dmPeer.handle) parts.push(`@${dmPeer.handle}`);
      if (dmPeer.presence === 'online') parts.push('Online');
      else if (dmPeer.presence === 'offline') parts.push('Offline');
      if (parts.length > 0) return parts.join(' \u00b7 ');
    }
    return name === 'Direct message' ? '' : 'Direct message';
  })();
  const subtitle = conversation.kind === 'channel'
    ? (conversation.topic ? `${conversation.members.length} members \u00b7 ${conversation.topic}` : `${conversation.members.length} members`)
    : dmSubtitle;

  const markLatestRead = useCallback((list: LocalMessage[]) => {
    if (isMock || !session || document.visibilityState === 'hidden' || !nearBottomRef.current) return;
    let latest: LocalMessage | undefined;
    for (let i = list.length - 1; i >= 0; i--) {
      const candidate = list[i]!;
      if (isPersisted(candidate)) {
        latest = candidate;
        break;
      }
    }
    if (!latest) return;
    if (latest.id === lastMarkedReadRef.current) return;
    if (latest.id === readCursorIdRef.current) {
      lastMarkedReadRef.current = latest.id;
      return;
    }
    lastMarkedReadRef.current = latest.id;
    const targetId = latest.id;
    void api(`/conversations/${conversation.id}/read`, {
      method: 'POST',
      body: JSON.stringify({ last_read_message_id: targetId }),
    }).catch(() => {
      if (lastMarkedReadRef.current === targetId) {
        lastMarkedReadRef.current = readCursorIdRef.current;
      }
    });
  }, [conversation.id, session]);

  const loadLatest = useCallback(async (mode: 'initial' | 'refresh') => {
    if (mode === 'refresh' && loadingRef.current) {
      reloadQueuedRef.current = true;
      return;
    }
    const convId = conversation.id;
    const seq = ++loadSeqRef.current;
    loadingRef.current = true;
    try {
      const response = isMock
        ? fixture as unknown as MessagesResponse
        : await api<MessagesResponse>(`/conversations/${convId}/messages`);
      if (seq !== loadSeqRef.current || mountedConvRef.current !== convId) return;
      const incoming = response.messages.filter(
        message => message.conversation_id === convId && (!message.root_id || message.also_send),
      );
      if (mode === 'initial') {
        pendingScrollRef.current = 'jump-bottom';
        setHasMore(Boolean(response.has_more));
        initialLoadedRef.current = true;
        setMessages(previous => mergeMessages(previous.filter(item => item.delivery), incoming));
      } else {
        const wasNearBottom = nearBottomRef.current;
        setMessages(previous => {
          const next = mergeMessages(previous, incoming);
          if (
            wasNearBottom
            && (next.length > previous.length || next[next.length - 1]?.id !== previous[previous.length - 1]?.id)
          ) {
            pendingScrollRef.current = 'jump-bottom';
          }
          return next;
        });
        setThread(current => {
          if (!current) return null;
          const updated = incoming.find(message => message.id === current.id);
          return updated ? { ...current, ...updated } : current;
        });
      }
    } finally {
      if (mountedConvRef.current === convId && seq === loadSeqRef.current) {
        loadingRef.current = false;
        if (reloadQueuedRef.current) {
          reloadQueuedRef.current = false;
          void loadLatest('refresh');
        }
      }
    }
  }, [conversation.id]);

  const loadOlder = useCallback(async () => {
    if (isMock || loadingOlderRef.current || !hasMore) return;
    const oldest = messagesRef.current.find(isPersisted);
    if (!oldest) return;
    const convId = conversation.id;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    try {
      const response = await api<MessagesResponse>(
        `/conversations/${convId}/messages?before_id=${encodeURIComponent(oldest.id)}`,
      );
      if (mountedConvRef.current !== convId) return;
      const incoming = response.messages.filter(
        message => message.conversation_id === convId && (!message.root_id || message.also_send),
      );
      setHasMore(Boolean(response.has_more));
      if (incoming.length > 0) {
        prevScrollHeightRef.current = scroller.current?.scrollHeight ?? 0;
        pendingScrollRef.current = 'preserve-older';
        setMessages(previous => mergeMessages(previous, incoming));
      }
    } finally {
      if (mountedConvRef.current === convId) {
        loadingOlderRef.current = false;
        setLoadingOlder(false);
      }
    }
  }, [conversation.id, hasMore]);

  useEffect(() => {
    mountedConvRef.current = conversation.id;
    loadingRef.current = false;
    reloadQueuedRef.current = false;
    loadingOlderRef.current = false;
    initialLoadedRef.current = false;
    nearBottomRef.current = true;
    pendingScrollRef.current = 'none';
    lastHandledTickRef.current = realtimeTickRef.current;
    lastMarkedReadRef.current = readCursorIdRef.current;
    setMessages([]);
    setHasMore(false);
    setLoadingOlder(false);
    setNearBottom(true);
    setThread(null);
    void loadLatest('initial').catch(() => undefined);
    return () => {
      loadSeqRef.current += 1;
    };
  }, [conversation.id, loadLatest]);

  useEffect(() => {
    if (realtimeTick === lastHandledTickRef.current) return;
    lastHandledTickRef.current = realtimeTick;
    void loadLatest('refresh').catch(() => undefined);
  }, [realtimeTick, loadLatest]);

  useLayoutEffect(() => {
    const el = scroller.current;
    const action = pendingScrollRef.current;
    if (!el || action === 'none') return;
    pendingScrollRef.current = 'none';
    if (action === 'jump-bottom') {
      el.scrollTop = el.scrollHeight;
      nearBottomRef.current = true;
      setNearBottom(true);
    } else if (action === 'preserve-older') {
      const delta = el.scrollHeight - prevScrollHeightRef.current;
      if (delta > 0) el.scrollTop += delta;
    }
  }, [messages]);

  useEffect(() => {
    if (initialLoadedRef.current && nearBottom) {
      markLatestRead(messages);
    }
  }, [messages, nearBottom, markLatestRead]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'hidden' && initialLoadedRef.current && nearBottomRef.current) {
        markLatestRead(messagesRef.current);
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [markLatestRead]);

  const handleScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const isNear = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
    nearBottomRef.current = isNear;
    setNearBottom(previous => (previous === isNear ? previous : isNear));
    if (isNear && initialLoadedRef.current) {
      markLatestRead(messagesRef.current);
    }
    if (el.scrollTop <= LOAD_OLDER_TOP_PX && hasMore && !loadingOlderRef.current && initialLoadedRef.current) {
      void loadOlder().catch(() => undefined);
    }
  };

  const sendRequest = useCallback(async (request: SendMessageRequest) => {
    const result = isMock
      ? { message: { ...optimisticMessage(request, conversation.id, session!.member.id), id: `mock:${request.client_msg_id}`, delivery: undefined } } as MessageResponse
      : await api<MessageResponse>(`/conversations/${conversation.id}/messages`, { method: 'POST', body: JSON.stringify(request) });
    return result.message;
  }, [conversation.id, session]);

  const transmit = useCallback(async (request: SendMessageRequest, showInMain = true) => {
    requests.current.set(request.client_msg_id, request);
    try {
      const server = await sendRequest(request);
      if (showInMain) {
        setMessages(previous => reconcileMessage(previous, server));
      }
      return server;
    } catch (error) {
      if (showInMain) {
        setMessages(previous => previous.map(message => message.client_msg_id === request.client_msg_id ? { ...message, delivery: 'failed' } : message));
      }
      throw error;
    }
  }, [sendRequest]);

  const send = (request: SendMessageRequest) => {
    const local = optimisticMessage(request, conversation.id, session!.member.id);
    pendingScrollRef.current = 'jump-bottom';
    setMessages(previous => [...previous, local]);
    void transmit(request, true).catch(() => undefined);
  };

  const sendReply = (request: SendMessageRequest): Promise<Message> => {
    const showInMain = Boolean(request.also_send);
    if (showInMain) {
      const local = optimisticMessage(request, conversation.id, session!.member.id);
      if (nearBottomRef.current) pendingScrollRef.current = 'jump-bottom';
      setMessages(previous => [...previous, local]);
    }
    return transmit(request, showInMain);
  };

  const shown = useMemo(() => query ? messages.filter(message => message.body.toLowerCase().includes(query.toLowerCase())) : messages, [messages, query]);

  return (
    <section className="conversation">
      <header className="conversation-header">
        <Link to="/" className="mobile-back" aria-label="Back to conversations"><ChevronLeft /></Link>
        {conversation.kind === 'dm' && (security
          ? <span className="avatar-wrap small"><span className="avatar small security-avatar" aria-hidden="true"><ShieldCheck size={14} /></span></span>
          : <MemberAvatar member={dmPeer} fallbackName={name} size="sm" showPresence />)}
        <div className="conversation-title"><strong>{name}</strong>{subtitle && <small>{subtitle}</small>}</div>
        {hasCapability(session, 'search') && <button aria-label="Search conversation" onClick={() => setSearch(!search)}><Search size={18} /></button>}
        <button aria-label="Conversation info" onClick={onInfo}><Info size={18} /></button>
      </header>
      {search && <div className="search-panel"><input autoFocus value={query} onChange={event => setQuery(event.target.value)} placeholder="Search this conversation" /><span>{shown.length} results</span></div>}
      <div className="message-list" ref={scroller} onScroll={handleScroll}>
        {hasMore && (
          <div className="load-older-wrap">
            <button type="button" className="text-button load-older-button" onClick={() => void loadOlder().catch(() => undefined)} disabled={loadingOlder}>
              {loadingOlder ? 'Loading older messages...' : 'Load older messages'}
            </button>
          </div>
        )}
        <div className="date-divider">Today</div>
        {shown.map((message, index) => (
          <Fragment key={message.id}>
            {index > 0 && shown[index - 1]?.id === conversation.read_cursor?.last_read_message_id && <div className="new-divider">New</div>}
            <MessageRow
              message={message}
              conversation={conversation}
              membersById={membersById}
              onThread={() => setThread(message)}
              onRetry={() => {
                const request = requests.current.get(message.client_msg_id);
                if (request) {
                  setMessages(previous => previous.map(item => item.id === message.id ? { ...item, delivery: 'pending' } : item));
                  void transmit(request, true).catch(() => undefined);
                }
              }}
              onDiscard={() => setMessages(previous => previous.filter(item => item.id !== message.id))}
              onChange={next => setMessages(previous => previous.map(item => item.id === next.id ? next : item))}
            />
          </Fragment>
        ))}
      </div>
      {!nearBottom && (
        <button
          type="button"
          className="scroll-pill"
          onClick={() => scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' })}
        >
          Jump to latest
        </button>
      )}
      <BotOfflineNotice conversation={conversation} />
      <ImComposer conversationId={conversation.id} conversationName={name} onSend={send} disabled={Boolean(conversation.archived_at)} />
      {thread && (
        <ThreadPanel
          conversation={conversation}
          membersById={membersById}
          root={thread}
          messages={messages}
          onClose={() => setThread(null)}
          onSend={sendReply}
          realtimeTick={threadRealtimeTick}
        />
      )}
    </section>
  );
}
