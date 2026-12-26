package connector_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/connector"
)

func managementJSON(t *testing.T, mux http.Handler, method, path, body string, status int, dst any) string {
	t.Helper()
	w := httptest.NewRecorder()
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	mux.ServeHTTP(w, r)
	if w.Code != status {
		t.Fatalf("%s %s returned %d, want %d", method, path, w.Code, status)
	}
	if dst != nil {
		if err := json.Unmarshal(w.Body.Bytes(), dst); err != nil {
			t.Fatal(err)
		}
	}
	return w.Body.String()
}

func TestHeartbeatIngressAndBindingStatus(t *testing.T) {
	svc, _, waker, db, _, botID, socket := setupConnectorEnv(t)
	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)
	svc.RegisterIngressRoutes(mux)
	httpServer := httptest.NewServer(mux)
	defer httpServer.Close()
	client := newUnixClient(socket)
	defer client.CloseIdleConnections()

	path := "/api/pa/bots/" + botID + "/connectors"
	var p connector.ProvisionResult
	managementJSON(t, mux, "POST", path, `{"name":"Probe","wake":true,"description":"Builds","icon":"monitor"}`, 201, &p)
	read := func() connector.Binding {
		t.Helper()
		var list struct {
			Bindings []connector.Binding `json:"bindings"`
		}
		raw := managementJSON(t, mux, "GET", path, "", 200, &list)
		if len(list.Bindings) != 1 || strings.Contains(raw, p.Token) || strings.Contains(raw, "private-") {
			t.Fatal("unexpected binding count or private data in list")
		}
		b := list.Bindings[0]
		if b.Description != "Builds" || b.Name != "Probe" || b.Icon != "monitor" || !b.Wake {
			t.Fatal("display or wake settings did not round trip")
		}
		var wire struct {
			Bindings []map[string]json.RawMessage `json:"bindings"`
		}
		if err := json.Unmarshal([]byte(raw), &wire); err != nil {
			t.Fatal(err)
		}
		entry := wire.Bindings[0]
		for _, key := range []string{"lastHeartbeatAt", "lastSeenAt", "lastEventAt", "recentEvents"} {
			if _, ok := entry[key]; !ok {
				t.Fatalf("missing %s", key)
			}
		}
		var summaries []map[string]any
		if err := json.Unmarshal(entry["recentEvents"], &summaries); err != nil || summaries == nil {
			t.Fatal("recentEvents must be an array")
		}
		for _, ev := range summaries {
			for key := range ev {
				if !slices.Contains([]string{"time", "kind", "result", "reason", "count"}, key) {
					t.Fatalf("unexpected %s in an event", key)
				}
			}
		}
		return b
	}
	send := func(c *http.Client, url, token, payload string, status int) {
		t.Helper()
		req, err := http.NewRequest("POST", url, strings.NewReader(payload))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+token)
		resp, err := c.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != status {
			t.Fatalf("got %d, want %d", resp.StatusCode, status)
		}
		if status == 202 || status == 200 {
			var result connector.IngestEventResponse
			if json.NewDecoder(resp.Body).Decode(&result) != nil || result.ID == "" || result.Duplicate != (status == 200) {
				t.Fatal("unexpected event acknowledgement")
			}
		}
	}

	beat := `{"id":"private-id","kind":"heartbeat","thread_key":"private-route","data":{"text":"private-heartbeat"}}`
	events := "http://localhost/integrations/pa/events"
	ingress := httpServer.URL + "/integrations/pa/ingress/"
	send(client, events, "pa1_"+strings.Repeat("x", 43), beat, 401)
	send(httpServer.Client(), ingress+"wrong", p.Token, beat, 401)
	b := read()
	if b.LastSeenAt != nil || b.LastHeartbeatAt != nil || b.LastEventAt != nil || len(b.RecentEvents) != 0 {
		t.Fatal("invalid credentials changed status")
	}
	send(client, events, p.Token, beat, 202)
	b = read()
	if b.LastSeenAt == nil || b.LastHeartbeatAt == nil || b.LastEventAt == nil || len(b.RecentEvents) != 1 {
		t.Fatal("missing heartbeat metadata")
	}
	at := *b.LastHeartbeatAt
	if _, err := time.Parse(time.RFC3339Nano, at); err != nil || *b.LastSeenAt != at || *b.LastEventAt != at ||
		b.RecentEvents[0] != (connector.EventSummary{Time: at, Kind: "heartbeat", Result: "ok"}) {
		t.Fatal("incorrect heartbeat summary or clocks")
	}
	send(httpServer.Client(), ingress+p.Binding.ID, p.Token, beat, 200)
	send(client, events, p.Token, strings.Replace(beat, "heartbeat", "alert", 1), 409)
	b = read()
	if len(waker.Events()) != 0 || *b.LastSeenAt != at {
		t.Fatal("heartbeat woke bot or replay changed status")
	}
	if len(b.RecentEvents) != 3 || b.RecentEvents[0].Kind != "alert" || b.RecentEvents[0].Reason != "id_reused" || b.RecentEvents[1].Result != "repeated" {
		t.Fatalf("the repeat and the reused id are not listed: %+v", b.RecentEvents)
	}

	send(httpServer.Client(), ingress+p.Binding.ID, p.Token, `{"id":"private-normal","kind":"build.done","data":{"text":"private-payload"}}`, 202)
	wakes := waker.Events()
	if len(wakes) != 1 || !wakes[0].Wake || wakes[0].Kind != "connector.build.done" || wakes[0].Data["text"] != "private-payload" {
		t.Fatal("ordinary event was not delivered once and intact")
	}
	b = read()
	if *b.LastHeartbeatAt != at || *b.LastSeenAt <= at || *b.LastEventAt != *b.LastSeenAt || len(b.RecentEvents) != 4 ||
		b.RecentEvents[0] != (connector.EventSummary{Time: *b.LastEventAt, Kind: "build.done", Result: "ok"}) {
		t.Fatal("incorrect normal event status")
	}
	var cols string
	if err := db.Reader().QueryRow(`SELECT group_concat(name) FROM pragma_table_info('pa_connector_recent')`).Scan(&cols); err != nil ||
		cols != "seq,connector_id,audit_id,time,kind,result,told" {
		t.Fatalf("unexpected history columns: %s, err=%v", cols, err)
	}
	var leaked int
	if err := db.Reader().QueryRow(`SELECT count(*) FROM pa_connector_recent
		WHERE (connector_id || audit_id || time || kind || result) LIKE '%private-%'`).Scan(&leaked); err != nil || leaked != 0 {
		t.Fatal("payload, route or source ID stored in recent history")
	}

	old := p.Binding
	var rotated connector.ProvisionResult
	managementJSON(t, mux, "POST", path+"/"+old.ID+"/rotate", "", 200, &rotated)
	send(client, events, p.Token, beat, 401)
	if _, err := svc.IngestEvent(t.Context(), old, []byte(beat)); !errors.Is(err, connector.ErrUnauthorized) {
		t.Fatal("rotated credential accepted during revalidation")
	}
	if len(rotated.Binding.RecentEvents) != 4 || rotated.Binding.Icon != "monitor" {
		t.Fatal("rotation lost metadata")
	}
	next := `{"id":"next","kind":"heartbeat"}`
	send(httpServer.Client(), ingress+old.ID, rotated.Token, next, 202)
	if *read().LastHeartbeatAt <= at {
		t.Fatal("heartbeat did not advance")
	}
	managementJSON(t, mux, "POST", path+"/"+old.ID+"/revoke", "", 200, nil)
	send(client, events, rotated.Token, next, 401)
	if _, err := svc.IngestEvent(t.Context(), rotated.Binding, []byte(next)); !errors.Is(err, connector.ErrUnauthorized) {
		t.Fatal("revoked credential accepted during revalidation")
	}
	if len(waker.Events()) != 1 {
		t.Fatal("unexpected additional wake")
	}
}

