package search

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

const (
	SearchSchemaVersion = 2
	MinQueryRunes       = 1
	MaxQueryRunes       = 256
	DefaultLimit        = 20
	MaxLimit            = 50
	DefaultScanBudget   = 1000

	indexRevisionConfigKey    = "search.index_revision"
	backfillCompleteConfigKey = "search.backfill_complete"
)

// ContractError represents a typed search API error with HTTP status mapping
// matching packages/shared/src/search.ts SearchFailureCode.
type ContractError struct {
	Code    string
	Message string
	Status  int
}

func (e *ContractError) Error() string {
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}

var (
	// AllowedKinds enumerates all server-searchable document kinds.
	AllowedKinds = map[string]bool{
		"session":    true,
		"message":    true,
		"workspace":  true,
		"worktree":   true,
		"task":       true,
		"agent":      true,
		"schedule":   true,
		"inbox":      true,
		"bot":        true,
		"im_message": true,
	}
	// RejectedUIKinds are client-only kinds that the host explicitly rejects with 400.
	RejectedUIKinds = map[string]bool{
		"setting": true,
		"command": true,
	}
)

// SearchCoverage matches packages/shared/src/search.ts SearchCoverage verbatim (P1-01).
type SearchCoverage struct {
	State    string `json:"state"` // "ready" | "building" | "partial" | "error"
	Complete bool   `json:"complete"`
	Indexed  int    `json:"indexed"`
	Pending  int    `json:"pending"`
}

// SearchResult matches packages/shared/src/search.ts SearchResult verbatim (P1-01).
type SearchResult struct {
	ID        string         `json:"id"`
	Kind      string         `json:"kind"`
	Title     string         `json:"title"`
	Subtitle  string         `json:"subtitle,omitempty"`
	Snippet   string         `json:"snippet,omitempty"`
	Ranges    []TextRange    `json:"ranges"`
	Target    map[string]any `json:"target"`
	UpdatedAt string         `json:"updated_at"`
	Archived  bool           `json:"archived"`
}

// SearchPage matches packages/shared/src/search.ts SearchPage verbatim (P1-01).
type SearchPage struct {
	Results       []SearchResult `json:"results"`
	NextCursor    *string        `json:"next_cursor"`
	IndexRevision string         `json:"index_revision"`
	Coverage      SearchCoverage `json:"coverage"`
	Strategy      string         `json:"strategy,omitempty"`
}

// SearchStatus matches packages/shared/src/search.ts SearchStatus verbatim (P1-01).
type SearchStatus struct {
	SchemaVersion    int            `json:"schema_version"`
	IndexRevision    string         `json:"index_revision"`
	FTS              string         `json:"fts"` // "trigram" | "unavailable"
	Coverage         SearchCoverage `json:"coverage"`
	BackfillComplete bool           `json:"backfill_complete"`
}

// QueryInput represents parsed parameters for GET /api/search.
type QueryInput struct {
	Query           string
	Types           []string
	WorkspaceID     string
	IncludeArchived bool
	Limit           int
	Cursor          string
}

// FindMatch matches packages/shared/src/search.ts FindMatch verbatim (P1-01).
type FindMatch struct {
	ID         string         `json:"id"`
	DocumentID string         `json:"document_id"`
	Target     map[string]any `json:"target"`
	Range      TextRange      `json:"range"`
	Snippet    string         `json:"snippet"`
}

// FindPage matches packages/shared/src/search.ts FindPage verbatim (P1-01).
type FindPage struct {
	Matches       []FindMatch    `json:"matches"`
	NextCursor    *string        `json:"next_cursor"`
	QueryRevision string         `json:"query_revision"`
	Total         int            `json:"total"`
	TotalComplete bool           `json:"total_complete"`
	Coverage      SearchCoverage `json:"coverage"`
}

// SearchContextSession matches packages/shared/src/search.ts SearchContextSession verbatim.
type SearchContextSession struct {
	ID          string  `json:"id"`
	Name        *string `json:"name"`
	Archived    int     `json:"archived"`
	ReadOnly    bool    `json:"read_only"`
	WorkspaceID *string `json:"workspace_id"`
	TaskID      *string `json:"task_id"`
	Projection  string  `json:"projection"` // always "search-context"
}

// SearchContextWindow matches packages/shared/src/search.ts SearchContextWindow verbatim.
type SearchContextWindow struct {
	TurnID   string `json:"turn_id"`
	Turn     int    `json:"turn"`
	Before   int    `json:"before"`
	After    int    `json:"after"`
	FromTurn int    `json:"from_turn"`
	ToTurn   int    `json:"to_turn"`
}

// ContextEventEnvelope matches EventEnvelope in packages/shared/src/web.ts (numeric ms timestamp, R2-09).
type ContextEventEnvelope struct {
	SessionID string `json:"session_id"`
	Turn      int    `json:"turn"`
	TurnID    string `json:"turn_id"`
	CallID    string `json:"call_id"`
	Event     string `json:"event"`
	TS        int64  `json:"ts"`
	Data      any    `json:"data"`
}

// SearchContextPage matches packages/shared/src/search.ts SearchContextPage verbatim.
type SearchContextPage struct {
	Session         SearchContextSession   `json:"session"`
	Events          []ContextEventEnvelope `json:"events"`
	HistoryComplete bool                   `json:"history_complete"`
	Window          SearchContextWindow    `json:"window"`
}

// ContextRequest holds parsed query params for GET /api/sessions/{id}/context.
type ContextRequest struct {
	SessionID    string
	DocumentID   string
	MessageID    string
	TurnID       string
	TurnNumber   *int
	Before       int
	After        int
	TextRevision string
}

// Service implements FTS5 trigram indexing and querying on top of M1's external-content
// rowid-linked search_documents / search_fts schema.
type Service struct {
	db         *sqlite.DB
	writeMu    sync.Mutex
	scanBudget int
	pending    atomic.Int64
	building   atomic.Bool
}

// NewService constructs a search Service bound to M1's SQLite DB.
func NewService(db *sqlite.DB) *Service {
	return &Service{
		db:         db,
		scanBudget: DefaultScanBudget,
	}
}

// SetScanBudget overrides the per-page document/occurrence scan budget (useful for bounded-scan tests).
func (s *Service) SetScanBudget(budget int) {
	if budget > 0 {
		s.scanBudget = budget
	}
}

func (s *Service) currentIndexRevision(ctx context.Context) string {
	if s.db == nil {
		return "1"
	}
	if val, ok, err := s.db.Settings().GetRaw(ctx, indexRevisionConfigKey); err == nil && ok && strings.TrimSpace(val) != "" {
		return strings.TrimSpace(val)
	}
	return "1"
}

