package sqlite

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

type SearchRepo struct {
	db *DB
}

var _ storage.SearchRepo = (*SearchRepo)(nil)

// Upsert writes search_documents inside a write transaction; external-content
// FTS5 triggers (search_documents_ai / search_documents_au) keep search_fts
// synchronized strictly by integer rowid with zero full virtual-table scans.
func (r *SearchRepo) Upsert(ctx context.Context, doc storage.SearchDocument) error {
	if strings.TrimSpace(doc.DocumentID) == "" || strings.TrimSpace(doc.Kind) == "" {
		return fmt.Errorf("%w: document_id and kind are required", storage.ErrInvalid)
	}
	normalized := doc.Normalized
	if normalized == "" {
		normalized = normalizeSearchText(doc.Title + "\n" + doc.Body)
	}
	rev := doc.TextRevision
	if rev == "" {
		sum := sha256.Sum256([]byte(doc.Title + "\x00" + doc.Body))
		rev = hex.EncodeToString(sum[:])
	}

	return r.db.withWriteTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `
			INSERT INTO search_documents (
				document_id, kind, workspace_id, session_id, turn_id,
				title, body, normalized, text_revision, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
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
		`, doc.DocumentID, doc.Kind, nullIfEmpty(doc.WorkspaceID), nullIfEmpty(doc.SessionID), nullIfEmpty(doc.TurnID),
			doc.Title, doc.Body, normalized, rev)
		return mapSQLiteErr(err)
	})
}

// Delete removes the row from search_documents by unique document_id; the
// AFTER DELETE trigger removes the matching FTS5 entry by integer rowid.
func (r *SearchRepo) Delete(ctx context.Context, documentID string) error {
	return r.db.withWriteTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `DELETE FROM search_documents WHERE document_id = ?`, documentID)
		return err
	})
}

// Query executes FTS5 trigram search joined on integer rowid for queries >= 3 code points,
// and falls back to indexed substring LIKE matching for 1-2 code point queries.
func (r *SearchRepo) Query(ctx context.Context, q storage.SearchQuery) ([]storage.SearchHit, string, error) {
	trimmed := strings.TrimSpace(q.Query)
	// SQLite LIKE and FTS5 stop at NUL instead of matching the entire query.
	if strings.IndexByte(trimmed, 0) >= 0 {
		return nil, "", fmt.Errorf("%w: query must not contain NUL", storage.ErrInvalid)
	}
	if trimmed == "" || utf8.RuneCountInString(trimmed) > 256 {
		return nil, "", fmt.Errorf("%w: query must be 1..256 code points", storage.ErrInvalid)
	}
	limit := q.Limit
	if limit <= 0 {
		limit = 20
	}
	if limit > 50 {
		limit = 50
	}
	norm := normalizeSearchText(trimmed)
	useTrigram := utf8.RuneCountInString(norm) >= 3

	var args []any
	var where []string

	if len(q.Kinds) > 0 {
		placeholders := make([]string, len(q.Kinds))
		for i, k := range q.Kinds {
			placeholders[i] = "?"
			args = append(args, k)
		}
		where = append(where, fmt.Sprintf("d.kind IN (%s)", strings.Join(placeholders, ",")))
	}
	if q.WorkspaceID != "" {
		where = append(where, "d.workspace_id = ?")
		args = append(args, q.WorkspaceID)
	}

	var sqlStr string
	var strategy string
	if useTrigram {
		strategy = "trigram"
		matchExpr := quoteFTS5Phrase(norm)
		args = append([]any{matchExpr}, args...)
		whereClause := ""
		if len(where) > 0 {
			whereClause = " AND " + strings.Join(where, " AND ")
		}
		sqlStr = fmt.Sprintf(`
			SELECT d.document_id, d.kind, COALESCE(d.workspace_id, ''), COALESCE(d.session_id, ''), COALESCE(d.turn_id, ''), d.title, d.body, bm25(search_fts)
			FROM search_fts
			JOIN search_documents d ON d.id = search_fts.rowid
			WHERE search_fts MATCH ?%s
			ORDER BY bm25(search_fts) ASC, d.updated_at DESC
			LIMIT ?
		`, whereClause)
		args = append(args, limit)
	} else {
		strategy = "substring"
		likePattern := "%" + escapeLike(norm) + "%"
		args = append([]any{likePattern}, args...)
		whereClause := ""
		if len(where) > 0 {
			whereClause = " AND " + strings.Join(where, " AND ")
		}
		sqlStr = fmt.Sprintf(`
			SELECT d.document_id, d.kind, COALESCE(d.workspace_id, ''), COALESCE(d.session_id, ''), COALESCE(d.turn_id, ''), d.title, d.body, 0.0
			FROM search_documents d
			WHERE d.normalized LIKE ? ESCAPE '\'%s
			ORDER BY d.updated_at DESC
			LIMIT ?
		`, whereClause)
		args = append(args, limit)
	}

	rows, err := r.db.reader.QueryContext(ctx, sqlStr, args...)
	if err != nil {
		return nil, "", err
	}
	defer rows.Close()

	hits := []storage.SearchHit{}
	for rows.Next() {
		var h storage.SearchHit
		var body string
		if err := rows.Scan(&h.DocumentID, &h.Kind, &h.WorkspaceID, &h.SessionID, &h.TurnID, &h.Title, &body, &h.Rank); err != nil {
			return nil, "", err
		}
		h.Snippet = buildSnippet(body, 160)
		hits = append(hits, h)
	}
	return hits, strategy, rows.Err()
}

func normalizeSearchText(s string) string {
	return strings.ToLower(strings.Join(strings.Fields(s), " "))
}

func quoteFTS5Phrase(s string) string {
	return `"` + strings.ReplaceAll(s, `"`, `""`) + `"`
}

func escapeLike(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `%`, `\%`)
	s = strings.ReplaceAll(s, `_`, `\_`)
	return s
}

func buildSnippet(body string, maxRunes int) string {
	clean := strings.Join(strings.Fields(body), " ")
	runes := []rune(clean)
	if len(runes) <= maxRunes {
		return clean
	}
	return string(runes[:maxRunes])
}
