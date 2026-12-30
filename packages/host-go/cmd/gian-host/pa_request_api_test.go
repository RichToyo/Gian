package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/httpapi"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pafront"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest"
)

const requestOrigin = "http://127.0.0.1:8990"

type requestAPI struct {
	t       *testing.T
	handler http.Handler
}

func newRequestAPI(h *imHost) requestAPI {
	h.m45.bindHost, h.m45.expectedOr = "127.0.0.1", requestOrigin
	server := httpapi.NewHandler(httpapi.ServerDeps{
		Config: config.Config{DesktopToken: "desktop", AuthRequired: true},
		Store:  h.db, Bus: h.bus, ExpectedOrigin: requestOrigin,
		ValidateToken:    func(token string) (string, bool) { return "owner", token == "session" },
		RegisterIMRoutes: h.m45.RegisterIMRoutes, RegisterExtraRoutes: h.m45.RegisterExtraRoutes,
	})
	h.Cleanup(func() { _ = server.Close() })
	return requestAPI{h.T, server}
}

func (a requestAPI) call(method, path, body string, edit ...func(*http.Request)) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, requestOrigin+path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", requestOrigin)
	req.Header.Set("X-Gian-Desktop-Token", "desktop")
	req.Header.Set("Authorization", "Bearer session")
	for _, fn := range edit {
		fn(req)
	}
	rec := httptest.NewRecorder()
	a.handler.ServeHTTP(rec, req)
	return rec
}

func (a requestAPI) expect(method, path, body string, want int) string {
	a.t.Helper()
	rec := a.call(method, path, body)
	if rec.Code != want {
		a.t.Fatalf("%s %s %s: %d, want %d: %s", method, path, body, rec.Code, want, rec.Body.String())
	}
	return rec.Body.String()
}

func TestPARequestAPIConcurrentRetry(t *testing.T) {
	h := newRequestHost(t)
	bot, conv := h.assistant("Ada")
	api := newRequestAPI(h)
	m := h.say(conv, "q-fails", "")
	r := h.becomes(bot, m, parequest.Failed, parequest.TurnFailed)
	path := "/api/im/requests/" + r.ID + "/retry"
	const body = `{"epoch":1}`
	for _, tc := range []struct {
		change func(*http.Request)
		want   int
	}{
		{func(req *http.Request) { req.Header.Del("X-Gian-Desktop-Token") }, 401},
		{func(req *http.Request) { req.Header.Del("Authorization") }, 401},
		{func(req *http.Request) { req.Header.Set("Origin", "https://example.org") }, 403},
		{func(req *http.Request) { req.Header.Del("Origin") }, 403},
		{func(req *http.Request) { req.Header.Add("Origin", "https://example.org") }, 403},
		{func(req *http.Request) { req.Host = "example.org" }, 403},
	} {
		if rec := api.call("POST", path, body, tc.change); rec.Code != tc.want || rec.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("boundary: %d, want %d, %v", rec.Code, tc.want, rec.Header())
		}
	}
	for _, invalid := range []string{"", "{}", `{"epoch":0}`, `{"epoch":"1"}`, body + body, `{"epoch":1,"bot_id":"spoof"}`} {
		api.expect("POST", path, invalid, 400)
	}
	api.expect("POST", "/api/im/requests/missing/retry", body, 404)
	h.exec("UPDATE pa_requests SET sender='other' WHERE id=?", r.ID)
	api.expect("POST", path, body, 404)
	api.expect("POST", strings.Replace(path, "/im/", "/pa/", 1), body, 404)
	list := "/api/im/conversations/" + conv + "/requests"
	if got := api.expect("GET", list, "", 200); strings.Contains(got, r.ID) {
		t.Fatal("foreign request in list")
	}
	h.exec("UPDATE pa_requests SET sender='owner' WHERE id=?", r.ID)
	var page struct {
		Requests []map[string]any `json:"requests"`
	}
	got := api.expect("GET", list+"?limit=1&root_id=", "", 200)
	if json.Unmarshal([]byte(got), &page) != nil || len(page.Requests) != 1 {
		t.Fatal(got)
	}
	row := page.Requests[0]
	for key, want := range map[string]any{"id": r.ID, "message_id": m.ID, "state": "failed", "retryable": true, "epoch": float64(1), "ack_state": "skipped"} {
		if row[key] != want {
			t.Errorf("%s: %s", key, got)
		}
	}
	if _, err := time.Parse(time.RFC3339Nano, fmt.Sprint(row["updated_at"])); err != nil || row["error_summary"] == nil || row["error_summary"] == "" || strings.Contains(got, "q-fails") || strings.Contains(got, "agent broke down") {
		t.Fatal(got)
	}
	for _, url := range []string{list + "?root_id=elsewhere", "/api/im/conversations/other/requests"} {
		if got := api.expect("GET", url, "", 200); !strings.Contains(got, `"requests":[]`) {
			t.Fatal(got)
		}
	}
	api.expect("GET", list+"?limit=-1", "", 400)

	// The stub fails the retry too. Even a click arriving after that failure
	// cannot issue another turn with the already consumed epoch.
	start, results := make(chan struct{}), make(chan *httptest.ResponseRecorder, 10)
	for range 10 {
		go func() { <-start; results <- api.call("POST", path, body) }()
	}
	close(start)
	counts := map[int]int{}
	for range 10 {
		rec := <-results
		counts[rec.Code]++
		if rec.Code == 200 && !strings.Contains(rec.Body.String(), `"epoch":2`) {
			t.Error(rec.Body.String())
		}
	}
	if counts[200] != 1 || counts[409] != 9 {
		t.Fatal(counts)
	}
	h.eventually("the second failure", func() bool { r := h.request(bot, m); return r.State == parequest.Failed && r.Epoch == 2 })
	api.expect("POST", path, body, 409)
	h.nothingMore("turn q-fails", "turn q-fails")
}

