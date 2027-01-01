package pa

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
)

func jobAcceptsWork(status string) bool {
	return status == "open" || status == "waiting"
}

// Recheck at the write boundary: routing and external scheduling can run
// while the owner cancels a job or another turn finishes it.
func requireLiveJobTx(ctx context.Context, tx *sql.Tx, botID, jobID string) error {
	if jobID == "" {
		return nil
	}
	var status string
	if err := tx.QueryRowContext(ctx, "SELECT status FROM pa_jobs WHERE id=? AND bot_id=?", jobID, botID).Scan(&status); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		return err
	}
	if !jobAcceptsWork(status) {
		return fmt.Errorf("%w: work item is already %s", ErrConflict, status)
	}
	return nil
}

// A deadline can be dispatched after the job closed, even when the scheduler
// reserved the run before cancellation. Trust the delivery ID, not prompt text.
func (e *Engine) deadlineDeliveryJob(ctx context.Context, botID, deliveryID string) (string, error) {
	var cancelled bool
	if err := e.db.Reader().QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM schedule_runs r JOIN pa_events ev ON ev.bot_id=? AND ev.kind='deadline.cancelled' AND json_extract(ev.payload_json,'$.timer_id')=r.schedule_id WHERE r.delivery_id=?)`, botID, deliveryID).Scan(&cancelled); err != nil {
		return "", err
	}
	if cancelled {
		return "", fmt.Errorf("%w: deadline was cancelled before delivery", ErrConflict)
	}
	var jobID, status string
	err := e.db.Reader().QueryRowContext(ctx, `
		SELECT j.id, j.status FROM schedule_runs r
		JOIN pa_events ev ON ev.bot_id = ? AND ev.kind = 'deadline.scheduled'
			AND json_extract(ev.payload_json, '$.timer_id') = r.schedule_id
		JOIN pa_jobs j ON j.id = ev.job_id AND j.bot_id = ev.bot_id
		WHERE r.delivery_id = ?
	`, botID, deliveryID).Scan(&jobID, &status)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil // Standalone reminders need no work item.
	}
	if err != nil {
		return "", err
	}
	if !jobAcceptsWork(status) {
		return "", fmt.Errorf("%w: work item is already %s", ErrConflict, status)
	}
	return jobID, nil
}

// Retire held reminders and pending questions in the closing transaction.
// Only notify observers after commit.
func closeJobPendingTx(ctx context.Context, tx *sql.Tx, botID, jobID, now string) ([]string, error) {
	if _, err := tx.ExecContext(ctx, `
		UPDATE pa_events SET payload_json = json_set(payload_json, '$.delivery_state', ?, '$.pending_text', NULL)
		WHERE bot_id = ? AND job_id = ? AND kind = 'bot.message' AND `+eventStateSQL+` IN (?, ?)
	`, deliveryObsolete, botID, jobID, deliveryHeldPaused, deliveryHeldRetry); err != nil {
		return nil, err
	}
	rows, err := tx.QueryContext(ctx, `
		UPDATE pa_asks SET status = 'cancelled', answered_at = ?
		WHERE bot_id = ? AND job_id = ? AND status = 'pending' RETURNING id
	`, now, botID, jobID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

func (e *Engine) cancelOpenJob(ctx context.Context, jobID string, staleOnly bool) (Job, []string, bool, error) {
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	tx, err := e.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return Job{}, nil, false, err
	}
	defer tx.Rollback()
	current, err := scanJob(tx.QueryRowContext(ctx, `SELECT id,bot_id,title,goal,status,outcome,summary,created_at,updated_at FROM pa_jobs WHERE id=?`, jobID))
	if errors.Is(err, sql.ErrNoRows) {
		return Job{}, nil, false, ErrNotFound
	}
	if err != nil {
		return Job{}, nil, false, err
	}
	if current.Status == "cancelled" {
		return current, nil, false, nil
	}
	if staleOnly {
		if err := e.enrichJobFrom(ctx, tx, &current); err != nil {
			return Job{}, nil, false, err
		}
		if !current.StaleCandidate {
			return Job{}, nil, false, fmt.Errorf("%w: stale cleanup requires an old live work item with zero active Workers", ErrConflict)
		}
	}
	now := e.nowISO()
	job, err := scanJob(tx.QueryRowContext(ctx, `
		UPDATE pa_jobs SET status = 'cancelled', outcome = 'cancelled', updated_at = ?
		WHERE id = ? AND status IN ('open', 'waiting')
		RETURNING id, bot_id, title, goal, status, outcome, summary, created_at, updated_at
	`, now, jobID))
	if errors.Is(err, sql.ErrNoRows) {
		var status string
		if err := tx.QueryRowContext(ctx, "SELECT status FROM pa_jobs WHERE id=?", jobID).Scan(&status); errors.Is(err, sql.ErrNoRows) {
			return Job{}, nil, false, ErrNotFound
		} else if err != nil {
			return Job{}, nil, false, err
		}
		return Job{}, nil, false, fmt.Errorf("%w: cannot cancel work item in state %s", ErrConflict, status)
	}
	if err != nil {
		return Job{}, nil, false, err
	}
	if _, err := e.recordEventWithOriginTx(ctx, tx, job.BotID, job.ID, "", "work.cancelled", "dm", map[string]any{"job_id": jobID}, TurnOrigin{Scope: SearchScopeDM}, now); err != nil {
		return Job{}, nil, false, err
	}
	ids, err := closeJobPendingTx(ctx, tx, job.BotID, jobID, now)
	if err != nil {
		return Job{}, nil, false, err
	}
	return job, ids, true, tx.Commit()
}

// Explicit IDs can select terminal rows for an exact finish retry. Implicit
// selection must never guess between visible live jobs or match a closed one.
func resolveWorkTx(ctx context.Context, tx *sql.Tx, botID, jobID string, origin TurnOrigin) (Job, error) {
	rows, err := tx.QueryContext(ctx, `
		SELECT id, bot_id, title, goal, status, outcome, summary, created_at, updated_at
		FROM pa_jobs WHERE bot_id = ? AND (id = ? OR (? = '' AND status IN ('open', 'waiting')))
	`, botID, jobID, jobID)
	if err != nil {
		return Job{}, err
	}
	defer rows.Close()
	var found Job
	for rows.Next() {
		job, err := scanJob(rows)
		if err != nil {
			return Job{}, err
		}
		stored, has, err := loadOriginTx(ctx, tx, paJobOriginPrefix+job.ID)
		if err != nil {
			return Job{}, err
		}
		if !originVisibleToCaller(stored, has, "dm", origin) {
			if jobID != "" {
				return Job{}, ErrPermissionDenied
			}
			continue
		}
		if found.ID != "" {
			return Job{}, fmt.Errorf("%w: multiple open work items, specify job_id explicitly", ErrConflict)
		}
		found = job
	}
	if err := rows.Err(); err != nil {
		return Job{}, err
	}
	if found.ID == "" {
		return Job{}, ErrNotFound
	}
	return found, nil
}

// RecordWorkProgress records a supervisor note on its own live work item.
// Worker progress remains bound to the worker's assignment and session.
func (e *Engine) RecordWorkProgress(ctx context.Context, botID, jobID, note string, origin TurnOrigin) (string, error) {
	note = strings.TrimSpace(note)
	if note == "" {
		return "", fmt.Errorf("%w: note is required", ErrInvalidArgument)
	}
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	tx, err := e.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	job, err := resolveWorkTx(ctx, tx, botID, strings.TrimSpace(jobID), origin)
	if err != nil {
		return "", err
	}
	if !jobAcceptsWork(job.Status) {
		return "", fmt.Errorf("%w: work item is already %s", ErrConflict, job.Status)
	}
	now := e.nowISO()
	if _, err = tx.ExecContext(ctx, "UPDATE pa_jobs SET updated_at=? WHERE id=? AND bot_id=?", now, job.ID, botID); err != nil {
		return "", err
	}
	if _, err = e.recordEventWithOriginTx(ctx, tx, botID, job.ID, "", "work.progress", string(origin.Scope), map[string]string{"note": note}, origin, now); err != nil {
		return "", err
	}
	if err = tx.Commit(); err != nil {
		return "", err
	}
	e.publishChanged(botID)
	return job.ID, nil
}
