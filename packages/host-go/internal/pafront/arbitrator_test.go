package pafront

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-IM/pkg/contract"
)

type world struct {
	*Arbitrator
	t             *testing.T
	clock         atomic.Int64
	member        atomic.Pointer[contract.Member]
	checks, reads atomic.Int32
	mu            sync.Mutex
	posts         []contract.SendMessageCmd
	sendErr       error
}

func (w *world) SendMessage(_ context.Context, cmd contract.SendMessageCmd) (contract.Message, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.posts = append(w.posts, cmd)
	return contract.Message{}, w.sendErr
}
func (w *world) GetConversation(context.Context, string) (contract.Conversation, error) {
	return eligible().Conversation, nil
}

func newWorld(t *testing.T) *world {
	t.Helper()
	db, err := sqlite.Open(t.Context(), sqlite.Options{Path: filepath.Join(t.TempDir(), "pa.db"), LogWriter: io.Discard})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	_, err = db.Writer().Exec(`
 INSERT INTO workspaces (id,name,path) VALUES ('w','W','/tmp/w');
 INSERT INTO sessions (id,workspace_id,executor) VALUES ('s','w','codex');
 INSERT INTO pa_bots (id,name,session_id) VALUES ('b','Assistant','s');
 CREATE TABLE staged (id TEXT PRIMARY KEY, cmd TEXT NOT NULL);`)
	if err != nil {
		t.Fatal(err)
	}
	w := &world{t: t}
	now := func() time.Time { return time.Unix(1700000000, w.clock.Load()).UTC() }
	store := parequest.New(db, parequest.Options{Now: now})
	w.Arbitrator = New(db, store, w, Options{
		Now:    now,
		Poster: parequest.PosterOptions{Actor: func(context.Context, string) (contract.Actor, error) { return eligible().Assistant, nil }},
		Scope: func(context.Context, parequest.Request) (Scope, error) {
			w.checks.Add(1)
			s := eligible()
			if member := w.member.Load(); member != nil {
				s.Members = append(s.Members, *member)
			}
			return s, nil
		},
		Read: func(_ context.Context, r parequest.Request, method string, _ json.RawMessage) (json.RawMessage, error) {
			w.reads.Add(1)
			if r.ID == "" || r.State != front || r.BotID != "b" {
				t.Error("unbound lookup")
			}
			return json.Marshal(strings.Repeat(method, 1000))
		},
		StageAnswer: func(ctx context.Context, tx *sql.Tx, cmd contract.SendMessageCmd) error {
			data, err := json.Marshal(cmd)
			if err != nil {
				return err
			}
			_, err = tx.ExecContext(ctx, "INSERT INTO staged VALUES (?,?)", cmd.ClientMsgID, string(data))
			return err
		},
	})
	return w
}

func message(id string) parequest.Message {
	return parequest.Message{BotID: "b", ConversationID: "c", RootID: "thread", MessageID: id, Owner: true}
}

func (w *world) claim(mode Mode, id string) (parequest.Created, Grant) {
	w.t.Helper()
	var c parequest.Created
	var g Grant
	var err error
	if mode == ModeAck {
		c, g, err = w.ClaimAck(w.t.Context(), message(id), "hi")
	} else {
		c, g, err = w.experimentalAnswer(w.t.Context(), message(id), Input{Text: "hi"})
	}
	if err != nil {
		w.t.Fatal(err)
	}
	return c, g
}

func (w *world) row(c parequest.Created, owner string, epoch int, state parequest.State, ack string) {
	w.t.Helper()
	r, err := w.store.Get(w.t.Context(), c.ID)
	if err != nil {
		w.t.Fatal(err)
	}
	var who string
	if err = w.db.Reader().QueryRow("SELECT answer_owner FROM pa_requests WHERE id=?", c.ID).Scan(&who); err != nil {
		w.t.Fatal(err)
	}
	if who != owner || r.Epoch != epoch || r.State != state || r.Ack != ack {
		w.t.Fatalf("got %v %v %v %v, want %v %v %v %v", who, r.Epoch, r.State, r.Ack, owner, epoch, state, ack)
	}
}

func (w *world) staged() int {
	w.t.Helper()
	var n int
	if err := w.db.Reader().QueryRow("SELECT count(*) FROM staged").Scan(&n); err != nil {
		w.t.Fatal(err)
	}
	return n
}

