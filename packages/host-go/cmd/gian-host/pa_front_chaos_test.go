package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pafront"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest"
	"github.com/RichToyo/Gian-IM/pkg/contract"
)

func TestPAFrontChaosStorm(t *testing.T) {
	h := newRequestHost(t)
	// A queue-only agent gives every question its own final text instead
	// of legitimately combining same-thread steers into one reply.
	if err := os.WriteFile(filepath.Join(h.root, "agent", "queue-only"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	type thread struct {
		bot        pa.Bot
		conv, root string
		questions  [5]contract.Message
	}
	var threads []*thread
	for i := range 5 {
		bot, conv := h.assistant(fmt.Sprintf("Assistant%d", i))
		for j := range 2 {
			root, err := h.m45.IMV2.LocalClient().SendMessage(t.Context(), contract.SendMessageCmd{
				ClientMsgID: fmt.Sprintf("root-%d-%d", i, j), Actor: h.bot(bot.ID), ConversationID: conv, Body: "Topic",
			})
			if err != nil {
				t.Fatal(err)
			}
			threads = append(threads, &thread{bot: bot, conv: conv, root: root.ID})
		}
	}
	h.exec("INSERT OR REPLACE INTO config (key,value) VALUES ('pa_front_mode','ack')")
	var starts, exits [3]atomic.Int32
	h.m45.imFlow.(*imRequestFlow).front.run = func(ctx context.Context, r parequest.Request, _ string, g pafront.Grant) error {
		for i, th := range threads {
			if th.root != r.RootID {
				continue
			}
			lane := i % 3
			starts[lane].Add(1)
			defer exits[lane].Add(1)
			if lane == 2 {
				<-ctx.Done()
				if !errors.Is(ctx.Err(), context.DeadlineExceeded) || !errors.Is(ackNow(ctx, g), pafront.ErrLate) {
					t.Error("late S1 was not fenced")
				}
				return ctx.Err()
			}
			time.Sleep([]time.Duration{20 * time.Millisecond, 150 * time.Millisecond}[lane])
			return ackNow(ctx, g)
		}
		t.Errorf("unexpected S1 root %q", r.RootID)
		return pafront.ErrDenied
	}
	var wg sync.WaitGroup
	fire := make(chan struct{})
	rt := h.m45.IMV2
	for i, th := range threads {
		for j := range th.questions {
			wg.Go(func() {
				<-fire
				speed := "fast"
				if i%2 == 0 {
					speed = "slow"
				}
				q := fmt.Sprintf("q-storm-%s-%d-%d", speed, i, j)
				m, err := rt.LocalClient().SendMessage(t.Context(), contract.SendMessageCmd{
					ClientMsgID: q, Actor: rt.LocalOwner(), ConversationID: th.conv, RootID: th.root, Body: q,
				})
				if err != nil {
					t.Error(err)
					return
				}
				th.questions[j] = m
			})
		}
	}
	close(fire)
	wg.Wait()
	if t.Failed() {
		return
	}
	h.eventually("50 terminal requests", func() bool {
		var n int
		return h.db.Reader().QueryRow("SELECT count(*) FROM pa_requests WHERE finished_at IS NOT NULL").Scan(&n) == nil && n == 50
	})
	for i := range starts {
		if starts[i].Load() == 0 {
			t.Fatalf("missing lane %d", i)
		}
		h.eventually("all S1 runners to exit", func() bool { return starts[i].Load() == exits[i].Load() })
	}
	total := 0
	for _, th := range threads {
		list, err := rt.LocalClient().ListMessages(t.Context(), th.conv, th.root)
		if err != nil {
			t.Fatal(err)
		}
		answers, acks := map[string]contract.Message{}, map[string]contract.Message{}
		for _, m := range list {
			if m.Sender.Kind != contract.Bot || m.ID == th.root {
				continue
			}
			if m.Sender != h.bot(th.bot.ID) || m.RootID != th.root {
				t.Fatalf("misrouted message %+v", m)
			}
			switch {
			case m.Body == "Got it.":
				for _, prev := range acks {
					if m.CreatedAt.Sub(prev.CreatedAt).Abs() < parequest.AckGap {
						t.Fatalf("two acks in one window: %s", th.root)
					}
				}
				acks[m.ClientMsgID] = m
				total++
			case strings.HasPrefix(m.Body, "answer "):
				if _, ok := answers[m.Body]; ok {
					t.Fatalf("duplicate %s", m.Body)
				}
				answers[m.Body] = m
			default:
				t.Fatalf("unexpected IM post %q", m.Body)
			}
		}
		for _, m := range th.questions {
			r := h.request(th.bot, m)
			answer, ok := answers["answer "+m.Body]
			if !ok || r.State != parequest.Done || r.RootID != th.root {
				t.Fatalf("%s: %+v answers=%v", m.Body, r, answers)
			}
			delete(answers, answer.Body)
			id := parequest.OwnPrefix + r.ID + ":ack"
			ack, sent := acks[id]
			if sent && (r.Ack != parequest.AckSent || ack.Seq >= answer.Seq) || !sent && r.Ack != parequest.AckSkipped {
				t.Fatalf("%s: slot=%s ack=%d answer=%d", m.Body, r.Ack, ack.Seq, answer.Seq)
			}
			delete(acks, id)
		}
		if len(acks)+len(answers) != 0 {
			t.Fatalf("unmatched posts: %v %v", acks, answers)
		}
	}
	if total == 0 {
		t.Fatal("no ack won the race")
	}
	t.Logf("50 answers, %d acks, %d deadlines", total, exits[2].Load())
}

func TestPAFrontChaosRestart(t *testing.T) {
	// Kill a real Host, including a live isolated S1. Keep its scratch dir
	// under the fixture since SIGKILL bypasses the proxy cleanup defers.
	t.Setenv("TMPDIR", t.TempDir())
	h := ackFixture(t, nil)
	sent, expired := h.private("sent"), h.private("expired")
	h.exec("INSERT OR REPLACE INTO config (key,value) VALUES (?, 'true')", requestPathKey)
	installAckProxy(h)
	p := h.spawn()
	const db = "gian-v2.db"
	state := func(conv string) string {
		return h.read(db, "SELECT state || ':' || ack_state FROM pa_requests WHERE conversation_id=?", conv)
	}
	p.send(h.dm, "q-hold-running")
	h.eventually("running turn with ack", func() bool {
		return state(h.dm) == "main_running:sent" && h.noticesOf(h.dm) == "On it." && strings.Contains(h.got(), "q-hold-running")
	})
	p.send(sent, "q-sent")
	p.send(expired, "q-expired")
	hanging := func() string {
		log, _ := os.ReadFile(filepath.Join(h.root, "hanging-turns"))
		return string(log)
	}
	h.eventually("both S2 deliveries in durable queue", func() bool {
		return hanging() == "started\n" && state(sent) == "main_queued:sent" && h.noticesOf(sent) == "On it." && state(expired) == "main_queued:open" &&
			h.read(db, "SELECT count(*) FROM pa_requests r JOIN tool_deliveries d ON d.id=r.s2_delivery_id JOIN queue_entries q ON q.id=d.queue_id") == "2"
	})
	p.kill()
	h.release()
	// Advance just the open slot past its deadline while the Host is down.
	conn := h.file(db)
	defer conn.Close()
	if _, err := conn.Exec("UPDATE pa_requests SET front_due_at=? WHERE ack_state='open'", time.Now().UTC().Add(-time.Minute).Format(time.RFC3339Nano)); err != nil {
		t.Fatal(err)
	}
	p = h.spawn()
	h.eventually("both queued answers", func() bool {
		return state(sent) == "done:sent" && state(expired) == "done:skipped"
	})
	// An already running turn might have side effects. Only the owner
	// can authorize replay; even Retry must not start another S1.
	h.eventually("owner retry", func() bool { return strings.Contains(h.noticesOf(h.dm), "Press Retry") })
	id := h.read(db, "SELECT id FROM pa_requests WHERE conversation_id=?", h.dm)
	if status, body, err := p.call("POST", "/api/pa/requests/"+id+"/retry", map[string]int{"epoch": 1}); err != nil || status != 200 {
		t.Fatalf("Retry %d %s %v", status, body, err)
	}
	h.eventually("retried turn", func() bool { return strings.HasPrefix(state(h.dm), "done:") })
	p.kill()
	if hanging() != "started\n" {
		t.Fatal("expired S1 was restarted")
	}
	if h.noticesOf(sent) != "On it." || h.noticesOf(expired) != "" || strings.Count(h.noticesOf(h.dm), "On it.") != 1 {
		t.Fatalf("acks after recovery: %q %q %q", h.noticesOf(sent), h.noticesOf(expired), h.noticesOf(h.dm))
	}
	for conv, q := range map[string]string{sent: "q-sent", expired: "q-expired", h.dm: "q-hold-running"} {
		if got := strings.TrimPrefix(h.posts(conv), "Let me look.\n\n"); got != "answer "+q {
			t.Errorf("%s: %q", q, got)
		}
	}
}

func TestPAFrontChaosWireEOF(t *testing.T) {
	h := ackFixture(t, nil)
	installAckProxy(h)
	h.start()
	m := h.say(h.dm, "q-hold-wire-eof", "")
	h.agentGets("turn q-hold-wire-eof")
	h.eventually("proxy EOF before deadline", func() bool { return h.request(h.botPA, m).Ack == parequest.AckSkipped })
	if time.Since(m.CreatedAt) >= parequest.FrontLimit {
		t.Fatal("S1 waited for timeout after proxy exit")
	}
	h.release()
	h.done(m, parequest.AckSkipped)
	h.check(h.dm, 0, "answer q-hold-wire-eof")
}

func TestPAFrontChaosProxyFailures(t *testing.T) {
	h := ackFixture(t, nil)
	methods := []string{"", "pa.memory.write", "pa.delegate", "session.stop", pafront.RespondMethod}
	var started, exited, denied atomic.Int32
	hung := make(chan struct{})
	h.m45.imFlow.(*imRequestFlow).front.run = func(ctx context.Context, r parequest.Request, text string, g pafront.Grant) error {
		defer exited.Add(1)
		started.Add(1)
		switch text {
		case "q-hold-panic":
			panic("S1 crashed")
		case "q-hold-eof":
			return io.EOF
		case "q-hold-block":
			<-ctx.Done()
			close(hung)
			return ctx.Err()
		}
		for i, method := range methods {
			if text != fmt.Sprintf("q-hold-call-%d", i) {
				continue
			}
			args, want := json.RawMessage("{}"), pafront.ErrDenied
			if method == pafront.RespondMethod {
				args, want = json.RawMessage("{"), pafront.ErrInvalid
			}
			if _, err := g.Call(ctx, method, args); !errors.Is(err, want) {
				t.Errorf("method %q: %v, want %v", method, err, want)
			} else {
				denied.Add(1)
			}
			return nil
		}
		t.Errorf("unexpected S1 input %q", text)
		return nil
	}
	questions := []string{"q-hold-block", "q-hold-panic", "q-hold-eof"}
	for i := range methods {
		questions = append(questions, fmt.Sprintf("q-hold-call-%d", i))
	}
	var msgs []contract.Message
	for i, q := range questions {
		msgs = append(msgs, h.say(h.private(fmt.Sprintf("fault-%d", i)), q, ""))
	}
	h.eventually("all faults injected", func() bool { return int(started.Load()) == len(msgs) && int(exited.Load()) == len(msgs)-1 })
	if int(denied.Load()) != len(methods) {
		t.Fatal("missing denials")
	}
	h.agentGets("turn q-hold-block")
	h.release()
	for _, m := range msgs {
		h.done(m, parequest.AckSkipped)
		h.check(m.ConversationID, 0, "answer "+m.Body)
	}
	select {
	case <-hung:
		t.Fatal("S2 waited for S1 cancellation")
	default:
	}
	h.quit()
	if exited.Load() != started.Load() {
		t.Fatalf("S1 runners still live after shutdown: %d", started.Load()-exited.Load())
	}
}

func TestPAFrontChaosRevocation(t *testing.T) {
	gate := make(chan struct{})
	var denied atomic.Int32
	h := ackFixture(t, func(ctx context.Context, g pafront.Grant) error {
		select {
		case <-gate:
		case <-ctx.Done():
			return ctx.Err()
		}
		err := ackNow(ctx, g)
		if errors.Is(err, pafront.ErrIneligible) {
			denied.Add(1)
		}
		return err
	})
	peer, _ := h.assistant("Peer")
	var msgs [20]contract.Message
	for i := range msgs {
		msgs[i] = h.say(h.private(fmt.Sprintf("room-%d", i)), fmt.Sprintf("q-hold-%d", i), "")
	}
	h.eventually("20 live grants", func() bool { return h.calls.Load() == 20 })
	for i, m := range msgs {
		who := contract.Actor{Kind: contract.Human, ID: "guest"}
		if i%2 == 1 {
			who = h.bot(peer.ID)
		}
		h.join(m.ConversationID, who)
	}
	close(gate)
	h.eventually("20 scope denials", func() bool { return denied.Load() == 20 })
	h.release()
	for _, m := range msgs {
		h.done(m, parequest.AckSkipped)
		h.check(m.ConversationID, 20, "answer "+m.Body)
	}
}

func TestPAFrontChaosHotToggle(t *testing.T) {
	gate := make(chan struct{})
	h := ackFixture(t, func(ctx context.Context, g pafront.Grant) error {
		select {
		case <-gate:
			return ackNow(ctx, g)
		case <-ctx.Done():
			return ctx.Err()
		}
	})
	var msgs [12]contract.Message
	for i := range msgs {
		mode, want := "ack", parequest.AckOpen
		if i%2 == 1 {
			mode, want = "off", parequest.AckSkipped
		}
		if err := h.db.Settings().SetRaw(t.Context(), "pa_front_mode:"+h.botPA.ID, mode); err != nil {
			t.Fatal(err)
		}
		m := h.say(h.private(fmt.Sprintf("toggle-%d", i)), fmt.Sprintf("q-hold-toggle-%d", i), "")
		msgs[i] = m
		var r parequest.Request
		h.eventually("admission", func() bool {
			var err error
			r, err = parequest.New(h.db, parequest.Options{}).Find(t.Context(), h.botPA.ID, m.ConversationID, m.ID)
			return err == nil
		})
		if r.Ack != want {
			t.Fatalf("request %d under %s: slot=%s, want %s", i, mode, r.Ack, want)
		}
	}
	close(gate)
	h.eventually("all enabled requests acknowledged while off", func() bool {
		for i, m := range msgs {
			if i%2 == 0 && h.request(h.botPA, m).Ack != parequest.AckSent {
				return false
			}
		}
		return true
	})
	h.release()
	for i, m := range msgs {
		if i%2 == 0 {
			h.done(m, parequest.AckSent)
			h.check(m.ConversationID, 6, "Got it.", "answer "+m.Body)
		} else {
			h.done(m, parequest.AckSkipped)
			h.check(m.ConversationID, 6, "answer "+m.Body)
		}
	}
}
