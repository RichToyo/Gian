package imv2

import (
	"context"
	"errors"
	"strings"
	"sync"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pafront"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest"
	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-IM/pkg/store"
)

type AckRun func(context.Context, parequest.Request, string, pafront.Grant) error

type AckOptions struct {
	// Bind takes one settings snapshot at admission. Nil means S2 only.
	Bind        func(context.Context, string) AckRun
	VerifySlack func(context.Context, string, string, time.Duration) (bool, error)
	Slack       func(botID, conversationID string) (channel, ownerDM string, err error)
}

type ackLane struct {
	*pafront.Arbitrator
	q      *Requests
	ctx    context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup
}

func newAckLane(q *Requests, poster parequest.PosterOptions) *ackLane {
	a := &ackLane{q: q}
	a.ctx, a.cancel = context.WithCancel(context.Background())
	a.Arbitrator = pafront.New(q.opt.DB, q.store, ackIM{requestIM{q.rt}}, pafront.Options{
		Now: q.opt.Now, Poster: poster, Scope: a.scope,
	})
	return a
}

type scopeReader interface {
	GetMessage(context.Context, string, string) (contract.Message, error)
	GetConversation(context.Context, string) (contract.Conversation, error)
	ListMembers(context.Context, string) ([]contract.Member, error)
}

func (a *ackLane) scope(ctx context.Context, r parequest.Request) (pafront.Scope, error) {
	rt := a.q.rt
	bot, ok := rt.LookupLocalBot(r.BotID)
	if !ok || bot.ID != r.BotID || !rt.isLocalConversation(ctx, r.ConversationID) {
		return pafront.Scope{}, pafront.ErrIneligible
	}
	s, err := a.read(ctx, rt.LocalClient(), r, a.identity(bot.ID))
	if err != nil {
		return s, err
	}
	if s.Conversation.Kind == contract.Channel && s.SlackID != "" {
		// Local preflight never waits on Slack in the S2 delivery lane.
		// A mapped channel also needs live proof before launch and posting.
		if _, posting := ctx.Value(localWriteKey{}).(ackGuard); posting {
			s.SlackSolo, err = a.verifySlack(ctx, r, s, 0)
		}
	}
	return s, err
}

func (a *ackLane) identity(id string) pafront.Scope {
	rt := a.q.rt
	return pafront.Scope{HostID: rt.standaloneHostID, OwnerID: rt.LocalOwner().ID, Local: true,
		Assistant: contract.Actor{Kind: contract.Bot, ID: "bot_" + id, HostID: rt.standaloneHostID}}
}

func (a *ackLane) read(ctx context.Context, db scopeReader, r parequest.Request, s pafront.Scope) (pafront.Scope, error) {
	var err error
	if s.Conversation, err = db.GetConversation(ctx, r.ConversationID); err != nil {
		return s, err
	}
	if s.Conversation.CompanyID != DefaultLocalCompanyID {
		return s, pafront.ErrIneligible
	}
	if s.SlackID, s.OwnerDMID, err = a.q.opt.Front.Slack(r.BotID, r.ConversationID); err != nil {
		return s, err
	}
	msg, err := db.GetMessage(ctx, r.ConversationID, r.MessageID)
	if err != nil || msg.ID != r.MessageID || msg.ConversationID != r.ConversationID ||
		msg.Sender.Kind != contract.Human || msg.Sender.ID != s.OwnerID || msg.DeletedAt != nil ||
		s.SlackID == "" && (strings.HasPrefix(msg.ClientMsgID, "slk-") || msg.Sender.HostID == "slack") {
		return s, pafront.ErrIneligible
	}
	s.Members, err = db.ListMembers(ctx, r.ConversationID)
	return s, err
}

func (a *ackLane) verifySlack(ctx context.Context, r parequest.Request, s pafront.Scope, age time.Duration) (bool, error) {
	verify := a.q.opt.Front.VerifySlack
	if verify == nil {
		return false, pafront.ErrIneligible
	}
	return verify(ctx, s.SlackID, r.BotID, age)
}

type ackGuard func(store.Tx) error

// Never let a change of routing move an acknowledgement to the remote client.
type ackIM struct{ requestIM }

func (c ackIM) SendMessage(ctx context.Context, cmd contract.SendMessageCmd) (contract.Message, error) {
	if _, ok := ctx.Value(localWriteKey{}).(ackGuard); ok {
		return c.rt.LocalClient().SendMessage(ctx, cmd)
	}
	return c.requestIM.SendMessage(ctx, cmd)
}

func (a *ackLane) start(r parequest.Request, text string, g pafront.Grant, run AckRun) {
	a.q.mu.Lock()
	if a.q.closed {
		a.q.mu.Unlock()
		_ = g.HandoffToS2(a.ctx)
		return
	}
	defer a.q.mu.Unlock()
	a.wg.Go(func() {
		ctx, cancel := context.WithDeadline(a.ctx, r.FrontDue)
		defer cancel()
		defer g.HandoffToS2(ctx)
		defer func() {
			if recover() != nil {
				a.q.rt.logger.Warn("front turn stopped unexpectedly", "request_id", r.ID)
			}
		}()
		if ctx.Err() != nil {
			return
		}
		stop := context.AfterFunc(ctx, func() { _ = g.HandoffToS2(ctx) })
		defer stop()
		s, err := a.read(ctx, a.q.rt.LocalClient(), r, a.identity(r.BotID))
		if err != nil {
			return
		}
		if s.Conversation.Kind == contract.Channel && s.SlackID != "" {
			s.SlackSolo, err = a.verifySlack(ctx, r, s, 15*time.Second)
		}
		if err != nil || !pafront.CheckScope(r, s) || ctx.Err() != nil {
			return
		}
		guard := ackGuard(func(tx store.Tx) error {
			current, err := a.read(ctx, tx, r, s)
			if err != nil || current.SlackID != s.SlackID || !pafront.CheckScope(r, current) {
				return errors.Join(parequest.ErrAckNotPosted, pafront.ErrIneligible)
			}
			if ctx.Err() != nil || !a.q.opt.Now().Before(r.FrontDue) {
				return errors.Join(parequest.ErrAckNotPosted, pafront.ErrLate)
			}
			return nil
		})
		// The poster strips cancellation after taking the slot, but preserves the
		// guard. Its own context still carries the original deadline.
		_ = run(context.WithValue(ctx, localWriteKey{}, guard), r, text, g)
	})
}

func (a *ackLane) stop() {
	a.cancel()
	a.wg.Wait()
}
