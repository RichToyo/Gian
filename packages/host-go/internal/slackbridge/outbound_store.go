package slackbridge

import (
	"database/sql"
	"encoding/json"
	"errors"
	"strconv"
	"time"

	c "github.com/RichToyo/Gian-IM/pkg/contract"
)

// outboundSchema holds the local events that still have to reach Slack, in
// event order. A row is written together with the event position and removed
// once Slack has the event, so neither a failure nor a restart can lose it.
// Rows name a message, they never contain its text. Earlier versions ignore
// the table.
const outboundSchema = `
CREATE TABLE IF NOT EXISTS outbound_events (
	seq INTEGER PRIMARY KEY,
	gian_conv_id TEXT NOT NULL,
	gian_msg_id TEXT NOT NULL DEFAULT '',
	event_type TEXT NOT NULL,
	payload TEXT NOT NULL DEFAULT '',
	event_at INTEGER NOT NULL,
	tries INTEGER NOT NULL DEFAULT 0,
	attempts INTEGER NOT NULL DEFAULT 0,
	next_try_at INTEGER NOT NULL DEFAULT 0,
	waiting_for TEXT NOT NULL DEFAULT '',
	send_state TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS outbound_events_conversation
	ON outbound_events(gian_conv_id, seq);
`

const (
	// syncKeyOutboundFrom is the newest event at the first start with the
	// outbound table. Messages up to it are never posted to Slack.
	syncKeyOutboundFrom = "outbound_from_seq"
	// syncKeyUndelivered is the last message that Slack never got.
	syncKeyUndelivered = "outbound_undelivered"
)

// sendState is what an event's attempts have done so far.
type sendState struct {
	// Message is being delivered: the event's own message, or its thread root
	// if Slack doesn't have that yet.
	Message string `json:"message,omitempty"`
	Channel string `json:"channel,omitempty"`
	Thread  string `json:"thread,omitempty"`
	// Unclear is set before a request that posts something, and cleared by a
	// definite answer. Part, Kind, Text and Files describe that request.
	Unclear bool     `json:"unclear,omitempty"`
	Part    string   `json:"part,omitempty"`
	Kind    string   `json:"kind,omitempty"`
	Text    string   `json:"text,omitempty"`
	Files   []string `json:"files,omitempty"`
	Since   int64    `json:"since,omitempty"`
	Until   int64    `json:"until,omitempty"`
	Blind   int      `json:"blind,omitempty"`
	// Done lists the parts of Message that Slack has.
	Done []string `json:"done,omitempty"`
}

type outboundEvent struct {
	Seq            int64
	ConversationID string
	MessageID      string
	Type           c.EventType
	Payload        string
	At             time.Time
	Tries          int // failed tries in a row, for the waiting time
	Attempts       int // tries that count against the limit
	NextTry        time.Time
	WaitingFor     string
	State          sendState
}

const outboundColumns = `seq, gian_conv_id, gian_msg_id, event_type, payload, event_at, tries, attempts, next_try_at, waiting_for, send_state`

func scanOutbound(row interface{ Scan(...any) error }) (outboundEvent, bool, error) {
	var e outboundEvent
	var at, next int64
	var state string
	err := row.Scan(&e.Seq, &e.ConversationID, &e.MessageID, &e.Type, &e.Payload, &at, &e.Tries, &e.Attempts, &next, &e.WaitingFor, &state)
	if errors.Is(err, sql.ErrNoRows) {
		return outboundEvent{}, false, nil
	}
	if err != nil {
		return outboundEvent{}, false, err
	}
	e.At = time.UnixMilli(at)
	if next > 0 {
		e.NextTry = time.UnixMilli(next)
	}
	if state != "" {
		if err := json.Unmarshal([]byte(state), &e.State); err != nil {
			return outboundEvent{}, false, err
		}
	}
	return e, true, nil
}

