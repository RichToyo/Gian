package parequest

import (
	"cmp"
	"context"
	"database/sql"
	"errors"
	"slices"
	"sync"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// Request is one message for one assistant.
type Request struct {
	ID, BotID, ConversationID, RootID, MessageID string

	Key    string // names the message also before it has its final ID
	Remote bool   // not from the messenger of this Host
	Owner  bool   // the owner wrote it

	State      State
	Reason     string
	Epoch      int // number of the run; Retry starts the next one
	MergedInto string

	Ack      string
	AckAt    time.Time
	FrontDue time.Time

	DeliveryID string // names the hand-over to the session manager
	TurnID     string
	Started    bool // it started the turn, and wasn't added to a running one
	Posts      int  // messages of System 2 that count as its answer

	Notice    string // what the owner is told, or was
	noticeIs  string
	Attempts  int
	Handovers int
	Next      time.Time // when it is due: to hand over, to post or to tell

	Sent, ActiveSince, Finished time.Time
}

type Options struct {
	Now func() time.Time
	// Started is when this Host started. What was older than MaxAge by then isn't sent by itself.
	Started time.Time
	// Notice says what the owner is told about a request that failed or is held, or "" for nothing.
	// Of messages that are answered together the oldest one is asked about; its Owner then says
	// whether any of them is the owner's.
	// detail is the error behind it, if there is one. It is called within a transaction, so it must
	// not write to the database.
	Notice func(r Request, detail string) string
	// Changed comes after every change of a request that somebody can see, in the order of the changes:
	// what it was and what it is now, and the error behind it if there is one. A new request was
	// nothing before. The next change waits for it, so it must not call the store to change something.
	Changed func(was, is Request, detail string)
	// Updated invalidates status snapshots after commit, including slot-only
	// changes which do not change a receipt. Like Changed, it must not write.
	Updated func(id string, slotOnly bool)
}

// Store owns the table pa_requests. Every method that names an event is one transaction, and asks
// the table changes whether the event may happen.
type Store struct {
	db  *sqlite.DB
	opt Options
	mu  sync.Mutex // held for one event and the calls of Changed after it

	// For tests.
	trace  func(query string, args []any)
	commit func(after bool)
}

func New(db *sqlite.DB, opt Options) *Store {
	if opt.Now == nil {
		opt.Now = time.Now
	}
	if opt.Started.IsZero() {
		opt.Started = opt.Now()
	}
	if opt.Notice == nil {
		opt.Notice = func(Request, string) string { return "" }
	}
	return &Store{db: db, opt: opt}
}

type querier interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}

// tx is one event being recorded.
type tx struct {
	*sql.Tx
	*Store
	ctx     context.Context
	now     time.Time
	changed []changed
	ackOnly []string
	details map[string]string // by request, see tell
	err     error             // of tell
}

type changed struct{ was, is Request }

// write runs one event. It goes through even if the caller gives up meanwhile: what happened has
// to be recorded. The database has one writer, so events never overlap.
func (s *Store) write(ctx context.Context, event func(*tx) error) error {
	ctx = context.WithoutCancel(ctx)
	s.mu.Lock()
	defer s.mu.Unlock()
	sqlTx, err := s.db.Writer().BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = sqlTx.Rollback() }()
	t := &tx{Tx: sqlTx, Store: s, ctx: ctx, now: s.opt.Now(), details: map[string]string{}}
	if err := event(t); err != nil || t.err != nil {
		return cmp.Or(err, t.err)
	}
	if s.commit != nil {
		s.commit(false)
		defer func() { s.commit(true) }()
	}
	if err := sqlTx.Commit(); err != nil {
		return err
	}
	if s.opt.Changed != nil {
		for _, c := range t.changed {
			s.opt.Changed(c.was, c.is, t.details[c.is.ID])
		}
	}
	if s.opt.Updated != nil {
		for _, c := range t.changed {
			s.opt.Updated(c.is.ID, false)
		}
		for _, id := range t.ackOnly {
			s.opt.Updated(id, true)
		}
	}
	return nil
}

