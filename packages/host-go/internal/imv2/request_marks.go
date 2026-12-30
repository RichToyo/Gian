package imv2

import (
	"context"
	"sync"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest"
)

// The status mark says why a message wasn't answered. What the agent said itself comes first.
var whyNot = map[string]string{
	parequest.NotDelivered:  "The assistant couldn't be reached.",
	parequest.TooOften:      errTooOften.Error(),
	parequest.TooOld:        errMissed.Error(),
	parequest.UnknownResult: "It is unknown whether the assistant got this message.",
	parequest.TurnFailed:    "failed",
	parequest.TurnStopped:   "stopped",
	parequest.NoReply:       "The assistant got this while it was working on something else, and wrote no answer here. Send it again if you still need one.",
	parequest.PostFailed:    "The answer couldn't be posted.",
	parequest.PostRefused:   "The answer couldn't be posted.",
	"":                      "cancelled",
}

const interrupted = "Gian was closed while the assistant was working on this. Send it again if you still need an answer."

// requestMarks shows on the messages how far their requests are. The store tells it about every
// change, so nothing else sets the mark of a message.
type requestMarks struct {
	*Requests
	mu    sync.Mutex            // held from reading a request until its mark is set
	turns map[string]*shownTurn // by session, those that have messages
}

// shownTurn is what an agent does in its turn right now.
type shownTurn struct {
	id     string
	number int
	phase  im.ReceiptPhase
}

// changed comes with every change of a request, in order.
func (m *requestMarks) changed(was, is parequest.Request, detail string) {
	ctx := context.Background()
	m.mu.Lock()
	defer m.mu.Unlock()
	if is.State == parequest.Running && was.TurnID != is.TurnID {
		m.follow(ctx, is.TurnID)
	}
	if was.MessageID != "" && was.MessageID != is.MessageID {
		m.rt.dropReceipt(is.ConversationID, was.MessageID, m.member(is.BotID).MemberID)
	}
	head := is
	if is.State == parequest.Merged {
		var err error
		if head, err = m.store.Get(ctx, is.MergedInto); err != nil {
			m.warn("mark not set", err)
			return
		}
	}
	// The agent refused the turn; the message is back in the session's queue.
	m.set(ctx, is, head, is.State == parequest.Queued && was.State == parequest.Running, detail)
	if was.State != "" && is.State != parequest.Merged {
		m.setOthers(ctx, is, false, detail)
	}
	if !is.Finished.IsZero() {
		m.takeFresh(is.ID)
	}
}

// waits comes after a hand-over that worked. If no turn started, the message waits in the session's
// queue.
func (m *requestMarks) waits(ctx context.Context, id string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if r, err := m.store.Get(ctx, id); err == nil && r.State == parequest.Queued && r.Next.IsZero() {
		m.set(ctx, r, r, true, "")
		m.setOthers(ctx, r, true, "")
	}
}

// restore shows what a start found out.
func (m *requestMarks) restore(ctx context.Context, open []parequest.Request) {
	m.mu.Lock()
	defer m.mu.Unlock()
	heads := map[string]parequest.Request{}
	for _, r := range open {
		heads[r.ID] = r
	}
	for _, r := range open {
		head := r
		if r.MergedInto != "" {
			head = heads[r.MergedInto]
		}
		m.set(ctx, r, head, head.State == parequest.Queued && head.Next.IsZero(), "")
	}
}

func (m *requestMarks) setOthers(ctx context.Context, head parequest.Request, inQueue bool, detail string) {
	group, err := m.store.Group(ctx, head.ID)
	if err != nil {
		m.warn("mark not set", err)
	}
	for _, r := range group {
		if r.ID != head.ID {
			m.set(ctx, r, head, inQueue, detail)
		}
	}
}

