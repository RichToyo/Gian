package ws_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

func dialWSWithHeader(t *testing.T, srv *httptest.Server, h http.Header) (*websocket.Conn, *http.Response, error) {
	t.Helper()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws"
	return websocket.DefaultDialer.Dial(wsURL, h)
}

func dialWS(t *testing.T, srv *httptest.Server) *websocket.Conn {
	t.Helper()
	conn, _, err := dialWSWithHeader(t, srv, nil)
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}

func readJSONMap(t *testing.T, conn *websocket.Conn) map[string]any {
	t.Helper()
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, raw, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("read ws message: %v", err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("unmarshal ws json %q: %v", string(raw), err)
	}
	return out
}

func assertExactKeys(t *testing.T, m map[string]any, allowed ...string) {
	t.Helper()
	set := map[string]bool{}
	for _, k := range allowed {
		set[k] = true
	}
	for k := range m {
		if !set[k] {
			t.Fatalf("unexpected key %q in frame %v (allowed: %v)", k, m, allowed)
		}
	}
}

func TestWSOriginPolicyAndAuthFailureSuccess(t *testing.T) {
	hub := ws.NewHub(ws.HubOptions{
		AllowedOrigins: []string{"http://localhost:5192"},
		ValidateToken: func(token string, _ ws.ClientMode) (string, bool) {
			if token == "valid-tok" {
				return "alice", true
			}
			return "", false
		},
		StateSync: func(ctx context.Context) (ws.StateSyncMessage, error) {
			return ws.StateSyncMessage{
				Runner: ws.RunnerInfo{Host: "127.0.0.1", WSRoot: "~/Coding", Disk: "?", CodexVersion: "?", CCVersion: "?", StartedAgo: "0s"},
				Config: storage.DefaultSystemConfig("127.0.0.1", 8990),
				Inbox:  &ws.InboxSyncSnapshot{InboxRevision: 0, PendingCount: 0, Items: []storage.InboxItemPublic{}, Truncated: false},
			}, nil
		},
	})
	srv := httptest.NewServer(hub)
	defer srv.Close()

	_, resp, err := dialWSWithHeader(t, srv, http.Header{"Origin": {"https://evil.example"}})
	if err == nil || resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for untrusted origin, got resp=%v err=%v", resp, err)
	}

	devConn, _, err := dialWSWithHeader(t, srv, http.Header{"Origin": {"http://localhost:5192"}})
	if err != nil {
		t.Fatalf("expected allowed origin to connect: %v", err)
	}
	_ = devConn.Close()

	bad := dialWS(t, srv)
	_ = bad.WriteJSON(map[string]any{"type": "auth", "token": "wrong"})
	_ = bad.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, err := bad.ReadMessage(); !websocket.IsCloseError(err, ws.CloseAuthRequired) {
		t.Fatalf("expected close 4001 for bad token, got %v", err)
	}

	good := dialWS(t, srv)
	_ = good.WriteJSON(map[string]any{"type": "auth", "token": "valid-tok"})
	authOK := readJSONMap(t, good)
	assertExactKeys(t, authOK, "type", "user")
	if authOK["type"] != "auth_ok" || authOK["user"] != "alice" {
		t.Fatalf("unexpected auth_ok: %v", authOK)
	}
	syncFrame := readJSONMap(t, good)
	if syncFrame["type"] != "state_sync" {
		t.Fatalf("expected state_sync after auth_ok, got %v", syncFrame)
	}
	inbox := syncFrame["inbox"].(map[string]any)
	assertExactKeys(t, inbox, "inbox_revision", "pending_count", "items", "truncated")
}

func TestWSSnapshotBuildBuffersConcurrentBroadcastsWithoutLoss(t *testing.T) {
	// P1-3: Broadcast emitted DURING state_sync construction MUST NOT be lost and
	// MUST arrive strictly AFTER state_sync (order: auth_ok -> state_sync -> buffered broadcast).
	inSnapshot := make(chan struct{})
	releaseSnapshot := make(chan struct{})

	hub := ws.NewHub(ws.HubOptions{
		StateSync: func(ctx context.Context) (ws.StateSyncMessage, error) {
			close(inSnapshot)
			<-releaseSnapshot
			return ws.StateSyncMessage{
				Runner: ws.RunnerInfo{Host: "127.0.0.1", WSRoot: "~/Coding", Disk: "?", CodexVersion: "?", CCVersion: "?", StartedAgo: "0s"},
				Config: storage.DefaultSystemConfig("127.0.0.1", 8990),
			}, nil
		},
	})
	srv := httptest.NewServer(hub)
	defer srv.Close()

	conn := dialWS(t, srv)
	_ = conn.WriteJSON(map[string]any{"type": "auth", "token": "dev-token"})

	<-inSnapshot
	hub.Broadcast(ws.OutboundMessage{
		Type:    "session:updated",
		Payload: map[string]any{"type": "session:updated", "session": map[string]any{"id": "during-snap"}},
	})
	close(releaseSnapshot)

	f1 := readJSONMap(t, conn)
	f2 := readJSONMap(t, conn)
	f3 := readJSONMap(t, conn)
	if f1["type"] != "auth_ok" || f2["type"] != "state_sync" || f3["type"] != "session:updated" {
		t.Fatalf("expected strict order auth_ok -> state_sync -> session:updated, got %v -> %v -> %v", f1["type"], f2["type"], f3["type"])
	}
	if f3["session"].(map[string]any)["id"] != "during-snap" {
		t.Fatalf("expected buffered during-snap broadcast, got %v", f3)
	}
}

