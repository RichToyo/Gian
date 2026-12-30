package pa

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

// Delivery of stored events.
//
// A Worker's report or request, an owner's answer and everything held while an assistant was
// paused is first stored in pa_events and then sent to the assistant's conversation. The event
// stays open until the assistant really has it. payload_json.delivery_state says where it is:
//
//	held_paused    the assistant is paused; resuming it turns this into held_retry
//	held_retry     not sent yet, or the last attempt surely did not arrive
//	sending        being sent as delivery wake_delivery_id
//	delivered      the assistant has it (a turn started with it, or its queue holds it)
//	undeliverable  given up; delivery_error says why
//	obsolete       nothing to deliver any more, for example an approval that was answered
//
// "sending" and the delivery ID are committed before the message goes out. After a crash the
// delivery record then says whether the message left: no record means it did not and it can be
// sent again, any other record means it did or may have, and it is never sent twice.
const (
	deliveryHeldPaused    = "held_paused"
	deliveryHeldRetry     = "held_retry"
	deliverySending       = "sending"
	deliveryDelivered     = "delivered"
	deliveryUndeliverable = "undeliverable"
	deliveryObsolete      = "obsolete"
)

const (
	// eventDeliveryLimit is how long Gian keeps trying to deliver a stored event, and how old
	// something from before a restart may be to still be reported. It spans a weekend.
	eventDeliveryLimit = 72 * time.Hour
	// maxEventsPerMessage bounds how many stored events one message carries.
	maxEventsPerMessage = 20
	// defaultRequestWait is how long a Worker's request waits for the assistant before the
	// owner sees it too. The delivery goes on meanwhile.
	defaultRequestWait = 15 * time.Second
)

// eventRetryDelays are the waits after failed attempts. When they are used up, the next attempts
// come with a new event, a finished turn of the assistant, a ready agent or the next Host start.
var eventRetryDelays = []time.Duration{5 * time.Second, 30 * time.Second, 2 * time.Minute, 10 * time.Minute}

const eventStateSQL = `json_extract(CASE WHEN json_valid(payload_json) THEN payload_json END, '$.delivery_state')`

// eventOutbox holds what is only known in memory: who has open events, whose turn it is to
// send, and when to try again.
type eventOutbox struct {
	mu        sync.Mutex
	bots      map[string]*botOutbox
	running   bool // RunEventDelivery is active: only then are retries scheduled
	due       map[string]bool
	active    int // deliveries that RunEventDelivery started and that are not done
	signal    chan struct{}
	afterFunc func(time.Duration, func()) func() bool
}

type botOutbox struct {
	sending bool            // one sender per assistant keeps the order and prevents doubles
	waiters []chan struct{} // closed after the next pass
	open    bool
	since   string // no open event is older than this; "" looks at every stored event
	noted   string // oldest event stored since the current pass began
	failed  int    // failed attempts in a row
	stop    func() bool
}

func (o *eventOutbox) bot(botID string) *botOutbox {
	b := o.bots[botID]
	if b == nil {
		b = &botOutbox{}
		o.bots[botID] = b
	}
	return b
}

// noteOpenEvent records that botID has an event to deliver that was stored at createdAt.
func (e *Engine) noteOpenEvent(botID, createdAt string) {
	since := eventSince(createdAt)
	e.outbox.mu.Lock()
	defer e.outbox.mu.Unlock()
	b := e.outbox.bot(botID)
	b.open = true
	b.since = min(b.since, since)
	if b.noted == "" || since < b.noted {
		b.noted = since
	}
}

// Keep new arrivals behind earlier switch messages even after the session
// binding changed (or the owner changed their mind). Skip the query normally.
func (e *Engine) hasSwitchMessages(ctx context.Context, botID string) (bool, error) {
	o := &e.outbox
	o.mu.Lock()
	b := o.bots[botID]
	if b == nil || !b.open {
		o.mu.Unlock()
		return false, nil
	}
	since := b.since
	o.mu.Unlock()
	var waiting bool
	err := e.db.Reader().QueryRowContext(ctx, `
		SELECT EXISTS(SELECT 1 FROM pa_events WHERE bot_id=? AND created_at>=? AND kind='bot.message'
			AND `+eventStateSQL+` IN (?, ?) AND json_extract(payload_json,'$.wait_for_idle')=1)
	`, botID, since, deliveryHeldRetry, deliverySending).Scan(&waiting)
	return waiting, err
}

