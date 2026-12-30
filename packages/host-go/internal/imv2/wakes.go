package imv2

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imwake"
)

// oldPath is the way with the wakes of imwake: one lane per assistant, and one attempt per message.
// What the assistants answer at the end of a turn is posted by cmd/gian-host.
type oldPath struct{ *Runtime }

func (p oldPath) file(ctx context.Context, m wakeup) error {
	return p.fileWake(ctx, newWake(m.msg, m.bot, m.remote), m.msg, m.bot, func(ctx context.Context, w imwake.Wake) {
		items, notes := m.attachments()
		p.wakeBot(ctx, w, m.ownerID, m.bot, m.conv, m.members, m.msg, items, notes, m.remote)
	})
}

func (p oldPath) resume(ctx context.Context, remote bool) { p.wakeWaiting(ctx, remote) }

func (p oldPath) changed(context.Context, contract.Message) {}

func (p oldPath) say(ctx context.Context, botID string, cmd contract.SendMessageCmd) (contract.Message, error) {
	msg, err := p.Client().SendMessage(ctx, cmd)
	if err == nil && p.onExplicitPost != nil {
		p.onExplicitPost(botID, cmd.ConversationID, cmd.RootID)
	}
	return msg, err
}

func (p oldPath) stop(ctx context.Context) error { return p.wakes.Close(ctx) }

func newWake(msg contract.Message, bot LocalBot, isRemote bool) imwake.Wake {
	return imwake.Wake{
		Key: wakeKey(msg, isRemote), BotID: bot.ID, MessageID: msg.ID, ConversationID: msg.ConversationID,
		RootID: msg.RootID, MemberID: bot.MemberID, Remote: isRemote || msg.Pending, SentAt: msg.CreatedAt,
	}
}

// tooOld reports whether a message was already too old to act on when Gian started.
func (r *Runtime) tooOld(sentAt time.Time) bool {
	return r.wakeMaxAge > 0 && sentAt.Before(r.createdAt.Add(-r.wakeMaxAge))
}

// fileWake stores that an assistant has to get a message and puts it in the assistant's lane.
func (r *Runtime) fileWake(ctx context.Context, w imwake.Wake, msg contract.Message, bot LocalBot, hand func(context.Context, imwake.Wake)) error {
	if r.wakeStore != nil {
		open, err := r.wakeStore.Add(ctx, w)
		if err != nil || !open {
			return err
		}
		if r.tooOld(w.SentAt) {
			r.wakeMissed(ctx, w, msg, bot, imwake.Missed, errMissed)
			return nil
		}
		if _, filed := r.filedWakes.LoadOrStore(w.Key+"\x00"+w.BotID, true); filed {
			return nil
		}
	}
	if !r.wakes.Go(bot.ID, func(ctx context.Context) {
		defer r.filedWakes.Delete(w.Key + "\x00" + w.BotID)
		if ctx.Err() == nil {
			hand(ctx, w)
		}
	}) {
		r.filedWakes.Delete(w.Key + "\x00" + w.BotID)
		if !r.wakes.Closed() {
			r.wakeMissed(ctx, w, msg, bot, imwake.Failed, errLaneFull)
		}
	}
	return nil
}

func (r *Runtime) wakeMissed(ctx context.Context, w imwake.Wake, msg contract.Message, bot LocalBot, state string, reason error) {
	if r.wakeStore != nil {
		if err := r.wakeStore.GiveUp(ctx, w, state); err != nil {
			r.logger.Warn("imv2 wake not closed", "error", sanitizeErr(err))
		}
	}
	r.wakeFailed(msg, bot, reason)
}

