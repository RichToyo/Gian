package imv2

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-IM/pkg/contract"
)

type wakeLog struct {
	mu  sync.Mutex
	got []string
}

func (l *wakeLog) add(s string) { l.mu.Lock(); l.got = append(l.got, s); l.mu.Unlock() }

func (l *wakeLog) wait(t *testing.T, want ...string) {
	t.Helper()
	have := func() []string { l.mu.Lock(); defer l.mu.Unlock(); return slices.Clone(l.got) }
	for deadline := time.Now().Add(10 * time.Second); !slices.Equal(have(), want); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("woken for %q, want %q", have(), want)
		}
	}
}

func say(t *testing.T, rt *Runtime, conv, body string) contract.Message {
	t.Helper()
	m, err := rt.LocalClient().SendMessage(context.Background(), contract.SendMessageCmd{
		ClientMsgID: "c-" + body, Actor: rt.LocalOwner(), ConversationID: conv, Body: body,
	})
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func receiptOf(rt *Runtime, m contract.Message) string {
	for _, r := range rt.ListReceipts(m.ConversationID) {
		if r.MessageID == m.ID && r.Phase != nil {
			return fmt.Sprintf("%s %s", *r.Phase, r.StatusDetail)
		}
	}
	return ""
}

func TestHungAssistantOnlyHoldsUpItsOwnMessages(t *testing.T) {
	ctx := context.Background()
	var log wakeLog
	timeout := make(chan struct{})
	rt, err := NewRuntime(ctx, EitherWay(t, Options{DataDir: t.TempDir(), StandaloneHostID: "fixture", WakeFunc: func(ctx context.Context, r im.BotWakeRequest) (im.BotWakeResult, error) {
		log.add(r.LocalBotID + " " + r.Message.Body)
		if r.Message.Body == "hang" {
			<-timeout
			return im.BotWakeResult{}, errors.New("the agent didn't answer within 7 minutes (turn.start)")
		}
		if r.Message.Body == "forever" {
			<-ctx.Done()
			return im.BotWakeResult{}, ctx.Err()
		}
		return im.BotWakeResult{}, nil
	}}, "a", "b"))
	if err != nil {
		t.Fatal(err)
	}
	conv := map[string]string{}
	for _, id := range []string{"a", "b"} {
		rt.RegisterLocalBot(LocalBot{ID: id, MemberID: "bot_" + id, Handle: id})
		dm, _, err := rt.OpenLocalDM(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		conv[id] = dm.ID
	}
	rt.Start(ctx)
	time.Sleep(200 * time.Millisecond) // the subscription starts at the newest event
	hung := say(t, rt, conv["a"], "hang")
	log.wait(t, "a hang")
	say(t, rt, conv["a"], "a2")
	say(t, rt, conv["a"], "a3")
	say(t, rt, conv["b"], "b1")
	last := say(t, rt, conv["b"], "b2")
	log.wait(t, "a hang", "b b1", "b b2")
	for deadline := time.Now().Add(5 * time.Second); receiptOf(rt, last) == ""; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("no mark for the other assistant's message")
		}
	}
	close(timeout)
	log.wait(t, "a hang", "b b1", "b b2", "a a2", "a a3")
	if r := receiptOf(rt, hung); !strings.HasPrefix(r, "failed") || !strings.Contains(r, "didn't answer within 7 minutes") {
		t.Fatalf("mark of the hung message: %q", r)
	}

	// Closing doesn't wait for an agent.
	say(t, rt, conv["a"], "forever")
	log.wait(t, "a hang", "b b1", "b b2", "a a2", "a a3", "a forever")
	start := time.Now()
	if err := rt.Close(ctx); err != nil || time.Since(start) > 3*time.Second {
		t.Fatalf("Close took %s: %v", time.Since(start), err)
	}
}