func TestPARequestAPIInterrupted(t *testing.T) {
	h := newRequestHost(t)
	bot, conv := h.assistant("Ada")
	m := h.say(conv, "q-hold", "")
	h.agentGets("turn q-hold")
	r := h.becomes(bot, m, parequest.Running, "")
	path := "/api/im/requests/" + r.ID + "/retry"
	newRequestAPI(h).expect("POST", path, `{"epoch":1}`, 409)
	h.crash()
	h.start()
	h.becomes(bot, m, parequest.Failed, parequest.TurnFailed)
	api := newRequestAPI(h)
	api.expect("POST", path, `{"epoch":1}`, 200)
	h.agentGets("turn q-hold", "turn q-hold")
	h.release()
	h.becomes(bot, m, parequest.Done, "")
	api.expect("POST", path, `{"epoch":2}`, 409)
	h.nothingMore("turn q-hold", "turn q-hold")
}

func TestPARequestAPIModes(t *testing.T) {
	h := newRequestHost(t)
	bot, _ := h.assistant("Ada")
	api := newRequestAPI(h)
	const global = "/api/pa/settings"
	path := "/api/pa/bots/" + bot.ID
	check := func(mode string) {
		t.Helper()
		got := api.expect("GET", path, "", 200)
		if !strings.Contains(got, `"pa_front_mode":"`+mode+`"`) || !strings.Contains(got, `"front":{"mode":"`+mode+`"`) {
			t.Fatal(got)
		}
		run := h.m45.imFlow.(*imRequestFlow).front.bind(t.Context(), bot.ID)
		if (run != nil) != (mode == "ack") {
			t.Fatalf("admission disagrees with %s", mode)
		}
	}
	check("off")
	api.expect("PUT", global, `{"workerStallMinutes":77}`, 200)
	api.expect("PUT", global, `{"pa_front_mode":"ack"}`, 200)
	check("ack")
	for _, mode := range []string{`"answer"`, `"ACK"`, `"invalid"`, `"garbage"`, `""`, `" off"`, `null`, `7`, `false`, `{}`, `[]`} {
		body := `{"pa_front_mode":` + mode + `}`
		api.expect("PUT", global, body, 400)
		api.expect("POST", "/api/pa/bots", `{"name":"Invalid","pa_front_mode":`+mode+`}`, 400)
		api.expect("POST", "/api/pa/bots", `{"name":"Invalid","front":{"mode":`+mode+`}}`, 400)
		if mode != `null` && mode != `""` {
			api.expect("PATCH", path, body, 400)
			api.expect("PATCH", path, `{"front":{"mode":`+mode+`}}`, 400)
		}
	}
	api.expect("PUT", global, `{"pa_front_mode":"off","quickReplies":true}`, 400)
	for _, invalid := range []string{
		`{"pa_front_mode":"ack","front":{"mode":"off"}}`,
		`{"pa_front_mode":null,"front":{"mode":"off"}}`,
		`{"pa_front_mode":"ack","front":{"mode":""}}`,
		`{"front":null}`, `{"front":false}`, `{"front":{"unknown":null}}`,
	} {
		api.expect("PATCH", path, invalid, 400)
	}
	api.expect("PATCH", path, `{"front":{"mode":"ack","agentId":"other"}}`, 409)
	api.expect("PATCH", path, `{"front":{"mode":"ack","model":"missing"}}`, 409)
	check("ack")
	api.expect("PUT", global, `{"quickReplies":false}`, 200)
	check("off")
	api.expect("PATCH", path, `{"front":{"mode":"ack","agentId":"agent-1","model":"m-1","effort":"medium"}}`, 200)
	check("ack")
	api.expect("PATCH", path, `{"pa_front_mode":"off"}`, 200)
	api.expect("PUT", global, `{"pa_front_mode":"ack"}`, 200)
	check("off")
	if got := api.expect("GET", global, "", 200); !strings.Contains(got, `"workerStallMinutes":77`) || !strings.Contains(got, `"quickReplies":true`) {
		t.Fatal(got)
	}
	api.expect("PATCH", path, `{"pa_front_mode":"ack"}`, 200)
	check("ack")
}

