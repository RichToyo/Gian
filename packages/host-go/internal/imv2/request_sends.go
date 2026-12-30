package imv2

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/paprompt"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest"
)

// Notes for the assistant, in front of a message.
const (
	noteBackground = "[This is a message from the owner. Answer it with im_send. The final text of this turn is not posted.]"
	noteRetry      = "[The owner sent this again. You may have received it before. Check what is already done before you repeat any work.]"
)

// sendPass hands over the messages that are due for an assistant, oldest first.
func (q *Requests) sendPass(ctx context.Context, botID string) (again time.Time) {
	soon := func(what string, err error) time.Time {
		if ctx.Err() == nil {
			q.warn(what, err)
		}
		return q.opt.Now().Add(lookAgain)
	}
	if err := q.Recover(ctx); err != nil {
		return soon("not read at the start", err)
	}
	if _, err := q.record(ctx, botID); err != nil {
		return soon("result of a message not recorded", err)
	}
	var retry time.Time
	tried, works := map[string]bool{}, false
	for ctx.Err() == nil {
		hold, err := q.opt.Hold(ctx, botID)
		if err != nil {
			return soon("assistant not read", err)
		}
		if err := q.resumeKept(ctx, botID, hold.Reason); err != nil {
			return soon("messages not resumed", err)
		}
		waiting, err := q.store.Waiting(ctx, botID)
		if err != nil {
			return soon("waiting messages not read", err)
		}
		if hold.Reason != "" {
			for _, r := range waiting {
				q.takeFresh(r.ID)
				switch _, err := q.store.Hold(ctx, r.ID, hold.Reason, hold.Detail); {
				case err == nil:
					q.ends.kick(botID) // there may be a notice
				case !errors.Is(err, parequest.ErrRefused): // refused if the session has it: then it waits there
					return soon("message not held", err)
				}
			}
			return hold.Until
		}
		next := ""
		again = retry
		for _, r := range waiting {
			if strings.HasPrefix(r.MessageID, "pending-") && !q.isFresh(r.ID) {
				continue // sent offline; it comes again with its final ID
			}
			now := q.opt.Now()
			switch due := !r.Next.After(now); {
			case tried[r.ID] && due: // it couldn't be handed over
				again = earliest(again, now.Add(lookAgain))
			case tried[r.ID], !due && !works: // once the agent took a message, the others needn't wait
				again = earliest(again, r.Next)
			case next == "":
				next = r.ID
			}
		}
		if next == "" {
			return again
		}
		tried[next] = true
		taken, err := q.hand(ctx, next)
		works = works || taken
		if err != nil {
			retry = soon("message not handed over", err)
		}
	}
	return time.Time{}
}

// resumeKept lets go of everything that is held for another reason than the current one.
func (q *Requests) resumeKept(ctx context.Context, botID, reason string) error {
	kept, err := q.store.Kept(ctx, botID)
	if err != nil {
		return err
	}
	resumed := map[string]bool{reason: true}
	for _, r := range kept {
		if resumed[r.Reason] {
			continue
		}
		resumed[r.Reason] = true
		if _, err := q.store.Resume(ctx, botID, r.Reason); err != nil {
			return err
		}
	}
	return nil
}

// hand gives one request to the session manager, with all messages that belong to it, and records
// what became of it. It may wait for the agent. taken means that the agent or its queue has it.
func (q *Requests) hand(ctx context.Context, id string) (taken bool, err error) {
	group, err := q.store.Group(ctx, id)
	if err != nil {
		return false, err
	}
	msgs, err := q.read(ctx, group)
	if err != nil || len(msgs) < len(group) {
		return false, err // one was deleted; the others are a new group
	}
	r, send, err := q.store.HandOver(ctx, id)
	if err != nil {
		return false, ignoreRefused(err)
	}
	if !send {
		q.ends.kick(r.BotID) // there may be a notice
		return false, nil
	}
	_, callErr := q.rt.wakeFn(ctx, q.message(ctx, r, msgs))
	if callErr != nil && ctx.Err() != nil {
		return false, nil // Gian is closing; the next start finds out how far this got
	}
	if callErr != nil && !errors.Is(callErr, pa.ErrBotPaused) {
		q.rt.logger.Warn("im requests: agent not reached", "bot_id", r.BotID, "request_id", id, "error", sanitizeErr(callErr))
	}
	q.mu.Lock()
	q.results[r.BotID] = result{id, callErr}
	q.mu.Unlock()
	return q.record(ctx, r.BotID)
}

// result is what the session manager said about a request that it was given.
type result struct {
	id  string
	err error
}

