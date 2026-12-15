package sqlite

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

const defaultInboxSnapshotLimit = 50

type InboxRepo struct {
	db *DB
}

var _ storage.InboxRepo = (*InboxRepo)(nil)

// Upsert strictly validates item against the @gian/shared InboxItemPublic discriminated
// unions before persisting (P1-3) and advances the monotonic inbox_meta.revision counter
// transactionally independently of individual item revisions (P2-7).
func (r *InboxRepo) Upsert(ctx context.Context, item storage.InboxItemPublic) error {
	if item.Status == "" {
		item.Status = "pending"
	}
	if item.Generation < 1 {
		item.Generation = 1
	}
	if item.Revision < 1 {
		item.Revision = 1
	}
	if item.Actions == nil {
		item.Actions = []string{}
	}
	if err := storage.ValidateInboxItemPublic(item); err != nil {
		return err
	}
	// P2-5: Enforce consistent read_at + read_generation metadata on write matching
	// packages/host/src/inbox/service.ts:1144.
	var readGen sql.NullInt64
	hasReadAt := item.ReadAt != nil && strings.TrimSpace(*item.ReadAt) != ""
	if !item.Unread && !hasReadAt {
		return fmt.Errorf("%w: inbox read_at is required when unread is false", storage.ErrInvalid)
	}
	if item.Unread && hasReadAt {
		return fmt.Errorf("%w: inbox read_at must be null when unread is true", storage.ErrInvalid)
	}
	if hasReadAt {
		readGen = sql.NullInt64{Int64: int64(item.Generation), Valid: true}
	}
	actionsJSON, err := json.Marshal(item.Actions)
	if err != nil {
		return err
	}

	return r.db.withWriteTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO inbox_items (
				id, source_kind, status, generation, revision, unread, read_at, read_generation,
				title, summary, target_json, display_json, actions_json,
				created_at, updated_at, closed_at
			) VALUES (
				?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
				COALESCE(NULLIF(?, ''), datetime('now')),
				COALESCE(NULLIF(?, ''), datetime('now')),
				?
			)
			ON CONFLICT(id) DO UPDATE SET
				source_kind = excluded.source_kind,
				status = excluded.status,
				generation = excluded.generation,
				revision = excluded.revision,
				unread = excluded.unread,
				read_at = excluded.read_at,
				read_generation = excluded.read_generation,
				title = excluded.title,
				summary = excluded.summary,
				target_json = excluded.target_json,
				display_json = excluded.display_json,
				actions_json = excluded.actions_json,
				updated_at = excluded.updated_at,
				closed_at = excluded.closed_at
		`, item.ID, item.SourceKind, item.Status, item.Generation, item.Revision, boolToInt(item.Unread),
			nullStrPtr(item.ReadAt), readGen, item.Title, item.Summary, string(item.Target), string(item.Display),
			string(actionsJSON), item.CreatedAt, item.UpdatedAt, nullStrPtr(item.ClosedAt)); err != nil {
			return mapSQLiteErr(err)
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO inbox_meta (singleton, revision) VALUES (1, 1)
			ON CONFLICT(singleton) DO UPDATE SET revision = revision + 1
		`); err != nil {
			return mapSQLiteErr(err)
		}
		return nil
	})
}

func (r *InboxRepo) Snapshot(ctx context.Context, limit int) (storage.InboxSyncSnapshot, error) {
	tx, err := r.db.reader.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return storage.InboxSyncSnapshot{}, err
	}
	defer func() { _ = tx.Rollback() }()
	return readInboxSnapshotFrom(ctx, tx, limit)
}