func race(n int, fn func(int)) {
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := range n {
		wg.Go(func() { <-start; fn(i) })
	}
	close(start)
	wg.Wait()
}

func TestAckVersusS2(t *testing.T) {
	w := newWorld(t)
	ctx := t.Context()
	for i := range 40 {
		w.clock.Add(int64(parequest.AckGap))
		c, g := w.claim(ModeAck, fmt.Sprint(i))
		before := len(w.posts)
		race(5, func(j int) {
			if j == i%5 {
				_, err := w.CloseAckOnS2Answer(ctx, "b", "", contract.SendMessageCmd{ConversationID: "c", Body: "S2"})
				if err != nil {
					t.Error(err)
				}
			} else if err := g.CommitAck(ctx, "S1"); err != nil && !errors.Is(err, ErrLate) {
				t.Error(err)
			}
		})
		posts := w.posts[before:]
		if len(posts) < 1 || len(posts) > 2 || posts[len(posts)-1].Body != "S2" {
			t.Fatal(posts)
		}
		ack := parequest.AckSkipped
		if len(posts) == 2 {
			if posts[0].ClientMsgID != "pa1:"+c.ID+":ack" || posts[0].Body != "S1" {
				t.Fatal(posts)
			}
			ack = parequest.AckSent
		}
		w.row(c, "s2", 1, parequest.Received, ack)
		if !errors.Is(g.CommitAck(ctx, "again"), ErrLate) {
			t.Fatal("late ack")
		}
	}
}

func TestThreadBurst(t *testing.T) {
	w := newWorld(t)
	ctx := t.Context()
	race(100, func(i int) {
		c, g, err := w.ClaimAck(ctx, message(fmt.Sprint(i)), "hi")
		if err != nil {
			if !errors.Is(err, ErrLate) || !c.Covered || c.Ack != parequest.AckSkipped {
				t.Errorf("not covered: %+v %v", c, err)
			}
			return
		}
		if err = g.CommitAck(ctx, "hello"); err != nil {
			t.Error(err)
		}
	})
	if len(w.posts) != 1 {
		t.Fatal(len(w.posts))
	}
	w.clock.Add(int64(30*time.Second - time.Nanosecond))
	if c, _, err := w.ClaimAck(ctx, message("early"), "hi"); !errors.Is(err, ErrLate) || !c.Covered {
		t.Fatal(c, err)
	}
	for i, root := range []string{"", "other"} {
		m := message(fmt.Sprintf("another%d", i))
		m.RootID = root
		if _, _, err := w.ClaimAck(ctx, m, "hi"); err != nil {
			t.Fatal(err)
		}
	}
	w.clock.Add(1)
	w.claim(ModeAck, "boundary")
}

func TestAnswerVersusExpiry(t *testing.T) {
	w := newWorld(t)
	ctx := t.Context()
	for i := range 40 {
		c, g := w.claim(ModeAnswer, fmt.Sprint(i))
		before := len(w.posts)
		var accepted, expired atomic.Int32
		race(6, func(j int) {
			if j == i%6 {
				w.clock.Add(int64(AnswerLimit))
				ok, err := g.ExpireIfDue(ctx)
				if err != nil {
					t.Error(err)
				}
				if ok {
					expired.Add(1)
				}
			} else if err := g.CommitAnswer(ctx, "answer"); err == nil {
				accepted.Add(1)
			} else if !errors.Is(err, ErrLate) {
				t.Error(err)
			}
		})
		if accepted.Load()+expired.Load() > 1 || len(w.posts)-before != int(accepted.Load()) || w.staged() != len(w.posts) {
			t.Fatal("multiple outcomes")
		}
		if len(w.posts) == before {
			w.row(c, "s2", 2, parequest.Received, parequest.AckSkipped)
		} else {
			w.row(c, "s1", 2, parequest.Done, parequest.AckSkipped)
		}
		if !errors.Is(g.CommitAnswer(ctx, "late"), ErrLate) {
			t.Fatal("expired grant")
		}
	}
}

