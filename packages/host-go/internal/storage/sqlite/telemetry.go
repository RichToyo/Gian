package sqlite

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"
)

// MCPTraceEvent captures secret-free structural telemetry for a single MCP call.
// Raw parameter values, prompts, message bodies, tokens, cookies, screenshots,
// and file contents must never be placed in any field of this struct.
type MCPTraceEvent struct {
	SessionID string
	TurnID    string
	BotID     string
	Method    string
	ParamKeys []string
	OK        bool
	ErrorCode string
	LatencyMS int64
	CreatedAt time.Time
}

// TurnFeedbackEvent captures secret-free owner feedback bound to a turn.
type TurnFeedbackEvent struct {
	Kind      string // "reaction_add" | "reaction_remove" | "steer" | "stop"
	TurnID    string
	SessionID string
	BotID     string
	MessageID string
	Emoji     string
	ActorKind string // e.g. "owner" | "pa_bot"
	CreatedAt time.Time
}

// MessageTurnLink records which bot turn produced an outbound IM message.
type MessageTurnLink struct {
	MessageID      string
	ConversationID string
	TurnID         string
	SessionID      string
	BotID          string
	CreatedAt      string
}

func formatTelemetryTimestamp(t time.Time) string {
	if t.IsZero() {
		t = time.Now().UTC()
	}
	return t.UTC().Format(time.RFC3339Nano)
}

func nullableTrimmed(s string) sql.NullString {
	s = strings.TrimSpace(s)
	if s == "" {
		return sql.NullString{}
	}
	return sql.NullString{String: s, Valid: true}
}

// NormalizeFeedbackEmoji normalizes an emoji or shortcode into a bounded,
// secret-free token suitable for telemetry storage.
func NormalizeFeedbackEmoji(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	// Strip surrounding Slack colons if present (e.g. ":thumbsup:" -> "thumbsup").
	if len(s) > 2 && strings.HasPrefix(s, ":") && strings.HasSuffix(s, ":") {
		s = strings.TrimSpace(s[1 : len(s)-1])
	}
	if len(s) > 64 {
		s = s[:64]
	}
	return s
}

