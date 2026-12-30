package slackbridge

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"sync"
	"time"

	c "github.com/RichToyo/Gian-IM/pkg/contract"
)

// How long an event is retried. Tries while this computer is offline don't
// count as attempts, only the age ends them.
const (
	outboundMaxAge      = 24 * time.Hour
	outboundMaxAttempts = 20 // about an hour
	outboundMaxNotReady = 8  // about two minutes
	outboundMaxDelay    = 5 * time.Minute
	// A slow request may still arrive in Slack after it was given up here.
	outboundUnclearDelay = 5 * time.Second
)

// deliveryClock is the time source of the retries (replaced in tests).
type deliveryClock interface {
	Now() time.Time
	// After returns a channel that fires after d, and a function to stop it.
	After(d time.Duration) (<-chan time.Time, func())
}

type systemClock struct{}

func (systemClock) Now() time.Time { return time.Now() }
func (systemClock) After(d time.Duration) (<-chan time.Time, func()) {
	t := time.NewTimer(d)
	return t.C, func() { t.Stop() }
}

// outboundRun delivers local events to Slack while the bridge runs. Reading
// events only stores them. Each conversation has its own lane, which sends the
// stored events one after the other: a slow or failing channel holds up
// neither the others nor the reading.
type outboundRun struct {
	m        *Manager
	ctx      context.Context
	startSeq int64 // newest event when the bridge started

	mu    sync.Mutex
	lanes map[string]chan struct{}
}

func (m *Manager) currentOutbound() *outboundRun {
	m.outboundMu.Lock()
	defer m.outboundMu.Unlock()
	return m.outbound
}

// wake starts the lane of a conversation or ends its current wait.
func (r *outboundRun) wake(conversationID string, start bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if lane, ok := r.lanes[conversationID]; ok {
		select {
		case lane <- struct{}{}:
		default:
		}
		return
	}
	if !start || r.ctx.Err() != nil {
		return
	}
	lane := make(chan struct{}, 1)
	r.lanes[conversationID] = lane
	r.m.runWG.Add(1)
	go func() {
		defer r.m.runWG.Done()
		r.runLane(conversationID, lane)
	}()
}

// next returns the oldest waiting event, and ends the lane if there is none.
func (r *outboundRun) next(conversationID string) (outboundEvent, bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	e, ok, err := r.m.store.NextOutbound(conversationID)
	if err == nil && !ok {
		// Under the lock: an event stored after this look finds no lane and starts one.
		delete(r.lanes, conversationID)
	}
	return e, ok, err
}

func (r *outboundRun) runLane(conversationID string, woken <-chan struct{}) {
	m := r.m
	storeFailures := 0
	for r.ctx.Err() == nil {
		e, ok, err := r.next(conversationID)
		if err != nil {
			storeFailures++
			m.logger.Warn("slackbridge outbound queue unavailable", "conversation", conversationID, "error", SanitizeError(err))
			if !r.sleep(outboundDelay(storeFailures), nil) {
				return
			}
			continue
		}
		storeFailures = 0
		if !ok {
			return
		}
		if wait := e.NextTry.Sub(m.clock.Now()); wait > 0 {
			if !r.sleep(wait, woken) {
				return
			}
			continue
		}
		err = m.deliverOutbound(r.ctx, r, &e)
		if r.ctx.Err() != nil {
			// The row still says what was sent, so the next start goes on from there.
			return
		}
		if err := m.finishAttempt(r, &e, err); err != nil {
			m.logger.Warn("slackbridge outbound queue not saved", "seq", e.Seq, "error", SanitizeError(err))
			if !r.sleep(outboundDelay(1), nil) {
				return
			}
		}
	}
}

func (r *outboundRun) sleep(d time.Duration, woken <-chan struct{}) bool {
	fire, stop := r.m.clock.After(d)
	defer stop()
	select {
	case <-r.ctx.Done():
		return false
	case <-woken:
	case <-fire:
	}
	return true
}

func outboundDelay(tries int) time.Duration {
	return min(time.Second<<min(max(tries, 1)-1, 10), outboundMaxDelay)
}