func TestWSPreAuthPingsCannotExtendHandshakeDeadlineAndTrackedClose(t *testing.T) {
	// P1-5: Pings before authentication MUST NOT extend the absolute pre-auth deadline!
	shortHub := ws.NewHub(ws.HubOptions{
		HandshakeTimeout: 150 * time.Millisecond,
		PongWait:         10 * time.Second,
	})
	shortSrv := httptest.NewServer(shortHub)
	defer shortSrv.Close()

	unauth := dialWS(t, shortSrv)
	start := time.Now()
	done := make(chan error, 1)
	go func() {
		_, _, err := unauth.ReadMessage()
		done <- err
	}()

	// Send pings every 30ms without sending auth; connection MUST still time out ~150ms!
	ticker := time.NewTicker(30 * time.Millisecond)
	defer ticker.Stop()
	deadline := time.After(1 * time.Second)
	for {
		select {
		case err := <-done:
			if err == nil {
				t.Fatalf("expected unauthenticated connection to close past handshake deadline")
			}
			if elapsed := time.Since(start); elapsed > 800*time.Millisecond {
				t.Fatalf("pings extended pre-auth deadline! elapsed=%v", elapsed)
			}
			goto nextCheck
		case <-ticker.C:
			_ = unauth.WriteControl(websocket.PingMessage, []byte("keepalive"), time.Now().Add(time.Second))
		case <-deadline:
			t.Fatalf("unauthenticated connection stayed alive past 1s despite 150ms HandshakeTimeout")
		}
	}

nextCheck:
	// Snapshot failure closes cleanly with 1011.
	failHub := ws.NewHub(ws.HubOptions{
		StateSync: func(ctx context.Context) (ws.StateSyncMessage, error) {
			return ws.StateSyncMessage{}, errors.New("db disk error: /secret/path")
		},
	})
	failSrv := httptest.NewServer(failHub)
	defer failSrv.Close()

	c := dialWS(t, failSrv)
	_ = c.WriteJSON(map[string]any{"type": "auth", "token": "dev-token"})
	_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, err := c.ReadMessage(); !websocket.IsCloseError(err, ws.CloseInternalError) {
		t.Fatalf("expected close 1011 on state_sync failure, got %v", err)
	}
	if failHub.ClientCount() != 0 {
		t.Fatalf("failed snapshot client must not remain in hub: count=%d", failHub.ClientCount())
	}

	// Tracked unauthenticated connections are closed cleanly by Hub.Close(ctx).
	unauthHub := ws.NewHub(ws.HubOptions{HandshakeTimeout: 30 * time.Second})
	unauthSrv := httptest.NewServer(unauthHub)
	defer unauthSrv.Close()

	u := dialWS(t, unauthSrv)
	wait := time.Now().Add(time.Second)
	for unauthHub.ConnectionCount() < 1 && time.Now().Before(wait) {
		time.Sleep(5 * time.Millisecond)
	}
	closeCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := unauthHub.Close(closeCtx); err != nil {
		t.Fatalf("Hub.Close failed: %v", err)
	}
	if unauthHub.ConnectionCount() != 0 {
		t.Fatalf("expected 0 connections after Hub.Close, got %d", unauthHub.ConnectionCount())
	}
	_ = u.SetReadDeadline(time.Now().Add(time.Second))
	if _, _, err := u.ReadMessage(); err == nil {
		t.Fatalf("expected unauthenticated connection to be closed")
	}
}

func TestWSAttentionDeliveryBoundaryLookupAnd4003ReadOnly(t *testing.T) {
	hub := ws.NewHub(ws.HubOptions{
		BadgeCount: func(ctx context.Context) int { return 3 },
		AttentionLookup: func(ctx context.Context, refs []ws.AttentionInboxRef) []ws.AttentionControlItem {
			return []ws.AttentionControlItem{
				{ID: refs[0].ID, Generation: refs[0].Generation, Revision: 2, Read: false, Terminal: false},
			}
		},
	})
	srv := httptest.NewServer(hub)
	defer srv.Close()

	attn := dialWS(t, srv)
	_ = attn.WriteJSON(map[string]any{"type": "auth", "token": "desk-tok", "client": "attention"})

	authOK := readJSONMap(t, attn)
	assertExactKeys(t, authOK, "type", "user")

	badge := readJSONMap(t, attn)
	assertExactKeys(t, badge, "type", "count")
	if badge["type"] != "attention:badge" || badge["count"] != float64(3) {
		t.Fatalf("unexpected badge frame: %v", badge)
	}

	// P1-4: Generic Broadcast with arbitrary/unvalidated attention payload MUST be dropped at delivery boundary!
	hub.Broadcast(ws.OutboundMessage{
		Type:    "attention",
		Payload: map[string]any{"type": "attention", "id": "forged", "extra_leak": "secret"},
	})
	hub.Broadcast(ws.OutboundMessage{
		Type:      "event",
		SessionID: "s1",
		Payload:   map[string]any{"type": "event", "session_id": "s1", "data": "secret"},
	})

	// Valid SessionAttentionMessage MUST be the very next frame (proving forged attention was dropped).
	turn := 1
	name := "Build M1"
	if err := hub.BroadcastAttention(ws.SessionAttentionMessage{
		Type:        "attention",
		ID:          "att-1",
		SessionID:   "s1",
		Turn:        turn,
		Kind:        "turn-completed",
		Timestamp:   1700000000000,
		Title:       name,
		Body:        "Turn complete",
		Provider:    "codex",
		Event:       "turn_complete",
		SessionName: &name,
		Target:      ws.SessionAttentionTarget{Type: "session", SessionID: "s1", Turn: &turn, InteractionID: nil},
	}); err != nil {
		t.Fatalf("BroadcastAttention session failed: %v", err)
	}
	att1 := readJSONMap(t, attn)
	assertExactKeys(t, att1, "type", "id", "session_id", "turn", "kind", "timestamp", "title", "body", "provider", "event", "session_name", "target")
	if att1["id"] != "att-1" {
		t.Fatalf("expected att-1 (forged attention must have been dropped!), got %v", att1)
	}

	// Valid ScheduleConfirmationAttentionMessage omits `turn`.
	if err := hub.BroadcastAttention(ws.ScheduleConfirmationAttentionMessage{
		Type:        "attention",
		ID:          "att-conf-1",
		SessionID:   "s1",
		Kind:        "approval",
		Timestamp:   1700000001000,
		Title:       name,
		Body:        "Approval needed",
		Provider:    "codex",
		Event:       "approval_needed",
		SessionName: name,
		Target:      ws.ScheduleConfirmationAttentionTarget{Type: "schedule_confirmation", ConfirmationID: "conf-1"},
		InboxRef:    ws.AttentionInboxRef{ID: "inbox-9", Generation: 1},
	}); err != nil {
		t.Fatalf("BroadcastAttention confirmation failed: %v", err)
	}
	att2 := readJSONMap(t, attn)
	if _, hasTurn := att2["turn"]; hasTurn {
		t.Fatalf("schedule_confirmation attention MUST omit 'turn': %v", att2)
	}

	// Restored P1-22: attention:lookup -> attention:control exactKeys & 4003 attention_read_only.
	_ = attn.WriteJSON(map[string]any{
		"type": "attention:lookup",
		"refs": []map[string]any{{"id": "inbox-1", "generation": 1}},
	})
	ctrl := readJSONMap(t, attn)
	assertExactKeys(t, ctrl, "type", "items")
	items := ctrl["items"].([]any)
	if len(items) != 1 {
		t.Fatalf("expected 1 control item, got %v", ctrl)
	}
	assertExactKeys(t, items[0].(map[string]any), "id", "generation", "revision", "read", "terminal")

	_ = attn.WriteJSON(map[string]any{"type": "session:rename", "session_id": "s1", "name": "hack"})
	_ = attn.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, err := attn.ReadMessage(); !websocket.IsCloseError(err, ws.CloseAttentionReadOnly) {
		t.Fatalf("expected close 4003 attention_read_only, got %v", err)
	}
}

