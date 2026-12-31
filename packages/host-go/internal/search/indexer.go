package search

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

// ReindexReport summarizes documents indexed during a full ReindexAll pass.
type ReindexReport struct {
	TotalIndexed  int            `json:"total_indexed"`
	IndexRevision string         `json:"index_revision"`
	CountsByKind  map[string]int `json:"counts_by_kind"`
}

// ReindexAll atomically snapshots and rebuilds search_documents inside a single write
// transaction so intervening writes cannot be lost between collection and publication (P1-04).
// M1's external-content FTS5 triggers keep search_fts synchronized by integer rowid (M1 P1-12).
// Strictly excludes hidden sessions and their turns/events (P0-11), and handles nullable
// sessions.workspace_id cleanly (P0-03).
func (s *Service) ReindexAll(ctx context.Context) (ReindexReport, error) {
	if s.db == nil {
		return ReindexReport{}, fmt.Errorf("search: database unavailable")
	}

	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	s.building.Store(true)
	defer s.building.Store(false)

	tx, err := s.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return ReindexReport{}, err
	}
	defer func() { _ = tx.Rollback() }()

	// Collect snapshot inside the same serialized write transaction (P1-04).
	docs, err := collectAllDocumentsTx(ctx, tx)
	if err != nil {
		return ReindexReport{}, err
	}

	// Only mutate search_documents; triggers maintain external-content search_fts by integer rowid.
	if _, err := tx.ExecContext(ctx, `DELETE FROM search_documents`); err != nil {
		return ReindexReport{}, err
	}

	docStmt, err := tx.PrepareContext(ctx, `
		INSERT INTO search_documents (
			document_id, kind, workspace_id, session_id, turn_id,
			title, body, normalized, text_revision, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(NULLIF(?, ''), datetime('now')))
	`)
	if err != nil {
		return ReindexReport{}, err
	}
	defer docStmt.Close()

	counts := map[string]int{}
	for _, d := range docs {
		norm := normalizeText(d.Title + "\n" + d.Body)
		rev := d.TextRevision
		if rev == "" {
			rev = computeTextRevision(d.Title, d.Body)
		}
		var wsID, sessID, turnID any
		if strings.TrimSpace(d.WorkspaceID) != "" {
			wsID = d.WorkspaceID
		}
		if strings.TrimSpace(d.SessionID) != "" {
			sessID = d.SessionID
		}
		if strings.TrimSpace(d.TurnID) != "" {
			turnID = d.TurnID
		}
		if _, err := docStmt.ExecContext(ctx,
			d.DocumentID, d.Kind, wsID, sessID, turnID,
			d.Title, d.Body, norm, rev, d.UpdatedAt,
		); err != nil {
			return ReindexReport{}, err
		}
		counts[d.Kind]++
	}

	rev, err := bumpIndexRevisionTx(ctx, tx)
	if err != nil {
		return ReindexReport{}, err
	}
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES (?, '1', datetime('now'))
		ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = datetime('now')
	`, backfillCompleteConfigKey); err != nil {
		return ReindexReport{}, err
	}
	if _, err := tx.ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
	`, indexVersionConfigKey, strconv.Itoa(CurrentSearchIndexVersion)); err != nil {
		return ReindexReport{}, err
	}
	if err := tx.Commit(); err != nil {
		return ReindexReport{}, err
	}

	s.pending.Store(0)
	return ReindexReport{
		TotalIndexed:  len(docs),
		IndexRevision: rev,
		CountsByKind:  counts,
	}, nil
}

