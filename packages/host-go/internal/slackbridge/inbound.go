package slackbridge

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"time"
)

// The inbox lives in slack-bridge.db, not the Host or IM migration chain.
// NULL payloads are receipts: retain only a bounded replay window, never
// evict an unprocessed event to make room for another one.
const inboundSchema = `
CREATE TABLE IF NOT EXISTS inbound_events (
	seq INTEGER PRIMARY KEY,
	event_id TEXT NOT NULL UNIQUE,
	channel TEXT NOT NULL,
	admitted INTEGER NOT NULL,
	payload BLOB
);
CREATE INDEX IF NOT EXISTS inbound_pending ON inbound_events(channel, seq) WHERE payload IS NOT NULL;
CREATE TRIGGER IF NOT EXISTS limit_inbound BEFORE INSERT ON inbound_events
WHEN (SELECT count(*) FROM inbound_events WHERE payload IS NOT NULL) >= 4096
 AND NOT EXISTS(SELECT 1 FROM inbound_events WHERE event_id=NEW.event_id)
BEGIN
	SELECT RAISE(ABORT, 'Slack inbox full');
END;
CREATE TRIGGER IF NOT EXISTS trim_inbound AFTER UPDATE OF payload ON inbound_events
WHEN NEW.payload IS NULL
BEGIN
	DELETE FROM inbound_events WHERE seq <= NEW.seq - 4096 AND payload IS NULL;
END;
`

// Keep the original IM idempotency key across a crash between SendMessage
// and PutMessageMap, even if the message ages into the silent history class.
func (s *Store) pinInboundID(ctx context.Context, channel, ts, id string) (string, error) {
	var pinned string
	err := s.db.QueryRowContext(ctx, `INSERT INTO sync_state(key,value) VALUES(?,?)
		ON CONFLICT(key) DO UPDATE SET value=sync_state.value RETURNING value`,
		"inbound-id:"+channel+":"+ts, id).Scan(&pinned)
	return pinned, err
}

// Admission commits before ACK. Store only decoded event fields, never the
// Slack envelope or its credentials. A redelivery may have a new envelope ID.
func (s *Store) admitInbound(ctx context.Context, eventID string, ev SlackEvent) error {
	data, err := json.Marshal(ev)
	if err != nil {
		return err
	}
	if eventID == "" {
		sum := sha256.Sum256(data)
		eventID = "hash:" + hex.EncodeToString(sum[:])
	}
	_, err = s.db.ExecContext(ctx, `INSERT INTO inbound_events(event_id, channel, admitted, payload)
		VALUES(?,?,?,?) ON CONFLICT(event_id) DO NOTHING`, eventID, ev.lane(), time.Now().Unix(), data)
	return err
}

// Keep accepting frames during a reconnect scan, but let history fill the
// gap before draining live events. A connection arriving mid-scan requires
// another pass, even if multiple requests coalesce on syncCh.
func (m *Manager) requestCatchUp() {
	m.workspace.Lock()
	m.workspace.catchUp++
	m.workspace.solo = soloVerification{}
	m.workspace.soloRequest++
	m.workspace.Unlock()
	m.requestSync()
}

func (m *Manager) receiveInbound(ctx context.Context, ev SlackEvent) {
	if err := m.drainInbound(ctx, ev.lane()); err != nil && ctx.Err() == nil {
		m.logger.Warn("slackbridge inbound pending", "channel", ev.lane(), "error", SanitizeError(err))
		m.requestSync()
	}
}

func (m *Manager) replayInbound(ctx context.Context) error {
	rows, err := m.store.db.QueryContext(ctx, `SELECT DISTINCT channel FROM inbound_events WHERE payload IS NOT NULL`)
	if err != nil {
		return err
	}
	var channels []string
	for rows.Next() {
		var channel string
		if err := rows.Scan(&channel); err != nil {
			rows.Close()
			return err
		}
		channels = append(channels, channel)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	var failures []error
	for _, channel := range channels {
		if err := m.drainInbound(ctx, channel); err != nil {
			failures = append(failures, err)
		}
	}
	return errors.Join(failures...)
}

// Serialize the primary and per-app sockets with recovery. Stop at the
// first error so an edit cannot overtake its failed create.
func (m *Manager) drainInbound(ctx context.Context, channel string) error {
	lane := m.channelLock("inbound:" + channel)
	lane.Lock()
	defer lane.Unlock()
	for {
		m.workspace.RLock()
		wait := m.workspace.catchUp != m.workspace.reconciled
		m.workspace.RUnlock()
		if wait {
			return nil
		}
		var seq, admitted int64
		var data []byte
		err := m.store.db.QueryRowContext(ctx, `SELECT seq, admitted, payload FROM inbound_events
			WHERE channel=? AND payload IS NOT NULL ORDER BY seq LIMIT 1`, channel).Scan(&seq, &admitted, &data)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		var ev SlackEvent
		if err := json.Unmarshal(data, &ev); err != nil {
			return err
		}
		ev.history = time.Since(time.Unix(admitted, 0)) > 5*time.Minute
		if err := m.handleSlackEvent(ctx, ev); err != nil {
			return err
		}
		if _, err := m.store.db.ExecContext(ctx, "UPDATE inbound_events SET payload=NULL WHERE seq=?", seq); err != nil {
			return err
		}
	}
}