func TestWSFullModeSubscriptionsOrderingEmptyArrayAndSanitizedErrors(t *testing.T) {
	hub := ws.NewHub(ws.HubOptions{
		StateSync: func(ctx context.Context) (ws.StateSyncMessage, error) {
			return ws.StateSyncMessage{
				Runner: ws.RunnerInfo{Host: "127.0.0.1", Disk: "?", CodexVersion: "?", CCVersion: "?", StartedAgo: "0s", WSRoot: "~/Coding"},
				Config: storage.DefaultSystemConfig("127.0.0.1", 8990),
			}, nil
		},
	})
	hub.RegisterCommand("session:rename", true, func(ctx context.Context, client *ws.Client, raw json.RawMessage) (any, error) {
		var req struct {
			SessionID string `json:"session_id"`
			Name      string `json:"name"`
		}
		_ = json.Unmarshal(raw, &req)
		hub.Broadcast(ws.OutboundMessage{
			Type: "session:updated",
			Payload: map[string]any{
				"type":    "session:updated",
				"session": map[string]any{"id": req.SessionID, "name": req.Name},
			},
		})
		return map[string]any{"renamed": true}, nil
	})
	hub.RegisterCommand("session:boom", true, func(ctx context.Context, client *ws.Client, raw json.RawMessage) (any, error) {
		return nil, errors.New("sqlite internal secret path /var/private/db")
	})

	srv := httptest.NewServer(hub)
	defer srv.Close()

	conn := dialWS(t, srv)
	_ = conn.WriteJSON(map[string]any{"type": "auth", "token": "dev-token"})
	_ = readJSONMap(t, conn) // auth_ok
	_ = readJSONMap(t, conn) // state_sync

	// P2-1: Empty replace MUST serialize "session_ids":[] (never null!).
	_ = conn.WriteJSON(map[string]any{"type": "events:subscribe_set", "op": "replace", "session_ids": []string{}})
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, emptyAckRaw, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("read empty subscribe_set ack: %v", err)
	}
	if !strings.Contains(string(emptyAckRaw), `"session_ids":[]`) {
		t.Fatalf("expected non-null empty session_ids:[], got %s", string(emptyAckRaw))
	}

	// Null session_ids rejected.
	_ = conn.WriteJSON(map[string]any{"type": "events:subscribe_set", "op": "replace", "session_ids": nil})
	errFrame := readJSONMap(t, conn)
	if errFrame["type"] != "error" || errFrame["code"] != "invalid_subscribe_set" {
		t.Fatalf("expected invalid_subscribe_set on null array, got %v", errFrame)
	}

	// Restored P1-22: primary + secondary subscription filtering + insertion order preservation.
	_ = conn.WriteJSON(map[string]any{"type": "events:subscribe", "session_id": "primary-s1"})
	_ = conn.WriteJSON(map[string]any{"type": "events:subscribe_set", "op": "replace", "session_ids": []string{"z-sess", "a-sess", "m-sess"}})
	ack := readJSONMap(t, conn)
	if gotIDs := toStringSlice(ack["session_ids"]); !slices.Equal(gotIDs, []string{"z-sess", "a-sess", "m-sess"}) {
		t.Fatalf("expected insertion order preserved, got %v", gotIDs)
	}

	hub.BroadcastBadge(9) // MUST NOT be delivered to full mode
	hub.Broadcast(ws.OutboundMessage{Type: "event", SessionID: "unsubscribed-s9", Payload: map[string]any{"type": "event", "session_id": "unsubscribed-s9"}})
	hub.Broadcast(ws.OutboundMessage{Type: "event", SessionID: "primary-s1", Payload: map[string]any{"type": "event", "session_id": "primary-s1"}})
	hub.Broadcast(ws.OutboundMessage{Type: "event", SessionID: "z-sess", Payload: map[string]any{"type": "event", "session_id": "z-sess"}})

	ev1 := readJSONMap(t, conn)
	ev2 := readJSONMap(t, conn)
	if ev1["session_id"] != "primary-s1" || ev2["session_id"] != "z-sess" {
		t.Fatalf("subscription filtering failed: got %v then %v", ev1, ev2)
	}

	// Restored P1-22: Canonical broadcast MUST arrive BEFORE operation:result!
	_ = conn.WriteJSON(map[string]any{
		"type":       "session:rename",
		"request_id": "req-42",
		"session_id": "primary-s1",
		"name":       "Renamed Session",
	})
	first := readJSONMap(t, conn)
	second := readJSONMap(t, conn)
	if first["type"] != "session:updated" {
		t.Fatalf("expected session:updated BEFORE operation:result, got %v", first)
	}
	if second["type"] != "operation:result" || second["request_id"] != "req-42" || second["ok"] != true {
		t.Fatalf("expected operation:result second, got %v", second)
	}

	// Sanitized internal error on failing command.
	_ = conn.WriteJSON(map[string]any{"type": "session:boom", "request_id": "r1"})
	cmdErr := readJSONMap(t, conn)
	opRes := readJSONMap(t, conn)
	if strings.Contains(cmdErr["message"].(string), "/var/private") {
		t.Fatalf("leaked internal error detail to WS client: %v", cmdErr)
	}
	if opRes["type"] != "operation:result" || opRes["ok"] != false {
		t.Fatalf("expected failed operation:result, got %v", opRes)
	}
}

