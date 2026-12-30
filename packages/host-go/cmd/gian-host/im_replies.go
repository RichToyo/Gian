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
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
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

func newIMReplies(store *sqlite.DB, engine *pa.Engine, tracker *imWakeTracker, logger *slog.Logger) *imReplies {
	return &imReplies{store: store, pa: engine, tracker: tracker, wakes: tracker.wakes, logger: logger, lanes: lanes.New()}
}

func (p *imReplies) options(o *imv2.Options) {
	o.WakeFunc = (&imBotWakeAdapter{pa: p.pa, store: p.store, tracker: p.tracker, logger: p.logger}).WakeBot
	o.WakeMaxAge = session.QueueAutoStartMaxAge
	o.OnExplicitPost = p.tracker.MarkExplicitPostedForRoot
}

func (p *imReplies) use(rt *imv2.Runtime) { p.rt = rt }

func (p *imReplies) turnReserved(ctx context.Context, _, turnID, queueID, deliveryID string) {
	orig, ok := p.tracker.BindQueuedTurn(ctx, p.store, queueID, deliveryID, turnID)
	if !ok || strings.TrimSpace(queueID) == "" {
		return
	}
	phase := im.PhaseWorking
	for _, mid := range orig.MessageIDs {
		p.rt.UpdateReceipt(orig.ConversationID, im.Receipt{MessageID: mid, BotMemberID: orig.BotMemberID, Phase: &phase}, deliveryID)
	}
}

