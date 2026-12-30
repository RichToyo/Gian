package imv2

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-IM/pkg/sdk"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imwake"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest/requesttest"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// shakyClient fails when it is told to.
type shakyClient struct {
	sdk.Client
	failLookups atomic.Int32
	cut         chan struct{} // ends one subscription
}

func (c *shakyClient) GetConversation(ctx context.Context, id string) (contract.Conversation, error) {
	if c.failLookups.Add(-1) >= 0 {
		return contract.Conversation{}, errors.New("disk I/O error")
	}
	return c.Client.GetConversation(ctx, id)
}

func (c *shakyClient) Subscribe(ctx context.Context) (<-chan contract.Event, error) {
	ctx, cancel := context.WithCancel(ctx)
	in, err := c.Client.Subscribe(ctx)
	if err != nil {
		cancel()
		return nil, err
	}
	out := make(chan contract.Event)
	go func() {
		defer cancel()
		defer close(out)
		for {
			select {
			case <-c.cut:
				return
			case ev, ok := <-in:
				if !ok {
					return
				}
				out <- ev
			}
		}
	}()
	return out, nil
}

type recoveryEnv struct {
	*testing.T
	dir    string
	db     *sqlite.DB
	log    wakeLog
	rt     *Runtime
	client *shakyClient
	conv   string
	later  time.Duration // than the clock of the computer
}

func newRecoveryEnv(t *testing.T) *recoveryEnv {
	t.Helper()
	e := &recoveryEnv{T: t, dir: t.TempDir(), db: requesttest.Open(t, "a")}
	e.open()
	dm, _, err := e.rt.OpenLocalDM(context.Background(), "a")
	if err != nil {
		t.Fatal(err)
	}
	e.conv = dm.ID
	t.Cleanup(func() { _ = e.rt.Close(context.Background()) })
	return e
}

func (e *recoveryEnv) open() {
	e.Helper()
	opts := Options{DataDir: e.dir, StandaloneHostID: "fixture", Wakes: imwake.New(e.db), WakeMaxAge: time.Hour,
		WakeFunc: func(ctx context.Context, r im.BotWakeRequest) (im.BotWakeResult, error) {
			e.log.add(r.Message.Body)
			return im.BotWakeResult{}, nil
		}}
	if requesttest.On() {
		opts.WakeFunc = requesttest.Agent(e, e.db, opts.WakeFunc)
		opts.Requests = &RequestOptions{DB: e.db, Now: func() time.Time { return time.Now().Add(e.later) }}
	}
	rt, err := NewRuntime(context.Background(), opts)
	if err != nil {
		e.Fatal(err)
	}
	rt.createdAt = rt.createdAt.Add(e.later)
	rt.RegisterLocalBot(LocalBot{ID: "a", MemberID: "bot_a", Handle: "a"})
	e.client = &shakyClient{Client: rt.localClient, cut: make(chan struct{})}
	rt.localClient, rt.client = e.client, e.client
	e.rt = rt
}

func (e *recoveryEnv) restart() {
	e.Helper()
	if err := e.rt.Close(context.Background()); err != nil {
		e.Fatal(err)
	}
	e.open()
	e.rt.Start(context.Background())
}

func (e *recoveryEnv) position() (seq, starts int64) {
	_ = e.db.Reader().QueryRow(`SELECT seq, starts FROM im_read_positions WHERE source = 'local'`).Scan(&seq, &starts)
	return seq, starts
}

func TestMessagesArriveAfterTheSubscriptionEnded(t *testing.T) {
	e := newRecoveryEnv(t)
	say(t, e.rt, e.conv, "before the first start")
	e.rt.Start(context.Background())
	say(t, e.rt, e.conv, "one")
	e.log.wait(t, "one")
	for _, body := range []string{"two", "three"} {
		e.client.cut <- struct{}{}
		say(t, e.rt, e.conv, body)
	}
	e.log.wait(t, "one", "two", "three")
}

