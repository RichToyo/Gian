package im

import (
	"context"
	"database/sql"
	"errors"
)

func (s *Service) botOwnedMessage(ctx context.Context, botMemberID, conversationID, messageID string) (*Message, error) {
	if !ValidateEntityID(botMemberID) || !ValidateEntityID(conversationID) || !ValidateEntityID(messageID) {
		return nil, NewHostError(HostErrInvalidArgument, nil)
	}
	member, err := s.store.GetMember(ctx, botMemberID)
	if err != nil {
		return nil, NewHostError(HostErrUnavailable, err)
	}
	if member == nil || member.Kind != MemberKindBot || member.Status != MemberStatusActive {
		return nil, NewHostError(HostErrNotFound, errors.New("active bot member not found"))
	}
	joined, err := s.store.IsConversationMember(ctx, conversationID, botMemberID)
	if err != nil {
		return nil, NewHostError(HostErrUnavailable, err)
	}
	if !joined {
		return nil, NewHostError(HostErrNotFound, errors.New("bot is not a conversation member"))
	}
	msg, err := s.store.GetMessage(ctx, messageID)
	if err != nil {
		return nil, NewHostError(HostErrUnavailable, err)
	}
	if msg == nil || msg.ConversationID != conversationID {
		return nil, NewHostError(HostErrNotFound, errors.New("message not found in conversation"))
	}
	if msg.SenderMemberID != botMemberID {
		return nil, NewHostError(HostErrLocalOnly, errors.New("bot can only modify its own messages"))
	}
	return msg, nil
}

// EditBotMessage edits a bot's own message without granting owner-message privileges.
func (s *Service) EditBotMessage(ctx context.Context, botMemberID, conversationID, messageID, body string) (Message, error) {
	if err := ValidateMessageBody(body); err != nil {
		return Message{}, err
	}
	msg, err := s.botOwnedMessage(ctx, botMemberID, conversationID, messageID)
	if err != nil {
		return Message{}, err
	}
	scope, _, err := s.store.GetConversationScope(ctx, conversationID)
	if err != nil {
		return Message{}, NewHostError(HostErrUnavailable, err)
	}
	var updated Message
	if scope == ScopeCompany {
		var edited bool
		updated, edited, err = s.store.UpdatePendingMessageBodyAndOutbox(ctx, conversationID, msg.ID, body)
		if err != nil {
			return Message{}, err
		}
		if !edited {
			return Message{}, NewHostError(HostErrUnsupported, errors.New("company IM does not support editing synced messages"))
		}
	} else {
		updated, err = s.store.UpdateMessageBody(withCompanyWriteGuard(ctx, s.closingWriteGuard()), conversationID, msg.ID, body)
		if err != nil {
			return Message{}, err
		}
	}
	s.broadcastMessageUpdated(updated)
	s.broadcastChanged("message", conversationID)
	return updated, nil
}

// DeleteBotMessage permanently deletes a local bot's own message and dependent local metadata.
func (s *Service) DeleteBotMessage(ctx context.Context, botMemberID, conversationID, messageID string) error {
	msg, err := s.botOwnedMessage(ctx, botMemberID, conversationID, messageID)
	if err != nil {
		return err
	}
	scope, _, err := s.store.GetConversationScope(ctx, conversationID)
	if err != nil {
		return NewHostError(HostErrUnavailable, err)
	}
	if scope != ScopeLocal {
		return NewHostError(HostErrUnsupported, errors.New("company IM does not support message deletion"))
	}
	if msg.ReplyCount > 0 {
		return NewHostError(HostErrBusy, errors.New("cannot delete a thread root with replies"))
	}
	err = s.store.withWriteTx(withCompanyWriteGuard(ctx, s.closingWriteGuard()), func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `DELETE FROM im_messages WHERE id = ? AND conversation_id = ? AND sender_member_id = ?`, msg.ID, conversationID, botMemberID)
		if err != nil {
			return err
		}
		n, err := res.RowsAffected()
		if err == nil && n != 1 {
			return NewHostError(HostErrNotFound, errors.New("message not found"))
		}
		return err
	})
	if err != nil {
		return err
	}
	s.broadcastChanged("message", conversationID)
	return nil
}
