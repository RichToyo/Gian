package session

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/httpapi"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

// reliabilitySteer extends the subprocess stand-in with gates and structured
// errors. The gate delays only its ACK: the agent can still read interrupt RPCs.
func reliabilitySteer(p proxy.TurnSteerParams, id string, reply func(string, any), fail func(proxy.DomainCode), end func()) bool {
	if len(p.Input) == 0 || !strings.HasPrefix(p.Input[0].Text, "reliability:") {
		return false
	}
	text := p.Input[0].Text
	gate := os.Getenv("GIAN_TEST_RELIABILITY_GATE")
	if gate != "" {
		f, _ := os.OpenFile(gate+".received", os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
		if f != nil {
			fmt.Fprintln(f, text)
			_ = f.Close()
		}
	}
	switch {
	case text == "reliability:gate":
		go func() {
			for {
				if _, err := os.Stat(gate + ".release"); err == nil {
					break
				}
				time.Sleep(time.Millisecond)
			}
			reply(id, proxy.TurnAcceptedResult{Accepted: true, TurnID: p.TurnID})
		}()
	case text == "reliability:silent":
	case strings.HasPrefix(text, "reliability:error:"):
		fail(proxy.DomainCode(strings.TrimPrefix(text, "reliability:error:")))
	case strings.HasPrefix(text, "reliability:ended:"):
		if strings.HasSuffix(text, ":before") {
			end()
		}
		fail(proxy.DomainTurnNotFound)
		if strings.HasSuffix(text, ":after") {
			end()
		}
	case text == "reliability:busy-after-end":
		end()
		fail(proxy.DomainSessionBusy)
	default:
		fail(proxy.DomainInternal)
	}
	return true
}

func reliabilityEnv(t *testing.T, extra ...map[string]string) (*queueEnv, string) {
	t.Helper()
	m, db, _, _, _ := newTestSessionEnv(t, "session.replay,session.fork,session.fork.atTurn")
	m.queue.mu.Lock()
	m.queue.off = true
	m.queue.mu.Unlock()
	gate := filepath.Join(t.TempDir(), "steer")
	t.Cleanup(func() { _ = os.WriteFile(gate+".release", nil, 0600) })
	spawn := m.proxySpawner
	m.proxySpawner = func(ctx context.Context, s storage.Session, cwd string) (proxy.SpawnSpec, error) {
		spec, err := spawn(ctx, s, cwd)
		spec.EnvOptions.ExtraOverrides["GIAN_TEST_RELIABILITY_GATE"] = gate
		for _, env := range extra {
			for k, v := range env {
				spec.EnvOptions.ExtraOverrides[k] = v
			}
		}
		return spec, err
	}
	m.wsHub = ws.NewHub(ws.HubOptions{PingInterval: 20 * time.Millisecond, PongWait: 300 * time.Millisecond})
	m.RegisterWSCommands(m.wsHub)
	t.Cleanup(func() {
		_ = os.WriteFile(gate+".release", nil, 0600)
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if err := m.wsHub.Close(ctx); err != nil {
			t.Error(err)
		}
	})
	w, err := db.Workspaces().Create(t.Context(), storage.Workspace{Name: "Reliability", Path: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	s, err := m.CreateSession(t.Context(), CreateSessionInput{WorkspaceID: &w.ID, Executor: "codex"})
	if err != nil {
		t.Fatal(err)
	}
	return &queueEnv{Manager: m, db: db, sess: s, t: t}, gate
}

func waitSteer(t *testing.T, gate string) {
	t.Helper()
	waitUntil(t, 3*time.Second, func() bool { _, err := os.Stat(gate + ".received"); return err == nil }, "stand-in received steer")
}

func readOperation(t *testing.T, c queueClient, requestID string) map[string]any {
	t.Helper()
	for {
		var frame map[string]any
		if err := c.conn.ReadJSON(&frame); err != nil {
			t.Fatal(err)
		}
		if frame["type"] == "operation:result" && frame["request_id"] == requestID {
			return frame
		}
	}
}

func TestSteerDisconnectPersistsAndBroadcasts(t *testing.T) {
	e, gate := reliabilityEnv(t)
	e.send("hold:through-steer")
	observer := e.connect()
	observer.follow(e.sess.ID)
	sender := e.connect()
	sender.say(map[string]any{"type": "message:steer", "request_id": "steer", "session_id": e.sess.ID, "send_id": "disconnect", "text": "reliability:gate"})
	waitSteer(t, gate)
	_ = sender.conn.Close()
	waitUntil(t, time.Second, func() bool { return e.wsHub.ConnectionCount() == 1 }, "disconnected reader released")
	if err := os.WriteFile(gate+".release", nil, 0600); err != nil {
		t.Fatal(err)
	}
	for {
		frame := observer.readFrame("event", "")
		data, _ := frame["data"].(map[string]any)
		if data["send_id"] == "disconnect" {
			break
		}
	}
	var count int
	if err := e.db.Reader().QueryRow(`SELECT COUNT(*) FROM events WHERE session_id=? AND type='user.steer' AND json_extract(data,'$.send_id')='disconnect'`, e.sess.ID).Scan(&count); err != nil || count != 1 {
		t.Fatalf("persisted %d events: %v", count, err)
	}
	waitUntil(t, time.Second, func() bool {
		s, _ := e.GetSendStatus(t.Context(), e.sess.ID, "disconnect")
		return s.Status == "delivered"
	}, "accepted steer status")
}

func TestSteerDoesNotBlockStopOrHeartbeats(t *testing.T) {
	e, gate := reliabilityEnv(t)
	e.send("hold:through-steer")
	c := e.connect()
	c.say(map[string]any{"type": "message:steer", "request_id": "steer", "session_id": e.sess.ID, "text": "reliability:gate"})
	waitSteer(t, gate)
	// This edit needs the session lock held by steer. It must not strand
	// Stop behind it in the socket reader.
	c.say(map[string]any{"type": "queue:add", "request_id": "queued-edit", "session_id": e.sess.ID, "text": "edit behind steer"})
	c.say(map[string]any{"type": "ping"})
	c.until("pong")
	start := time.Now()
	_ = c.conn.SetReadDeadline(time.Now().Add(750 * time.Millisecond))
	c.say(map[string]any{"type": "session:stop", "request_id": "stop", "session_id": e.sess.ID})
	if frame := readOperation(t, c, "stop"); frame["ok"] != true {
		t.Fatalf("stop failed: %v", frame)
	}
	if elapsed := time.Since(start); elapsed > 500*time.Millisecond {
		t.Fatalf("stop took %s with steer still blocked", elapsed)
	}
	// Stay connected beyond the server's pong deadline while the ACK is gated.
	until := time.Now().Add(350 * time.Millisecond)
	for time.Now().Before(until) {
		c.say(map[string]any{"type": "ping"})
		c.until("pong")
	}
	if err := os.WriteFile(gate+".release", nil, 0600); err != nil {
		t.Fatal(err)
	}
	if frame := readOperation(t, c, "steer"); frame["ok"] != true {
		t.Fatalf("steer failed: %v", frame)
	}
}

func TestSendNowAmbiguityHoldsWithoutReplay(t *testing.T) {
	for _, code := range []string{"RUNTIME_UNAVAILABLE", "CANCELLED", "RUNTIME_ERROR", "INTERNAL", "timeout"} {
		t.Run(code, func(t *testing.T) {
			e, gate := reliabilityEnv(t)
			first := e.send("hold:through-steer")
			text := "reliability:error:" + code
			if code == "timeout" {
				text = "reliability:silent"
			}
			if _, _, _, err := e.addQueueWithSendID(t.Context(), e.sess.ID, text, nil, nil, nil, "", "uncertain"); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 80*time.Millisecond)
			defer cancel()
			if _, _, _, err := e.SendQueueNow(ctx, e.sess.ID, nil); err == nil || isDefinitePreAckError(err) {
				t.Fatalf("expected ambiguous failure: %v", err)
			}
			entries, _, err := e.ListQueue(t.Context(), e.sess.ID)
			if err != nil || len(entries) != 1 || entries[0].HoldReason == "" || entries[0].SendID != "uncertain" {
				t.Fatalf("queue was not held: %+v %v", entries, err)
			}
			status, err := e.GetSendStatus(t.Context(), e.sess.ID, "uncertain")
			if err != nil || status.Status != "ambiguous" || !status.Held {
				t.Fatalf("wrong status: %+v %v", status, err)
			}
			if err := e.finishTurnTransaction(t.Context(), e.sess.ID, first.TurnID, "completed", "completed", ""); err != nil {
				t.Fatal(err)
			}
			if more, _ := e.startNextQueued(t.Context(), e.sess.ID); more {
				t.Fatal("held entry restarted")
			}
			next := e.send("hold:next")
			if err := e.finishTurnTransaction(t.Context(), e.sess.ID, next.TurnID, "completed", "completed", ""); err != nil {
				t.Fatal(err)
			}
			_, _ = e.startNextQueued(t.Context(), e.sess.ID)
			raw, err := os.ReadFile(gate + ".received")
			if err != nil || strings.Count(string(raw), "reliability:") != 1 {
				t.Fatalf("duplicate delivery: %q %v", raw, err)
			}
			entries, _, _ = e.ListQueue(t.Context(), e.sess.ID)
			if len(entries) != 1 || entries[0].HoldReason == "" {
				t.Fatal("next turn released held entry")
			}
		})
	}
}

func TestConnectorCodesReachWSAndHTTP(t *testing.T) {
	for _, code := range []proxy.DomainCode{proxy.DomainSessionBusy, proxy.DomainTurnNotFound} {
		t.Run(string(code), func(t *testing.T) {
			err := fmt.Errorf("connector failed: %w", &proxy.RPCError{Code: proxy.RPCDomainError, Message: "Input was refused.", Data: &proxy.RPCErrorData{DomainCode: code}})
			e, _ := reliabilityEnv(t)
			e.wsHub.RegisterCommand("test:connector", true, func(context.Context, *ws.Client, json.RawMessage) (any, error) { return nil, mapWSError(err) })
			c := e.connect()
			c.say(map[string]any{"type": "test:connector", "request_id": "code"})
			frame := readOperation(t, c, "code")
			opErr := frame["error"].(map[string]any)
			if opErr["code"] != string(code) || !strings.Contains(opErr["message"].(string), "Input was refused.") {
				t.Fatalf("wrong WS code/message: %v", frame)
			}
			rec := httptest.NewRecorder()
			writeDomainError(rec, err)
			var body map[string]string
			_ = json.Unmarshal(rec.Body.Bytes(), &body)
			if rec.Code != http.StatusConflict || body["code"] != string(code) || !strings.Contains(body["error"], "Input was refused.") {
				t.Fatalf("wrong HTTP code/message: %d %s", rec.Code, rec.Body.String())
			}
		})
	}
}

func TestTurnNotFoundAlwaysQueuesAcrossNotificationOrder(t *testing.T) {
	for _, mode := range []string{"before", "after", "not-yet"} {
		for _, queued := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/queue=%t", mode, queued), func(t *testing.T) {
				e, _ := reliabilityEnv(t)
				e.send("hold:through-steer")
				text := "reliability:ended:" + mode
				var err error
				if queued {
					_, _, _, err = e.addQueueWithSendID(t.Context(), e.sess.ID, text, nil, nil, nil, "", "ended")
					if err != nil {
						t.Fatal(err)
					}
					var result string
					result, _, _, err = e.SendQueueNow(t.Context(), e.sess.ID, nil)
					if result != "queued" {
						t.Fatalf("got %q", result)
					}
				} else {
					var receipt DeliveryReceipt
					receipt, err = e.SendMessage(t.Context(), SendMessageInput{SessionID: e.sess.ID, SendID: "ended", Text: text, Busy: "steer"})
					if receipt.State != "queued" {
						t.Fatalf("got %+v", receipt)
					}
				}
				if err != nil {
					t.Fatal(err)
				}
				status, statusErr := e.GetSendStatus(t.Context(), e.sess.ID, "ended")
				if statusErr != nil || status.Status != "queued" || status.Held {
					t.Fatalf("turn-ended status: %+v %v", status, statusErr)
				}
				entries, _, err := e.ListQueue(t.Context(), e.sess.ID)
				if err != nil || len(entries) != 1 || entries[0].SendID != "ended" {
					t.Fatalf("wrong next turn queue: %+v %v", entries, err)
				}
				var n int
				_ = e.db.Reader().QueryRow(`SELECT COUNT(*) FROM events WHERE session_id=? AND type='user.steer'`, e.sess.ID).Scan(&n)
				if n != 0 {
					t.Fatal("rejected input recorded as steer")
				}
			})
		}
	}
}