// Unlike a proxy-ready notification, a terminal turn during a send must
// schedule another pass: the sender may have just observed a busy session.
func (e *Engine) botTurnEnded(ctx context.Context, botID string) {
	o := &e.outbox
	o.mu.Lock()
	b := o.bots[botID]
	if b == nil || !b.open {
		o.mu.Unlock()
		return
	}
	b.failed = 0
	o.mu.Unlock()
	e.deliverSoon(ctx, botID)
}

// eventSince cuts a timestamp to whole seconds, so that it sorts before every timestamp of the
// same second however many fraction digits that one has.
func eventSince(createdAt string) string {
	if len(createdAt) < len("2006-01-02T15:04:05") {
		return "0"
	}
	return createdAt[:len("2006-01-02T15:04:05")]
}

// RunEventDelivery sends what is still open and retries until ctx is done.
func (e *Engine) RunEventDelivery(ctx context.Context) {
	o := &e.outbox
	o.mu.Lock()
	o.running = true
	for botID, b := range o.bots {
		if b.open {
			o.due[botID] = true
		}
	}
	o.mu.Unlock()
	var wg sync.WaitGroup
	defer func() {
		o.mu.Lock()
		o.running = false
		for _, b := range o.bots {
			if b.stop != nil {
				b.stop()
				b.stop = nil
			}
		}
		o.mu.Unlock()
		wg.Wait()
	}()
	for {
		o.mu.Lock()
		due := o.due
		o.due = map[string]bool{}
		o.active += len(due)
		o.mu.Unlock()
		for botID := range due {
			wg.Add(1)
			go func() {
				defer wg.Done()
				e.DeliverOpenEvents(ctx, botID)
				o.mu.Lock()
				o.active--
				o.mu.Unlock()
			}()
		}
		select {
		case <-ctx.Done():
			return
		case <-o.signal:
		}
	}
}

// AgentReady retries the open events of the assistant that uses sessionID, or of every
// assistant when sessionID is empty. It does nothing while a delivery is under way, because an
// attempt itself may start the agent.
func (e *Engine) AgentReady(ctx context.Context, sessionID string) {
	botID := ""
	if sessionID != "" {
		bot, err := e.GetBotBySessionID(ctx, sessionID)
		if err != nil {
			return
		}
		botID = bot.ID
	}
	o := &e.outbox
	o.mu.Lock()
	defer o.mu.Unlock()
	for id, b := range o.bots {
		if b.open && !b.sending && (botID == "" || botID == id) {
			b.failed = 0
			e.dueLocked(id)
		}
	}
}

func (e *Engine) dueLocked(botID string) {
	o := &e.outbox
	if !o.running {
		return
	}
	o.due[botID] = true
	select {
	case o.signal <- struct{}{}:
	default:
	}
}

func (e *Engine) retryLocked(botID string, delay time.Duration) {
	o := &e.outbox
	if o.running {
		o.bot(botID).stop = o.afterFunc(delay, func() {
			o.mu.Lock()
			defer o.mu.Unlock()
			e.dueLocked(botID)
		})
	}
}

// The bus is best effort. A missed turn end must not strand a held
// message until restart. The normal completion path cancels this timer.
func (e *Engine) recheckIdle(botID string) {
	e.outbox.mu.Lock()
	defer e.outbox.mu.Unlock()
	e.retryLocked(botID, 30*time.Second)
}

