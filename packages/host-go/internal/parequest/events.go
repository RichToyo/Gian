package parequest

import (
	"context"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
)

// Message is what a request is made for.
type Message struct {
	BotID, ConversationID, RootID, MessageID string

	Key    string    // see Request; the message ID if empty
	Remote bool      // see Request
	Owner  bool      // see Request
	SentAt time.Time // when the message was stored, not when it was read

	Front        bool   // System 1 may write the acknowledgement
	Hold, Detail string // the reason, if the assistant may not work now, and the detail for the notice
}

// Created is the answer to Create.
type Created struct {
	Request
	New bool // false: the message was here before, or an older version of Gian had it
	// Covered reserves a single S1 attempt across a burst. The earlier
	// attempt may still be open or may fail before the message is posted.
	Covered bool
}

// Create stores a request. After it, the read position may move on.
func (s *Store) Create(ctx context.Context, m Message) (c Created, err error) {
	if m.Key == "" {
		m.Key = m.MessageID
	}
	err = s.write(ctx, func(t *tx) error {
		c = Created{}
		known, err := t.list(`(bot_id = ? AND message_key = ?) OR (bot_id = ? AND conversation_id = ? AND message_id = ?)`,
			m.BotID, m.Key, m.BotID, m.ConversationID, m.MessageID)
		if err != nil {
			return err
		}
		if len(known) > 0 {
			c.Request = known[0]
			if c.MessageID != m.MessageID { // it has its final ID now
				c.MessageID = m.MessageID
				t.changed = append(t.changed, changed{known[0], c.Request})
				return t.exec(`UPDATE OR IGNORE pa_requests SET message_id = ? WHERE id = ?`, m.MessageID, c.ID)
			}
			return nil
		}
		older, err := ask[bool](t, `SELECT EXISTS (SELECT 1 FROM im_wakes WHERE message_key = ? AND bot_id = ?)`, m.Key, m.BotID)
		if err != nil || older {
			return err
		}
		if m.SentAt.IsZero() || m.SentAt.After(t.now) { // another clock
			m.SentAt = t.now
		}
		r := Request{ID: uuid.NewString(), BotID: m.BotID, ConversationID: m.ConversationID, RootID: m.RootID, MessageID: m.MessageID,
			Key: m.Key, Remote: m.Remote, Owner: m.Owner, State: Received, Epoch: 1, Ack: AckSkipped, Sent: m.SentAt, ActiveSince: m.SentAt}
		switch due := m.SentAt.Add(FrontLimit); {
		case t.tooOld(r):
			r.end(Expired, TooOld)
		case m.Hold != "":
			if err := t.hold(&r, m.Hold, m.Detail); err != nil {
				return err
			}
		case m.Front && m.Owner && due.After(t.now):
			// Only the same thread: one elsewhere doesn't tell the owner anything here.
			c.Covered, err = ask[bool](t, `SELECT EXISTS (SELECT 1 FROM pa_requests
				WHERE bot_id = ? AND conversation_id = ? AND root_id = ? AND ack_state <> 'skipped'
				  AND ((ack_state = 'open' AND front_due_at > ?) OR (ack_state = 'sent' AND ack_at > ?)))`,
				m.BotID, m.ConversationID, m.RootID, stamp(t.now), stamp(t.now.Add(-AckGap)))
			if err != nil {
				return err
			}
			if !c.Covered {
				r.Ack, r.FrontDue = AckOpen, due
			}
		}
		if err := t.insert(evCreated, &r); err != nil {
			return err
		}
		c.Request, c.New = r, true
		return nil
	})
	return c, err
}