func TestScopeRevocation(t *testing.T) {
	for _, mode := range []Mode{ModeAck, ModeAnswer} {
		for _, kind := range []contract.ActorKind{contract.Human, contract.Bot} {
			t.Run(string(mode)+"/"+string(kind), func(t *testing.T) {
				w := newWorld(t)
				c, g := w.claim(mode, "a")
				w.member.Store(&contract.Member{Actor: contract.Actor{Kind: kind, ID: "other"}})
				var dropped atomic.Int32
				race(20, func(int) {
					err := g.Respond(t.Context(), Response{Kind: string(mode), Text: "private"})
					if errors.Is(err, ErrIneligible) {
						dropped.Add(1)
					} else if !errors.Is(err, ErrLate) {
						t.Error(err)
					}
				})
				if dropped.Load() != 1 || w.checks.Load() != 2 || len(w.posts) != 0 || w.staged() != 0 {
					t.Fatal("scope not enforced")
				}
				epoch := 1
				if mode == ModeAnswer {
					epoch++
				}
				w.row(c, "s2", epoch, parequest.Received, parequest.AckSkipped)
				if _, send, err := w.store.HandOver(t.Context(), c.ID); err != nil || !send {
					t.Fatal(send, err)
				}
			})
		}
	}
}

func TestLookupBudget(t *testing.T) {
	w := newWorld(t)
	ctx := t.Context()
	_, g := w.claim(ModeAnswer, "a")
	var ok atomic.Int32
	race(100, func(i int) {
		result, err := g.Lookup(ctx, reads[i%len(reads)], nil)
		if errors.Is(err, ErrLookupLimit) {
			return
		}
		if err != nil || !json.Valid(result) || utf8.RuneCount(result) > 4000 {
			t.Errorf("%v, length %d", err, len(result))
			return
		}
		ok.Add(1)
	})
	if w.reads.Load() != 1 || ok.Load() != 1 {
		t.Fatal("lookup budget")
	}
	if err := g.CommitAnswer(ctx, "answer"); err != nil {
		t.Fatal(err)
	}
}

func TestRevokedLookup(t *testing.T) {
	w := newWorld(t)
	ctx := t.Context()
	started, finish := make(chan struct{}), make(chan struct{})
	w.opt.Read = func(context.Context, parequest.Request, string, json.RawMessage) (json.RawMessage, error) {
		close(started)
		<-finish
		return []byte("42"), nil
	}
	c, g := w.claim(ModeAnswer, "a")
	result := make(chan error, 1)
	go func() { _, err := g.Lookup(ctx, "pa.status", nil); result <- err }()
	<-started
	_, err := g.Lookup(ctx, "im.messages.send", nil)
	if !errors.Is(err, ErrDenied) {
		t.Error(err)
	}
	close(finish)
	if !errors.Is(<-result, ErrLate) {
		t.Fatal("leaked revoked read")
	}
	w.row(c, "s2", 2, parequest.Received, parequest.AckSkipped)
}

func TestDeniedTransfers(t *testing.T) {
	w := newWorld(t)
	ctx := t.Context()
	for _, mode := range []Mode{ModeAck, ModeAnswer} {
		methods := []string{"", "pa.delegate", "pa.memory.write", "session.create", "terminal.exec", "im.messages.send", "schedule.update", "pa.status ", "unknown"}
		epoch := 2
		if mode == ModeAck {
			methods = append(methods, reads...)
			epoch = 1
		}
		for i, method := range methods {
			c, g := w.claim(mode, fmt.Sprintf("%s%d", mode, i))
			if _, err := g.Lookup(ctx, method, nil); !errors.Is(err, ErrDenied) {
				t.Fatalf("%q: %v", method, err)
			}
			if err := g.Respond(ctx, Response{Kind: string(mode), Text: "late"}); !errors.Is(err, ErrLate) {
				t.Error(err)
			}
			w.row(c, "s2", epoch, parequest.Received, parequest.AckSkipped)
		}
	}
	if w.reads.Load() != 0 || len(w.posts) != 0 {
		t.Fatal("unauthorized call")
	}
}

func TestDeadlines(t *testing.T) {
	w := newWorld(t)
	ctx := t.Context()
	for _, mode := range []Mode{ModeAck, ModeAnswer} {
		c, g := w.claim(mode, string(mode))
		epoch, limit := 1, 10*time.Second
		if mode == ModeAnswer {
			epoch, limit = 2, 12*time.Second
		}
		w.clock.Add(int64(limit - 1))
		if ok, err := g.ExpireIfDue(ctx); err != nil || ok {
			t.Fatal(ok, err)
		}
		w.clock.Add(1)
		if ok, err := g.ExpireIfDue(ctx); err != nil || !ok {
			t.Fatal(ok, err)
		}
		if err := g.Respond(ctx, Response{Kind: string(mode), Text: "late"}); !errors.Is(err, ErrLate) {
			t.Error(err)
		}
		w.row(c, "s2", epoch, parequest.Received, parequest.AckSkipped)
	}
}