func TestWSProduction1MiBBackpressureAndSeparatedLargeSnapshotAccounting(t *testing.T) {
	// P1-6 & P1-22: Use the ACTUAL production 1 MiB (ws.MaxBufferedBytes) threshold AND
	// a 1.5 MiB initial state_sync snapshot to prove:
	// 1. A >1 MiB initial snapshot does NOT consume incremental backpressure budget or evict a healthy client.
	// 2. A slow consumer exceeding 1 MiB of incremental broadcasts is evicted with exact close code 1013
	//    while the healthy client remains alive and responsive.
	largeRoot := strings.Repeat("r", 1536*1024) // 1.5 MiB (> 1 MiB incremental cap!)
	hub := ws.NewHub(ws.HubOptions{
		MaxBufferedBytes: ws.MaxBufferedBytes, // exact 1 MiB production default
		WriteTimeout:     2 * time.Second,
		StateSync: func(ctx context.Context) (ws.StateSyncMessage, error) {
			return ws.StateSyncMessage{
				Runner: ws.RunnerInfo{Host: "127.0.0.1", WSRoot: largeRoot, Disk: "?", CodexVersion: "?", CCVersion: "?", StartedAgo: "0s"},
				Config: storage.DefaultSystemConfig("127.0.0.1", 8990),
			}, nil
		},
	})
	srv := httptest.NewServer(hub)
	defer srv.Close()

	healthy := dialWS(t, srv)
	_ = healthy.WriteJSON(map[string]any{"type": "auth", "token": "dev-token"})
	_ = readJSONMap(t, healthy) // auth_ok
	snap := readJSONMap(t, healthy)
	if snap["type"] != "state_sync" {
		t.Fatalf("expected 1.5 MiB initial state_sync without eviction, got %v", snap["type"])
	}

	// Send an incremental broadcast immediately while healthy is connected (verifies separate accounting).
	hub.Broadcast(ws.OutboundMessage{
		Type:    "session:updated",
		Payload: map[string]any{"type": "session:updated", "session": map[string]any{"id": "after-large-snap"}},
	})
	inc := readJSONMap(t, healthy)
	if inc["type"] != "session:updated" {
		t.Fatalf("expected incremental broadcast after 1.5 MiB snapshot, got %v", inc["type"])
	}

	// Slow consumer stops reading right after sending auth.
	stalled := dialWS(t, srv)
	_ = stalled.WriteJSON(map[string]any{"type": "auth", "token": "dev-token"})
	deadline := time.Now().Add(2 * time.Second)
	for hub.ClientCount() < 2 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if hub.ClientCount() != 2 {
		t.Fatalf("expected 2 clients connected, got %d", hub.ClientCount())
	}

	healthyDone := make(chan int, 1)
	go func() {
		count := 0
		for {
			_ = healthy.SetReadDeadline(time.Now().Add(3 * time.Second))
			_, _, err := healthy.ReadMessage()
			if err != nil {
				healthyDone <- count
				return
			}
			count++
		}
	}()

	// Flood 64 KiB frames until stalled client exceeds 1 MiB incremental buffer and is evicted.
	chunk := strings.Repeat("x", 64*1024)
	evicted := false
	for i := range 250 {
		hub.Broadcast(ws.OutboundMessage{
			Type:    "session:updated",
			Payload: map[string]any{"type": "session:updated", "seq": i, "pad": chunk},
		})
		if hub.ClientCount() == 1 {
			evicted = true
			break
		}
		time.Sleep(2 * time.Millisecond)
	}
	if !evicted {
		t.Fatalf("expected slow consumer to be evicted at 1 MiB cap; remaining=%d", hub.ClientCount())
	}

	// Drain stalled socket and directly assert close code 1013!
	var sawClose1013 bool
	for range 600 {
		_ = stalled.SetReadDeadline(time.Now().Add(2 * time.Second))
		_, _, err := stalled.ReadMessage()
		if err != nil {
			if websocket.IsCloseError(err, ws.CloseTryAgainLater) {
				sawClose1013 = true
			}
			break
		}
	}
	if !sawClose1013 {
		t.Fatalf("expected slow consumer to receive WebSocket close code 1013")
	}

	if err := healthy.WriteJSON(map[string]any{"type": "ping"}); err != nil {
		t.Fatalf("healthy client write failed after slow-client eviction: %v", err)
	}
	_ = hub.Close(context.Background())
	if <-healthyDone == 0 {
		t.Fatalf("expected healthy client to receive broadcasts")
	}
}