func (t *tx) insert(ev Event, r *Request) error {
	sender := "other"
	if r.Owner {
		sender = "owner"
	}
	if err := t.exec(`INSERT INTO pa_requests (id, bot_id, conversation_id, root_id, message_id, message_key, remote, sender, state,
			front_due_at, created_at, active_since, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		r.ID, r.BotID, r.ConversationID, r.RootID, r.MessageID, r.Key, r.Remote, sender, r.State,
		stamp(r.FrontDue), fixed(r.Sent), fixed(r.ActiveSince), stamp(t.now)); err != nil {
		return err
	}
	return t.save(ev, Request{}, r)
}

// HandOver comes right before the message goes to the session manager, with r.DeliveryID as its
// delivery. false means don't send: the request failed, or an earlier attempt turned out to have
// arrived. Until the call has a result, a second HandOver is refused.
func (s *Store) HandOver(ctx context.Context, id string) (r Request, send bool, err error) {
	r, err = s.change(ctx, evHandOver, id, func(t *tx, r *Request) error {
		if r.State == Queued && r.Next.IsZero() {
			return fmt.Errorf("%w: it is on its way", ErrRefused)
		}
		d, err := t.delivery(r.DeliveryID)
		if err != nil {
			return err
		}
		if d.found && d.state != "pre_dispatch_failed" {
			return t.follow(r, d, "")
		}
		if r.Handovers >= MaxHandovers {
			t.fail(r, TooOften, "")
			return nil
		}
		if r.DeliveryID == "" || d.found {
			// The number goes on from the last one, and not with Attempts, which a hold resets.
			run := fmt.Sprintf("%s:main:%d:", r.ID, r.Epoch)
			last, _ := strconv.Atoi(strings.TrimPrefix(r.DeliveryID, run))
			r.DeliveryID = run + strconv.Itoa(last+1)
		}
		r.State, r.Next = Queued, time.Time{}
		r.Handovers++
		send = true
		return nil
	})
	return r, send && err == nil, err
}

// Sent comes when the session manager returned without an error. That says little: it also happens
// for a delivery that it knew before. The record tells whether the message waits in the session's
// queue or is part of a turn. That turn may be over by now, so call Poster.Settle afterwards.
func (s *Store) Sent(ctx context.Context, id string) (Request, error) {
	return s.returned(ctx, id, func(t *tx, r *Request, d delivery) error {
		if !d.found {
			return nil
		}
		return t.follow(r, d, "")
	})
}

// SendFailed comes when the session manager returned an error. The record of the delivery decides
// whether the message is tried again. Only without a record, or with one that says so, it surely
// did not arrive.
func (s *Store) SendFailed(ctx context.Context, id, detail string) (Request, error) {
	return s.returned(ctx, id, func(t *tx, r *Request, d delivery) error {
		switch {
		case !d.found && r.State == Queued:
			t.sendAgain(r, detail)
			return nil
		case d.state == "failed": // the agent never confirmed the turn
			t.fail(r, UnknownResult, detail)
			return nil
		}
		return t.follow(r, d, detail)
	})
}

func (s *Store) returned(ctx context.Context, id string, do func(*tx, *Request, delivery) error) (Request, error) {
	return s.change(ctx, evReturned, id, func(t *tx, r *Request) error {
		if r.State == Queued && !r.Next.IsZero() {
			return fmt.Errorf("%w: it wasn't sent", ErrRefused)
		}
		d, err := t.delivery(r.DeliveryID)
		if err != nil {
			return err
		}
		return do(t, r, d)
	})
}

// TurnReserved links a turn to the request that starts it, before the agent sees the message. Its
// arguments are those of the session manager's hook. It reports false for the turns of others.
func (s *Store) TurnReserved(ctx context.Context, sessionID, turnID, queueID, deliveryID string) (r Request, ok bool, err error) {
	err = s.write(ctx, func(t *tx) error {
		ids := []string{deliveryID}
		if queueID != "" { // the queue starts it with a delivery of its own
			first, err := ask[string](t, `SELECT id FROM tool_deliveries WHERE session_id = ? AND state = 'queued' AND queue_id = ?`, sessionID, queueID)
			if known, err := found(err); err != nil {
				return err
			} else if known {
				ids = append(ids, first)
			}
		}
		for _, id := range ids {
			rs, err := t.list(`s2_delivery_id = ?`, id)
			if err != nil {
				return err
			}
			if len(rs) == 0 {
				continue
			}
			was := rs[0]
			r = was
			if was.State == Failed && was.Reason != NotDelivered || len(changes[evReserved][was.State]) == 0 {
				return fmt.Errorf("%w: turn reserved, %s", ErrRefused, was.State)
			}
			r.leaveTurn()
			r.TurnID, r.Started = turnID, true
			if was.State == Cancelled {
				r.State = Cancelled
			} else {
				r.State, r.Reason = Running, ""
				r.forgetNotice()
			}
			if was.State.finished() {
				r.ActiveSince = t.now
			}
			ok = true
			return t.save(evReserved, was, &r)
		}
		return nil
	})
	return r, ok && err == nil, err
}

// said counts a message of System 2 for the requests that are in its turn. That includes a message
// that is just being added to the turn: the agent may answer it before it confirms it.
func (s *Store) said(ctx context.Context, botID, turnID, conversationID, rootID string) error {
	return s.write(ctx, func(t *tx) error {
		if err := t.closeAcks(botID, conversationID, rootID); err != nil {
			return err
		}
		rs, err := t.list(`bot_id = ? AND finished_at IS NULL AND conversation_id = ? AND `+sameThread+`
			AND state IN ('main_queued', 'main_running', 'posting')`, botID, conversationID, rootID, rootID)
		if err != nil {
			return err
		}
		for _, r := range rs {
			if r.State == Queued {
				d, err := t.delivery(r.DeliveryID)
				if err != nil {
					return err
				}
				if !r.Next.IsZero() || !d.in(d.turnID) || turnID != "" && turnID != d.turnID {
					continue
				}
			} else if turnID != "" && turnID != r.TurnID {
				continue
			}
			was := r
			r.Posts++
			if err := t.save(evSaid, was, &r); err != nil {
				return err
			}
		}
		return nil
	})
}

// takeAck gives the slot to System 1's text. Exactly one caller ever gets true.
func (s *Store) takeAck(ctx context.Context, id string) (ok bool, err error) {
	_, err = s.change(ctx, evFrontText, id, func(t *tx, r *Request) error {
		if ok = r.Ack == AckOpen && t.now.Before(r.FrontDue); ok {
			r.Ack, r.AckAt = AckSent, t.now
		}
		return nil
	})
	return ok && err == nil, err
}

// SkipAck closes the slot because System 1 failed, or because its limit is over. Nobody else fills
// it. It never touches one that was used.
func (s *Store) SkipAck(ctx context.Context, id string) error {
	_, err := s.change(ctx, evFrontEnd, id, func(_ *tx, r *Request) error {
		if r.Ack == AckOpen {
			r.Ack = AckSkipped
		}
		return nil
	})
	return err
}

// hold sets a request aside. Of all that wait for the same reason only one has a notice.
func (t *tx) hold(r *Request, reason, detail string) error {
	held, err := t.list(`bot_id = ? AND finished_at IS NULL AND state = 'held' AND reason = ?`, r.BotID, reason)
	if err != nil {
		return err
	}
	r.leaveTurn()
	r.State, r.Reason, r.Attempts = Held, reason, 0
	if others(held, *r, func(o Request) bool { return o.noticeIs != "" }) {
		r.forgetNotice()
		return nil
	}
	t.tell(r, detail)
	return nil
}

// Hold keeps a request until Resume, because its assistant is paused, out of quota or can't have its
// exact model. Refused for a message that the session has already: it waits in the queue there.
func (s *Store) Hold(ctx context.Context, id, reason, detail string) (Request, error) {
	return s.change(ctx, evHeld, id, func(t *tx, r *Request) error {
		d, err := t.delivery(r.DeliveryID)
		if err != nil {
			return err
		}
		if d.found && d.state != "pre_dispatch_failed" {
			return fmt.Errorf("%w: the session has it", ErrRefused)
		}
		return t.hold(r, reason, detail)
	})
}

// Resume makes everything due that an assistant had to leave for a reason. Its age counts from now:
// a restart right after a long pause must not make it too old.
func (s *Store) Resume(ctx context.Context, botID, reason string) (rs []Request, err error) {
	err = s.write(ctx, func(t *tx) error {
		if rs, err = t.list(`bot_id = ? AND finished_at IS NULL AND state = 'held' AND reason = ?`, botID, reason); err != nil {
			return err
		}
		for i, was := range rs {
			r := &rs[i]
			r.forgetNotice()
			r.State, r.Reason, r.Attempts, r.Next, r.ActiveSince = Queued, "", 0, t.now, t.now
			if err := t.save(evResumed, was, r); err != nil {
				return err
			}
		}
		return nil
	})
	return rs, err
}

// InQueueError means that the old message still waits in the session's queue. It has to be taken
// out before the request can be tried again, or the assistant could get it twice.
type InQueueError struct{ SessionID, QueueID string }

func (e *InQueueError) Error() string { return "the message is still in the assistant's queue" }

// Retry runs a failed or expired request again, with all messages that belong to it, or posts its
// answer if that exists. epoch is the run the owner saw, so a second click does nothing.
func (s *Store) Retry(ctx context.Context, id string, epoch int) (Request, error) {
	return s.retry(ctx, id, epoch, false)
}

// RetryOwned checks the selected message, not a client-supplied bot or the
// sender of another message that happened to share its turn.
func (s *Store) RetryOwned(ctx context.Context, id string, epoch int) (Request, error) {
	return s.retry(ctx, id, epoch, true)
}

func (s *Store) retry(ctx context.Context, id string, epoch int, ownerOnly bool) (Request, error) {
	var r Request
	err := s.write(ctx, func(t *tx) error {
		selected, err := t.get(id)
		if err != nil {
			return err
		}
		if ownerOnly {
			active, err := ask[bool](t, `SELECT EXISTS(SELECT 1 FROM pa_bots WHERE id=? AND deleted_at IS NULL)`, selected.BotID)
			if err != nil {
				return err
			}
			if !selected.Owner || !active {
				return ErrNotFound
			}
		}
		r = selected
		if selected.MergedInto != "" {
			r, err = t.get(selected.MergedInto)
			if err != nil {
				return err
			}
			if r.BotID != selected.BotID || r.ConversationID != selected.ConversationID {
				return ErrRefused
			}
		}
		// Compare the head and issue the transition under the same SQLite
		// writer reservation, before touching the old delivery or queue.
		was := r
		if len(changes[evRetry][r.State]) == 0 {
			return ErrRefused
		}
		if r.Epoch != epoch {
			return fmt.Errorf("%w: it was tried again already", ErrRefused)
		}
		if r.State == Failed && (r.Reason == PostFailed || r.Reason == PostRefused) {
			r.end(Posting, "")
		} else {
			d, err := t.delivery(r.DeliveryID)
			if err != nil {
				return err
			}
			if d.state == "queued" && d.waiting {
				return &InQueueError{d.sessionID, d.queueID}
			}
			r.end(Queued, "")
			r.leaveTurn()
			r.DeliveryID = ""
			r.Epoch++
		}
		r.Notice, r.noticeIs = "", ""
		r.Next, r.ActiveSince = t.now, t.now
		return t.save(evRetry, was, &r)
	})
	return r, err
}

// Remove cancels a request that waits, because the owner took the message back. One that the session
// has in its queue is removed there, which Poster.Settle notices.
func (s *Store) Remove(ctx context.Context, id string) (Request, error) {
	return s.change(ctx, evRemoved, id, func(t *tx, r *Request) error {
		d, err := t.delivery(r.DeliveryID)
		if err != nil {
			return err
		}
		if d.found && d.state != "pre_dispatch_failed" && r.State == Queued {
			return fmt.Errorf("%w: the session has it", ErrRefused)
		}
		r.end(Cancelled, "")
		return nil
	})
}

// MessageDeleted cancels the open requests of a message, and takes it out of its group. The messages
// that are answered together with it stay: the oldest of them takes its place. It returns what was cancelled, as it was, and
// what has to be taken out of a session's queue, because nobody waits for it any more.
func (s *Store) MessageDeleted(ctx context.Context, conversationID, messageID string) (rs []Request, queued []InQueueError, err error) {
	err = s.write(ctx, func(t *tx) error {
		if rs, err = t.list(`bot_id IN (SELECT id FROM pa_bots) AND conversation_id = ? AND message_id = ?
			AND (finished_at IS NULL OR state = 'merged')`, conversationID, messageID); err != nil {
			return err
		}
		for _, r := range rs {
			if err := t.cancel(r); err != nil {
				return err
			}
			d, err := t.delivery(r.DeliveryID)
			if err != nil {
				return err
			}
			if d.state != "queued" || !d.waiting {
				continue
			}
			if others, err := t.list(`s2_delivery_id = ? AND finished_at IS NULL`, r.DeliveryID); err != nil {
				return err
			} else if len(others) == 0 {
				queued = append(queued, InQueueError{d.sessionID, d.queueID})
			}
		}
		return nil
	})
	return rs, queued, err
}

// LeftBehind tells where a cancelled request still waits in a session's queue. That happens when its
// message was deleted while it was being handed over.
func (s *Store) LeftBehind(ctx context.Context, id string) (left *InQueueError, err error) {
	err = s.write(ctx, func(t *tx) error {
		r, err := t.get(id)
		if err != nil || r.State != Cancelled {
			return err
		}
		d, err := t.delivery(r.DeliveryID)
		if err == nil && d.state == "queued" && d.waiting {
			left = &InQueueError{d.sessionID, d.queueID}
		}
		return err
	})
	return left, err
}

// BotDeleted cancels everything an assistant had to do.
func (s *Store) BotDeleted(ctx context.Context, botID string) error {
	return s.write(ctx, func(t *tx) error { return t.cancelAll(`bot_id = ?`, botID) })
}

func (t *tx) cancelAll(where string, args ...any) error {
	rs, err := t.list(`finished_at IS NULL AND `+where, args...)
	if err != nil {
		return err
	}
	for _, was := range rs {
		r := was
		r.end(Cancelled, "")
		if err := t.save(evDeleted, was, &r); err != nil {
			return err
		}
	}
	return nil
}

func (t *tx) cancel(was Request) error {
	group, err := t.list(`merged_into = ?`, was.ID)
	if err != nil {
		return err
	}
	r := was
	r.end(Cancelled, "")
	r.MergedInto = ""
	if len(group) > 0 {
		heir := group[0]
		next := was
		next.ID, next.MessageID, next.Ack, next.AckAt, next.MergedInto = heir.ID, heir.MessageID, heir.Ack, heir.AckAt, ""
		if err := t.save(evDeleted, heir, &next); err != nil {
			return err
		}
		if err := t.exec(`UPDATE pa_requests SET merged_into = ? WHERE merged_into = ?`, heir.ID, was.ID); err != nil {
			return err
		}
		r.DeliveryID, r.TurnID = "", "" // they are the heir's now
	}
	return t.save(evDeleted, was, &r)
}

// Turn is a turn of System 2 that is over.
type Turn struct {
	ID     string
	Status string // completed, failed or stopped
	// Late: it ended before this Host started. Then an older version may have run it, which didn't
	// count what System 2 said.
	Late bool
	// Background: no request started it, or it has messages of several threads. What it wrote at the
	// end may be about something else, so it isn't posted.
	Background bool
	Ended      time.Time

	err string
}

func samePlace(a, b Request) bool {
	return a.ConversationID == b.ConversationID && a.RootID == b.RootID
}

// describe reads a turn that is over.
func (t *tx) describe(id string, info turnInfo, rs []Request) Turn {
	started := t.opt.Started.Truncate(time.Second) // the end of a turn is stored in whole seconds
	turn := Turn{ID: id, Status: info.status, Late: info.ended.Before(started), Ended: info.ended, err: info.err}
	if turn.Status != "completed" && turn.Status != "failed" {
		turn.Status = "stopped"
	}
	// Any state counts: the message that started the turn may have been deleted.
	turn.Background = !slices.ContainsFunc(rs, func(r Request) bool { return r.Started }) ||
		slices.ContainsFunc(rs, func(r Request) bool { return !samePlace(r, rs[0]) })
	return turn
}

// endedTurns brings the requests of an assistant in line with what happened to its queue, and
// returns the turns that are over although requests still wait for them.
func (s *Store) endedTurns(ctx context.Context, botID string) (ended []Turn, err error) {
	err = s.write(ctx, func(t *tx) error {
		rs, err := t.list(`bot_id = ? AND finished_at IS NULL AND state IN ('main_queued', 'main_running')`, botID)
		if err != nil {
			return err
		}
		for _, was := range rs {
			r := was
			if r.State == Queued && r.Next.IsZero() {
				d, err := t.delivery(r.DeliveryID)
				if err != nil {
					return err
				}
				if d.queueID == "" {
					continue // whoever is handing it over will tell
				}
				if err := t.follow(&r, d, ""); err != nil {
					return err
				}
				if r != was {
					if err := t.save(evQueue, was, &r); err != nil {
						return err
					}
				}
			}
			if r.State != Running || slices.ContainsFunc(ended, func(e Turn) bool { return e.ID == r.TurnID }) {
				continue
			}
			info, err := t.turn(r.TurnID)
			if err != nil {
				return err
			}
			if info.status == "" { // the session was deleted, and its turns with it
				was = r
				t.fail(&r, UnknownResult, "")
				if err := t.save(evQueue, was, &r); err != nil {
					return err
				}
			}
			if info.over() {
				all, err := t.list(`s2_turn_id = ?`, r.TurnID)
				if err != nil {
					return err
				}
				ended = append(ended, t.describe(r.TurnID, info, all))
			}
		}
		return nil
	})
	return ended, err
}

// turnEnded settles the requests of a turn that is over: which of them gets its text, and what
// becomes of the others. hasText says whether there is one to post. answered names requests that
// System 2 answered in a way that only the messenger knows.
func (s *Store) turnEnded(ctx context.Context, turnID string, hasText bool, answered map[string]bool) error {
	return s.write(ctx, func(t *tx) error {
		info, err := t.turn(turnID)
		if err != nil || !info.over() {
			return err
		}
		return t.turnEnded(turnID, info, hasText, answered)
	})
}

func (t *tx) turnEnded(turnID string, info turnInfo, hasText bool, answered map[string]bool) error {
	all, err := t.list(`s2_turn_id = ?`, turnID)
	if err != nil || len(all) == 0 {
		return err
	}
	turn := t.describe(turnID, info, all)
	ev := map[string]Event{"completed": evCompleted, "failed": evFailed, "stopped": evStopped}[turn.Status]
	var open []Request
	for _, r := range all {
		if r.State != Running {
			continue
		}
		if turn.Status == "failed" {
			d, err := t.delivery(r.DeliveryID)
			if err != nil {
				return err
			}
			if d.state == "pre_dispatch_failed" {
				continue // the agent refused it; SendFailed follows
			}
			if d.state == "queued" { // the same, but the queue goes on trying
				was := r
				r.leaveTurn()
				if err := t.save(ev, was, &r); err != nil {
					return err
				}
				continue
			}
		}
		open = append(open, r)
	}
	// The messages of a turn are answered together, in the place they came from.
	for len(open) > 0 {
		place := open[0]
		elsewhere := func(r Request) bool { return !samePlace(r, place) }
		group := slices.DeleteFunc(slices.Clone(open), elsewhere)
		before := slices.DeleteFunc(slices.Clone(all), func(r Request) bool { return elsewhere(r) || r.State == Running })
		if err := t.settle(ev, turn, group, before, hasText, answered); err != nil {
			return err
		}
		open = slices.DeleteFunc(open, func(r Request) bool { return !elsewhere(r) })
	}
	return nil
}

// settle ends the requests of one thread, group, with their turn. before are those of the thread
// that were settled earlier: a message can be confirmed after its turn is over.
func (t *tx) settle(ev Event, turn Turn, group, before []Request, hasText bool, answered map[string]bool) (err error) {
	end := func(was Request, do func(r *Request)) error {
		r := was
		do(&r)
		return t.save(ev, was, &r)
	}
	silent := func(r Request) bool { return r.Posts == 0 && !answered[r.ID] }
	if turn.Status == "completed" {
		var left []Request
		for _, r := range group {
			switch {
			case !silent(r):
				err = end(r, func(r *Request) { r.Posts = max(r.Posts, 1); r.end(Done, "") })
			case turn.Background && !hasText: // nothing to say is fine
				err = end(r, func(r *Request) { r.end(Done, "") })
			case turn.Background:
				err = end(r, func(r *Request) { t.fail(r, NoReply, "") })
			default:
				left = append(left, r)
			}
			if err != nil {
				return err
			}
		}
		group = left
	}
	if len(group) == 0 {
		return nil
	}
	// The oldest one stands for all. Of a turn that failed or was stopped it also gets what the agent
	// had written by then, unless there was an answer or Gian ended meanwhile.
	head := slices.IndexFunc(before, func(r Request) bool { return r.carries(turn.Status) })
	first := group[0]
	hasText = hasText && !turn.Background && (turn.Status == "completed" || !turn.Late)
	if i := slices.IndexFunc(group, silent); i >= 0 && hasText {
		first = group[i]
	} else {
		hasText = false
	}
	if head >= 0 {
		first = before[head]
	}
	for _, r := range group {
		if r.ID == first.ID {
			continue
		}
		if turn.Status == "stopped" {
			err = end(r, func(r *Request) { r.end(Cancelled, TurnStopped) })
		} else {
			err = t.merge(ev, r, first.ID)
		}
		if err != nil {
			return err
		}
	}
	if head >= 0 {
		return nil
	}
	return end(first, func(r *Request) {
		switch turn.Status {
		case "completed":
			r.end(Done, "")
		case "failed":
			t.fail(r, TurnFailed, turn.err)
		default:
			r.end(Cancelled, TurnStopped)
		}
		if hasText {
			r.State, r.Attempts, r.Next = Posting, 0, t.now
		}
	})
}

// carries reports whether a request stands for a turn that ended this way.
func (r Request) carries(status string) bool {
	if status == "completed" {
		return r.Posts == 0 && (r.State == Posting || r.State == Done || r.State == Failed && (r.Reason == PostFailed || r.Reason == PostRefused))
	}
	return r.State != Merged && (r.Reason == TurnFailed || r.Reason == TurnStopped)
}

// merge ends a request as part of another one. What was merged into it before moves along.
func (t *tx) merge(ev Event, was Request, head string) error {
	r := was
	r.end(Merged, "")
	r.MergedInto = head
	if err := t.save(ev, was, &r); err != nil {
		return err
	}
	return t.exec(`UPDATE pa_requests SET merged_into = ? WHERE merged_into = ?`, head, was.ID)
}

// posted closes the request whose answer is in the conversation now.
func (s *Store) posted(ctx context.Context, id string) (Request, error) {
	return s.change(ctx, evPosted, id, func(_ *tx, r *Request) error { r.afterPost(""); return nil })
}

// afterPost ends a request that has nothing left to post. The text of a turn that failed or was
// stopped isn't an answer, so the request ends like the turn.
func (r *Request) afterPost(failure string) {
	switch r.Reason {
	case TurnFailed:
		r.State = Failed
	case TurnStopped:
		r.State = Cancelled
	default:
		r.State, r.Reason = Done, ""
		if failure != "" {
			r.State, r.Reason = Failed, failure
		}
	}
	r.Attempts = 0
	if r.noticeIs != noticeDue {
		r.Next = time.Time{}
	}
}

// notPosted waits for the next step, or gives up: when the steps are used up, or at once if the
// messenger refuses the text for good.
func (s *Store) notPosted(ctx context.Context, id string, forGood bool, detail string) (Request, error) {
	return s.change(ctx, evPostFailed, id, func(t *tx, r *Request) error {
		if !forGood && r.Attempts < len(PostRetries) {
			r.Next = t.now.Add(PostRetries[r.Attempts])
			r.Attempts++
			return nil
		}
		reason := PostFailed
		if forGood {
			reason = PostRefused
		}
		if r.afterPost(reason); r.Reason == reason {
			t.tell(r, detail)
		}
		return nil
	})
}

// notices returns the requests of an assistant whose notice isn't posted yet. The text of a turn
// comes before the notice about it.
func (s *Store) notices(ctx context.Context, botID string) ([]Request, error) {
	return s.list(ctx, s.db.Reader(), `bot_id = ? AND notice_state = 'due' AND state <> 'posting' AND next_attempt_at IS NOT NULL`, botID)
}

// noticeResult records one attempt to post the notice r had. After the last one the next start tries
// again.
func (s *Store) noticeResult(ctx context.Context, was Request, told bool) error {
	return s.write(ctx, func(t *tx) error {
		if told {
			return t.exec(`UPDATE pa_requests SET notice_state = 'sent', attempts = 0, next_attempt_at = NULL, updated_at = ?
				WHERE id = ? AND notice_state = 'due' AND epoch = ? AND reason = ?`, stamp(t.now), was.ID, was.Epoch, was.Reason)
		}
		var next time.Time
		if was.Attempts < len(PostRetries) {
			next = t.now.Add(PostRetries[was.Attempts])
		}
		return t.exec(`UPDATE pa_requests SET attempts = ?, next_attempt_at = ?, updated_at = ?
			WHERE id = ? AND notice_state = 'due' AND epoch = ? AND reason = ?`, was.Attempts+1, stamp(next), stamp(t.now), was.ID, was.Epoch, was.Reason)
	})
}
