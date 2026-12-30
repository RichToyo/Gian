package parequest

import (
	"context"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imwake"
)

// Start finds out what became of every open request while Gian was away. It runs once, after the
// session manager has cleaned up and before anything is sent, and it only decides: afterwards
// Poster.Settle posts what is due, and Waiting names what has to be handed over.
func (s *Store) Start(ctx context.Context) error {
	var todo []Request
	if err := s.write(ctx, func(t *tx) error {
		// System 1 lives in memory. Nobody would fill these any more.
		if err := t.skipSlots(`ack_state = 'open'`); err != nil {
			return err
		}
		if err := t.exec(`UPDATE pa_requests SET attempts = 0, next_attempt_at = ? WHERE notice_state = 'due' AND state <> 'posting'`, stamp(t.now)); err != nil {
			return err
		}
		// Nobody wants to hear about it that late.
		if err := t.exec(`UPDATE pa_requests SET notice_state = '', next_attempt_at = NULL WHERE notice_state = 'due' AND state <> 'posting' AND active_since < ?`,
			fixed(t.now.Add(-PostFor))); err != nil {
			return err
		}
		if err := t.cancelAll(`bot_id IN (SELECT id FROM pa_bots WHERE deleted_at IS NOT NULL)`); err != nil {
			return err
		}
		var err error
		todo, err = t.list(`finished_at IS NULL AND state <> 'held' OR state = 'failed' AND reason = 'post_failed'`)
		return err
	}); err != nil {
		return err
	}
	for _, r := range todo {
		if err := s.write(ctx, func(t *tx) error { return t.recover(r.ID) }); err != nil {
			return err
		}
	}
	return nil
}

// recover applies the start to one request. It may have been settled together with another one.
func (t *tx) recover(id string) error {
	was, err := t.get(id)
	if err != nil || was.State.finished() && was.State != Failed {
		return err
	}
	r := was
	switch r.State {
	case Received:
		if t.tooOld(r) {
			r.end(Expired, TooOld)
		}
	case Queued, Running:
		if err := t.recoverSent(&r); err != nil {
			return err
		}
	case Posting, Failed:
		info, err := t.turn(r.TurnID)
		if err != nil {
			return err
		}
		switch late := info.ended.Before(t.now.Add(-PostFor)); {
		case r.State == Failed && late:
			return nil
		case r.State == Failed:
			r.end(Posting, "")
			r.Next = t.now
		case r.Reason != "": // a turn that failed or was stopped; what there is of it isn't an answer
			if late {
				r.forgetNotice()
			}
			r.afterPost("")
		case late:
			r.end(Failed, PostFailed)
		default:
			r.Attempts, r.Next = 0, t.now
		}
	}
	if r != was {
		if err := t.save(evStart, was, &r); err != nil {
			return err
		}
	}
	if r.State != Running {
		return nil
	}
	info, err := t.turn(r.TurnID)
	if err != nil || !info.over() {
		return err
	}
	if info.status != "completed" {
		return t.turnEnded(r.TurnID, info, false, nil)
	}
	if info.ended.Before(t.now.Add(-PostFor)) {
		was = r
		if r.end(Done, ""); r.Posts == 0 {
			r.end(Failed, PostFailed) // Retry can still post it
		}
		return t.save(evStart, was, &r)
	}
	return nil // Poster.Settle reads the answer
}

// missedTurn reports whether Gian ended before the agent said that a message is part of a running
// turn. When that turn ends, the session manager gives all its messages the state of the turn, also
// one that the agent hasn't confirmed and perhaps never got.
func (t *tx) missedTurn(r Request, d delivery) (bool, error) {
	if r.State != Queued || d.queueID != "" || d.turnID == "" || d.state != "completed" && d.state != "failed" && d.state != "stopped" {
		return false, nil
	}
	started, err := t.started(d, r.DeliveryID)
	return !started, err
}

func (t *tx) recoverSent(r *Request) error {
	if !r.Next.IsZero() { // it waits for its next try
		if t.tooOld(*r) {
			r.end(Expired, TooOld)
		}
		return nil
	}
	d, err := t.delivery(r.DeliveryID)
	if err != nil {
		return err
	}
	switch {
	case !d.found && r.State == Queued && t.tooOld(*r):
		r.end(Expired, TooOld)
	case !d.found && r.State == Queued: // Gian ended before the message went out
		r.Next = t.now
	default:
		if missed, err := t.missedTurn(*r, d); err != nil {
			return err
		} else if missed {
			t.fail(r, UnknownResult, "")
			return nil
		}
		if err := t.follow(r, d, ""); err != nil {
			return err
		}
		if r.State == Queued && !r.Next.IsZero() && t.tooOld(*r) {
			r.end(Expired, TooOld)
		}
	}
	return nil
}

