package pafront

import (
	"context"
	"database/sql"
	"errors"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest"
	"github.com/RichToyo/Gian-IM/pkg/contract"
)

func TestToolBoundary(t *testing.T) {
	w := newWorld(t)
	ctx := t.Context()
	if _, err := (Grant{}).Call(ctx, RespondMethod, nil); !errors.Is(err, ErrDenied) {
		t.Fatal(err)
	}
	c, g := w.claim(ModeAck, "a")
	for _, want := range []string{`{"accepted":true,"state":"posted"}`, `{"accepted":false,"state":"too_late"}`} {
		got, err := g.Call(ctx, RespondMethod, []byte(`{"kind":"ack","text":"Hello"}`))
		if err != nil || string(got) != want {
			t.Fatal(string(got), err)
		}
	}
	w.row(c, "s2", 1, parequest.Received, parequest.AckSent)
	c, g = w.claim(ModeAnswer, "b")
	if _, err := g.Call(ctx, "schedule.get", nil); err != nil {
		t.Fatal(err)
	}
	got, err := g.Call(ctx, RespondMethod, []byte(`{"kind":"handoff","reason":"unsure","brief":"Check this"}`))
	if err != nil || string(got) != `{"accepted":true,"state":"handoff"}` {
		t.Fatal(string(got), err)
	}
	w.row(c, "s2", 2, parequest.Received, parequest.AckSkipped)
	for id, want := range map[string]error{
		`{"kind":"answer","text":"ok","send":true}`: ErrInvalid,
		`{"kind":"answer","text":"ok"} {}`:          ErrInvalid,
		`{"kind":"ack","text":"wrong mode"}`:        ErrDenied,
		`{"kind":"write"}`:                          ErrDenied,
	} {
		c, g = w.claim(ModeAnswer, id)
		if _, err := g.Call(ctx, RespondMethod, []byte(id)); !errors.Is(err, want) {
			t.Error(id, err)
		}
		w.row(c, "s2", 2, parequest.Received, parequest.AckSkipped)
	}
	if len(w.posts) != 1 {
		t.Fatal("unauthorized post")
	}
}

func TestClaimGuards(t *testing.T) {
	w := newWorld(t)
	ctx := t.Context()
	w.member.Store(&contract.Member{Actor: contract.Actor{Kind: contract.Bot, ID: "other"}})
	if c, _, err := w.ClaimAck(ctx, message("a"), "hi"); !errors.Is(err, ErrIneligible) || c.Ack != parequest.AckSkipped {
		t.Fatal(c, err)
	}
	w.member.Store(nil)
	if c, _, err := w.ClaimAck(ctx, message("b"), " /help"); !errors.Is(err, ErrLate) || c.Ack != parequest.AckSkipped {
		t.Fatal(c, err)
	}
	if c, _, err := w.experimentalAnswer(ctx, message("c"), Input{OpenQuestion: true}); !errors.Is(err, ErrLate) || c.State != parequest.Received {
		t.Fatal(c, err)
	}
	m := message("old")
	m.SentAt = w.opt.Now().Add(-12 * time.Second)
	if _, _, err := w.experimentalAnswer(ctx, m, Input{}); !errors.Is(err, ErrLate) {
		t.Fatal(err)
	}
	w.opt.Scope = func(context.Context, parequest.Request) (Scope, error) {
		return eligible(), errors.New("unreadable mapping")
	}
	if _, _, err := w.experimentalAnswer(ctx, message("d"), Input{}); !errors.Is(err, ErrIneligible) {
		t.Fatal(err)
	}
	w.opt.Scope = nil
	if _, _, err := w.ClaimAck(ctx, message("e"), "hello"); !errors.Is(err, ErrIneligible) {
		t.Fatal(err)
	}
	if len(w.posts) != 0 {
		t.Fatal("ineligible post")
	}
}

func TestEpochChangedOutsideGrant(t *testing.T) {
	w := newWorld(t)
	ctx := t.Context()
	c, g := w.claim(ModeAnswer, "a")
	if _, err := w.db.Writer().Exec("UPDATE pa_requests SET epoch=epoch+1 WHERE id=?", c.ID); err != nil {
		t.Fatal(err)
	}
	if err := g.CommitAnswer(ctx, "old"); !errors.Is(err, ErrLate) {
		t.Fatal(err)
	}
	if err := g.HandoffToS2(ctx); !errors.Is(err, ErrLate) {
		t.Fatal(err)
	}
	w.row(c, "s1", 2, front, parequest.AckSkipped)
	if len(w.posts) != 0 || w.staged() != 0 {
		t.Fatal("stale answer")
	}
}

