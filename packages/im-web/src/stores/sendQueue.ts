import type { Message, SendMessageRequest } from '../api/contract';

export type DeliveryState = 'pending' | 'failed';
export type LocalMessage = Message & { delivery?: DeliveryState };
export const newClientMessageId = () => crypto.randomUUID();

export function optimisticMessage(request: SendMessageRequest, conversationId: string, memberId: string): LocalMessage {
  return {
    id: `local:${request.client_msg_id}`, conversation_id: conversationId, sender_member_id: memberId,
    client_msg_id: request.client_msg_id, kind: 'text', body: request.body, root_id: request.root_id,
    mentions: request.mentions, reply_count: 0, last_reply_at: null, also_send: request.also_send,
    created_at: new Date().toISOString(), edited_at: null, reactions: [], attachments: [], delivery: 'pending',
  };
}

function compareMessages(a: LocalMessage, b: LocalMessage): number {
  const byTime = a.created_at.localeCompare(b.created_at);
  return byTime !== 0 ? byTime : a.id.localeCompare(b.id);
}

export function reconcileMessage(messages: LocalMessage[], server: Message): LocalMessage[] {
  const copy = messages.filter(item => item.id !== server.id && !(server.client_msg_id && item.client_msg_id === server.client_msg_id));
  return [...copy, server].sort(compareMessages);
}

export function mergeMessages(existing: LocalMessage[], incoming: Message[]): LocalMessage[] {
  if (incoming.length === 0) return existing;
  let next = existing;
  for (const server of incoming) {
    next = next.filter(item => item.id !== server.id && !(server.client_msg_id && item.client_msg_id === server.client_msg_id));
    next.push(server);
  }
  return next.sort(compareMessages);
}

export async function deliver(messages: LocalMessage[], local: LocalMessage, send: (request: SendMessageRequest) => Promise<Message>, request: SendMessageRequest) {
  try {
    const server = await send(request);
    return reconcileMessage(messages, server);
  } catch (error) {
    return messages.map(item => item.client_msg_id === local.client_msg_id ? { ...item, delivery: 'failed' as const } : item);
  }
}
