package sqlite

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/google/uuid"
	sqlite3 "github.com/mattn/go-sqlite3"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

type WorkspaceRepo struct {
	db *DB
}

var _ storage.WorkspaceRepo = (*WorkspaceRepo)(nil)

func invalidateSearchBackfillTx(ctx context.Context, tx *sql.Tx) error {
	_, err := tx.ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at)
		VALUES ('search.backfill_complete', '0', datetime('now'))
		ON CONFLICT(key) DO UPDATE SET value = '0', updated_at = datetime('now')
	`)
	return err
}

func (r *WorkspaceRepo) Create(ctx context.Context, ws storage.Workspace) (storage.Workspace, error) {
	if strings.TrimSpace(ws.Name) == "" || strings.TrimSpace(ws.Path) == "" {
		return storage.Workspace{}, fmt.Errorf("%w: workspace name and path are required", storage.ErrInvalid)
	}
	if ws.ID == "" {
		ws.ID = uuid.NewString()
	}

	var created storage.Workspace
	err := r.db.withWriteTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `
			INSERT INTO workspaces (id, name, path, sort_order, hidden, pinned, revision)
			VALUES (?, ?, ?, ?, ?, ?, 1)
		`, ws.ID, ws.Name, ws.Path, ws.SortOrder, boolToInt(ws.Hidden), boolToInt(ws.Pinned))
		if err != nil {
			return mapSQLiteErr(err)
		}
		if err := invalidateSearchBackfillTx(ctx, tx); err != nil {
			return err
		}
		created, err = getWorkspaceTx(ctx, tx, ws.ID)
		return err
	})
	if err != nil {
		return storage.Workspace{}, err
	}
	return created, nil
}

func (r *WorkspaceRepo) Get(ctx context.Context, id string) (storage.Workspace, error) {
	return getWorkspaceRow(ctx, r.db.reader, id)
}

func (r *WorkspaceRepo) List(ctx context.Context) ([]storage.Workspace, error) {
	return listWorkspacesFrom(ctx, r.db.reader)
}

func listWorkspacesFrom(ctx context.Context, q queryContext) ([]storage.Workspace, error) {
	rows, err := q.QueryContext(ctx, `
		SELECT id, name, path, sort_order, hidden, pinned, revision, created_at, updated_at
		FROM workspaces ORDER BY sort_order ASC, name ASC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []storage.Workspace{}
	for rows.Next() {
		ws, err := scanWorkspace(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, ws)
	}
	return out, rows.Err()
}

// Update executes the read-modify-write atomically inside a single write transaction
// with an optimistic revision predicate (ErrConflict on concurrent modification).
func (r *WorkspaceRepo) Update(ctx context.Context, id string, name *string, pinned *bool, expectedRevision int) (storage.Workspace, error) {
	if name != nil && strings.TrimSpace(*name) == "" {
		return storage.Workspace{}, fmt.Errorf("%w: workspace name cannot be empty", storage.ErrInvalid)
	}

	var updated storage.Workspace
	err := r.db.withWriteTx(ctx, func(tx *sql.Tx) error {
		current, err := getWorkspaceTx(ctx, tx, id)
		if err != nil {
			return err
		}
		if expectedRevision > 0 && current.Revision != expectedRevision {
			return fmt.Errorf("%w: workspace revision mismatch (expected %d, got %d)", storage.ErrConflict, expectedRevision, current.Revision)
		}
		if name != nil {
			current.Name = *name
		}
		if pinned != nil {
			current.Pinned = *pinned
		}
		res, err := tx.ExecContext(ctx, `
			UPDATE workspaces
			SET name = ?, pinned = ?, revision = revision + 1, updated_at = datetime('now')
			WHERE id = ? AND revision = ?
		`, current.Name, boolToInt(current.Pinned), id, current.Revision)
		if err != nil {
			return mapSQLiteErr(err)
		}
		n, _ := res.RowsAffected()
		if n == 0 {
			return storage.ErrConflict
		}
		if err := invalidateSearchBackfillTx(ctx, tx); err != nil {
			return err
		}
		updated, err = getWorkspaceTx(ctx, tx, id)
		return err
	})
	if err != nil {
		return storage.Workspace{}, err
	}
	return updated, nil
}

func (r *WorkspaceRepo) Reorder(ctx context.Context, ids []string) error {
	return r.db.withWriteTx(ctx, func(tx *sql.Tx) error {
		stmt, err := tx.PrepareContext(ctx, `UPDATE workspaces SET sort_order = ?, revision = revision + 1, updated_at = datetime('now') WHERE id = ?`)
		if err != nil {
			return err
		}
		defer stmt.Close()
		for i, id := range ids {
			if _, err := stmt.ExecContext(ctx, i, id); err != nil {
				return err
			}
		}
		return nil
	})
}

func (r *WorkspaceRepo) Delete(ctx context.Context, id string) error {
	return r.db.withWriteTx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `DELETE FROM workspaces WHERE id = ?`, id)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		if n == 0 {
			return storage.ErrNotFound
		}
		return invalidateSearchBackfillTx(ctx, tx)
	})
}

type queryRowContext interface {
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}

func getWorkspaceRow(ctx context.Context, q queryRowContext, id string) (storage.Workspace, error) {
	row := q.QueryRowContext(ctx, `
		SELECT id, name, path, sort_order, hidden, pinned, revision, created_at, updated_at
		FROM workspaces WHERE id = ?
	`, id)
	ws, err := scanWorkspace(row)
	if errors.Is(err, sql.ErrNoRows) {
		return storage.Workspace{}, storage.ErrNotFound
	}
	return ws, err
}

func getWorkspaceTx(ctx context.Context, tx *sql.Tx, id string) (storage.Workspace, error) {
	return getWorkspaceRow(ctx, tx, id)
}

func scanWorkspace(row rowScanner) (storage.Workspace, error) {
	var ws storage.Workspace
	var hidden, pinned int
	err := row.Scan(&ws.ID, &ws.Name, &ws.Path, &ws.SortOrder, &hidden, &pinned, &ws.Revision, &ws.CreatedAt, &ws.UpdatedAt)
	if err != nil {
		return storage.Workspace{}, err
	}
	ws.Hidden = hidden != 0
	ws.Pinned = pinned != 0
	return ws, nil
}

func mapSQLiteErr(err error) error {
	if err == nil {
		return nil
	}
	var sqErr sqlite3.Error
	if errors.As(err, &sqErr) {
		switch sqErr.ExtendedCode {
		case sqlite3.ErrConstraintUnique, sqlite3.ErrConstraintPrimaryKey:
			return fmt.Errorf("%w: %s", storage.ErrConflict, err.Error())
		case sqlite3.ErrConstraintForeignKey, sqlite3.ErrConstraintNotNull, sqlite3.ErrConstraintCheck:
			return fmt.Errorf("%w: %s", storage.ErrInvalid, err.Error())
		}
	}
	return err
}
