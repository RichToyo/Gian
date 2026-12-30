package parequest

import (
	"database/sql"
	"errors"
	"time"
)

// delivery is what the session manager recorded about a hand-over. It decides what really happened:
// the return value of the call doesn't survive a restart, and SendMessage returns the stored state
// without an error when it is called twice.
type delivery struct {
	found     bool
	state     string
	sessionID string
	turnID    string
	queueID   string // it went through the session's queue
	waiting   bool   // it is still in the queue
	setAside  string // why the queue doesn't send it by itself any more
}

// delivery reads a hand-over by its ID. A message from the queue gets a new record with every try;
// the claim of the queue names it until its result is copied to the first one.
func (t *tx) delivery(id string) (d delivery, err error) {
	if id == "" {
		return d, nil
	}
	const query = `SELECT o.session_id, o.state, COALESCE(o.turn_id, ''), COALESCE(o.queue_id, ''), q.id IS NOT NULL, COALESCE(h.reason, ''),
			COALESCE(a.state, ''), COALESCE(a.turn_id, '')
		FROM tool_deliveries o
		LEFT JOIN queue_entries q ON q.id = o.queue_id
		LEFT JOIN queue_entry_holds h ON h.queue_id = o.queue_id
		LEFT JOIN queue_entry_claims c ON c.queue_id = o.queue_id
		LEFT JOIN tool_deliveries a ON a.id = c.delivery_id
		WHERE o.id = ?`
	if t.trace != nil {
		t.trace(query, []any{id})
	}
	var tryState, tryTurn string
	d.found, err = found(t.QueryRowContext(t.ctx, query, id).Scan(&d.sessionID, &d.state, &d.turnID, &d.queueID, &d.waiting, &d.setAside, &tryState, &tryTurn))
	if d.state == "queued" && tryState != "" && tryState != "queued" && tryState != "pre_dispatch_failed" {
		d.state, d.turnID = tryState, tryTurn
	}
	return d, err
}

// in reports whether the agent has the message as part of a turn.
func (d delivery) in(turnID string) bool {
	return d.turnID != "" && d.turnID == turnID && d.state != "queued" && d.state != "pre_dispatch_failed" && d.state != "ambiguous"
}

type turnInfo struct {
	status, err string
	ended       time.Time
}

func (i turnInfo) over() bool {
	return i.status != "" && i.status != "running" && i.status != "waiting_interaction"
}

func (t *tx) turn(id string) (i turnInfo, err error) {
	const query = `SELECT status, COALESCE(strftime('%s', completed_at), 0),
			COALESCE(json_extract(CASE WHEN json_valid(error_json) THEN error_json END, '$.message'), '')
		FROM turns WHERE id = ?`
	if t.trace != nil {
		t.trace(query, []any{id})
	}
	var ended int64
	err = t.QueryRowContext(t.ctx, query, id).Scan(&i.status, &ended, &i.err)
	if errors.Is(err, sql.ErrNoRows) {
		return i, nil
	}
	i.ended = time.Unix(ended, 0)
	return i, err
}

// started reports whether a delivery started its turn. The hook for reserved turns tells the same
// while Gian runs. The turn may have no other delivery on record, but the state of one that was
// added to a turn says so for good.
func (t *tx) started(d delivery, deliveryID string) (bool, error) {
	if d.state == "steered" {
		return false, nil
	}
	return ask[bool](t, `SELECT EXISTS (SELECT 1 FROM tool_deliveries d WHERE d.id = ? AND d.rowid =
		(SELECT MIN(f.rowid) FROM tool_deliveries f WHERE f.session_id = ? AND f.turn_id = ?))`, deliveryID, d.sessionID, d.turnID)
}

func (r *Request) leaveTurn() {
	r.State, r.TurnID, r.Started, r.Posts, r.Handovers, r.Next = Queued, "", false, 0, 0, time.Time{}
}

// sendAgain waits for the next retry step, or fails when they are used up. Only for a message that
// surely did not reach the agent.
func (t *tx) sendAgain(r *Request, detail string) {
	if r.Attempts >= len(SendRetries) {
		t.fail(r, NotDelivered, detail)
		return
	}
	r.leaveTurn()
	r.Next = t.now.Add(SendRetries[r.Attempts])
	r.Attempts++
}

// follow brings a request in line with the record of its hand-over, d. A request that ends up in a
// turn may have to be ended with it: that is up to the caller.
func (t *tx) follow(r *Request, d delivery, detail string) error {
	switch {
	case d.state == "pre_dispatch_failed":
		t.sendAgain(r, detail)
	case d.state == "queued" && d.waiting && d.setAside == "":
		r.leaveTurn()
	case d.state == "queued" && d.waiting && t.tooOld(*r):
		r.end(Expired, TooOld)
	case d.state == "queued" && d.waiting:
		t.fail(r, NotDelivered, d.setAside)
	case d.state == "stopped" && d.turnID == "": // taken out of the queue
		r.end(Cancelled, "")
	case d.state == "dispatching":
		// On its way into a running turn; whoever sent it will tell.
	case d.turnID != "" && d.state != "ambiguous":
		return t.join(r, d)
	default:
		t.fail(r, UnknownResult, detail)
	}
	return nil
}

// join links a request to the turn that has its message.
func (t *tx) join(r *Request, d delivery) error {
	started, err := t.started(d, r.DeliveryID)
	if err != nil {
		return err
	}
	if r.TurnID != d.turnID {
		r.TurnID, r.Started = d.turnID, started
	}
	r.State, r.Handovers, r.Next = Running, 0, time.Time{}
	return nil
}
