package connector_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/connector"
)

func lifecycleIngress(t *testing.T, mux http.Handler, token, id, kind string) (int, connector.IngestEventResponse) {
	t.Helper()
	req := httptest.NewRequest("POST", "/integrations/pa/events", strings.NewReader(fmt.Sprintf(`{"id":%q,"kind":%q,"data":{}}`, id, kind)))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	var response connector.IngestEventResponse
	if rec.Code < 300 && json.Unmarshal(rec.Body.Bytes(), &response) != nil {
		t.Fatal("invalid ingress response")
	}
	return rec.Code, response
}
func TestLifecycleConnectorConcurrentHTTPDedupAndOneShot(t *testing.T) {
	svc, _, _, db, dir, botID, _ := setupConnectorEnv(t)
	blocking := &blockingWaker{entered: make(chan struct{}, 2), release: make(chan struct{})}
	svc.SetBotWaker(blocking)
	one := 1
	wake := true
	p, err := svc.CreateBinding(t.Context(), botID, connector.CreateBindingRequest{Name: "One shot", Wake: &wake, MaxEvents: &one})
	if err != nil {
		t.Fatal(err)
	}
	// A second Service exercises the database reservation, rather than a process-local mutex.
	other, err := connector.NewService(connector.ServiceOptions{DB: db, DataDir: dir, BotWaker: blocking})
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	svc.RegisterIngressRoutes(mux)
	muxOther := http.NewServeMux()
	other.RegisterIngressRoutes(muxOther)
	first := make(chan int, 1)
	go func() { status, _ := lifecycleIngress(t, mux, p.Token, "same", "build.done"); first <- status }()
	select {
	case <-blocking.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("waker not entered")
	}
	var wg sync.WaitGroup
	for range 12 {
		wg.Go(func() {
			status, r := lifecycleIngress(t, muxOther, p.Token, "same", "build.done")
			if status != 200 || !r.Deduplicated || !r.Duplicate {
				t.Errorf("concurrent retry: %d %+v", status, r)
			}
		})
	}
	wg.Wait()
	if status, _ := lifecycleIngress(t, muxOther, p.Token, "different", "build.done"); status != 409 {
		t.Errorf("pending bound slot: %d", status)
	}
	close(blocking.release)
	if status := <-first; status != 202 {
		t.Fatalf("initial acceptance: %d", status)
	}
	if status, r := lifecycleIngress(t, muxOther, p.Token, "same", "build.done"); status != 200 || !r.Deduplicated {
		t.Fatalf("sequential retry: %d %+v", status, r)
	}
	if status, _ := lifecycleIngress(t, muxOther, p.Token, "late", "build.done"); status != 410 {
		t.Fatalf("late event: %d", status)
	}
	if blocking.count() != 1 {
		t.Fatalf("wakes=%d", blocking.count())
	}
	bindings, err := other.ListBindings(t.Context(), botID)
	if err != nil || len(bindings) != 1 {
		t.Fatalf("bindings: %+v %v", bindings, err)
	}
	b := bindings[0]
	if b.AcceptedEvents != 1 || b.RemainingEvents == nil || *b.RemainingEvents != 0 || b.RevocationReason != "max_events_reached" || b.RevokedAt == "" {
		t.Fatalf("bounds: %+v", b)
	}
	var receipts int
	if err := db.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM pa_connector_event_receipts WHERE binding_id=? AND accepted_at IS NOT NULL`, b.ID).Scan(&receipts); err != nil || receipts != 1 {
		t.Fatalf("receipts=%d %v", receipts, err)
	}
	// Explicit owner revocation disables even accepted-ID retries.
	if _, err := other.RevokeBindingByOwner(t.Context(), botID, b.ID); err != nil {
		t.Fatal(err)
	}
	if status, _ := lifecycleIngress(t, muxOther, p.Token, "same", "build.done"); status != 401 {
		t.Fatalf("manual revocation: %d", status)
	}
}

func TestLifecycleConnectorExpiryValidationAndRetry(t *testing.T) {
	_, _, _, db, dir, botID, _ := setupConnectorEnv(t)
	now := time.Date(2026, 12, 31, 12, 0, 0, 0, time.UTC)
	svc, err := connector.NewService(connector.ServiceOptions{DB: db, DataDir: dir, Clock: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	zero := int64(0)
	ttl := int64(10)
	badMax := 0
	for _, req := range []connector.CreateBindingRequest{
		{Name: "Zero TTL", TTLSeconds: &zero}, {Name: "Conflict", TTLSeconds: &ttl, ExpiresAt: now.Add(time.Hour).Format(time.RFC3339)},
		{Name: "Past", ExpiresAt: now.Format(time.RFC3339)}, {Name: "Bad time", ExpiresAt: "tomorrow"}, {Name: "Zero max", MaxEvents: &badMax},
	} {
		if _, err := svc.CreateBinding(t.Context(), botID, req); !errors.Is(err, connector.ErrInvalidArgument) {
			t.Errorf("invalid bounds: %v", err)
		}
	}
	mux := http.NewServeMux()
	svc.RegisterIngressRoutes(mux)
	for _, mode := range []string{"ttl", "absolute"} {
		req := connector.CreateBindingRequest{Name: mode}
		if mode == "ttl" {
			req.TTLSeconds = &ttl
		} else {
			req.ExpiresAt = now.Add(10 * time.Second).Format(time.RFC3339)
		}
		p, err := svc.CreateBinding(t.Context(), botID, req)
		if err != nil {
			t.Fatal(err)
		}
		if p.Binding.ExpiresAt == nil || p.Binding.RemainingSeconds == nil || *p.Binding.RemainingSeconds != 10 {
			t.Fatalf("creation bounds: %+v", p.Binding)
		}
		if status, _ := lifecycleIngress(t, mux, p.Token, "accepted", "signal"); status != 202 {
			t.Fatalf("accept: %d", status)
		}
		now = now.Add(10 * time.Second)
		if err := svc.ExpireBindings(t.Context()); err != nil {
			t.Fatal(err)
		}
		if status, r := lifecycleIngress(t, mux, p.Token, "accepted", "signal"); status != 200 || !r.Deduplicated {
			t.Fatalf("expired accepted retry: %d %+v", status, r)
		}
		if status, _ := lifecycleIngress(t, mux, p.Token, "late", "signal"); status != 410 {
			t.Fatalf("expired new event: %d", status)
		}
		var reason string
		if err := db.Reader().QueryRowContext(t.Context(), `SELECT revocation_reason FROM pa_connector_lifecycle WHERE binding_id=?`, p.Binding.ID).Scan(&reason); err != nil || reason != "ttl_expired" {
			t.Fatalf("reason %q %v", reason, err)
		}
	}
}

func TestLifecycleFailedWakeDoesNotConsumeOneShot(t *testing.T) {
	svc, _, waker, _, _, botID, _ := setupConnectorEnv(t)
	one := 1
	wake := true
	p, err := svc.CreateBinding(t.Context(), botID, connector.CreateBindingRequest{Name: "Retry", Wake: &wake, MaxEvents: &one})
	if err != nil {
		t.Fatal(err)
	}
	waker.failNext = true
	raw := []byte(`{"id":"retry","kind":"signal","data":{}}`)
	if _, err := svc.IngestEvent(t.Context(), p.Binding, raw); err == nil {
		t.Fatal("failed wake unexpectedly accepted")
	}
	bindings, err := svc.ListBindings(t.Context(), botID)
	if err != nil || len(bindings) != 1 || bindings[0].AcceptedEvents != 0 || bindings[0].RevokedAt != "" {
		t.Fatalf("failed wake counted: %+v %v", bindings, err)
	}
	if _, err := svc.IngestEvent(t.Context(), p.Binding, raw); err != nil {
		t.Fatal(err)
	}
	if len(waker.Events()) != 1 {
		t.Fatal("wake count")
	}
}

func TestLifecycleHeartbeatDedupSurvivesHistoryTrimming(t *testing.T) {
	svc, _, waker, db, _, botID, _ := setupConnectorEnv(t)
	p, err := svc.CreateBinding(t.Context(), botID, connector.CreateBindingRequest{Name: "Heartbeat watcher"})
	if err != nil {
		t.Fatal(err)
	}
	for n := 0; n < 21; n++ {
		raw := []byte(fmt.Sprintf(`{"id":"beat-%d","kind":"heartbeat"}`, n))
		if _, err := svc.IngestEvent(t.Context(), p.Binding, raw); err != nil {
			t.Fatal(err)
		}
	}
	var audits int
	if err := db.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM pa_connector_audit WHERE connector_id=? AND event_id='beat-0'`, p.Binding.ID).Scan(&audits); err != nil || audits != 0 {
		t.Fatalf("heartbeat audit was not trimmed: %d %v", audits, err)
	}
	r, err := svc.IngestEvent(t.Context(), p.Binding, []byte(`{"id":"beat-0","kind":"heartbeat"}`))
	if err != nil || !r.Deduplicated || len(waker.Events()) != 0 {
		t.Fatalf("durable heartbeat receipt: %+v %v", r, err)
	}
	bindings, err := svc.ListBindings(t.Context(), botID)
	if err != nil || bindings[0].AcceptedEvents != 21 {
		t.Fatalf("heartbeat counts: %+v %v", bindings, err)
	}
}

