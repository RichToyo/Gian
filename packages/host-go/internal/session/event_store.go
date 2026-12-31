package session

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// Event Storage v3 invariants per 02-proxy-mcp-im-contract.md Section 1.9.
const (
	EventArtifactThresholdBytes = 16 * 1024       // 16 KiB inline-vs-artifact threshold
	MaxStoredEventBytes         = 128 * 1024      // 128 KiB whole-payload externalization threshold
	EventArtifactChunkBytes     = 4 * 1024 * 1024 // 4 MiB chunk size
	LargeEventArtifactBytes     = 20 * 1024 * 1024
	ArtifactPreviewMaxRunes     = 256
)

var dataURLPattern = regexp.MustCompile(`^data:([^;,]+);base64,([A-Za-z0-9+/=\r\n]+)$`)

// ArtifactRef is the exact inline reference shape stored in events.data.
type ArtifactRef struct {
	GianArtifact int    `json:"__gian_artifact"`
	ID           string `json:"id"`
	Format       string `json:"format"` // "text" | "json" | "data-url"
	ByteLength   int    `json:"byte_length"`
	Preview      string `json:"preview,omitempty"`
}

type preparedArtifact struct {
	id         string
	mimeType   string
	format     string
	encoding   string
	byteLength int
	storedSize int
	chunks     [][]byte
	path       string
}

// EventDisplay mirrors @gian/shared EventEnvelope.display so Web UI transcript
// projection (packages/web/src/transcript/apply.ts) renders Go Host events verbatim.
type EventDisplay struct {
	Type string         `json:"type"`
	Data map[string]any `json:"data"`
}

// EventRecord is a hydrated transcript event returned by EventStore (P1-20: numeric ms timestamp).
type EventRecord struct {
	native     bool
	ID         string         `json:"id"`
	SessionID  string         `json:"session_id"`
	TurnID     string         `json:"turn_id"`
	TurnNumber int            `json:"turn"`
	CallID     string         `json:"call_id"`
	Type       string         `json:"event"`
	Data       map[string]any `json:"data"`
	Provider   string         `json:"provider,omitempty"`
	Display    *EventDisplay  `json:"display,omitempty"`
	Sequence   int            `json:"sequence"`
	Ts         int64          `json:"ts"`
	CreatedAt  string         `json:"-"`
}

func isCanonicalDisplayEventType(evType string) bool {
	switch evType {
	case "message", "plan", "agent",
		"state.turn-started", "state.turn-completed", "state.error",
		"interaction.approval", "interaction.question", "interaction.resolved":
		return true
	}
	return strings.HasPrefix(evType, "activity.")
}

func extractUserMessageTextFromData(data map[string]any) string {
	if data == nil {
		return ""
	}
	if txt, ok := data["text"].(string); ok && txt != "" {
		return txt
	}
	rawInput, ok := data["input"]
	if !ok || rawInput == nil {
		return ""
	}
	var parts []string
	switch seq := rawInput.(type) {
	case []proxy.InputItem:
		for _, item := range seq {
			if strings.TrimSpace(item.Text) != "" {
				parts = append(parts, item.Text)
			}
		}
	case []any:
		for _, raw := range seq {
			if m, ok := raw.(map[string]any); ok {
				if txt, ok := m["text"].(string); ok && txt != "" {
					parts = append(parts, txt)
				}
			}
		}
	}
	return strings.Join(parts, "\n")
}

func hydrateEventRecordForWire(rec EventRecord) EventRecord {
	if rec.Data == nil {
		rec.Data = map[string]any{}
	}
	if rec.Data["__gian_event"] == float64(2) || rec.Data["__gian_event"] == 2 {
		rec.native = true
		stored := rec.Data
		rec.Provider, _ = stored["provider"].(string)
		if raw, ok := stored["raw"].(map[string]any); ok {
			rec.Data = raw
		}
		if display, ok := stored["display"].(map[string]any); ok {
			kind, _ := display["type"].(string)
			if data, ok := display["data"].(map[string]any); ok && kind != "" {
				rec.Display = &EventDisplay{Type: kind, Data: data}
			}
		}
	}
	if rec.Type == "user.message" || rec.Type == "user.steer" || rec.Type == "user_message" {
		rec.Type = "user_message"
		if text, ok := rec.Data[botDisplayKey].(string); ok && !rec.native {
			delete(rec.Data, botDisplayKey)
			rec.Display = botUserDisplay(text, rec.Data)
		}
		if t, _ := rec.Data["text"].(string); t == "" {
			if txt := extractUserMessageTextFromData(rec.Data); txt != "" {
				cloned := make(map[string]any, len(rec.Data)+1)
				for k, v := range rec.Data {
					cloned[k] = v
				}
				cloned["text"] = txt
				rec.Data = cloned
			}
		}
	}
	if (rec.Type == "state.turn-started" || rec.Type == "state.turn-completed") && rec.TurnID != "" {
		if existing, _ := rec.Data["turnId"].(string); existing != rec.TurnID {
			cloned := make(map[string]any, len(rec.Data)+1)
			for k, v := range rec.Data {
				cloned[k] = v
			}
			cloned["turnId"] = rec.TurnID
			rec.Data = cloned
		}
		if rec.Display != nil && (rec.Display.Type == "state.turn-started" || rec.Display.Type == "state.turn-completed") {
			if existing, _ := rec.Display.Data["turnId"].(string); existing != rec.TurnID {
				cloned := make(map[string]any, len(rec.Display.Data)+1)
				for k, v := range rec.Display.Data {
					cloned[k] = v
				}
				cloned["turnId"] = rec.TurnID
				rec.Display = &EventDisplay{Type: rec.Display.Type, Data: cloned}
			}
		}
	}
	if rec.Display == nil && isCanonicalDisplayEventType(rec.Type) {
		rec.Display = &EventDisplay{
			Type: rec.Type,
			Data: rec.Data,
		}
	}
	return rec
}

// EventHistoryPage matches packages/web/src/api.ts:164-198 verbatim (P1-19, P1-21).
type EventHistoryPage struct {
	Events     []EventRecord `json:"events"`
	HasMore    bool          `json:"hasMore"`
	NextCursor *int          `json:"nextCursor"`
}

type TraceRecord struct {
	ID        string          `json:"id"`
	SessionID string          `json:"session_id"`
	TurnID    string          `json:"turn_id,omitempty"`
	Method    string          `json:"method"`
	Sequence  int             `json:"sequence"`
	Data      json.RawMessage `json:"data"`
	CreatedAt string          `json:"created_at"`
}

