package pa

import (
	"context"
	"database/sql"
	"log/slog"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
)

// DeletedBotReconcileCounts reports the number of orphaned resources archived
// (or skipped because they are still running/pending) by ReconcileDeletedBotOrphans.
// Reconciliation only archives rows and never deletes data.
type DeletedBotReconcileCounts struct {
	SessionsArchived       int
	RemoteSessionsArchived int
	OrphanSubtasksArchived int
	RunningSessionsSkipped int
	SchedulesArchived      int
}

type archivedScheduleNotice struct {
	id       string
	revision int
}

type ownedSessionMeta struct {
	status    string
	archived  int
	isRemote  bool
	isSubtask bool
}

const maxOrphanSubtaskExpandDepth = 16

// activeBotProtectedSessionExpr evaluates to true when session row alias `s` is
// owned by any currently active (non-deleted) bot.
const activeBotProtectedSessionExpr = `(
	s.id IN (SELECT session_id FROM pa_bots WHERE deleted_at IS NULL AND session_id IS NOT NULL AND session_id != '')
	OR s.id IN (
		SELECT session_id FROM pa_assignments
		WHERE bot_id IN (SELECT id FROM pa_bots WHERE deleted_at IS NULL)
		   OR job_id IN (SELECT id FROM pa_jobs WHERE bot_id IN (SELECT id FROM pa_bots WHERE deleted_at IS NULL))
	)
	OR EXISTS (
		SELECT 1 FROM pa_bots ab
		WHERE ab.deleted_at IS NULL
		  AND COALESCE(s.created_by_actor_id, '') != ''
		  AND (
			s.created_by_actor_id = ab.id
			OR s.created_by_actor_id = 'bot:' || ab.id
			OR (ab.session_id IS NOT NULL AND ab.session_id != '' AND s.created_by_actor_id = ab.session_id)
			OR (ab.im_member_id IS NOT NULL AND ab.im_member_id != '' AND s.created_by_actor_id = ab.im_member_id)
			OR (
				substr(s.created_by_actor_id, 1, 7) = 'remote:'
				AND (
					instr(':' || substr(s.created_by_actor_id, 8) || ':', ':' || ab.id || ':') > 0
					OR (ab.session_id IS NOT NULL AND ab.session_id != '' AND instr(':' || substr(s.created_by_actor_id, 8) || ':', ':' || ab.session_id || ':') > 0)
					OR (ab.im_member_id IS NOT NULL AND ab.im_member_id != '' AND instr(':' || substr(s.created_by_actor_id, 8) || ':', ':' || ab.im_member_id || ':') > 0)
				)
			)
		  )
	)
)`

// activeBotProtectedScheduleExpr evaluates to true when schedule row alias `sc`
// belongs to any currently active (non-deleted) bot.
const activeBotProtectedScheduleExpr = `(
	(sc.target_kind IN ('bot', 'pa_bot') AND sc.target_id IN (SELECT id FROM pa_bots WHERE deleted_at IS NULL))
	OR COALESCE(sc.control_session_id, '') IN (SELECT session_id FROM pa_bots WHERE deleted_at IS NULL AND session_id IS NOT NULL AND session_id != '')
	OR (sc.target_kind = 'session' AND sc.target_id IN (SELECT session_id FROM pa_bots WHERE deleted_at IS NULL AND session_id IS NOT NULL AND session_id != ''))
)`

func sqlPlaceholders(n int) string {
	if n <= 0 {
		return ""
	}
	return strings.Repeat("?,", n-1) + "?"
}

