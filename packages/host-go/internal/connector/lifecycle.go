package connector

import (
	"context"
	"database/sql"
	"fmt"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
)

func (s *Service) bindingBounds(req CreateBindingRequest) (*string, error) {
	if req.TTLSeconds != nil && req.ExpiresAt != "" {
		return nil, fmt.Errorf("%w: ttl_seconds and expires_at are mutually exclusive", ErrInvalidArgument)
	}
	if req.MaxEvents != nil && (*req.MaxEvents <= 0 || *req.MaxEvents > 2147483647) {
		return nil, fmt.Errorf("%w: max_events must be between 1 and 2147483647", ErrInvalidArgument)
	}
	var expiry time.Time
	if req.TTLSeconds != nil {
		// Bound the duration before multiplication and keep timestamps in RFC3339's range.
		if *req.TTLSeconds <= 0 || *req.TTLSeconds > int64((3650*24*time.Hour)/time.Second) {
			return nil, fmt.Errorf("%w: ttl_seconds must be positive and at most ten years", ErrInvalidArgument)
		}
		expiry = s.nowUTC().Add(time.Duration(*req.TTLSeconds) * time.Second)
	} else if req.ExpiresAt != "" {
		var err error
		expiry, err = time.Parse(time.RFC3339Nano, req.ExpiresAt)
		if err != nil || !expiry.After(s.nowUTC()) || expiry.UTC().Year() > 9999 {
			return nil, fmt.Errorf("%w: expires_at must be a future RFC3339 timestamp", ErrInvalidArgument)
		}
	}
	if expiry.IsZero() {
		return nil, nil
	}
	value := expiry.UTC().Format(fixedUTCFormat)
	return &value, nil
}

// ExpireBindings is safe across service instances. Ingress also checks expiry at
// reservation time, so the maintenance interval never extends a credential's life.
func (s *Service) ExpireBindings(ctx context.Context) error {
	if err := s.db.EnsurePALifecycleSchema(ctx); err != nil {
		return err
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	tx, err := s.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	now := s.nowUTC().Format(fixedUTCFormat)
	_, err = tx.ExecContext(ctx, `UPDATE pa_connector_lifecycle SET revocation_reason='ttl_expired'
 WHERE expires_at IS NOT NULL AND expires_at <= ? AND revocation_reason=''
 AND EXISTS(SELECT 1 FROM pa_connectors c WHERE c.id=binding_id AND c.revoked_at IS NULL)`, now)
	if err != nil {
		return err
	}

	rows, err := tx.QueryContext(ctx, `UPDATE pa_connectors SET revoked_at=?,updated_at=?
 WHERE revoked_at IS NULL AND id IN (SELECT binding_id FROM pa_connector_lifecycle WHERE revocation_reason='ttl_expired') RETURNING bot_id`, now, now)
	if err != nil {
		return err
	}
	bots := map[string]bool{}
	for rows.Next() {
		var botID string
		if err := rows.Scan(&botID); err != nil {
			rows.Close()
			return err
		}
		bots[botID] = true
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	for botID := range bots {
		s.changed(botID)
	}
	return nil
}

func (s *Service) enrichBinding(ctx context.Context, b *Binding) error {
	var expiry sql.NullString
	var max sql.NullInt64
	err := s.db.Reader().QueryRowContext(ctx, `SELECT expires_at,max_events,accepted_events,revocation_reason FROM pa_connector_lifecycle WHERE binding_id=?`, b.ID).Scan(&expiry, &max, &b.AcceptedEvents, &b.RevocationReason)
	if err == sql.ErrNoRows {
		return nil
	}
	if err != nil {
		return err
	}
	if expiry.Valid {
		b.ExpiresAt = &expiry.String
		at, err := time.Parse(time.RFC3339Nano, expiry.String)
		if err != nil {
			return err
		}
		remaining := int64(maxDuration(at.Sub(s.nowUTC())) / time.Second)
		b.RemainingSeconds = &remaining
	}
	if max.Valid {
		limit := int(max.Int64)
		b.MaxEvents = &limit
		remaining := maxInt(0, limit-b.AcceptedEvents)
		b.RemainingEvents = &remaining
	}
	return nil
}

func maxDuration(d time.Duration) time.Duration {
	if d < 0 {
		return 0
	}
	return d
}
func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

// finalizeAttempt commits the delivery result, actual acceptance time, lifecycle
// count and deadline audit together. A failed CAS rolls back every projection.
func (s *Service) finalizeAttempt(ctx context.Context, auditID, status string) (sql.Result, error) {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	tx, err := s.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `UPDATE pa_connector_event_receipts SET finalized_at=? WHERE (binding_id,event_id) IN (SELECT connector_id,event_id FROM pa_connector_audit WHERE id=? AND status='pending')`, s.nowUTC().Format(fixedUTCFormat), auditID); err != nil {
		return nil, err
	}
	result, err := tx.ExecContext(ctx, `UPDATE pa_connector_audit SET status=? WHERE id=? AND status='pending'`, status, auditID)
	if err != nil {
		return nil, err
	}
	if n, err := result.RowsAffected(); err != nil || n != 1 {
		return nil, fmt.Errorf("%w: connector attempt finalization changed %d rows", ErrConflict, n)
	}
	return result, tx.Commit()
}

// deadlineCancelled tells open pages to read the bot again when this event took
// a deadline of it back: that is in the bot's tasks and timers, where nobody
// hears of a connector.
func (s *Service) deadlineCancelled(ctx context.Context, b Binding, eventID string) {
	if s.bus == nil {
		return
	}
	var cancelled bool
	if err := s.db.Reader().QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM pa_deadline_connector_links WHERE binding_id=? AND cancelled_by_event_id=?)`, b.ID, eventID).Scan(&cancelled); err != nil || !cancelled {
		return
	}
	s.bus.Publish(bus.Event{
		Topic:     "pa:changed",
		Payload:   map[string]any{"type": "pa:changed", "bot_id": b.BotID},
		Timestamp: s.nowUTC(),
	})
}
