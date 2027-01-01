package ws

import (
	"context"
	"encoding/json"
	"net"
	"net/http/httptest"
	"runtime"
	"strings"
	"testing"
	"time"
	"weak"

	"github.com/gorilla/websocket"
)

// Keep readLoop in a command until its connection context is canceled.
func activeCommand(t *testing.T) (*Client, *websocket.Conn, context.Context) {
	t.Helper()
	h := NewHub(HubOptions{})
	entered := make(chan struct{})
	var c *Client
	var ctx context.Context
	h.RegisterCommand("hold", false, func(cmdCtx context.Context, client *Client, _ json.RawMessage) (any, error) {
		c, ctx = client, cmdCtx
		close(entered)
		<-cmdCtx.Done()
		return nil, nil
	})
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	t.Cleanup(func() { _ = h.Close(context.Background()) })
	peer, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = peer.Close() })
	_ = peer.SetReadDeadline(time.Now().Add(5 * time.Second))
	if err := peer.WriteJSON(map[string]string{"type": "auth", "token": "test"}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := peer.ReadMessage(); err != nil {
		t.Fatal(err)
	}
	if err := peer.WriteJSON(map[string]string{"type": "hold"}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-entered:
		return c, peer, ctx
	case <-time.After(3 * time.Second):
		t.Fatal("command did not start")
		return nil, nil, nil
	}
}

func TestWriterFailureCancelsCommand(t *testing.T) {
	c, _, ctx := activeCommand(t)
	_ = c.conn.Close()
	c.Send(OutboundMessage{Type: "pong", Payload: PongMessage{Type: "pong"}})
	select {
	case <-c.writeDone:
	case <-time.After(3 * time.Second):
		t.Fatal("writer did not exit")
	}
	if ctx.Err() == nil {
		t.Fatal("writer exited but command is still waiting for cancellation")
	}
	select {
	case <-c.done:
	case <-time.After(3 * time.Second):
		t.Fatal("reader did not exit")
	}
}

func TestCloseDeadlineInterruptsStalledWriter(t *testing.T) {
	c, peer, _ := activeCommand(t)
	if err := c.conn.UnderlyingConn().(*net.TCPConn).SetWriteBuffer(4096); err != nil {
		t.Fatal(err)
	}
	c.enqueue(make([]byte, 8<<20), frameClassInitial)
	// Read just the frame header. The peer never drains the body.
	if _, _, err := peer.NextReader(); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	_ = c.hub.Close(ctx)
	select {
	case <-c.done:
	case <-time.After(time.Second):
		t.Fatal("expired shutdown left a stalled writer and reader running")
	}
}

func TestWriterReleasesDrainedSnapshot(t *testing.T) {
	c, peer, _ := activeCommand(t)
	snapshot := make([]byte, 2<<20)
	ref := weak.Make(&snapshot[0])
	c.enqueue(snapshot, frameClassInitial)
	snapshot = nil
	if _, _, err := peer.ReadMessage(); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(time.Second)
	for {
		runtime.GC()
		if ref.Value() == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("idle client still retains the drained initial snapshot")
		}
		time.Sleep(10 * time.Millisecond)
	}
	runtime.KeepAlive(c)
}
