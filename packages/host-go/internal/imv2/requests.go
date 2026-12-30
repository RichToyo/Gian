package imv2

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imwake"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pafront"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

const (
	// lookAgain is how long to wait when a database couldn't be read or written.
	lookAgain = 5 * time.Second
	// lookAround is how often all open requests are checked. Usually somebody tells that a turn is
	// over, but the bus drops events when it is flooded.
	lookAround = 30 * time.Second
	// takeBackLimit is how long the owner waits for a message to leave a session's queue.
	takeBackLimit = 10 * time.Second
)

// RequestOptions turn on the way of the messages on the request store, and connect it to the
// sessions of the assistants.
type RequestOptions struct {
	DB    *sqlite.DB
	Front *AckOptions
	// Hold tells whether an assistant may work now.
	Hold func(ctx context.Context, botID string) (Hold, error)
	// Text is what an assistant wrote at the end of a turn, see parequest.PosterOptions.
	Text func(ctx context.Context, turnID string) (string, error)
	// Notice is what the owner is told, see parequest.Options.
	Notice func(r parequest.Request, detail string) string
	// TakeBack takes a message out of a session's queue.
	TakeBack func(ctx context.Context, sessionID, queueID string) error
	// Posted comes after the final text of a turn was posted.
	Posted func(ctx context.Context, r parequest.Request, msg contract.Message)

	Now   func() time.Time
	After func(time.Duration, func()) (stop func() bool)
}

// Hold is why an assistant may not work. Without a reason it may.
type Hold struct {
	Reason string // see parequest.Paused
	Detail string // for the notice
	// Until is when to ask again. If it is zero, somebody calls Look.
	Until time.Time
}

// Requests is the way with the request store: every message for an assistant has a request, from the
// moment it is stored until its answer is posted. There are two lanes per assistant. sends hands
// messages over and may wait for the agent; ends follows turns and posts, and never waits for one.
type Requests struct {
	rt    *Runtime
	opt   RequestOptions
	store *parequest.Store
	post  *parequest.Poster
	front *ackLane
	marks requestMarks

	sends, ends *passes

	startMu   sync.Mutex
	recovered bool

	mu        sync.Mutex
	stopTimer func() bool
	closed    bool
	fresh     map[string]wakeup // messages that are at hand, by request, until they are handed over
	results   map[string]result // of the last hand-over, by assistant, until it is recorded
}

func newRequests(rt *Runtime, opt RequestOptions) *Requests {
	if opt.Now == nil {
		opt.Now = time.Now
	}
	if opt.After == nil {
		opt.After = func(d time.Duration, f func()) func() bool { return time.AfterFunc(d, f).Stop }
	}
	if opt.Hold == nil {
		opt.Hold = func(context.Context, string) (Hold, error) { return Hold{}, nil }
	}
	if opt.Text == nil {
		opt.Text = func(context.Context, string) (string, error) { return "", nil }
	}
	q := &Requests{rt: rt, opt: opt, fresh: map[string]wakeup{}, results: map[string]result{}}
	q.marks = requestMarks{Requests: q, turns: map[string]*shownTurn{}}
	q.store = parequest.New(opt.DB, parequest.Options{
		Now: opt.Now, Notice: opt.Notice, Changed: q.marks.changed, Updated: q.updated,
	})
	poster := parequest.PosterOptions{
		Actor: func(_ context.Context, botID string) (contract.Actor, error) {
			return contract.Actor{Kind: contract.Bot, ID: q.member(botID).MemberID, HostID: rt.LocalHostID()}, nil
		},
		Text: opt.Text, Answered: q.answered, Posted: opt.Posted,
	}
	if opt.Front == nil {
		q.post = parequest.NewPoster(q.store, requestIM{rt}, poster)
	} else {
		q.front = newAckLane(q, poster)
		q.post = q.front.Poster()
	}
	q.sends, q.ends = newPasses(opt, q.sendPass), newPasses(opt, q.endPass)
	return q
}

// Requests is nil when the messages take the way with the wakes.
func (r *Runtime) Requests() *Requests {
	q, _ := r.path.(*Requests)
	return q
}

// requestIM posts with whatever client the messenger has at that moment.
type requestIM struct{ rt *Runtime }