func (p *imReplies) activity(ctx context.Context, sessionID string, turn int, kind string) {
	onIMV2Activity(ctx, p.store, p.rt, p.tracker, sessionID, turn, kind)
}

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
	// What ran on the request store before goes on here.
	if err := parequest.New(p.store, parequest.Options{}).HandBack(ctx); err != nil {
		p.logger.Warn("open requests were not taken over", "error", err)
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
	bot, err := p.pa.BotForFinishedSession(context.Background(), ev.SessionID)
	if errors.Is(err, pa.ErrNotFound) {
		return
	}
	if err != nil {
		p.logger.Warn("im reply: assistants not read", "error", err)
		return
	}
	turn.bot = bot
	p.file(turn)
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
		if parequest.IsDelivery(w.DeliveryID) {
			// Primary looks at the last delivery only, so a message that waited over a restart and was
			// answered before Gian ended once more counts as unanswered. Those of the requests don't.
			at.Primary = at.Began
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

func (p *imReplies) close(ctx context.Context) error {
	if p.unsub != nil {
		p.unsub()
		select {
		case <-p.done:
		case <-ctx.Done():
		}
	}
	return p.lanes.Finish(ctx)
}

func (p *imReplies) stopping() {
	p.mu.Lock()
	p.closing = true
	p.mu.Unlock()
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

func onIMV2Activity(ctx context.Context, db *sqlite.DB, rt *imv2.Runtime, tracker *imWakeTracker, sid string, turn int, kind string) {
	if rt == nil || tracker == nil || db == nil {
		return
	}
	phase, ok := activityPhase(kind)
	if !ok {
		return
	}
	tracker.mu.Lock()
	needed := false
	for _, o := range tracker.entries {
		if o.TurnID != "" && o.LastPhase != phase {
			needed = true
			break
		}
	}
	tracker.mu.Unlock()
	if !needed {
		return
	}
	var tid string
	if err := db.Reader().QueryRowContext(ctx, "SELECT id FROM turns WHERE session_id=? AND turn_number=?", sid, turn).Scan(&tid); err != nil {
		return
	}
	var origins []imWakeOrigin
	tracker.mu.Lock()
	for _, o := range tracker.entries {
		if o.TurnID == tid && o.LastPhase != phase {
			o.LastPhase = phase
			origins = append(origins, *o)
		}
	}
	tracker.mu.Unlock()
	for _, o := range origins {
		for _, mid := range o.MessageIDs {
			rt.UpdateReceiptUnlessFinal(o.ConversationID, im.Receipt{
				MessageID:   mid,
				BotMemberID: o.BotMemberID,
				Phase:       &phase,
			}, o.DeliveryID)
		}
	}
}

func completeIMV2WakeOnTurnFinished(
	ctx context.Context,
	store *sqlite.DB,
	paEngine *pa.Engine,
	imv2Rt *imv2.Runtime,
	tracker *imWakeTracker,
	wakes *imwake.Store,
	turn finishedTurn,
	logger *slog.Logger,
) {
	if imv2Rt == nil || tracker == nil || ctx.Err() != nil {
		return
	}
	bot, turnID, turnStatus, errMsg := turn.bot, turn.id, turn.status, turn.err
	origins := tracker.ConsumeAllForTurn(ctx, store, bot.ID, turnID)
	if len(origins) == 0 {
		return
	}

	targets := map[imWritebackTarget]bool{}
	hasPrimary, needReplyText := false, false
	for _, orig := range origins {
		if orig != nil && orig.ConversationID != "" {
			targets[imWritebackTarget{convID: orig.ConversationID, rootID: orig.RootID}] = true
			hasPrimary = hasPrimary || orig.Primary || startedTurn(ctx, wakes, orig, turnID)
			orig.ExplicitPosted = orig.ExplicitPosted || answeredItself(ctx, imv2Rt, turn, orig)
			needReplyText = needReplyText || !orig.ExplicitPosted
		}
	}
	var replyText string
	if turn.late && turnStatus != "completed" {
		needReplyText = false // what there is of it isn't an answer
	}
	if needReplyText && paEngine != nil && bot.SessionID != "" {
		replyText = strings.TrimSpace(paEngine.ExtractAssistantTurnReply(ctx, bot.SessionID, turnID))
	}
	// A text that may be about something else isn't posted. Without any text there was nothing to say.
	unanswered := replyText != "" && (len(targets) != 1 || !hasPrimary)
	if unanswered {
		replyText = ""
	}

	sentTargets := map[imWritebackTarget]bool{}
	failedTargets := map[imWritebackTarget]string{}
	unsettled := map[imWritebackTarget]bool{}
	finalizedReceipts := map[imReceiptKey]bool{}

	for _, orig := range origins {
		if orig == nil || orig.ConversationID == "" {
			continue
		}
		botMemberID := orig.BotMemberID
		if botMemberID == "" || (imv2Rt.Mode() == imv2.ModeRemote && botMemberID == "bot_"+bot.ID) {
			if ensured := imv2Rt.EnsureLocalBotPublished(ctx, bot.ID); ensured != "" {
				botMemberID = ensured
			} else if lb, ok := imv2Rt.LookupLocalBot(bot.ID); ok && lb.MemberID != "" {
				botMemberID = lb.MemberID
			} else {
				botMemberID = "bot_" + bot.ID
			}
		}
		target := imWritebackTarget{convID: orig.ConversationID, rootID: orig.RootID}
		if !orig.ExplicitPosted && !sentTargets[target] && failedTargets[target] == "" && replyText != "" {
			actor := contract.Actor{
				Kind:   contract.Bot,
				ID:     botMemberID,
				HostID: imv2Rt.LocalHostID(),
			}
			sentMsg, settled, sendErr := postIMReply(ctx, imv2Rt, contract.SendMessageCmd{
				ClientMsgID:    imReplyID(turnID, orig.RootID),
				Actor:          actor,
				ConversationID: orig.ConversationID,
				Body:           replyText,
				RootID:         orig.RootID,
			})
			if ctx.Err() != nil && !settled {
				return // Gian is closing; the next start posts it
			}
			unsettled[target] = !settled
			if sendErr != nil {
				failedTargets[target] = sendErr.Error()
				if logger != nil {
					logger.Warn("imv2 bot reply writeback failed",
						"bot_id", bot.ID,
						"conversation_id", orig.ConversationID,
						"error", sendErr)
				}
			} else {
				sentTargets[target] = true
				linkReply(ctx, store, sentMsg, parequest.Request{ConversationID: orig.ConversationID}, turnID, bot)
			}
		}

		finalPhase := im.PhaseDone
		detail := ""
		if failedTargets[target] != "" || turnStatus == "failed" || turnStatus == "cancelled" || turnStatus == "stopped" {
			finalPhase = im.PhaseFailed
			detail = strings.TrimSpace(errMsg)
			if detail == "" {
				detail = strings.TrimSpace(failedTargets[target])
			}
			if detail == "" {
				detail = turnStatus
			}
		} else if unanswered && !orig.ExplicitPosted && !reacted(ctx, imv2Rt, orig, botMemberID) {
			finalPhase, detail = im.PhaseFailed, errUnanswered
		}
		if !unsettled[target] {
			state := imwake.Done
			if finalPhase == im.PhaseFailed {
				state = imwake.Failed
			}
			_ = wakes.Finish(ctx, orig.DeliveryID, state)
		}
		for _, mid := range orig.MessageIDs {
			rk := imReceiptKey{convID: orig.ConversationID, messageID: mid, botMemberID: botMemberID}
			if finalizedReceipts[rk] {
				continue
			}
			finalizedReceipts[rk] = true
			imv2Rt.UpdateReceipt(orig.ConversationID, im.Receipt{
				MessageID:   mid,
				BotMemberID: botMemberID,
				Phase:       &finalPhase,
			}, detail)
		}
	}
}
