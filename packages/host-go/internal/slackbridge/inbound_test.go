package slackbridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	c "github.com/RichToyo/Gian-IM/pkg/contract"
)

func waitInbound(t *testing.T, what string, ready func() bool) {
	t.Helper()
	for end := time.Now().Add(5 * time.Second); !ready(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("timed out waiting for %s", what)
		}
	}
}

type recordingHost struct {
	*testHostAdapter
	mu      sync.Mutex
	imports map[string][]string
}

func (h *recordingHost) SendLocalMessageAt(ctx context.Context, cmd c.SendMessageCmd, at time.Time) (c.Message, error) {
	h.mu.Lock()
	h.imports[cmd.ConversationID] = append(h.imports[cmd.ConversationID], cmd.Body)
	h.mu.Unlock()
	return h.testHostAdapter.SendLocalMessageAt(ctx, cmd, at)
}

func TestInboundDisconnectAndRestart(t *testing.T) {
	ctx := t.Context()
	const room, dm = "C_ROOM", "D_BOT1_DM"
	slack := newMockSlackServer(t)
	// Hold the next socket open request until the offline posts exist.
	offline, resume := make(chan struct{}), make(chan struct{})
	var disconnected atomic.Bool
	var count atomic.Int32
	base := time.Now().Add(-time.Minute).Unix()
	ts := func(i int) string { return fmt.Sprintf("%d.%06d", base, i) }
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		switch r.URL.Path {
		case "/api/apps.connections.open":
			if disconnected.Swap(false) {
				close(offline)
				select {
				case <-resume:
				case <-r.Context().Done():
					return
				}
			}
			slack.srv.Config.Handler.ServeHTTP(w, r)
		case "/api/users.list":
			fmt.Fprint(w, `{"ok":true,"members":[{"id":"U_OWNER"},{"id":"U_BOT1","is_bot":true}]}`)
		case "/api/users.conversations":
			fmt.Fprint(w, `{"ok":true,"channels":[{"id":"C_ROOM","name":"room"}]}`)
		case "/api/conversations.members":
			fmt.Fprint(w, `{"ok":true,"members":["U_OWNER","U_BOT1"]}`)
		case "/api/conversations.history":
			id := q.Get("channel")
			if (id != room && id != dm) || r.Header.Get("Authorization") != "Bearer xoxb-fixture" {
				t.Errorf("unexpected history reader for %s", id)
			}
			if id == dm && q.Get("oldest") == "" {
				t.Error("unbounded DM read")
			}
			// Newest first, one result per page. Also return an ancient
			// DM despite oldest, to exercise the local bootstrap floor.
			i := int(count.Load())
			if q.Get("cursor") != "" {
				fmt.Sscanf(q.Get("cursor"), "page-%d", &i)
			}
			page := []SlackEvent{}
			next := ""
			if i > 0 {
				page = append(page, SlackEvent{Type: "message", User: "U_OWNER", TS: ts(i), Text: fmt.Sprintf("%s-%d", id, i)})
				if i > 1 {
					next = fmt.Sprintf("page-%d", i-1)
				}
			}
			if i <= 1 && id == dm {
				page = append(page, SlackEvent{Type: "message", TS: "1.001", User: "U_OWNER", Text: "old request"})
			}
			json.NewEncoder(w).Encode(map[string]any{"ok": true, "messages": page, "response_metadata": map[string]string{"next_cursor": next}})
		default:
			slack.srv.Config.Handler.ServeHTTP(w, r)
		}
	}))
	t.Cleanup(server.Close)
	host := &recordingHost{testHostAdapter: newTestHostAdapter(t, LocalBotInfo{ID: "one", DisplayName: "One"}), imports: map[string][]string{}}
	opts := ManagerOptions{DataDir: t.TempDir(), Host: host, KeyVault: newTestVault(t), SlackAPIBaseURL: server.URL + "/api", Logger: slog.New(slog.DiscardHandler)}
	open := func() *Manager {
		m, err := NewManager(opts)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { m.Close(context.Background()) })
		return m
	}
	m := open()
	on, owner, bot, app := true, "U_OWNER", "xoxb-fixture", "xapp-fixture"
	if _, err := m.UpdateConfig(ctx, ConfigUpdateRequest{Enabled: &on, OwnerSlackUserID: &owner}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := m.UpsertBot(ctx, "one", BotUpsertRequest{BotToken: &bot, AppToken: &app, Verify: true}); err != nil {
		t.Fatal(err)
	}
	check := func(generation uint64, want int) {
		t.Helper()
		waitInbound(t, "history pass", func() bool {
			m.workspace.RLock()
			defer m.workspace.RUnlock()
			return m.workspace.reconciled >= generation && !m.workspace.syncing && m.workspace.synced
		})
		for _, id := range []string{room, dm} {
			cid, ok, err := m.store.GianConvForSlack(id)
			if !ok || err != nil {
				t.Fatalf("mapping %s: %v", id, err)
			}
			msgs, err := host.client.ListMessages(ctx, cid, "")
			if err != nil || len(msgs) != want {
				t.Fatalf("%s: %d messages, want %d: %v", id, len(msgs), want, err)
			}
			var expected []string
			for i, msg := range msgs {
				body := fmt.Sprintf("%s-%d", id, i+1)
				expected = append(expected, body)
				at, _ := parseSlackTS(ts(i + 1))
				if msg.Body != body || !msg.CreatedAt.Equal(at) {
					t.Fatalf("message %d: %+v", i, msg)
				}
			}
			host.mu.Lock()
			got := slices.Clone(host.imports[cid])
			host.mu.Unlock()
			if !slices.Equal(got, expected) {
				t.Fatalf("IM sends %v want %v", got, expected)
			}
			if mark, _, err := m.store.GetSyncState("inbound-history:" + id); err != nil || (want > 0 && mark != ts(want)) {
				t.Fatalf("watermark %q: %v", mark, err)
			}
		}
	}
	m.Start(ctx)
	check(1, 0)
	disconnected.Store(true)
	slack.mu.Lock()
	conn := slack.wsConns[0]
	slack.mu.Unlock()
	if err := conn.WriteJSON(SocketModeEnvelope{Type: "disconnect"}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-offline:
	case <-time.After(5 * time.Second):
		t.Fatal("no reconnect")
	}
	count.Store(2)
	close(resume)
	check(2, 2)

	// The socket redelivers a post already recovered through history.
	duplicate := SlackEvent{Type: "message", Channel: dm, User: owner, TS: ts(2), Text: dm + "-2"}
	send := func() {
		slack.sendEvent(t, "repeat", duplicate)
		select {
		case <-slack.wsAckCh:
		case <-time.After(5 * time.Second):
			t.Fatal("no ACK")
		}
		waitInbound(t, "durable receipt", func() bool {
			var done bool
			err := m.store.db.QueryRow("SELECT payload IS NULL FROM inbound_events WHERE event_id='Ev_repeat'").Scan(&done)
			return err == nil && done
		})
	}
	send()
	if err := m.Close(ctx); err != nil {
		t.Fatal(err)
	}
	m = open()
	m.Start(ctx)
	check(1, 2)
	send()
	check(1, 2)
	if err := m.Close(ctx); err != nil {
		t.Fatal(err)
	}
	count.Store(3)
	m = open()
	m.Start(ctx)
	check(1, 3)
}