// DeliverOpenEvents sends the open events of one assistant, oldest first. If another call is
// already sending, it makes that one look again. The returned channel closes when every event
// stored before the call was tried.
func (e *Engine) DeliverOpenEvents(ctx context.Context, botID string) <-chan struct{} {
	o := &e.outbox
	done := make(chan struct{})
	o.mu.Lock()
	b := o.bot(botID)
	b.waiters = append(b.waiters, done)
	if b.sending {
		o.mu.Unlock()
		return done
	}
	b.sending = true
	retry := false
	for len(b.waiters) > 0 {
		if b.stop != nil {
			b.stop()
			b.stop = nil
		}
		waiters := b.waiters
		b.waiters, b.noted = nil, ""
		since, startedAt := b.since, eventSince(e.nowISO())
		o.mu.Unlock()
		open, failed := e.deliverPass(ctx, botID, since)
		o.mu.Lock()
		if !open {
			b.since = startedAt
			if b.noted != "" {
				b.since = min(b.since, b.noted)
			}
		}
		b.open, retry = open || b.noted != "", failed
		for _, ch := range waiters {
			close(ch)
		}
	}
	b.sending = false
	gaveUpNow := false
	if !retry {
		b.failed = 0
	} else {
		if b.failed < len(eventRetryDelays) {
			e.retryLocked(botID, eventRetryDelays[b.failed])
		}
		b.failed++
		gaveUpNow = b.failed == len(eventRetryDelays)+1
	}
	o.mu.Unlock()
	if gaveUpNow {
		e.tellOwnerUndelivered(ctx, botID)
	}
	return done
}

type openEvent struct {
	id, kind, state, createdAt string
	payload                    map[string]any
	switchMessage              *BotMessageRequest
}

func (ev openEvent) str(key string) string {
	s, _ := ev.payload[key].(string)
	return s
}

func (ev openEvent) request() bool { return isWorkerRequest(ev.kind) }

// fromConversation reports a message from the messenger that came while the assistant was paused.
// Whoever posts the answer knows it by its delivery ID.
func (ev openEvent) fromConversation() bool {
	return ev.kind == "bot.message" && ev.payload["im_wake"] == true && ev.str("delivery_id") != ""
}

func isWorkerRequest(kind string) bool { return kind == "worker.approval" || kind == "worker.question" }

func (ev openEvent) text() string {
	if text := strings.TrimSpace(ev.str("pending_text")); text != "" {
		return text
	}
	return strings.TrimSpace(ev.str("text"))
}

// loadOpenEvents returns the events botID still has to get, in the order they were stored.
func (e *Engine) loadOpenEvents(ctx context.Context, botID, since string) ([]openEvent, error) {
	rows, err := e.db.Reader().QueryContext(ctx, `
		SELECT id, kind, `+eventStateSQL+`, created_at, payload_json, turn_source FROM pa_events
		WHERE bot_id = ? AND created_at >= ? AND `+eventStateSQL+` IN (?, ?)
		ORDER BY rowid
	`, botID, since, deliveryHeldRetry, deliverySending)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []openEvent
	for rows.Next() {
		var ev openEvent
		var raw, source string
		if err := rows.Scan(&ev.id, &ev.kind, &ev.state, &ev.createdAt, &raw, &source); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(raw), &ev.payload); err != nil {
			return nil, err
		}
		if ev.kind == "bot.message" && ev.payload["wait_for_idle"] == true {
			var req BotMessageRequest
			if err := json.Unmarshal([]byte(raw), &req); err != nil {
				return nil, err
			}
			req.TurnSource, req.Busy, req.DeliveryID = source, "queue", ev.str("delivery_id")
			req.OwnerIM = ev.payload["owner_im"] == true
			req.QuietCompletion = ev.payload["quiet_completion"] == true
			req.VerifyActiveChannelOrigin = ev.payload["verify_channel"] == true
			req.TriggerKind, req.TriggerMsgID = ev.str("trigger_kind"), ev.str("trigger_msg_id")
			ev.switchMessage = &req
		}
		out = append(out, ev)
	}
	return out, rows.Err()
}

// setEvents changes the delivery fields of events, but only of those still in state from.
// A nil value removes the field.
func (e *Engine) setEvents(ctx context.Context, events []openEvent, from, to string, fields map[string]any) error {
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	tx, err := e.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	for _, ev := range events {
		if err := setEventTx(ctx, tx, ev.id, from, to, fields); err != nil {
			_ = tx.Rollback()
			return err
		}
	}
	return tx.Commit()
}