// record writes down the result of the last hand-over. Until that worked nothing else goes to the
// assistant: nobody else knows the result, and the agent must not be called a second time for it.
func (q *Requests) record(ctx context.Context, botID string) (taken bool, err error) {
	q.mu.Lock()
	res, ok := q.results[botID]
	q.mu.Unlock()
	if !ok {
		return false, nil
	}
	switch {
	case errors.Is(res.err, pa.ErrBotPaused):
		_, err = q.store.Hold(ctx, res.id, parequest.Paused, "")
	case res.err != nil:
		_, err = q.store.SendFailed(ctx, res.id, sanitizeErr(res.err))
	default:
		taken = true
		if _, err = q.store.Sent(ctx, res.id); err == nil {
			q.marks.waits(ctx, res.id)
		} else if errors.Is(err, parequest.ErrRefused) { // deleted meanwhile
			var left *parequest.InQueueError
			if left, err = q.store.LeftBehind(ctx, res.id); left != nil {
				q.takeBack(*left)
			}
		}
	}
	if err = ignoreRefused(err); err == nil {
		q.mu.Lock()
		delete(q.results, botID)
		q.mu.Unlock()
		q.ends.kick(botID) // there may be a notice, or the turn is over already
	}
	return taken, err
}

// ignoreRefused is for an event that came too late: the request has moved on.
func ignoreRefused(err error) error {
	if errors.Is(err, parequest.ErrRefused) {
		return nil
	}
	return err
}

// read gets the messages of a group. One that is gone is cancelled and left out.
func (q *Requests) read(ctx context.Context, group []parequest.Request) (msgs []wakeup, err error) {
	client := q.rt.Client()
	for _, r := range group {
		w, ok := q.takeFresh(r.ID)
		if !ok {
			w.remote = r.Remote
			if w.msg, err = client.GetMessage(ctx, r.ConversationID, r.MessageID); err == nil {
				w.conv, err = client.GetConversation(ctx, r.ConversationID)
			}
			if err == nil {
				w.members, err = client.ListMembers(ctx, r.ConversationID)
			}
			w.attachments = func() ([]map[string]any, []string) {
				return q.rt.materializeWakeAttachments(ctx, q.member(r.BotID).MemberID, w.msg)
			}
		}
		var no *contract.Error
		if errors.As(err, &no) && no.Code == contract.NotFound || err == nil && w.msg.DeletedAt != nil {
			if _, _, err := q.store.MessageDeleted(ctx, r.ConversationID, r.MessageID); err != nil {
				return nil, err
			}
			continue
		}
		if err != nil {
			return nil, err
		}
		msgs = append(msgs, w)
	}
	return msgs, nil
}

func (q *Requests) isFresh(id string) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	_, ok := q.fresh[id]
	return ok
}

func (q *Requests) message(ctx context.Context, r parequest.Request, msgs []wakeup) im.BotWakeRequest {
	bot := q.member(r.BotID)
	req := im.BotWakeRequest{
		SelfMemberID:   q.rt.Owner().ID,
		DeliveryID:     r.DeliveryID,
		IntentID:       fmt.Sprintf("v2:%s:%s:%s", r.ConversationID, cmp.Or(msgs[0].msg.ClientMsgID, r.MessageID), r.BotID),
		Attempt:        r.Handovers,
		Conversation:   toIMConversation(msgs[0].conv, msgs[0].members),
		CoalescedCount: len(msgs),
		DeliveredAt:    time.Now().UTC(),
		BotMember: im.Member{
			ID: bot.MemberID, Kind: im.MemberKindBot, Status: im.MemberStatusActive,
			Handle: bot.Handle, DisplayName: bot.DisplayName, IsLocal: true, LocalBotID: r.BotID,
		},
		LocalBotID: r.BotID,
		IsRemote:   msgs[0].remote && !msgs[0].msg.Pending,
	}
	for _, w := range msgs {
		items, notes := w.attachments()
		req.Items = append(req.Items, items...)
		req.Messages = append(req.Messages, appendWakeAttachmentNotes(q.rt.localWakeMessage(ctx, w.msg), notes))
	}
	req.Message = req.Messages[0]
	req.DisplayText = wakeDisplayText(msgs[0].msg, req.Message.Body)
	var notes []string
	if q.front != nil && q.post.AckDelivered(r, msgs[0].ackCovered) {
		notes = append(notes, paprompt.AckDelivered)
	}
	if r.Epoch > 1 {
		notes = append(notes, noteRetry)
	}
	if r.Owner && q.inBackground(ctx, r.BotID) {
		notes = append(notes, noteBackground)
	}
	if len(notes) > 0 {
		req.PromptEnvelope = strings.Join(notes, "\n") + "\n\n" +
			im.FormatWakeEnvelope(req.Conversation, req.Messages, req.CoalescedCount, 0, req.DeliveredAt)
	}
	return req
}

// inBackground tells whether the assistant is in a turn that no message started. A message that is
// added to it has to be answered in another way.
func (q *Requests) inBackground(ctx context.Context, botID string) bool {
	var turnID string
	if err := q.opt.DB.Reader().QueryRowContext(ctx, `SELECT t.id FROM pa_bots b JOIN turns t ON t.session_id = b.session_id
		WHERE b.id = ? AND t.status IN ('running', 'waiting_interaction') ORDER BY t.turn_number DESC LIMIT 1`, botID).Scan(&turnID); err != nil {
		return false
	}
	rs, err := q.store.InTurn(ctx, turnID)
	for _, r := range rs {
		if r.Started {
			return false
		}
	}
	return err == nil
}