func (t *tx) exec(query string, args ...any) error {
	if t.trace != nil {
		t.trace(query, args)
	}
	_, err := t.ExecContext(t.ctx, query, args...)
	return err
}

// ask reads one value.
func ask[T any](t *tx, query string, args ...any) (v T, err error) {
	if t.trace != nil {
		t.trace(query, args)
	}
	err = t.QueryRowContext(t.ctx, query, args...).Scan(&v)
	return v, err
}

const columns = `id, bot_id, conversation_id, root_id, message_id, message_key, remote, sender, state, reason, epoch,
	COALESCE(merged_into, ''), ack_state, COALESCE(ack_at, ''), COALESCE(front_due_at, ''), COALESCE(s2_delivery_id, ''),
	COALESCE(s2_turn_id, ''), s2_started, s2_posts, notice_text, notice_state, attempts, handovers,
	COALESCE(next_attempt_at, ''), created_at, active_since, COALESCE(finished_at, '')`

// oldestFirst is the order in which the owner wrote.
const oldestFirst = ` ORDER BY created_at, rowid`

func (s *Store) list(ctx context.Context, q querier, where string, args ...any) ([]Request, error) {
	query := `SELECT ` + columns + ` FROM pa_requests WHERE ` + where + oldestFirst
	if s.trace != nil {
		s.trace(query, args)
	}
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Request
	for rows.Next() {
		var r Request
		var sender, ackAt, frontDue, next, sent, active, finished string
		if err := rows.Scan(&r.ID, &r.BotID, &r.ConversationID, &r.RootID, &r.MessageID, &r.Key, &r.Remote, &sender, &r.State,
			&r.Reason, &r.Epoch, &r.MergedInto, &r.Ack, &ackAt, &frontDue, &r.DeliveryID, &r.TurnID, &r.Started, &r.Posts,
			&r.Notice, &r.noticeIs, &r.Attempts, &r.Handovers, &next, &sent, &active, &finished); err != nil {
			return nil, err
		}
		r.Owner = sender == "owner"
		for from, to := range map[*string]*time.Time{&ackAt: &r.AckAt, &frontDue: &r.FrontDue, &next: &r.Next, &sent: &r.Sent,
			&active: &r.ActiveSince, &finished: &r.Finished} {
			*to, _ = time.Parse(timeLayout, *from)
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (t *tx) list(where string, args ...any) ([]Request, error) {
	return t.Store.list(t.ctx, t.Tx, where, args...)
}

func (t *tx) get(id string) (Request, error) { return one(t.list(`id = ?`, id)) }

func one(rs []Request, err error) (Request, error) {
	if err == nil && len(rs) == 0 {
		err = ErrNotFound
	}
	if err != nil {
		return Request{}, err
	}
	return rs[0], nil
}

// Get returns a request as it is now.
func (s *Store) Get(ctx context.Context, id string) (Request, error) {
	return one(s.list(ctx, s.db.Reader(), `id = ?`, id))
}

// Group returns the requests that are answered together with a request, oldest first: these are the
// messages to hand over. A merged request shows the state of its head, which is the one without
// MergedInto.
func (s *Store) Group(ctx context.Context, id string) ([]Request, error) {
	r, err := s.Get(ctx, id)
	if err != nil {
		return nil, err
	}
	if r.MergedInto != "" {
		id = r.MergedInto
	}
	return s.list(ctx, s.db.Reader(), `(id = ? OR merged_into = ?)`, id, id)
}

// InTurn returns the requests of a turn, oldest first.
func (s *Store) InTurn(ctx context.Context, turnID string) ([]Request, error) {
	return s.list(ctx, s.db.Reader(), `s2_turn_id = ?`, turnID)
}

// Waiting returns the requests of an assistant that have to be handed over, oldest first. Next says
// when; a time that is over or zero means now.
func (s *Store) Waiting(ctx context.Context, botID string) ([]Request, error) {
	return s.list(ctx, s.db.Reader(), `bot_id = ? AND finished_at IS NULL
		AND (state = 'received' OR (state = 'main_queued' AND next_attempt_at IS NOT NULL))`, botID)
}

// Kept returns the requests of an assistant that are held, oldest first.
func (s *Store) Kept(ctx context.Context, botID string) ([]Request, error) {
	return s.list(ctx, s.db.Reader(), `bot_id = ? AND finished_at IS NULL AND state = 'held'`, botID)
}

// Busy returns the assistants that have open requests, or a notice that isn't posted yet.
func (s *Store) Busy(ctx context.Context) (bots []string, err error) {
	rows, err := s.db.Reader().QueryContext(ctx, `SELECT bot_id FROM pa_requests WHERE finished_at IS NULL
		UNION SELECT bot_id FROM pa_requests WHERE notice_state = 'due'`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		bots = append(bots, id)
	}
	return bots, rows.Err()
}

// Unanswered returns the requests that wait for their answer or can be tried again.
func (s *Store) Unanswered(ctx context.Context) ([]Request, error) {
	const unanswered = `(finished_at IS NULL OR state IN ('failed', 'expired'))`
	return s.list(ctx, s.db.Reader(), unanswered+` OR merged_into IN (SELECT id FROM pa_requests WHERE `+unanswered+`)`)
}

// Find returns the request that a message has for an assistant.
func (s *Store) Find(ctx context.Context, botID, conversationID, messageID string) (Request, error) {
	return one(s.list(ctx, s.db.Reader(), `bot_id = ? AND conversation_id = ? AND message_id = ?`, botID, conversationID, messageID))
}

func stamp(at time.Time) any {
	if at.IsZero() {
		return nil
	}
	return fixed(at)
}

func fixed(at time.Time) string { return at.UTC().Format(timeLayout) }

func orNull(s string) any {
	if s == "" {
		return nil
	}
	return s
}

// save records what an event made of a request. The only other code that changes rows is the one
// that closes slots.
func (t *tx) save(ev Event, was Request, r *Request) error {
	if err := allowed(ev, was.State, r.State); err != nil {
		return err
	}
	if r.Ack == AckOpen && !r.State.takesAck() {
		r.Ack = AckSkipped
	}
	if !r.State.finished() {
		r.Finished = time.Time{}
	} else if r.Finished.IsZero() {
		r.Finished = t.now
	}
	if seen := func(r Request) Request {
		return Request{MessageID: r.MessageID, State: r.State, Reason: r.Reason, Epoch: r.Epoch, TurnID: r.TurnID, MergedInto: r.MergedInto}
	}; seen(was) != seen(*r) {
		t.changed = append(t.changed, changed{was, *r})
	} else if was.Ack != r.Ack {
		t.ackOnly = append(t.ackOnly, r.ID)
	}
	return t.exec(`UPDATE pa_requests SET message_id = ?, state = ?, reason = ?, epoch = ?, merged_into = ?, ack_state = ?, ack_at = ?,
			s2_delivery_id = ?, s2_turn_id = ?, s2_started = ?, s2_posts = ?, notice_text = ?, notice_state = ?, attempts = ?,
			handovers = ?, next_attempt_at = ?, active_since = ?, updated_at = ?, finished_at = ?
		WHERE id = ?`,
		r.MessageID, r.State, r.Reason, r.Epoch, orNull(r.MergedInto), r.Ack, stamp(r.AckAt),
		orNull(r.DeliveryID), orNull(r.TurnID), r.Started, r.Posts, r.Notice, r.noticeIs, r.Attempts,
		r.Handovers, stamp(r.Next), fixed(r.ActiveSince), stamp(t.now), stamp(r.Finished), r.ID)
}

// change loads a request, lets do change it and saves it.
func (s *Store) change(ctx context.Context, ev Event, id string, do func(*tx, *Request) error) (r Request, err error) {
	err = s.write(ctx, func(t *tx) error {
		if r, err = t.get(id); err != nil {
			return err
		}
		was := r
		if len(changes[ev][was.State]) == 0 {
			return allowed(ev, was.State, "")
		}
		if err := do(t, &r); err != nil {
			return err
		}
		return t.save(ev, was, &r)
	})
	return r, err
}

// tell gives a request the notice that belongs to its state. Nobody wants to hear days later about
// a message that Gian lost sight of; it still shows that it wasn't answered.
func (t *tx) tell(r *Request, detail string) {
	t.details[r.ID] = detail
	r.Notice, r.noticeIs, r.Attempts, r.Next = "", "", 0, time.Time{}
	if t.now.Sub(r.ActiveSince) > PostFor {
		return
	}
	about := *r
	if !about.Owner {
		var err error
		about.Owner, err = ask[bool](t, `SELECT EXISTS (SELECT 1 FROM pa_requests WHERE merged_into = ? AND sender = 'owner')`, r.ID)
		t.err = cmp.Or(t.err, err)
	}
	if r.Notice = t.opt.Notice(about, detail); r.Notice != "" {
		r.noticeIs, r.Next = noticeDue, t.now
	}
}

func (r *Request) forgetNotice() {
	if r.noticeIs == noticeDue {
		r.Notice, r.noticeIs = "", ""
	}
}

func (t *tx) fail(r *Request, reason, detail string) {
	r.State, r.Reason = Failed, reason
	t.tell(r, detail)
}

func (r *Request) end(state State, reason string) {
	r.State, r.Reason, r.Attempts, r.Next = state, reason, 0, time.Time{}
	r.forgetNotice()
}

// tooOld reports whether a request had waited too long when Gian started. How long it waits while
// Gian runs doesn't matter.
func (t *tx) tooOld(r Request) bool { return r.ActiveSince.Before(t.opt.Started.Add(-MaxAge)) }

// sameThread is the rule for messages of System 2: one of them counts for a request in the same
// thread, and an empty thread on either side matches all. System 2 usually answers a message in the
// thread under it, so the request has no thread and the answer has one.
//
// The same rule closes the acknowledgement. It has to cover at least what counts as an answer, or an
// acknowledgement could follow the answer. That it sometimes closes the one of a message elsewhere
// in the conversation costs little: the status mark still shows that work goes on.
const sameThread = `(root_id = ? OR root_id = '' OR ? = '')`

// closeAcks closes the open slots that a message of System 2 overtakes. That happens before it is
// posted, and again after it: another message may have been stored meanwhile.
func (t *tx) closeAcks(botID, conversationID, rootID string) error {
	return t.skipSlots(`bot_id = ? AND conversation_id = ? AND ack_state = 'open' AND `+sameThread,
		botID, conversationID, rootID, rootID)
}

func (t *tx) skipSlots(where string, args ...any) error {
	query := `UPDATE pa_requests SET ack_state = 'skipped', ack_at = NULL, updated_at = ? WHERE ` + where
	args = append([]any{stamp(t.now)}, args...)
	if t.opt.Updated == nil {
		return t.exec(query, args...)
	}
	rows, err := t.QueryContext(t.ctx, query+" RETURNING id", args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return err
		}
		t.ackOnly = append(t.ackOnly, id)
	}
	return rows.Err()
}

func (s *Store) closeAcks(ctx context.Context, botID, conversationID, rootID string) error {
	return s.write(ctx, func(t *tx) error { return t.closeAcks(botID, conversationID, rootID) })
}

// SkipDisabledAcks leaves an explicit bot override alone when the global
// default changes. A slot already claimed for delivery is never reopened.
func (s *Store) SkipDisabledAcks(ctx context.Context, bot string) error {
	return s.write(ctx, func(t *tx) error {
		return t.skipSlots(`ack_state='open' AND (?='' OR bot_id=?) AND
			COALESCE((SELECT value FROM config WHERE key='pa_front_mode:' || pa_requests.bot_id),
			         (SELECT value FROM config WHERE key='pa_front_mode'), 'off') <> 'ack'`, bot, bot)
	})
}

// others tells whether list has a request other than r for which is holds.
func others(list []Request, r Request, is func(Request) bool) bool {
	return slices.ContainsFunc(list, func(o Request) bool { return o.ID != r.ID && is(o) })
}

func found(err error) (bool, error) {
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}