func TestInboundDurableRetryAndEditOrder(t *testing.T) {
	ctx := t.Context()
	slack := newMockSlackServer(t)
	host := newTestHostAdapter(t, LocalBotInfo{ID: "one"})
	opts := ManagerOptions{DataDir: t.TempDir(), Host: host, KeyVault: newTestVault(t), SlackAPIBaseURL: slack.srv.URL + "/api"}
	open := func() *Manager {
		m, err := NewManager(opts)
		if err != nil {
			t.Fatal(err)
		}
		m.cfg.OwnerSlackUserID = "U_OWNER"
		t.Cleanup(func() { m.Close(context.Background()) })
		return m
	}
	m := open()
	conv, err := host.OpenLocalDM(ctx, "one")
	if err != nil {
		t.Fatal(err)
	}
	const dm = "D_ROOM"
	if err := m.store.SetChannelMap(conv.ID, dm); err != nil {
		t.Fatal(err)
	}
	create := SlackEvent{Type: "message", Channel: dm, User: "U_OWNER", TS: "100.001", Text: "first"}
	edit := SlackEvent{Type: "message", Channel: dm, Subtype: "message_changed", Message: &SlackMessagePayload{TS: create.TS, User: create.User, Text: "second"}}
	if err := m.store.admitInbound(ctx, "create", create); err != nil {
		t.Fatal(err)
	}
	if err := m.store.admitInbound(ctx, "edit", edit); err != nil {
		t.Fatal(err)
	}
	// Crash window: the DM send succeeds but its mapping fails.
	if _, err := m.store.db.Exec(`CREATE TEMP TRIGGER fail_mapping BEFORE INSERT ON message_map BEGIN SELECT RAISE(FAIL,'mapping unavailable'); END;`); err != nil {
		t.Fatal(err)
	}
	if err := m.drainInbound(ctx, dm); err == nil {
		t.Fatal("lost mapping failure")
	}
	if err := m.Close(ctx); err != nil {
		t.Fatal(err)
	}
	m = open()
	// A stale history retry must still use the first IM idempotency key.
	create.history = true
	if err := m.handleSlackMessageCreated(ctx, create); err != nil {
		t.Fatal(err)
	}
	if err := m.reconcile(ctx); err != nil {
		t.Fatal(err)
	}
	msgs, err := host.client.ListMessages(ctx, conv.ID, "")
	if err != nil || len(msgs) != 1 || msgs[0].Body != "second" {
		t.Fatalf("pending replay: %+v %v", msgs, err)
	}
	if err := m.Close(ctx); err != nil {
		t.Fatal(err)
	}
	m = open()
	edit.Message.Text = "replayed"
	if err := m.store.admitInbound(ctx, "edit", edit); err != nil {
		t.Fatal(err)
	}
	if err := m.replayInbound(ctx); err != nil {
		t.Fatal(err)
	}
	msgs, err = host.client.ListMessages(ctx, conv.ID, "")
	if err != nil || len(msgs) != 1 || msgs[0].Body != "second" {
		t.Fatalf("duplicate edit: %+v %v", msgs, err)
	}
}

