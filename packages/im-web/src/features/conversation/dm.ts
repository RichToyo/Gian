import type { ConversationSummary, Member } from '../../api/contract';

export function isSecurityConversation(conversation: ConversationSummary): boolean {
  if (conversation.kind !== 'dm') return false;
  if (conversation.is_security) return true;
  if (conversation.dm_key?.startsWith('security:')) return true;
  if (conversation.name === 'Gian Security') return true;
  return conversation.members.some(member => member.kind === 'system' && member.handle === 'security');
}

function mergeMember(base: Member | undefined, extra: Member | undefined): Member | undefined {
  if (!base) return extra;
  if (!extra) return base;
  return {
    ...base,
    ...extra,
    metadata: extra.metadata !== undefined ? extra.metadata : base.metadata,
    presence: extra.presence !== undefined && extra.presence !== 'unknown' ? extra.presence : base.presence,
  };
}

export function resolveDmPeer(
  conversation: ConversationSummary,
  selfMemberId?: string,
  membersById?: Record<string, Member>,
): Member | undefined {
  if (conversation.kind !== 'dm' || isSecurityConversation(conversation)) return undefined;
  let candidate: Member | undefined;
  if (conversation.peer && conversation.peer.id !== selfMemberId) {
    candidate = conversation.peer;
  } else {
    candidate = conversation.members.find(member => member.id !== selfMemberId);
  }
  if (!candidate && conversation.dm_key && membersById) {
    const parts = conversation.dm_key.split(':');
    if (parts.length === 2) {
      const otherId = parts.find(id => id && id !== selfMemberId);
      if (otherId) candidate = membersById[otherId];
    }
  }
  if (!candidate) return undefined;
  return mergeMember(candidate, membersById?.[candidate.id]);
}

export function resolveDmLabel(
  conversation: ConversationSummary,
  selfMemberId?: string,
  membersById?: Record<string, Member>,
): string {
  if (isSecurityConversation(conversation)) return 'Gian Security';
  const peer = resolveDmPeer(conversation, selfMemberId, membersById);
  if (peer?.display_name) return peer.display_name;
  const trimmed = conversation.name?.trim();
  return trimmed || 'Direct message';
}