func TestHeartbeatHistoryBoundAndQuota(t *testing.T) {
	_, _, waker, db, dir, botID, _ := setupConnectorEnv(t)
	ctx := context.Background()
	clock := func() time.Time { return time.Unix(12345, 0) }
	opts := connector.ServiceOptions{DB: db, DataDir: dir, Clock: clock, BotWaker: waker}
	svc, err := connector.NewService(opts)
	if err != nil {
		t.Fatal(err)
	}
	p, err := svc.CreateBinding(ctx, botID, connector.CreateBindingRequest{Name: "Live"})
	if err != nil {
		t.Fatal(err)
	}
	other, err := svc.CreateBinding(ctx, botID, connector.CreateBindingRequest{Name: "Quiet"})
	if err != nil {
		t.Fatal(err)
	}
	send := func(id int, kind string) error {
		_, err := svc.IngestEvent(ctx, p.Binding, []byte(fmt.Sprintf(`{"id":"e%d","kind":"%s","data":{}}`, id, kind)))
		return err
	}
	for i := 0; i < 30; i++ {
		if err := send(i, "heartbeat"); err != nil {
			t.Fatal(err)
		}
	}
	if len(waker.Events()) != 0 {
		t.Fatal("heartbeat delivered to waker")
	}
	for i := 0; i < 12; i++ {
		if err := send(30+i, fmt.Sprintf("normal%d", i)); err != nil {
			t.Fatal(err)
		}
	}
	if err := send(42, "full"); !errors.Is(err, connector.ErrRateLimited) {
		t.Fatalf("expected quota, got %v", err)
	}
	if err := send(43, "heartbeat"); err != nil {
		t.Fatal(err)
	}
	if len(waker.Events()) != 12 {
		t.Fatal("incorrect wake count")
	}
	reopened, err := connector.NewService(opts)
	if err != nil {
		t.Fatal(err)
	}
	list, err := reopened.ListBindings(ctx, botID)
	if err != nil || len(list) != 2 {
		t.Fatalf("list: %v", err)
	}
	for _, b := range list {
		if b.ID == other.Binding.ID {
			if b.LastSeenAt != nil || len(b.RecentEvents) != 0 {
				t.Fatal("history leaked across bindings")
			}
			continue
		}
		// Twelve events, the last twenty heartbeats and the one over the limit.
		if len(b.RecentEvents) != 33 || b.RecentEvents[0].Kind != "heartbeat" || b.RecentEvents[1].Kind != "normal11" || b.RecentEvents[12].Kind != "normal0" ||
			b.RecentEvents[32].Kind != "full" || b.RecentEvents[32].Reason != "rate_limited" {
			t.Fatalf("wrong ring order: %+v", b.RecentEvents)
		}
	}
	for _, table := range []string{"pa_connector_recent", "pa_connector_audit"} {
		var count int
		if err := db.Reader().QueryRow("SELECT COUNT(*) FROM "+table+" WHERE connector_id=?", p.Binding.ID).Scan(&count); err != nil || count != 32 {
			t.Fatalf("unbounded %s: count=%d err=%v", table, count, err)
		}
	}
}