type ListEventsOptions struct {
	Limit            int
	BeforeTurn       int // matches ?before=<turn> in packages/web/src/api.ts
	AfterTurn        int
	preserveEnvelope bool
	AfterSeq         int // used for lossless paginated fork cloning (P1-17)
}

type EventStore struct {
	db      *sqlite.DB
	writeMu *sync.Mutex
}

func NewEventStore(db *sqlite.DB, writeMu *sync.Mutex) *EventStore {
	if writeMu == nil {
		writeMu = &sync.Mutex{}
	}
	return &EventStore{db: db, writeMu: writeMu}
}

// jsonPointerEscape escapes RFC 6901 JSON Pointer tokens so literal dotted/slashed keys
// can never collide with structural paths in event_artifact_links (P2-04).
func jsonPointerEscape(token string) string {
	token = strings.ReplaceAll(token, "~", "~0")
	return strings.ReplaceAll(token, "/", "~1")
}

func (s *EventStore) AppendEvent(ctx context.Context, sessionID, turnID, callID, eventType string, data map[string]any) (EventRecord, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	tx, err := s.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return EventRecord{}, err
	}
	defer tx.Rollback()
	rec, err := s.AppendEventTx(ctx, tx, "", sessionID, turnID, callID, eventType, data, "")
	if err != nil {
		_ = tx.Rollback()
		return EventRecord{}, err
	}
	if err := tx.Commit(); err != nil {
		return EventRecord{}, err
	}
	return rec, nil
}

