package sqlite

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

type SessionRepo struct {
	db *DB
}

var _ storage.SessionRepo = (*SessionRepo)(nil)

func (r *SessionRepo) Create(ctx context.Context, s storage.Session) (storage.Session, error) {
	if strings.TrimSpace(s.Executor) == "" {
		return storage.Session{}, fmt.Errorf("%w: executor is required", storage.ErrInvalid)
	}
	if s.ID == "" {
		s.ID = uuid.NewString()
	}
	if s.Status == "" {
		s.Status = "new"
	}
	if s.SessionType == "" {
		s.SessionType = "coding"
	}
	if s.Revision <= 0 {
		s.Revision = 1
	}

	var created storage.Session
	err := r.db.withWriteTx(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `
			INSERT INTO sessions (
				id, workspace_id, task_id, agent_id, executor, name, status, session_type,
				approval_mode, model, thinking_effort, service_tier, native_session_id,
				worktree_path, worktree_branch, base_branch, worktree_outcome, summary, completed_at,
				active_channel, pinned, pinned_at, archived, hidden,
				unread, quiet_for_owner, later, later_at, remind_at, sort_order, revision,
				created_by_actor_kind, created_by_actor_id
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`, s.ID, nullStrPtr(s.WorkspaceID), nullStrPtr(s.TaskID), nullStrPtr(s.AgentID), s.Executor,
			nullStrPtr(s.Name), s.Status, s.SessionType, nullStrPtr(s.ApprovalMode), nullStrPtr(s.Model),
			nullStrPtr(s.ThinkingEffort), nullStrPtr(s.ServiceTier), nullStrPtr(s.NativeSessionID),
			nullStrPtr(s.WorktreePath), nullStrPtr(s.WorktreeBranch), nullStrPtr(s.BaseBranch),
			nullStrPtr(s.WorktreeOutcome), nullStrPtr(s.Summary), nullStrPtr(s.CompletedAt),
			nullStrPtr(s.ActiveChannel), boolToInt(s.Pinned), nullStrPtr(s.PinnedAt), boolToInt(s.Archived),
			boolToInt(s.Hidden), boolToInt(s.Unread), boolToInt(s.QuietForOwner), boolToInt(s.Later),
			nullStrPtr(s.LaterAt), nullStrPtr(s.RemindAt), s.SortOrder, s.Revision,
			nullStrPtr(s.CreatedByActorKind), nullStrPtr(s.CreatedByActorID))
		if err != nil {
			return mapSQLiteErr(err)
		}
		created, err = getSessionTx(ctx, tx, s.ID)
		return err
	})
	if err != nil {
		return storage.Session{}, err
	}
	return created, nil
}

func (r *SessionRepo) Get(ctx context.Context, id string) (storage.Session, error) {
	return getSessionRow(ctx, r.db.reader, id)
}

func (r *SessionRepo) List(ctx context.Context, filter storage.SessionArchiveFilter) ([]storage.Session, error) {
	return listSessionsFrom(ctx, r.db.reader, filter)
}