// The bot's tasks and timers are read again on pa:changed only.
func TestLifecycleCancelledDeadlineIsAnnouncedForTheBot(t *testing.T) {
	_, _, _, db, dir, botID, _ := setupConnectorEnv(t)
	events := bus.New()
	defer events.Close()
	hints, stop := events.Subscribe("pa:changed", 8)
	defer stop()
	svc, err := connector.NewService(connector.ServiceOptions{DB: db, DataDir: dir, Bus: events})
	if err != nil {
		t.Fatal(err)
	}
	p, err := svc.CreateBinding(t.Context(), botID, connector.CreateBindingRequest{Name: "Builds"})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.EnsurePALifecycleSchema(t.Context()); err != nil {
		t.Fatal(err)
	}
	for _, statement := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO schedules(id,target_kind,target_id,name,prompt,trigger_json,status,next_run_at) VALUES('due-1','bot',?,'Look at the build','Look at the build','{"type":"once"}','active','2030-01-01T00:00:00Z')`, []any{botID}},
		{`INSERT INTO pa_deadline_connector_links(timer_id,binding_id,bot_id,event_kind) VALUES('due-1',?,?,'build.done')`, []any{p.Binding.ID, botID}},
	} {
		if _, err := db.Writer().ExecContext(t.Context(), statement.sql, statement.args...); err != nil {
			t.Fatal(err)
		}
	}
	send := func(id, kind string) {
		t.Helper()
		if _, err := svc.IngestEvent(t.Context(), p.Binding, fmt.Appendf(nil, `{"id":%q,"kind":%q,"data":{}}`, id, kind)); err != nil {
			t.Fatal(err)
		}
	}
	quiet := func(what string) {
		t.Helper()
		select {
		case hint := <-hints:
			t.Fatalf("%s: %v", what, hint.Payload)
		case <-time.After(50 * time.Millisecond):
		}
	}
	send("e-1", "build.started")
	quiet("an event of another kind")
	send("e-2", "build.done")
	select {
	case hint := <-hints:
		if fmt.Sprint(hint.Payload) != "map[bot_id:"+botID+" type:pa:changed]" {
			t.Fatalf("hint: %v", hint.Payload)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("nobody was told that the deadline is gone")
	}
	var status string
	if err := db.Reader().QueryRowContext(t.Context(), `SELECT status FROM schedules WHERE id='due-1'`).Scan(&status); err != nil || status != "archived" {
		t.Fatalf("status=%q %v", status, err)
	}
	send("e-3", "build.done")
	quiet("the next event, with nothing left to take back")
}
