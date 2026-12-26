package imv2

import (
	"context"
	"errors"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-IM/pkg/sdk"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

// End the subscription after follow has drained the persisted events.
type handoffClient struct {
	sdk.Client
	unavailable string
	attempts    atomic.Int32
}

func (c *handoffClient) Subscribe(context.Context) (<-chan contract.Event, error) {
	ch := make(chan contract.Event)
	close(ch)
	return ch, nil
}

func (c *handoffClient) ListMembers(ctx context.Context, id string) ([]contract.Member, error) {
	if id == c.unavailable {
		c.attempts.Add(1)
		return nil, errors.New("membership unavailable")
	}
	return c.Client.ListMembers(ctx, id)
}

func TestHandoffCheckpoint(t *testing.T) {
	for _, path := range []string{"catchup", "live", "refresh", "partial_filing"} {
		t.Run(path, func(t *testing.T) {
			ctx := context.Background()
			e := newRecoveryEnv(t)
			bot := LocalBot{ID: "b", MemberID: "bot_b", Handle: "b"}
			e.rt.RegisterLocalBot(bot)
			conv, members, err := e.rt.CreateLocalChannel(ctx, "room", "", []string{"bot_a", "bot_b"}, false)
			if err != nil {
				t.Fatal(err)
			}
			read := func() *localReader {
				t.Helper()
				l := newLocalReader(ctx, e.rt, e.rt.localClient)
				if l.err != nil {
					t.Fatal(l.err)
				}
				if err := l.catchUp(ctx); err != nil {
					t.Fatal(err)
				}
				return l
			}
			read()
			before, _ := e.position()
			var calls wakeLog
			reopen := func() {
				t.Helper()
				if err := e.rt.Close(ctx); err != nil {
					t.Fatal(err)
				}
				e.open()
				e.rt.RegisterLocalBot(bot)
				e.rt.wakeFn = func(_ context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
					calls.add(req.LocalBotID + ":" + req.Message.Body)
					return im.BotWakeResult{}, nil
				}
			}
			reopen()
			if path == "refresh" {
				e.rt.cacheConversation(conv)
				e.rt.cacheMembers(conv.ID, members)
			}
			c := &handoffClient{Client: e.rt.localClient, unavailable: conv.ID}
			if path == "partial_filing" {
				c.unavailable = ""
				if _, err := e.db.Writer().Exec(`CREATE TRIGGER reject_b BEFORE INSERT ON im_wakes
                    WHEN NEW.bot_id='b' BEGIN SELECT RAISE(ABORT,'filing unavailable'); END`); err != nil {
					t.Fatal(err)
				}
			}
			e.rt.client, e.rt.localClient = c, c
			live := read()
			say(t, e.rt, conv.ID, "@a @b")
			say(t, e.rt, e.conv, "unrelated")
			if path == "live" {
				if err := live.follow(ctx); err == nil || err.Error() != "the subscription ended" {
					t.Fatalf("follow: %v", err)
				}
			} else {
				read()
			}
			if path == "partial_filing" {
				calls.wait(t, "a:@a @b", "a:unrelated")
				if _, err := e.db.Writer().Exec("DROP TRIGGER reject_b"); err != nil {
					t.Fatal(err)
				}
			} else {
				if n := c.attempts.Load(); n < 4 {
					t.Fatalf("only %d lookup attempts", n)
				}
				calls.wait(t, "a:unrelated")
			}
			if seq, starts := e.position(); seq != before || starts != 0 {
				t.Errorf("checkpoint advanced over failed handoff: %d -> %d, starts=%d", before, seq, starts)
			}
			reopen()
			read()
			for deadline := time.Now().Add(2 * time.Second); ; {
				calls.mu.Lock()
				got := slices.Clone(calls.got)
				calls.mu.Unlock()
				if len(got) >= 3 {
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("lost handoff on restart: %q", got)
				}
				time.Sleep(time.Millisecond)
			}
			reopen()
			read()
			if err := e.rt.StopEvents(ctx); err != nil {
				t.Fatal(err)
			}
			calls.mu.Lock()
			defer calls.mu.Unlock()
			slices.Sort(calls.got)
			if !slices.Equal(calls.got, []string{"a:@a @b", "a:unrelated", "b:@a @b"}) {
				t.Fatalf("deliveries: %q", calls.got)
			}
			if seq, _ := e.position(); seq <= before {
				t.Fatalf("cursor still held at %d", seq)
			}
		})
	}
}