// LookupAttentionControl resolves each requested (id, generation) occurrence against
// SQLite inbox_items matching packages/host/src/inbox/service.ts:368-385,1143-1152 (P2-5).
// Missing or superseded generations return terminal=true, read=false, revision=0 so
// Desktop withdraws stale OS notifications without claiming the user read them.
func (r *InboxRepo) LookupAttentionControl(ctx context.Context, refs []storage.AttentionLookupRef) ([]storage.AttentionControlItem, error) {
	out := make([]storage.AttentionControlItem, 0, len(refs))
	if len(refs) == 0 {
		return out, nil
	}
	tx, err := r.db.reader.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	for _, ref := range refs {
		var (
			gen     int
			rev     int
			status  string
			readAt  sql.NullString
			readGen sql.NullInt64
		)
		err := tx.QueryRowContext(ctx, `
			SELECT generation, revision, status, read_at, read_generation
			FROM inbox_items
			WHERE id = ?
		`, ref.ID).Scan(&gen, &rev, &status, &readAt, &readGen)
		if errors.Is(err, sql.ErrNoRows) || (err == nil && gen != ref.Generation) {
			out = append(out, storage.AttentionControlItem{
				ID:         ref.ID,
				Generation: ref.Generation,
				Revision:   0,
				Read:       false,
				Terminal:   true,
			})
			continue
		}
		if err != nil {
			return nil, mapSQLiteErr(err)
		}
		// P2-5: Match packages/host/src/inbox/service.ts:1144 strictly — never treat
		// unread==0 as read unless read_at is non-null AND read_generation == generation.
		isRead := readAt.Valid && readAt.String != "" && readGen.Valid && int(readGen.Int64) == gen
		out = append(out, storage.AttentionControlItem{
			ID:         ref.ID,
			Generation: gen,
			Revision:   rev,
			Read:       isRead,
			Terminal:   status != "pending",
		})
	}
	return out, nil
}

type queryContext interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

func readInboxSnapshotFrom(ctx context.Context, q queryContext, limit int) (storage.InboxSyncSnapshot, error) {
	if limit <= 0 {
		limit = defaultInboxSnapshotLimit
	}
	// P2-7: Read the monotonic collection revision counter independently of item revisions.
	var inboxRev int
	if err := q.QueryRowContext(ctx, `SELECT COALESCE((SELECT revision FROM inbox_meta WHERE singleton = 1), 0)`).Scan(&inboxRev); err != nil {
		return storage.InboxSyncSnapshot{}, err
	}
	var pendingCount int
	if err := q.QueryRowContext(ctx, `SELECT COUNT(*) FROM inbox_items WHERE status = 'pending'`).Scan(&pendingCount); err != nil {
		return storage.InboxSyncSnapshot{}, err
	}

	rows, err := q.QueryContext(ctx, `
		SELECT id, source_kind, status, generation, revision, unread, read_at,
			title, summary, target_json, display_json, actions_json,
			created_at, updated_at, closed_at
		FROM inbox_items
		WHERE status = 'pending'
		ORDER BY updated_at DESC, id ASC
		LIMIT ?
	`, limit+1)
	if err != nil {
		return storage.InboxSyncSnapshot{}, err
	}
	defer rows.Close()

	items := []storage.InboxItemPublic{}
	for rows.Next() {
		var it storage.InboxItemPublic
		var unread int
		var readAt, closedAt sql.NullString
		var targetStr, displayStr, actionsStr string
		if err := rows.Scan(
			&it.ID, &it.SourceKind, &it.Status, &it.Generation, &it.Revision,
			&unread, &readAt, &it.Title, &it.Summary, &targetStr, &displayStr, &actionsStr,
			&it.CreatedAt, &it.UpdatedAt, &closedAt,
		); err != nil {
			return storage.InboxSyncSnapshot{}, err
		}
		it.Unread = unread != 0
		it.ReadAt = ptrFromNull(readAt)
		it.ClosedAt = ptrFromNull(closedAt)
		it.Target = json.RawMessage(strings.TrimSpace(targetStr))
		it.Display = json.RawMessage(strings.TrimSpace(displayStr))
		var actions []string
		if err := json.Unmarshal([]byte(actionsStr), &actions); err != nil || actions == nil {
			return storage.InboxSyncSnapshot{}, fmt.Errorf("%w: corrupt inbox actions_json for item %q", storage.ErrInvalid, it.ID)
		}
		it.Actions = actions
		// P1-3: Validate every restored row before emitting state_sync so corrupt DB rows
		// can never produce an invalid InboxSyncSnapshot.
		if err := storage.ValidateInboxItemPublic(it); err != nil {
			return storage.InboxSyncSnapshot{}, fmt.Errorf("inbox snapshot item %q: %w", it.ID, err)
		}
		items = append(items, it)
	}
	if err := rows.Err(); err != nil {
		return storage.InboxSyncSnapshot{}, err
	}

	truncated := false
	if len(items) > limit {
		truncated = true
		items = items[:limit]
	}
	return storage.InboxSyncSnapshot{
		InboxRevision: inboxRev,
		PendingCount:  pendingCount,
		Items:         items,
		Truncated:     truncated,
	}, nil
}