func TestRecentDeliveryResults(t *testing.T) {
	svc, _, waker, _, _, botID, _ := setupConnectorEnv(t)
	p, err := svc.CreateBinding(t.Context(), botID, connector.CreateBindingRequest{Name: "Retry", Wake: new(true)})
	if err != nil {
		t.Fatal(err)
	}
	raw := []byte(`{"id":"retry","kind":"job","data":{}}`)
	waker.failNext = true
	if _, err := svc.IngestEvent(t.Context(), p.Binding, raw); err == nil {
		t.Fatal("expected failed wake")
	}
	if _, err := svc.IngestEvent(t.Context(), p.Binding, raw); err != nil {
		t.Fatal(err)
	}
	svc.SetBotWaker(&postDeliveryFailWaker{})
	if _, err := svc.IngestEvent(t.Context(), p.Binding, []byte(`{"id":"ambiguous","kind":"job","data":{}}`)); err == nil {
		t.Fatal("expected ambiguous delivery")
	}
	b, err := svc.ListBindings(t.Context(), botID)
	if err != nil || len(b) != 1 || len(b[0].RecentEvents) != 3 {
		t.Fatalf("history: %v", err)
	}
	for i, result := range []string{"ambiguous", "ok", "failed"} {
		if b[0].RecentEvents[i].Result != result {
			t.Fatal("expected " + result)
		}
	}

	// Without the right to wake the bot, it isn't told, and the list says so.
	svc.SetBotWaker(waker)
	if _, err := svc.UpdateBinding(t.Context(), botID, p.Binding.ID, connector.UpdateBindingRequest{Wake: new(false)}); err != nil {
		t.Fatal(err)
	}
	quiet := p.Binding
	quiet.Wake = false
	if _, err := svc.IngestEvent(t.Context(), quiet, []byte(`{"id":"quiet","kind":"job","data":{}}`)); err != nil {
		t.Fatal(err)
	}
	if got := onlyBinding(t, svc, botID).RecentEvents; got[0].Result != "listed" || got[2].Result != "ok" {
		t.Fatalf("after switching it off: %+v", got)
	}
}
