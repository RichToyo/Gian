package pa

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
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

func (e *Engine) cancelOpenJob(ctx context.Context, jobID string) (Job, []string, error) {
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	tx, err := e.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return Job{}, nil, err
	}
	defer tx.Rollback()
	now := e.nowISO()
	job, err := scanJob(tx.QueryRowContext(ctx, `
		UPDATE pa_jobs SET status = 'cancelled', outcome = 'cancelled', updated_at = ?
		WHERE id = ? AND status IN ('open', 'waiting')
		RETURNING id, bot_id, title, goal, status, outcome, summary, created_at, updated_at
	`, now, jobID))
	if errors.Is(err, sql.ErrNoRows) {
		var status string
		if err := tx.QueryRowContext(ctx, "SELECT status FROM pa_jobs WHERE id=?", jobID).Scan(&status); errors.Is(err, sql.ErrNoRows) {
			return Job{}, nil, ErrNotFound
		} else if err != nil {
			return Job{}, nil, err
		}
		return Job{}, nil, fmt.Errorf("%w: cannot cancel work item in state %s", ErrConflict, status)
	}
	if err != nil {
		return Job{}, nil, err
	}
	if _, err := e.recordEventWithOriginTx(ctx, tx, job.BotID, job.ID, "", "work.cancelled", "dm", map[string]any{"job_id": jobID}, TurnOrigin{Scope: SearchScopeDM}, now); err != nil {
		return Job{}, nil, err
	}
	ids, err := closeJobPendingTx(ctx, tx, job.BotID, jobID, now)
	if err != nil {
		return Job{}, nil, err
	}
	return job, ids, tx.Commit()
}
