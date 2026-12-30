// Package imwake stores which assistant still has to get which messenger message, and which of
// these messages still wait for the assistant's answer. The messenger has a database of its own,
// so the two can't be written together: every step is recorded before it is taken, and a start
// looks at what really happened.
package imwake

import (
	"context"
	"database/sql"
	"errors"
	"regexp"
	"strings"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

const (
	Open     = "open"
	Accepted = "accepted"
	Done     = "done"
	Failed   = "failed"
	Missed   = "missed"
)

// MaxAttempts is how often Gian hands over a message, or starts reading at it, before it gives up.
// Only a Gian that stopped in the middle tries again, so this ends a message that crashes it.
const MaxAttempts = 3

// interrupted is the error of a turn that a start of Gian found still running.
const interrupted = "host restarted while turn was running"

const (
	keepFinished = 30 * 24 * time.Hour
	timeLayout   = "2006-01-02T15:04:05.000000000Z07:00" // sorts as text
)

// Wake is one message for one assistant.
type Wake struct {
	Key            string // the same for a message that was sent offline and got its ID later
	BotID          string
	MessageID      string
	ConversationID string
	RootID         string
	MemberID       string
	Remote         bool
	SentAt         time.Time
	State          string
	Attempts       int
	DeliveryID     string
	Posted         bool // the assistant answered in the conversation itself
}

type Store struct{ db *sqlite.DB }

func New(db *sqlite.DB) *Store { return &Store{db: db} }

func (s *Store) exec(ctx context.Context, query string, args ...any) error {
	_, err := s.db.Writer().ExecContext(context.WithoutCancel(ctx), query, args...)
	return err
}

func now() string { return time.Now().UTC().Format(timeLayout) }

// Add stores w unless it is there already, and reports whether the assistant still has to get it.
func (s *Store) Add(ctx context.Context, w Wake) (bool, error) {
	at := now()
	if err := s.exec(ctx, `
		INSERT INTO im_wakes (message_key, bot_id, message_id, conversation_id, root_id, member_id, remote, sent_at, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
	`, w.Key, w.BotID, w.MessageID, w.ConversationID, w.RootID, w.MemberID, w.Remote, w.SentAt.UTC().Format(timeLayout), at, at); err != nil {
		return false, err
	}
	var state string
	err := s.db.Reader().QueryRowContext(ctx, `SELECT state FROM im_wakes WHERE message_key = ? AND bot_id = ?`, w.Key, w.BotID).Scan(&state)
	return state == Open, err
}

// Attempt records that the assistant is about to get the message as deliveryID. It reports false
// when the message is finished, or was tried too often.
func (s *Store) Attempt(ctx context.Context, w Wake, deliveryID string) (bool, error) {
	res, err := s.db.Writer().ExecContext(ctx, `
		UPDATE im_wakes SET attempts = attempts + 1, delivery_id = ?, message_id = ?, updated_at = ?
		WHERE message_key = ? AND bot_id = ? AND state = 'open' AND attempts < ?
	`, deliveryID, w.MessageID, now(), w.Key, w.BotID, MaxAttempts)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n > 0, err
}

// Again opens a message once more because the owner asked for it.
func (s *Store) Again(ctx context.Context, w Wake) error {
	if _, err := s.Add(ctx, w); err != nil {
		return err
	}
	return s.exec(ctx, `
		UPDATE im_wakes SET state = 'open', attempts = 0, delivery_id = '', posted = 0, updated_at = ? WHERE message_key = ? AND bot_id = ?
	`, now(), w.Key, w.BotID)
}

func (s *Store) Accept(ctx context.Context, deliveryID string) error {
	return s.exec(ctx, `UPDATE im_wakes SET state = 'accepted', updated_at = ? WHERE delivery_id = ? AND state = 'open'`, now(), deliveryID)
}

// Finish closes the message that went out as deliveryID.
func (s *Store) Finish(ctx context.Context, deliveryID, state string) error {
	if deliveryID == "" {
		return nil
	}
	return s.exec(ctx, `
		UPDATE im_wakes SET state = ?, updated_at = ? WHERE delivery_id = ? AND state IN ('open', 'accepted')
	`, state, now(), deliveryID)
}

// GiveUp closes a message that the assistant didn't get.
func (s *Store) GiveUp(ctx context.Context, w Wake, state string) error {
	return s.exec(ctx, `
		UPDATE im_wakes SET state = ?, updated_at = ? WHERE message_key = ? AND bot_id = ? AND state = 'open'
	`, state, now(), w.Key, w.BotID)
}

func (s *Store) MarkPosted(ctx context.Context, deliveryID string) error {
	return s.exec(ctx, `UPDATE im_wakes SET posted = 1 WHERE delivery_id = ? AND delivery_id <> ''`, deliveryID)
}

// ForgetPosted takes MarkPosted back: what the assistant wrote was no answer to this message.
func (s *Store) ForgetPosted(ctx context.Context, deliveryID string) error {
	return s.exec(ctx, `UPDATE im_wakes SET posted = 0 WHERE delivery_id = ? AND delivery_id <> ''`, deliveryID)
}

// List returns the messages in a state, oldest first.
func (s *Store) List(ctx context.Context, state string) ([]Wake, error) {
	rows, err := s.db.Reader().QueryContext(ctx, `
		SELECT message_key, bot_id, message_id, conversation_id, root_id, member_id, remote, sent_at, state, attempts, delivery_id, posted
		FROM im_wakes WHERE state = ? ORDER BY created_at, rowid
	`, state)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Wake
	for rows.Next() {
		var w Wake
		var sent string
		if err := rows.Scan(&w.Key, &w.BotID, &w.MessageID, &w.ConversationID, &w.RootID, &w.MemberID, &w.Remote, &sent,
			&w.State, &w.Attempts, &w.DeliveryID, &w.Posted); err != nil {
			return nil, err
		}
		w.SentAt, _ = time.Parse(time.RFC3339Nano, sent)
		out = append(out, w)
	}
	return out, rows.Err()
}

// ReopenHeld takes up the messages again that are still kept for a paused assistant. An older version
// closes them when it starts, although the assistant answers them later.
func (s *Store) ReopenHeld(ctx context.Context) error {
	return s.exec(ctx, `
		UPDATE im_wakes SET state = 'accepted', updated_at = ? WHERE state = 'done' AND delivery_id IN (
			SELECT json_extract(payload_json, '$.delivery_id') FROM pa_events WHERE kind = 'bot.message'
			AND json_extract(CASE WHEN json_valid(payload_json) THEN payload_json END, '$.delivery_state') IN ('held_paused', 'held_retry'))
		AND delivery_id <> '' AND NOT EXISTS (SELECT 1 FROM tool_deliveries d WHERE d.id = delivery_id AND d.state <> 'pre_dispatch_failed')
	`, now())
}

// Prune forgets finished messages after a month. The read position keeps them from coming back.
func (s *Store) Prune(ctx context.Context) error {
	return s.exec(ctx, `DELETE FROM im_wakes WHERE state NOT IN ('open', 'accepted') AND updated_at < ?`,
		time.Now().Add(-keepFinished).UTC().Format(timeLayout))
}

// Progress is what became of a delivery.
type Progress struct {
	Sent    bool // the assistant's session or its queue got it, or may have got it
	Waiting bool // it is in the queue
	Held    bool // the assistant was paused, and the engine keeps it for later
	Primary bool // it started the turn; false when it was added to a running one
	Began   bool // the same, asked of all its deliveries: a queued message has one more after a restart

	TurnID, SessionID, Status, Err string
	Interrupted                    bool // the turn ended because Gian did
	Started, Ended                 time.Time
}

func (s *Store) Progress(ctx context.Context, w Wake) (Progress, error) {
	var p Progress
	if w.DeliveryID == "" {
		return p, nil
	}
	// A queued message gets a new delivery with every start, all with the same queue_id. The one it was
	// queued with has a snapshot. It takes over the turn as well, but it never is what started it.
	rows, err := s.db.Reader().QueryContext(ctx, `
		SELECT d.state, COALESCE(d.turn_id, ''),
			EXISTS (SELECT 1 FROM queue_entries q WHERE q.id = d.queue_id),
			d.rowid = (SELECT MIN(f.rowid) FROM tool_deliveries f
				WHERE f.turn_id = d.turn_id AND (f.queue_id IS NULL OR f.config_snapshot_json IS NULL))
		FROM tool_deliveries d
		WHERE d.id = ? OR d.queue_id = (SELECT queue_id FROM tool_deliveries WHERE id = ?)
		ORDER BY d.rowid
	`, w.DeliveryID, w.DeliveryID)
	if err != nil {
		return p, err
	}
	defer rows.Close()
	for rows.Next() {
		var state, turnID string
		var waiting bool
		var first sql.NullBool
		if err := rows.Scan(&state, &turnID, &waiting, &first); err != nil {
			return p, err
		}
		p.Waiting = p.Waiting || waiting
		if state == "pre_dispatch_failed" {
			continue // it surely didn't arrive
		}
		p.Sent = true
		if turnID != "" {
			p.Began = first.Bool || p.Began && p.TurnID == turnID
			p.TurnID, p.Primary = turnID, first.Bool
		}
	}
	if err := rows.Err(); err != nil {
		return p, err
	}
	if p.Waiting || p.TurnID == "" {
		p.TurnID = ""
		if !p.Sent { // an assistant that is paused keeps the message in its own list
			err = s.db.Reader().QueryRowContext(ctx, `
				SELECT COUNT(*) > 0, COALESCE(MAX(json_extract(payload_json, '$.delivery_state') IN ('held_paused', 'held_retry', 'sending')), 0)
				FROM pa_events WHERE bot_id = ? AND kind = 'bot.message' AND json_extract(payload_json, '$.delivery_id') = ?
			`, w.BotID, w.DeliveryID).Scan(&p.Sent, &p.Held)
		}
		return p, err
	}
	var started, ended string
	err = s.db.Reader().QueryRowContext(ctx, `
		SELECT session_id, status, started_at, COALESCE(completed_at, ''),
			COALESCE(json_extract(CASE WHEN json_valid(error_json) THEN error_json END, '$.message'), '')
		FROM turns WHERE id = ?
	`, p.TurnID).Scan(&p.SessionID, &p.Status, &started, &ended, &p.Err)
	if errors.Is(err, sql.ErrNoRows) {
		p.TurnID = ""
		return p, nil
	}
	p.Interrupted = p.Err == interrupted
	p.Started, p.Ended = parseTime(started), parseTime(ended)
	return p, err
}

func parseTime(s string) time.Time {
	for _, layout := range []string{time.RFC3339Nano, time.DateTime} {
		if t, err := time.Parse(layout, s); err == nil {
			return t
		}
	}
	return time.Time{}
}

// Every message Gian hands to an assistant names itself this way, in every version so far.
var messageID = regexp.MustCompile(`msg_id="([^"]+)"`)

// HandledSince returns the messages that assistants got since a time, from whichever version of
// Gian: an older one hands over messages without knowing im_wakes.
func (s *Store) HandledSince(ctx context.Context, since time.Time) (func(botID, messageID string) bool, error) {
	rows, err := s.db.Reader().QueryContext(ctx, `
		SELECT bot_id, COALESCE(json_extract(payload_json, '$.text'), '') FROM pa_events WHERE kind = 'bot.message' AND created_at >= ?
	`, since.Add(-time.Minute).UTC().Format("2006-01-02T15:04:05"))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	got := map[[2]string]bool{}
	for rows.Next() {
		var botID, text string
		if err := rows.Scan(&botID, &text); err != nil {
			return nil, err
		}
		for _, m := range messageID.FindAllStringSubmatch(text, -1) {
			got[[2]string{botID, m[1]}] = true
		}
	}
	return func(botID, messageID string) bool { return got[[2]string{botID, strings.TrimSpace(messageID)}] }, rows.Err()
}

// Position is how far a list of messages was read.
type Position struct {
	Seq   int64
	At    time.Time
	Stuck bool // the last starts all ended at the next message
}

// StartReading returns where to go on, or false when nothing was read yet.
func (s *Store) StartReading(ctx context.Context, source string) (Position, bool, error) {
	var p Position
	var starts int
	var at string
	err := s.db.Writer().QueryRowContext(ctx, `
		UPDATE im_read_positions SET starts = starts + 1 WHERE source = ? RETURNING seq, starts, updated_at
	`, source).Scan(&p.Seq, &starts, &at)
	if errors.Is(err, sql.ErrNoRows) {
		return p, false, nil
	}
	p.At, p.Stuck = parseTime(at), starts > MaxAttempts
	return p, err == nil, err
}

func (s *Store) SetPosition(ctx context.Context, source string, seq int64) error {
	return s.exec(ctx, `
		INSERT INTO im_read_positions (source, seq, starts, updated_at) VALUES (?, ?, 0, ?)
		ON CONFLICT (source) DO UPDATE SET seq = excluded.seq, starts = 0, updated_at = excluded.updated_at
	`, source, seq, now())
}