func setEventTx(ctx context.Context, tx *sql.Tx, id, from, to string, fields map[string]any) error {
	expr, args := `json_set(payload_json, '$.delivery_state', ?`, []any{to}
	var removed []string
	for key, value := range fields {
		if value == nil {
			removed = append(removed, `'$.`+key+`'`)
			if key == "pending_text" {
				removed = append(removed, `'$.pending_display_text'`)
			}
			continue
		}
		expr += `, '$.` + key + `', ?`
		args = append(args, value)
	}
	expr += `)`
	if len(removed) > 0 {
		expr = `json_remove(` + expr + `, ` + strings.Join(removed, `, `) + `)`
	}
	res, err := tx.ExecContext(ctx, `UPDATE pa_events SET payload_json = `+expr+` WHERE id = ? AND `+eventStateSQL+` = ?`,
		append(args, id, from)...)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil || n != 1 {
		return fmt.Errorf("%w: event %q is no longer %s", ErrConflict, id, from)
	}
	return nil
}

// deliverPass sends what is open. open: something still waits. failed: an attempt did not
// arrive and should be repeated.
func (e *Engine) deliverPass(ctx context.Context, botID, since string) (open, failed bool) {
	write := context.WithoutCancel(ctx)
	changed := false
	defer func() {
		if changed {
			e.publishChanged(botID)
		}
	}()
	for {
		events, err := e.loadOpenEvents(ctx, botID, since)
		if err != nil {
			return true, true
		}
		if len(events) == 0 {
			return false, false
		}
		bot, err := e.GetBot(ctx, botID)
		if errors.Is(err, ErrNotFound) {
			for _, ev := range events {
				if e.setEvents(write, []openEvent{ev}, ev.state, deliveryObsolete, map[string]any{"pending_text": nil}) != nil {
					return true, false
				}
			}
			return false, false
		}
		if err != nil {
			return true, true
		}

		// 1. An earlier attempt whose end was not recorded: the Host stopped in between.
		if claimed := firstClaimed(events); len(claimed) > 0 {
			arrived, err := e.deliveryArrived(ctx, claimed[0].str("wake_delivery_id"))
			if err != nil {
				return true, true
			}
			switch arrived {
			case arrivedNo:
				err = e.setEvents(write, claimed, deliverySending, deliveryHeldRetry, nil)
			case arrivedYes:
				err = e.markDelivered(write, claimed)
			default:
				err = e.markUndeliverable(write, bot, claimed, deliverySending, "the Host stopped while sending, so it may or may not have arrived")
			}
			if err != nil {
				return true, true
			}
			changed = true
			continue
		}
		if bot.Paused {
			return true, false // resuming sends them
		}

		// 2. The next message: requests first, they hold up a Worker; then the rest.
		batch, waiting, dropped, err := e.nextMessage(ctx, write, bot, events)
		if err != nil {
			return true, true
		}
		changed = changed || dropped
		if len(batch) == 0 {
			return waiting, waiting
		}
		// One turn per held message. Do not steer, coalesce, or move these
		// into the session queue (which prioritizes owner IM over channels).
		if batch[0].switchMessage != nil {
			var busy bool
			if err := e.db.Reader().QueryRowContext(ctx, `SELECT EXISTS(
				SELECT 1 FROM turns WHERE session_id=? AND status IN ('running','waiting_interaction'))
			`, bot.SessionID).Scan(&busy); err != nil {
				return true, true
			}
			if busy {
				e.recheckIdle(botID)
				return true, false
			}
		}
		sendErr := e.sendEvents(ctx, write, bot, batch)
		changed = true
		if errors.Is(sendErr, errSwitchBusy) {
			e.recheckIdle(botID)
			return true, false
		}
		if sendErr != nil {
			return true, true
		}
	}
}

func firstClaimed(events []openEvent) []openEvent {
	var out []openEvent
	for _, ev := range events {
		if ev.state == deliverySending && (len(out) == 0 || ev.str("wake_delivery_id") == out[0].str("wake_delivery_id")) {
			out = append(out, ev)
		}
	}
	return out
}