// RecordMCPTrace inserts a secret-free MCP telemetry row into trace_events.
func (db *DB) RecordMCPTrace(ctx context.Context, ev MCPTraceEvent) error {
	if db == nil || db.writer == nil {
		return nil
	}
	method := strings.TrimSpace(ev.Method)
	if method == "" {
		method = "unknown"
	}
	keys := make([]string, 0, len(ev.ParamKeys))
	for _, k := range ev.ParamKeys {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	paramKeysJSON, err := json.Marshal(keys)
	if err != nil {
		paramKeysJSON = []byte("[]")
	}

	okInt := 0
	if ev.OK {
		okInt = 1
	}
	latency := ev.LatencyMS
	if latency < 0 {
		latency = 0
	}
	errCode := strings.TrimSpace(ev.ErrorCode)
	if ev.OK {
		errCode = ""
	}
	createdAt := formatTelemetryTimestamp(ev.CreatedAt)

	dataPayload := map[string]any{
		"source":     "mcp",
		"param_keys": keys,
		"ok":         ev.OK,
		"latency_ms": latency,
	}
	if botID := strings.TrimSpace(ev.BotID); botID != "" {
		dataPayload["bot_id"] = botID
	}
	if errCode != "" {
		dataPayload["error_code"] = errCode
	}
	dataJSON, err := json.Marshal(dataPayload)
	if err != nil {
		dataJSON = []byte(`{"source":"mcp"}`)
	}

	id := uuid.NewString()
	db.writeMu.Lock()
	defer db.writeMu.Unlock()
	_, err = db.writer.ExecContext(ctx, `
		INSERT INTO trace_events (
			id, session_id, turn_id, bot_id, method, sequence,
			param_keys, ok, error_code, latency_ms, data_json, created_at
		) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
	`,
		id,
		strings.TrimSpace(ev.SessionID),
		nullableTrimmed(ev.TurnID),
		nullableTrimmed(ev.BotID),
		method,
		string(paramKeysJSON),
		okInt,
		nullableTrimmed(errCode),
		latency,
		string(dataJSON),
		createdAt,
	)
	return err
}

// LookupBotIDBySession resolves the active PA bot ID bound to sessionID, if any.
func (db *DB) LookupBotIDBySession(ctx context.Context, sessionID string) string {
	sid := strings.TrimSpace(sessionID)
	if db == nil || db.reader == nil || sid == "" {
		return ""
	}
	var botID string
	if err := db.reader.QueryRowContext(ctx, `
		SELECT id FROM pa_bots WHERE session_id = ? AND deleted_at IS NULL LIMIT 1
	`, sid).Scan(&botID); err != nil {
		return ""
	}
	return strings.TrimSpace(botID)
}

// LookupActiveTurnID resolves the currently running or waiting turn ID for sessionID.
func (db *DB) LookupActiveTurnID(ctx context.Context, sessionID string) string {
	sid := strings.TrimSpace(sessionID)
	if db == nil || db.reader == nil || sid == "" {
		return ""
	}
	var turnID string
	if err := db.reader.QueryRowContext(ctx, `
		SELECT id FROM turns
		WHERE session_id = ? AND status IN ('running', 'waiting_interaction')
		ORDER BY turn_number DESC
		LIMIT 1
	`, sid).Scan(&turnID); err != nil {
		return ""
	}
	return strings.TrimSpace(turnID)
}

// RecordTurnFirstReply sets turns.first_reply_at once for the first outbound bot
// reply produced during turnID. Subsequent calls for the same turn are no-ops.
func (db *DB) RecordTurnFirstReply(ctx context.Context, turnID string, at time.Time) error {
	tid := strings.TrimSpace(turnID)
	if db == nil || db.writer == nil || tid == "" {
		return nil
	}
	ts := formatTelemetryTimestamp(at)
	db.writeMu.Lock()
	defer db.writeMu.Unlock()
	_, err := db.writer.ExecContext(ctx, `
		UPDATE turns
		SET first_reply_at = COALESCE(first_reply_at, ?)
		WHERE id = ? AND first_reply_at IS NULL
	`, ts, tid)
	return err
}

// UpdateTurnMemoryInjectedBytes records the byte size of memory injected into turnID.
func (db *DB) UpdateTurnMemoryInjectedBytes(ctx context.Context, turnID string, byteCount int) error {
	tid := strings.TrimSpace(turnID)
	if db == nil || db.writer == nil || tid == "" || byteCount <= 0 {
		return nil
	}
	db.writeMu.Lock()
	defer db.writeMu.Unlock()
	_, err := db.writer.ExecContext(ctx, `
		UPDATE turns SET memory_injected_bytes = ? WHERE id = ?
	`, byteCount, tid)
	return err
}

// IncrementTurnMemoryReads increments turns.memory_reads for turnID.
func (db *DB) IncrementTurnMemoryReads(ctx context.Context, turnID string, delta int) error {
	tid := strings.TrimSpace(turnID)
	if db == nil || db.writer == nil || tid == "" || delta <= 0 {
		return nil
	}
	db.writeMu.Lock()
	defer db.writeMu.Unlock()
	_, err := db.writer.ExecContext(ctx, `
		UPDATE turns SET memory_reads = COALESCE(memory_reads, 0) + ? WHERE id = ?
	`, delta, tid)
	return err
}

// IncrementTurnMemorySearchHits increments turns.memory_search_hits for turnID.
func (db *DB) IncrementTurnMemorySearchHits(ctx context.Context, turnID string, delta int) error {
	tid := strings.TrimSpace(turnID)
	if db == nil || db.writer == nil || tid == "" || delta <= 0 {
		return nil
	}
	db.writeMu.Lock()
	defer db.writeMu.Unlock()
	_, err := db.writer.ExecContext(ctx, `
		UPDATE turns SET memory_search_hits = COALESCE(memory_search_hits, 0) + ? WHERE id = ?
	`, delta, tid)
	return err
}

// UpdateTurnUsageMetrics updates peak input context tokens, output tokens, and
// optional compaction flag for turnID without regressing recorded highs.
func (db *DB) UpdateTurnUsageMetrics(ctx context.Context, turnID string, contextTokensIn, outputTokens int64, compacted bool) error {
	tid := strings.TrimSpace(turnID)
	if db == nil || db.writer == nil || tid == "" {
		return nil
	}
	if contextTokensIn < 0 {
		contextTokensIn = 0
	}
	if outputTokens < 0 {
		outputTokens = 0
	}
	compactedInt := 0
	if compacted {
		compactedInt = 1
	}
	db.writeMu.Lock()
	defer db.writeMu.Unlock()
	_, err := db.writer.ExecContext(ctx, `
		UPDATE turns
		SET context_tokens_in = MAX(COALESCE(context_tokens_in, 0), ?),
		    output_tokens = MAX(COALESCE(output_tokens, 0), ?),
		    compacted_before_turn = MAX(COALESCE(compacted_before_turn, 0), ?)
		WHERE id = ?
	`, contextTokensIn, outputTokens, compactedInt, tid)
	return err
}

// MarkTurnCompacted sets turns.compacted_before_turn = 1 for turnID.
func (db *DB) MarkTurnCompacted(ctx context.Context, turnID string) error {
	tid := strings.TrimSpace(turnID)
	if db == nil || db.writer == nil || tid == "" {
		return nil
	}
	db.writeMu.Lock()
	defer db.writeMu.Unlock()
	_, err := db.writer.ExecContext(ctx, `
		UPDATE turns SET compacted_before_turn = 1 WHERE id = ?
	`, tid)
	return err
}

// LinkMessageToTurn records the originating turn_id for a bot outbound IM message.
func (db *DB) LinkMessageToTurn(ctx context.Context, messageID, conversationID, turnID, sessionID, botID string) error {
	mid := strings.TrimSpace(messageID)
	tid := strings.TrimSpace(turnID)
	if db == nil || db.writer == nil || mid == "" || tid == "" {
		return nil
	}
	sid := strings.TrimSpace(sessionID)
	bid := strings.TrimSpace(botID)
	if bid == "" && sid != "" {
		bid = db.LookupBotIDBySession(ctx, sid)
	}
	db.writeMu.Lock()
	defer db.writeMu.Unlock()
	_, err := db.writer.ExecContext(ctx, `
		INSERT OR IGNORE INTO message_turn_links (
			message_id, conversation_id, turn_id, session_id, bot_id, created_at
		) VALUES (?, ?, ?, ?, ?, ?)
	`, mid, strings.TrimSpace(conversationID), tid, sid, bid, formatTelemetryTimestamp(time.Time{}))
	return err
}

// LookupMessageTurnLink returns the originating turn link for an IM message if recorded.
func (db *DB) LookupMessageTurnLink(ctx context.Context, messageID string) (MessageTurnLink, bool, error) {
	mid := strings.TrimSpace(messageID)
	if db == nil || db.reader == nil || mid == "" {
		return MessageTurnLink{}, false, nil
	}
	var link MessageTurnLink
	err := db.reader.QueryRowContext(ctx, `
		SELECT message_id, conversation_id, turn_id, session_id, bot_id, created_at
		FROM message_turn_links
		WHERE message_id = ?
	`, mid).Scan(&link.MessageID, &link.ConversationID, &link.TurnID, &link.SessionID, &link.BotID, &link.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return MessageTurnLink{}, false, nil
	}
	if err != nil {
		return MessageTurnLink{}, false, err
	}
	return link, true, nil
}

// RecordTurnFeedback inserts a secret-free feedback row into turn_feedback.
func (db *DB) RecordTurnFeedback(ctx context.Context, ev TurnFeedbackEvent) error {
	tid := strings.TrimSpace(ev.TurnID)
	kind := strings.TrimSpace(ev.Kind)
	if db == nil || db.writer == nil || tid == "" || kind == "" {
		return nil
	}
	sid := strings.TrimSpace(ev.SessionID)
	bid := strings.TrimSpace(ev.BotID)
	if bid == "" && sid != "" {
		bid = db.LookupBotIDBySession(ctx, sid)
	}
	actorKind := strings.TrimSpace(ev.ActorKind)
	if actorKind == "" {
		actorKind = "owner"
	}
	id := uuid.NewString()
	db.writeMu.Lock()
	defer db.writeMu.Unlock()
	_, err := db.writer.ExecContext(ctx, `
		INSERT INTO turn_feedback (
			id, kind, turn_id, session_id, bot_id, message_id, emoji, actor_kind, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
	`,
		id,
		kind,
		tid,
		sid,
		bid,
		nullableTrimmed(ev.MessageID),
		nullableTrimmed(NormalizeFeedbackEmoji(ev.Emoji)),
		actorKind,
		formatTelemetryTimestamp(ev.CreatedAt),
	)
	return err
}

// RecordMessageReactionFeedback binds an owner reaction add/remove event on an IM
// message to the originating bot turn via message_turn_links. Messages without a
// turn link (e.g. human-authored messages) are silently ignored.
func (db *DB) RecordMessageReactionFeedback(ctx context.Context, messageID, emoji string, added bool, actorKind string) error {
	if db == nil {
		return nil
	}
	link, ok, err := db.LookupMessageTurnLink(ctx, messageID)
	if err != nil || !ok {
		return err
	}
	kind := "reaction_remove"
	if added {
		kind = "reaction_add"
	}
	return db.RecordTurnFeedback(ctx, TurnFeedbackEvent{
		Kind:      kind,
		TurnID:    link.TurnID,
		SessionID: link.SessionID,
		BotID:     link.BotID,
		MessageID: link.MessageID,
		Emoji:     emoji,
		ActorKind: actorKind,
	})
}
