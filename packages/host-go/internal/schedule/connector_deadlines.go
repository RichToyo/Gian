package schedule

import (
	"context"
	"database/sql"
	"fmt"
	"regexp"
)

var connectorEventKind = regexp.MustCompile(`^[a-z][a-z0-9_.-]{0,63}$`)

// ScheduleConnectorDeadline stores the cancellation link in the schedule's own
// creation transaction. An event cannot slip between creation and registration.
func (e *Engine) ScheduleConnectorDeadline(ctx context.Context, botID, controlSessionID, dueAt, note, assignmentID, jobID, bindingID, eventKind string) (string, string, error) {
	if bindingID == "" || (eventKind != "" && !connectorEventKind.MatchString(eventKind)) {
		return "", "", fmt.Errorf("%w: invalid connector deadline binding or event kind", ErrInvalidArgument)
	}
	if err := e.db.EnsurePALifecycleSchema(ctx); err != nil {
		return "", "", err
	}
	return e.scheduleDeadline(ctx, botID, controlSessionID, dueAt, note, assignmentID, jobID, bindingID, eventKind)
}

func bindConnectorDeadlineTx(ctx context.Context, tx *sql.Tx, timerID, botID, jobID, assignmentID, bindingID, eventKind, now string) error {
	if bindingID == "" {
		return nil
	}
	var valid bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM pa_connectors c LEFT JOIN pa_connector_lifecycle l ON l.binding_id=c.id
 WHERE c.id=? AND c.bot_id=? AND c.revoked_at IS NULL AND (l.expires_at IS NULL OR julianday(l.expires_at)>julianday(?))
 AND (l.max_events IS NULL OR l.accepted_events<l.max_events))`, bindingID, botID, now).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return fmt.Errorf("%w: connector binding must be live and belong to the same bot", ErrPermissionDenied)
	}
	_, err := tx.ExecContext(ctx, `INSERT INTO pa_deadline_connector_links(timer_id,binding_id,bot_id,job_id,assignment_id,event_kind) VALUES(?,?,?,NULLIF(?,''),NULLIF(?,''),?)`, timerID, bindingID, botID, jobID, assignmentID, eventKind)
	return err
}
