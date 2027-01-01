package pa

import (
	"context"
	"errors"
	"fmt"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/schedule"
	"regexp"
)

var deadlineEventKind = regexp.MustCompile(`^[a-z][a-z0-9_.-]{0,63}$`)

func (e *Engine) validateDeadlineBinding(ctx context.Context, botID, bindingID, eventKind string) error {
	if eventKind != "" && !deadlineEventKind.MatchString(eventKind) {
		return fmt.Errorf("%w: invalid cancel_on_event_kind", ErrInvalidArgument)
	}
	var valid bool
	if err := e.db.Reader().QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM pa_connectors WHERE id=? AND bot_id=? AND revoked_at IS NULL)`, bindingID, botID).Scan(&valid); err != nil {
		return err
	}
	if !valid {
		return fmt.Errorf("%w: connector binding must be live and belong to the same bot", ErrPermissionDenied)
	}
	return nil
}

// Preserve PA error codes when the scheduler's transactional recheck wins a
// race with expiry or revocation after the initial PA ownership check.
func connectorDeadlineError(err error) error {
	if errors.Is(err, schedule.ErrPermissionDenied) {
		return fmt.Errorf("%w: %v", ErrPermissionDenied, err)
	}
	if errors.Is(err, schedule.ErrInvalidArgument) {
		return fmt.Errorf("%w: %v", ErrInvalidArgument, err)
	}
	return err
}