// spent reports whether a failure with this verdict was the event's last attempt.
func (e *outboundEvent) spent(v verdict, now time.Time) bool {
	switch {
	case v.kind == verdictRefused || now.Sub(e.At) >= outboundMaxAge:
		return true
	case v.kind == verdictOffline:
		return false
	case v.kind == verdictNotReady:
		return e.Attempts+1 >= outboundMaxNotReady
	}
	return e.Attempts+1 >= outboundMaxAttempts
}

func (m *Manager) judge(err error) verdict {
	v := judgeDelivery(err)
	if errors.Is(err, errNoSlackApp) && m.workspaceSynced() {
		v.kind = verdictRefused
	}
	return v
}

// finishAttempt removes a delivered event, plans the next attempt, or gives up.
func (m *Manager) finishAttempt(r *outboundRun, e *outboundEvent, err error) error {
	if err == nil {
		if e.WaitingFor == verdictOffline.String() {
			m.retryOffline()
		}
		return m.store.DeleteOutbound(e.Seq)
	}
	now := m.clock.Now()
	v := m.judge(err)
	attrs := []any{"seq", e.Seq, "type", string(e.Type), "conversation", e.ConversationID, "message", e.MessageID,
		"result", v.kind.String(), "code", ClassifyErrorCode(err), "error", SanitizeError(err)}
	if e.spent(v, now) {
		m.logger.Error("slackbridge event did not reach Slack", append(attrs, "attempts", e.Attempts+1, "age", now.Sub(e.At).Round(time.Second).String())...)
		if e.Type == c.MessageCreated {
			m.noteUndelivered(e.ConversationID, undeliveredReason(err), ClassifyErrorCode(err))
		}
		return m.store.DeleteOutbound(e.Seq)
	}
	e.Tries++
	if v.kind != verdictOffline {
		e.Attempts++
	}
	delay := max(outboundDelay(e.Tries), v.retryAfter)
	if v.kind == verdictUnclear || e.State.Unclear {
		delay = max(delay, outboundUnclearDelay)
	}
	e.NextTry = now.Add(delay)
	e.WaitingFor = v.kind.String()
	m.logger.Warn("slackbridge event will be sent again", append(attrs, "attempt", e.Attempts, "retry_in", delay.String())...)
	return m.store.SaveOutbound(*e)
}

// retryOffline ends the waiting time of events that couldn't leave this
// computer, because the connection to Slack is back.
func (m *Manager) retryOffline() {
	r := m.currentOutbound()
	if r == nil {
		return
	}
	if err := m.store.ExpediteOutbound("", verdictOffline.String()); err != nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, lane := range r.lanes {
		select {
		case lane <- struct{}{}:
		default:
		}
	}
}

// retryConversation ends the waiting time of one conversation, because Slack
// has just told what its events were waiting for.
func (m *Manager) retryConversation(conversationID string) {
	if conversationID == "" || m.store.ExpediteOutbound(conversationID, "") != nil {
		return
	}
	if r := m.currentOutbound(); r != nil {
		r.wake(conversationID, false)
	}
}

// --- Reading local events ---

func (m *Manager) runLocalIMLoop(ctx context.Context, startSeq int64) {
	if m.host.LocalClient() == nil {
		return
	}
	run := &outboundRun{m: m, ctx: ctx, startSeq: startSeq, lanes: make(map[string]chan struct{})}
	m.outboundMu.Lock()
	m.outbound = run
	m.outboundMu.Unlock()

	backoff := time.Second
	const maxBackoff = 15 * time.Second
	for {
		healthy, err := run.follow()
		if ctx.Err() != nil {
			return
		}
		if healthy {
			backoff = time.Second
		}
		m.logger.Warn("slackbridge local IM events interrupted", "error", SanitizeError(err))
		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		backoff = min(backoff*2, maxBackoff)
	}
}