// IndexSession incrementally refreshes the FTS5 documents for a single session
// (its session row, optional worktree row, and all folded turn messages) inside
// one atomic write transaction so live turns are immediately searchable.
func (s *Service) IndexSession(ctx context.Context, sessionID string) error {
	if s.db == nil || strings.TrimSpace(sessionID) == "" {
		return nil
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

	var wsID, name, executor, model, wtPath, wtBranch, updated string
	var hidden int
	err = tx.QueryRowContext(ctx, `
		SELECT COALESCE(workspace_id, ''), COALESCE(name, ''), executor, COALESCE(model, ''),
		       COALESCE(worktree_path, ''), COALESCE(worktree_branch, ''), updated_at, hidden
		FROM sessions WHERE id = ?
	`, sessionID).Scan(&wsID, &name, &executor, &model, &wtPath, &wtBranch, &updated, &hidden)
	if err == sql.ErrNoRows || hidden != 0 {
		return tx.Commit()
	}
	if err != nil {
		return err
	}

	displayTitle := strings.TrimSpace(name)
	if displayTitle == "" {
		displayTitle = "Untitled session"
	}

	docs := []storage.SearchDocument{{
		DocumentID:  "session:" + sessionID,
		Kind:        "session",
		WorkspaceID: wsID,
		SessionID:   sessionID,
		Title:       name,
		Body:        strings.TrimSpace(strings.Join([]string{executor, model, wtBranch}, " ")),
		UpdatedAt:   updated,
	}}
	if strings.TrimSpace(wtPath) != "" {
		docs = append(docs, storage.SearchDocument{
			DocumentID:  "worktree:" + sessionID,
			Kind:        "worktree",
			WorkspaceID: wsID,
			SessionID:   sessionID,
			Title:       wtBranch,
			Body:        wtPath,
			UpdatedAt:   updated,
		})
	}

	type turnMeta struct {
		id         string
		turnNumber int
		inputJSON  string
		createdAt  string
	}
	var turnList []turnMeta
	if err := scanTxRows(ctx, tx, `
		SELECT id, turn_number, input_json, created_at
		FROM turns WHERE session_id = ?
		ORDER BY turn_number ASC, rowid ASC
	`, func(rows *sql.Rows) error {
		var tm turnMeta
		if err := rows.Scan(&tm.id, &tm.turnNumber, &tm.inputJSON, &tm.createdAt); err != nil {
			return err
		}
		turnList = append(turnList, tm)
		return nil
	}, sessionID); err != nil {
		return err
	}

	eventsByTurn := map[string][]rawTurnEvent{}
	if err := scanTxRows(ctx, tx, `
		SELECT id, turn_id, call_id, type, data, created_at
		FROM events WHERE session_id = ?
		ORDER BY turn_id ASC, COALESCE(sequence, rowid) ASC, rowid ASC
	`, func(rows *sql.Rows) error {
		var ev rawTurnEvent
		if err := rows.Scan(&ev.id, &ev.turnID, &ev.callID, &ev.evType, &ev.data, &ev.createdAt); err != nil {
			return err
		}
		eventsByTurn[ev.turnID] = append(eventsByTurn[ev.turnID], ev)
		return nil
	}, sessionID); err != nil {
		return err
	}

	for _, tm := range turnList {
		rawEvs := eventsByTurn[tm.id]
		for i := range rawEvs {
			rawEvs[i].data = hydrateEventDataString(ctx, tx, rawEvs[i].data)
		}
		folded := foldTurnRawEvents(tm.turnNumber, rawEvs)
		hasUser := false
		for _, fm := range folded {
			if fm.messageKind == "user" && !fm.isSteer {
				hasUser = true
			}
			if strings.TrimSpace(fm.text) == "" {
				continue
			}
			docs = append(docs, storage.SearchDocument{
				DocumentID:  fmt.Sprintf("msg:%s:%s", tm.id, fm.messageID),
				Kind:        "message",
				WorkspaceID: wsID,
				SessionID:   sessionID,
				TurnID:      tm.id,
				Title:       displayTitle,
				Body:        fm.text,
				UpdatedAt:   fm.updatedAt,
			})
		}
		if !hasUser {
			if fallbackBody := extractReadableText(tm.inputJSON); strings.TrimSpace(fallbackBody) != "" {
				msgID := fmt.Sprintf("%d:user:%s", tm.turnNumber, tm.id)
				docs = append(docs, storage.SearchDocument{
					DocumentID:  fmt.Sprintf("msg:%s:%s", tm.id, msgID),
					Kind:        "message",
					WorkspaceID: wsID,
					SessionID:   sessionID,
					TurnID:      tm.id,
					Title:       displayTitle,
					Body:        fallbackBody,
					UpdatedAt:   tm.createdAt,
				})
			}
		}
	}

	docStmt, err := tx.PrepareContext(ctx, `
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
			updated_at = excluded.updated_at
	`)
	if err != nil {
		return err
	}
	defer docStmt.Close()

	for _, d := range docs {
		norm := normalizeText(d.Title + "\n" + d.Body)
		rev := d.TextRevision
		if rev == "" {
			rev = computeTextRevision(d.Title, d.Body)
		}
		var wsVal, sessVal, turnVal any
		if strings.TrimSpace(d.WorkspaceID) != "" {
			wsVal = d.WorkspaceID
		}
		if strings.TrimSpace(d.SessionID) != "" {
			sessVal = d.SessionID
		}
		if strings.TrimSpace(d.TurnID) != "" {
			turnVal = d.TurnID
		}
		if _, err := docStmt.ExecContext(ctx,
			d.DocumentID, d.Kind, wsVal, sessVal, turnVal,
			d.Title, d.Body, norm, rev, d.UpdatedAt,
		); err != nil {
			return err
		}
	}
	if _, err := bumpIndexRevisionTx(ctx, tx); err != nil {
		return err
	}
	return tx.Commit()
}

// EnsureBackfillIfNeeded runs ReindexAll when legacy import left search.backfill_complete='0',
// when the persisted index version is behind CurrentSearchIndexVersion, or when sessions exist
// with an empty search index.
func (s *Service) EnsureBackfillIfNeeded(ctx context.Context) error {
	if s.db == nil {
		return nil
	}
	needs := false
	if raw, ok, err := s.db.Settings().GetRaw(ctx, backfillCompleteConfigKey); err == nil && ok && strings.TrimSpace(raw) == "0" {
		needs = true
	}
	if !needs && !s.isIndexVersionCurrent(ctx) {
		var docCount int
		_ = s.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM search_documents`).Scan(&docCount)
		if docCount > 0 || s.countSearchableSourceRows(ctx) > 0 {
			needs = true
		}
	}
	if !needs {
		var docCount, sessCount int
		_ = s.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM search_documents`).Scan(&docCount)
		_ = s.db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM sessions WHERE hidden = 0`).Scan(&sessCount)
		if docCount == 0 && sessCount > 0 {
			needs = true
		}
	}
	if !needs {
		return nil
	}
	_, err := s.ReindexAll(ctx)
	return err
}

func collectAllDocumentsTx(ctx context.Context, tx *sql.Tx) ([]storage.SearchDocument, error) {
	var docs []storage.SearchDocument

	// 1. Workspaces (excluding hidden workspaces)
	if err := scanTxRows(ctx, tx, `SELECT id, name, path, updated_at FROM workspaces WHERE hidden = 0`, func(rows *sql.Rows) error {
		var id, name, path, updated string
		if err := rows.Scan(&id, &name, &path, &updated); err != nil {
			return err
		}
		docs = append(docs, storage.SearchDocument{
			DocumentID:  "workspace:" + id,
			Kind:        "workspace",
			WorkspaceID: id,
			Title:       name,
			Body:        path,
			UpdatedAt:   updated,
		})
		return nil
	}); err != nil {
		return nil, err
	}

	// 2. Visible Sessions & Worktrees (hidden = 0; nullable workspace_id / name / model / worktree_*)
	sessionWorkspace := map[string]string{}
	sessionTitle := map[string]string{}
	if err := scanTxRows(ctx, tx, `
		SELECT id, COALESCE(workspace_id, ''), COALESCE(name, ''), executor, COALESCE(model, ''),
		       COALESCE(worktree_path, ''), COALESCE(worktree_branch, ''), updated_at
		FROM sessions WHERE hidden = 0
	`, func(rows *sql.Rows) error {
		var id, wsID, name, executor, model, wtPath, wtBranch, updated string
		if err := rows.Scan(&id, &wsID, &name, &executor, &model, &wtPath, &wtBranch, &updated); err != nil {
			return err
		}
		sessionWorkspace[id] = wsID
		displayTitle := strings.TrimSpace(name)
		if displayTitle == "" {
			displayTitle = "Untitled session"
		}
		sessionTitle[id] = displayTitle
		docs = append(docs, storage.SearchDocument{
			DocumentID:  "session:" + id,
			Kind:        "session",
			WorkspaceID: wsID,
			SessionID:   id,
			Title:       name,
			Body:        strings.TrimSpace(strings.Join([]string{executor, model, wtBranch}, " ")),
			UpdatedAt:   updated,
		})
		if strings.TrimSpace(wtPath) != "" {
			docs = append(docs, storage.SearchDocument{
				DocumentID:  "worktree:" + id,
				Kind:        "worktree",
				WorkspaceID: wsID,
				SessionID:   id,
				Title:       wtBranch,
				Body:        wtPath,
				UpdatedAt:   updated,
			})
		}
		return nil
	}); err != nil {
		return nil, err
	}

	// 3 & 4. Canonical turn message folding matching packages/host/src/search/fold.ts:37-63 (R2-09)!
	// Strictly excludes hidden sessions (P0-11).
	type turnMeta struct {
		id         string
		sessionID  string
		turnNumber int
		inputJSON  string
		createdAt  string
	}
	var turnList []turnMeta
	turnByID := map[string]turnMeta{}
	if err := scanTxRows(ctx, tx, `
		SELECT t.id, t.session_id, t.turn_number, t.input_json, t.created_at
		FROM turns t
		JOIN sessions s ON s.id = t.session_id
		WHERE s.hidden = 0
		ORDER BY t.session_id ASC, t.turn_number ASC, t.rowid ASC
	`, func(rows *sql.Rows) error {
		var tm turnMeta
		if err := rows.Scan(&tm.id, &tm.sessionID, &tm.turnNumber, &tm.inputJSON, &tm.createdAt); err != nil {
			return err
		}
		turnList = append(turnList, tm)
		turnByID[tm.id] = tm
		return nil
	}); err != nil {
		return nil, err
	}

	eventsByTurn := map[string][]rawTurnEvent{}
	if err := scanTxRows(ctx, tx, `
		SELECT e.id, e.turn_id, e.call_id, e.type, e.data, e.created_at
		FROM events e
		JOIN sessions s ON s.id = e.session_id
		WHERE s.hidden = 0
		ORDER BY e.turn_id ASC, COALESCE(e.sequence, e.rowid) ASC, e.rowid ASC
	`, func(rows *sql.Rows) error {
		var ev rawTurnEvent
		if err := rows.Scan(&ev.id, &ev.turnID, &ev.callID, &ev.evType, &ev.data, &ev.createdAt); err != nil {
			return err
		}
		eventsByTurn[ev.turnID] = append(eventsByTurn[ev.turnID], ev)
		return nil
	}); err != nil {
		return nil, err
	}

	for _, tm := range turnList {
		// R2-09: Share the canonical v3 event/artifact hydration path BEFORE folding turn events!
		rawEvs := eventsByTurn[tm.id]
		for i := range rawEvs {
			rawEvs[i].data = hydrateEventDataString(ctx, tx, rawEvs[i].data)
		}
		folded := foldTurnRawEvents(tm.turnNumber, rawEvs)
		hasUser := false
		for _, fm := range folded {
			if fm.messageKind == "user" && !fm.isSteer {
				hasUser = true
			}
			if strings.TrimSpace(fm.text) == "" {
				continue
			}
			sessName := sessionTitle[tm.sessionID]
			if sessName == "" {
				sessName = "Untitled session"
			}
			docs = append(docs, storage.SearchDocument{
				DocumentID:  fmt.Sprintf("msg:%s:%s", tm.id, fm.messageID),
				Kind:        "message",
				WorkspaceID: sessionWorkspace[tm.sessionID],
				SessionID:   tm.sessionID,
				TurnID:      tm.id,
				Title:       sessName,
				Body:        fm.text,
				UpdatedAt:   fm.updatedAt,
			})
		}
		// Fallback for legacy turns whose user prompt lives only in turns.input_json (no user_message event).
		if !hasUser {
			if fallbackBody := extractReadableText(tm.inputJSON); strings.TrimSpace(fallbackBody) != "" {
				msgID := fmt.Sprintf("%d:user:%s", tm.turnNumber, tm.id)
				sessName := sessionTitle[tm.sessionID]
				if sessName == "" {
					sessName = "Untitled session"
				}
				docs = append(docs, storage.SearchDocument{
					DocumentID:  fmt.Sprintf("msg:%s:%s", tm.id, msgID),
					Kind:        "message",
					WorkspaceID: sessionWorkspace[tm.sessionID],
					SessionID:   tm.sessionID,
					TurnID:      tm.id,
					Title:       sessName,
					Body:        fallbackBody,
					UpdatedAt:   tm.createdAt,
				})
			}
		}
	}

	// 5. Tasks
	if err := scanTxRows(ctx, tx, `SELECT id, name, COALESCE(description, ''), updated_at FROM tasks`, func(rows *sql.Rows) error {
		var id, name, desc, updated string
		if err := rows.Scan(&id, &name, &desc, &updated); err != nil {
			return err
		}
		docs = append(docs, storage.SearchDocument{
			DocumentID: "task:" + id,
			Kind:       "task",
			Title:      name,
			Body:       desc,
			UpdatedAt:  updated,
		})
		return nil
	}); err != nil {
		return nil, err
	}

	// 6. Agents
	if err := scanTxRows(ctx, tx, `SELECT id, name, plugin_id, executor, updated_at FROM agents`, func(rows *sql.Rows) error {
		var id, name, pluginID, executor, updated string
		if err := rows.Scan(&id, &name, &pluginID, &executor, &updated); err != nil {
			return err
		}
		docs = append(docs, storage.SearchDocument{
			DocumentID: "agent:" + id,
			Kind:       "agent",
			Title:      name,
			Body:       pluginID + " " + executor,
			UpdatedAt:  updated,
		})
		return nil
	}); err != nil {
		return nil, err
	}

	// 7. Schedules
	if err := scanTxRows(ctx, tx, `SELECT id, name, prompt, updated_at FROM schedules`, func(rows *sql.Rows) error {
		var id, name, prompt, updated string
		if err := rows.Scan(&id, &name, &prompt, &updated); err != nil {
			return err
		}
		docs = append(docs, storage.SearchDocument{
			DocumentID: "schedule:" + id,
			Kind:       "schedule",
			Title:      name,
			Body:       prompt,
			UpdatedAt:  updated,
		})
		return nil
	}); err != nil {
		return nil, err
	}

	// 8. Inbox items
	if err := scanTxRows(ctx, tx, `
		SELECT id, source_kind, title, summary, display_json, COALESCE(legacy_payload_json, ''), updated_at
		FROM inbox_items
	`, func(rows *sql.Rows) error {
		var id, sourceKind, title, summary, displayJSON, legacyPayload, updated string
		if err := rows.Scan(&id, &sourceKind, &title, &summary, &displayJSON, &legacyPayload, &updated); err != nil {
			return err
		}
		if strings.TrimSpace(title) == "" {
			title = sourceKind
		}
		var parts []string
		for _, p := range []string{strings.TrimSpace(summary), extractReadableText(displayJSON), extractReadableText(legacyPayload)} {
			if p != "" {
				parts = append(parts, p)
			}
		}
		body := strings.Join(parts, "\n")
		docs = append(docs, storage.SearchDocument{
			DocumentID: "inbox:" + id,
			Kind:       "inbox",
			Title:      title,
			Body:       body,
			UpdatedAt:  updated,
		})
		return nil
	}); err != nil {
		return nil, err
	}

	// 9. PA Bots (session_id only attached if visible)
	if err := scanTxRows(ctx, tx, `
		SELECT b.id, b.name, b.instructions, COALESCE(s.id, ''), b.updated_at
		FROM pa_bots b
		LEFT JOIN sessions s ON s.id = b.session_id AND s.hidden = 0
		WHERE b.deleted_at IS NULL
	`, func(rows *sql.Rows) error {
		var id, name, instructions, sessID, updated string
		if err := rows.Scan(&id, &name, &instructions, &sessID, &updated); err != nil {
			return err
		}
		docs = append(docs, storage.SearchDocument{
			DocumentID: "bot:" + id,
			Kind:       "bot",
			SessionID:  sessID,
			Title:      name,
			Body:       instructions,
			UpdatedAt:  updated,
		})
		return nil
	}); err != nil {
		return nil, err
	}

	// 10. IM Messages
	if err := scanTxRows(ctx, tx, `
		SELECT m.id, c.name, m.body, m.created_at
		FROM im_messages m
		JOIN im_conversations c ON c.id = m.conversation_id
	`, func(rows *sql.Rows) error {
		var id, convName, body, created string
		if err := rows.Scan(&id, &convName, &body, &created); err != nil {
			return err
		}
		if strings.TrimSpace(body) == "" {
			return nil
		}
		docs = append(docs, storage.SearchDocument{
			DocumentID: "im_message:" + id,
			Kind:       "im_message",
			Title:      convName,
			Body:       body,
			UpdatedAt:  created,
		})
		return nil
	}); err != nil {
		return nil, err
	}

	return docs, nil
}

func scanTxRows(ctx context.Context, tx *sql.Tx, query string, fn func(*sql.Rows) error, args ...any) error {
	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		if err := fn(rows); err != nil {
			return err
		}
	}
	return rows.Err()
}

// extractReadableText pulls human-readable text fields out of JSON event/input payloads.
func extractReadableText(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "{}" || trimmed == "[]" {
		return ""
	}
	var parsed any
	if err := json.Unmarshal([]byte(trimmed), &parsed); err != nil {
		return trimmed
	}
	var parts []string
	collectJSONText(parsed, &parts)
	return strings.Join(parts, " ")
}

func collectJSONText(v any, out *[]string) {
	switch x := v.(type) {
	case string:
		if t := strings.TrimSpace(x); t != "" {
			*out = append(*out, t)
		}
	case []any:
		for _, item := range x {
			collectJSONText(item, out)
		}
	case map[string]any:
		preferredKeys := []string{"text", "content", "message", "delta", "title", "summary", "body", "prompt", "description", "delta_text"}
		matchedPreferred := false
		for _, k := range preferredKeys {
			if val, ok := x[k]; ok {
				matchedPreferred = true
				collectJSONText(val, out)
			}
		}
		if !matchedPreferred {
			for _, k := range []string{"display", "data", "input", "items"} {
				if val, ok := x[k]; ok {
					collectJSONText(val, out)
				}
			}
		}
	}
}

type rawTurnEvent struct {
	id        string
	turnID    string
	callID    string
	evType    string
	data      string
	createdAt string
}

type foldedMessage struct {
	messageID   string
	messageKind string // "user" | "assistant"
	isSteer     bool
	turn        int
	text        string
	updatedAt   string
}

// foldTurnRawEvents ports packages/host/src/search/fold.ts:37-139 (R2-09) and also indexes
// mid-turn user.steer events under <turn number>:user:<event id>.
// Reasoning/tools/commands/drafts remain excluded.
func foldTurnRawEvents(turnNumber int, events []rawTurnEvent) []foldedMessage {
	byID := map[string]*foldedMessage{}
	var order []string

	replaceMsg := func(msgID, kind, text, updatedAt string, isSteer bool) {
		if ex, ok := byID[msgID]; ok {
			ex.text = text
			ex.updatedAt = updatedAt
			ex.isSteer = isSteer
			return
		}
		byID[msgID] = &foldedMessage{
			messageID:   msgID,
			messageKind: kind,
			isSteer:     isSteer,
			turn:        turnNumber,
			text:        text,
			updatedAt:   updatedAt,
		}
		order = append(order, msgID)
	}

	appendMsg := func(msgID, kind, chunk string, replaceText bool, updatedAt string) {
		ex, ok := byID[msgID]
		if !ok {
			byID[msgID] = &foldedMessage{
				messageID:   msgID,
				messageKind: kind,
				turn:        turnNumber,
				text:        chunk,
				updatedAt:   updatedAt,
			}
			order = append(order, msgID)
			return
		}
		if replaceText {
			ex.text = chunk
		} else {
			ex.text += chunk
		}
		ex.updatedAt = updatedAt
	}

	for _, ev := range events {
		var payload map[string]any
		_ = json.Unmarshal([]byte(ev.data), &payload)

		if ev.evType == "user_message" || ev.evType == "user.message" {
			text := extractFoldUserText(payload, ev.data)
			callKey := ev.callID
			if callKey == "" {
				callKey = ev.id
			}
			msgID := fmt.Sprintf("%d:user:%s", turnNumber, callKey)
			replaceMsg(msgID, "user", text, ev.createdAt, false)
			continue
		}
		if ev.evType == "user.steer" {
			text := extractFoldUserText(payload, ev.data)
			eventKey := ev.id
			if eventKey == "" {
				eventKey = ev.callID
			}
			msgID := fmt.Sprintf("%d:user:%s", turnNumber, eventKey)
			replaceMsg(msgID, "user", text, ev.createdAt, true)
			continue
		}

		// Canonical TS display projection: event.display?.type === 'message' (fold.ts:47-60).
		if disp, ok := payload["display"].(map[string]any); ok {
			dispType, _ := disp["type"].(string)
			if dispType != "message" {
				// Reasoning, tool calls, commands, and drafts are NOT searchable messages!
				continue
			}
			dispData, _ := disp["data"].(map[string]any)
			if dispData == nil {
				continue
			}
			if role, _ := dispData["role"].(string); role == "user" {
				continue
			}
			itemID, _ := dispData["itemId"].(string)
			if itemID == "" {
				itemID = ev.callID
			}
			if itemID == "" {
				itemID = ev.id
			}
			chunk := ""
			replaceText := false
			switch dVal := dispData["delta"].(type) {
			case bool:
				if dVal {
					chunk, _ = dispData["text"].(string)
				} else {
					replaceText = true
					chunk, _ = dispData["text"].(string)
				}
			case string:
				chunk = dVal
			default:
				chunk, _ = dispData["text"].(string)
			}
			if chunk == "" {
				continue
			}
			msgID := fmt.Sprintf("%d:assistant:%s", turnNumber, itemID)
			appendMsg(msgID, "assistant", chunk, replaceText, ev.createdAt)
			continue
		}

		// Direct assistant message events without nested display envelope (Go Host native "message" & legacy fixtures).
		if ev.evType == "message" || ev.evType == "assistant.message" || ev.evType == "assistant_message" || ev.evType == "assistant_text" || ev.evType == "output.text" || ev.evType == "output.text.delta" {
			if role, _ := payload["role"].(string); role == "user" {
				continue
			}
			itemID, _ := payload["itemId"].(string)
			if itemID == "" {
				itemID = ev.callID
			}
			if itemID == "" {
				itemID = ev.id
			}
			chunk := ""
			replaceText := false
			switch dVal := payload["delta"].(type) {
			case bool:
				if dVal {
					chunk, _ = payload["text"].(string)
				} else {
					replaceText = true
					chunk, _ = payload["text"].(string)
				}
			case string:
				chunk = dVal
			default:
				chunk, _ = payload["text"].(string)
				if chunk == "" {
					chunk = extractReadableText(ev.data)
				}
			}
			if chunk == "" {
				continue
			}
			msgID := fmt.Sprintf("%d:assistant:%s", turnNumber, itemID)
			appendMsg(msgID, "assistant", chunk, replaceText, ev.createdAt)
		}
	}

	out := make([]foldedMessage, 0, len(order))
	for _, id := range order {
		out = append(out, *byID[id])
	}
	return out
}

func extractFoldUserText(payload map[string]any, raw string) string {
	if payload == nil {
		return strings.TrimSpace(raw)
	}
	if doc, ok := payload["composer_document"].(map[string]any); ok {
		if segs, ok := doc["segments"].([]any); ok {
			var b strings.Builder
			for _, s := range segs {
				sm, _ := s.(map[string]any)
				if sm == nil {
					continue
				}
				switch sm["type"] {
				case "text":
					if t, ok := sm["text"].(string); ok {
						b.WriteString(t)
					}
				case "reference":
					if l, ok := sm["label"].(string); ok && l != "" {
						b.WriteString(`"` + l + `"`)
					}
				}
			}
			if s := strings.TrimSpace(b.String()); s != "" {
				return s
			}
		}
	}
	if text, ok := payload["text"].(string); ok {
		if trimmed := strings.TrimSpace(text); trimmed != "" {
			return trimmed
		}
	}
	if items, ok := payload["input"].([]any); ok {
		var parts []string
		for _, item := range items {
			im, _ := item.(map[string]any)
			if im == nil {
				continue
			}
			if t, ok := im["text"].(string); ok {
				if trimmed := strings.TrimSpace(t); trimmed != "" {
					parts = append(parts, trimmed)
				}
			}
		}
		if len(parts) > 0 {
			return strings.Join(parts, " ")
		}
	}
	if _, hasText := payload["text"]; hasText {
		return ""
	}
	return extractReadableText(raw)
}
