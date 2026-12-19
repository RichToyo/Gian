package im

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"sort"
	"strings"
)

type FollowedThreadRecord struct {
	Conversation Conversation
	Root         Message
	LatestReply  *Message
	ReplyCount   int
	Reason       string
}

func (s *Store) listFollowedThreadRecords(ctx context.Context, ownerMemberIDs []string, activeEnrollmentID string) ([]FollowedThreadRecord, error) {
	ids := DedupStrings(ownerMemberIDs)
	if len(ids) == 0 {
		return []FollowedThreadRecord{}, nil
	}
	ph := make([]string, len(ids))
	ownerArgs := make([]any, len(ids))
	for i, id := range ids {
		ph[i] = "?"
		ownerArgs[i] = id
	}
	ownerIn := strings.Join(ph, ",")
	args := append([]any{}, ownerArgs...)
	scopeClause := "COALESCE(es.scope, 'local') = 'local'"
	if activeEnrollmentID != "" {
		scopeClause = "(COALESCE(es.scope, 'local') = 'local' OR (es.scope = 'company' AND es.enrollment_id = ?))"
		args = append(args, activeEnrollmentID)
	}
	args = append(args, ownerArgs...)
	args = append(args, ownerArgs...)
	args = append(args, ownerArgs...)
	rows, err := s.reader.QueryContext(ctx, `
		SELECT DISTINCT r.id
		FROM im_messages r
		JOIN im_conversations c ON c.id = r.conversation_id
		JOIN im_conversation_members cm ON cm.conversation_id = c.id
		LEFT JOIN im_entity_scope es ON es.entity_kind = 'conversation' AND es.entity_id = c.id
		WHERE r.root_id IS NULL
		  AND cm.member_id IN (`+ownerIn+`)
		  AND `+scopeClause+`
		  AND (
		    EXISTS (SELECT 1 FROM im_messages reply WHERE reply.root_id = r.id)
		    OR r.sender_member_id IN (`+ownerIn+`)
		    OR EXISTS (SELECT 1 FROM json_each(r.mentions_json) mention WHERE mention.value IN (`+ownerIn+`))
		  )
	`, args...)
	if err != nil {
		return nil, err
	}
	rootIDs := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			_ = rows.Close()
			return nil, err
		}
		rootIDs = append(rootIDs, id)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return nil, err
	}
	_ = rows.Close()

	out := make([]FollowedThreadRecord, 0, len(rootIDs))
	for _, id := range rootIDs {
		record, err := s.followedThreadRecord(ctx, id, ownerMemberIDs)
		if err != nil {
			return nil, err
		}
		if record != nil {
			out = append(out, *record)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		left, right := out[i], out[j]
		leftAt, rightAt := left.Root.CreatedAt, right.Root.CreatedAt
		if left.LatestReply != nil {
			leftAt = left.LatestReply.CreatedAt
		}
		if right.LatestReply != nil {
			rightAt = right.LatestReply.CreatedAt
		}
		if leftAt != rightAt {
			return leftAt > rightAt
		}
		if left.Conversation.ID != right.Conversation.ID {
			return left.Conversation.ID < right.Conversation.ID
		}
		return left.Root.ID < right.Root.ID
	})
	return out, nil
}

func (s *Store) followedThreadRecord(ctx context.Context, rootID string, ownerMemberIDs []string) (*FollowedThreadRecord, error) {
	root, err := s.GetMessage(ctx, rootID)
	if err != nil || root == nil || root.RootID != nil {
		return nil, err
	}
	conv, err := s.GetConversation(ctx, root.ConversationID)
	if err != nil || conv == nil {
		return nil, err
	}
	visible, err := s.IsAnyMemberInConversation(ctx, conv.ID, ownerMemberIDs)
	if err != nil || !visible {
		return nil, err
	}
	rows, err := s.reader.QueryContext(ctx, `
		SELECT id, sender_member_id, mentions_json FROM im_messages WHERE root_id = ?
	`, rootID)
	if err != nil {
		return nil, err
	}
	ownerSet := map[string]bool{}
	for _, id := range ownerMemberIDs {
		ownerSet[id] = true
	}
	replyCount := 0
	ownerReplied := false
	mentioned := false
	for _, id := range root.Mentions {
		if ownerSet[id] {
			mentioned = true
		}
	}
	if ownerSet[root.SenderMemberID] {
		mentioned = false
	}
	for rows.Next() {
		var replyID, senderID, mentionsJSON string
		if err := rows.Scan(&replyID, &senderID, &mentionsJSON); err != nil {
			_ = rows.Close()
			return nil, err
		}
		replyCount++
		if ownerSet[senderID] {
			ownerReplied = true
		}
		var mentions []string
		if err := jsonUnmarshalStringArray(mentionsJSON, &mentions); err == nil {
			for _, id := range mentions {
				if ownerSet[id] {
					mentioned = true
				}
			}
		}
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return nil, err
	}
	_ = rows.Close()

	latest, err := s.latestThreadReply(ctx, rootID)
	if err != nil {
		return nil, err
	}
	reason := "manual"
	if ownerReplied {
		reason = "replied"
	} else if ownerSet[root.SenderMemberID] {
		reason = "started"
		if latest != nil && !ownerSet[latest.SenderMemberID] {
			reason = "bot_replied_to_owner_post"
		}
	} else if mentioned {
		reason = "mentioned"
	}
	return &FollowedThreadRecord{Conversation: *conv, Root: *root, LatestReply: latest, ReplyCount: replyCount, Reason: reason}, nil
}

func (s *Store) latestThreadReply(ctx context.Context, rootID string) (*Message, error) {
	row := s.reader.QueryRowContext(ctx, `
		SELECT m.id, m.remote_id, m.conversation_id, m.sender_member_id, m.root_id,
		       m.client_msg_id, m.body, m.mentions_json, m.sync_state, m.edited_at, m.created_at,
		       COALESCE(meta.reply_count, 0), meta.last_reply_at, meta.forward_json, COALESCE(meta.server_seq, 0),
		       COALESCE(m.broadcast_root_id, ''), COALESCE(m.broadcast_reply_id, '')
		FROM im_messages m
		LEFT JOIN im_message_meta meta ON meta.message_id = m.id
		WHERE m.root_id = ?
		ORDER BY m.created_at DESC, m.rowid DESC
		LIMIT 1
	`, rootID)
	msg, err := scanMessage(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &msg, nil
}

func jsonUnmarshalStringArray(raw string, out *[]string) error {
	return json.Unmarshal([]byte(raw), out)
}