func listSessionsFrom(ctx context.Context, q queryContext, filter storage.SessionArchiveFilter) ([]storage.Session, error) {
	sqlStr := sessionSelectSQL
	switch filter {
	case storage.SessionArchiveArchivedOnly:
		sqlStr += ` WHERE archived = 1`
	case storage.SessionArchiveAll:
		// no archived filter
	default:
		sqlStr += ` WHERE archived = 0`
	}
	sqlStr += ` ORDER BY pinned DESC, sort_order ASC, created_at DESC`

	rows, err := q.QueryContext(ctx, sqlStr)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []storage.Session{}
	for rows.Next() {
		s, err := scanSession(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

// Update executes atomically inside a write transaction and enforces optimistic
// concurrency when s.Revision > 0 (returning ErrConflict on stale revision).
func (r *SessionRepo) Update(ctx context.Context, s storage.Session) (storage.Session, error) {
	if strings.TrimSpace(s.ID) == "" {
		return storage.Session{}, fmt.Errorf("%w: session id is required", storage.ErrInvalid)
	}

	var updated storage.Session
	err := r.db.withWriteTx(ctx, func(tx *sql.Tx) error {
		current, err := getSessionTx(ctx, tx, s.ID)
		if err != nil {
			return err
		}
		expectedRev := current.Revision
		if s.Revision > 0 && s.Revision != current.Revision {
			return fmt.Errorf("%w: session revision mismatch (expected %d, got %d)", storage.ErrConflict, s.Revision, current.Revision)
		}
		res, err := tx.ExecContext(ctx, `
			UPDATE sessions
			SET workspace_id = ?, name = ?, status = ?, approval_mode = ?, model = ?,
				thinking_effort = ?, service_tier = ?, pinned = ?, pinned_at = ?,
				archived = ?, unread = ?, later = ?, later_at = ?, remind_at = ?,
				sort_order = ?, revision = revision + 1, updated_at = datetime('now')
			WHERE id = ? AND revision = ?
		`, nullStrPtr(s.WorkspaceID), nullStrPtr(s.Name), s.Status, nullStrPtr(s.ApprovalMode),
			nullStrPtr(s.Model), nullStrPtr(s.ThinkingEffort), nullStrPtr(s.ServiceTier),
			boolToInt(s.Pinned), nullStrPtr(s.PinnedAt), boolToInt(s.Archived), boolToInt(s.Unread),
			boolToInt(s.Later), nullStrPtr(s.LaterAt), nullStrPtr(s.RemindAt),
			s.SortOrder, s.ID, expectedRev)
		if err != nil {
			return mapSQLiteErr(err)
		}
		n, _ := res.RowsAffected()
		if n == 0 {
			return storage.ErrConflict
		}
		updated, err = getSessionTx(ctx, tx, s.ID)
		return err
	})
	if err != nil {
		return storage.Session{}, err
	}
	return updated, nil
}

// SetArchived toggles archived state inside a write transaction with optional
// optimistic revision checking (expectedRevision > 0).
func (r *SessionRepo) SetArchived(ctx context.Context, id string, archived bool, expectedRevision int) (storage.Session, error) {
	var updated storage.Session
	err := r.db.withWriteTx(ctx, func(tx *sql.Tx) error {
		current, err := getSessionTx(ctx, tx, id)
		if err != nil {
			return err
		}
		if expectedRevision > 0 && current.Revision != expectedRevision {
			return fmt.Errorf("%w: session revision mismatch (expected %d, got %d)", storage.ErrConflict, expectedRevision, current.Revision)
		}
		res, err := tx.ExecContext(ctx, `
			UPDATE sessions SET archived = ?, revision = revision + 1, updated_at = datetime('now')
			WHERE id = ? AND revision = ?
		`, boolToInt(archived), id, current.Revision)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		if n == 0 {
			return storage.ErrConflict
		}
		updated, err = getSessionTx(ctx, tx, id)
		return err
	})
	if err != nil {
		return storage.Session{}, err
	}
	return updated, nil
}

func (r *SessionRepo) Reorder(ctx context.Context, ids []string) error {
	return r.db.withWriteTx(ctx, func(tx *sql.Tx) error {
		stmt, err := tx.PrepareContext(ctx, `UPDATE sessions SET sort_order = ?, revision = revision + 1, updated_at = datetime('now') WHERE id = ?`)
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

func (r *SessionRepo) Delete(ctx context.Context, id string) error {
	return r.db.withWriteTx(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `DELETE FROM sessions WHERE id = ?`, id)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		if n == 0 {
			return storage.ErrNotFound
		}
		return nil
	})
}

const sessionSelectSQL = `
	SELECT id, workspace_id, task_id, agent_id, executor, name, status, session_type,
		approval_mode, model, thinking_effort, service_tier, native_session_id,
		worktree_path, worktree_branch, base_branch, worktree_outcome, summary, completed_at,
		active_channel, pinned, pinned_at, archived, hidden,
		unread, quiet_for_owner, later, later_at, remind_at, sort_order, revision,
		created_by_actor_kind, created_by_actor_id, created_at, updated_at, first_unread_event_id
	FROM sessions
`

func getSessionRow(ctx context.Context, q queryRowContext, id string) (storage.Session, error) {
	row := q.QueryRowContext(ctx, sessionSelectSQL+` WHERE id = ?`, id)
	s, err := scanSession(row)
	if errors.Is(err, sql.ErrNoRows) {
		return storage.Session{}, storage.ErrNotFound
	}
	return s, err
}

func getSessionTx(ctx context.Context, tx *sql.Tx, id string) (storage.Session, error) {
	return getSessionRow(ctx, tx, id)
}

type rowScanner interface {
	Scan(dest ...any) error
}

func scanSession(row rowScanner) (storage.Session, error) {
	var s storage.Session
	var wsID, taskID, agentID, name, approvalMode, model, effort, tier sql.NullString
	var nativeID, wtPath, wtBranch, baseBranch, wtOutcome, summary, completedAt sql.NullString
	var activeChannel, pinnedAt, laterAt, remindAt, actorKind, actorID sql.NullString
	var pinned, archived, hidden, unread, quiet, later int

	err := row.Scan(
		&s.ID, &wsID, &taskID, &agentID, &s.Executor, &name, &s.Status, &s.SessionType,
		&approvalMode, &model, &effort, &tier, &nativeID,
		&wtPath, &wtBranch, &baseBranch, &wtOutcome, &summary, &completedAt,
		&activeChannel, &pinned, &pinnedAt, &archived, &hidden,
		&unread, &quiet, &later, &laterAt, &remindAt, &s.SortOrder, &s.Revision,
		&actorKind, &actorID, &s.CreatedAt, &s.UpdatedAt, &s.FirstUnreadEventID,
	)
	if err != nil {
		return storage.Session{}, err
	}
	s.WorkspaceID = ptrFromNull(wsID)
	s.TaskID = ptrFromNull(taskID)
	s.AgentID = ptrFromNull(agentID)
	s.Name = ptrFromNull(name)
	s.ApprovalMode = ptrFromNull(approvalMode)
	s.Model = ptrFromNull(model)
	s.ThinkingEffort = ptrFromNull(effort)
	s.ServiceTier = ptrFromNull(tier)
	s.NativeSessionID = ptrFromNull(nativeID)
	s.WorktreePath = ptrFromNull(wtPath)
	s.WorktreeBranch = ptrFromNull(wtBranch)
	s.BaseBranch = ptrFromNull(baseBranch)
	s.WorktreeOutcome = ptrFromNull(wtOutcome)
	s.Summary = ptrFromNull(summary)
	s.CompletedAt = ptrFromNull(completedAt)
	s.ActiveChannel = ptrFromNull(activeChannel)
	s.PinnedAt = ptrFromNull(pinnedAt)
	s.LaterAt = ptrFromNull(laterAt)
	s.RemindAt = ptrFromNull(remindAt)
	s.CreatedByActorKind = ptrFromNull(actorKind)
	s.CreatedByActorID = ptrFromNull(actorID)

	s.Pinned = pinned != 0
	s.Archived = archived != 0
	s.Hidden = hidden != 0
	s.Unread = unread != 0
	s.QuietForOwner = quiet != 0
	s.Later = later != 0
	return s, nil
}

func ptrFromNull(n sql.NullString) *string {
	if !n.Valid {
		return nil
	}
	v := n.String
	return &v
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func nullStrPtr(p *string) sql.NullString {
	if p == nil || *p == "" {
		return sql.NullString{}
	}
	return sql.NullString{String: *p, Valid: true}
}