func TestSessionBusyDoesNotBecomeQueuedWhenTurnEnds(t *testing.T) {
	e, _ := reliabilityEnv(t)
	e.send("hold:through-steer")
	_, err := e.SendMessage(t.Context(), SendMessageInput{SessionID: e.sess.ID, Text: "reliability:busy-after-end", Busy: "steer"})
	if connectorErrorCode(err) != "SESSION_BUSY" {
		t.Fatalf("expected stable rejection: %v", err)
	}
	entries, _, err := e.ListQueue(t.Context(), e.sess.ID)
	if err != nil || len(entries) != 0 {
		t.Fatalf("rejection became queued: %+v %v", entries, err)
	}
}

func TestPreAckClassifierRequiresProof(t *testing.T) {
	for _, err := range []error{context.Canceled, context.DeadlineExceeded, errors.New("transport closed"), &proxy.RPCError{Code: proxy.RPCInternalError}, &proxy.RPCError{Code: proxy.RPCDomainError, Data: &proxy.RPCErrorData{DomainCode: proxy.DomainRuntimeUnavailable}}, &proxy.RPCError{Code: proxy.RPCDomainError, Data: &proxy.RPCErrorData{DomainCode: proxy.DomainCancelled}}} {
		if isDefinitePreAckError(err) {
			t.Errorf("uncertain failure classified pre-ack: %v", err)
		}
	}
	for _, err := range []error{fmt.Errorf("%w: %w", proxy.ErrPreDispatch, context.DeadlineExceeded), ErrSessionBusy, &proxy.RPCError{Code: proxy.RPCInvalidParams}} {
		if !isDefinitePreAckError(err) {
			t.Errorf("explicit pre-dispatch rejection not recognized: %v", err)
		}
	}
}

