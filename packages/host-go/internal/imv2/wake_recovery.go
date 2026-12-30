package imv2

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"strings"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-IM/pkg/sdk"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imwake"
)

// localEvents names the local messenger database in the stored read positions.
const localEvents = "local"

var (
	errMissed       = errors.New("this message didn't reach the assistant before Gian ended, and by now it is too old to be answered by itself")
	errTooOften     = errors.New("Gian stopped several times while handing over this message, so it isn't tried again")
	errLaneFull     = errors.New("too many messages are waiting for this assistant")
	wakeLookupWaits = []time.Duration{250 * time.Millisecond, time.Second, 3 * time.Second}
)

// localReader follows the local messenger database. It goes on where the last run stopped, so a
// message that was stored just before Gian ended still reaches its assistant.
type localReader struct {
	*Runtime
	client     sdk.Client
	after      int64 // scan frontier, including events beyond a gap
	checkpoint int64 // contiguous prefix safe to persist
	held       bool
	latest     int64 // the newest event when this run started
	from       imwake.Position
	started    bool
	caughtUp   bool
	err        error
}

// newLocalReader finds out where to begin. A message sent after it returns isn't missed.
func newLocalReader(ctx context.Context, r *Runtime, client sdk.Client) *localReader {
	l := &localReader{Runtime: r, client: client}
	l.err = l.begin(ctx)
	return l
}

func (l *localReader) begin(ctx context.Context) error {
	latest, err := l.client.LatestSeq(ctx, DefaultLocalCompanyID)
	if err != nil {
		return err
	}
	known := false
	if l.wakeStore != nil {
		if l.from, known, err = l.wakeStore.StartReading(ctx, localEvents); err != nil {
			return err
		}
	}
	if !known || l.from.Seq > latest { // the first start with positions, or another database
		l.from.Seq = latest
	}
	l.after, l.latest, l.started = l.from.Seq, latest, true
	l.checkpoint = l.after
	return nil
}

func (l *localReader) run(ctx context.Context) {
	l.path.resume(ctx, false)
	for wait := minReconnectBackoff; ; wait = min(wait*2, maxReconnectBackoff) {
		at := l.after
		if !l.started && l.err == nil {
			l.err = l.begin(ctx)
		}
		if l.err == nil {
			l.err = l.catchUp(ctx)
		}
		if l.err == nil {
			l.err = l.follow(ctx)
		}
		if ctx.Err() != nil {
			return
		}
		l.logger.Warn("imv2 local events interrupted, going on", "error", sanitizeErr(l.err))
		l.err = nil
		if l.after > at {
			wait = minReconnectBackoff
		}
		if !sleepContext(ctx, wait) {
			return
		}
	}
}

// catchUp offers the messages that came after the stored position to their assistants.
func (l *localReader) catchUp(ctx context.Context) error {
	if l.caughtUp {
		return nil
	}
	if l.after < l.latest {
		// An older version may have run since. It handed over messages without moving the position.
		handled, err := l.wakeStore.HandledSince(ctx, l.from.At)
		if err != nil {
			return err
		}
		if err := l.each(ctx, l.latest, func(ev contract.Event) error {
			var msg contract.Message
			if ev.Type != contract.MessageCreated || json.Unmarshal(ev.Payload, &msg) != nil {
				return nil
			}
			if l.from.Stuck {
				l.from.Stuck = false
				l.logger.Error("imv2 skipped a message: every start ended while handling it", "message_id", msg.ID)
				return nil
			}
			return l.offer(ctx, msg, false, handled)
		}); err != nil {
			return err
		}
	}
	l.savePosition(ctx)
	l.caughtUp = true
	return nil
}

// follow handles what comes in until the subscription ends.
func (l *localReader) follow(ctx context.Context) error {
	handle := func(ev contract.Event) error { return l.handleEvent(ctx, ev, false) }
	ch, err := l.client.Subscribe(ctx) // starts at the newest event
	if err != nil {
		return err
	}
	if err := l.each(ctx, math.MaxInt64, handle); err != nil {
		return err
	}
	for ev := range ch {
		l.step(ctx, ev, handle)
	}
	return errors.New("the subscription ended")
}

func (l *localReader) each(ctx context.Context, until int64, handle func(contract.Event) error) error {
	const page = 200
	for {
		events, err := l.client.ListEvents(ctx, DefaultLocalCompanyID, l.after, page)
		if err != nil {
			return err
		}
		for _, ev := range events {
			if ev.Seq > until {
				return nil
			}
			if l.step(ctx, ev, handle); ctx.Err() != nil {
				return ctx.Err()
			}
		}
		if len(events) < page {
			return nil
		}
	}
}

func (l *localReader) step(ctx context.Context, ev contract.Event, handle func(contract.Event) error) {
	if ev.Seq <= l.after {
		return
	}
	err := handle(ev)
	if ctx.Err() != nil {
		return // perhaps only half done
	}
	l.after = ev.Seq
	if l.held {
		return
	}
	if err != nil {
		// Keep scanning other conversations. On restart, im_wakes deduplicates
		// each successful bot, including partial fan-out before this gap.
		l.held = true
		l.logger.Error("imv2 holding local checkpoint for replay on restart", "seq", ev.Seq, "checkpoint", l.checkpoint, "error", sanitizeErr(err))
		// Reset the crash counter: a returned error is not a reader crash.
		l.savePosition(ctx)
		return
	}
	l.checkpoint = ev.Seq
	if ev.Type == contract.MessageCreated {
		l.savePosition(ctx)
	}
}

func (l *localReader) savePosition(ctx context.Context) {
	if l.wakeStore == nil {
		return
	}
	if err := l.wakeStore.SetPosition(ctx, localEvents, l.checkpoint); err != nil {
		l.logger.Warn("imv2 read position not stored", "error", sanitizeErr(err))
	}
}

// offer hands a message to its assistants. It tries again when their conversation can't be read.
func (r *Runtime) offer(ctx context.Context, msg contract.Message, isRemote bool, handled func(botID, messageID string) bool) error {
	for try := 0; ; try++ {
		err := r.wakeForMessage(ctx, msg, isRemote, handled)
		if err == nil || ctx.Err() != nil {
			return err
		}
		if try == len(wakeLookupWaits) {
			r.logger.Error("imv2 handoff retries exhausted", "message_id", msg.ID, "conversation_id", msg.ConversationID, "error", sanitizeErr(err))
			return err
		}
		if !sleepContext(ctx, wakeLookupWaits[try]) {
			return ctx.Err()
		}
	}
}

// wakeKey names a message. One that was sent offline has no final ID yet when it is first seen.
func wakeKey(msg contract.Message, isRemote bool) string {
	if (isRemote || msg.Pending) && msg.ClientMsgID != "" {
		return strings.Join([]string{"client", msg.ConversationID, msg.Sender.ID, msg.ClientMsgID}, ":")
	}
	return msg.ID
}

// StopEvents ends everything that brings assistants new messages. Answers can still be posted
// until Close; what is not handed over by now waits for the next start.
func (r *Runtime) StopEvents(ctx context.Context) error {
	if r == nil {
		return nil
	}
	r.mu.Lock()
	r.rootCtx = nil
	cancel := r.loopCancel
	r.loopCancel = nil
	r.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	done := make(chan struct{})
	go func() {
		r.loopWG.Wait()
		close(done)
	}()
	err := r.path.stop(ctx)
	select {
	case <-done:
	case <-ctx.Done():
		err = ctx.Err()
	}
	return err
}