// wakeWaiting hands over the messages that were stored for an assistant but didn't get there
// before Gian ended.
func (r *Runtime) wakeWaiting(ctx context.Context, remote bool) {
	if r.wakeStore == nil || r.wakeFn == nil {
		return
	}
	waiting, err := r.wakeStore.List(ctx, imwake.Open)
	if err != nil {
		r.logger.Warn("imv2 waiting messages not read", "error", sanitizeErr(err))
		return
	}
	snap := r.snapshot()
	for _, w := range waiting {
		if w.Remote != remote {
			continue
		}
		if _, filed := r.filedWakes.Load(w.Key + "\x00" + w.BotID); filed {
			continue
		}
		bot, known := r.lookupLocalBot(w.BotID)
		if !known {
			bot = LocalBot{ID: w.BotID, MemberID: w.MemberID}
		}
		msg := contract.Message{ID: w.MessageID, ConversationID: w.ConversationID}
		if r.tooOld(w.SentAt) {
			r.wakeMissed(ctx, w, msg, bot, imwake.Missed, errMissed)
			continue
		}
		if w.Attempts >= imwake.MaxAttempts {
			r.wakeMissed(ctx, w, msg, bot, imwake.Failed, errTooOften)
			continue
		}
		if strings.HasPrefix(w.MessageID, "pending-") {
			continue // comes again with its final ID
		}
		msg, err := snap.client.GetMessage(ctx, w.ConversationID, w.MessageID)
		var conv contract.Conversation
		var members []contract.Member
		if err == nil {
			conv, err = snap.client.GetConversation(ctx, w.ConversationID)
		}
		if err == nil {
			members, err = snap.client.ListMembers(ctx, w.ConversationID)
		}
		var gone *contract.Error
		if !known || msg.DeletedAt != nil || errors.As(err, &gone) && gone.Code == contract.NotFound {
			_ = r.wakeStore.GiveUp(ctx, w, imwake.Done) // nobody left to answer, or nothing to answer
			continue
		}
		if err != nil {
			r.logger.Warn("imv2 waiting message not read, trying again with the next start", "message_id", w.MessageID, "error", sanitizeErr(err))
			continue
		}
		if err := r.fileWake(ctx, w, msg, bot, func(ctx context.Context, w imwake.Wake) {
			items, notes := r.materializeWakeAttachments(ctx, bot.MemberID, msg)
			r.wakeBot(ctx, w, snap.owner.ID, bot, conv, members, msg, items, notes, remote)
		}); err != nil {
			r.logger.Warn("imv2 waiting message not handed over", "message_id", w.MessageID, "error", sanitizeErr(err))
		}
	}
	if !remote {
		_ = r.wakeStore.Prune(ctx)
	}
}

// callAssistant hands one message to one assistant and records what became of it, step by step.
func (r *Runtime) callAssistant(ctx context.Context, w imwake.Wake, req im.BotWakeRequest) (im.BotWakeResult, bool, error) {
	if r.wakeStore == nil {
		res, err := r.wakeFn(ctx, req)
		return res, true, err
	}
	ok, err := r.wakeStore.Attempt(ctx, w, req.DeliveryID)
	if err != nil || !ok {
		return im.BotWakeResult{}, false, err
	}
	res, err := r.wakeFn(ctx, req)
	if err != nil && ctx.Err() != nil {
		return res, false, nil // Gian is closing; the next start finds out how far this got
	}
	if err != nil {
		_ = r.wakeStore.Finish(ctx, req.DeliveryID, imwake.Failed)
	} else if aErr := r.wakeStore.Accept(ctx, req.DeliveryID); aErr != nil {
		r.logger.Warn("imv2 wake not recorded", "error", sanitizeErr(aErr))
	}
	return res, true, err
}

// wakeBot hands one message to one assistant. It may wait for the agent.
func (r *Runtime) wakeBot(ctx context.Context, w imwake.Wake, ownerID string, bot LocalBot, conv contract.Conversation, members []contract.Member, msg contract.Message, items []map[string]any, notes []string, isRemote bool) {
	imMsg := appendWakeAttachmentNotes(r.localWakeMessage(ctx, msg), notes)
	intentID := msg.ClientMsgID
	if intentID == "" {
		intentID = msg.ID
	}
	res, called, err := r.callAssistant(ctx, w, im.BotWakeRequest{
		SelfMemberID:   ownerID,
		DeliveryID:     uuid.NewString(),
		IntentID:       fmt.Sprintf("v2:%s:%s:%s", msg.ConversationID, intentID, bot.ID),
		Attempt:        1,
		DisplayText:    wakeDisplayText(msg, imMsg.Body),
		Conversation:   toIMConversation(conv, members),
		Message:        imMsg,
		Messages:       []im.Message{imMsg},
		Items:          items,
		CoalescedCount: 1,
		DeliveredAt:    time.Now().UTC(),
		BotMember: im.Member{
			ID:          bot.MemberID,
			Kind:        im.MemberKindBot,
			Status:      im.MemberStatusActive,
			Handle:      bot.Handle,
			DisplayName: bot.DisplayName,
			IsLocal:     true,
			LocalBotID:  bot.ID,
		},
		LocalBotID: bot.ID,
		IsRemote:   isRemote,
	})
	if err != nil {
		r.wakeFailed(msg, bot, err)
		return
	}
	if !called {
		return
	}
	phase := res.Phase
	if phase == nil {
		p := im.PhasePickedUp
		phase = &p
	}
	r.UpdateReceiptUnlessFinal(msg.ConversationID, im.Receipt{
		MessageID:     msg.ID,
		BotMemberID:   bot.MemberID,
		Phase:         phase,
		Dispatch:      res.Dispatch,
		QueuePosition: res.QueuePosition,
		StatusDetail:  res.StatusDetail,
	}, "")
}

