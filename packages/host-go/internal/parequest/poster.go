package parequest

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"
)

// IM is the part of the messenger's client that posting needs.
type IM interface {
	SendMessage(ctx context.Context, cmd contract.SendMessageCmd) (contract.Message, error)
	GetConversation(ctx context.Context, id string) (contract.Conversation, error)
}

type PosterOptions struct {
	// Actor is the assistant as a member of the messenger.
	Actor func(ctx context.Context, botID string) (contract.Actor, error)
	// Text reads what System 2 wrote at the end of a turn. It has to return the same text every time,
	// and an error rather than "" if it can't read it or the turn is gone.
	Text func(ctx context.Context, turnID string) (string, error)
	// Alone is the scope rule for System 1: whether the owner is alone with the assistant in the
	// conversation, as it is now. Without it nothing of System 1 is posted.
	Alone func(ctx context.Context, r Request) (bool, error)
	// Answered finds an answer that the request doesn't know about, by looking into the messenger.
	// It is asked about a Late turn, in which an older version of Gian didn't count what System 2
	// said, and about a Background turn, in which a reaction to the message is an answer.
	Answered func(ctx context.Context, r Request, turn Turn) (bool, error)
	// Posted comes after the final text of a turn is in the conversation. The message is empty if it
	// was there before.
	Posted func(ctx context.Context, r Request, msg contract.Message)
}

// Poster is the only way to post for a request. It holds one lock per conversation from the
// decision until the messenger has the message, so that what the store says about the order is
// what the owner sees.
type Poster struct {
	store *Store
	im    IM
	opt   PosterOptions

	closing atomic.Bool

	mu     sync.Mutex
	locks  map[string]*conversationLock
	recent map[[2]string]ackReceipt
}

type ackReceipt struct {
	requestID string
	epoch     int
	until     time.Time
}

// AckDelivered is a prompt hint only. The durable slot prevents S1 retries even
// on an uncertain write, so neither AckSent nor a covered slot proves delivery.
// Missing evidence (including after restart) leaves S2 free to acknowledge.
func (p *Poster) AckDelivered(r Request, covered bool) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	receipt, ok := p.recent[[2]string{r.ConversationID, r.RootID}]
	return ok && p.store.opt.Now().Before(receipt.until) &&
		(covered || receipt.requestID == r.ID && receipt.epoch == r.Epoch)
}

func (p *Poster) rememberAck(r Request) {
	now := p.store.opt.Now()
	p.mu.Lock()
	defer p.mu.Unlock()
	for key, receipt := range p.recent {
		if !now.Before(receipt.until) {
			delete(p.recent, key)
		}
	}
	p.recent[[2]string{r.ConversationID, r.RootID}] = ackReceipt{r.ID, r.Epoch, now.Add(AckGap)}
}

type conversationLock struct {
	free  chan struct{}
	users int
}

func NewPoster(store *Store, im IM, opt PosterOptions) *Poster {
	return &Poster{store: store, im: im, opt: opt, locks: map[string]*conversationLock{}, recent: map[[2]string]ackReceipt{}}
}

// Closing tells that the agents are about to be stopped. From now on only a turn that completes is
// settled: any other one ends because Gian does, and the next start says so.
func (p *Poster) Closing() { p.closing.Store(true) }

func (p *Poster) lock(ctx context.Context, conversationID string) (unlock func(), err error) {
	p.mu.Lock()
	l := p.locks[conversationID]
	if l == nil {
		l = &conversationLock{free: make(chan struct{}, 1)}
		p.locks[conversationID] = l
	}
	l.users++
	p.mu.Unlock()
	leave := func() {
		p.mu.Lock()
		if l.users--; l.users == 0 {
			delete(p.locks, conversationID)
		}
		p.mu.Unlock()
	}
	select {
	case l.free <- struct{}{}:
		return func() { <-l.free; leave() }, nil
	case <-ctx.Done():
		leave()
		return nil, ctx.Err()
	}
}

// ErrAckNotPosted is reserved for a local IM transaction that refused the
// write before inserting anything. An uncertain send must still count as sent.
var ErrAckNotPosted = errors.New("acknowledgement rejected before insert")