// QueueOutbound stores events and moves the event position in one transaction.
func (s *Store) QueueOutbound(events []outboundEvent, position int64) error {
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	for _, e := range events {
		if _, err := tx.Exec(`INSERT OR IGNORE INTO outbound_events (seq, gian_conv_id, gian_msg_id, event_type, payload, event_at)
			VALUES (?, ?, ?, ?, ?, ?)`, e.Seq, e.ConversationID, e.MessageID, string(e.Type), e.Payload, e.At.UnixMilli()); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(`INSERT INTO sync_state (key, value) VALUES (?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value`, SyncKeyLastEventSeq, strconv.FormatInt(position, 10)); err != nil {
		return err
	}
	return tx.Commit()
}

// NextOutbound returns the oldest event of a conversation that Slack doesn't have yet.
func (s *Store) NextOutbound(conversationID string) (outboundEvent, bool, error) {
	return scanOutbound(s.db.QueryRow(`SELECT `+outboundColumns+` FROM outbound_events WHERE gian_conv_id = ? ORDER BY seq LIMIT 1`, conversationID))
}

// OutboundConversations lists the conversations with waiting events.
func (s *Store) OutboundConversations() ([]string, error) {
	rows, err := s.db.Query(`SELECT gian_conv_id FROM outbound_events GROUP BY gian_conv_id ORDER BY MIN(seq)`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// SaveOutbound stores the result of an attempt that didn't finish the event.
func (s *Store) SaveOutbound(e outboundEvent) error {
	state, err := json.Marshal(e.State)
	if err != nil {
		return err
	}
	var next int64
	if !e.NextTry.IsZero() {
		// Do not shorten Retry-After when storing a sub-millisecond deadline.
		next = e.NextTry.Add(time.Millisecond - time.Nanosecond).UnixMilli()
	}
	_, err = s.db.Exec(`UPDATE outbound_events SET event_type = ?, tries = ?, attempts = ?, next_try_at = ?, waiting_for = ?, send_state = ? WHERE seq = ?`,
		string(e.Type), e.Tries, e.Attempts, next, e.WaitingFor, string(state), e.Seq)
	return err
}

// DeleteOutbound removes an event that is finished.
func (s *Store) DeleteOutbound(seq int64) error {
	_, err := s.db.Exec(`DELETE FROM outbound_events WHERE seq = ?`, seq)
	return err
}

// ExpediteOutbound ends the waiting time of events that wait for this reason,
// or, with a conversation, of that conversation's events. The time that Slack
// asked for with a rate limit always runs out first.
func (s *Store) ExpediteOutbound(conversationID, waitingFor string) error {
	_, err := s.db.Exec(`UPDATE outbound_events SET next_try_at = 0 WHERE (gian_conv_id = ? AND waiting_for != ?) OR (? != '' AND waiting_for = ?)`,
		conversationID, verdictLimited.String(), waitingFor, waitingFor)
	return err
}

// UnclearOutbound returns the event whose last request to this Slack channel
// has no known result. Events of a channel are sent one after the other, so
// there is at most one.
func (s *Store) UnclearOutbound(slackChannelID string) (outboundEvent, bool, error) {
	conversationID, ok, err := s.GianConvForSlack(slackChannelID)
	if err != nil || !ok {
		return outboundEvent{}, false, err
	}
	e, ok, err := s.NextOutbound(conversationID)
	if err != nil || !ok || !e.State.Unclear || e.State.Channel != slackChannelID {
		return outboundEvent{}, false, err
	}
	return e, true, nil
}

// PendingShare returns the file whose Slack message is still unknown for a
// message that was sent as a file.
func (s *Store) PendingShare(gianMsgID, slackChannelID string) (string, error) {
	var file string
	err := s.db.QueryRow(`SELECT substr(slack_ts, ?) FROM message_map WHERE gian_msg_id = ? AND slack_channel_id = ? AND slack_ts LIKE ?`,
		len(pendingFilePrefix)+1, gianMsgID, slackChannelID, pendingFilePrefix+"%").Scan(&file)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return file, err
}

// undelivered is the record of the last message that Slack never got. Replies
// says where such messages were written. Earlier versions read and write only
// the first two fields: what they clear or report replaces the whole record.
type undelivered struct {
	At      int64              `json:"at"`
	Code    string             `json:"code"`
	Replies []undeliveredReply `json:"replies,omitempty"`
}

// undeliveredReply counts the lost messages of one conversation. It holds IDs
// and a reason, never text.
type undeliveredReply struct {
	ConversationID string `json:"conversation_id"`
	At             int64  `json:"at"`
	Reason         string `json:"reason"`
	Count          int    `json:"count"`
}

func (s *Store) loadUndelivered() (undelivered, error) {
	var out undelivered
	raw, ok, err := s.GetSyncState(syncKeyUndelivered)
	if err != nil || !ok || raw == "" {
		return out, err
	}
	return out, json.Unmarshal([]byte(raw), &out)
}

func (s *Store) saveUndelivered(u undelivered) error {
	raw, err := json.Marshal(u)
	if err != nil {
		return err
	}
	return s.SetSyncState(syncKeyUndelivered, string(raw))
}
