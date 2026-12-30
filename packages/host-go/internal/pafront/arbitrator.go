package pafront

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-IM/pkg/contract"
)

type Options struct {
	Now    func() time.Time
	Poster parequest.PosterOptions
	// Scope and Poster.Actor are read-only. The final answer check runs
	// inside the staging transaction and must not acquire the Host writer.
	Scope func(context.Context, parequest.Request) (Scope, error)
	// Read must scope the lookup to this request, never a caller-supplied session.
	Read func(context.Context, parequest.Request, string, json.RawMessage) (json.RawMessage, error)
	// StageAnswer saves the immutable command in the same transaction as the
	// answer fence. Required only for the locked answer experiment. No outbox
	// migration or delivery recovery is installed by this package.
	StageAnswer func(context.Context, *sql.Tx, contract.SendMessageCmd) error
}

type Arbitrator struct {
	db     *sqlite.DB
	store  *parequest.Store
	im     parequest.IM
	poster *parequest.Poster
	opt    Options
}

// New uses the store's database and clock. All S2 posts, including Settle,
// must share Poster so the decision and IM send have one conversation lock.
func New(db *sqlite.DB, store *parequest.Store, im parequest.IM, opt Options) *Arbitrator {
	if opt.Now == nil {
		opt.Now = time.Now
	}
	a := &Arbitrator{db: db, store: store, im: im, opt: opt}
	opt.Poster.Alone = func(ctx context.Context, r parequest.Request) (bool, error) {
		_, err := a.check(ctx, r, false)
		return err == nil, err
	}
	a.poster = parequest.NewPoster(store, im, opt.Poster)
	return a
}

func (a *Arbitrator) Poster() *parequest.Poster { return a.poster }

// CloseAckOnS2Answer closes matching slots before and after the actual S2 post.
// An empty root on either side matches every thread, unlike ack deduplication.
func (a *Arbitrator) CloseAckOnS2Answer(ctx context.Context, botID, turnID string, cmd contract.SendMessageCmd) (contract.Message, error) {
	return a.poster.Say(ctx, botID, turnID, cmd)
}

func (a *Arbitrator) check(ctx context.Context, r parequest.Request, preflight bool) (contract.Actor, error) {
	if a.opt.Scope == nil || a.opt.Poster.Actor == nil {
		return contract.Actor{}, ErrIneligible
	}
	actor, err := a.opt.Poster.Actor(ctx, r.BotID)
	if err != nil {
		return contract.Actor{}, errors.Join(ErrIneligible, err)
	}
	s, err := a.opt.Scope(ctx, r)
	if err != nil || actor != s.Assistant || !checkScope(r, s, preflight) {
		return contract.Actor{}, errors.Join(ErrIneligible, err)
	}
	return s.Assistant, nil
}

// Grant is a process-local capability. Bind it to one authenticated S1 turn,
// never reconstruct it from model arguments. Copies share the same fence.
type Grant struct{ slot *slot }

type slot struct {
	mu                    sync.Mutex
	a                     *Arbitrator
	request               parequest.Request
	mode                  Mode
	due                   time.Time
	closed, revoked, used bool
}

// ClaimAck creates the request even when S1 is skipped. Store.Create owns
// exact-thread deduplication and the deadline measured from message storage.
func (a *Arbitrator) ClaimAck(ctx context.Context, m parequest.Message, text string) (parequest.Created, Grant, error) {
	m.Front = !m.Remote && !strings.HasPrefix(strings.TrimSpace(text), "/")
	c, err := a.store.Create(ctx, m)
	if err != nil {
		return c, Grant{}, err
	}
	if !c.New || c.State != parequest.Received || !m.Front || c.Ack != parequest.AckOpen {
		return c, Grant{}, ErrLate
	}
	c.Covered, err = a.coveredByOtherBot(ctx, c.Request)
	if err == nil && c.Covered {
		err = ErrLate
	}
	if err == nil {
		_, err = a.check(ctx, c.Request, true)
	}
	if err == nil && !a.opt.Now().Before(c.FrontDue) {
		err = ErrLate
	}
	if err != nil {
		if skipErr := a.store.SkipAck(ctx, c.ID); skipErr != nil {
			err = errors.Join(err, skipErr)
		} else {
			c.Ack = parequest.AckSkipped
		}
		return c, Grant{}, err
	}
	s := &slot{a: a, request: c.Request, mode: ModeAck, due: c.FrontDue}
	return s.grant(ctx, c)
}

// ClaimAnswer always leaves delivery to S2, even if staging hooks were supplied.
func (a *Arbitrator) ClaimAnswer(ctx context.Context, m parequest.Message, _ Input) (parequest.Created, Grant, error) {
	m.Front = false
	c, err := a.store.Create(ctx, m)
	if err != nil {
		return c, Grant{}, err
	}
	return c, Grant{}, ErrDenied
}

func (s *slot) grant(ctx context.Context, c parequest.Created) (parequest.Created, Grant, error) {
	var err error
	if err = s.current(ctx); err != nil {
		// In particular, cancellation after reservation must not strand a
		// front row with no live grant or timer.
		if !s.closed {
			err = s.reject(ctx, err)
		}
		return c, Grant{}, err
	}
	return c, Grant{s}, nil
}

