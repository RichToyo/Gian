package im

import (
	"context"
	"database/sql"
	"strings"
)

type MessageSearchResult struct {
	EntryID   string  `json:"entryId"`
	SenderID  string  `json:"senderId"`
	Sender    string  `json:"sender"`
	Timestamp string  `json:"timestamp"`
	Snippet   string  `json:"snippet"`
	RootID    *string `json:"rootId"`
}

func searchMessages(ctx context.Context, reader *sql.DB, conversationID, query string) ([]MessageSearchResult, error) {
	rows, err := reader.QueryContext(ctx, `
		SELECT m.id, m.sender_member_id, COALESCE(sender.display_name, m.sender_member_id), m.created_at, m.body, m.root_id
		FROM im_messages AS m
		LEFT JOIN im_members AS sender ON sender.id = m.sender_member_id
		WHERE m.conversation_id = ? AND instr(lower(m.body), lower(?)) > 0
		ORDER BY m.created_at DESC, m.rowid DESC LIMIT 100
	`, conversationID, strings.TrimSpace(query))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	results := make([]MessageSearchResult, 0)
	for rows.Next() {
		var result MessageSearchResult
		if err := rows.Scan(&result.EntryID, &result.SenderID, &result.Sender, &result.Timestamp, &result.Snippet, &result.RootID); err != nil {
			return nil, err
		}
		results = append(results, result)
	}
	return results, rows.Err()
}

func (s *Store) SearchMessages(ctx context.Context, conversationID, query string) ([]MessageSearchResult, error) {
	return searchMessages(ctx, s.reader, conversationID, query)
}

func (s *Store) ArchiveConversation(ctx context.Context, conversationID string) error {
	_, err := s.writer.ExecContext(ctx, `
		INSERT INTO im_conversation_meta (conversation_id, archived_at) VALUES (?, datetime('now'))
		ON CONFLICT(conversation_id) DO UPDATE SET archived_at = excluded.archived_at
	`, conversationID)
	return err
}