// Acknowledge posts System 1's text, or reports false when it is too late for it or somebody else
// can read along by now. It is never repeated: if the messenger refuses the text, there is none.
func (p *Poster) Acknowledge(ctx context.Context, id, text string) (bool, error) {
	r, err := p.store.Get(ctx, id)
	if err != nil {
		return false, err
	}
	unlock, err := p.lock(ctx, r.ConversationID)
	if err != nil {
		return false, err
	}
	defer unlock()
	alone, text := false, strings.TrimSpace(text)
	if p.opt.Alone != nil && text != "" {
		if alone, err = p.opt.Alone(ctx, r); err != nil {
			alone = false
		}
	}
	if !alone {
		if skipErr := p.store.SkipAck(ctx, id); !errors.Is(skipErr, ErrRefused) {
			err = errors.Join(err, skipErr)
		}
		return false, err
	}
	actor, err := p.opt.Actor(ctx, r.BotID)
	if err != nil {
		return false, err
	}
	if ok, err := p.store.takeAck(ctx, id); !ok {
		if errors.Is(err, ErrRefused) {
			err = nil
		}
		return false, err
	}
	// From here on the text counts as sent. A caller that gives up must not free the lock before the
	// messenger is through with it.
	msg, err := p.im.SendMessage(context.WithoutCancel(ctx), contract.SendMessageCmd{
		ClientMsgID: OwnPrefix + r.ID + ":ack", Actor: actor, ConversationID: r.ConversationID, RootID: r.RootID, Body: text,
	})
	if err == nil && msg.ID != "" && !msg.Pending {
		p.rememberAck(r)
	}
	if errors.Is(err, ErrAckNotPosted) {
		err = errors.Join(err, p.store.write(ctx, func(t *tx) error {
			return t.skipSlots(`id=? AND epoch=? AND ack_state='sent'`, id, r.Epoch)
		}))
	}
	return err == nil, err
}

// Say posts a message that System 2 sends itself, whether or not a request is behind it. turnID is
// the turn it comes from; "" stands for whatever turn the assistant is in.
func (p *Poster) Say(ctx context.Context, botID, turnID string, cmd contract.SendMessageCmd) (contract.Message, error) {
	unlock, err := p.lock(ctx, cmd.ConversationID)
	if err != nil {
		return contract.Message{}, err
	}
	defer unlock()
	if err := p.store.closeAcks(ctx, botID, cmd.ConversationID, cmd.RootID); err != nil {
		return contract.Message{}, err
	}
	msg, err := p.im.SendMessage(ctx, cmd)
	if err != nil {
		return msg, err // it doesn't count, so the final text can still be the answer
	}
	if err := p.store.said(ctx, botID, turnID, cmd.ConversationID, cmd.RootID); err != nil {
		return msg, &NotCountedError{err}
	}
	return msg, nil
}

// NotCountedError comes with a message that was posted, but couldn't be recorded as an answer.
type NotCountedError struct{ Err error }

func (e *NotCountedError) Error() string { return "message posted, but not recorded: " + e.Err.Error() }
func (e *NotCountedError) Unwrap() error { return e.Err }

// Settle brings the requests of an assistant up to date and posts what is due: it ends the requests
// of turns that are over, then posts answers and notices, oldest first. Call it whenever something
// may have changed: a turn ended, a hand-over returned, the session's queue changed, Gian started,
// or the time came that the last call returned. Calling it too often is harmless. After an error
// nothing is lost either; call it again a little later.
//
// An answer that can't be posted for now holds up the later ones of the same assistant, so that
// they keep their order.
func (p *Poster) Settle(ctx context.Context, botID string) (again time.Time, err error) {
	ended, err := p.store.endedTurns(ctx, botID)
	if err != nil {
		return again, err
	}
	for _, turn := range ended {
		if turn.Status != "completed" && p.closing.Load() {
			continue
		}
		if turnErr := p.endTurn(ctx, turn); turnErr != nil {
			err = errors.Join(err, turnErr)
		}
	}
	earliest := func(at time.Time) {
		if !at.IsZero() && (again.IsZero() || at.Before(again)) {
			again = at
		}
	}
	due, listErr := p.store.list(ctx, p.store.db.Reader(), `bot_id = ? AND finished_at IS NULL AND state = 'posting'`, botID)
	err = errors.Join(err, listErr)
	for _, r := range due {
		if !r.Next.After(p.store.opt.Now()) {
			if r, listErr = p.answer(ctx, r.ID); listErr != nil {
				return again, errors.Join(err, listErr)
			}
		}
		if r.State == Posting {
			earliest(r.Next)
			break
		}
	}
	told, listErr := p.store.notices(ctx, botID)
	err = errors.Join(err, listErr)
	for _, r := range told {
		if !r.Next.After(p.store.opt.Now()) {
			next, tellErr := p.tell(ctx, r)
			if tellErr != nil {
				return again, errors.Join(err, tellErr)
			}
			r.Next = next
		}
		earliest(r.Next)
	}
	return again, err
}