func bumpIndexRevisionTx(ctx context.Context, tx *sql.Tx) (string, error) {
	var curStr string
	err := tx.QueryRowContext(ctx, `SELECT value FROM config WHERE key = ?`, indexRevisionConfigKey).Scan(&curStr)
	cur := int64(1)
	if err == nil {
		if parsed, pErr := strconv.ParseInt(strings.TrimSpace(curStr), 10, 64); pErr == nil && parsed >= 1 {
			cur = parsed
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	next := strconv.FormatInt(cur+1, 10)
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
	`, indexRevisionConfigKey, next); err != nil {
		return "", err
	}
	return next, nil
}

// UpsertDocument inserts or updates one document in search_documents; M1's external-content
// triggers automatically synchronize search_fts by integer rowid (M1 P1-12).
func (s *Service) UpsertDocument(ctx context.Context, doc storage.SearchDocument) error {
	if s.db == nil {
		return fmt.Errorf("search: database unavailable")
	}
	if strings.TrimSpace(doc.DocumentID) == "" || strings.TrimSpace(doc.Kind) == "" {
		return &ContractError{Code: "invalid_argument", Message: "document_id and kind are required", Status: 400}
	}
	if !AllowedKinds[doc.Kind] {
		return &ContractError{Code: "invalid_argument", Message: fmt.Sprintf("unsupported kind %q", doc.Kind), Status: 400}
	}
	doc.Normalized = normalizeText(doc.Title + "\n" + doc.Body)
	if doc.TextRevision == "" {
		doc.TextRevision = computeTextRevision(doc.Title, doc.Body)
	}

	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	tx, err := s.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	var wsID, sessID, turnID any
	if strings.TrimSpace(doc.WorkspaceID) != "" {
		wsID = doc.WorkspaceID
	}
	if strings.TrimSpace(doc.SessionID) != "" {
		sessID = doc.SessionID
	}
	if strings.TrimSpace(doc.TurnID) != "" {
		turnID = doc.TurnID
	}

	if _, err := tx.ExecContext(ctx, `
		INSERT INTO search_documents (
			document_id, kind, workspace_id, session_id, turn_id,
			title, body, normalized, text_revision, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(NULLIF(?, ''), datetime('now')))
		ON CONFLICT(document_id) DO UPDATE SET
			kind = excluded.kind,
			workspace_id = excluded.workspace_id,
			session_id = excluded.session_id,
			turn_id = excluded.turn_id,
			title = excluded.title,
			body = excluded.body,
			normalized = excluded.normalized,
			text_revision = excluded.text_revision,
			updated_at = datetime('now')
	`, doc.DocumentID, doc.Kind, wsID, sessID, turnID,
		doc.Title, doc.Body, doc.Normalized, doc.TextRevision, doc.UpdatedAt); err != nil {
		return err
	}
	if _, err := bumpIndexRevisionTx(ctx, tx); err != nil {
		return err
	}
	return tx.Commit()
}

// DeleteDocument removes a document from search_documents; M1's AFTER DELETE trigger
// removes the matching FTS5 entry by integer rowid.
func (s *Service) DeleteDocument(ctx context.Context, documentID string) error {
	if s.db == nil {
		return fmt.Errorf("search: database unavailable")
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	tx, err := s.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, `DELETE FROM search_documents WHERE document_id = ?`, documentID); err != nil {
		return err
	}
	if _, err := bumpIndexRevisionTx(ctx, tx); err != nil {
		return err
	}
	return tx.Commit()
}

// DeleteBySession removes all indexed documents associated with a session.
func (s *Service) DeleteBySession(ctx context.Context, sessionID string) error {
	if s.db == nil {
		return fmt.Errorf("search: database unavailable")
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	tx, err := s.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, `DELETE FROM search_documents WHERE session_id = ?`, sessionID); err != nil {
		return err
	}
	if _, err := bumpIndexRevisionTx(ctx, tx); err != nil {
		return err
	}
	return tx.Commit()
}

type cursorPayload struct {
	V             int    `json:"v"`
	Endpoint      string `json:"endpoint"`
	Schema        int    `json:"schema"`
	IndexRevision string `json:"indexRevision"`
	QueryRevision string `json:"queryRevision"`
	Offset        int    `json:"offset"`
	DocOffset     int    `json:"docOffset,omitempty"`
	OccOffset     int    `json:"occOffset,omitempty"`
}

func encodeCursor(p cursorPayload) string {
	raw, _ := json.Marshal(p)
	return base64.RawURLEncoding.EncodeToString(raw)
}

func decodeCursorStrict(token string) (cursorPayload, error) {
	if len(token) == 0 || len(token) > 4096 {
		return cursorPayload{}, &ContractError{Code: "invalid_argument", Message: "invalid cursor length", Status: 400}
	}
	raw, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil {
		return cursorPayload{}, &ContractError{Code: "invalid_argument", Message: "malformed cursor encoding", Status: 400}
	}
	var p cursorPayload
	// R2-10: Reject negative offset, docOffset, or occOffset before any slice indexing!
	if err := json.Unmarshal(raw, &p); err != nil || p.V != 1 || p.Offset < 0 || p.DocOffset < 0 || p.OccOffset < 0 || p.Endpoint == "" || p.QueryRevision == "" || p.IndexRevision == "" {
		return cursorPayload{}, &ContractError{Code: "invalid_argument", Message: "malformed cursor payload", Status: 400}
	}
	return p, nil
}

func computeQueryRevision(endpoint, norm string, types []string, wsID string, includeArchived bool, sessionID string) string {
	sortedTypes := append([]string(nil), types...)
	sort.Strings(sortedTypes)
	h := sha256.Sum256([]byte(fmt.Sprintf("%s\x00%s\x00%s\x00%s\x00%t\x00%s",
		endpoint, norm, strings.Join(sortedTypes, ","), wsID, includeArchived, sessionID)))
	return hex.EncodeToString(h[:16])
}

// Search executes paginated FTS5 trigram (or 1-2 char substring) search returning the exact
// @gian/shared SearchPage contract (P1-01, P1-02, P1-03, P0-11).
func (s *Service) Search(ctx context.Context, in QueryInput) (SearchPage, error) {
	if s.db == nil {
		return SearchPage{}, fmt.Errorf("search: database unavailable")
	}
	trimmed := strings.TrimSpace(in.Query)
	runeCount := utf8.RuneCountInString(trimmed)
	if runeCount < MinQueryRunes || runeCount > MaxQueryRunes {
		return SearchPage{}, &ContractError{
			Code:    "invalid_argument",
			Message: "query must be between 1 and 256 Unicode code points",
			Status:  400,
		}
	}

	cleanTypes, err := validateKinds(in.Types)
	if err != nil {
		return SearchPage{}, err
	}

	limit := in.Limit
	if limit <= 0 {
		limit = DefaultLimit
	}
	if limit > MaxLimit {
		return SearchPage{}, &ContractError{
			Code:    "invalid_argument",
			Message: "limit must be between 1 and 50",
			Status:  400,
		}
	}

	norm := normalizeText(trimmed)
	if norm == "" {
		return SearchPage{}, &ContractError{
			Code:    "invalid_argument",
			Message: "query cannot be whitespace only",
			Status:  400,
		}
	}

	// R2-11: Automatically backfill a freshly imported / unindexed database on first query!
	if err := s.ensureBackfilledIfNeeded(ctx); err != nil {
		return SearchPage{}, err
	}

	indexRev := s.currentIndexRevision(ctx)
	queryRev := computeQueryRevision("search", norm, cleanTypes, in.WorkspaceID, in.IncludeArchived, "")
	offset := 0
	if in.Cursor != "" {
		cp, err := decodeCursorStrict(in.Cursor)
		if err != nil {
			// P1-02: malformed cursor MUST return 400 invalid_argument (not 409).
			return SearchPage{}, err
		}
		if cp.Endpoint != "search" || cp.Schema != SearchSchemaVersion || cp.QueryRevision != queryRev || cp.IndexRevision != indexRev {
			return SearchPage{}, &ContractError{
				Code:    "stale_cursor",
				Message: "search cursor is stale",
				Status:  409,
			}
		}
		offset = cp.Offset
	}

	useTrigram := utf8.RuneCountInString(norm) >= 3 && s.hasTrigramFTS(ctx)
	var where []string
	var args []any

	// P0-11 & R2-11: Enforce live session visibility (hidden = 0) and archived filtering for sessions, schedules, AND tasks!
	where = append(where, `(d.session_id IS NULL OR (s.id IS NOT NULL AND s.hidden = 0))`)
	if !in.IncludeArchived {
		where = append(where, `(d.session_id IS NULL OR s.archived = 0)`)
		where = append(where, `(d.kind <> 'schedule' OR sc.status IS NULL OR sc.status <> 'archived')`)
		where = append(where, `(d.kind <> 'task' OR tk.status IS NULL OR tk.status <> 'archived')`)
	}
	if len(cleanTypes) > 0 {
		ph := make([]string, len(cleanTypes))
		for i, k := range cleanTypes {
			ph[i] = "?"
			args = append(args, k)
		}
		where = append(where, fmt.Sprintf("d.kind IN (%s)", strings.Join(ph, ",")))
	}
	if in.WorkspaceID != "" {
		where = append(where, "d.workspace_id = ?")
		args = append(args, in.WorkspaceID)
	}
	whereClause := " AND " + strings.Join(where, " AND ")

	const joins = `
		LEFT JOIN sessions s ON s.id = d.session_id
		LEFT JOIN turns t ON t.id = d.turn_id
		LEFT JOIN tasks tk ON d.kind = 'task' AND tk.id = SUBSTR(d.document_id, 6)
		LEFT JOIN schedules sc ON d.kind = 'schedule' AND sc.id = SUBSTR(d.document_id, 10)
		LEFT JOIN inbox_items ib ON d.kind = 'inbox' AND ib.id = SUBSTR(d.document_id, 7)
	`

	var sqlStr string
	var strategy string
	fetchLimit := limit + 1
	if useTrigram {
		strategy = "trigram"
		matchExpr := `"` + strings.ReplaceAll(norm, `"`, `""`) + `"`
		args = append([]any{matchExpr}, args...)
		args = append(args, fetchLimit, offset)
		// M1 P1-12: Join strictly via integer rowid (d.id = search_fts.rowid).
		sqlStr = fmt.Sprintf(`
			SELECT d.document_id, d.kind, COALESCE(d.workspace_id, ''), COALESCE(d.session_id, ''), COALESCE(d.turn_id, ''),
			       d.title, d.body, d.text_revision, d.updated_at,
			       COALESCE(s.archived, 0), COALESCE(t.turn_number, 0), COALESCE(sc.status, ''), COALESCE(tk.status, ''), COALESCE(ib.generation, 1),
			       COALESCE(s.name, '')
			FROM search_fts
			JOIN search_documents d ON d.id = search_fts.rowid
			%s
			WHERE search_fts MATCH ?%s
			ORDER BY bm25(search_fts) ASC, d.updated_at DESC, d.document_id ASC
			LIMIT ? OFFSET ?
		`, joins, whereClause)
	} else {
		strategy = "substring"
		likePattern := "%" + escapeLike(norm) + "%"
		args = append([]any{likePattern}, args...)
		args = append(args, fetchLimit, offset)
		sqlStr = fmt.Sprintf(`
			SELECT d.document_id, d.kind, COALESCE(d.workspace_id, ''), COALESCE(d.session_id, ''), COALESCE(d.turn_id, ''),
			       d.title, d.body, d.text_revision, d.updated_at,
			       COALESCE(s.archived, 0), COALESCE(t.turn_number, 0), COALESCE(sc.status, ''), COALESCE(tk.status, ''), COALESCE(ib.generation, 1),
			       COALESCE(s.name, '')
			FROM search_documents d
			%s
			WHERE d.normalized LIKE ? ESCAPE '\'%s
			ORDER BY d.updated_at DESC, d.document_id ASC
			LIMIT ? OFFSET ?
		`, joins, whereClause)
	}

	rows, err := s.db.Reader().QueryContext(ctx, sqlStr, args...)
	if err != nil {
		return SearchPage{}, err
	}
	defer rows.Close()

	results := []SearchResult{}
	for rows.Next() {
		var docID, kind, wsID, sessID, turnID, title, body, textRev, updatedAt, schedStatus, taskStatus, sessName string
		var sessArchived, turnNum, inboxGen int
		if err := rows.Scan(
			&docID, &kind, &wsID, &sessID, &turnID,
			&title, &body, &textRev, &updatedAt,
			&sessArchived, &turnNum, &schedStatus, &taskStatus, &inboxGen,
			&sessName,
		); err != nil {
			return SearchPage{}, err
		}
		sourceText := body
		if strings.TrimSpace(sourceText) == "" {
			sourceText = title
		}
		snippet, ranges := BuildPlainSnippet(sourceText, trimmed, 160)
		archived := sessArchived != 0 || schedStatus == "archived" || taskStatus == "archived"
		target := buildSearchTarget(docID, kind, wsID, sessID, turnID, turnNum, title, textRev, archived, inboxGen)

		displayTitle := title
		if kind == "message" {
			if _, _, _, isRawKey := parseCanonicalMessageID(displayTitle); isRawKey || strings.TrimSpace(displayTitle) == "" {
				if strings.TrimSpace(sessName) != "" {
					displayTitle = strings.TrimSpace(sessName)
				} else {
					displayTitle = "Untitled session"
				}
			}
		}

		results = append(results, SearchResult{
			ID:        docID,
			Kind:      kind,
			Title:     displayTitle,
			Snippet:   snippet,
			Ranges:    ranges,
			Target:    target,
			UpdatedAt: storage.NormalizeTimestamp(updatedAt),
			Archived:  archived,
		})
	}
	if err := rows.Err(); err != nil {
		return SearchPage{}, err
	}

	var nextCursor *string
	if len(results) > limit {
		results = results[:limit]
		nc := encodeCursor(cursorPayload{
			V:             1,
			Endpoint:      "search",
			Schema:        SearchSchemaVersion,
			IndexRevision: indexRev,
			QueryRevision: queryRev,
			Offset:        offset + limit,
		})
		nextCursor = &nc
	}

	coverage, err := s.Coverage(ctx, false)
	if err != nil {
		return SearchPage{}, err
	}

	return SearchPage{
		Results:       results,
		NextCursor:    nextCursor,
		IndexRevision: indexRev,
		Coverage:      coverage,
		Strategy:      strategy,
	}, nil
}

func extractCanonicalMessageID(docID, turnID, title string) string {
	if strings.HasPrefix(docID, "msg:") {
		rest := strings.TrimPrefix(docID, "msg:")
		if turnID != "" && strings.HasPrefix(rest, turnID+":") {
			candidate := strings.TrimPrefix(rest, turnID+":")
			if _, _, _, ok := parseCanonicalMessageID(candidate); ok {
				return candidate
			}
		} else if idx := strings.IndexByte(rest, ':'); idx >= 0 {
			candidate := rest[idx+1:]
			if _, _, _, ok := parseCanonicalMessageID(candidate); ok {
				return candidate
			}
		}
	}
	return title
}

func buildSearchTarget(docID, kind, wsID, sessID, turnID string, turnNum int, title, textRev string, archived bool, inboxGen int) map[string]any {
	switch kind {
	case "session":
		id := sessID
		if id == "" {
			id = strings.TrimPrefix(docID, "session:")
		}
		return map[string]any{
			"type":       "session",
			"session_id": id,
			"archived":   archived,
		}
	case "message":
		// Extract canonical folded message_id (<turn>:<user|assistant>:<call_id|itemId>) from
		// docID ("msg:<turnID>:<messageID>") first, falling back to legacy title key if present.
		rawKey := ""
		if strings.HasPrefix(docID, "msg:") {
			rest := strings.TrimPrefix(docID, "msg:")
			if turnID != "" && strings.HasPrefix(rest, turnID+":") {
				rawKey = strings.TrimPrefix(rest, turnID+":")
			} else if idx := strings.IndexByte(rest, ':'); idx >= 0 {
				rawKey = rest[idx+1:]
			}
		}
		msgID := rawKey
		msgKind := "assistant"
		if _, parsedKind, _, ok := parseCanonicalMessageID(rawKey); ok {
			msgKind = parsedKind
		} else if _, parsedKind, _, ok := parseCanonicalMessageID(title); ok {
			msgID = title
			msgKind = parsedKind
		} else {
			if strings.HasPrefix(docID, "turn:") || strings.HasPrefix(title, "user.") || title == "user_message" {
				msgKind = "user"
			}
			itemID := strings.TrimPrefix(strings.TrimPrefix(docID, "event:"), "turn:")
			msgID = fmt.Sprintf("%d:%s:%s", turnNum, msgKind, itemID)
		}
		return map[string]any{
			"type":          "session",
			"session_id":    sessID,
			"turn_id":       turnID,
			"turn":          turnNum,
			"message_id":    msgID,
			"message_kind":  msgKind,
			"text_revision": textRev,
			"archived":      archived,
		}
	case "workspace":
		id := wsID
		if id == "" {
			id = strings.TrimPrefix(docID, "workspace:")
		}
		return map[string]any{
			"type":         "workspace",
			"workspace_id": id,
		}
	case "worktree":
		sid := sessID
		wtID := "ws:" + wsID
		var sessPtr any = nil
		if sid != "" {
			wtID = "wt:" + sid
			sessPtr = sid
		}
		return map[string]any{
			"type":            "worktree",
			"working_tree_id": wtID,
			"workspace_id":    wsID,
			"session_id":      sessPtr,
			"archived":        archived,
		}
	case "task":
		return map[string]any{
			"type":    "task",
			"task_id": strings.TrimPrefix(docID, "task:"),
		}
	case "agent":
		return map[string]any{
			"type":     "agent",
			"agent_id": strings.TrimPrefix(docID, "agent:"),
		}
	case "schedule":
		return map[string]any{
			"type":        "schedule",
			"schedule_id": strings.TrimPrefix(docID, "schedule:"),
			"archived":    archived,
		}
	case "inbox":
		return map[string]any{
			"type":       "inbox",
			"inbox_id":   strings.TrimPrefix(docID, "inbox:"),
			"generation": max(1, inboxGen),
		}
	default:
		return map[string]any{
			"type": kind,
			"id":   docID,
		}
	}
}

// FindInSession finds matching occurrences within a visible (hidden=0) session using
// bounded streaming pagination (P0-11, P1-01, P1-03, P1-04).
func (s *Service) FindInSession(ctx context.Context, sessionID, query string, limit int, cursor string) (FindPage, error) {
	if s.db == nil {
		return FindPage{}, fmt.Errorf("search: database unavailable")
	}
	var archivedInt int
	err := s.db.Reader().QueryRowContext(ctx, `
		SELECT archived FROM sessions WHERE id = ? AND hidden = 0
	`, sessionID).Scan(&archivedInt)
	if errors.Is(err, sql.ErrNoRows) {
		return FindPage{}, &ContractError{Code: "not_found", Message: "session not found", Status: 404}
	}
	if err != nil {
		return FindPage{}, err
	}
	archived := archivedInt != 0

	trimmed := strings.TrimSpace(query)
	rc := utf8.RuneCountInString(trimmed)
	if rc < MinQueryRunes || rc > MaxQueryRunes {
		return FindPage{}, &ContractError{Code: "invalid_argument", Message: "query must be 1..256 code points", Status: 400}
	}
	if limit <= 0 {
		limit = DefaultLimit
	}
	if limit > MaxLimit {
		return FindPage{}, &ContractError{Code: "invalid_argument", Message: "limit must be 1..50", Status: 400}
	}

	norm := normalizeText(trimmed)
	if norm == "" {
		return FindPage{}, &ContractError{Code: "invalid_argument", Message: "query cannot be whitespace only", Status: 400}
	}

	// R2-11: Automatically backfill a freshly imported / unindexed database on first query!
	if err := s.ensureBackfilledIfNeeded(ctx); err != nil {
		return FindPage{}, err
	}

	indexRev := s.currentIndexRevision(ctx)
	queryRev := computeQueryRevision("find", norm, []string{"message"}, "", true, sessionID)
	docOffset := 0
	occOffset := 0
	if cursor != "" {
		cp, err := decodeCursorStrict(cursor)
		if err != nil {
			return FindPage{}, err
		}
		if cp.Endpoint != "find" || cp.Schema != SearchSchemaVersion || cp.QueryRevision != queryRev || cp.IndexRevision != indexRev {
			return FindPage{}, &ContractError{Code: "stale_cursor", Message: "cursor is stale", Status: 409}
		}
		docOffset = cp.DocOffset
		occOffset = cp.OccOffset
	}

	useTrigram := utf8.RuneCountInString(norm) >= 3 && s.hasTrigramFTS(ctx)
	budget := s.scanBudget
	if budget <= 0 {
		budget = DefaultScanBudget
	}

	var rows *sql.Rows
	if useTrigram {
		matchExpr := `"` + strings.ReplaceAll(norm, `"`, `""`) + `"`
		rows, err = s.db.Reader().QueryContext(ctx, `
			SELECT d.document_id, COALESCE(d.turn_id, ''), COALESCE(t.turn_number, 0),
			       d.title, d.body, d.text_revision
			FROM search_fts
			JOIN search_documents d ON d.id = search_fts.rowid
			LEFT JOIN turns t ON t.id = d.turn_id
			WHERE search_fts MATCH ? AND d.session_id = ? AND d.kind = 'message'
			ORDER BY COALESCE(t.turn_number, 0) ASC, d.id ASC
			LIMIT ? OFFSET ?
		`, matchExpr, sessionID, budget+1, docOffset)
	} else {
		likePattern := "%" + escapeLike(norm) + "%"
		rows, err = s.db.Reader().QueryContext(ctx, `
			SELECT d.document_id, COALESCE(d.turn_id, ''), COALESCE(t.turn_number, 0),
			       d.title, d.body, d.text_revision
			FROM search_documents d
			LEFT JOIN turns t ON t.id = d.turn_id
			WHERE d.normalized LIKE ? ESCAPE '\' AND d.session_id = ? AND d.kind = 'message'
			ORDER BY COALESCE(t.turn_number, 0) ASC, d.id ASC
			LIMIT ? OFFSET ?
		`, likePattern, sessionID, budget+1, docOffset)
	}
	if err != nil {
		return FindPage{}, err
	}
	defer rows.Close()

	matches := []FindMatch{}
	totalCounted := 0
	totalComplete := true
	stoppedByBudget := false
	docsScanned := 0
	var nextCursor *string

	for rows.Next() {
		if docsScanned >= budget {
			stoppedByBudget = true
			totalComplete = false
			if nextCursor == nil {
				nc := encodeCursor(cursorPayload{
					V:             1,
					Endpoint:      "find",
					Schema:        SearchSchemaVersion,
					IndexRevision: indexRev,
					QueryRevision: queryRev,
					DocOffset:     docOffset + docsScanned,
					OccOffset:     0,
				})
				nextCursor = &nc
			}
			break
		}
		var docID, turnID, title, body, rev string
		var turnNum int
		if err := rows.Scan(&docID, &turnID, &turnNum, &title, &body, &rev); err != nil {
			return FindPage{}, err
		}

		startIdx := 0
		if docsScanned == 0 {
			startIdx = occOffset
		}
		// R2-10: Detect >budget matches INSIDE a single long document (e.g., 1,001 matches with budget 1,000),
		// marking totalComplete=false and emitting a continuation cursor at the next occurrence offset!
		remainingBudget := budget - totalCounted
		if remainingBudget <= 0 {
			stoppedByBudget = true
			totalComplete = false
			if nextCursor == nil {
				nc := encodeCursor(cursorPayload{
					V:             1,
					Endpoint:      "find",
					Schema:        SearchSchemaVersion,
					IndexRevision: indexRev,
					QueryRevision: queryRev,
					DocOffset:     docOffset + docsScanned,
					OccOffset:     startIdx,
				})
				nextCursor = &nc
			}
			break
		}

		maxFetch := startIdx + remainingBudget + 1
		docRanges := FindLiteralUTF16Ranges(body, trimmed, maxFetch)
		docTruncated := len(docRanges) > startIdx+remainingBudget
		endIdx := len(docRanges)
		if docTruncated {
			endIdx = startIdx + remainingBudget
			stoppedByBudget = true
			totalComplete = false
		}

		target := buildSearchTarget(docID, "message", "", sessionID, turnID, turnNum, title, rev, archived, 1)
		snippet, _ := BuildPlainSnippet(body, trimmed, 140)

		for idx := startIdx; idx < endIdx; idx++ {
			totalCounted++
			if len(matches) < limit {
				matches = append(matches, FindMatch{
					ID:         fmt.Sprintf("%s:%d", docID, idx),
					DocumentID: docID,
					Target:     target,
					Range:      docRanges[idx],
					Snippet:    snippet,
				})
			} else if nextCursor == nil {
				nc := encodeCursor(cursorPayload{
					V:             1,
					Endpoint:      "find",
					Schema:        SearchSchemaVersion,
					IndexRevision: indexRev,
					QueryRevision: queryRev,
					DocOffset:     docOffset + docsScanned,
					OccOffset:     idx,
				})
				nextCursor = &nc
			}
		}
		if docTruncated {
			if nextCursor == nil {
				nc := encodeCursor(cursorPayload{
					V:             1,
					Endpoint:      "find",
					Schema:        SearchSchemaVersion,
					IndexRevision: indexRev,
					QueryRevision: queryRev,
					DocOffset:     docOffset + docsScanned,
					OccOffset:     endIdx,
				})
				nextCursor = &nc
			}
			break
		}
		docsScanned++
	}
	if err := rows.Err(); err != nil {
		return FindPage{}, err
	}

	// Budget breaks leave rows open. Coverage needs a reader of its own.
	if err := rows.Close(); err != nil {
		return FindPage{}, err
	}
	coverage, err := s.Coverage(ctx, stoppedByBudget)
	if err != nil {
		return FindPage{}, err
	}

	return FindPage{
		Matches:       matches,
		NextCursor:    nextCursor,
		QueryRevision: queryRev,
		Total:         totalCounted,
		TotalComplete: totalComplete && docOffset == 0 && occOffset == 0,
		Coverage:      coverage,
	}, nil
}

// ReadContext retrieves canonical SearchContextPage for a visible session, honoring both
// document_id and message_id and enforcing text_revision (P0-11, P1-01, P1-02).
func (s *Service) ReadContext(ctx context.Context, req ContextRequest) (SearchContextPage, error) {
	if s.db == nil {
		return SearchContextPage{}, fmt.Errorf("search: database unavailable")
	}
	if req.Before < 0 || req.Before > 2 || req.After < 0 || req.After > 2 {
		return SearchContextPage{}, &ContractError{Code: "invalid_argument", Message: "before and after must be between 0 and 2", Status: 400}
	}
	if req.TextRevision != "" && req.DocumentID == "" && req.MessageID == "" {
		return SearchContextPage{}, &ContractError{Code: "invalid_argument", Message: "document_id or message_id is required with text_revision", Status: 400}
	}

	// R2-09: Validate message_id identity format strictly BEFORE DB queries (400 invalid_argument)!
	if req.MessageID != "" {
		if _, _, _, ok := parseCanonicalMessageID(req.MessageID); !ok {
			return SearchContextPage{}, &ContractError{Code: "invalid_argument", Message: "invalid message_id format", Status: 400}
		}
	}
	if req.TurnNumber != nil && *req.TurnNumber < 1 {
		return SearchContextPage{}, &ContractError{Code: "invalid_argument", Message: "turn must be >= 1", Status: 400}
	}

	// P0-11: Hidden sessions must return 404.
	var sess SearchContextSession
	var nameNS, wsNS, taskNS sql.NullString
	err := s.db.Reader().QueryRowContext(ctx, `
		SELECT id, name, archived, workspace_id, task_id
		FROM sessions WHERE id = ? AND hidden = 0
	`, req.SessionID).Scan(&sess.ID, &nameNS, &sess.Archived, &wsNS, &taskNS)
	if errors.Is(err, sql.ErrNoRows) {
		return SearchContextPage{}, &ContractError{Code: "not_found", Message: "session not found", Status: 404}
	}
	if err != nil {
		return SearchContextPage{}, err
	}
	if nameNS.Valid {
		v := nameNS.String
		sess.Name = &v
	}
	if wsNS.Valid {
		v := wsNS.String
		sess.WorkspaceID = &v
	}
	if taskNS.Valid {
		v := taskNS.String
		sess.TaskID = &v
	}
	sess.ReadOnly = sess.Archived != 0
	sess.Projection = "search-context"

	// R2-09: Validate ALL anchors together matching packages/host/src/search/query.ts:645-700!
	var docTurnID, docTitle, docRev string
	hasDocAnchor := false
	if req.DocumentID != "" {
		var docSess, docKind string
		err := s.db.Reader().QueryRowContext(ctx, `
			SELECT kind, COALESCE(session_id, ''), COALESCE(turn_id, ''), title, text_revision
			FROM search_documents WHERE document_id = ?
		`, req.DocumentID).Scan(&docKind, &docSess, &docTurnID, &docTitle, &docRev)
		if errors.Is(err, sql.ErrNoRows) || docKind != "message" || docSess != req.SessionID {
			return SearchContextPage{}, &ContractError{Code: "not_found", Message: "message not found", Status: 404}
		}
		if err != nil {
			return SearchContextPage{}, err
		}
		storedMsgID := extractCanonicalMessageID(req.DocumentID, docTurnID, docTitle)
		if req.MessageID != "" && storedMsgID != req.MessageID {
			return SearchContextPage{}, &ContractError{Code: "text_revision_mismatch", Message: "message revision does not match", Status: 409}
		}
		if req.TextRevision != "" && req.TextRevision != docRev {
			return SearchContextPage{}, &ContractError{Code: "text_revision_mismatch", Message: "message revision does not match", Status: 409}
		}
		hasDocAnchor = true
	} else if req.MessageID != "" {
		var matchedDocID string
		err := s.db.Reader().QueryRowContext(ctx, `
			SELECT document_id, COALESCE(turn_id, ''), title, text_revision
			FROM search_documents
			WHERE kind = 'message' AND session_id = ?
			  AND (document_id = 'msg:' || COALESCE(turn_id, '') || ':' || ? OR title = ?)
			LIMIT 1
		`, req.SessionID, req.MessageID, req.MessageID).Scan(&matchedDocID, &docTurnID, &docTitle, &docRev)
		if errors.Is(err, sql.ErrNoRows) {
			return SearchContextPage{}, &ContractError{Code: "not_found", Message: "message not found", Status: 404}
		}
		if err != nil {
			return SearchContextPage{}, err
		}
		if req.TextRevision != "" && req.TextRevision != docRev {
			return SearchContextPage{}, &ContractError{Code: "text_revision_mismatch", Message: "message revision does not match", Status: 409}
		}
		hasDocAnchor = true
	}

	var centerTurnID string
	var centerNum int
	switch {
	case req.TurnID != "" && req.TurnNumber != nil:
		var tSess string
		err := s.db.Reader().QueryRowContext(ctx, `
			SELECT id, session_id, turn_number FROM turns WHERE id = ?
		`, req.TurnID).Scan(&centerTurnID, &tSess, &centerNum)
		if errors.Is(err, sql.ErrNoRows) || tSess != req.SessionID || centerNum != *req.TurnNumber {
			return SearchContextPage{}, &ContractError{Code: "invalid_argument", Message: "turn_id does not match turn", Status: 400}
		}
		if err != nil {
			return SearchContextPage{}, err
		}
	case req.TurnID != "":
		err := s.db.Reader().QueryRowContext(ctx, `
			SELECT id, turn_number FROM turns WHERE id = ? AND session_id = ?
		`, req.TurnID, req.SessionID).Scan(&centerTurnID, &centerNum)
		if errors.Is(err, sql.ErrNoRows) {
			return SearchContextPage{}, &ContractError{Code: "not_found", Message: "turn not found", Status: 404}
		}
		if err != nil {
			return SearchContextPage{}, err
		}
	case req.TurnNumber != nil:
		err := s.db.Reader().QueryRowContext(ctx, `
			SELECT id, turn_number FROM turns WHERE session_id = ? AND turn_number = ?
		`, req.SessionID, *req.TurnNumber).Scan(&centerTurnID, &centerNum)
		if errors.Is(err, sql.ErrNoRows) {
			return SearchContextPage{}, &ContractError{Code: "not_found", Message: "turn not found", Status: 404}
		}
		if err != nil {
			return SearchContextPage{}, err
		}
	case hasDocAnchor && docTurnID != "":
		err := s.db.Reader().QueryRowContext(ctx, `
			SELECT id, turn_number FROM turns WHERE id = ? AND session_id = ?
		`, docTurnID, req.SessionID).Scan(&centerTurnID, &centerNum)
		if errors.Is(err, sql.ErrNoRows) {
			return SearchContextPage{}, &ContractError{Code: "not_found", Message: "turn not found", Status: 404}
		}
		if err != nil {
			return SearchContextPage{}, err
		}
	default:
		return SearchContextPage{}, &ContractError{Code: "invalid_argument", Message: "turn_id or turn is required", Status: 400}
	}

	if hasDocAnchor && docTurnID != "" && docTurnID != centerTurnID {
		return SearchContextPage{}, &ContractError{Code: "text_revision_mismatch", Message: "message revision does not match", Status: 409}
	}

	fromTurn := max(1, centerNum-req.Before)
	toTurn := centerNum + req.After

	rows, err := s.db.Reader().QueryContext(ctx, `
		SELECT e.session_id, t.turn_number, e.turn_id, e.call_id, e.type, e.data, e.created_at
		FROM events e
		JOIN turns t ON t.id = e.turn_id AND t.session_id = e.session_id
		WHERE e.session_id = ? AND t.turn_number >= ? AND t.turn_number <= ?
		ORDER BY COALESCE(e.sequence, e.rowid) ASC
	`, req.SessionID, fromTurn, toTurn)
	if err != nil {
		return SearchContextPage{}, err
	}
	defer rows.Close()

	type rawContextEvent struct {
		env     ContextEventEnvelope
		rawData string
	}
	var rawEvents []rawContextEvent
	for rows.Next() {
		var item rawContextEvent
		var rawTS string
		if err := rows.Scan(&item.env.SessionID, &item.env.Turn, &item.env.TurnID, &item.env.CallID, &item.env.Event, &item.rawData, &rawTS); err != nil {
			return SearchContextPage{}, err
		}
		item.env.TS = parseEventTimestampMillis(rawTS)
		rawEvents = append(rawEvents, item)
	}
	if err := rows.Err(); err != nil {
		return SearchContextPage{}, err
	}
	// R2-09: Close event rows BEFORE issuing artifact hydration queries so a single-connection
	// reader pool NEVER deadlocks waiting for a second reader connection!
	_ = rows.Close()

	events := make([]ContextEventEnvelope, 0, len(rawEvents))
	for _, item := range rawEvents {
		item.env.Data = hydrateEventData(ctx, s.db.Reader(), item.rawData)
		events = append(events, item.env)
	}

	return SearchContextPage{
		Session:         sess,
		Events:          events,
		HistoryComplete: true,
		Window: SearchContextWindow{
			TurnID:   centerTurnID,
			Turn:     centerNum,
			Before:   req.Before,
			After:    req.After,
			FromTurn: fromTurn,
			ToTurn:   toTurn,
		},
	}, nil
}

// Status returns FTS5 mode and index coverage telemetry matching packages/shared/src/search.ts SearchStatus.
func (s *Service) Status(ctx context.Context) (SearchStatus, error) {
	coverage, err := s.Coverage(ctx, false)
	if err != nil {
		return SearchStatus{}, err
	}
	ftsMode := "unavailable"
	if s.hasTrigramFTS(ctx) {
		ftsMode = "trigram"
	}
	return SearchStatus{
		SchemaVersion:    SearchSchemaVersion,
		IndexRevision:    s.currentIndexRevision(ctx),
		FTS:              ftsMode,
		Coverage:         coverage,
		BackfillComplete: coverage.Complete,
	}, nil
}

// Coverage computes exact SearchCoverage ({state, complete, indexed, pending}).
// On a freshly imported / unbackfilled database containing source rows, reports
// state="building", complete=false, pending>0 rather than falsely reporting ready/empty (R2-11).
func (s *Service) Coverage(ctx context.Context, partialScan bool) (SearchCoverage, error) {
	var total int
	if err := s.db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM search_documents`).Scan(&total); err != nil {
		return SearchCoverage{}, err
	}
	pending := int(s.pending.Load())
	backfilled := s.isBackfillComplete(ctx)
	unindexedSources := 0
	if !backfilled {
		unindexedSources = s.countSearchableSourceRows(ctx)
		if unindexedSources > 0 {
			pending += unindexedSources
		}
	}

	state := "ready"
	complete := true
	if s.building.Load() || (!backfilled && unindexedSources > 0) {
		state = "building"
		complete = false
	} else if pending > 0 || partialScan {
		state = "partial"
		complete = false
	}
	return SearchCoverage{
		State:    state,
		Complete: complete,
		Indexed:  total,
		Pending:  pending,
	}, nil
}

func (s *Service) isBackfillComplete(ctx context.Context) bool {
	if s.db == nil {
		return true
	}
	val, ok, err := s.db.Settings().GetRaw(ctx, backfillCompleteConfigKey)
	return err == nil && ok && strings.TrimSpace(val) == "1"
}

func (s *Service) countSearchableSourceRows(ctx context.Context) int {
	if s.db == nil {
		return 0
	}
	var cnt int
	_ = s.db.Reader().QueryRowContext(ctx, `
		SELECT
			(SELECT COUNT(*) FROM workspaces WHERE hidden = 0) +
			(SELECT COUNT(*) FROM sessions WHERE hidden = 0) +
			(SELECT COUNT(*) FROM tasks) +
			(SELECT COUNT(*) FROM agents) +
			(SELECT COUNT(*) FROM schedules) +
			(SELECT COUNT(*) FROM pa_bots WHERE deleted_at IS NULL) +
			(SELECT COUNT(*) FROM im_messages)
	`).Scan(&cnt)
	return cnt
}

// InvalidateBackfill marks the persistent search backfill state dirty so subsequent
// queries reindex newly imported or mutated records before serving results (R2-11).
func (s *Service) InvalidateBackfill(ctx context.Context) error {
	if s.db == nil {
		return nil
	}
	return s.db.Settings().SetRaw(ctx, backfillCompleteConfigKey, "0")
}

// InvalidateBackfillTx marks the persistent search backfill state dirty inside an active transaction (R2-11).
func InvalidateBackfillTx(ctx context.Context, tx *sql.Tx) error {
	if tx == nil {
		return nil
	}
	_, err := tx.ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES (?, '0', datetime('now'))
		ON CONFLICT(key) DO UPDATE SET value = '0', updated_at = datetime('now')
	`, backfillCompleteConfigKey)
	return err
}