// MoveWakes takes over the messages that an older version of Gian left unfinished. It runs at every
// start, before Start: an older version may have run in between. owner tells who wrote a message.
//
// What isn't moved has nothing left to do here: the turn is over for long, or the agent had the
// message and its record is gone. For a paused assistant that version keeps the message in pa_events
// and would send it from there. It is taken out there, so that its answer isn't lost. The second start
// of that version calls it done, although the assistant still has to get it.
func (s *Store) MoveWakes(ctx context.Context, owner func(imwake.Wake) bool) error {
	wakes := imwake.New(s.db)
	kept, err := s.keptForPaused(ctx)
	if err != nil {
		return err
	}
	for _, state := range []string{imwake.Accepted, imwake.Open, imwake.Done} {
		if state == imwake.Done && len(kept) == 0 {
			break
		}
		list, err := wakes.List(ctx, state)
		if err != nil {
			return err
		}
		for _, w := range list {
			if state == imwake.Done && !kept[w.DeliveryID] {
				continue
			}
			byOwner := owner(w)
			if err := s.write(ctx, func(t *tx) error { return t.move(w, byOwner) }); err != nil {
				return err
			}
		}
	}
	return s.write(ctx, func(t *tx) error {
		return t.exec(`DELETE FROM im_wakes WHERE state NOT IN ('open', 'accepted') AND updated_at < ?`, fixed(t.now.Add(-keepFinished)))
	})
}

const isKept = `json_extract(CASE WHEN json_valid(payload_json) THEN payload_json END, '$.delivery_state') IN ('held_paused', 'held_retry')`

// keptForPaused returns the deliveries that an older version keeps until an assistant is resumed.
func (s *Store) keptForPaused(ctx context.Context) (map[string]bool, error) {
	rows, err := s.db.Reader().QueryContext(ctx, `SELECT COALESCE(json_extract(payload_json, '$.delivery_id'), '') FROM pa_events
		WHERE kind = 'bot.message' AND `+isKept)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	kept := map[string]bool{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		if id != "" {
			kept[id] = true
		}
	}
	return kept, rows.Err()
}

func (t *tx) move(w imwake.Wake, owner bool) error {
	if err := t.exec(`UPDATE im_wakes SET state = 'done', updated_at = ? WHERE message_key = ? AND bot_id = ?`, stamp(t.now), w.Key, w.BotID); err != nil {
		return err
	}
	wanted, err := ask[bool](t, `SELECT EXISTS (SELECT 1 FROM pa_bots WHERE id = ? AND deleted_at IS NULL)
		AND NOT EXISTS (SELECT 1 FROM pa_requests WHERE (bot_id = ? AND message_key = ?) OR (bot_id = ? AND conversation_id = ? AND message_id = ?))`,
		w.BotID, w.BotID, w.Key, w.BotID, w.ConversationID, w.MessageID)
	if err != nil || !wanted {
		return err
	}
	r := Request{ID: uuid.NewString(), BotID: w.BotID, ConversationID: w.ConversationID, RootID: w.RootID, MessageID: w.MessageID, Key: w.Key, Remote: w.Remote,
		Owner: owner, State: Received, Epoch: 1, Ack: AckSkipped, Handovers: w.Attempts, Sent: w.SentAt, ActiveSince: w.SentAt}
	if w.DeliveryID != "" {
		r.State, r.DeliveryID = Queued, w.DeliveryID
		d, err := t.delivery(w.DeliveryID)
		if err != nil {
			return err
		}
		switch {
		case !d.found:
			const event = `bot_id = ? AND kind = 'bot.message' AND json_extract(CASE WHEN json_valid(payload_json) THEN payload_json END, '$.delivery_id') = ?`
			_, err := ask[int](t, `UPDATE pa_events SET payload_json = json_set(payload_json, '$.delivery_state', 'obsolete')
				WHERE `+event+` AND `+isKept+` RETURNING 1`, w.BotID, w.DeliveryID)
			held, err := found(err)
			if err != nil {
				return err
			}
			if held { // Resume follows at once if the assistant works again
				r.State, r.Reason, r.DeliveryID = Held, Paused, ""
				break
			}
			kept, err := ask[bool](t, `SELECT EXISTS (SELECT 1 FROM pa_events WHERE `+event+`)`, w.BotID, w.DeliveryID)
			if err != nil || kept || w.State == imwake.Accepted {
				return err
			}
			r.Next = t.now
		case w.State == imwake.Accepted && d.state == "pre_dispatch_failed":
			return nil
		case d.turnID != "":
			info, err := t.turn(d.turnID)
			if err != nil || info.over() && info.ended.Before(t.now.Add(-PostFor)) {
				return err
			}
			if w.State == imwake.Accepted && d.in(d.turnID) { // the agent has confirmed it
				if err := t.join(&r, d); err != nil {
					return err
				}
			}
		}
		if w.Posted {
			r.Posts = 1
		}
	}
	return t.insert(evMoved, &r)
}

// Prune forgets finished requests after a month. The read position keeps their messages from coming
// back, and the messages of a group go together.
func (s *Store) Prune(ctx context.Context) error {
	return s.write(ctx, func(t *tx) error {
		return t.exec(`DELETE FROM pa_requests WHERE id IN (
			SELECT r.id FROM pa_requests r LEFT JOIN pa_requests h ON h.id = r.merged_into
			WHERE r.finished_at IS NOT NULL AND CASE WHEN h.id IS NULL THEN r.finished_at ELSE h.finished_at END < ?)`, fixed(t.now.Add(-keepFinished)))
	})
}