func TestMessageArrivesAfterAFailedLookup(t *testing.T) {
	e := newRecoveryEnv(t)
	e.rt.Start(context.Background())
	e.rt.mu.Lock()
	clear(e.rt.convCache)
	clear(e.rt.memberCache)
	e.rt.mu.Unlock()
	e.client.failLookups.Store(2)
	say(t, e.rt, e.conv, "one")
	say(t, e.rt, e.conv, "two")
	e.log.wait(t, "one", "two")
}

// A message whose handling ends Gian every time is skipped after three tries.
func TestStartGetsPastAMessageThatEndsIt(t *testing.T) {
	e := newRecoveryEnv(t)
	e.rt.Start(context.Background())
	say(t, e.rt, e.conv, "one")
	e.log.wait(t, "one")
	if err := e.rt.StopEvents(context.Background()); err != nil {
		t.Fatal(err)
	}
	before, _ := e.position()
	say(t, e.rt, e.conv, "deadly")
	say(t, e.rt, e.conv, "after it")
	if _, err := e.db.Writer().Exec(`UPDATE im_read_positions SET starts = 3`); err != nil {
		t.Fatal(err)
	}
	e.restart()
	e.log.wait(t, "one", "after it")
	if seq, starts := e.position(); seq <= before || starts != 0 {
		t.Fatalf("position %d after %d, starts %d", seq, before, starts)
	}
	e.restart()
	say(t, e.rt, e.conv, "last")
	e.log.wait(t, "one", "after it", "last")
}

// A message that was sent offline has one ID while it waits and another when the server has it.
func TestOfflineMessageIsOneMessage(t *testing.T) {
	e := newRecoveryEnv(t)
	sent := contract.Message{ConversationID: e.conv, ClientMsgID: "c-1", Sender: e.rt.LocalOwner(), Body: "offline", CreatedAt: time.Now()}
	pending, final := sent, sent
	pending.ID, pending.Pending, final.ID = "pending-c-1", true, "final-1"
	ctx := context.Background()
	if conv, err := e.client.Client.GetConversation(ctx, e.conv); err != nil {
		t.Fatal(err)
	} else {
		e.rt.cacheConversation(conv)
	}
	members, err := e.client.ListMembers(ctx, e.conv)
	if err != nil {
		t.Fatal(err)
	}
	e.rt.cacheMembers(e.conv, members)
	e.rt.offer(ctx, pending, false, nil)
	e.log.wait(t, "offline")
	e.restart()
	e.rt.offer(ctx, final, true, nil)
	other := final
	other.ID, other.ClientMsgID, other.Body = "final-2", "c-2", "online"
	e.rt.offer(ctx, other, true, nil)
	e.log.wait(t, "offline", "online")

	// Gian ended before the assistant got it: the final message takes its place.
	for _, forget := range []string{
		`UPDATE im_wakes SET state = 'open' WHERE message_key LIKE '%c-1'`,
		`UPDATE pa_requests SET message_id = 'pending-c-1', state = 'received', finished_at = NULL, s2_delivery_id = NULL, s2_turn_id = NULL,
			next_attempt_at = created_at WHERE message_key LIKE '%c-1'`,
		`DELETE FROM tool_deliveries`, `DELETE FROM turns`,
	} {
		if _, err := e.db.Writer().Exec(forget); err != nil {
			t.Fatal(err)
		}
	}
	e.restart()
	time.Sleep(100 * time.Millisecond)
	e.rt.offer(ctx, final, true, nil)
	e.log.wait(t, "offline", "online", "offline")
}

func TestOldMessagesAreMissed(t *testing.T) {
	e := newRecoveryEnv(t)
	e.rt.Start(context.Background())
	say(t, e.rt, e.conv, "one")
	e.log.wait(t, "one")
	_ = e.rt.StopEvents(context.Background())
	m := say(t, e.rt, e.conv, "two")
	_ = e.rt.Close(context.Background())
	e.later = 61 * time.Minute // Gian starts an hour later
	e.open()
	e.rt.Start(context.Background())
	for deadline := time.Now().Add(5 * time.Second); !strings.HasPrefix(receiptOf(e.rt, m), "failed"); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("not marked")
		}
	}
	e.later = 0
	e.restart()
	say(t, e.rt, e.conv, "four")
	e.log.wait(t, "one", "four")
}