func TestAnswerFenceAndFailures(t *testing.T) {
	w := newWorld(t)
	ctx := t.Context()
	c, g := w.claim(ModeAnswer, "one")
	w.row(c, "s1", 1, front, parequest.AckSkipped)
	if _, send, err := w.store.HandOver(ctx, c.ID); send || !errors.Is(err, parequest.ErrRefused) {
		t.Fatal(send, err)
	}
	if err := g.Respond(ctx, Response{Kind: "handoff", Reason: "unsure"}); err != nil {
		t.Fatal(err)
	}
	w.row(c, "s2", 2, parequest.Received, parequest.AckSkipped)
	if !errors.Is(g.CommitAnswer(ctx, "late"), ErrLate) {
		t.Fatal("late answer")
	}
	c, g = w.claim(ModeAnswer, "two")
	failure := errors.New("write failed")
	stage := w.opt.StageAnswer
	w.opt.StageAnswer = func(context.Context, *sql.Tx, contract.SendMessageCmd) error { return failure }
	if !errors.Is(g.CommitAnswer(ctx, "test"), failure) {
		t.Fatal("stage failure")
	}
	w.row(c, "s2", 2, parequest.Received, parequest.AckSkipped)
	w.opt.StageAnswer = stage
	w.sendErr = failure
	c, g = w.claim(ModeAnswer, "three")
	if !errors.Is(g.CommitAnswer(ctx, "uncertain"), failure) {
		t.Fatal("send failure")
	}
	if !errors.Is(g.HandoffToS2(ctx), ErrLate) || w.staged() != 1 || len(w.posts) != 1 {
		t.Fatal("lost or duplicated uncertain answer")
	}
	w.row(c, "s1", 2, front, parequest.AckSkipped)
}

const AnswerLimit = 12 * time.Second

func (s *slot) reserve(ctx context.Context) error {
	r := s.request
	return changed(s.a.db.Writer().ExecContext(ctx, `UPDATE pa_requests
		SET state='front', answer_owner='s1', front_due_at=?, updated_at=?
		WHERE id=? AND epoch=? AND state='received' AND answer_owner='s2'
		AND ack_state='skipped' AND s2_delivery_id IS NULL AND finished_at IS NULL`,
		stamp(s.due), stamp(s.a.opt.Now()), r.ID, r.Epoch))
}

// Preserve the historical staging and race tests without a production entry point.
func (w *world) experimentalAnswer(ctx context.Context, m parequest.Message, input Input) (parequest.Created, Grant, error) {
	m.Front = false
	c, err := w.store.Create(ctx, m)
	if err != nil {
		return c, Grant{}, err
	}
	if !c.New || c.State != parequest.Received || ShouldBypassAnswer(input) {
		return c, Grant{}, ErrLate
	}
	s := &slot{a: w.Arbitrator, request: c.Request, mode: ModeAnswer, due: c.Sent.Add(AnswerLimit)}
	if w.opt.StageAnswer == nil {
		return c, Grant{}, ErrIneligible
	}
	if _, err = w.check(ctx, c.Request, false); err != nil {
		return c, Grant{}, err
	}
	if !w.opt.Now().Before(s.due) {
		return c, Grant{}, ErrLate
	}
	if err = s.reserve(ctx); err != nil {
		return c, Grant{}, err
	}
	c.State, c.FrontDue = front, s.due
	s.request = c.Request
	return s.grant(ctx, c)
}

func TestAnswerAlwaysDenied(t *testing.T) {
	w := newWorld(t)
	ctx := t.Context()
	c, g, err := w.ClaimAnswer(ctx, message("deny"), Input{Text: "question"})
	if !errors.Is(err, ErrDenied) || g.slot != nil || len(FrontGrants(ModeAnswer)) != 0 {
		t.Fatalf("answer grant: %v %v", g, err)
	}
	w.row(c, "s2", 1, parequest.Received, parequest.AckSkipped)
	c, g = w.claim(ModeAck, "ack-only")
	if _, err := g.Call(ctx, RespondMethod, []byte(`{"kind":"answer","text":"done"}`)); !errors.Is(err, ErrDenied) {
		t.Fatal(err)
	}
	w.row(c, "s2", 1, parequest.Received, parequest.AckSkipped)
}
