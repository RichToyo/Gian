package im

import "context"

// IsOwnerSoloChannel verifies the owner message and the exact roster of the
// triggering channel. Local channels are never discoverable. Company privacy
// and membership must come from a fresh response for this enrollment.
func (s *Service) IsOwnerSoloChannel(ctx context.Context, botID, channelID, triggerID string) bool {
	if botID == "" || channelID == "" || triggerID == "" {
		return false
	}
	scope, enrollment, err := s.store.GetConversationScope(ctx, channelID)
	if err != nil {
		return false
	}
	if scope == ScopeLocal {
		var private bool
		err = s.store.reader.QueryRowContext(ctx, `
   SELECT COUNT(*) = 2
     AND COUNT(CASE WHEN m.kind = 'bot' AND m.local_bot_id = ? AND m.is_local = 1 AND m.status = 'active' THEN 1 END) = 1
     AND COUNT(CASE WHEN m.kind = 'human' AND m.id = ? AND m.is_local = 1 AND m.status = 'active' AND msg.sender_member_id = m.id THEN 1 END) = 1
   FROM im_conversations c
   JOIN im_entity_scope s ON s.entity_kind = 'conversation' AND s.entity_id = c.id AND s.scope = 'local'
   JOIN im_messages msg ON msg.conversation_id = c.id AND msg.id = ?
   JOIN im_conversation_members cm ON cm.conversation_id = c.id
   LEFT JOIN im_members m ON m.id = cm.member_id
   LEFT JOIN im_conversation_meta meta ON meta.conversation_id = c.id
   WHERE c.id = ? AND c.kind = 'channel' AND c.remote_id IS NULL AND c.sync_state = 'local_only' AND meta.archived_at IS NULL
  `, botID, s.localOwner.ID, triggerID, channelID).Scan(&private)
		return err == nil && private
	}
	if scope != ScopeCompany || enrollment == "" {
		return false
	}
	opCtx, active, owner, _, done, err := s.trackRemoteOp(ctx)
	if err != nil {
		return false
	}
	defer done()
	if active != enrollment || owner == "" {
		return false
	}
	msg, err := s.store.GetMessage(opCtx, triggerID)
	if err != nil || msg == nil || msg.ConversationID != channelID || msg.SenderMemberID != owner {
		return false
	}
	bot, err := s.store.GetBotSync(opCtx, botID)
	if err != nil || bot == nil || bot.SyncState != BotSyncActive || bot.RemoteMemberID == "" || bot.RemoteMemberID == owner {
		return false
	}
	remote, err := s.store.ResolveRemoteIDStrict(opCtx, "conversation", channelID)
	if err != nil {
		return false
	}
	detail, err := s.client.GetConversation(opCtx, remote)
	if err != nil || opCtx.Err() != nil {
		return false
	}
	conv := detail.Conversation
	if conv.ID != remote || conv.Kind != ConversationKindChannel || conv.ArchivedAt != nil || conv.Discoverable || len(detail.Members) != 2 {
		return false
	}
	first, second := detail.Members[0].MemberID, detail.Members[1].MemberID
	return (first == owner && second == bot.RemoteMemberID) || (second == owner && first == bot.RemoteMemberID)
}