func TestFailedReleaseStaysRevoked(t *testing.T) {
	w := newWorld(t)
	ctx := t.Context()
	c, g := w.claim(ModeAnswer, "a")
	if _, err := w.db.Writer().Exec(`CREATE TRIGGER reject_release BEFORE UPDATE ON pa_requests
		BEGIN SELECT RAISE(ABORT, 'storage failure'); END`); err != nil {
		t.Fatal(err)
	}
	if _, err := g.Call(ctx, "pa.delegate", nil); !errors.Is(err, ErrDenied) {
		t.Fatal(err)
	}
	if _, err := w.db.Writer().Exec("DROP TRIGGER reject_release"); err != nil {
		t.Fatal(err)
	}
	if err := g.CommitAnswer(ctx, "revoked"); !errors.Is(err, ErrLate) {
		t.Fatal(err)
	}
	if err := g.HandoffToS2(ctx); err != nil {
		t.Fatal(err)
	}
	w.row(c, "s2", 2, parequest.Received, parequest.AckSkipped)
}

func TestCommittedAnswer(t *testing.T) {
	w := newWorld(t)
	ctx := t.Context()
	c, g := w.claim(ModeAnswer, "one")
	w.clock.Add(int64(AnswerLimit - time.Nanosecond))
	if err := g.CommitAnswer(ctx, " final "); err != nil {
		t.Fatal(err)
	}
	w.row(c, "s1", 2, parequest.Done, parequest.AckSkipped)
	if len(w.posts) != 1 || w.staged() != 1 {
		t.Fatal("expected one staged command and one send")
	}
	cmd := w.posts[0]
	if cmd.ClientMsgID != "pa1:"+c.ID+":answer" || cmd.RootID != c.RootID ||
		cmd.ConversationID != c.ConversationID || cmd.Body != "final" || cmd.Actor != eligible().Assistant {
		t.Fatal(cmd)
	}
	if err := g.HandoffToS2(ctx); !errors.Is(err, ErrLate) {
		t.Fatal(err)
	}
	if _, _, err := w.experimentalAnswer(ctx, message("one"), Input{}); !errors.Is(err, ErrLate) {
		t.Fatal("replayed claim", err)
	}
}

func TestJoinedWhileStaging(t *testing.T) {
	w := newWorld(t)
	ctx := t.Context()
	c, g := w.claim(ModeAnswer, "a")
	stage := w.opt.StageAnswer
	staged, resume := make(chan struct{}), make(chan struct{})
	w.opt.StageAnswer = func(ctx context.Context, tx *sql.Tx, cmd contract.SendMessageCmd) error {
		err := stage(ctx, tx, cmd)
		close(staged)
		<-resume
		return err
	}
	done := make(chan error, 1)
	go func() { done <- g.CommitAnswer(ctx, "private") }()
	<-staged
	w.member.Store(&contract.Member{Actor: contract.Actor{Kind: contract.Human, ID: "joined"}})
	close(resume)
	if err := <-done; !errors.Is(err, ErrIneligible) {
		t.Fatal(err)
	}
	if w.staged() != 0 || len(w.posts) != 0 {
		t.Fatal("private answer escaped")
	}
	w.row(c, "s2", 2, parequest.Received, parequest.AckSkipped)
}

func TestThreadAcrossAssistantChange(t *testing.T) {
	w := newWorld(t)
	ctx := t.Context()
	_, g := w.claim(ModeAck, "a")
	if err := g.CommitAck(ctx, "hello"); err != nil {
		t.Fatal(err)
	}
	if _, err := w.db.Writer().Exec(`
 INSERT INTO sessions (id,workspace_id,executor) VALUES ('s2','w','codex');
 INSERT INTO pa_bots (id,name,session_id) VALUES ('b2','Second','s2');`); err != nil {
		t.Fatal(err)
	}
	m := message("b")
	m.BotID = "b2"
	c, _, err := w.ClaimAck(ctx, m, "hello")
	if !errors.Is(err, ErrLate) || !c.Covered {
		t.Fatal(c, err)
	}
	w.row(c, "s2", 1, parequest.Received, parequest.AckSkipped)
}

func TestAckMethodCompatibility(t *testing.T) {
	for _, first := range []string{"pa_front_respond", "pa.front.respond"} {
		t.Run(first, func(t *testing.T) {
			w := newWorld(t)
			_, g := w.claim(ModeAck, "compat")
			args := []byte(`{"kind":"ack","text":"On it."}`)
			got, err := g.Call(t.Context(), first, args)
			if err != nil || string(got) != `{"accepted":true,"state":"posted"}` {
				t.Fatalf("first response: %s, %v", got, err)
			}
			other := "pa_front_respond"
			if first == other {
				other = "pa.front.respond"
			}
			got, err = g.Call(t.Context(), other, args)
			if err != nil || string(got) != `{"accepted":false,"state":"too_late"}` {
				t.Fatalf("second response: %s, %v", got, err)
			}
		})
	}
}