// TestWSConcurrentLogoutRaceDuringAuthHandshake verifies P1-1:
// when logout revokes the token and finishes scanning hub connections BEFORE the
// authenticating socket publishes authToken/registers, post-registration revalidation
// MUST close the socket with 4001/session_revoked and deliver zero broadcasts.
func TestWSConcurrentLogoutRaceDuringAuthHandshake(t *testing.T) {
	var valid atomic.Bool
	valid.Store(true)
	var validateCalls atomic.Int32
	var hub *ws.Hub

	hub = ws.NewHub(ws.HubOptions{
		ValidateToken: func(token string, mode ws.ClientMode) (string, bool) {
			if token != "race-tok" {
				return "", false
			}
			call := validateCalls.Add(1)
			if call == 1 {
				// Simulate concurrent logout finishing BEFORE activateClient registers this socket!
				valid.Store(false)
				hub.RevokeToken("race-tok")
				return "owner", true
			}
			return "owner", valid.Load()
		},
		StateSync: func(ctx context.Context) (ws.StateSyncMessage, error) {
			return ws.StateSyncMessage{
				Runner: ws.RunnerInfo{Host: "127.0.0.1", Disk: "?", CodexVersion: "?", CCVersion: "?", StartedAgo: "0s"},
				Config: storage.DefaultSystemConfig("127.0.0.1", 8990),
			}, nil
		},
	})
	srv := httptest.NewServer(hub)
	defer srv.Close()

	conn := dialWS(t, srv)
	_ = conn.WriteJSON(map[string]any{"type": "auth", "token": "race-tok"})

	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, msg, err := conn.ReadMessage()
	if err == nil {
		t.Fatalf("expected revoked racing socket to close without frames, got frame: %s", string(msg))
	}
	if !websocket.IsCloseError(err, ws.CloseAuthRequired) {
		t.Fatalf("expected 4001 session_revoked close error, got: %v", err)
	}
	if hub.ClientCount() != 0 {
		t.Fatalf("expected 0 active clients after logout race, got %d", hub.ClientCount())
	}
}

// TestWSRevocationDiscardsQueuedFramesAndStopsInboundDispatch verifies P2-1.
func TestWSRevocationDiscardsQueuedFramesAndStopsInboundDispatch(t *testing.T) {
	var valid atomic.Bool
	valid.Store(true)
	var cmdCalls atomic.Int32
	inCmd := make(chan struct{})
	releaseCmd := make(chan struct{})

	hub := ws.NewHub(ws.HubOptions{
		ValidateToken: func(token string, mode ws.ClientMode) (string, bool) {
			return "owner", token == "rev-tok" && valid.Load()
		},
	})
	hub.RegisterCommand("test:hold", true, func(ctx context.Context, client *ws.Client, raw json.RawMessage) (any, error) {
		if cmdCalls.Add(1) == 1 {
			close(inCmd)
			<-releaseCmd
		}
		return map[string]bool{"ok": true}, nil
	})
	srv := httptest.NewServer(hub)
	defer srv.Close()

	conn := dialWS(t, srv)
	_ = conn.WriteJSON(map[string]any{"type": "auth", "token": "rev-tok"})
	_ = readJSONMap(t, conn) // auth_ok

	// Hold handler #1 while enqueuing a second command, then revoke token!
	_ = conn.WriteJSON(map[string]any{"type": "test:hold", "request_id": "1"})
	<-inCmd
	_ = conn.WriteJSON(map[string]any{"type": "test:hold", "request_id": "2"})

	// Queue several application broadcasts and immediately revoke.
	for i := range 20 {
		hub.Broadcast(ws.OutboundMessage{
			Type:    "session:updated",
			Payload: map[string]any{"type": "session:updated", "seq": i},
		})
	}
	valid.Store(false)
	hub.RevokeToken("rev-tok")
	close(releaseCmd)

	// Socket must terminate with 4001 and must NOT execute command #2 after revocation.
	var saw4001 bool
	for range 25 {
		_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		_, _, err := conn.ReadMessage()
		if err != nil {
			if websocket.IsCloseError(err, ws.CloseAuthRequired) {
				saw4001 = true
			}
			break
		}
	}
	if !saw4001 {
		t.Fatalf("expected 4001 session_revoked close frame")
	}
	time.Sleep(30 * time.Millisecond)
	if cmdCalls.Load() != 1 {
		t.Fatalf("expected second inbound command NOT to dispatch after revocation, calls=%d", cmdCalls.Load())
	}
}