func (p *Poster) endTurn(ctx context.Context, turn Turn) error {
	rs, err := p.store.InTurn(ctx, turn.ID)
	if err != nil {
		return err
	}
	answered := map[string]bool{}
	if p.opt.Answered != nil && turn.Status == "completed" && (turn.Late || turn.Background) {
		for _, r := range rs {
			if r.State == Running && r.Posts == 0 {
				if answered[r.ID], err = p.opt.Answered(ctx, r, turn); err != nil {
					return fmt.Errorf("look for an answer: %w", err)
				}
			}
		}
	}
	text, err := p.opt.Text(ctx, turn.ID)
	return p.store.turnEnded(ctx, turn.ID, err != nil || strings.TrimSpace(text) != "", answered)
}

// OwnPrefix starts the ID of what isn't written by System 2: acknowledgements and notices.
const OwnPrefix = "pa1:"

// answerPrefix starts the ID of every final text, in all versions of Gian. The ID comes from the
// turn, so posting it again can't show it twice.
const answerPrefix = "turn-reply-"

func answerID(r Request) string {
	id := answerPrefix + r.TurnID
	if r.RootID != "" {
		id += "-" + r.RootID
	}
	return id
}

// answer tries once to post the final text of a request's turn, and returns the request after it.
func (p *Poster) answer(ctx context.Context, id string) (Request, error) {
	r, err := p.store.Get(ctx, id)
	if err != nil {
		return r, err
	}
	unlock, err := p.lock(ctx, r.ConversationID)
	if err != nil {
		return r, err
	}
	defer unlock()
	if r, err = p.store.Get(ctx, id); err != nil || r.State != Posting {
		return r, err
	}
	var text string
	if r.Posts == 0 { // otherwise a message of System 2 came first
		text, err = p.opt.Text(ctx, r.TurnID)
	}
	refused := false
	if text = strings.TrimSpace(text); err == nil && text != "" {
		if err := p.store.closeAcks(ctx, r.BotID, r.ConversationID, r.RootID); err != nil {
			return r, err
		}
		var msg contract.Message
		if msg, refused, err = p.post(ctx, r, answerID(r), text); err == nil {
			if p.opt.Posted != nil {
				p.opt.Posted(ctx, r, msg)
			}
			err = p.store.closeAcks(ctx, r.BotID, r.ConversationID, r.RootID)
		}
	}
	switch {
	case err == nil:
		r, err = p.store.posted(ctx, id)
	case ctx.Err() != nil:
		return r, ctx.Err() // Gian is closing; the next start posts it
	default:
		r, err = p.store.notPosted(ctx, id, refused, err.Error())
	}
	if errors.Is(err, ErrRefused) { // the message was deleted meanwhile
		return r, nil
	}
	return r, err
}

// tell tries once to post a notice. It returns when to try again, or nothing.
func (p *Poster) tell(ctx context.Context, r Request) (time.Time, error) {
	unlock, err := p.lock(ctx, r.ConversationID)
	if err != nil {
		return time.Time{}, err
	}
	defer unlock()
	now, err := p.store.Get(ctx, r.ID)
	if err != nil || now.noticeIs != noticeDue || now.Epoch != r.Epoch || now.Reason != r.Reason {
		return time.Time{}, err // taken back meanwhile
	}
	_, refused, err := p.post(ctx, r, fmt.Sprintf("%s%s:notice:%s:%d", OwnPrefix, r.ID, r.Reason, r.Epoch), r.Notice)
	if err != nil && ctx.Err() != nil {
		return time.Time{}, ctx.Err()
	}
	if err := p.store.noticeResult(ctx, now, err == nil || refused); err != nil {
		return time.Time{}, err
	}
	now, err = p.store.Get(ctx, r.ID)
	return now.Next, err
}

// post sends a text once. refused means that trying again makes no difference.
func (p *Poster) post(ctx context.Context, r Request, clientMsgID, text string) (msg contract.Message, refused bool, err error) {
	actor, err := p.opt.Actor(ctx, r.BotID)
	if err != nil {
		return msg, false, err
	}
	msg, err = p.im.SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID: clientMsgID, Actor: actor, ConversationID: r.ConversationID, Body: text, RootID: r.RootID,
	})
	var no *contract.Error
	if !errors.As(err, &no) {
		return msg, false, err
	}
	switch no.Code {
	case contract.Conflict:
		// Either the text is there already, or the conversation is archived.
		if conv, cErr := p.im.GetConversation(ctx, r.ConversationID); cErr == nil && !conv.Archived {
			return msg, false, nil
		}
		return msg, true, err
	case contract.NotFound, contract.Forbidden, contract.Invalid:
		return msg, true, err
	}
	return msg, false, err
}