func TestSocketAdmissionFailureDoesNotAck(t *testing.T) {
	slack := newMockSlackServer(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	client := NewSlackClient(slack.srv.URL+"/api", "fixture", "fixture", "", slack.srv.Client())
	r := NewSocketModeRunner("fixture", client, nil, func(context.Context, SlackEvent) { t.Error("dispatched without admission") }, nil)
	unavailable := errors.New("store unavailable")
	r.admit = func(context.Context, string, SlackEvent) error { return unavailable }
	done := make(chan error, 1)
	go func() { _, _, err := r.runOnce(ctx); done <- err }()
	waitInbound(t, "socket", func() bool { slack.mu.Lock(); defer slack.mu.Unlock(); return len(slack.wsConns) == 1 })
	slack.sendEvent(t, "refused", SlackEvent{Type: "message", Channel: "C_ROOM"})
	select {
	case err := <-done:
		if !errors.Is(err, unavailable) {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no admission failure")
	}
	slack.mu.Lock()
	defer slack.mu.Unlock()
	if len(slack.wsAcked) != 0 {
		t.Fatal("ACK before commit")
	}
}

func TestPrimaryGapBeyondRecentWindow(t *testing.T) {
	ctx := t.Context()
	var fail atomic.Bool
	fail.Store(true)
	m := fakeManager(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/conversations.info" {
			fmt.Fprint(w, `{"ok":true,"channel":{"id":"C_PRIMARY","name":"primary"}}`)
			return
		}
		if r.URL.Path != "/api/conversations.history" || r.URL.Query().Get("channel") != "C_PRIMARY" {
			t.Errorf("unexpected request: %s", r.URL)
			return
		}
		if cursor := r.URL.Query().Get("cursor"); cursor != "" {
			if cursor != "older" {
				t.Errorf("unexpected cursor %q", cursor)
			}
			if fail.Load() {
				w.WriteHeader(http.StatusTooManyRequests)
				return
			}
			fmt.Fprint(w, `{"ok":true,"messages":[{"ts":"2.001","user":"U_OWNER","text":"oldest missed"},{"ts":"1.001","user":"U_OWNER","text":"before gap"}]}`)
			return
		}
		var page []SlackEvent
		for i := 102; i > 2; i-- {
			page = append(page, SlackEvent{TS: fmt.Sprintf("%d.001", i), User: "U_OWNER", Text: "missed"})
		}
		json.NewEncoder(w).Encode(map[string]any{"ok": true, "messages": page, "response_metadata": map[string]string{"next_cursor": "older"}})
	})
	m.cfg.OwnerSlackUserID = "U_OWNER"
	m.primary = NewSlackClient(m.apiBaseURL, "primary", "", "", m.httpClient)
	conv := localRoom(t, m, "Primary")
	if err := m.store.SetChannelMap(conv.ID, "C_PRIMARY"); err != nil {
		t.Fatal(err)
	}
	const key = "inbound-history:C_PRIMARY"
	if err := m.store.SetSyncState(key, "1.001"); err != nil {
		t.Fatal(err)
	}
	if err := m.reconcile(ctx); err == nil {
		t.Fatal("accepted an incomplete history scan")
	}
	if mark, _, err := m.store.GetSyncState(key); mark != "1.001" || err != nil {
		t.Fatalf("skipped gap: %s, %v", mark, err)
	}
	if msgs, err := m.host.LocalClient().ListMessages(ctx, conv.ID, ""); err != nil || len(msgs) != 0 {
		t.Fatalf("delivered newest page first: %d, %v", len(msgs), err)
	}
	fail.Store(false)
	if err := m.reconcile(ctx); err != nil {
		t.Fatal(err)
	}
	if mark, _, err := m.store.GetSyncState(key); mark != "102.001" || err != nil {
		t.Fatalf("watermark: %s, %v", mark, err)
	}
	msgs, err := m.host.LocalClient().ListMessages(ctx, conv.ID, "")
	if err != nil || len(msgs) != 101 || msgs[0].Body != "oldest missed" {
		t.Fatalf("gap: %d, %v", len(msgs), err)
	}
	for _, msg := range msgs {
		if !strings.HasPrefix(msg.ClientMsgID, "slk-history-") {
			t.Fatal("stale history can wake a bot")
		}
	}
}