func TestSendStatusContractAndRetention(t *testing.T) {
	e, _ := reliabilityEnv(t)
	first := e.send("hold:through-steer")
	rec, err := e.SendMessage(t.Context(), SendMessageInput{SessionID: e.sess.ID, SendID: "queued", Text: "queued words"})
	if err != nil {
		t.Fatal(err)
	}
	entries, _, _ := e.ListQueue(t.Context(), e.sess.ID)
	raw, _ := json.Marshal(entries)
	if !strings.Contains(string(raw), `"send_id":"queued"`) {
		t.Fatalf("send_id absent: %s", raw)
	}
	check := func(id, want string) SendStatus {
		t.Helper()
		s, err := e.GetSendStatus(t.Context(), e.sess.ID, id)
		if err != nil || s.Status != want {
			t.Fatalf("%s status %+v %v, want %s", id, s, err, want)
		}
		return s
	}
	check("queued", "queued")
	e.holdQueueEntry(t.Context(), e.sess.ID, rec.QueueID, "Wait for the owner.")
	check("queued", "held")
	if _, _, err := e.RemoveQueue(t.Context(), e.sess.ID, rec.QueueID, nil); err != nil {
		t.Fatal(err)
	}
	check("queued", "unknown")
	_, err = e.SendMessage(t.Context(), SendMessageInput{SessionID: e.sess.ID, SendID: "rejected", Text: "reliability:error:SESSION_BUSY", Busy: "steer"})
	if err == nil {
		t.Fatal("expected rejection")
	}
	check("rejected", "rejected")
	_, err = e.SendMessage(t.Context(), SendMessageInput{SessionID: e.sess.ID, SendID: "delivered", Text: "accepted", Busy: "steer"})
	if err != nil {
		t.Fatal(err)
	}
	check("delivered", "delivered")
	check("missing", "unknown")
	if err := e.finishTurnTransaction(t.Context(), e.sess.ID, first.TurnID, "completed", "completed", ""); err != nil {
		t.Fatal(err)
	}
	api := httpapi.NewHandler(httpapi.ServerDeps{Config: config.Config{AuthRequired: true}, RegisterSessionRoutes: e.RegisterRoutes, ValidateToken: func(token string) (string, bool) { return "owner", token == "valid" }})
	defer api.Close()
	path := "/api/sessions/" + e.sess.ID + "/sends/delivered"
	for _, token := range []string{"", "invalid", "valid"} {
		req := httptest.NewRequest("GET", path, nil)
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		w := httptest.NewRecorder()
		api.ServeHTTP(w, req)
		want := 401
		if token == "valid" {
			want = 200
		}
		if w.Code != want || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("auth %q: %d %v", token, w.Code, w.Header())
		}
		if token == "valid" && (strings.Contains(w.Body.String(), "accepted") || strings.Contains(w.Body.String(), "queued words")) {
			t.Fatal("status leaked message text")
		}
	}
	// Read-only queries leave all delivery tables untouched.
	var before, after int
	_ = e.db.Reader().QueryRow(`SELECT total_changes()`).Scan(&before)
	_ = check("delivered", "delivered")
	_ = e.db.Reader().QueryRow(`SELECT total_changes()`).Scan(&after)
	if before != after {
		t.Fatal("status query wrote to the database")
	}
	for i := 0; i < sendStatusLimit+10; i++ {
		done := e.sends.begin(SendMessageInput{SessionID: e.sess.ID, SendID: fmt.Sprint("retained-", i)})
		done(DeliveryReceipt{State: "started"}, nil)
	}
	e.sends.mu.Lock()
	if len(e.sends.records) > sendStatusLimit {
		t.Error("unbounded tracker")
	}
	old := sendKey{e.sess.ID, "expired"}
	e.sends.records[old] = sendRecord{status: SendStatus{Status: "delivered"}, at: time.Now().Add(-sendStatusTTL)}
	e.sends.mu.Unlock()
	check("expired", "unknown")
}