func (r *Runtime) wakeFailed(msg contract.Message, bot LocalBot, err error) {
	r.logger.Warn("imv2 bot wake failed", "bot_id", bot.ID, "conversation_id", msg.ConversationID, "error", sanitizeErr(err))
	failed := im.PhaseFailed
	r.UpdateReceipt(msg.ConversationID, im.Receipt{
		MessageID:    msg.ID,
		BotMemberID:  bot.MemberID,
		Phase:        &failed,
		StatusDetail: sanitizeErr(err),
	}, "")
}

func (r oldPath) retry(ctx context.Context, convID, msgID string, bot LocalBot) error {
	snap := r.snapshot()
	msg, err := snap.client.GetMessage(ctx, convID, msgID)
	if err != nil {
		return err
	}
	conv, members, cached := r.cachedConvAndMembers(convID)
	if !cached {
		conv, err = snap.client.GetConversation(ctx, convID)
		if err != nil {
			return err
		}
		members, _ = snap.client.ListMembers(ctx, convID)
		r.cacheConversation(conv)
		r.cacheMembers(convID, members)
	}
	imMsg := toIMMessage(msg)
	wakeItems, attNotes := r.materializeWakeAttachments(ctx, bot.MemberID, msg)
	imMsg = appendWakeAttachmentNotes(imMsg, attNotes)
	req := im.BotWakeRequest{
		SelfMemberID:   snap.owner.ID,
		DeliveryID:     uuid.NewString(),
		IntentID:       fmt.Sprintf("v2:retry:%s:%s:%s:%d", convID, msgID, bot.ID, time.Now().UnixNano()),
		Attempt:        2,
		DisplayText:    wakeDisplayText(msg, imMsg.Body),
		Conversation:   toIMConversation(conv, members),
		Message:        imMsg,
		Messages:       []im.Message{imMsg},
		Items:          wakeItems,
		CoalescedCount: 1,
		DeliveredAt:    time.Now().UTC(),
		BotMember: im.Member{
			ID:          bot.MemberID,
			Kind:        im.MemberKindBot,
			Status:      im.MemberStatusActive,
			Handle:      bot.Handle,
			DisplayName: bot.DisplayName,
			IsLocal:     true,
			LocalBotID:  bot.ID,
		},
		LocalBotID: bot.ID,
		IsRemote:   snap.mode == ModeRemote,
	}
	w := newWake(msg, bot, snap.mode == ModeRemote && !r.IsLocalConversation(convID))
	if r.wakeStore != nil {
		if err := r.wakeStore.Again(ctx, w); err != nil {
			return err
		}
	}
	again := im.PhasePickedUp
	r.UpdateReceipt(convID, im.Receipt{MessageID: msgID, BotMemberID: bot.MemberID, Phase: &again}, "")
	res, _, wakeErr := r.callAssistant(context.WithoutCancel(ctx), w, req)
	if wakeErr != nil {
		failed := im.PhaseFailed
		r.UpdateReceipt(convID, im.Receipt{
			MessageID:    msgID,
			BotMemberID:  bot.MemberID,
			Phase:        &failed,
			StatusDetail: sanitizeErr(wakeErr),
		}, "")
		return wakeErr
	}
	phase := res.Phase
	if phase == nil {
		p := im.PhasePickedUp
		phase = &p
	}
	r.UpdateReceiptUnlessFinal(convID, im.Receipt{
		MessageID:     msgID,
		BotMemberID:   bot.MemberID,
		Phase:         phase,
		Dispatch:      res.Dispatch,
		QueuePosition: res.QueuePosition,
		StatusDetail:  res.StatusDetail,
	}, "")
	return nil
}
