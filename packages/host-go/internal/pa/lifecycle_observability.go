package pa

import (
	"context"
	"database/sql"
	"fmt"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

// Last activity includes session state and emitted output, rather than just
// the delegation clock. Pending interactions are a separate, visible condition.
const workerLastActivitySQL = `(SELECT value FROM (
 SELECT a.updated_at AS value UNION ALL SELECT s.updated_at
 UNION ALL SELECT MAX(created_at) FROM events WHERE session_id=a.session_id
 ) WHERE value IS NOT NULL ORDER BY julianday(value) DESC LIMIT 1)`
const workerPendingInteractionSQL = `EXISTS(SELECT 1 FROM proxy_interactions i
 WHERE i.session_id=a.session_id AND i.status='pending'
 AND (i.turn_id IS NULL OR EXISTS(SELECT 1 FROM turns t WHERE t.id=i.turn_id AND t.status IN ('running','waiting_interaction'))))`

type lifecycleReader interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func (e *Engine) staleThreshold() time.Duration {
	if e.staleJobAfter > 0 {
		return e.staleJobAfter
	}
	return 24 * time.Hour
}
func (e *Engine) enrichJob(ctx context.Context, j *Job) error {
	return e.enrichJobFrom(ctx, e.db.Reader(), j)
}
func (e *Engine) enrichJobFrom(ctx context.Context, db lifecycleReader, j *Job) error {
	var last sql.NullString
	// A Worker with several messages counts once, using its latest assignment
	// for this job. All activity still contributes to the last activity clock.
	err := db.QueryRowContext(ctx, `SELECT
 COUNT(*) FILTER(WHERE a.status IN ('active','running')),
 COUNT(*) FILTER(WHERE a.status='completed'), COUNT(*) FILTER(WHERE a.status='failed'),
 (SELECT value FROM (
 SELECT w.updated_at AS value FROM pa_assignments w WHERE w.bot_id=? AND w.job_id=?
 UNION ALL SELECT ev.created_at FROM events ev JOIN pa_assignments w ON w.session_id=ev.session_id WHERE w.bot_id=? AND w.job_id=?
 ) ORDER BY julianday(value) DESC LIMIT 1)
 FROM pa_assignments a WHERE a.bot_id=? AND a.job_id=?
 AND (a.status IN ('active','running') OR NOT EXISTS(SELECT 1 FROM pa_assignments newer
  WHERE newer.bot_id=a.bot_id AND newer.job_id=a.job_id AND newer.session_id=a.session_id
  AND (newer.created_at>a.created_at OR (newer.created_at=a.created_at AND newer.rowid>a.rowid))))
 AND NOT EXISTS(SELECT 1 FROM pa_assignments live WHERE live.bot_id=a.bot_id AND live.job_id=a.job_id AND live.session_id=a.session_id
  AND live.status IN ('active','running') AND (a.status NOT IN ('active','running') OR live.rowid>a.rowid))`, j.BotID, j.ID, j.BotID, j.ID, j.BotID, j.ID).Scan(&j.ActiveWorkers, &j.CompletedWorkers, &j.FailedWorkers, &last)
	if err != nil {
		return err
	}
	latest := parseTimestampMs(j.UpdatedAt)
	if last.Valid {
		normalized := storage.NormalizeTimestamp(last.String)
		j.LastWorkerAt = &normalized
		latest = max(latest, parseTimestampMs(last.String))
	}
	j.StaleCandidate = jobAcceptsWork(j.Status) && j.ActiveWorkers == 0 && latest > 0 && latest <= e.clock().Add(-e.staleThreshold()).UnixMilli()
	return nil
}

func (e *Engine) recordWorkerOutcomesTx(ctx context.Context, tx *sql.Tx, ids []string, outcome, evidence, now string) error {
	seen := map[string]bool{}
	for _, id := range ids {
		var botID, jobID, sessionID string
		if err := tx.QueryRowContext(ctx, `SELECT bot_id,COALESCE(job_id,''),session_id FROM pa_assignments WHERE id=?`, id).Scan(&botID, &jobID, &sessionID); err != nil {
			return err
		}
		if jobID == "" || seen[jobID] {
			continue
		}
		seen[jobID] = true
		origin, _, err := loadOriginTx(ctx, tx, paJobOriginPrefix+jobID)
		if err != nil {
			return err
		}
		payload := map[string]any{"source": "worker_outcome", "assignment_id": id, "session_id": sessionID, "outcome": outcome, "note": fmt.Sprintf("Worker %s: %s", outcome, firstRunes(evidence, 512))}
		if err := e.insertEventTx(ctx, tx, uuidForOutcome(id, now), botID, jobID, id, "work.progress", string(origin.Scope), payload, origin, now); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE pa_jobs SET updated_at=? WHERE id=? AND bot_id=?`, now, jobID, botID); err != nil {
			return err
		}
	}
	return nil
}

func uuidForOutcome(id, now string) string { return "worker-outcome:" + id + ":" + now }
func firstRunes(text string, limit int) string {
	r := []rune(text)
	if len(r) > limit {
		return string(r[:limit]) + "..."
	}
	return text
}

// ReportStalledWorkers records observational recovery metadata once per activity
// clock and interaction state. It does not interrupt a Worker or accept its work.
func (e *Engine) ReportStalledWorkers(ctx context.Context) error {
	settings, err := e.GetSettings(ctx)
	if err != nil {
		return err
	}
	rows, err := e.db.Reader().QueryContext(ctx, assignmentSelectSQL+` WHERE a.status IN ('active','running') AND EXISTS(SELECT 1 FROM pa_bots b WHERE b.id=a.bot_id AND b.deleted_at IS NULL)`)
	if err != nil {
		return err
	}
	var workers []Assignment
	for rows.Next() {
		a, err := scanAssignment(rows)
		if err != nil {
			rows.Close()
			return err
		}
		workers = append(workers, a)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	for _, a := range workers {
		if a.LastActivityAt == nil || parseTimestampMs(*a.LastActivityAt) > e.clock().Add(-time.Duration(settings.WorkerStallMinutes)*time.Minute).UnixMilli() {
			continue
		}
		if err := e.recordStall(ctx, a); err != nil {
			return err
		}
	}
	return nil
}
func (e *Engine) recordStall(ctx context.Context, a Assignment) error {
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	tx, err := e.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	current, err := scanAssignment(tx.QueryRowContext(ctx, assignmentSelectSQL+` WHERE a.id=?`, a.ID))
	if err != nil {
		return err
	}
	if current.Status != "active" && current.Status != "running" {
		return nil
	}
	if current.LastActivityAt == nil || a.LastActivityAt == nil || *current.LastActivityAt != *a.LastActivityAt {
		return nil
	}
	a = current
	var exists bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM pa_events WHERE assignment_id=? AND kind='worker.stalled'
 AND json_extract(payload_json,'$.lastActivityAt')=? AND json_extract(payload_json,'$.hasPendingInteraction')=?)`, a.ID, a.LastActivityAt, a.HasPendingInteraction).Scan(&exists); err != nil {
		return err
	}
	if exists {
		return nil
	}
	origin, _, err := loadOriginTx(ctx, tx, paAssignOriginPrefix+a.ID)
	if err != nil {
		return err
	}
	payload := map[string]any{"assignment_id": a.ID, "session_id": a.SessionID, "lastActivityAt": a.LastActivityAt, "hasPendingInteraction": a.HasPendingInteraction, "wake": false}
	if _, err := e.recordEventWithOriginTx(ctx, tx, a.BotID, a.JobID, a.ID, "worker.stalled", string(origin.Scope), payload, origin, e.nowISO()); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	e.publishChanged(a.BotID)
	return nil
}