// expandTransitiveOwnedSessionsTx performs a bounded fixed-point expansion from
// already-owned deleted-bot sessions to find transitive subtask descendants and
// legacy remote: actor-ID sessions whose actor chain resolves to an owned session.
func expandTransitiveOwnedSessionsTx(ctx context.Context, tx *sql.Tx, owned map[string]ownedSessionMeta) error {
	frontier := make([]string, 0, len(owned))
	for sid := range owned {
		frontier = append(frontier, sid)
	}
	for iter := 0; iter < maxOrphanSubtaskExpandDepth && len(frontier) > 0; iter++ {
		ph := sqlPlaceholders(len(frontier))
		remoteChecks := make([]string, 0, len(frontier))
		args := make([]any, 0, len(frontier)*3)
		for _, sid := range frontier {
			args = append(args, sid)
		}
		for _, sid := range frontier {
			args = append(args, sid)
		}
		for _, sid := range frontier {
			remoteChecks = append(remoteChecks, `instr(':' || substr(s.created_by_actor_id, 8) || ':', ':' || ? || ':') > 0`)
			args = append(args, sid)
		}
		q := `
			SELECT s.id,
			       s.status,
			       s.archived,
			       CASE WHEN substr(COALESCE(s.created_by_actor_id, ''), 1, 7) = 'remote:' THEN 1 ELSE 0 END AS is_remote,
			       CASE WHEN s.session_type = 'subtask' THEN 1 ELSE 0 END AS is_subtask
			FROM sessions s
			WHERE (
				(
					s.session_type = 'subtask'
					AND (
						COALESCE(s.created_by_actor_id, '') IN (` + ph + `)
						OR (
							COALESCE(s.created_by_actor_kind, '') = 'internal_session'
							AND s.task_id IS NOT NULL AND s.task_id != ''
							AND s.task_id IN (
								SELECT s2.task_id FROM sessions s2
								WHERE s2.id IN (` + ph + `) AND s2.task_id IS NOT NULL AND s2.task_id != ''
							)
						)
					)
				)
				OR (
					substr(COALESCE(s.created_by_actor_id, ''), 1, 7) = 'remote:'
					AND (` + strings.Join(remoteChecks, " OR ") + `)
				)
			)
			AND NOT ` + activeBotProtectedSessionExpr
		rows, err := tx.QueryContext(ctx, q, args...)
		if err != nil {
			return err
		}
		var nextFrontier []string
		for rows.Next() {
			var sid, status string
			var archived, isRem, isSub int
			if sErr := rows.Scan(&sid, &status, &archived, &isRem, &isSub); sErr != nil {
				_ = rows.Close()
				return sErr
			}
			if _, exists := owned[sid]; !exists {
				owned[sid] = ownedSessionMeta{
					status:    status,
					archived:  archived,
					isRemote:  isRem == 1,
					isSubtask: isSub == 1,
				}
				nextFrontier = append(nextFrontier, sid)
			}
		}
		if rErr := rows.Err(); rErr != nil {
			_ = rows.Close()
			return rErr
		}
		_ = rows.Close()
		frontier = nextFrontier
	}
	return nil
}