// AppendEventTx writes an Event Storage v3 event (with inline-vs-artifact chunking & links)
// inside an existing caller-managed SQLite transaction. If eventID is non-empty, insertion is
// idempotent (INSERT OR IGNORE) for durable replay ingestion (P1-01).
func (s *EventStore) AppendEventTx(ctx context.Context, tx *sql.Tx, eventID, sessionID, turnID, callID, eventType string, data map[string]any, createdAtOverride string) (EventRecord, error) {
	if sessionID == "" || turnID == "" || eventType == "" {
		return EventRecord{}, fmt.Errorf("%w: sessionID, turnID, and eventType are required", ErrInvalidArgument)
	}
	// The SQLite PA driver stores composer maps instead of typed proxy input.
	if items, ok := data["input"].([]map[string]any); ok && len(items) > 0 && eventType == "user_message" && data["attachments"] == nil {
		deliveryID, _ := data["delivery_id"].(string)
		var input []proxy.InputItem
		if raw, err := json.Marshal(items); err == nil && json.Unmarshal(raw, &input) == nil {
			addMessageMetadata(data, sessionID, "", input, imFilesFor(ctx, deliveryID))
		}
	}
	if callID == "" {
		callID = turnID
	}
	if data == nil {
		data = map[string]any{}
	}

	// Keep user rows flat for canonical readers (search, replay and PA).
	// Unlike native projections, these rows must also retain data on paged reads.
	if eventID == "" && (eventType == "user_message" || eventType == "user.steer") {
		if text := dispatchContext(ctx, sessionID).DisplayText; text != "" {
			data = maps.Clone(data)
			data[botDisplayKey] = text
		}
	}
	originalJSON, err := json.Marshal(data)
	if err != nil {
		return EventRecord{}, fmt.Errorf("event store: marshal payload: %w", err)
	}

	var artifacts []preparedArtifact
	storedObj := externalizeRootObject(data, &artifacts)
	storedJSON, err := json.Marshal(storedObj)
	if err != nil {
		return EventRecord{}, fmt.Errorf("event store: marshal externalized payload: %w", err)
	}

	if len(storedJSON) > MaxStoredEventBytes {
		art := prepareArtifact("$payload", "json", "application/json", originalJSON)
		artifacts = []preparedArtifact{art}
		wrapper := map[string]any{
			"__gian_event": 3,
			"payload": ArtifactRef{
				GianArtifact: 1,
				ID:           art.id,
				Format:       art.format,
				ByteLength:   art.byteLength,
			},
		}
		storedJSON, err = json.Marshal(wrapper)
		if err != nil {
			return EventRecord{}, fmt.Errorf("event store: marshal v3 wrapper: %w", err)
		}
	}

	idempotent := eventID != ""
	if eventID == "" {
		eventID = uuid.NewString()
	}

	for _, art := range artifacts {
		if _, err := tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO event_artifacts (id, mime_type, format, encoding, byte_length, stored_size, chunk_count)
			VALUES (?, ?, ?, ?, ?, ?, ?)
		`, art.id, art.mimeType, art.format, art.encoding, art.byteLength, art.storedSize, len(art.chunks)); err != nil {
			return EventRecord{}, err
		}
		for idx, chunk := range art.chunks {
			if _, err := tx.ExecContext(ctx, `
				INSERT OR IGNORE INTO event_artifact_chunks (artifact_id, chunk_index, data)
				VALUES (?, ?, ?)
			`, art.id, idx, chunk); err != nil {
				return EventRecord{}, err
			}
		}
	}

	var res sql.Result
	if idempotent {
		res, err = tx.ExecContext(ctx, `
			INSERT OR IGNORE INTO events (id, session_id, turn_id, call_id, type, data, sequence, created_at)
			VALUES (?, ?, ?, ?, ?, ?, NULL, COALESCE(NULLIF(?, ''), datetime('now')))
		`, eventID, sessionID, turnID, callID, eventType, string(storedJSON), createdAtOverride)
	} else {
		res, err = tx.ExecContext(ctx, `
			INSERT INTO events (id, session_id, turn_id, call_id, type, data, sequence)
			VALUES (?, ?, ?, ?, ?, ?, NULL)
		`, eventID, sessionID, turnID, callID, eventType, string(storedJSON))
	}
	if err != nil {
		return EventRecord{}, err
	}
	inserted, _ := res.RowsAffected()
	if inserted > 0 {
		for _, art := range artifacts {
			if _, err := tx.ExecContext(ctx, `
				INSERT OR IGNORE INTO event_artifact_links (event_id, artifact_id, path)
				VALUES (?, ?, ?)
			`, eventID, art.id, art.path); err != nil {
				return EventRecord{}, err
			}
		}
	}

	var seq int
	var createdAt string
	var turnNumber int
	if err := tx.QueryRowContext(ctx, `
		SELECT e.sequence, e.created_at, COALESCE(t.turn_number, 0)
		FROM events e
		LEFT JOIN turns t ON t.id = e.turn_id
		WHERE e.id = ?
	`, eventID).Scan(&seq, &createdAt, &turnNumber); err != nil {
		return EventRecord{}, err
	}

	return hydrateEventRecordForWire(EventRecord{
		ID:         eventID,
		SessionID:  sessionID,
		TurnID:     turnID,
		TurnNumber: turnNumber,
		CallID:     callID,
		Type:       eventType,
		Data:       data,
		Sequence:   seq,
		Ts:         parseSQLiteTimestampMs(createdAt),
		CreatedAt:  createdAt,
	}), nil
}

// AppendTraceEventTx writes a trace_events row inside an existing transaction (idempotent when id != "", P1-01).
func (s *EventStore) AppendTraceEventTx(ctx context.Context, tx *sql.Tx, id, sessionID, turnID, method string, sequence int, rawData json.RawMessage) error {
	if id == "" {
		id = uuid.NewString()
	}
	dataStr := "{}"
	if len(rawData) > 0 {
		dataStr = string(rawData)
	}
	_, err := tx.ExecContext(ctx, `
		INSERT OR IGNORE INTO trace_events (id, session_id, turn_id, method, sequence, data_json)
		VALUES (?, ?, ?, ?, ?, ?)
	`, id, sessionID, nullStr(turnID), method, sequence, dataStr)
	return err
}

func (s *EventStore) AppendTraceEvent(ctx context.Context, sessionID, turnID, method string, sequence int, rawData json.RawMessage) (TraceRecord, error) {
	id := uuid.NewString()
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err := s.db.Writer().ExecContext(ctx, `
		INSERT INTO trace_events (id, session_id, turn_id, method, sequence, data_json)
		VALUES (?, ?, ?, ?, ?, ?)
	`, id, sessionID, nullStr(turnID), method, sequence, string(rawData))
	if err != nil {
		return TraceRecord{}, err
	}
	return TraceRecord{
		ID:        id,
		SessionID: sessionID,
		TurnID:    turnID,
		Method:    method,
		Sequence:  sequence,
		Data:      rawData,
	}, nil
}

func (s *EventStore) ListTraceEvents(ctx context.Context, sessionID string, turnNumber int) ([]TraceRecord, error) {
	var rows *sql.Rows
	var err error
	if turnNumber > 0 {
		rows, err = s.db.Reader().QueryContext(ctx, `
			SELECT te.id, te.session_id, COALESCE(te.turn_id, ''), te.method, te.sequence, te.data_json, te.created_at
			FROM trace_events te
			INNER JOIN turns t ON t.id = te.turn_id
			WHERE te.session_id = ? AND t.turn_number = ?
			ORDER BY te.sequence ASC, te.created_at ASC
		`, sessionID, turnNumber)
	} else {
		rows, err = s.db.Reader().QueryContext(ctx, `
			SELECT id, session_id, COALESCE(turn_id, ''), method, sequence, data_json, created_at
			FROM trace_events
			WHERE session_id = ?
			ORDER BY sequence ASC, created_at ASC
		`, sessionID)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []TraceRecord{}
	for rows.Next() {
		var r TraceRecord
		var dataStr string
		if err := rows.Scan(&r.ID, &r.SessionID, &r.TurnID, &r.Method, &r.Sequence, &dataStr, &r.CreatedAt); err != nil {
			return nil, err
		}
		r.Data = json.RawMessage(dataStr)
		out = append(out, r)
	}
	return out, rows.Err()
}

type rawEventRow struct {
	id         string
	sessionID  string
	turnID     string
	turnNumber int
	callID     string
	evType     string
	rawData    string
	sequence   int
	createdAt  string
}

// ListEventsPage selects the newest turn-aligned window matching packages/web/src/api.ts:164-198 (P1-19).
// Crucially, outer SQLite rows are closed BEFORE issuing any nested artifact hydration queries
// to prevent reader connection-pool starvation (P1-19).
func (s *EventStore) ListEventsPage(ctx context.Context, sessionID string, beforeTurn int, maxTurns int) (EventHistoryPage, error) {
	if maxTurns <= 0 {
		maxTurns = 20
	}
	if maxTurns > 200 {
		maxTurns = 200
	}

	// Step 1: Select newest maxTurns+1 distinct turn_numbers (optionally < beforeTurn).
	var turnRows *sql.Rows
	var err error
	if beforeTurn > 0 {
		turnRows, err = s.db.Reader().QueryContext(ctx, `
			SELECT turn_number FROM turns
			WHERE session_id = ? AND turn_number < ?
			ORDER BY turn_number DESC
			LIMIT ?
		`, sessionID, beforeTurn, maxTurns+1)
	} else {
		turnRows, err = s.db.Reader().QueryContext(ctx, `
			SELECT turn_number FROM turns
			WHERE session_id = ?
			ORDER BY turn_number DESC
			LIMIT ?
		`, sessionID, maxTurns+1)
	}
	if err != nil {
		return EventHistoryPage{}, err
	}
	var turnNums []int
	for turnRows.Next() {
		var tn int
		if err := turnRows.Scan(&tn); err != nil {
			_ = turnRows.Close()
			return EventHistoryPage{}, err
		}
		turnNums = append(turnNums, tn)
	}
	if err := turnRows.Err(); err != nil {
		_ = turnRows.Close()
		return EventHistoryPage{}, err
	}
	_ = turnRows.Close()

	if len(turnNums) == 0 {
		return EventHistoryPage{Events: []EventRecord{}, HasMore: false, NextCursor: nil}, nil
	}

	hasMore := false
	if len(turnNums) > maxTurns {
		hasMore = true
		turnNums = turnNums[:maxTurns]
	}
	minTurn := turnNums[len(turnNums)-1]
	maxTurn := turnNums[0]

	// Step 2: Buffer all raw event rows and CLOSE outer rows BEFORE hydrating artifacts (P1-19).
	rows, err := s.db.Reader().QueryContext(ctx, `
		SELECT e.id, e.session_id, e.turn_id, COALESCE(t.turn_number, 0), COALESCE(e.call_id,''), e.type, e.data, COALESCE(e.sequence, 0), e.created_at
		FROM events e
		INNER JOIN turns t ON t.id = e.turn_id
		WHERE e.session_id = ? AND t.turn_number >= ? AND t.turn_number <= ?
		ORDER BY e.sequence ASC
	`, sessionID, minTurn, maxTurn)
	if err != nil {
		return EventHistoryPage{}, err
	}
	var rawRows []rawEventRow
	for rows.Next() {
		var rr rawEventRow
		if err := rows.Scan(&rr.id, &rr.sessionID, &rr.turnID, &rr.turnNumber, &rr.callID, &rr.evType, &rr.rawData, &rr.sequence, &rr.createdAt); err != nil {
			_ = rows.Close()
			return EventHistoryPage{}, err
		}
		rawRows = append(rawRows, rr)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return EventHistoryPage{}, err
	}
	_ = rows.Close()

	events, err := s.hydrateRows(ctx, rawRows, false)
	if err != nil {
		return EventHistoryPage{}, err
	}
	// Paged history consumes the display projection, not a second copy of native payloads.
	for i := range events {
		if events[i].Display != nil && events[i].native {
			events[i].Data = map[string]any{}
		}
	}

	var nextCursor *int
	if hasMore {
		c := minTurn
		nextCursor = &c
	}
	return EventHistoryPage{
		Events:     events,
		HasMore:    hasMore,
		NextCursor: nextCursor,
	}, nil
}

// ListEvents returns hydrated transcript events in ascending sequence order (with AfterSeq pagination).
// Closes outer rows BEFORE nested artifact hydration (P1-19).
func (s *EventStore) ListEvents(ctx context.Context, sessionID string, opts ListEventsOptions) ([]EventRecord, bool, error) {
	limit := opts.Limit
	if limit <= 0 {
		limit = 500
	}
	if limit > 2000 {
		limit = 2000
	}

	args := []any{sessionID}
	where := []string{"e.session_id = ?"}
	if opts.BeforeTurn > 0 {
		where = append(where, "t.turn_number < ?")
		args = append(args, opts.BeforeTurn)
	}
	if opts.AfterTurn > 0 {
		where = append(where, "t.turn_number > ?")
		args = append(args, opts.AfterTurn)
	}
	if opts.AfterSeq > 0 {
		where = append(where, "e.sequence > ?")
		args = append(args, opts.AfterSeq)
	}
	args = append(args, limit+1)

	q := fmt.Sprintf(`
		SELECT e.id, e.session_id, e.turn_id, COALESCE(t.turn_number, 0), COALESCE(e.call_id,''), e.type, e.data, COALESCE(e.sequence, 0), e.created_at
		FROM events e
		LEFT JOIN turns t ON t.id = e.turn_id
		WHERE %s
		ORDER BY e.sequence ASC
		LIMIT ?
	`, strings.Join(where, " AND "))

	rows, err := s.db.Reader().QueryContext(ctx, q, args...)
	if err != nil {
		return nil, false, err
	}
	var rawRows []rawEventRow
	for rows.Next() {
		var rr rawEventRow
		if err := rows.Scan(&rr.id, &rr.sessionID, &rr.turnID, &rr.turnNumber, &rr.callID, &rr.evType, &rr.rawData, &rr.sequence, &rr.createdAt); err != nil {
			_ = rows.Close()
			return nil, false, err
		}
		rawRows = append(rawRows, rr)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return nil, false, err
	}
	_ = rows.Close()

	hasMore := false
	if len(rawRows) > limit {
		hasMore = true
		rawRows = rawRows[:limit]
	}
	events, err := s.hydrateRows(ctx, rawRows, opts.preserveEnvelope)
	return events, hasMore, err
}

func (s *EventStore) hydrateRows(ctx context.Context, rawRows []rawEventRow, preserve bool) ([]EventRecord, error) {
	out := make([]EventRecord, 0, len(rawRows))
	for _, rr := range rawRows {
		hydrated, err := s.hydrateEventData(ctx, rr.id, rr.rawData)
		if err != nil {
			return nil, err
		}
		rec := EventRecord{
			ID:         rr.id,
			SessionID:  rr.sessionID,
			TurnID:     rr.turnID,
			TurnNumber: rr.turnNumber,
			CallID:     rr.callID,
			Type:       rr.evType,
			Data:       hydrated,
			Sequence:   rr.sequence,
			Ts:         parseSQLiteTimestampMs(rr.createdAt),
			CreatedAt:  rr.createdAt,
		}
		if !preserve {
			s.repairStoredIMAttachments(ctx, rec)
			rec = hydrateEventRecordForWire(rec)
		}
		out = append(out, rec)
	}
	return out, nil
}

// DecodeStoredEvent shares verified artifact hydration and display normalization with PA projections.
// Close the source rows before calling: artifact lookups need a reader connection.
func (s *EventStore) DecodeStoredEvent(ctx context.Context, id, kind, raw string) (EventRecord, error) {
	data, err := s.hydrateEventData(ctx, id, raw)
	if err != nil {
		return EventRecord{}, err
	}
	return hydrateEventRecordForWire(EventRecord{ID: id, Type: kind, Data: data}), nil
}

func (s *EventStore) hydrateEventData(ctx context.Context, eventID, rawJSON string) (map[string]any, error) {
	var obj map[string]any
	if err := json.Unmarshal([]byte(rawJSON), &obj); err != nil {
		return nil, err
	}
	if v, ok := obj["__gian_event"]; ok {
		if num, ok := v.(float64); ok && int(num) == 3 {
			if payloadRef, ok := obj["payload"].(map[string]any); ok {
				if payloadRef["__gian_event"] == float64(2) {
					obj = payloadRef
				}
				if val, isRef, err := s.maybeHydrateArtifactRef(ctx, eventID, "$payload", "$payload", payloadRef, 0); err != nil {
					return nil, err
				} else if isRef {
					if m, ok := val.(map[string]any); ok {
						return m, nil
					}
				}
			}
		}
	}
	val, err := s.hydrateValue(ctx, eventID, "", "", obj, 0)
	if err != nil {
		return nil, err
	}
	if m, ok := val.(map[string]any); ok {
		return m, nil
	}
	return obj, nil
}

const maxArtifactHydrationDepth = 16

func (s *EventStore) hydrateValue(ctx context.Context, eventID, pointerPath, legacyPath string, v any, depth int) (any, error) {
	if depth > maxArtifactHydrationDepth {
		return nil, fmt.Errorf("event store: artifact hydration depth exceeded for event=%s path=%s", eventID, pointerPath)
	}
	switch tv := v.(type) {
	case map[string]any:
		if hydrated, isRef, err := s.maybeHydrateArtifactRef(ctx, eventID, pointerPath, legacyPath, tv, depth); err != nil {
			return nil, err
		} else if isRef {
			return hydrated, nil
		}
		out := make(map[string]any, len(tv))
		for k, child := range tv {
			childPointer := pointerPath + "/" + jsonPointerEscape(k)
			childLegacy := k
			if legacyPath != "" {
				childLegacy = legacyPath + "." + k
			}
			hc, err := s.hydrateValue(ctx, eventID, childPointer, childLegacy, child, depth)
			if err != nil {
				return nil, err
			}
			out[k] = hc
		}
		return out, nil
	case []any:
		out := make([]any, len(tv))
		for i, child := range tv {
			childPointer := fmt.Sprintf("%s/%d", pointerPath, i)
			childLegacy := fmt.Sprintf("%s[%d]", legacyPath, i)
			hc, err := s.hydrateValue(ctx, eventID, childPointer, childLegacy, child, depth)
			if err != nil {
				return nil, err
			}
			out[i] = hc
		}
		return out, nil
	default:
		return v, nil
	}
}

func (s *EventStore) maybeHydrateArtifactRef(ctx context.Context, eventID, pointerPath, legacyPath string, m map[string]any, depth int) (any, bool, error) {
	marker, ok := m["__gian_artifact"]
	if !ok {
		return nil, false, nil
	}
	if num, ok := marker.(float64); !ok || int(num) != 1 {
		return nil, false, nil
	}
	artID, _ := m["id"].(string)
	if artID == "" {
		return nil, false, nil
	}
	val, format, err := s.loadVerifiedArtifact(ctx, eventID, pointerPath, legacyPath, artID)
	if err != nil {
		return nil, true, err
	}
	// Legacy 0.7.9 bottom-up externalization can nest artifact refs inside a JSON artifact.
	if format == "json" {
		if pointerPath == "$payload" {
			pointerPath, legacyPath = "", ""
		}
		nested, err := s.hydrateValue(ctx, eventID, pointerPath, legacyPath, val, depth+1)
		if err != nil {
			return nil, true, err
		}
		return nested, true, nil
	}
	return val, true, nil
}

// loadVerifiedArtifact enforces event/path ownership link, SHA-256 content hash,
// byte_length, stored_size, and chunk_count invariants during hydration (P1-19).
// Accepts both canonical RFC 6901 JSON Pointer paths (Go host) and legacy 0.7.9
// dot/bracket paths (e.g. "raw.details", "raw.details.content[0].content.text", "$")
// while strictly verifying ownership for the exact (eventID, path, artifactID) triple.
func (s *EventStore) loadVerifiedArtifact(ctx context.Context, eventID, expectedPath, legacyPath, artifactID string) (any, string, error) {
	// 1. Verify event_artifact_links owns (eventID, artifactID, path).
	var linkedArtID string
	err := s.db.Reader().QueryRowContext(ctx, `
		SELECT artifact_id FROM event_artifact_links WHERE event_id = ? AND path = ?
	`, eventID, expectedPath).Scan(&linkedArtID)
	matched := err == nil && linkedArtID == artifactID
	if !matched {
		altPath := legacyPath
		if altPath == "" {
			altPath = "$"
		}
		if altPath != expectedPath {
			linkedArtID = ""
			altErr := s.db.Reader().QueryRowContext(ctx, `
				SELECT artifact_id FROM event_artifact_links WHERE event_id = ? AND path = ?
			`, eventID, altPath).Scan(&linkedArtID)
			matched = altErr == nil && linkedArtID == artifactID
		}
	}
	if !matched {
		return nil, "", fmt.Errorf("event store: artifact ownership mismatch for event=%s path=%s art=%s", eventID, expectedPath, artifactID)
	}

	var mimeType, format, encoding string
	var byteLength, storedSize, chunkCount int
	err = s.db.Reader().QueryRowContext(ctx, `
		SELECT mime_type, format, encoding, byte_length, stored_size, chunk_count
		FROM event_artifacts WHERE id = ?
	`, artifactID).Scan(&mimeType, &format, &encoding, &byteLength, &storedSize, &chunkCount)
	if err != nil {
		return nil, "", fmt.Errorf("event store: load artifact %s metadata: %w", artifactID, err)
	}

	rows, err := s.db.Reader().QueryContext(ctx, `
		SELECT chunk_index, data FROM event_artifact_chunks WHERE artifact_id = ? ORDER BY chunk_index ASC
	`, artifactID)
	if err != nil {
		return nil, "", err
	}
	var stored bytes.Buffer
	seenChunks := 0
	for rows.Next() {
		var idx int
		var chunk []byte
		if err := rows.Scan(&idx, &chunk); err != nil {
			_ = rows.Close()
			return nil, "", err
		}
		if idx != seenChunks {
			_ = rows.Close()
			return nil, "", fmt.Errorf("event store: artifact %s chunk index gap %d != %d", artifactID, idx, seenChunks)
		}
		seenChunks++
		stored.Write(chunk)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return nil, "", err
	}
	_ = rows.Close()

	if seenChunks != chunkCount {
		return nil, "", fmt.Errorf("event store: artifact %s chunk count mismatch (%d != %d)", artifactID, seenChunks, chunkCount)
	}
	if stored.Len() != storedSize {
		return nil, "", fmt.Errorf("event store: artifact %s stored_size mismatch (%d != %d)", artifactID, stored.Len(), storedSize)
	}

	raw := stored.Bytes()
	if encoding == "gzip" {
		gzr, err := gzip.NewReader(bytes.NewReader(raw))
		if err != nil {
			return nil, "", err
		}
		decoded, err := io.ReadAll(io.LimitReader(gzr, int64(byteLength)+1))
		_ = gzr.Close()
		if err != nil {
			return nil, "", err
		}
		raw = decoded
	}

	if len(raw) != byteLength {
		return nil, "", fmt.Errorf("event store: artifact %s byte_length mismatch (%d != %d)", artifactID, len(raw), byteLength)
	}

	// Recompute content-addressed SHA-256 digest and verify in constant time!
	h := sha256.New()
	_, _ = h.Write([]byte(format))
	_, _ = h.Write([]byte{0})
	_, _ = h.Write([]byte(mimeType))
	_, _ = h.Write([]byte{0})
	_, _ = h.Write(raw)
	expectedID := "sha256:" + hex.EncodeToString(h.Sum(nil))
	if subtle.ConstantTimeCompare([]byte(expectedID), []byte(artifactID)) != 1 {
		return nil, "", fmt.Errorf("event store: artifact %s SHA-256 integrity mismatch", artifactID)
	}

	switch format {
	case "text":
		return string(raw), format, nil
	case "data-url":
		return fmt.Sprintf("data:%s;base64,%s", mimeType, base64.StdEncoding.EncodeToString(raw)), format, nil
	case "json":
		var v any
		if err := json.Unmarshal(raw, &v); err != nil {
			return nil, "", err
		}
		return v, format, nil
	default:
		return string(raw), format, nil
	}
}

// externalizeRootObject keeps root object and top-level "display" object structural,
// using RFC 6901 JSON Pointer paths so dotted keys cannot collide (P2-04).
func externalizeRootObject(root map[string]any, artifacts *[]preparedArtifact) map[string]any {
	out := make(map[string]any, len(root))
	for k, v := range root {
		escK := "/" + jsonPointerEscape(k)
		if k == "display" {
			if dispMap, ok := v.(map[string]any); ok {
				dispOut := make(map[string]any, len(dispMap))
				for dk, dv := range dispMap {
					dispOut[dk] = externalizeField(escK+"/"+jsonPointerEscape(dk), dv, artifacts)
				}
				out[k] = dispOut
				continue
			}
		}
		out[k] = externalizeField(escK, v, artifacts)
	}
	return out
}

func externalizeField(jsonPath string, v any, artifacts *[]preparedArtifact) any {
	encoded, err := json.Marshal(v)
	if err != nil || len(encoded) < EventArtifactThresholdBytes {
		return v
	}
	switch tv := v.(type) {
	case string:
		if m := dataURLPattern.FindStringSubmatch(tv); len(m) == 3 {
			cleanedB64 := strings.NewReplacer("\r", "", "\n", "").Replace(m[2])
			if rawBytes, err := base64.StdEncoding.DecodeString(cleanedB64); err == nil {
				art := prepareArtifact(jsonPath, "data-url", m[1], rawBytes)
				*artifacts = append(*artifacts, art)
				return ArtifactRef{
					GianArtifact: 1,
					ID:           art.id,
					Format:       art.format,
					ByteLength:   art.byteLength,
				}
			}
		}
		preview := truncateRunes(tv, ArtifactPreviewMaxRunes)
		art := prepareArtifact(jsonPath, "text", "text/plain; charset=utf-8", []byte(tv))
		*artifacts = append(*artifacts, art)
		return ArtifactRef{
			GianArtifact: 1,
			ID:           art.id,
			Format:       art.format,
			ByteLength:   art.byteLength,
			Preview:      preview,
		}
	default:
		art := prepareArtifact(jsonPath, "json", "application/json", encoded)
		*artifacts = append(*artifacts, art)
		return ArtifactRef{
			GianArtifact: 1,
			ID:           art.id,
			Format:       art.format,
			ByteLength:   art.byteLength,
		}
	}
}

func prepareArtifact(jsonPath, format, mimeType string, rawBytes []byte) preparedArtifact {
	h := sha256.New()
	_, _ = h.Write([]byte(format))
	_, _ = h.Write([]byte{0})
	_, _ = h.Write([]byte(mimeType))
	_, _ = h.Write([]byte{0})
	_, _ = h.Write(rawBytes)
	id := "sha256:" + hex.EncodeToString(h.Sum(nil))

	encoding := "identity"
	stored := rawBytes

	var gzBuf bytes.Buffer
	if gzw, err := gzip.NewWriterLevel(&gzBuf, gzip.BestSpeed); err == nil {
		_, _ = gzw.Write(rawBytes)
		if gzw.Close() == nil && gzBuf.Len()+64 < len(rawBytes) {
			encoding = "gzip"
			stored = gzBuf.Bytes()
		}
	}

	var chunks [][]byte
	for offset := 0; offset < len(stored); offset += EventArtifactChunkBytes {
		end := min(offset+EventArtifactChunkBytes, len(stored))
		cp := make([]byte, end-offset)
		copy(cp, stored[offset:end])
		chunks = append(chunks, cp)
	}
	if len(chunks) == 0 {
		chunks = [][]byte{{}}
	}

	return preparedArtifact{
		id:         id,
		mimeType:   mimeType,
		format:     format,
		encoding:   encoding,
		byteLength: len(rawBytes),
		storedSize: len(stored),
		chunks:     chunks,
		path:       jsonPath,
	}
}

func truncateRunes(s string, maxRunes int) string {
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[:maxRunes])
}

func parseSQLiteTimestampMs(ts string) int64 {
	for _, layout := range []string{
		time.RFC3339Nano,
		time.RFC3339,
		"2006-01-02 15:04:05",
		"2006-01-02 15:04:05.999",
	} {
		if t, err := time.Parse(layout, ts); err == nil {
			return t.UTC().UnixMilli()
		}
	}
	return time.Now().UTC().UnixMilli()
}

var acpPermissionKinds = map[string]bool{
	"allow_once":    true,
	"allow_always":  true,
	"reject_once":   true,
	"reject_always": true,
}

func decisionForACPKind(kind string) string {
	switch kind {
	case "allow_once":
		return "allow_once"
	case "allow_always":
		return "allow_session"
	case "reject_once", "reject_always":
		return "decline"
	default:
		return ""
	}
}

type diffCountSummary struct {
	path    string
	kind    string
	added   int
	removed int
	hasStat bool
}

// parseUnifiedDiffCounts mirrors packages/host/src/event/unified-diff.ts to compute per-file
// added/removed line counts from a unified diff string (P1-14).
func parseUnifiedDiffCounts(diff string) map[string]diffCountSummary {
	out := map[string]diffCountSummary{}
	if strings.TrimSpace(diff) == "" {
		return out
	}
	var curPath string
	var curKind string
	var added, removed int
	var inHunk bool
	flush := func() {
		if curPath == "" {
			return
		}
		if curKind == "" {
			curKind = "update"
		}
		out[curPath] = diffCountSummary{
			path:    curPath,
			kind:    curKind,
			added:   added,
			removed: removed,
			hasStat: true,
		}
	}
	for _, line := range strings.Split(diff, "\n") {
		switch {
		case strings.HasPrefix(line, "diff --git "):
			flush()
			curPath, curKind, added, removed, inHunk = "", "update", 0, 0, false
			parts := strings.Fields(line)
			if len(parts) >= 4 {
				curPath = strings.TrimPrefix(parts[3], "b/")
			}
		case strings.HasPrefix(line, "--- "):
			inHunk = false
			p := strings.TrimSpace(strings.TrimPrefix(line, "--- "))
			if p == "/dev/null" {
				curKind = "create"
			}
		case strings.HasPrefix(line, "+++ "):
			inHunk = false
			p := strings.TrimSpace(strings.TrimPrefix(line, "+++ "))
			if p == "/dev/null" {
				curKind = "delete"
			} else {
				curPath = strings.TrimPrefix(p, "b/")
			}
		case strings.HasPrefix(line, "@@ "):
			inHunk = true
		case inHunk && strings.HasPrefix(line, "+") && !strings.HasPrefix(line, "+++"):
			added++
		case inHunk && strings.HasPrefix(line, "-") && !strings.HasPrefix(line, "---"):
			removed++
		}
	}
	flush()
	return out
}

// ProjectProxyNotification converts a Proxy v2.x Notification into its canonical
// DisplayEvent type, callId, and JSON payload matching packages/host/src/event/project-protocol-v2.ts verbatim (P1-14, P1-16, P1-20).
func ProjectProxyNotification(n *proxy.Notification, kindReg *InteractionKindRegistry) (eventType string, callID string, data map[string]any, traceOnly bool) {
	return ProjectProxyNotificationWithContext(n, kindReg, "")
}

// ProjectProxyNotificationWithContext also attaches workspace cwd attribution on diff/file-change events (P1-14).
func ProjectProxyNotificationWithContext(n *proxy.Notification, kindReg *InteractionKindRegistry, cwd string) (eventType string, callID string, data map[string]any, traceOnly bool) {
	if n == nil {
		return "", "", nil, false
	}
	switch d := n.Data.(type) {
	case proxy.TurnStartedData:
		return "state.turn-started", n.TurnID, map[string]any{"turnId": n.TurnID}, false

	case proxy.InputRecordedData:
		var textParts []string
		for _, item := range d.Input {
			if item.Text != "" {
				textParts = append(textParts, item.Text)
			}
		}
		message := map[string]any{
			"text":  strings.Join(textParts, "\n"),
			"input": d.Input,
		}
		addMessageMetadata(message, n.SessionID, "", d.Input, nil)
		return "user_message", n.TurnID, message, false

	case proxy.ContentDeltaData:
		if d.Delta == "" {
			return "", d.ContentID, nil, true
		}
		switch d.Kind {
		case "reasoning":
			return "activity.reasoning", d.ContentID, map[string]any{
				"text": d.Delta, "delta": true, "itemId": d.ContentID, "kind": "full",
			}, false
		case "status":
			return "activity.notice", d.ContentID, map[string]any{
				"severity": "info", "code": "status", "title": "Status", "message": d.Delta,
			}, false
		default:
			return "message", d.ContentID, map[string]any{
				"text": d.Delta, "delta": true, "itemId": d.ContentID,
			}, false
		}

	case proxy.ContentCompletedData:
		text := ""
		if d.Content != nil {
			text = *d.Content
		}
		if text == "" {
			return "", d.ContentID, nil, true
		}
		switch d.Kind {
		case "reasoning":
			return "activity.reasoning", d.ContentID, map[string]any{
				"text": text, "delta": false, "itemId": d.ContentID, "kind": "full",
			}, false
		case "status":
			return "activity.notice", d.ContentID, map[string]any{
				"severity": "info", "code": "status", "title": "Status", "message": text,
			}, false
		default:
			return "message", d.ContentID, map[string]any{
				"text": text, "delta": false, "itemId": d.ContentID,
			}, false
		}

	case proxy.TurnCompletedData:
		status := "completed"
		if d.StopReason == "interrupted" || d.StopReason == "cancelled" {
			status = "stopped"
		}
		return "state.turn-completed", n.TurnID, map[string]any{
			"turnId":       n.TurnID,
			"sourceTurnId": n.SourceTurnID,
			"status":       status,
		}, false

	case proxy.TurnFailedData:
		return "state.error", n.TurnID, map[string]any{
			"message":   proxy.RedactDiagnosticText(d.Error.Message),
			"retryable": d.Error.Retryable,
			"code":      string(d.Error.DomainCode),
		}, false

	case proxy.ActivityUpdatedData:
		var presData map[string]any
		if len(d.Presentation.Data) > 0 {
			_ = json.Unmarshal(d.Presentation.Data, &presData)
		}
		if presData == nil {
			presData = map[string]any{}
		}
		actStatus := "running"
		if d.Status == "succeeded" {
			actStatus = "success"
		} else if d.Status == "failed" || d.Status == "cancelled" {
			actStatus = "error"
		}
		title := d.Title
		if title == "" {
			title = d.Presentation.Type
		}
		switch d.Presentation.Type {
		case "command":
			cmdText, _ := presData["command"].(string)
			if cmdText == "" {
				cmdText = title
			}
			m := map[string]any{"command": cmdText, "status": actStatus, "itemId": d.ActivityID}
			if d.Summary != "" {
				m["stdout"] = d.Summary
			}
			return "activity.command", d.ActivityID, m, false
		case "file":
			op, _ := presData["operation"].(string)
			if op == "" {
				op = "write"
			}
			pathVal, _ := presData["path"].(string)
			if op == "read" {
				return "activity.file-read", d.ActivityID, map[string]any{"path": pathVal}, false
			}
			kind := "update"
			if op == "delete" {
				kind = "delete"
			}
			fileObj := map[string]any{"path": pathVal, "kind": kind}
			if added, ok := presData["added"].(float64); ok {
				fileObj["added"] = added
			}
			if removed, ok := presData["removed"].(float64); ok {
				fileObj["removed"] = removed
			}
			return "activity.file-change", d.ActivityID, map[string]any{"files": []any{fileObj}}, false
		case "search":
			q, _ := presData["query"].(string)
			if q == "" {
				q = title
			}
			return "activity.web-search", d.ActivityID, map[string]any{"query": q}, false
		case "file-search":
			pat, _ := presData["pattern"].(string)
			if pat == "" {
				pat = title
			}
			sk := "grep"
			if v, _ := presData["searchKind"].(string); v == "glob" {
				sk = "glob"
			}
			return "activity.file-search", d.ActivityID, map[string]any{"pattern": pat, "kind": sk}, false
		case "agent":
			st, _ := presData["state"].(string)
			agentStatus := "running"
			if st == "completed" {
				agentStatus = "done"
			} else if st != "" && st != "running" {
				agentStatus = "error"
			}
			agentID, _ := presData["agentId"].(string)
			if agentID == "" {
				agentID = d.ActivityID
			}
			m := map[string]any{"agentId": agentID, "description": title, "status": agentStatus}
			if dn, ok := presData["displayName"].(string); ok {
				m["agentType"] = dn
			}
			if out, ok := presData["output"].(string); ok {
				m["output"] = out
			}
			return "agent", d.ActivityID, m, false
		case "notice":
			sev := "info"
			if d.Presentation.Tone == "danger" {
				sev = "error"
			} else if d.Presentation.Tone == "warning" {
				sev = "warning"
			}
			code, _ := presData["code"].(string)
			if code == "" {
				code = d.Presentation.Type
			}
			msg, _ := presData["message"].(string)
			if msg == "" {
				msg = d.Summary
			}
			if msg == "" {
				msg = title
			}
			return "activity.notice", d.ActivityID, map[string]any{
				"severity": sev, "code": code, "title": title, "message": msg,
			}, false
		default:
			kindStr, _ := presData["name"].(string)
			if kindStr == "" {
				kindStr = d.Kind
			}
			if kindStr == "" {
				kindStr = d.Presentation.Type
			}
			m := map[string]any{"itemId": d.ActivityID, "title": title, "kind": kindStr, "status": actStatus}
			if inVal, ok := presData["input"]; ok {
				m["input"] = inVal
			}
			if outVal, ok := presData["output"]; ok {
				m["output"] = outVal
			} else if d.Summary != "" {
				m["output"] = d.Summary
			}
			return "activity.tool", d.ActivityID, m, false
		}

	case proxy.StepUpdatedData, proxy.RequestUpdatedData:
		return n.Method, n.TurnID, nil, true

	case proxy.InteractionRequestedData:
		cat, subject, tool := approvalPreview(d)
		evType := "interaction.approval"
		if cat == "question" {
			evType = "interaction.question"
		}
		risk := "low"
		if d.Presentation.Tone == "danger" {
			risk = "high"
		} else if d.Presentation.Tone == "warning" {
			risk = "medium"
		}
		// P1-14: Map ACP permissionOptionKinds from context (closed set) onto nativeOptions[].kind!
		permKinds := map[string]string{}
		if d.Context != nil {
			if rawMap, ok := d.Context["permissionOptionKinds"].(map[string]any); ok {
				for k, v := range rawMap {
					if s, ok := v.(string); ok && acpPermissionKinds[s] {
						permKinds[k] = s
					}
				}
			}
		}
		if kindReg != nil && len(permKinds) > 0 {
			kindReg.Register(d.InteractionID, InteractionKindMeta{
				Category:              cat,
				PermissionOptionKinds: permKinds,
			})
		}
		nativeOpts := make([]map[string]any, 0, len(d.Actions))
		for _, a := range d.Actions {
			optKind := permKinds[a.ID]
			if optKind == "" {
				optKind = a.ID
			}
			if optKind == "" {
				optKind = "other"
			}
			nativeOpts = append(nativeOpts, map[string]any{"optionId": a.ID, "label": a.Label, "kind": optKind})
		}
		m := map[string]any{
			"approvalId":    d.InteractionID,
			"category":      cat,
			"risk":          risk,
			"title":         proxy.RedactApprovalText(d.Title),
			"description":   proxy.RedactApprovalText(d.Description),
			"scopeOptions":  []string{"once"},
			"nativeOptions": nativeOpts,
		}
		if subject != "" {
			m["subject"] = subject
		}
		if tool != "" {
			m["toolName"] = tool
		}
		if kind := interactionKind(d.Presentation.Kind); kind != "" {
			m["interactionKind"] = kind
		}
		if len(d.Actions) > 0 {
			m["actions"] = d.Actions
		}
		if len(d.Inputs) > 0 {
			m["inputs"] = d.Inputs
		}
		return evType, d.InteractionID, m, false

	case proxy.InteractionResolvedData:
		// P1-14: Map ACP permission kind from registry OR bare ACP actionId matching project-protocol-v2.ts:520-544!
		var mapped string
		if d.ActionID != "" {
			if kindReg != nil {
				if meta, ok := kindReg.Lookup(d.InteractionID); ok {
					if k, ok := meta.PermissionOptionKinds[d.ActionID]; ok {
						mapped = decisionForACPKind(k)
					}
				}
			}
			if mapped == "" && acpPermissionKinds[d.ActionID] {
				mapped = decisionForACPKind(d.ActionID)
			}
		}
		decision := mapped
		if decision == "" {
			if d.Outcome == "submitted" {
				decision = "allow_once"
			} else {
				decision = "decline"
			}
		}
		m := map[string]any{
			"approvalId":     d.InteractionID,
			"decision":       decision,
			"auto":           d.Outcome != "submitted",
			"nativeOptionId": d.ActionID,
		}
		if d.DisplaySummary != "" {
			m["answers"] = map[string]any{"summary": d.DisplaySummary}
		}
		return "interaction.resolved", d.InteractionID, m, false

	case proxy.PlanUpdatedData:
		var lines []string
		if d.Title != "" {
			lines = append(lines, d.Title)
		}
		for _, step := range d.Steps {
			mark := " "
			if step.Status == "completed" {
				mark = "x"
			}
			lines = append(lines, "- ["+mark+"] "+step.Text)
		}
		return "plan", d.PlanID, map[string]any{
			"text":  strings.Join(lines, "\n"),
			"delta": false,
		}, false

	case proxy.DiffUpdatedData:
		// P1-14: Compute per-file added/removed summary counts from unified diff & include cwd!
		parsedCounts := parseUnifiedDiffCounts(d.Diff)
		files := make([]map[string]any, 0, len(d.Files))
		if len(d.Files) > 0 {
			for _, f := range d.Files {
				k := "update"
				if f.Status == "added" {
					k = "create"
				} else if f.Status == "deleted" {
					k = "delete"
				}
				entry := map[string]any{"path": f.Path, "kind": k}
				if stat, ok := parsedCounts[f.Path]; ok && stat.hasStat {
					entry["added"] = stat.added
					entry["removed"] = stat.removed
				}
				files = append(files, entry)
			}
		} else {
			for _, stat := range parsedCounts {
				files = append(files, map[string]any{
					"path":    stat.path,
					"kind":    stat.kind,
					"added":   stat.added,
					"removed": stat.removed,
				})
			}
		}
		m := map[string]any{
			"files": files,
			"diff":  d.Diff,
		}
		if cwd != "" {
			m["cwd"] = cwd
		}
		return "activity.file-change", d.DiffID, m, false

	case proxy.UsageUpdatedData:
		return "usage.updated", n.TurnID, map[string]any{
			"stepId":       d.StepID,
			"context":      d.Context,
			"conversation": d.Conversation,
		}, false

	case proxy.RuntimeErrorData:
		cid := n.TurnID
		if cid == "" {
			cid = string(d.DomainCode)
		}
		if cid == "" {
			cid = "runtime"
		}
		return "state.error", cid, map[string]any{
			"message":   proxy.RedactDiagnosticText(d.Message),
			"retryable": d.Retryable,
			"code":      string(d.DomainCode),
		}, false

	default:
		return n.Method, n.EventID, map[string]any{}, false
	}
}

func nullStr(s string) sql.NullString {
	if s == "" {
		return sql.NullString{}
	}
	return sql.NullString{String: s, Valid: true}
}