func TestInteractionRuntimeErrorsKeepResponseIdentity(t *testing.T) {
	for _, code := range []string{"RUNTIME_UNAVAILABLE", "CANCELLED", "CONFLICT"} {
		t.Run(code, func(t *testing.T) {
			marker := filepath.Join(t.TempDir(), "reject")
			e, _ := reliabilityEnv(t, map[string]string{"GIAN_TEST_REJECT_INTERACTION_FILE": marker, "GIAN_TEST_REJECT_INTERACTION_CODE": code})
			e.send("ask-owner")
			waitUntil(t, time.Second, func() bool {
				i, err := e.GetInteraction(t.Context(), "ask-1")
				return err == nil && i.Status == "pending"
			}, "pending interaction")
			if err := os.WriteFile(marker, nil, 0600); err != nil {
				t.Fatal(err)
			}
			_, err := e.RespondInteraction(t.Context(), RespondInteractionInput{SessionID: e.sess.ID, InteractionID: "ask-1", Decision: "allow_once", NativeOptionID: "submit", Answers: map[string]any{"file": "guide.txt"}})
			if connectorErrorCode(err) != code {
				t.Fatalf("wrong connector error: %v", err)
			}
			inter, err := e.GetInteraction(t.Context(), "ask-1")
			if err != nil {
				t.Fatal(err)
			}
			var count int
			if err := e.db.Reader().QueryRow(`SELECT COUNT(*) FROM proxy_interaction_responses WHERE interaction_id='ask-1'`).Scan(&count); err != nil {
				t.Fatal(err)
			}
			if code == "CONFLICT" {
				if inter.Status != "pending" || count != 0 {
					t.Fatalf("definite refusal retained response: %s %d", inter.Status, count)
				}
			} else if inter.Status != "resolving" || count != 1 {
				t.Fatalf("ambiguous response became replayable: %s %d", inter.Status, count)
			}
		})
	}
}

func TestSteerShutdownCancelsAndJoinsActiveSend(t *testing.T) {
	e, gate := reliabilityEnv(t)
	e.send("hold:through-steer")
	done := make(chan error, 1)
	go func() {
		_, err := e.SendMessage(context.Background(), SendMessageInput{SessionID: e.sess.ID, Text: "reliability:silent", Busy: "steer"})
		done <- err
	}()
	waitSteer(t, gate)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := e.Close(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("silent steer succeeded")
		}
	case <-time.After(time.Second):
		t.Fatal("Host close left an active send running")
	}
}