// archiveDeletedBotResourcesTx archives all sessions provably tied to botID
// (primary, assignments/jobs, direct actor IDs, legacy remote: actor-ID sessions,
// task-linked subtasks, and transitive descendants) plus active and paused
// schedules owned by botID inside tx. It never deletes rows.
func archiveDeletedBotResourcesTx(
	ctx context.Context,
	tx *sql.Tx,
	now string,
	botID string,
	botSessionID string,
	botIMMemberID string,
) (archivedSessionIDs []string, runningSessionIDs []string, archivedSchedules []archivedScheduleNotice, err error) {
	owned := make(map[string]ownedSessionMeta)

	// 1. Seed all sessions (archived or unarchived) provably tied to this bot.
	seedRows, err := tx.QueryContext(ctx, `
		SELECT s.id,
		       s.status,
		       s.archived,
		       CASE WHEN substr(COALESCE(s.created_by_actor_id, ''), 1, 7) = 'remote:' THEN 1 ELSE 0 END AS is_remote,
		       CASE WHEN s.session_type = 'subtask' THEN 1 ELSE 0 END AS is_subtask
		FROM sessions s
		WHERE (
			(? != '' AND s.id = ?)
			OR s.id IN (
				SELECT session_id FROM pa_assignments
				WHERE bot_id = ? OR job_id IN (SELECT id FROM pa_jobs WHERE bot_id = ?)
			)
			OR (
				COALESCE(s.created_by_actor_id, '') != ''
				AND (
					(? != '' AND s.created_by_actor_id = ?)
					OR s.created_by_actor_id = ?
					OR s.created_by_actor_id = ?
					OR (? != '' AND s.created_by_actor_id = ?)
					OR (
						substr(s.created_by_actor_id, 1, 7) = 'remote:'
						AND (
							instr(':' || substr(s.created_by_actor_id, 8) || ':', ':' || ? || ':') > 0
							OR (? != '' AND instr(':' || substr(s.created_by_actor_id, 8) || ':', ':' || ? || ':') > 0)
							OR (? != '' AND instr(':' || substr(s.created_by_actor_id, 8) || ':', ':' || ? || ':') > 0)
						)
					)
				)
			)
			OR (
				? != ''
				AND s.session_type = 'subtask'
				AND COALESCE(s.created_by_actor_kind, '') = 'internal_session'
				AND s.task_id IS NOT NULL AND s.task_id != ''
				AND s.task_id IN (
					SELECT s2.task_id FROM sessions s2
					WHERE s2.id = ? AND s2.task_id IS NOT NULL AND s2.task_id != ''
				)
			)
		)
		AND NOT `+activeBotProtectedSessionExpr,
		botSessionID, botSessionID,
		botID, botID,
		botSessionID, botSessionID,
		botID, "bot:"+botID,
		botIMMemberID, botIMMemberID,
		botID,
		botSessionID, botSessionID,
		botIMMemberID, botIMMemberID,
		botSessionID, botSessionID,
	)
	if err != nil {
		return nil, nil, nil, err
	}
	for seedRows.Next() {
		var sid, status string
		var archived, isRem, isSub int
		if sErr := seedRows.Scan(&sid, &status, &archived, &isRem, &isSub); sErr != nil {
			_ = seedRows.Close()
			return nil, nil, nil, sErr
		}
		owned[sid] = ownedSessionMeta{
			status:    status,
			archived:  archived,
			isRemote:  isRem == 1,
			isSubtask: isSub == 1,
		}
	}
	if err := seedRows.Err(); err != nil {
		_ = seedRows.Close()
		return nil, nil, nil, err
	}
	_ = seedRows.Close()

	// 2. Transitively expand descendants of sessions owned by this bot.
	if err := expandTransitiveOwnedSessionsTx(ctx, tx, owned); err != nil {
		return nil, nil, nil, err
	}

	// 3. Archive all unarchived owned sessions and collect running/pending ones to stop.
	for sid, meta := range owned {
		if meta.archived == 0 {
			if _, err := tx.ExecContext(ctx, `
				UPDATE sessions SET archived = 1, unread = 0, revision = revision + 1, updated_at = ?
				WHERE id = ? AND archived = 0
			`, now, sid); err != nil {
				return nil, nil, nil, err
			}
			archivedSessionIDs = append(archivedSessionIDs, sid)
		}
		if meta.status == "running" || meta.status == "pending" {
			runningSessionIDs = append(runningSessionIDs, sid)
		}
	}

	// 4. Archive all active or paused schedules owned by this bot or any of its owned sessions.
	// Completed schedules are historical and left untouched.
	ownedSessionList := make([]string, 0, len(owned)+1)
	seenOwned := make(map[string]bool, len(owned)+1)
	if botSessionID != "" {
		ownedSessionList = append(ownedSessionList, botSessionID)
		seenOwned[botSessionID] = true
	}
	for sid := range owned {
		if !seenOwned[sid] {
			ownedSessionList = append(ownedSessionList, sid)
			seenOwned[sid] = true
		}
	}

	schedArgs := []any{botID}
	schedPred := `(sc.target_kind IN ('bot', 'pa_bot') AND sc.target_id = ?)`
	if len(ownedSessionList) > 0 {
		ph := sqlPlaceholders(len(ownedSessionList))
		schedPred += ` OR COALESCE(sc.control_session_id, '') IN (` + ph + `) OR (sc.target_kind = 'session' AND sc.target_id IN (` + ph + `))`
		for _, sid := range ownedSessionList {
			schedArgs = append(schedArgs, sid)
		}
		for _, sid := range ownedSessionList {
			schedArgs = append(schedArgs, sid)
		}
	}
	schedRows, err := tx.QueryContext(ctx, `
		SELECT sc.id, sc.revision FROM schedules sc
		WHERE sc.status IN ('active', 'paused')
		  AND (`+schedPred+`)
		  AND NOT `+activeBotProtectedScheduleExpr,
		schedArgs...,
	)
	if err != nil {
		return nil, nil, nil, err
	}
	for schedRows.Next() {
		var id string
		var rev int
		if sErr := schedRows.Scan(&id, &rev); sErr != nil {
			_ = schedRows.Close()
			return nil, nil, nil, sErr
		}
		archivedSchedules = append(archivedSchedules, archivedScheduleNotice{id: id, revision: rev + 1})
	}
	if err := schedRows.Err(); err != nil {
		_ = schedRows.Close()
		return nil, nil, nil, err
	}
	_ = schedRows.Close()

	for _, sc := range archivedSchedules {
		if _, err := tx.ExecContext(ctx, `
			UPDATE schedules
			SET status = 'archived', next_run_at = NULL, revision = revision + 1, updated_at = ?
			WHERE id = ? AND status IN ('active', 'paused')
		`, now, sc.id); err != nil {
			return nil, nil, nil, err
		}
	}

	return archivedSessionIDs, runningSessionIDs, archivedSchedules, nil
}