func TestPARequestAPIClearOverride(t *testing.T) {
	h := newRequestHost(t)
	bot, _ := h.assistant("Ada")
	api := newRequestAPI(h)
	const global = "/api/pa/settings"
	for _, prefix := range []string{"/api/pa/bots/", "/api/bots/"} {
		path := prefix + bot.ID
		check := func(body, mode string, override bool) {
			t.Helper()
			method := "GET"
			if body != "" {
				method = "PATCH"
			}
			got := api.expect(method, path, body, 200)
			var reply struct {
				Bot struct {
					Mode  string `json:"pa_front_mode"`
					Front struct {
						Mode     string `json:"mode"`
						Override *bool  `json:"override"`
					} `json:"front"`
				} `json:"bot"`
			}
			if json.Unmarshal([]byte(got), &reply) != nil || reply.Bot.Mode != mode || reply.Bot.Front.Mode != mode ||
				reply.Bot.Front.Override == nil || *reply.Bot.Front.Override != override {
				t.Fatalf("%s %s %s: want %s override=%v, got %s", method, path, body, mode, override, got)
			}
		}
		check("", "off", false)
		for _, clear := range []string{
			`{"pa_front_mode":null}`, `{"pa_front_mode":""}`,
			`{"front":{"mode":null}}`, `{"front":{"mode":""}}`,
			`{"pa_front_mode":null,"front":{"mode":""}}`,
		} {
			check(`{"front":{"mode":"ack","model":"m-1","effort":"medium"}}`, "ack", true)
			check(`{"name":"Ada Updated"}`, "ack", true)
			check(`{"front":{"agentId":"agent-1"}}`, "ack", true)
			check("", "ack", true)
			check(clear, "off", false)
			check("", "off", false)
			api.expect("PUT", global, `{"pa_front_mode":"ack"}`, 200)
			check("", "ack", false)
			api.expect("PUT", global, `{"pa_front_mode":"off"}`, 200)
			check("", "off", false)
			check(`{"pa_front_mode":"off"}`, "off", true)
			api.expect("PUT", global, `{"pa_front_mode":"ack"}`, 200)
			check("", "off", true)
			check(clear, "ack", false)
			check("", "ack", false)
			api.expect("PUT", global, `{"pa_front_mode":"off"}`, 200)
			check("", "off", false)
		}
		if b, err := h.m45.PA.GetBot(t.Context(), bot.ID); err != nil || b.Front.Model != "m-1" || b.Front.Effort != "medium" {
			t.Fatalf("mode reset changed model or effort: %+v %v", b.Front, err)
		}
	}
}