// set shows on a message where its answer stands. head is the request that is answered for it.
func (m *requestMarks) set(ctx context.Context, r, head parequest.Request, inQueue bool, detail string) {
	phase := im.PhasePickedUp
	rec := im.Receipt{MessageID: r.MessageID, BotMemberID: m.member(r.BotID).MemberID, Phase: &phase, Request: &im.RequestInfo{
		ID: r.ID, Epoch: head.Epoch, State: string(head.State), Reason: head.Reason,
		Retry: head.State == parequest.Failed || head.State == parequest.Expired,
	}}
	switch head.State {
	case parequest.Queued:
		if inQueue {
			queued := im.DispatchQueued
			rec.Dispatch = &queued
		}
	case parequest.Running:
		phase = im.PhaseWorking
		for _, t := range m.turns {
			if t.id == head.TurnID {
				phase = t.phase
			}
		}
	case parequest.Posting:
		phase = im.PhaseWorking
	case parequest.Done:
		phase = im.PhaseDone
	case parequest.Failed, parequest.Expired, parequest.Cancelled:
		phase = im.PhaseFailed
		rec.StatusDetail = m.why(ctx, head, detail)
		if head.State == parequest.Cancelled && head.Reason == "" {
			cancelled := im.DispatchCancelled
			rec.Dispatch = &cancelled
		}
	}
	m.rt.setReceipt(r.ConversationID, rec)
}

func (m *requestMarks) why(ctx context.Context, r parequest.Request, detail string) string {
	if r.Reason == parequest.TurnFailed || r.Reason == parequest.TurnStopped {
		const query = `SELECT COALESCE(json_extract(CASE WHEN json_valid(error_json) THEN error_json END, '$.message'), '') FROM turns WHERE id = ?`
		_ = m.opt.DB.Reader().QueryRowContext(ctx, query, r.TurnID).Scan(&detail)
		if detail == parequest.Interrupted {
			detail = interrupted
		}
	}
	if detail == "" {
		detail = whyNot[r.Reason]
	}
	return detail
}

// follow remembers a turn whose steps are shown.
func (m *requestMarks) follow(ctx context.Context, turnID string) {
	t := &shownTurn{id: turnID, phase: im.PhaseWorking}
	var sessionID string
	if err := m.opt.DB.Reader().QueryRowContext(ctx, `SELECT session_id, turn_number FROM turns WHERE id = ?`, turnID).Scan(&sessionID, &t.number); err != nil {
		return
	}
	if old := m.turns[sessionID]; old == nil || old.id != turnID {
		m.turns[sessionID] = t
	}
}

// Activity comes with the steps of all turns, of every session. Most are no news.
func (q *Requests) Activity(ctx context.Context, sessionID string, number int, phase im.ReceiptPhase) {
	m := &q.marks
	m.mu.Lock()
	defer m.mu.Unlock()
	t := m.turns[sessionID]
	if t == nil || t.number != number || t.phase == phase {
		return
	}
	t.phase = phase
	rs, err := m.store.InTurn(ctx, t.id)
	if err != nil {
		m.warn("mark not set", err)
	}
	for _, r := range rs {
		if r.State == parequest.Running {
			m.set(ctx, r, r, false, "")
		}
	}
}

// setReceipt stores a receipt as it is. Listeners are told if there is something new to show.
func (r *Runtime) setReceipt(convID string, rec im.Receipt) {
	rec.UpdatedAt = im.FormatTimestamp(time.Now())
	r.mu.Lock()
	byConv := r.receipts[convID]
	if byConv == nil {
		byConv = make(map[string]im.Receipt)
		r.receipts[convID] = byConv
	}
	key := receiptKey(rec.MessageID, rec.BotMemberID)
	old, known := byConv[key]
	byConv[key] = rec
	r.mu.Unlock()
	if !known || !sameMark(old, rec) {
		r.announceReceipt(convID, rec)
	}
}

func sameMark(a, b im.Receipt) bool {
	mark := func(r im.Receipt) (m struct {
		phase    im.ReceiptPhase
		dispatch im.DispatchState
		request  im.RequestInfo
		detail   string
	}) {
		if m.detail = r.StatusDetail; r.Phase != nil {
			m.phase = *r.Phase
		}
		if r.Dispatch != nil {
			m.dispatch = *r.Dispatch
		}
		if r.Request != nil {
			m.request = *r.Request
			m.request.State = "" // the phase says enough
		}
		return m
	}
	return mark(a) == mark(b)
}

func (r *Runtime) dropReceipt(convID, messageID, memberID string) {
	r.mu.Lock()
	delete(r.receipts[convID], receiptKey(messageID, memberID))
	r.mu.Unlock()
}