// nextMessage picks the events of the next message and closes those with nothing to deliver.
// waiting reports an event that cannot be decided right now.
func (e *Engine) nextMessage(ctx, write context.Context, bot Bot, events []openEvent) (batch []openEvent, waiting, dropped bool, err error) {
	limit := e.clock().Add(-eventDeliveryLimit)
	var requests, others []openEvent
	for _, ev := range events {
		if ev.switchMessage != nil {
			// Waiting for idle is not a failed attempt. A structured
			// message can also be valid without any plain text.
			others = append(others, ev)
			continue
		}
		since := ev.str("retry_since")
		if since == "" {
			since = ev.createdAt
		}
		if at := parseTimestampMs(since); at != 0 && at < limit.UnixMilli() {
			if err := e.markUndeliverable(write, bot, []openEvent{ev}, ev.state, "the assistant could not be reached for three days"); err != nil {
				return nil, false, dropped, err
			}
			dropped = true
			continue
		}
		if !ev.request() {
			if ev.text() != "" {
				others = append(others, ev)
				continue
			}
			if err := e.markUndeliverable(write, bot, []openEvent{ev}, ev.state, "it has no text to send"); err != nil {
				return nil, false, dropped, err
			}
			dropped = true
			continue
		}
		status, err := e.requestStatus(ctx, ev.str("interaction_id"))
		if err != nil {
			return nil, false, dropped, err
		}
		switch status {
		case "", "pending":
			requests = append(requests, ev)
		case "resolving":
			waiting = true
		default:
			if err := e.setEvents(write, []openEvent{ev}, ev.state, deliveryObsolete, map[string]any{"pending_text": nil}); err != nil {
				return nil, false, dropped, err
			}
			dropped = true
		}
	}
	batch = requests
	if len(batch) == 0 {
		batch = others
		// A message from a conversation goes alone, so that its answer finds the way back.
		if i := slices.IndexFunc(others, func(ev openEvent) bool {
			return ev.switchMessage != nil || ev.fromConversation()
		}); i == 0 {
			batch = others[:1]
		} else if i > 0 {
			batch = others[:i]
		}
	}
	if len(batch) > maxEventsPerMessage {
		batch = batch[:maxEventsPerMessage]
	}
	return batch, waiting, dropped, nil
}