func TestPARequestAPIRuntimeAck(t *testing.T) {
	for _, target := range []string{"global", "bot"} {
		t.Run(target, func(t *testing.T) {
			h := &ackHost{imHost: newRequestHost(t)}
			h.botPA, h.dm = h.assistant("Ada")
			api := newRequestAPI(h.imHost)
			h.m45.imFlow.(*imRequestFlow).front.run = func(ctx context.Context, _ parequest.Request, _ string, g pafront.Grant) error {
				h.calls.Add(1)
				return ackNow(ctx, g)
			}
			h.done(h.say(h.dm, "q-off", ""), parequest.AckSkipped)
			h.check(h.dm, 0, "answer q-off")
			if target == "global" {
				api.expect("PUT", "/api/pa/settings", `{"pa_front_mode":"ack"}`, 200)
			} else {
				api.expect("PATCH", "/api/pa/bots/"+h.botPA.ID, `{"pa_front_mode":"ack"}`, 200)
			}
			m := h.say(h.dm, "q-hold", "")
			h.becomes(h.botPA, m, parequest.Running, "")
			h.eventually("live acknowledgment", func() bool { return h.request(h.botPA, m).Ack == parequest.AckSent })
			h.release()
			h.done(m, parequest.AckSent)
			h.check(h.dm, 1, "answer q-off", "Got it.", "answer q-hold")
		})
	}
}

func TestPARequestAPIOffDuringAck(t *testing.T) {
	for _, body := range []string{`{"pa_front_mode":"off"}`, `{"front":{"mode":null}}`} {
		t.Run(body, func(t *testing.T) {
			started, release := make(chan struct{}), make(chan struct{})
			h := ackFixture(t, func(ctx context.Context, g pafront.Grant) error {
				close(started)
				select {
				case <-release:
					return ackNow(ctx, g)
				case <-ctx.Done():
					return ctx.Err()
				}
			})
			m := h.say(h.dm, "q-hold", "")
			select {
			case <-started:
			case <-time.After(5 * time.Second):
				t.Fatal("no S1")
			}
			newRequestAPI(h.imHost).expect("PATCH", "/api/pa/bots/"+h.botPA.ID, body, 200)
			close(release)
			h.release()
			h.done(m, parequest.AckSkipped)
			h.check(h.dm, 1, "answer q-hold")
		})
	}
}

func TestPARequestAPIWebSocket(t *testing.T) {
	h := ackFixture(t, ackNow)
	srv := httptest.NewServer(h.hub)
	defer srv.Close()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(15 * time.Second))
	if err := conn.WriteJSON(map[string]string{"type": "auth", "token": "test"}); err != nil {
		t.Fatal(err)
	}
	type statusFrame struct {
		Type       string `json:"type"`
		ID         string `json:"id"`
		Transition string `json:"transition"`
		State      string `json:"state"`
		Ack        string `json:"ack_state"`
		Epoch      int    `json:"epoch"`
		Retryable  bool   `json:"retryable"`
	}
	var frame statusFrame
	read := func() {
		t.Helper()
		_, data, err := conn.ReadMessage()
		if err != nil {
			t.Fatal(err)
		}
		var header struct{ Type string }
		if err := json.Unmarshal(data, &header); err != nil {
			t.Fatal(err)
		}
		frame = statusFrame{Type: header.Type}
		if frame.Type != "pa.request.updated" {
			return
		}
		if err := json.Unmarshal(data, &frame); err != nil {
			t.Fatal(err)
		}
	}
	read()
	if frame.Type != "auth_ok" {
		t.Fatal(frame)
	}
	m := h.say(h.dm, "q-hold", "")
	r := h.becomes(h.botPA, m, parequest.Running, "")
	h.eventually("ack", func() bool { return h.request(h.botPA, m).Ack == parequest.AckSent })
	h.release()
	var transitions []string
	for {
		read()
		if frame.Type != "pa.request.updated" || frame.ID != r.ID {
			continue
		}
		transitions = append(transitions, frame.Transition)
		if frame.State == "answered" {
			if frame.Ack != "sent" || frame.Retryable {
				t.Fatal(frame)
			}
			break
		}
	}
	for _, want := range []string{"queued", "running", "ack_sent", "answered"} {
		if !slices.Contains(transitions, want) {
			t.Fatalf("missing %s: %v", want, transitions)
		}
	}
	failed := h.say(h.dm, "q-fails", "")
	f := h.becomes(h.botPA, failed, parequest.Failed, parequest.TurnFailed)
	newRequestAPI(h.imHost).expect("POST", "/api/im/requests/"+f.ID+"/retry", `{"epoch":1}`, 200)
	seenFailure := false
	for {
		read()
		if frame.Type != "pa.request.updated" || frame.ID != f.ID {
			continue
		}
		if frame.State == "failed" && frame.Retryable {
			seenFailure = true
		}
		if frame.Epoch == 2 {
			if !seenFailure || frame.State != "queued" || frame.Retryable {
				t.Fatal(frame)
			}
			break
		}
	}
}