func (c requestIM) SendMessage(ctx context.Context, cmd contract.SendMessageCmd) (contract.Message, error) {
	return c.rt.Client().SendMessage(ctx, cmd)
}

func (c requestIM) GetConversation(ctx context.Context, id string) (contract.Conversation, error) {
	return c.rt.Client().GetConversation(ctx, id)
}

// member is an assistant as a member of the messenger, also one that was deleted meanwhile.
func (q *Requests) member(botID string) LocalBot {
	if bot, ok := q.rt.lookupLocalBot(botID); ok {
		return bot
	}
	return LocalBot{ID: botID, MemberID: "bot_" + botID}
}

func (q *Requests) warn(what string, err error) {
	q.rt.logger.Warn("im requests: "+what, "error", sanitizeErr(err))
}

func (q *Requests) file(ctx context.Context, w wakeup) error {
	m := parequest.Message{
		BotID: w.bot.ID, ConversationID: w.msg.ConversationID, RootID: w.msg.RootID, MessageID: w.msg.ID,
		Key: wakeKey(w.msg, w.remote), Remote: w.remote || w.msg.Pending, Owner: q.rt.isOwnerMemberID(w.msg.Sender.ID), SentAt: w.msg.CreatedAt,
	}
	var r parequest.Created
	var err error
	var run AckRun
	if q.front != nil && m.Owner && !m.Remote && w.msg.Sender.Kind == contract.Human &&
		w.msg.Sender.ID == q.rt.LocalOwner().ID {
		run = q.opt.Front.Bind(ctx, m.BotID)
	}
	if run != nil {
		var grant pafront.Grant
		r, grant, err = q.front.ClaimAck(ctx, m, w.msg.Body)
		if err == nil {
			q.front.start(r.Request, w.msg.Body, grant, run)
		} else if r.ID != "" {
			// ClaimAck also files ordinary S2 requests on bypass or refusal.
			// Verify persistence before swallowing a possible write error.
			r.Request, err = q.store.Get(ctx, r.ID)
		}
		w.ackCovered = r.Covered
	} else {
		r, err = q.store.Create(ctx, m)
	}
	if err != nil {
		return err
	}
	if r.State == parequest.Received {
		q.mu.Lock()
		q.fresh[r.ID] = w
		q.mu.Unlock()
	}
	q.sends.kick(w.bot.ID)
	return nil
}

// takeFresh returns a message that is still at hand from when it came.
func (q *Requests) takeFresh(id string) (wakeup, bool) {
	q.mu.Lock()
	defer q.mu.Unlock()
	w, ok := q.fresh[id]
	delete(q.fresh, id)
	return w, ok
}

// Recover finds out what became of the requests while Gian was away. Nothing is handed over before
// it is through. It has to run before the sessions start anything that waited.
func (q *Requests) Recover(ctx context.Context) error {
	q.startMu.Lock()
	defer q.startMu.Unlock()
	if q.recovered {
		return nil
	}
	if err := q.store.MoveWakes(ctx, func(w imwake.Wake) bool {
		msg, err := q.rt.Client().GetMessage(ctx, w.ConversationID, w.MessageID)
		return err == nil && q.rt.isOwnerMemberID(msg.Sender.ID)
	}); err != nil {
		return err
	}
	if err := q.store.Start(ctx); err != nil {
		return err
	}
	if err := q.store.Prune(ctx); err != nil {
		return err
	}
	open, err := q.store.Unanswered(ctx)
	if err != nil {
		return err
	}
	q.marks.restore(ctx, open)
	q.recovered = true
	return nil
}

func (q *Requests) resume(ctx context.Context, _ bool) {
	if err := q.Recover(ctx); err != nil {
		q.warn("not read at the start", err)
	}
	q.lookAround()
}

