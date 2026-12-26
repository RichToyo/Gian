package connector_test

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/connector"
)

// postEvent sends one event over the socket, as a script would.
func postEvent(t *testing.T, client *http.Client, token, contentType, payload string) int {
	t.Helper()
	req, err := http.NewRequest("POST", "http://localhost/integrations/pa/events", strings.NewReader(payload))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", contentType)
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := client.Do(req)
	if err != nil {
		t.Error(err)
		return 0
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	return resp.StatusCode
}

func onlyBinding(t *testing.T, svc *connector.Service, botID string) connector.Binding {
	t.Helper()
	list, err := svc.ListBindings(context.Background(), botID)
	if err != nil || len(list) != 1 {
		t.Fatalf("list: %d bindings, err %v", len(list), err)
	}
	return list[0]
}

func TestRefusedEventsAreListedWithTheirReason(t *testing.T) {
	svc, _, waker, db, _, botID, socket := setupConnectorEnv(t)
	client := newUnixClient(socket)
	defer client.CloseIdleConnections()
	p, err := svc.CreateBinding(t.Context(), botID, connector.CreateBindingRequest{Name: "Builds"})
	if err != nil {
		t.Fatal(err)
	}
	const private = "private-content"
	taken := `{"id":"e-1","kind":"build.done","data":{"text":"` + private + `"}}`
	if got := postEvent(t, client, p.Token, "application/json", taken); got != 202 {
		t.Fatalf("first event: %d", got)
	}
	for _, tc := range []struct {
		name, contentType, payload string
		status                     int
		kind, result, reason       string
	}{
		{"not json by its header", "text/plain", taken, 415, "", "refused", "content_type"},
		{"too large", "application/json", `{"id":"e-2","kind":"build","data":{"text":"` + strings.Repeat("x", connector.MaxEventBodyBytes) + `"}}`, 413, "", "refused", "too_large"},
		{"data too large", "application/json", `{"id":"e-2","kind":"build","data":{"text":"` + strings.Repeat("x", connector.MaxEventDataBytes) + `"}}`, 400, "build", "refused", "data_too_large"},
		{"no json", "application/json", private, 400, "", "refused", "bad_json"},
		{"another field", "application/json", `{"id":"e-2","kind":"build","data":{},"` + private + `":1}`, 400, "build", "refused", "bad_field"},
		{"nothing at all", "application/json", "", 400, "", "refused", "bad_json"},
		{"no id", "application/json", `{"kind":"build","data":{}}`, 400, "build", "refused", "bad_id"},
		{"no such kind", "application/json", `{"id":"e-2","kind":"Private Content","data":{}}`, 400, "", "refused", "bad_kind"},
		{"thread key", "application/json", `{"id":"e-2","kind":"build","data":{},"thread_key":"private content"}`, 400, "build", "refused", "bad_thread_key"},
		{"no data", "application/json", `{"id":"e-2","kind":"build"}`, 400, "build", "refused", "bad_data"},
		{"id used again", "application/json", `{"id":"e-1","kind":"build.done","data":{}}`, 409, "build.done", "refused", "id_reused"},
		{"the same again", "application/json", taken, 200, "build.done", "repeated", ""},
	} {
		if got := postEvent(t, client, p.Token, tc.contentType, tc.payload); got != tc.status {
			t.Fatalf("%s: got %d, want %d", tc.name, got, tc.status)
		}
		newest := onlyBinding(t, svc, botID).RecentEvents[0]
		if newest.Kind != tc.kind || newest.Result != tc.result || newest.Reason != tc.reason || newest.Count != 1 || newest.Time == "" {
			t.Fatalf("%s: %+v", tc.name, newest)
		}
	}
	for i := 0; i < connector.EventsPerMinutePerBot-1; i++ {
		if got := postEvent(t, client, p.Token, "application/json", fmt.Sprintf(`{"id":"n-%d","kind":"tick","data":{}}`, i)); got != 202 {
			t.Fatalf("event %d: %d", i, got)
		}
	}
	for i := 0; i < 3; i++ {
		if got := postEvent(t, client, p.Token, "application/json", fmt.Sprintf(`{"id":"over-%d","kind":"tick","data":{}}`, i)); got != 429 {
			t.Fatalf("over the limit: %d", got)
		}
	}
	b := onlyBinding(t, svc, botID)
	if newest := b.RecentEvents[0]; newest.Reason != "rate_limited" || newest.Kind != "tick" || newest.Count != 3 {
		t.Fatalf("over the limit: %+v", newest)
	}
	if len(waker.Events()) != connector.EventsPerMinutePerBot || *b.LastSeenAt == b.RecentEvents[0].Time {
		t.Fatal("a refused event reached the bot, or counts as the last one that arrived")
	}
	var leaked int
	if err := db.Reader().QueryRow(`SELECT COUNT(*) FROM pa_connector_refusals
		WHERE lower(connector_id || time || kind || reason) LIKE '%private%' OR kind LIKE '% %'`).Scan(&leaked); err != nil || leaked != 0 {
		t.Fatalf("content in the history: %d rows, err %v", leaked, err)
	}
}

// A script that loops on a refused event neither pushes the delivered ones out,
// nor grows the database, nor writes for every single one.
func TestAFloodOfRefusedEventsStaysSmall(t *testing.T) {
	_, _, _, db, dir, botID, _ := setupConnectorEnv(t)
	var now atomic.Int64
	svc, err := connector.NewService(connector.ServiceOptions{DB: db, DataDir: dir, Clock: func() time.Time { return time.Unix(now.Load(), 0) }})
	if err != nil {
		t.Fatal(err)
	}
	p, err := svc.CreateBinding(t.Context(), botID, connector.CreateBindingRequest{Name: "Builds"})
	if err != nil {
		t.Fatal(err)
	}
	send := func(payload string) { _, _ = svc.IngestEvent(t.Context(), p.Binding, []byte(payload)) }
	for i := 0; i < 5; i++ {
		send(fmt.Sprintf(`{"id":"e-%d","kind":"build","data":{}}`, i))
	}
	rows := func() (n, count int) {
		if err := db.Reader().QueryRow(`SELECT COUNT(*), COALESCE(SUM(count), 0) FROM pa_connector_refusals`).Scan(&n, &count); err != nil {
			t.Fatal(err)
		}
		return n, count
	}
	now.Store(100)
	for i := 0; i < 500; i++ {
		send(`{"id":"e-9","kind":"build"}`)
	}
	if n, count := rows(); n != 1 || count != 1 {
		t.Fatalf("within a second: %d rows for %d events, want one write", n, count)
	}
	if b := onlyBinding(t, svc, botID); len(b.RecentEvents) != 6 || b.RecentEvents[0].Count != 500 {
		t.Fatalf("the list lacks what was still in memory: %+v", b.RecentEvents)
	}
	// A new kind every time, one second apart.
	for i := 0; i < 50; i++ {
		now.Add(1)
		send(fmt.Sprintf(`{"id":"e-9","kind":"build%d"}`, i))
	}
	b := onlyBinding(t, svc, botID)
	if n, _ := rows(); n != 10 || len(b.RecentEvents) != 15 || b.RecentEvents[0].Kind != "build49" || b.RecentEvents[14].Result != "listed" {
		t.Fatalf("%d rows, history %+v", n, b.RecentEvents)
	}
	// Stored, not only remembered.
	again, err := connector.NewService(connector.ServiceOptions{DB: db, DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	if got := onlyBinding(t, again, botID); len(got.RecentEvents) != 15 || got.RecentEvents[0].Kind != "build49" {
		t.Fatalf("after a restart: %+v", got.RecentEvents)
	}
}

// Open pages hear that something changed, without the content of the event.
func TestAChangeIsAnnouncedWithoutContent(t *testing.T) {
	_, _, _, db, dir, botID, _ := setupConnectorEnv(t)
	events := bus.New()
	defer events.Close()
	hints, stop := events.Subscribe("connectors:changed", 8)
	defer stop()
	svc, err := connector.NewService(connector.ServiceOptions{DB: db, DataDir: dir, Bus: events})
	if err != nil {
		t.Fatal(err)
	}
	p, err := svc.CreateBinding(t.Context(), botID, connector.CreateBindingRequest{Name: "Builds"})
	if err != nil {
		t.Fatal(err)
	}
	send := func(payload string) func() {
		return func() { _, _ = svc.IngestEvent(t.Context(), p.Binding, []byte(payload)) }
	}
	wake := true
	for _, change := range []struct {
		what string
		do   func()
	}{
		{"it was made", func() {}},
		{"a heartbeat", send(`{"id":"e-1","kind":"heartbeat"}`)},
		{"an event", send(`{"id":"e-2","kind":"build","data":{}}`)},
		{"a refusal", send(`not json`)},
		{"an edit", func() {
			if _, err := svc.UpdateBinding(t.Context(), botID, p.Binding.ID, connector.UpdateBindingRequest{Wake: &wake}); err != nil {
				t.Fatal(err)
			}
		}},
	} {
		change.do()
		select {
		case hint := <-hints:
			if fmt.Sprint(hint.Payload) != "map[bot_id:"+botID+" type:connectors:changed]" {
				t.Fatalf("hint: %v", hint.Payload)
			}
		case <-time.After(10 * time.Second):
			t.Fatalf("no hint after %s", change.what)
		}
	}
}

// Rotating, revoking or deleting the bot while a script sends: each event gets
// one clear answer, and nothing arrives with a token that is no longer valid.
func TestTokensEndWhileAScriptSends(t *testing.T) {
	for _, how := range []string{"rotate", "revoke", "delete"} {
		t.Run(how, func(t *testing.T) {
			svc, _, waker, db, _, botID, socket := setupConnectorEnv(t)
			client := newUnixClient(socket)
			defer client.CloseIdleConnections()
			p, err := svc.CreateBinding(t.Context(), botID, connector.CreateBindingRequest{Name: "Builds"})
			if err != nil {
				t.Fatal(err)
			}
			var accepted atomic.Int64
			started, done := make(chan struct{}), make(chan struct{})
			var once sync.Once
			var senders sync.WaitGroup
			for s := 0; s < 3; s++ {
				senders.Add(1)
				go func() {
					defer senders.Done()
					for i := 0; ; i++ {
						select {
						case <-done:
							return
						default:
						}
						switch got := postEvent(t, client, p.Token, "application/json", fmt.Sprintf(`{"id":"s%d-%d","kind":"build","data":{}}`, s, i)); got {
						case 202:
							accepted.Add(1)
							once.Do(func() { close(started) })
						case 401, 429:
						default:
							t.Errorf("got %d", got)
							return
						}
					}
				}()
			}
			<-started
			token := ""
			switch how {
			case "rotate":
				next, err := svc.RotateBinding(t.Context(), botID, p.Binding.ID)
				if err != nil {
					t.Fatal(err)
				}
				token = next.Token
			case "revoke":
				if _, err := svc.RevokeBindingByOwner(t.Context(), botID, p.Binding.ID); err != nil {
					t.Fatal(err)
				}
			case "delete":
				if _, err := db.Writer().Exec(`UPDATE pa_bots SET deleted_at = 'now' WHERE id = ?`, botID); err != nil {
					t.Fatal(err)
				}
				if err := svc.RevokeAllForBot(t.Context(), botID); err != nil {
					t.Fatal(err)
				}
			}
			if got := postEvent(t, client, p.Token, "application/json", `{"id":"late","kind":"build","data":{}}`); got != 401 {
				t.Errorf("the old token still gets %d", got)
			}
			close(done)
			senders.Wait()
			if int64(len(waker.Events())) != accepted.Load() {
				t.Errorf("%d answered as taken, %d reached the bot", accepted.Load(), len(waker.Events()))
			}
			if token != "" {
				// A heartbeat, as the events of this minute may be used up.
				if got := postEvent(t, client, token, "application/json", `{"id":"new","kind":"heartbeat"}`); got != 202 {
					t.Errorf("the new token gets %d", got)
				}
			}
		})
	}
}