// requestStatus is the status of a Worker's request, or "" if the Host has no record of it.
func (e *Engine) requestStatus(ctx context.Context, interactionID string) (string, error) {
	var status string
	err := e.db.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = ?`, interactionID).Scan(&status)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return status, err
}

// sendEvents sends one message with the given events. An error means it surely did not arrive.
func (e *Engine) sendEvents(ctx, write context.Context, bot Bot, batch []openEvent) error {
	ctx = WithBotWakeDisplay(ctx, bot.ID, batchDisplay(batch))
	attempt := 1
	if n, ok := batch[0].payload["delivery_attempts"].(float64); ok {
		attempt += int(n)
	}
	deliveryID := fmt.Sprintf("pa-event:%s:%d", batch[0].id, attempt)
	if batch[0].switchMessage != nil || batch[0].fromConversation() {
		deliveryID = batch[0].str("delivery_id") // free again after an attempt that didn't arrive
	}
	if err := e.setEvents(write, batch, deliveryHeldRetry, deliverySending, map[string]any{
		"wake_delivery_id": deliveryID, "delivery_attempts": attempt,
	}); err != nil {
		return err
	}

	sendErr := e.dispatchEvents(ctx, bot, batch, deliveryID)
	if errors.Is(sendErr, errSwitchBusy) {
		// The live driver can still be finishing after the durable turn ends.
		if err := e.setEvents(write, batch, deliverySending, deliveryHeldRetry, nil); err != nil {
			return err
		}
		return sendErr
	}
	arrived := arrivedYes
	if sendErr != nil {
		var err error
		if arrived, err = e.deliveryArrived(write, deliveryID); err != nil {
			return err // still claimed; the next pass looks at the record
		}
	}
	switch arrived {
	case arrivedYes:
		_ = e.markDelivered(write, batch) // a failure leaves the claim, which the next pass resolves
		return nil
	case arrivedUnknown:
		return e.markUndeliverable(write, bot, batch, deliverySending, "the agent did not confirm it: "+deliveryReason(sendErr))
	}
	reason := deliveryReason(sendErr)
	for _, ev := range batch {
		fields := map[string]any{"delivery_error": reason}
		if ev.str("report") != "" {
			fields["summary"] = "Not delivered to the assistant yet, Gian keeps trying (" + reason + ")"
		}
		if err := e.setEvents(write, []openEvent{ev}, deliverySending, deliveryHeldRetry, fields); err != nil {
			return err
		}
	}
	return sendErr
}

func (e *Engine) dispatchEvents(ctx context.Context, bot Bot, batch []openEvent, deliveryID string) error {
	if req := batch[0].switchMessage; req != nil {
		origin, ok, err := e.loadStoredOrigin(ctx, paEventOriginPrefix+batch[0].id)
		if err != nil {
			return err
		}
		if !ok {
			return fmt.Errorf("%w: missing held message origin", ErrConflict)
		}
		sess, err := e.ensureConversation(ctx, bot.ID, true)
		if err != nil {
			return err
		}
		_, display := e.buildTurnDisplayOrigin(ctx, req.TurnSource, origin.ChannelID, req.ChannelName, origin.RootID, req.SourceLabel, deliveryID)
		_, err = e.dispatchBotMessage(ctx, bot.ID, sess.ID, *req, origin, display, false)
		return err
	}
	parts, quiet := make([]string, 0, len(batch)), true
	origin, kind := TurnOrigin{}, batch[0].kind
	for i, ev := range batch {
		parts = append(parts, ev.text())
		quiet = quiet && (ev.payload["im_wake"] == true || ev.payload["quiet_completion"] == true)
		stored, ok, err := e.loadStoredOrigin(ctx, paEventOriginPrefix+ev.id)
		if err != nil || !ok || ev.kind == "bot.message" && !ev.fromConversation() {
			stored = TurnOrigin{Scope: SearchScopeDM}
		}
		if i > 0 && stored != origin {
			stored = TurnOrigin{Scope: SearchScopeDM} // each part names its own thread
		}
		origin = stored
		if strings.HasPrefix(kind, "worker.") != strings.HasPrefix(ev.kind, "worker.") || ev.kind == "bot.message" {
			kind = ""
		}
	}
	text := strings.Join(parts, "\n\n")
	if len(parts) > 1 {
		text = fmt.Sprintf("[Gian: %d items arrived]\n\n%s", len(parts), text)
	}

	_, sendErr := e.deliverBotEvent(ctx, bot, origin, text, kind, quiet, deliveryID)
	return sendErr
}

func deliveryReason(err error) string {
	if err == nil {
		return "unknown reason"
	}
	return trimPA(strings.TrimSpace(proxy.RedactDiagnosticText(err.Error())), 200)
}

func (e *Engine) markDelivered(ctx context.Context, events []openEvent) error {
	return e.setEvents(ctx, events, deliverySending, deliveryDelivered, map[string]any{
		"pending_text": nil, "delivery_error": nil, "summary": nil,
	})
}

// markUndeliverable gives up on events. The assistant's conversation keeps showing them to the
// owner as not delivered.
func (e *Engine) markUndeliverable(ctx context.Context, bot Bot, events []openEvent, from, reason string) error {
	for _, ev := range events {
		fields := map[string]any{"pending_text": nil, "delivery_error": reason}
		if ev.str("report") != "" {
			fields["summary"] = "Not delivered to the assistant (" + reason + "). The Worker's chat has the report"
		}
		if err := e.setEvents(ctx, []openEvent{ev}, from, deliveryUndeliverable, fields); err != nil {
			return err
		}
	}
	e.tellOwnerUndelivered(ctx, bot.ID)
	return nil
}

func (e *Engine) tellOwnerUndelivered(ctx context.Context, botID string) {
	e.writeMu.Lock()
	fn := e.onUndelivered
	e.writeMu.Unlock()
	if fn == nil {
		return
	}
	if bot, err := e.GetBot(ctx, botID); err == nil && bot.SessionID != "" {
		fn(ctx, bot.SessionID)
	}
}

// SetOnUndelivered registers what makes the owner notice that an assistant has not got an
// event: it is called with the assistant's session once the retries are used up, and when Gian
// gives up on an event.
func (e *Engine) SetOnUndelivered(fn func(ctx context.Context, botSessionID string)) {
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	e.onUndelivered = fn
}

type arrival int

const (
	arrivedNo arrival = iota
	arrivedYes
	arrivedUnknown
)

// deliveryArrived reads from the delivery record whether a message reached the agent.
func (e *Engine) deliveryArrived(ctx context.Context, deliveryID string) (arrival, error) {
	var state, turnID string
	err := e.db.Reader().QueryRowContext(ctx, `
		SELECT state, COALESCE(turn_id, '') FROM tool_deliveries WHERE id = ?
	`, deliveryID).Scan(&state, &turnID)
	if errors.Is(err, sql.ErrNoRows) {
		return arrivedNo, nil
	}
	if err != nil {
		return arrivedUnknown, err
	}
	switch state {
	case "pre_dispatch_failed":
		return arrivedNo, nil
	case "dispatching", "ambiguous":
		return arrivedUnknown, nil
	case "failed":
		// The turn was reserved but did not end well. If the agent wrote anything in it, the
		// message arrived.
		var worked bool
		err := e.db.Reader().QueryRowContext(ctx, `
			SELECT EXISTS(SELECT 1 FROM events WHERE turn_id = ? AND type NOT IN ('user_message', 'user.steer'))
		`, turnID).Scan(&worked)
		if err != nil || !worked {
			return arrivedUnknown, err
		}
	}
	return arrivedYes, nil
}

// releaseHeldEventsTx turns what was held while an assistant was paused into events to send.
func releaseHeldEventsTx(ctx context.Context, tx *sql.Tx, botID, now string) error {
	_, err := tx.ExecContext(ctx, `
		UPDATE pa_events SET payload_json = json_set(payload_json, '$.delivery_state', ?, '$.retry_since', ?)
		WHERE bot_id = ? AND `+eventStateSQL+` = ?
	`, deliveryHeldRetry, now, botID, deliveryHeldPaused)
	return err
}

// sendHeldEvents delivers what an assistant missed while it was paused, after
// releaseHeldEventsTx was committed.
func (e *Engine) sendHeldEvents(ctx context.Context, botID string) {
	e.outbox.mu.Lock()
	b := e.outbox.bot(botID)
	b.since, b.open, b.failed = "", true, 0
	e.outbox.mu.Unlock()
	e.DeliverOpenEvents(ctx, botID)
}

// sendIfResumedMeanwhile covers an event that was held because the assistant was paused, but
// stored only after it was resumed.
func (e *Engine) sendIfResumedMeanwhile(ctx context.Context, botID string) {
	bot, err := e.GetBot(ctx, botID)
	if err != nil || bot.Paused {
		return
	}
	err = func() error {
		e.writeMu.Lock()
		defer e.writeMu.Unlock()
		tx, err := e.db.Writer().BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		if err := releaseHeldEventsTx(ctx, tx, botID, e.nowISO()); err != nil {
			return err
		}
		return tx.Commit()
	}()
	if err == nil {
		e.sendHeldEvents(ctx, botID)
	}
}

// deliverAndWait sends the open events of an assistant and waits for the attempt, but no longer
// than wait. The delivery itself goes on after that.
func (e *Engine) deliverAndWait(ctx context.Context, botID string, wait time.Duration) {
	o := &e.outbox
	o.mu.Lock()
	if !o.running {
		o.mu.Unlock()
		<-e.DeliverOpenEvents(ctx, botID)
		return
	}
	tried := make(chan struct{})
	b := o.bot(botID)
	b.waiters = append(b.waiters, tried)
	e.dueLocked(botID)
	o.mu.Unlock()
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-tried:
	case <-timer.C:
	case <-ctx.Done():
	}
}

// deliverSoon sends the open events of an assistant: in the background while RunEventDelivery
// runs, otherwise right here.
func (e *Engine) deliverSoon(ctx context.Context, botID string) {
	o := &e.outbox
	o.mu.Lock()
	if o.running {
		e.dueLocked(botID)
		o.mu.Unlock()
		return
	}
	o.mu.Unlock()
	e.DeliverOpenEvents(ctx, botID)
}
