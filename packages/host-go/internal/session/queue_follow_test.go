package session

import (
	"context"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

type queueClient struct {
	t    *testing.T
	conn *websocket.Conn
}

type queueFrame struct {
	Type      string       `json:"type"`
	SessionID string       `json:"session_id"`
	Queue     []QueueEntry `json:"queue"`
}

func (e *queueEnv) connect() queueClient {
	e.t.Helper()
	srv := httptest.NewServer(e.wsHub)
	e.t.Cleanup(srv.Close)
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		e.t.Fatal(err)
	}
	e.t.Cleanup(func() { _ = conn.Close() })
	_ = conn.SetReadDeadline(time.Now().Add(20 * time.Second))
	c := queueClient{t: e.t, conn: conn}
	c.say(map[string]any{"type": "auth", "token": "dev-token"})
	c.until("auth_ok")
	return c
}

func (c queueClient) say(frame map[string]any) {
	c.t.Helper()
	if err := c.conn.WriteJSON(frame); err != nil {
		c.t.Fatal(err)
	}
}

// until reads to the next frame of this type and returns the queues that came before it.
func (c queueClient) until(frameType string) (queues []queueFrame) {
	c.t.Helper()
	for {
		var f queueFrame
		if err := c.conn.ReadJSON(&f); err != nil {
			c.t.Fatal(err)
		}
		switch f.Type {
		case frameType:
			return queues
		case "queue:updated":
			queues = append(queues, f)
		}
	}
}

// follow opens sessions like the web app does and returns the queues it is told about.
func (c queueClient) follow(primary string, others ...string) []queueFrame {
	c.t.Helper()
	c.say(map[string]any{"type": "events:subscribe", "session_id": primary})
	if len(others) > 0 {
		c.say(map[string]any{"type": "events:subscribe_set", "op": "replace", "session_ids": others})
	}
	c.say(map[string]any{"type": "ping"})
	return c.until("pong")
}

// Nothing changes a queue whose messages were set aside at the start, so the app hears of it only
// when it opens the session.
func TestOpeningASessionShowsItsQueue(t *testing.T) {
	ctx := context.Background()
	e := newQueueEnv(t)
	e.send("hold:first")
	e.send("from yesterday")
	e.send("another one")
	e.age("from yesterday", 24*time.Hour)
	e.age("another one", 23*time.Hour)
	e.restart()

	want := func(got []queueFrame, texts ...string) {
		t.Helper()
		if len(got) != 1 || got[0].SessionID != e.sess.ID || got[0].Queue == nil {
			t.Fatalf("queues = %+v, want one for the session", got)
		}
		var have []string
		for _, entry := range got[0].Queue {
			have = append(have, entry.Text)
			if !strings.Contains(entry.HoldReason, "before the last start") {
				t.Errorf("%q: hold reason %q", entry.Text, entry.HoldReason)
			}
		}
		if !slices.Equal(have, texts) {
			t.Errorf("queue = %q, want %q", have, texts)
		}
	}
	first := e.connect()
	want(first.follow(e.sess.ID), "from yesterday", "another one")
	want(e.connect().follow("unknown", e.sess.ID, "unknown-too"), "from yesterday", "another one")

	// The app may still show a queue that is empty by the time it connects again.
	if _, _, err := e.ClearQueue(ctx, e.sess.ID, nil); err != nil {
		t.Fatal(err)
	}
	want(e.connect().follow(e.sess.ID))

	// A session that never had a queue has nothing to say.
	other, err := e.CreateSession(ctx, CreateSessionInput{WorkspaceID: e.sess.WorkspaceID, AgentID: e.sess.AgentID, Executor: "codex"})
	if err != nil {
		t.Fatal(err)
	}
	if got := e.connect().follow(other.ID); len(got) != 0 {
		t.Errorf("queues of a new session = %+v", got)
	}
}