// lookAround lets everything that is open be looked at, now and from time to time.
func (q *Requests) lookAround() {
	busy, err := q.store.Busy(context.Background())
	if err != nil {
		q.warn("not read", err)
	}
	for _, botID := range busy {
		q.Look(botID)
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.stopTimer != nil {
		q.stopTimer()
	}
	if !q.closed {
		q.stopTimer = q.opt.After(lookAround, q.lookAround)
	}
}

// Look comes when something changed for an assistant: it was resumed, or the queue of its session is
// another one.
func (q *Requests) Look(botID string) {
	q.ends.kick(botID)
	q.sends.kick(botID)
}

// TurnReserved is the session manager's hook: a turn is about to start with a delivery.
func (q *Requests) TurnReserved(ctx context.Context, sessionID, turnID, queueID, deliveryID string) {
	if _, _, err := q.store.TurnReserved(ctx, sessionID, turnID, queueID, deliveryID); err != nil {
		q.warn("turn not linked", err)
	}
}

// SessionChanged comes when a turn is over and recorded, or when a session's queue is another one.
// turnID may be empty.
func (q *Requests) SessionChanged(ctx context.Context, sessionID, turnID string) {
	rows, err := q.opt.DB.Reader().QueryContext(ctx, `SELECT id FROM pa_bots WHERE session_id = ?
		UNION SELECT bot_id FROM pa_requests WHERE s2_turn_id = ?`, sessionID, turnID) // it may have another session by now
	if err != nil {
		q.warn("session not read", err)
		return
	}
	defer rows.Close()
	for rows.Next() {
		var botID string
		if rows.Scan(&botID) == nil {
			q.Look(botID)
		}
	}
}

// endPass brings the requests of an assistant in line with its turns, and posts what is due.
func (q *Requests) endPass(ctx context.Context, botID string) time.Time {
	again, err := q.post.Settle(ctx, botID)
	if err != nil && ctx.Err() == nil {
		q.warn("turns not settled", err)
		again = earliest(again, q.opt.Now().Add(lookAgain))
	}
	q.sends.kick(botID) // the session may have given a message back
	return again
}

// Closing tells that the agents are about to be stopped.
func (q *Requests) Closing() {
	if q.front != nil {
		q.front.cancel()
	}
	q.post.Closing()
}

func (q *Requests) stop(ctx context.Context) error {
	q.mu.Lock()
	q.closed = true
	if q.stopTimer != nil {
		q.stopTimer()
	}
	q.mu.Unlock()
	if q.front != nil {
		q.front.stop()
	}
	return q.sends.close(ctx, q.sends.lanes.Close)
}

// Close posts what the last turns left. The sessions are closed by now. Runtime.Close does it.
func (q *Requests) Close(ctx context.Context) error {
	busy, err := q.store.Busy(ctx)
	for _, botID := range busy {
		q.ends.kick(botID)
	}
	return errors.Join(err, q.ends.close(ctx, q.ends.lanes.Finish))
}

func (q *Requests) say(ctx context.Context, botID string, cmd contract.SendMessageCmd) (contract.Message, error) {
	say := q.post.Say
	if q.front != nil {
		say = q.front.CloseAckOnS2Answer
	}
	msg, err := say(ctx, botID, "", cmd)
	var notCounted *parequest.NotCountedError
	if errors.As(err, &notCounted) { // it is there, so sending it again would be wrong
		q.warn("message of an assistant", err)
		return msg, nil
	}
	return msg, err
}

// Retry runs a request again that failed or expired. epoch is the run that the owner saw.
func (q *Requests) Retry(ctx context.Context, id string, epoch int) (parequest.Request, error) {
	r, err := q.store.RetryOwned(ctx, id, epoch)
	var waiting *parequest.InQueueError
	if errors.As(err, &waiting) && q.opt.TakeBack != nil {
		limited, cancel := context.WithTimeout(ctx, takeBackLimit)
		defer cancel()
		if err := q.opt.TakeBack(limited, waiting.SessionID, waiting.QueueID); err != nil {
			return r, errors.Join(parequest.ErrRefused, err)
		}
		r, err = q.store.RetryOwned(ctx, id, epoch)
	}
	if err == nil {
		q.Look(r.BotID)
	}
	return r, err
}

func (q *Requests) retry(ctx context.Context, conversationID, messageID string, bot LocalBot) error {
	r, err := q.store.Find(ctx, bot.ID, conversationID, messageID)
	id := r.ID
	if err == nil && r.MergedInto != "" {
		r, err = q.store.Get(ctx, r.MergedInto)
	}
	if err == nil {
		_, err = q.Retry(ctx, id, r.Epoch)
	}
	switch {
	case errors.Is(err, parequest.ErrNotFound):
		return &contract.Error{Code: contract.NotFound, Message: "this message was not sent to the assistant"}
	case errors.Is(err, parequest.ErrRefused):
		return &contract.Error{Code: contract.Conflict, Message: "this message can't be tried again now"}
	}
	return err
}

func (q *Requests) changed(ctx context.Context, msg contract.Message) {
	q.mu.Lock()
	for id, w := range q.fresh {
		if w.msg.ID == msg.ID {
			delete(q.fresh, id) // it is read again
		}
	}
	q.mu.Unlock()
	if msg.DeletedAt == nil {
		return
	}
	_, queued, err := q.store.MessageDeleted(ctx, msg.ConversationID, msg.ID)
	if err != nil {
		q.warn("deleted message", err)
	}
	for _, left := range queued {
		q.takeBack(left)
	}
}

// takeBack takes a message that was deleted out of a session's queue. It waits while the session
// starts something, so it has a lane of its own.
func (q *Requests) takeBack(left parequest.InQueueError) {
	if q.opt.TakeBack == nil {
		return
	}
	q.sends.lanes.Go("queue:"+left.SessionID, func(ctx context.Context) {
		if err := q.opt.TakeBack(ctx, left.SessionID, left.QueueID); err != nil && ctx.Err() == nil {
			q.warn("deleted message still in the queue", err)
		}
	})
}

// BotDeleted comes after an assistant was deleted.
func (q *Requests) BotDeleted(ctx context.Context, botID string) error {
	return q.store.BotDeleted(ctx, botID)
}

// FrontOff fences open grants on an explicit owner opt-out. Raw configuration
// changes still bind only at admission, as do model and effort changes.
func (q *Requests) FrontOff(ctx context.Context, botID string) error {
	return q.store.SkipDisabledAcks(ctx, botID)
}

// MaySteer tells whether a message belongs into a running turn: only if all others in it come from
// the same conversation and thread. A turn that no message started belongs to all of them, so that
// the owner can still reach the assistant in it.
func (q *Requests) MaySteer(ctx context.Context, turnID, conversationID, rootID string) bool {
	rs, err := q.store.InTurn(ctx, turnID)
	return err == nil && !slices.ContainsFunc(rs, func(r parequest.Request) bool {
		return r.ConversationID != conversationID || r.RootID != rootID
	})
}

// answered looks for an answer that wasn't counted: one that the assistant wrote under an older
// version of Gian, or a reaction in a turn that wasn't about the message.
func (q *Requests) answered(ctx context.Context, r parequest.Request, turn parequest.Turn) (bool, error) {
	client, self := q.rt.Client(), q.member(r.BotID).MemberID
	gone := func(err error) bool {
		var no *contract.Error
		return errors.As(err, &no) && no.Code == contract.NotFound
	}
	if turn.Late {
		started, err := q.turnStarted(ctx, turn.ID)
		if err != nil {
			return false, err
		}
		for _, root := range []string{r.RootID, r.MessageID} {
			msgs, err := client.ListMessages(ctx, r.ConversationID, root)
			if err != nil && !gone(err) {
				return false, err
			}
			if slices.ContainsFunc(msgs, func(m contract.Message) bool {
				return m.Sender.ID == self && !strings.HasPrefix(m.ClientMsgID, "turn-reply-") && !strings.HasPrefix(m.ClientMsgID, parequest.OwnPrefix) &&
					!m.CreatedAt.Before(started) && !m.CreatedAt.After(turn.Ended.Add(2*time.Second))
			}) {
				return true, nil
			}
		}
	}
	if turn.Background {
		msg, err := client.GetMessage(ctx, r.ConversationID, r.MessageID)
		if err != nil && !gone(err) {
			return false, err
		}
		return slices.ContainsFunc(msg.Reactions, func(re contract.Reaction) bool { return slices.Contains(re.MemberIDs, self) }), nil
	}
	return false, nil
}

func (q *Requests) turnStarted(ctx context.Context, turnID string) (time.Time, error) {
	var at int64
	err := q.opt.DB.Reader().QueryRowContext(ctx, `SELECT COALESCE(strftime('%s', started_at), 0) FROM turns WHERE id = ?`, turnID).Scan(&at)
	return time.Unix(at, 0), err
}