// follow stores events from the last known position on, until something fails.
// It never moves the position past an event that it couldn't read or store.
func (r *outboundRun) follow() (healthy bool, err error) {
	m, lc := r.m, r.m.host.LocalClient()
	ctx, cancel := context.WithCancel(r.ctx)
	defer cancel()
	live, err := lc.Subscribe(ctx)
	if err != nil {
		return false, err
	}
	companyID := m.host.LocalCompanyID()
	if r.startSeq < 0 {
		if r.startSeq, err = lc.LatestSeq(ctx, companyID); err != nil {
			r.startSeq = -1
			return false, err
		}
	}
	from, err := m.outboundFrom(r.startSeq)
	if err != nil {
		return false, err
	}
	position, err := m.store.GetLastEventSeq()
	if err != nil {
		return false, err
	}
	// Initialize last_event_seq on first run so historical messages are not unexpectedly replayed.
	if position == 0 && r.startSeq > 0 {
		position = r.startSeq
		if err := m.store.SetLastEventSeq(position); err != nil {
			return false, err
		}
	}
	waiting, err := m.store.OutboundConversations()
	if err != nil {
		return false, err
	}
	for _, id := range waiting {
		r.wake(id, true)
	}

	// Catch up any missed local events since last_event_seq.
	const page = 100
	for {
		batch, err := lc.ListEvents(ctx, companyID, position, page)
		if err != nil {
			return true, err
		}
		if len(batch) > 0 {
			if position, err = r.take(batch, from, position); err != nil {
				return true, err
			}
		}
		if len(batch) < page {
			break
		}
	}
	for {
		select {
		case <-ctx.Done():
			return true, ctx.Err()
		case ev, ok := <-live:
			if !ok {
				return true, errors.New("event stream ended")
			}
			if ev.Seq <= position {
				continue
			}
			if position, err = r.take([]c.Event{ev}, from, position); err != nil {
				return true, err
			}
		}
	}
}

// outboundFrom returns the event from which on messages are sent. It is set
// once, at the first start of a version with the outbound table: what earlier
// versions lost, or left behind while they were off, stays out of Slack.
func (m *Manager) outboundFrom(startSeq int64) (int64, error) {
	raw, ok, err := m.store.GetSyncState(syncKeyOutboundFrom)
	if err != nil {
		return 0, err
	}
	if ok {
		return strconv.ParseInt(raw, 10, 64)
	}
	return startSeq, m.store.SetSyncState(syncKeyOutboundFrom, strconv.FormatInt(startSeq, 10))
}

// take stores the events that concern Slack, together with the new position.
func (r *outboundRun) take(batch []c.Event, from, position int64) (int64, error) {
	var events []outboundEvent
	tooOld := 0
	next := position
	for _, ev := range batch {
		if ev.Seq <= position {
			continue
		}
		next = max(next, ev.Seq)
		e, outcome := r.outboundEvent(ev, from)
		switch outcome {
		case takeEvent:
			events = append(events, e)
		case skipOldMessage:
			tooOld++
		}
	}
	if tooOld > 0 {
		r.m.logger.Info("slackbridge left older messages out of Slack", "messages", tooOld)
	}
	if next == position {
		return position, nil
	}
	if err := r.m.store.QueueOutbound(events, next); err != nil {
		return position, err
	}
	for _, e := range events {
		r.wake(e.ConversationID, true)
	}
	return next, nil
}

type takeOutcome int

const (
	skipEvent takeOutcome = iota
	skipOldMessage
	takeEvent
)

func (r *outboundRun) outboundEvent(ev c.Event, from int64) (outboundEvent, takeOutcome) {
	now := r.m.clock.Now()
	e := outboundEvent{Seq: ev.Seq, ConversationID: ev.ConversationID, Type: ev.Type, At: ev.CreatedAt}
	if e.At.IsZero() || e.At.After(now) {
		e.At = now
	}
	switch ev.Type {
	case c.MessageCreated, c.MessageUpdated, c.MessageDeleted, c.ReactionUpdated:
		var msg c.Message
		if err := json.Unmarshal(ev.Payload, &msg); err != nil {
			r.m.logger.Warn("slackbridge local event unreadable", "seq", ev.Seq, "type", string(ev.Type), "error", SanitizeError(err))
			return e, skipEvent
		}
		if msg.ID == "" {
			return e, skipEvent
		}
		e.MessageID, e.ConversationID = msg.ID, msg.ConversationID
		if ev.Type == c.MessageCreated {
			if strings.HasPrefix(msg.ClientMsgID, "slk-") {
				return e, skipEvent
			}
			if ev.Seq <= from || now.Sub(e.At) >= outboundMaxAge {
				return e, skipOldMessage
			}
		}
	case c.ConversationCreated, c.ConversationUpdated, c.MemberUpdated, c.MemberRemoved:
		// Channels are only provisioned for events of the current run.
		if ev.Seq <= r.startSeq {
			return e, skipEvent
		}
		e.Payload = string(ev.Payload)
	default:
		return e, skipEvent
	}
	if e.ConversationID == "" || !r.m.host.IsLocalConversation(e.ConversationID) {
		return e, skipEvent
	}
	return e, takeEvent
}