// TestWSAttentionStrictSharedParityValidation verifies P2-6 mirroring packages/shared/src/attention.ts.
func TestWSAttentionStrictSharedParityValidation(t *testing.T) {
	// Unsafe session names rejected (paths, file://, ~/, control chars, leading/trailing/double spaces,
	// ECMAScript whitespace like U+FEFF / U+00A0 / U+2028, >120 runes; P2-6).
	for _, bad := range []string{
		"/etc/passwd",
		"file:///tmp/secret",
		"~/private",
		`C:\Windows\System32`,
		"line1\nline2",
		" leading",
		"trailing ",
		"double  space",
		"\ufeffLeadingBOM",
		"Middle\u00a0NBSP",
		"Line\u2028Sep",
		strings.Repeat("x", 121),
	} {
		if ws.IsSafeAttentionSessionName(bad) {
			t.Errorf("expected unsafe session_name %q to be rejected", bad)
		}
		nameCopy := bad
		env := ws.SessionAttentionMessage{
			Type: "attention", ID: "a1", SessionID: "s1", Turn: 1, Kind: "turn-completed",
			Timestamp: 1, Title: bad, Body: "Turn complete", Provider: "codex",
			Event: "turn_complete", SessionName: &nameCopy,
			Target: ws.SessionAttentionTarget{Type: "session", SessionID: "s1"},
		}
		if err := env.Validate(); err == nil {
			t.Errorf("expected SessionAttentionMessage with unsafe session_name %q to fail Validate", bad)
		}
	}

	// P2-6: 80-char accented control ID = 160 UTF-8 bytes but 80 UTF-16 code units (<= 128) -> ACCEPTED!
	accentedID := strings.Repeat("\u00e9", 80)
	if err := (ws.AttentionControlMessage{
		Type:  "attention:control",
		Items: []ws.AttentionControlItem{{ID: accentedID, Generation: 1, Revision: 1, Read: false, Terminal: false}},
	}).Validate(); err != nil {
		t.Fatalf("expected 80-char accented control ID (80 UTF-16 units) to be accepted, got: %v", err)
	}
	if err := (ws.AttentionInboxRef{ID: accentedID, Generation: 1}).Validate(); err != nil {
		t.Fatalf("expected 80-char accented inbox_ref ID (80 UTF-16 units) to be accepted, got: %v", err)
	}

	// Valid empty string (untitled placeholder) and normal 120-char name accepted.
	for _, good := range []string{"", "Build & Deploy", strings.Repeat("a", 120)} {
		if !ws.IsSafeAttentionSessionName(good) {
			t.Errorf("expected safe session_name %q to be accepted", good)
		}
	}

	// Provider restrictions matching isProxyPluginId.
	for _, badProv := range []string{"", "UPPER", "unknown", "bad/prov", strings.Repeat("a", 129)} {
		if ws.IsProxyPluginID(badProv) {
			t.Errorf("expected invalid provider %q to be rejected", badProv)
		}
	}
	for _, goodProv := range []string{"claude", "codex", "kimi", "grok", "com.acme.agent-1"} {
		if !ws.IsProxyPluginID(goodProv) {
			t.Errorf("expected valid provider %q to be accepted", goodProv)
		}
	}

	// Legacy session attention MUST still restrict kind and provider!
	badLegacy := ws.SessionAttentionMessage{
		Type: "attention", ID: "a1", SessionID: "s1", Turn: 1, Kind: "bogus-kind",
		Timestamp: 1, Title: "Legacy", Body: "Done", Provider: "codex",
	}
	if err := badLegacy.Validate(); err == nil {
		t.Fatalf("expected invalid kind on legacy attention to fail Validate")
	}

	// Per-item attention:control validation (P2-6).
	badControl := ws.AttentionControlMessage{
		Type:  "attention:control",
		Items: []ws.AttentionControlItem{{ID: "", Generation: 0, Revision: -1}},
	}
	if err := badControl.Validate(); err == nil {
		t.Fatalf("expected invalid attention:control item to fail Validate")
	}
}

// TestWSInboundAttentionLookupUTF16CodeUnitBounds verifies Round 5 P2-3:
// live WS inbound attention:lookup counts UTF-16 code units (accepting 80 accented chars
// and 64 supplementary SMP emoji chars = 128 UTF-16 units, rejecting 129 UTF-16 units with 4002).
func TestWSInboundAttentionLookupUTF16CodeUnitBounds(t *testing.T) {
	hub := ws.NewHub(ws.HubOptions{
		AttentionLookup: func(ctx context.Context, refs []ws.AttentionInboxRef) []ws.AttentionControlItem {
			out := make([]ws.AttentionControlItem, 0, len(refs))
			for _, r := range refs {
				out = append(out, ws.AttentionControlItem{
					ID: r.ID, Generation: r.Generation, Revision: 1, Read: false, Terminal: false,
				})
			}
			return out
		},
	})
	srv := httptest.NewServer(hub)
	defer srv.Close()

	conn := dialWS(t, srv)
	_ = conn.WriteJSON(map[string]any{"type": "auth", "token": "dev-token", "client": "attention"})
	_ = readJSONMap(t, conn) // auth_ok
	_ = readJSONMap(t, conn) // attention:badge

	accentedID := strings.Repeat("\u00e9", 80)  // 160 UTF-8 bytes, 80 UTF-16 code units
	emojiID := strings.Repeat("\U0001F680", 64) // 256 UTF-8 bytes, 128 UTF-16 code units
	if err := conn.WriteJSON(map[string]any{
		"type": "attention:lookup",
		"refs": []map[string]any{
			{"id": accentedID, "generation": 1},
			{"id": emojiID, "generation": 1},
		},
	}); err != nil {
		t.Fatalf("write valid UTF-16 lookup: %v", err)
	}
	resp := readJSONMap(t, conn)
	if resp["type"] != "attention:control" {
		t.Fatalf("expected attention:control response for UTF-16 valid lookup, got %v", resp)
	}
	items, _ := resp["items"].([]any)
	if len(items) != 2 {
		t.Fatalf("expected 2 control items returned, got %v", resp)
	}

	// 129 UTF-16 code units (64 emoji + 1 ASCII char) MUST close socket with 4002!
	tooLongID := emojiID + "x"
	_ = conn.WriteJSON(map[string]any{
		"type": "attention:lookup",
		"refs": []map[string]any{{"id": tooLongID, "generation": 1}},
	})
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, _, err := conn.ReadMessage()
	if !websocket.IsCloseError(err, ws.CloseProtocolError) {
		t.Fatalf("expected 4002 CloseProtocolError for 129 UTF-16 code-unit lookup ID, got: %v", err)
	}
}