// current runs under the grant mutex. A store transition (including S2 posting,
// Retry or cancellation) invalidates a grant even if its timer hasn't fired.
func (s *slot) current(ctx context.Context) error {
	if s.closed || s.revoked {
		return ErrLate
	}
	if !s.a.opt.Now().Before(s.due) {
		return s.reject(ctx, ErrLate)
	}
	r, err := s.a.store.Get(ctx, s.request.ID)
	if err != nil {
		return err
	}
	if r.Epoch != s.request.Epoch || (s.mode == ModeAck && r.Ack != parequest.AckOpen) ||
		(s.mode == ModeAnswer && r.State != front) {
		s.closed = true
		return ErrLate
	}
	return nil
}

func (s *slot) reject(ctx context.Context, cause error) error {
	if err := s.release(ctx); err != nil && err != ErrLate {
		return errors.Join(cause, err)
	}
	return cause
}

func (s *slot) release(ctx context.Context) error {
	if s.closed {
		return ErrLate
	}
	// A storage error may require retrying the release. It must never
	// restore permission to read or post.
	s.revoked = true
	ctx = context.WithoutCancel(ctx)
	var err error
	if s.mode == ModeAck {
		// S2 already owns the answer. Its delivery epoch must not change.
		err = s.a.store.SkipAck(ctx, s.request.ID)
		if errors.Is(err, parequest.ErrRefused) {
			err = ErrLate
		}
	} else {
		err = s.transfer(ctx)
	}
	s.closed = err == nil || errors.Is(err, ErrLate)
	return err
}

// ExpireIfDue can be called by a Host timer. Calls also enforce their own deadline.
func (g Grant) ExpireIfDue(ctx context.Context) (bool, error) {
	s := g.slot
	if s == nil {
		return false, ErrLate
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || (!s.revoked && s.a.opt.Now().Before(s.due)) {
		return false, nil
	}
	err := s.release(ctx)
	return err == nil, err
}

// HandoffToS2 also covers a stopped turn or a session that ended without a call.
func (g Grant) HandoffToS2(ctx context.Context) error {
	s := g.slot
	if s == nil {
		return ErrLate
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.release(ctx)
}

func (g Grant) CommitAck(ctx context.Context, text string) error {
	return g.Respond(ctx, Response{Kind: "ack", Text: text})
}

func (g Grant) CommitAnswer(ctx context.Context, text string) error {
	return g.Respond(ctx, Response{Kind: "answer", Text: text})
}

// Call is the pa_front tool boundary. A late response is an ordinary
// negative acknowledgement, not a reason for the model to retry.
func (g Grant) Call(ctx context.Context, method string, params json.RawMessage) (json.RawMessage, error) {
	if g.slot == nil {
		return nil, ErrDenied
	}
	// Accept the old spelling on calls only. Both names share one grant.
	if method != RespondMethod && method != "pa.front.respond" {
		return g.Lookup(ctx, method, params)
	}
	var response Response
	dec := json.NewDecoder(bytes.NewReader(params))
	dec.DisallowUnknownFields()
	if !utf8.Valid(params) || !json.Valid(params) || dec.Decode(&response) != nil {
		return nil, errors.Join(ErrInvalid, g.HandoffToS2(ctx))
	}
	err := g.Respond(ctx, response)
	switch {
	case err == ErrLate:
		return json.RawMessage(`{"accepted":false,"state":"too_late"}`), nil
	case err != nil:
		return nil, err
	case response.Kind == "handoff":
		return json.RawMessage(`{"accepted":true,"state":"handoff"}`), nil
	default:
		return json.RawMessage(`{"accepted":true,"state":"posted"}`), nil
	}
}

// Respond handles pa_front_respond. Only nil means accepted. A validated
// handoff's reason and brief are for S2, never for IM.
func (g Grant) Respond(ctx context.Context, r Response) error {
	s := g.slot
	if s == nil {
		return ErrLate
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.current(ctx); err != nil {
		return err
	}
	if err := r.validate(s.mode); err != nil {
		return s.reject(ctx, err)
	}
	switch r.Kind {
	case "handoff":
		return s.release(ctx)
	case "ack":
		ok, err := s.a.poster.Acknowledge(ctx, s.request.ID, r.Text)
		if !ok {
			if err == nil {
				err = ErrLate
			}
			return s.reject(ctx, err)
		}
		s.closed = true
		return nil
	default:
		return s.answer(ctx, strings.TrimSpace(r.Text))
	}
}

// Lookup is the only path for non-respond methods. Spend the budget before
// leaving the lock; a blocked read must not block timeout or revocation.
func (g Grant) Lookup(ctx context.Context, method string, params json.RawMessage) (json.RawMessage, error) {
	s := g.slot
	if s == nil {
		return nil, ErrDenied
	}
	s.mu.Lock()
	if s.mode != ModeAnswer || !slices.Contains(reads, method) || s.a.opt.Read == nil {
		defer s.mu.Unlock()
		return nil, s.reject(ctx, ErrDenied)
	}
	if err := s.current(ctx); err != nil {
		s.mu.Unlock()
		return nil, err
	}
	if s.used {
		s.mu.Unlock()
		return nil, ErrLookupLimit
	}
	s.used = true
	s.mu.Unlock()
	raw, err := s.a.opt.Read(ctx, s.request, method, params)
	if err != nil {
		return nil, err
	}
	result, err := LimitJSON(raw)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err = s.current(ctx); err != nil {
		return nil, err
	}
	return result, nil
}