// ensureBackfilledIfNeeded automatically backfills a freshly imported, re-imported, or
// invalidated database on the next search/find query whenever backfill_complete != '1' (R2-11).
func (s *Service) ensureBackfilledIfNeeded(ctx context.Context) error {
	if s.db == nil || s.isBackfillComplete(ctx) {
		return nil
	}
	var indexed int
	if err := s.db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM search_documents`).Scan(&indexed); err != nil {
		return err
	}
	if indexed == 0 && s.countSearchableSourceRows(ctx) == 0 {
		return nil
	}
	_, err := s.ReindexAll(ctx)
	return err
}

// parseCanonicalMessageID enforces packages/shared/src/search.ts parseMessageIdentity (R2-09).
func parseCanonicalMessageID(raw string) (turn int, kind string, itemID string, ok bool) {
	parts := strings.SplitN(raw, ":", 3)
	if len(parts) != 3 {
		return 0, "", "", false
	}
	n, err := strconv.Atoi(parts[0])
	if err != nil || n < 1 {
		return 0, "", "", false
	}
	if parts[1] != "user" && parts[1] != "assistant" {
		return 0, "", "", false
	}
	if strings.TrimSpace(parts[2]) == "" {
		return 0, "", "", false
	}
	return n, parts[1], parts[2], true
}

func parseEventTimestampMillis(raw string) int64 {
	t := strings.TrimSpace(raw)
	if t == "" {
		return 0
	}
	if n, err := strconv.ParseInt(t, 10, 64); err == nil {
		if n > 1_000_000_000_000 {
			return n
		}
		if n > 0 {
			return n * 1000
		}
		return 0
	}
	for _, layout := range []string{
		time.RFC3339Nano,
		time.RFC3339,
		"2006-01-02 15:04:05.999999999",
		"2006-01-02 15:04:05",
		"2006-01-02T15:04:05",
	} {
		if parsed, err := time.Parse(layout, t); err == nil {
			return parsed.UTC().UnixMilli()
		}
	}
	return 0
}

type sqlQuerier interface {
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}

const maxArtifactHydrationDepth = 16

// isArtifactRefMap matches packages/host/src/session/event-store.ts:440-445 verbatim:
// requires __gian_artifact === 1 (numeric), non-empty string id, and format in {'text','json','data-url'} (R2-09).
func isArtifactRefMap(m map[string]any) (string, bool) {
	if m == nil {
		return "", false
	}
	marker, ok := m["__gian_artifact"].(float64)
	if !ok || marker != 1 {
		return "", false
	}
	id, ok := m["id"].(string)
	if !ok || id == "" {
		return "", false
	}
	format, ok := m["format"].(string)
	if !ok || (format != "text" && format != "json" && format != "data-url") {
		return "", false
	}
	return id, true
}

// hydrateEventData decodes an event payload string and resolves Event Storage v3 envelopes
// (__gian_event: 3) and {"__gian_artifact": 1, "id": "..."} references (including data-url
// MIME formatting and nested JSON artifacts) matching packages/host/src/session/event-store.ts:150-297 (R2-09).
// Shared identically between search indexing and search context retrieval!
func hydrateEventData(ctx context.Context, q sqlQuerier, rawData string) any {
	var parsed any
	if err := json.Unmarshal([]byte(rawData), &parsed); err != nil {
		return rawData
	}
	if q == nil {
		return parsed
	}
	cache := make(map[string]any)
	visiting := make(map[string]bool)
	// Unwrap Event Storage v3 whole-payload envelope: {"__gian_event": 3, "payload": <artifact-ref>}
	if obj, ok := parsed.(map[string]any); ok {
		if ver, hasVer := obj["__gian_event"]; hasVer {
			if vf, isNum := ver.(float64); isNum && vf == 3 {
				if payloadObj, isMap := obj["payload"].(map[string]any); isMap {
					if _, isRef := isArtifactRefMap(payloadObj); isRef {
						return hydrateArtifactValue(ctx, q, payloadObj, cache, visiting, 0)
					}
				}
			}
		}
	}
	return hydrateArtifactValue(ctx, q, parsed, cache, visiting, 0)
}

// hydrateEventDataString returns canonical hydrated JSON for indexing & folding (R2-09).
func hydrateEventDataString(ctx context.Context, q sqlQuerier, rawData string) string {
	if q == nil || !strings.Contains(rawData, "__gian_artifact") {
		return rawData
	}
	hydrated := hydrateEventData(ctx, q, rawData)
	b, err := json.Marshal(hydrated)
	if err != nil {
		return rawData
	}
	return string(b)
}

func hydrateArtifactValue(ctx context.Context, q sqlQuerier, v any, cache map[string]any, visiting map[string]bool, depth int) any {
	if q == nil || depth > maxArtifactHydrationDepth {
		return v
	}
	switch x := v.(type) {
	case map[string]any:
		if artID, isArt := isArtifactRefMap(x); isArt {
			if cached, ok := cache[artID]; ok {
				return cached
			}
			if visiting[artID] {
				if prev, ok := x["preview"]; ok {
					return prev
				}
				return nil
			}
			visiting[artID] = true
			restored, ok := loadArtifactPayload(ctx, q, artID)
			if !ok {
				delete(visiting, artID)
				if prev, hasPrev := x["preview"]; hasPrev {
					return prev
				}
				return nil
			}
			// Recursively hydrate nested artifacts inside decoded JSON artifacts (event-store.ts:280)!
			restored = hydrateArtifactValue(ctx, q, restored, cache, visiting, depth+1)
			delete(visiting, artID)
			cache[artID] = restored
			return restored
		}
		out := make(map[string]any, len(x))
		for k, val := range x {
			out[k] = hydrateArtifactValue(ctx, q, val, cache, visiting, depth+1)
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, val := range x {
			out[i] = hydrateArtifactValue(ctx, q, val, cache, visiting, depth+1)
		}
		return out
	default:
		return v
	}
}

func loadArtifactPayload(ctx context.Context, q sqlQuerier, artifactID string) (any, bool) {
	var mimeType, format, encoding string
	if err := q.QueryRowContext(ctx, `
		SELECT COALESCE(mime_type, ''), COALESCE(format, 'text'), COALESCE(encoding, 'identity')
		FROM event_artifacts WHERE id = ?
	`, artifactID).Scan(&mimeType, &format, &encoding); err != nil {
		return nil, false
	}
	rows, err := q.QueryContext(ctx, `
		SELECT data FROM event_artifact_chunks WHERE artifact_id = ? ORDER BY chunk_index ASC
	`, artifactID)
	if err != nil {
		return nil, false
	}
	defer rows.Close()

	var buf bytes.Buffer
	for rows.Next() {
		var chunk []byte
		if err := rows.Scan(&chunk); err != nil {
			return nil, false
		}
		buf.Write(chunk)
	}
	if err := rows.Err(); err != nil {
		return nil, false
	}
	raw := buf.Bytes()
	if encoding == "gzip" {
		zr, err := gzip.NewReader(bytes.NewReader(raw))
		if err != nil {
			return nil, false
		}
		dec, err := io.ReadAll(zr)
		_ = zr.Close()
		if err != nil {
			return nil, false
		}
		raw = dec
	}
	switch format {
	case "json":
		var parsed any
		if err := json.Unmarshal(raw, &parsed); err == nil {
			return parsed, true
		}
		return string(raw), true
	case "data-url":
		if strings.TrimSpace(mimeType) == "" {
			mimeType = "application/octet-stream"
		}
		return fmt.Sprintf("data:%s;base64,%s", mimeType, base64.StdEncoding.EncodeToString(raw)), true
	default:
		return string(raw), true
	}
}

func (s *Service) hasTrigramFTS(ctx context.Context) bool {
	var sqlDef string
	err := s.db.Reader().QueryRowContext(ctx, `
		SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'search_fts'
	`).Scan(&sqlDef)
	if err != nil {
		return false
	}
	return strings.Contains(strings.ToLower(sqlDef), "trigram")
}

func validateKinds(kinds []string) ([]string, error) {
	if len(kinds) == 0 {
		return nil, nil
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(kinds))
	for _, raw := range kinds {
		k := strings.TrimSpace(raw)
		if k == "" {
			continue
		}
		if RejectedUIKinds[k] {
			return nil, &ContractError{
				Code:    "invalid_argument",
				Message: fmt.Sprintf("client-only kind %q is not searchable on host", k),
				Status:  400,
			}
		}
		if !AllowedKinds[k] {
			return nil, &ContractError{
				Code:    "invalid_argument",
				Message: fmt.Sprintf("unknown search kind %q", k),
				Status:  400,
			}
		}
		if !seen[k] {
			seen[k] = true
			out = append(out, k)
		}
	}
	return out, nil
}

func parseOptionalInt(raw string) (*int, error) {
	if strings.TrimSpace(raw) == "" {
		return nil, nil
	}
	v, err := strconv.Atoi(raw)
	if err != nil || v < 0 {
		return nil, errors.New("invalid integer")
	}
	return &v, nil
}