func toStringSlice(v any) []string {
	arr, _ := v.([]any)
	out := make([]string, 0, len(arr))
	for _, x := range arr {
		if s, ok := x.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

func TestWSSendWholeLargeFrameDeliveryAndNormalSendEviction(t *testing.T) {
	largeBody := strings.Repeat("A", 1536*1024) // 1.5 MiB (> 1 MiB incremental cap)

	hub := ws.NewHub(ws.HubOptions{
		MaxBufferedBytes: ws.MaxBufferedBytes,
		WriteTimeout:     5 * time.Second,
	})
	hub.RegisterCommand("test:send_whole", false, func(ctx context.Context, client *ws.Client, raw json.RawMessage) (any, error) {
		client.SendWhole(ws.OutboundMessage{
			Type: "test:whole_payload",
			Payload: map[string]any{
				"type": "test:whole_payload",
				"data": largeBody,
			},
		})
		return nil, nil
	})
	hub.RegisterCommand("test:send_normal", false, func(ctx context.Context, client *ws.Client, raw json.RawMessage) (any, error) {
		client.Send(ws.OutboundMessage{
			Type: "test:normal_payload",
			Payload: map[string]any{
				"type": "test:normal_payload",
				"data": largeBody,
			},
		})
		return nil, nil
	})

	srv := httptest.NewServer(hub)
	defer srv.Close()
	defer func() { _ = hub.Close(context.Background()) }()

	// 1. Healthy client requesting >1 MiB frames via SendWhole receives them intact without eviction.
	conn := dialWS(t, srv)
	_ = conn.WriteJSON(map[string]any{"type": "auth", "token": "dev-token"})
	if authOK := readJSONMap(t, conn); authOK["type"] != "auth_ok" {
		t.Fatalf("expected auth_ok, got %v", authOK)
	}

	// Send 7 sequential 1.5 MiB frames (> 10 MiB total, exceeding the 8 MiB per-client
	// queued ceiling) to prove wholeBufferedBytes drains cleanly as frames are written.
	for i := range 7 {
		if err := conn.WriteJSON(map[string]any{"type": "test:send_whole"}); err != nil {
			t.Fatalf("write test:send_whole #%d: %v", i, err)
		}
		_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
		_, raw, err := conn.ReadMessage()
		if err != nil {
			t.Fatalf("read whole frame #%d: %v", i, err)
		}
		if int64(len(raw)) <= ws.MaxBufferedBytes {
			t.Fatalf("expected frame #%d > 1 MiB, got %d bytes", i, len(raw))
		}
		var frame struct {
			Type string `json:"type"`
			Data string `json:"data"`
		}
		if err := json.Unmarshal(raw, &frame); err != nil {
			t.Fatalf("unmarshal whole frame #%d: %v", i, err)
		}
		if frame.Type != "test:whole_payload" || frame.Data != largeBody {
			t.Fatalf("whole frame #%d corrupted: type=%q dataLen=%d want=%d", i, frame.Type, len(frame.Data), len(largeBody))
		}
	}

	// Connection must remain healthy for subsequent incremental traffic.
	if err := conn.WriteJSON(map[string]any{"type": "ping"}); err != nil {
		t.Fatalf("write ping after SendWhole: %v", err)
	}
	if pong := readJSONMap(t, conn); pong["type"] != "pong" {
		t.Fatalf("expected pong after SendWhole, got %v", pong)
	}

	// 2. Normal Send exceeding 1 MiB MUST still evict the client with 1013.
	evictedConn := dialWS(t, srv)
	_ = evictedConn.WriteJSON(map[string]any{"type": "auth", "token": "dev-token"})
	if authOK := readJSONMap(t, evictedConn); authOK["type"] != "auth_ok" {
		t.Fatalf("expected auth_ok, got %v", authOK)
	}
	if err := evictedConn.WriteJSON(map[string]any{"type": "test:send_normal"}); err != nil {
		t.Fatalf("write test:send_normal: %v", err)
	}
	_ = evictedConn.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, _, err := evictedConn.ReadMessage()
	if !websocket.IsCloseError(err, ws.CloseTryAgainLater) {
		t.Fatalf("expected close 1013 for normal Send > 1 MiB, got %v", err)
	}
}

func TestWSSendWholeBoundedMemoryAndSlowClientProtection(t *testing.T) {
	t.Run("byte_ceiling_evicts_stalled_whole_flood", func(t *testing.T) {
		stalledCh := make(chan *ws.Client, 1)
		hub := ws.NewHub(ws.HubOptions{
			MaxBufferedBytes:      ws.MaxBufferedBytes,
			MaxWholeBufferedBytes: ws.MaxWholeBufferedBytes,
			WriteTimeout:          2 * time.Second,
		})
		hub.RegisterCommand("test:capture", false, func(ctx context.Context, client *ws.Client, raw json.RawMessage) (any, error) {
			select {
			case stalledCh <- client:
			default:
			}
			return nil, nil
		})
		srv := httptest.NewServer(hub)
		defer srv.Close()
		defer func() { _ = hub.Close(context.Background()) }()

		healthy := dialWS(t, srv)
		_ = healthy.WriteJSON(map[string]any{"type": "auth", "token": "dev-token"})
		_ = readJSONMap(t, healthy) // auth_ok

		stalled := dialWS(t, srv)
		_ = stalled.WriteJSON(map[string]any{"type": "auth", "token": "dev-token"})
		_ = readJSONMap(t, stalled) // auth_ok
		_ = stalled.WriteJSON(map[string]any{"type": "test:capture"})

		var stalledClient *ws.Client
		select {
		case stalledClient = <-stalledCh:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for stalled client capture")
		}

		// Stop reading on stalled socket and flood 1.5 MiB SendWhole frames until evicted.
		payload := ws.OutboundMessage{
			Type: "term:replay",
			Payload: map[string]any{
				"type": "term:replay",
				"data": strings.Repeat("B", 1536*1024),
			},
		}
		evicted := false
		for range 40 {
			stalledClient.SendWhole(payload)
			if hub.ClientCount() == 1 {
				evicted = true
				break
			}
			time.Sleep(2 * time.Millisecond)
		}
		if !evicted {
			t.Fatalf("expected stalled client to be evicted by MaxWholeBufferedBytes, remaining=%d", hub.ClientCount())
		}

		var saw1013 bool
		for range 64 {
			_ = stalled.SetReadDeadline(time.Now().Add(2 * time.Second))
			_, _, err := stalled.ReadMessage()
			if err != nil {
				if websocket.IsCloseError(err, ws.CloseTryAgainLater) {
					saw1013 = true
				}
				break
			}
		}
		if !saw1013 {
			t.Fatal("expected stalled SendWhole flood client to receive close 1013")
		}

		// Healthy client remains completely unaffected.
		if err := healthy.WriteJSON(map[string]any{"type": "ping"}); err != nil {
			t.Fatalf("healthy ping failed: %v", err)
		}
		if pong := readJSONMap(t, healthy); pong["type"] != "pong" {
			t.Fatalf("expected healthy pong, got %v", pong)
		}
	})

	t.Run("frame_count_ceiling_evicts_stalled_small_whole_flood", func(t *testing.T) {
		stalledCh := make(chan *ws.Client, 1)
		hub := ws.NewHub(ws.HubOptions{
			MaxBufferedBytes:       ws.MaxBufferedBytes,
			MaxWholeBufferedBytes:  64 * 1024 * 1024, // high byte ceiling so frame-count cap triggers first
			MaxWholeBufferedFrames: 8,
			WriteTimeout:           2 * time.Second,
		})
		hub.RegisterCommand("test:capture", false, func(ctx context.Context, client *ws.Client, raw json.RawMessage) (any, error) {
			select {
			case stalledCh <- client:
			default:
			}
			return nil, nil
		})
		srv := httptest.NewServer(hub)
		defer srv.Close()
		defer func() { _ = hub.Close(context.Background()) }()

		stalled := dialWS(t, srv)
		_ = stalled.WriteJSON(map[string]any{"type": "auth", "token": "dev-token"})
		_ = readJSONMap(t, stalled) // auth_ok
		_ = stalled.WriteJSON(map[string]any{"type": "test:capture"})

		var stalledClient *ws.Client
		select {
		case stalledClient = <-stalledCh:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for stalled client capture")
		}

		// Each 256 KiB frame is far below the 64 MiB byte ceiling, so eviction must
		// come from MaxWholeBufferedFrames once the socket stops draining.
		payload := ws.OutboundMessage{
			Type: "term:replay",
			Payload: map[string]any{
				"type": "term:replay",
				"data": strings.Repeat("C", 256*1024),
			},
		}
		evicted := false
		for range 80 {
			stalledClient.SendWhole(payload)
			if hub.ClientCount() == 0 {
				evicted = true
				break
			}
			time.Sleep(2 * time.Millisecond)
		}
		if !evicted {
			t.Fatalf("expected stalled client to be evicted by MaxWholeBufferedFrames, remaining=%d", hub.ClientCount())
		}

		var saw1013 bool
		for range 128 {
			_ = stalled.SetReadDeadline(time.Now().Add(2 * time.Second))
			_, _, err := stalled.ReadMessage()
			if err != nil {
				if websocket.IsCloseError(err, ws.CloseTryAgainLater) {
					saw1013 = true
				}
				break
			}
		}
		if !saw1013 {
			t.Fatal("expected stalled client evicted by frame ceiling to receive close 1013")
		}
	})

	t.Run("single_oversized_whole_frame_evicts_cleanly", func(t *testing.T) {
		hub := ws.NewHub(ws.HubOptions{
			MaxBufferedBytes:      ws.MaxBufferedBytes,
			MaxWholeBufferedBytes: 2 * 1024 * 1024,
		})
		hub.RegisterCommand("test:huge", false, func(ctx context.Context, client *ws.Client, raw json.RawMessage) (any, error) {
			client.SendWhole(ws.OutboundMessage{
				Type: "term:replay",
				Payload: map[string]any{
					"type": "term:replay",
					"data": strings.Repeat("D", 2560*1024), // 2.5 MiB > 2 MiB ceiling
				},
			})
			return nil, nil
		})
		srv := httptest.NewServer(hub)
		defer srv.Close()
		defer func() { _ = hub.Close(context.Background()) }()

		conn := dialWS(t, srv)
		_ = conn.WriteJSON(map[string]any{"type": "auth", "token": "dev-token"})
		_ = readJSONMap(t, conn) // auth_ok
		_ = conn.WriteJSON(map[string]any{"type": "test:huge"})

		_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		_, _, err := conn.ReadMessage()
		if !websocket.IsCloseError(err, ws.CloseTryAgainLater) {
			t.Fatalf("expected close 1013 for single SendWhole exceeding MaxWholeBufferedBytes, got %v", err)
		}
	})
}

func TestWSSendWholeClosedClientAndConcurrentRaceSafety(t *testing.T) {
	clientCh := make(chan *ws.Client, 1)
	hub := ws.NewHub(ws.HubOptions{
		ValidateToken: func(token string, _ ws.ClientMode) (string, bool) {
			return "owner", token == "race-whole-tok"
		},
	})
	hub.RegisterCommand("test:capture", false, func(ctx context.Context, client *ws.Client, raw json.RawMessage) (any, error) {
		select {
		case clientCh <- client:
		default:
		}
		return nil, nil
	})
	srv := httptest.NewServer(hub)
	defer srv.Close()
	defer func() { _ = hub.Close(context.Background()) }()

	conn := dialWS(t, srv)
	_ = conn.WriteJSON(map[string]any{"type": "auth", "token": "race-whole-tok"})
	_ = readJSONMap(t, conn) // auth_ok
	_ = conn.WriteJSON(map[string]any{"type": "test:capture"})

	var client *ws.Client
	select {
	case client = <-clientCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for client capture")
	}

	// Drain socket concurrently until closed so writes make progress during the race.
	drainDone := make(chan struct{})
	go func() {
		defer close(drainDone)
		for {
			_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
			if _, _, err := conn.ReadMessage(); err != nil {
				return
			}
		}
	}()

	wholeMsg := ws.OutboundMessage{
		Type:    "term:replay",
		Payload: map[string]any{"type": "term:replay", "data": strings.Repeat("Z", 64*1024)},
	}
	normalMsg := ws.OutboundMessage{
		Type:    "session:updated",
		Payload: map[string]any{"type": "session:updated", "seq": 1},
	}

	var wg sync.WaitGroup
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 25 {
				client.SendWhole(wholeMsg)
				client.Send(normalMsg)
				hub.Broadcast(normalMsg)
			}
		}()
	}

	time.Sleep(5 * time.Millisecond)
	hub.RevokeToken("race-whole-tok")
	wg.Wait()
	<-drainDone

	// Post-close SendWhole and nil-receiver SendWhole must never panic or block.
	client.SendWhole(wholeMsg)
	var nilClient *ws.Client
	nilClient.SendWhole(wholeMsg)
}