func (e *Engine) publishSchedulesArchived(list []archivedScheduleNotice) {
	if e == nil || e.bus == nil || len(list) == 0 {
		return
	}
	for _, sc := range list {
		e.bus.Publish(bus.Event{
			Topic: "schedule:changed",
			Payload: map[string]any{
				"type":        "schedule:changed",
				"reason":      "archived",
				"schedule_id": sc.id,
				"revision":    sc.revision,
			},
			Timestamp: e.clock().UTC(),
		})
	}
}

// ReconcileDeletedBotOrphans safely and idempotently archives orphaned sessions
// and schedules provably tied to bots with deleted_at IS NOT NULL left behind
// by earlier deletions. It skips running/pending sessions (logging their count),
// archives rows in place without deleting data, and logs all counts.
func (e *Engine) ReconcileDeletedBotOrphans(ctx context.Context, logger *slog.Logger) (DeletedBotReconcileCounts, error) {
	var counts DeletedBotReconcileCounts
	if e == nil || e.db == nil {
		return counts, nil
	}
	now := e.nowISO()

	e.writeMu.Lock()
	tx, err := e.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		e.writeMu.Unlock()
		return counts, err
	}

	// 1. Seed all sessions (archived or unarchived) provably tied to soft-deleted bots.
	owned := make(map[string]ownedSessionMeta)
	seedRows, err := tx.QueryContext(ctx, `
		SELECT s.id,
		       s.status,
		       s.archived,
		       CASE WHEN substr(COALESCE(s.created_by_actor_id, ''), 1, 7) = 'remote:' THEN 1 ELSE 0 END AS is_remote,
		       CASE WHEN s.session_type = 'subtask' THEN 1 ELSE 0 END AS is_subtask
		FROM sessions s
		WHERE (
			s.id IN (
				SELECT session_id FROM pa_bots
				WHERE deleted_at IS NOT NULL AND session_id IS NOT NULL AND session_id != ''
			)
			OR s.id IN (
				SELECT session_id FROM pa_assignments
				WHERE bot_id IN (SELECT id FROM pa_bots WHERE deleted_at IS NOT NULL)
				   OR job_id IN (SELECT id FROM pa_jobs WHERE bot_id IN (SELECT id FROM pa_bots WHERE deleted_at IS NOT NULL))
			)
			OR EXISTS (
				SELECT 1 FROM pa_bots db
				WHERE db.deleted_at IS NOT NULL
				  AND COALESCE(s.created_by_actor_id, '') != ''
				  AND (
					s.created_by_actor_id = db.id
					OR s.created_by_actor_id = 'bot:' || db.id
					OR (db.session_id IS NOT NULL AND db.session_id != '' AND s.created_by_actor_id = db.session_id)
					OR (db.im_member_id IS NOT NULL AND db.im_member_id != '' AND s.created_by_actor_id = db.im_member_id)
					OR (
						substr(s.created_by_actor_id, 1, 7) = 'remote:'
						AND (
							instr(':' || substr(s.created_by_actor_id, 8) || ':', ':' || db.id || ':') > 0
							OR (db.session_id IS NOT NULL AND db.session_id != '' AND instr(':' || substr(s.created_by_actor_id, 8) || ':', ':' || db.session_id || ':') > 0)
							OR (db.im_member_id IS NOT NULL AND db.im_member_id != '' AND instr(':' || substr(s.created_by_actor_id, 8) || ':', ':' || db.im_member_id || ':') > 0)
						)
					)
				  )
			)
			OR (
				s.session_type = 'subtask'
				AND COALESCE(s.created_by_actor_kind, '') = 'internal_session'
				AND s.task_id IS NOT NULL AND s.task_id != ''
				AND s.task_id IN (
					SELECT s2.task_id FROM sessions s2
					JOIN pa_bots db ON db.session_id = s2.id
					WHERE db.deleted_at IS NOT NULL AND s2.task_id IS NOT NULL AND s2.task_id != ''
				)
			)
		)
		AND NOT `+activeBotProtectedSessionExpr)
	if err != nil {
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return counts, err
	}
	for seedRows.Next() {
		var sid, status string
		var archived, isRem, isSub int
		if sErr := seedRows.Scan(&sid, &status, &archived, &isRem, &isSub); sErr != nil {
			_ = seedRows.Close()
			_ = tx.Rollback()
			e.writeMu.Unlock()
			return counts, sErr
		}
		owned[sid] = ownedSessionMeta{
			status:    status,
			archived:  archived,
			isRemote:  isRem == 1,
			isSubtask: isSub == 1,
		}
	}
	if rErr := seedRows.Err(); rErr != nil {
		_ = seedRows.Close()
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return counts, rErr
	}
	_ = seedRows.Close()

	// 2. Transitively expand descendants of sessions provably tied to deleted bots.
	if err := expandTransitiveOwnedSessionsTx(ctx, tx, owned); err != nil {
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return counts, err
	}

	// 3. Archive non-running, unarchived orphaned sessions; skip running/pending ones.
	var archivedSessionIDs []string
	for sid, meta := range owned {
		if meta.archived != 0 {
			continue
		}
		if meta.status == "running" || meta.status == "pending" {
			counts.RunningSessionsSkipped++
			continue
		}
		res, uErr := tx.ExecContext(ctx, `
			UPDATE sessions SET archived = 1, unread = 0, revision = revision + 1, updated_at = ?
			WHERE id = ? AND archived = 0 AND status NOT IN ('running', 'pending')
		`, now, sid)
		if uErr != nil {
			_ = tx.Rollback()
			e.writeMu.Unlock()
			return counts, uErr
		}
		if n, _ := res.RowsAffected(); n > 0 {
			counts.SessionsArchived++
			if meta.isRemote {
				counts.RemoteSessionsArchived++
			}
			if meta.isSubtask {
				counts.OrphanSubtasksArchived++
			}
			archivedSessionIDs = append(archivedSessionIDs, sid)
		}
	}

	// 4. Archive active and paused schedules provably owned by bots with deleted_at IS NOT NULL
	// (or any session provably tied to those deleted bots). Leave completed schedules and
	// active bots' / user sessions' schedules untouched.
	ownedSessionList := make([]string, 0, len(owned))
	for sid := range owned {
		ownedSessionList = append(ownedSessionList, sid)
	}
	schedArgs := make([]any, 0, len(ownedSessionList)*2)
	schedPred := `(sc.target_kind IN ('bot', 'pa_bot') AND sc.target_id IN (SELECT id FROM pa_bots WHERE deleted_at IS NOT NULL))`
	if len(ownedSessionList) > 0 {
		ph := sqlPlaceholders(len(ownedSessionList))
		schedPred += ` OR COALESCE(sc.control_session_id, '') IN (` + ph + `) OR (sc.target_kind = 'session' AND sc.target_id IN (` + ph + `))`
		for _, sid := range ownedSessionList {
			schedArgs = append(schedArgs, sid)
		}
		for _, sid := range ownedSessionList {
			schedArgs = append(schedArgs, sid)
		}
	}

	schedRows, err := tx.QueryContext(ctx, `
		SELECT sc.id, sc.revision FROM schedules sc
		WHERE sc.status IN ('active', 'paused')
		  AND (`+schedPred+`)
		  AND NOT `+activeBotProtectedScheduleExpr,
		schedArgs...,
	)
	if err != nil {
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return counts, err
	}
	var archivedSchedules []archivedScheduleNotice
	for schedRows.Next() {
		var id string
		var rev int
		if sErr := schedRows.Scan(&id, &rev); sErr != nil {
			_ = schedRows.Close()
			_ = tx.Rollback()
			e.writeMu.Unlock()
			return counts, sErr
		}
		archivedSchedules = append(archivedSchedules, archivedScheduleNotice{id: id, revision: rev + 1})
	}
	if err := schedRows.Err(); err != nil {
		_ = schedRows.Close()
		_ = tx.Rollback()
		e.writeMu.Unlock()
		return counts, err
	}
	_ = schedRows.Close()

	for _, sc := range archivedSchedules {
		res, uErr := tx.ExecContext(ctx, `
			UPDATE schedules
			SET status = 'archived', next_run_at = NULL, revision = revision + 1, updated_at = ?
			WHERE id = ? AND status IN ('active', 'paused')
		`, now, sc.id)
		if uErr != nil {
			_ = tx.Rollback()
			e.writeMu.Unlock()
			return counts, uErr
		}
		if n, _ := res.RowsAffected(); n > 0 {
			counts.SchedulesArchived++
		}
	}

	if err := tx.Commit(); err != nil {
		e.writeMu.Unlock()
		return counts, err
	}
	e.writeMu.Unlock()

	for _, sid := range archivedSessionIDs {
		e.emitSessionWorkspaceUpdated(ctx, sid)
	}
	e.publishSchedulesArchived(archivedSchedules)
	if logger != nil {
		logger.Info("reconciled deleted bot orphans",
			"sessions_archived", counts.SessionsArchived,
			"remote_sessions_archived", counts.RemoteSessionsArchived,
			"orphan_subtasks_archived", counts.OrphanSubtasksArchived,
			"running_sessions_skipped", counts.RunningSessionsSkipped,
			"schedules_archived", counts.SchedulesArchived,
		)
	}
	return counts, nil
}
