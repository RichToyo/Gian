package slackbridge

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/gorilla/websocket"
)

// Keep both ends inside the fake clock, including the WebSocket handshake.
type socketAPI struct{}

func (socketAPI) RoundTrip(*http.Request) (*http.Response, error) {
	return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"ok":true,"url":"ws://bridge.test/socket"}`))}, nil
}

type socketResponse struct {
	*httptest.ResponseRecorder
	conn net.Conn
	rw   *bufio.ReadWriter
}

func (s socketResponse) Hijack() (net.Conn, *bufio.ReadWriter, error) { return s.conn, s.rw, nil }

func runSocket(t *testing.T, ctx context.Context, onEvent func(context.Context, SlackEvent)) (<-chan *websocket.Conn, <-chan error) {
	t.Helper()
	client := NewSlackClient("https://bridge.test", "", "fake", "", &http.Client{Transport: socketAPI{}})
	r := NewSocketModeRunner("test", client, nil, onEvent, nil)
	sockets := make(chan *websocket.Conn)
	r.dialer.Proxy = nil
	r.dialer.NetDialContext = func(context.Context, string, string) (net.Conn, error) {
		local, peer := net.Pipe()
		go func() {
			rw := bufio.NewReadWriter(bufio.NewReader(peer), bufio.NewWriter(peer))
			req, err := http.ReadRequest(rw.Reader)
			if err != nil {
				t.Error(err)
				peer.Close()
				return
			}
			up := websocket.Upgrader{}
			ws, err := up.Upgrade(socketResponse{httptest.NewRecorder(), peer, rw}, req, nil)
			if err != nil {
				t.Error(err)
				peer.Close()
				return
			}
			sockets <- ws
		}()
		return local, nil
	}
	done := make(chan error, 1)
	go func() { done <- r.Run(ctx) }()
	return sockets, done
}

func TestSocketCreateBeforeEdit(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		unblock := make(chan struct{})
		started := make(chan struct{})
		edited, other := false, false
		sockets, done := runSocket(t, ctx, func(_ context.Context, ev SlackEvent) {
			switch {
			case ev.Channel == "C2":
				other = true
			case ev.Subtype == "message_changed":
				edited = true
			default:
				close(started)
				<-unblock
			}
		})
		ws := <-sockets
		defer ws.Close()
		send := func(channel, subtype string) {
			ev, _ := json.Marshal(SlackEvent{Type: "message", Channel: channel, Subtype: subtype})
			body, _ := json.Marshal(EventsAPIWrapper{Event: ev})
			if err := ws.WriteJSON(SocketModeEnvelope{Type: "events_api", Payload: body, EnvelopeID: "frame"}); err != nil {
				t.Fatal(err)
			}
			var ack SocketModeEnvelope
			if err := ws.ReadJSON(&ack); err != nil || ack.EnvelopeID != "frame" {
				t.Fatalf("ack: %v, %v", ack, err)
			}
		}
		send("C1", "")
		<-started
		send("C1", "message_changed")
		send("C2", "")
		synctest.Wait()
		if edited || !other {
			t.Errorf("while create blocked: edit=%t other channel=%t", edited, other)
		}
		close(unblock)
		synctest.Wait()
		if !edited {
			t.Error("edit not drained")
		}
		cancel()
		<-done
	})
}

func TestSocketBackoffAfterHealthyMinute(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		sockets, done := runSocket(t, ctx, nil)
		first := <-sockets
		first.Close()
		second := <-sockets
		time.Sleep(time.Minute)
		start := time.Now()
		second.Close()
		third := <-sockets
		if got := time.Since(start); got != time.Second {
			t.Errorf("reconnect after healthy minute took %s, want 1s", got)
		}
		cancel()
		third.Close()
		<-done
	})
}
