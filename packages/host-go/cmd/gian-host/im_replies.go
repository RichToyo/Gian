package main

import (
	"context"
	"errors"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imv2"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imwake"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/lanes"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// imReplyMaxAge is how long after a turn its answer is still posted. It only matters when Gian
// ended before it could post, so it is generous: the answer is there, and nobody works for it.
const imReplyMaxAge = 7 * 24 * time.Hour

// A database that is busy for a moment must not cost an answer. The ID of the message comes from
// the turn, so trying again can't post it twice.
var imReplyRetryDelays = []time.Duration{time.Second, 5 * time.Second, 30 * time.Second}

const errInterrupted = "Gian was closed while the assistant was working on this. Send it again if you still need an answer."

const errUnanswered = "The assistant got this while it was working on something else, and wrote no answer here. Send it again if you still need one."

// imReplies posts what an assistant said in a turn to the conversation that asked. It listens for
// itself, so that nothing else that follows a turn can hold it up, and it closes after the
// sessions. An answer it can't post stays recorded; the next start posts it.
type imReplies struct {
	store   *sqlite.DB
	pa      *pa.Engine
	rt      *imv2.Runtime
	tracker *imWakeTracker
	wakes   *imwake.Store
	logger  *slog.Logger

	lanes *lanes.Lanes // one per assistant
	unsub func()
	done  chan struct{}

	mu      sync.Mutex
	closing bool
}

// finishedTurn is one turn whose answer is due.
type finishedTurn struct {
	bot         pa.Bot // with the session of the turn
	id          string
	status, err string

	// Only for a turn that ended before this start.
	late           bool
	started, ended time.Time
}

func newIMReplies(store *sqlite.DB, engine *pa.Engine, rt *imv2.Runtime, tracker *imWakeTracker, wakes *imwake.Store, logger *slog.Logger) *imReplies {
	return &imReplies{store: store, pa: engine, rt: rt, tracker: tracker, wakes: wakes, logger: logger, lanes: lanes.New()}
}

// start takes up what the last run left behind and listens for turns that end. It runs before
// anything can start a turn.
func (p *imReplies) start(ctx context.Context, evBus *bus.Bus) {
	if evBus != nil {
		ch, unsub := evBus.Subscribe("session:turn-finished", 1024)
		p.unsub, p.done = unsub, make(chan struct{})
		go func() {
			defer close(p.done)
			for ev := range ch {
				p.turnFinished(ev)
			}
		}()
	}
	if err := p.resume(ctx); err != nil {
		p.logger.Warn("messages waiting for an answer were not read", "error", err)
	}
}

func (p *imReplies) turnFinished(ev bus.Event) {
	m, _ := ev.Payload.(map[string]any)
	var turn finishedTurn
	turn.id, _ = m["turn_id"].(string)
	turn.status, _ = m["status"].(string)
	turn.err, _ = m["error"].(string)
	p.mu.Lock()
	closing := p.closing
	p.mu.Unlock()
	if closing && turn.status != "completed" {
		return // it ended because Gian ends; the next start says so
	}
	bots, err := p.pa.ListBots(context.Background())
	if err != nil {
		p.logger.Warn("im reply: assistants not read", "error", err)
		return
	}
	for _, b := range bots {
		if ev.SessionID != "" && b.SessionID == ev.SessionID {
			turn.bot = b
			p.file(turn)
			return
		}
	}
}

func (p *imReplies) file(turn finishedTurn) {
	if !p.lanes.Go(turn.bot.ID, func(ctx context.Context) {
		completeIMV2WakeOnTurnFinished(ctx, p.store, p.pa, p.rt, p.tracker, p.wakes, turn, p.logger)
		for p.tracker.awaitAdded(ctx, turn.bot.ID, turn.id) {
			completeIMV2WakeOnTurnFinished(ctx, p.store, p.pa, p.rt, p.tracker, p.wakes, turn, p.logger)
		}
	}) {
		p.logger.Warn("im reply: left for the next start", "bot_id", turn.bot.ID, "turn_id", turn.id)
	}
}

// resume finds out what became of the messages the assistants had when Gian ended.
func (p *imReplies) resume(ctx context.Context) error {
	open, err := p.wakes.List(ctx, imwake.Open)
	if err != nil {
		return err
	}
	for _, w := range open {
		at, err := p.wakes.Progress(ctx, w)
		if err != nil {
			return err
		}
		if at.Sent || at.Waiting {
			if err := p.wakes.Accept(ctx, w.DeliveryID); err != nil {
				return err
			}
		}
	}
	if err := p.wakes.ReopenHeld(ctx); err != nil {
		return err
	}
	accepted, err := p.wakes.List(ctx, imwake.Accepted)
	if err != nil {
		return err
	}
	bots := map[string]pa.Bot{}
	if all, err := p.pa.ListBots(ctx); err == nil {
		for _, b := range all {
			bots[b.ID] = b
		}
	}
	due := map[string]bool{}
	var turns []finishedTurn
	for _, w := range accepted {
		at, err := p.wakes.Progress(ctx, w)
		if err != nil {
			return err
		}
		bot, known := bots[w.BotID]
		ended := at.TurnID != "" && at.Status != "running" && at.Status != "waiting_interaction"
		if !known || (at.TurnID == "" && !at.Waiting && !at.Held) || ended && time.Since(at.Ended) > imReplyMaxAge {
			// Withdrawn, or too long ago.
			if err := p.wakes.Finish(ctx, w.DeliveryID, imwake.Done); err != nil {
				return err
			}
			continue
		}
		p.tracker.restore(w, at)
		if at.Waiting {
			phase, queued := im.PhasePickedUp, im.DispatchQueued
			p.rt.UpdateReceipt(w.ConversationID, im.Receipt{MessageID: w.MessageID, BotMemberID: w.MemberID, Phase: &phase, Dispatch: &queued}, w.DeliveryID)
		} else if at.Held {
			phase := im.PhasePickedUp
			p.rt.UpdateReceipt(w.ConversationID, im.Receipt{MessageID: w.MessageID, BotMemberID: w.MemberID, Phase: &phase}, w.DeliveryID)
		}
		if !ended || due[at.TurnID] {
			continue
		}
		due[at.TurnID] = true
		bot.SessionID = at.SessionID
		turn := finishedTurn{bot: bot, id: at.TurnID, status: at.Status, err: at.Err, late: true, started: at.Started, ended: at.Ended}
		if at.Interrupted {
			turn.err = errInterrupted
		}
		turns = append(turns, turn)
	}
	for _, turn := range turns {
		p.file(turn)
	}
	return nil
}

// close posts what is due and ends. The sessions are closed by now.
func (p *imReplies) close(ctx context.Context) error {
	if p == nil {
		return nil
	}
	if p.unsub != nil {
		p.unsub()
		select {
		case <-p.done:
		case <-ctx.Done():
		}
	}
	return p.lanes.Finish(ctx)
}

// stopping tells that the agents are about to be stopped.
func (p *imReplies) stopping() {
	if p != nil {
		p.mu.Lock()
		p.closing = true
		p.mu.Unlock()
	}
}

const imReplyPrefix = "turn-reply-"

func imReplyID(turnID, rootID string) string {
	id := imReplyPrefix + turnID
	if rootID != "" {
		id += "-" + rootID
	}
	return id
}

// postIMReply sends an answer, and tries again when that fails for now. The bool tells whether it
// is settled; if not, the next start tries again.
func postIMReply(ctx context.Context, rt *imv2.Runtime, cmd contract.SendMessageCmd) (contract.Message, bool, error) {
	for try := 0; ; try++ {
		msg, err := rt.Client().SendMessage(ctx, cmd)
		if err == nil {
			return msg, true, nil
		}
		var refused *contract.Error
		if errors.As(err, &refused) {
			switch refused.Code {
			case contract.Conflict:
				// Either the answer of this turn is there already, or the conversation is archived.
				if conv, cErr := rt.Client().GetConversation(ctx, cmd.ConversationID); cErr == nil && !conv.Archived {
					return msg, true, nil
				}
				return msg, true, err
			case contract.NotFound, contract.Forbidden, contract.Invalid:
				return msg, true, err
			}
		}
		if try == len(imReplyRetryDelays) {
			return msg, false, err
		}
		select {
		case <-ctx.Done():
			return msg, false, err
		case <-time.After(imReplyRetryDelays[try]):
		}
	}
}

// answeredItself reports whether the assistant wrote to a conversation during a turn that ran
// under an older version. This version records that when it happens.
func answeredItself(ctx context.Context, rt *imv2.Runtime, turn finishedTurn, orig *imWakeOrigin) bool {
	if !turn.late {
		return false
	}
	for _, root := range append([]string{orig.RootID}, orig.MessageIDs...) {
		msgs, err := rt.Client().ListMessages(ctx, orig.ConversationID, root)
		if err != nil {
			continue
		}
		for _, m := range msgs {
			if m.Sender.ID == orig.BotMemberID && !strings.HasPrefix(m.ClientMsgID, imReplyPrefix) &&
				!m.CreatedAt.Before(turn.started) && !m.CreatedAt.After(turn.ended.Add(2*time.Second)) {
				return true
			}
		}
	}
	return false
}

// startedTurn asks the stored deliveries whether a message started its turn. The tracker learns
// that when the call returns, and a very short turn can be over by then.
func startedTurn(ctx context.Context, wakes *imwake.Store, orig *imWakeOrigin, turnID string) bool {
	at, err := wakes.Progress(ctx, imwake.Wake{BotID: orig.BotID, DeliveryID: orig.DeliveryID})
	return err == nil && at.Primary && at.TurnID == turnID
}

// reacted reports whether the assistant answered a message with a reaction.
func reacted(ctx context.Context, rt *imv2.Runtime, orig *imWakeOrigin, memberID string) bool {
	for _, id := range orig.MessageIDs {
		m, err := rt.Client().GetMessage(ctx, orig.ConversationID, id)
		if err == nil && slices.ContainsFunc(m.Reactions, func(r contract.Reaction) bool { return slices.Contains(r.MemberIDs, memberID) }) {
			return true
		}
	}
	return false
}
