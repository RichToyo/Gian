package pa

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
)

// Only the live driver owns a proxy that can be detached. Keep workspace
// moves available through the decorator; never wrap SQLite's test driver.
type liveDriver interface {
	SessionDriver
	workspaceMover
	RenewIdleBotSession(context.Context, session.PARenewal) error
}

type renewingDriver struct {
	liveDriver
	engine *Engine
}

func (e *Engine) enableNativeRenewal(ctx context.Context) {
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	driver, ok := e.sessions.(liveDriver)
	if !ok {
		return
	}
	if _, enabled := driver.(*renewingDriver); enabled {
		return
	}
	if err := e.ensureSeedReceipts(ctx); err != nil {
		// A renewal failure must not prevent Worker recovery.
		slog.Warn("PA native renewal unavailable", "error", err)
		return
	}
	e.sessions = &renewingDriver{driver, e}
}

func (d *renewingDriver) SendMessage(ctx context.Context, req SendMessageRequest) (DeliveryResult, error) {
	// Schedules (including deadlines) run on the current native session.
	// The next ordinary delivery will check again, even after a restart.
	if req.Origin != nil && req.TriggerKind != "schedule" && req.TriggerKind != "deadline" && req.DisplayOrigin["kind"] != "automation" {
		candidate, err := d.engine.renewalCandidate(ctx, req)
		if err != nil {
			return DeliveryResult{}, err
		}
		if candidate.Reason != "" {
			if err := d.RenewIdleBotSession(ctx, candidate); err != nil {
				return DeliveryResult{}, err
			}
		}
	}
	return d.liveDriver.SendMessage(ctx, req)
}

// Read without taking the writer on every delivery. The manager rechecks
// the exact native ID, last turn and idle conditions under its dispatch lock.
func (e *Engine) renewalCandidate(ctx context.Context, req SendMessageRequest) (session.PARenewal, error) {
	c := session.PARenewal{SessionID: req.SessionID, DeliveryID: req.DeliveryID}
	var seeded, raw string
	err := e.db.Reader().QueryRowContext(ctx, `
		SELECT b.id,s.native_session_id,t.id,r.seeded_at,COALESCE((
		 SELECT ev.data FROM turns u JOIN events ev ON ev.turn_id=u.id
		 WHERE u.session_id=s.id AND ev.type='usage.updated'
		   AND u.turn_number>=CAST(r.seed_key AS INTEGER)
		   AND (r.seed_key<>'' OR unixepoch(u.completed_at)>=unixepoch(r.seeded_at))
		 ORDER BY u.turn_number DESC,ev.sequence DESC LIMIT 1
		),'{}')
		FROM sessions s JOIN pa_bots b ON b.session_id=s.id
		JOIN pa_native_seed_receipts r ON r.session_id=s.id AND r.native_id=s.native_session_id AND r.bot_id=b.id
		JOIN turns t ON t.session_id=s.id AND t.turn_number=(SELECT MAX(turn_number) FROM turns WHERE session_id=s.id)
		WHERE s.id=? AND s.status IN ('idle','done') AND b.deleted_at IS NULL AND b.paused=0
		  AND t.status='completed' AND t.turn_number>=CAST(r.seed_key AS INTEGER)
		  AND (r.seed_key<>'' OR unixepoch(t.completed_at)>=unixepoch(r.seeded_at))
		`, req.SessionID).Scan(&c.BotID, &c.NativeID, &c.TurnID, &seeded, &raw)
	if errors.Is(err, sql.ErrNoRows) {
		return session.PARenewal{}, nil
	}
	if err != nil {
		return session.PARenewal{}, err
	}
	var usage proxy.UsageUpdatedData
	if json.Unmarshal([]byte(raw), &usage) == nil && contextFull(usage.Context) {
		c.Reason = "context"
	} else if start, err := time.Parse(time.RFC3339Nano, seeded); err == nil {
		now := e.clock()
		if start.In(now.Location()).Format(time.DateOnly) < now.Format(time.DateOnly) {
			c.Reason = "daily"
		}
	}
	return c, nil
}

func contextFull(info *proxy.UsageContextInfo) bool {
	if info == nil {
		return false
	}
	if info.Window == nil || *info.Window <= 0 {
		return info.Used >= 150_000
	}
	// ceil(3 * window / 5), without multiplying a possibly large window.
	w := *info.Window
	return info.Used >= 3*(w/5)+(3*(w%5)+4)/5
}