// --- Sending ---

// deliverOutbound makes one attempt at a stored event. It works from the
// message as it is now: a message that was edited or deleted while it waited
// is sent in its latest form, or not at all.
func (m *Manager) deliverOutbound(ctx context.Context, r *outboundRun, e *outboundEvent) error {
	if e.Type == c.ConversationCreated || e.Type == c.ConversationUpdated || e.Type == c.MemberUpdated || e.Type == c.MemberRemoved {
		ev := c.Event{Seq: e.Seq, ConversationID: e.ConversationID, Type: e.Type, Payload: json.RawMessage(e.Payload)}
		return m.handleGianEvent(ctx, ev, e.Seq > r.startSeq)
	}
	d := &delivery{m: m, event: e}
	msg, err := m.host.LocalClient().GetMessage(ctx, e.ConversationID, e.MessageID)
	if err != nil {
		var local *c.Error
		if !errors.As(err, &local) || local.Code != c.NotFound {
			return err
		}
		if e.Type != c.MessageDeleted {
			return nil
		}
		msg = c.Message{ID: e.MessageID, ConversationID: e.ConversationID}
	}
	switch e.Type {
	case c.MessageCreated:
		if msg.DeletedAt != nil {
			return m.confirmDeleted(ctx, d, msg)
		}
		return m.mirrorMessage(ctx, d, msg, true)
	case c.MessageUpdated:
		if msg.DeletedAt != nil {
			return nil
		}
		return m.handleGianMessageUpdated(ctx, d, msg)
	case c.MessageDeleted:
		return m.handleGianMessageDeleted(ctx, d, msg)
	case c.ReactionUpdated:
		return m.handleGianReactionUpdated(ctx, d, msg)
	}
	return nil
}

// delivery is one attempt at a stored event. A nil delivery stands for a
// direct call with nothing stored behind it, so there is no later attempt.
type delivery struct {
	m     *Manager
	event *outboundEvent
	part  string // the part of the message that is sent next
}

// again reports whether another attempt follows after this error.
func (d *delivery) again(err error) bool {
	return d != nil && err != nil && !d.event.spent(d.m.judge(err), d.m.clock.Now())
}

// workingOn reports whether earlier attempts already began with this message.
func (d *delivery) workingOn(messageID string) bool {
	return d != nil && messageID != "" && d.event.State.Message == messageID
}

// begin makes a message the current one. Switching to another message or
// another Slack channel forgets the earlier progress.
func (d *delivery) begin(messageID, channel, thread string) {
	if d == nil {
		return
	}
	d.part = ""
	if d.event.State.Message == messageID && d.event.State.Channel == channel {
		return
	}
	d.event.State = sendState{Message: messageID, Channel: channel, Thread: thread}
}

// sending stores that a request which posts to Slack is about to go out. If
// its result stays unknown, the next attempt looks for it before it sends again.
func (d *delivery) sending(kind, text string, files []string) error {
	if d == nil {
		return nil
	}
	now := d.m.clock.Now().UnixMilli()
	s := &d.event.State
	if s.Since == 0 || s.Part != d.part {
		s.Since = now
	}
	s.Unclear, s.Part, s.Kind, s.Files, s.Until = true, d.part, kind, files, now
	s.Text = textFingerprint(text)
	return d.m.store.SaveOutbound(*d.event)
}

// answered notes a definite answer. After an unclear one the mark stays.
func (d *delivery) answered(err error) {
	if d == nil || err == nil {
		return
	}
	s := &d.event.State
	s.Until = d.m.clock.Now().UnixMilli()
	if d.m.judge(err).kind != verdictUnclear {
		s.Unclear = false
	}
}

// landed notes that Slack has a part of the message, and that it is stored.
func (d *delivery) landed(part string) error {
	if d == nil {
		return nil
	}
	d.event.State.Unclear = false
	if part != "" {
		d.event.State.Done = append(d.event.State.Done, part)
	}
	return d.m.store.SaveOutbound(*d.event)
}

func (d *delivery) done(part string) bool {
	if d == nil {
		return false
	}
	for _, p := range d.event.State.Done {
		if p == part {
			return true
		}
	}
	return false
}
