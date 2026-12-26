package ws_test

import (
	"context"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

// Include loopback delivery, not just enqueue time. Drain every connection
// before the next broadcast so a slow-client eviction cannot improve the score.
func BenchmarkWSBroadcast_50Subscribers(b *testing.B) {
	hub := ws.NewHub(ws.HubOptions{})
	srv := httptest.NewServer(hub)
	defer srv.Close()
	defer hub.Close(context.Background())
	var clients [50]*websocket.Conn
	for i := range clients {
		conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
		if err != nil {
			b.Fatal(err)
		}
		defer conn.Close()
		clients[i] = conn
		exchange := func(request any, want string) {
			if err := conn.WriteJSON(request); err != nil {
				b.Fatal(err)
			}
			if err := conn.SetReadDeadline(time.Now().Add(10 * time.Second)); err != nil {
				b.Fatal(err)
			}
			var ack struct{ Type string }
			if err := conn.ReadJSON(&ack); err != nil || ack.Type != want {
				b.Fatalf("expected %s, got %q: %v", want, ack.Type, err)
			}
		}
		exchange(map[string]string{"type": "auth", "token": "bench"}, "auth_ok")
		exchange(map[string]any{"type": "events:subscribe_set", "op": "replace", "session_ids": []string{"build"}}, "events:subscribed")
	}
	body := strings.Repeat("build log line\n", 64)
	msg := ws.OutboundMessage{Type: "event", SessionID: "build", Payload: map[string]string{
		"type": "event", "session_id": "build", "text": body,
	}}
	for b.Loop() {
		hub.Broadcast(msg)
		deadline := time.Now().Add(10 * time.Second)
		for _, conn := range clients {
			if err := conn.SetReadDeadline(deadline); err != nil {
				b.Fatal(err)
			}
			kind, raw, err := conn.ReadMessage()
			if err != nil || kind != websocket.TextMessage || len(raw) < len(body) {
				b.Fatalf("unexpected broadcast: %d bytes, %v", len(raw), err)
			}
		}
	}
}
