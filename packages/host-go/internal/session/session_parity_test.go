package session

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

var commandTail = " printf '%s\\n' \"" + strings.Repeat("part ", 300) + "\" && echo final"
var testApprovalCommand = "API_TOKEN=private-test-value" + commandTail

func (c queueClient) readFrame(kind, event string) map[string]any {
	c.t.Helper()
	for {
		var f map[string]any
		if err := c.conn.ReadJSON(&f); err != nil {
			c.t.Fatal(err)
		}
		if f["type"] == "error" || f["ok"] == false {
			c.t.Fatalf("command failed: %v", f)
		}
		if f["type"] == kind && (event == "" || f["event"] == event) {
			return f
		}
	}
}

func (e *queueEnv) replay(kind string) EventRecord {
	e.t.Helper()
	page, err := e.Events().ListEventsPage(context.Background(), e.sess.ID, 0, 20)
	if err != nil {
		e.t.Fatal(err)
	}
	for _, ev := range page.Events {
		if ev.Type == kind {
			return ev
		}
	}
	e.t.Fatalf("missing %s", kind)
	return EventRecord{}
}

func TestParityClaudeApproval(t *testing.T) {
	e := newQueueEnv(t)
	c := e.connect()
	c.follow(e.sess.ID)
	e.send("claude-permission")
	created := c.readFrame("approval:created", "")["approval"].(map[string]any)
	live := c.readFrame("event", "interaction.approval")
	history := e.replay("interaction.approval")
	want := "API_TOKEN=[REDACTED]" + commandTail
	if created["command"] != want || created["category"] != "command" || created["interactionKind"] != "permission" {
		t.Error("missing redacted command on approval:created")
	}
	for _, d := range []map[string]any{live["data"].(map[string]any), live["display"].(map[string]any)["data"].(map[string]any), history.Data, history.Display.Data} {
		if d["subject"] != want || d["category"] != "command" || d["interactionKind"] != "permission" {
			t.Errorf("wrong subject, category or kind: %v", d)
		}
	}
	i, err := e.GetInteraction(context.Background(), "bash-1")
	raw, _ := json.Marshal([]any{i, live, history})
	if err != nil || strings.Contains(string(raw), "private-test-value") {
		t.Error("unsafe stored or broadcast approval")
	}
}

func TestParityInteractionKinds(t *testing.T) {
	for _, kind := range []string{"permission", "choice", "confirmation", "question"} {
		t.Run(kind, func(t *testing.T) {
			n := &proxy.Notification{Data: proxy.InteractionRequestedData{
				InteractionID: "i", Presentation: proxy.InteractionPresentation{Kind: kind},
			}}
			typ, _, data, _ := ProjectProxyNotification(n, nil)
			ev := hydrateEventRecordForWire(EventRecord{Type: typ, Data: data})
			if data["interactionKind"] != kind || ev.Display == nil {
				t.Fatalf("unrenderable %s: %+v", kind, ev)
			}
		})
	}
}

func TestParityApprovalTargets(t *testing.T) {
	for name, ctx := range map[string]map[string]any{
		"shell":   {"subject": map[string]any{"toolName": "Shell", "inputPreview": "echo ok"}},
		"codex":   {"subject": map[string]any{"command": "echo ok", "private": "hidden"}},
		"legacy":  {"command": "echo ok"},
		"display": {"input": map[string]any{"kind": "command", "command": "echo ok"}},
		"acp":     {"toolCall": map[string]any{"kind": "execute", "toolCallId": "call", "rawInput": map[string]any{"CommandLine": "echo ok"}}},
	} {
		d := proxy.InteractionRequestedData{Presentation: proxy.InteractionPresentation{Kind: "permission"}, Context: ctx}
		if cat, subject, _ := approvalPreview(d); cat != "command" || subject != "echo ok" {
			t.Errorf("%s: %s %q", name, cat, subject)
		}
	}
	for _, cmd := range []string{
		"curl -H 'Authorization: Bearer private-value' host && echo done",
		"curl -H 'Authorization: Digest username=\"user\", password=\"private-value\"' host && echo done",
		"tool --api-key 'private-value' && echo done",
		"tool --token='value private-value' && echo done",
		"TOKEN='value private-value' tool && echo done",
		"echo sk-private-value-1234567 && echo done",
		"curl https://user:private-value@service/path && echo done",
		"echo '{\"api_key\":\"private-value\"}' && echo done",
	} {
		if got := proxy.RedactApprovalText(cmd); strings.Contains(got, "private-value") || !strings.HasSuffix(got, " && echo done") {
			t.Errorf("redaction lost safety or command tail: %q", got)
		}
	}
}

func TestParitySidechatQuestion(t *testing.T) {
	e := newQueueEnv(t)
	ctx := context.Background()
	sc, err := e.CreateSidechat(ctx, e.sess.ID, "question-side")
	if err != nil {
		t.Fatal(err)
	}
	c := e.connect()
	c.follow(e.sess.ID)
	if _, err := e.SendMessage(ctx, SendMessageInput{SessionID: sc.ID, Text: "ask-owner"}); err != nil {
		t.Fatal(err)
	}
	for {
		f := c.readFrame("sidechat:updated", "")
		events := f["sidechat"].(map[string]any)["events"].([]any)
		if len(events) >= 2 && events[1].(map[string]any)["type"] == "interaction.question" {
			break
		}
	}
	if _, err := e.ResumeSidechat(ctx, sc.ID, e.sess.ID); err != nil {
		t.Fatal(err)
	}
	c.say(map[string]any{"type": "approval:resolve", "session_id": sc.ID, "request_id": "answer", "approval_id": "ask-1", "native_option_id": "submit", "decision": "allow_once", "answers": map[string]string{"file": "guide.txt"}})
	c.readFrame("operation:result", "")
	waitUntil(t, 5*time.Second, func() bool { return !e.hasActiveTurn(sc.ID) }, "side question completion")
	if _, _, err := e.CloseSidechat(ctx, sc.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := e.StopSession(ctx, sc.ID, nil); !errors.Is(err, ErrNotFound) {
		t.Fatalf("closed chat still routed: %v", err)
	}
}

func TestParityCreatedRequest(t *testing.T) {
	e := newQueueEnv(t)
	c := e.connect()
	c.say(map[string]any{"type": "session:create", "workspace_id": e.sess.WorkspaceID, "agent_id": e.sess.AgentID, "executor": "codex", "request_id": "create-1"})
	f := c.readFrame("session:created", "")
	r := c.readFrame("operation:result", "")
	if f["request_id"] != "create-1" || r["request_id"] != "create-1" || r["result"].(map[string]any)["session_id"] != f["session"].(map[string]any)["id"] {
		t.Fatal("session:created was not correlated")
	}
}

func TestParityMessage(t *testing.T) {
	e := newQueueEnv(t)
	c := e.connect()
	c.follow(e.sess.ID)
	c.say(map[string]any{"type": "message:send", "request_id": "req-1", "send_id": "send-1", "session_id": e.sess.ID, "items": []proxy.InputItem{
		{Type: "text", Text: "hold:attachment"},
		{Type: "localImage", Path: e.dataDir + "/attachments/" + e.sess.ID + "/stored.png", Name: "photo.png", MIME: "image/png", Size: 14},
	}})
	live := c.readFrame("event", "user_message")
	for _, d := range []map[string]any{live["data"].(map[string]any), e.replay("user_message").Data} {
		if d["send_id"] != "send-1" {
			t.Errorf("missing send ID: %v", d)
		}
		items, _ := d["attachments"].([]any)
		if len(items) != 1 {
			t.Error("missing attachment")
			continue
		}
		a := items[0].(map[string]any)
		if a["url"] != "/api/sessions/"+e.sess.ID+"/attachments/stored.png" || a["name"] != "photo.png" || a["mime"] != "image/png" || a["size"] != float64(14) || len(a) != 4 {
			t.Errorf("bad attachment: %v", a)
		}
	}
}

func TestParityDeferredSend(t *testing.T) {
	e := newQueueEnv(t)
	ctx := context.Background()
	e.send("hold:through-steer")
	c := e.connect()
	c.follow(e.sess.ID)
	for _, policy := range []string{"steer", "queue"} {
		_, err := e.SendMessage(ctx, SendMessageInput{
			SessionID: e.sess.ID, SendID: policy + "-id", Text: policy, Busy: policy,
			Items: []proxy.InputItem{{Type: "text", Text: policy}, {Type: "localFile", Path: "/notes/guide.txt"}},
		})
		if err != nil {
			t.Fatal(err)
		}
		if policy == "queue" {
			if _, _, _, err := e.SendQueueNow(ctx, e.sess.ID, nil); err != nil {
				t.Fatal(err)
			}
		}
		data := c.readFrame("event", "user_message")["data"].(map[string]any)
		if data["send_id"] != policy+"-id" || data["attachments"] == nil {
			t.Fatalf("lost metadata for %s: %v", policy, data)
		}
	}
}

func TestParityUnread(t *testing.T) {
	e := newQueueEnv(t)
	c := e.connect()
	c.follow(e.sess.ID)
	var first string
	for _, text := range []string{"first", "second"} {
		e.send(text)
		msg := c.readFrame("event", "message")
		for {
			s := c.readFrame("session:updated", "")["session"].(map[string]any)
			if s["status"] != "done" {
				continue
			}
			if first == "" {
				first = e.replay("message").ID
				if msg["id"] != first {
					t.Error("live message lacks persistent event ID")
				}
			}
			if s["first_unread_event_id"] != first || s["unread"] != float64(1) {
				t.Error("missing or moved unread boundary")
			}
			break
		}
	}
	c.say(map[string]any{"type": "session:set_unread", "session_id": e.sess.ID, "unread": false})
	s := c.readFrame("session:updated", "")["session"].(map[string]any)
	if value, ok := s["first_unread_event_id"]; !ok || value != nil || s["unread"] != float64(0) {
		t.Error("read must explicitly clear the boundary")
	}
}

func TestParitySidechat(t *testing.T) {
	for _, op := range []string{"approval:resolve", "session:stop"} {
		for _, transport := range []string{"ws", "http"} {
			t.Run(op+"/"+transport, func(t *testing.T) {
				ctx := context.Background()
				e := newQueueEnv(t)
				parent := e.send("hold:parent")
				sc, err := e.CreateSidechat(ctx, e.sess.ID, "sc-one")
				if err != nil {
					t.Fatal(err)
				}
				c := e.connect()
				c.follow(e.sess.ID)
				_, err = e.SendMessage(ctx, SendMessageInput{SessionID: sc.ID, Text: "claude-permission"})
				if err != nil {
					t.Fatal(err)
				}
				waitUntil(t, 5*time.Second, func() bool {
					s, err := e.getSidechatInternal(ctx, sc.ID)
					return err == nil && len(s.Events) >= 2
				}, "side chat approval")
				input := RespondInteractionInput{SessionID: e.sess.ID, InteractionID: "bash-1", Decision: "allow_once"}
				if _, err := e.RespondInteraction(ctx, input); !errors.Is(err, ErrNotFound) {
					t.Fatalf("parent must not answer: %v", err)
				}
				input.SessionID, input.NativeOptionID = sc.ID, "unknown"
				if _, err := e.RespondInteraction(ctx, input); err == nil {
					t.Fatal("unadvertised option accepted")
				}
				if transport == "ws" {
					c.say(map[string]any{"type": op, "request_id": "req-sc", "session_id": sc.ID, "approval_id": "bash-1", "decision": "allow_once"})
					c.readFrame("operation:result", "")
				} else {
					mux := http.NewServeMux()
					e.RegisterRoutes(mux)
					path := "/api/sessions/" + sc.ID + "/stop"
					if op == "approval:resolve" {
						path = "/api/sessions/" + sc.ID + "/interactions/bash-1/respond"
					}
					w := httptest.NewRecorder()
					mux.ServeHTTP(w, httptest.NewRequest("POST", path, strings.NewReader("{\"decision\":\"allow_once\"}")))
					if w.Code != 200 {
						t.Fatalf("%d %s", w.Code, w.Body)
					}
				}
				waitUntil(t, 5*time.Second, func() bool {
					s, err := e.getSidechatInternal(ctx, sc.ID)
					return err == nil && s.State == "idle" && !e.hasActiveTurn(sc.ID)
				}, "authoritative side chat completion")
				s, _ := e.getSidechatInternal(ctx, sc.ID)
				raw, _ := json.Marshal(s.Events)
				want := "interaction.resolved"
				if op == "session:stop" {
					want = "stopped"
					if !strings.Contains(string(raw), `"decision":"decline"`) || !strings.Contains(string(raw), `"auto":true`) {
						t.Error("stopped prompt still actionable")
					}
				}
				if !strings.Contains(string(raw), want) || strings.Contains(string(raw), "private-test-value") {
					t.Errorf("wrong outcome: %s", raw)
				}
				e.liveMu.RLock()
				active := e.live[e.sess.ID].activeTurnID
				e.liveMu.RUnlock()
				if active != parent.TurnID {
					t.Fatal("side chat changed parent turn")
				}
				input.NativeOptionID = ""
				if _, err := e.RespondInteraction(ctx, input); err == nil {
					t.Fatal("stale response accepted")
				}
			})
		}
	}
}

func TestToolApprovalPreview(t *testing.T) {
	for _, kind := range []string{"permission", "approval", "command"} {
		for _, tc := range []struct{ tool, key, value string }{
			{"Bash", "command", "echo hello"}, {"Edit", "file_path", "src/example.go"}, {"Edit", "filePath", "src/example.go"}, {"Edit", "path", "src/example.go"},
		} {
			d := proxy.InteractionRequestedData{Presentation: proxy.InteractionPresentation{Kind: kind}, Context: map[string]any{"toolName": tc.tool, "input": map[string]any{tc.key: tc.value, "new_string": "private"}}}
			category, target, tool := approvalPreview(d)
			if target != tc.value || tool != tc.tool || (tool == "Bash" && category != "command") {
				t.Errorf("%s %s: %s %q", kind, tool, category, target)
			}
		}
	}
}

func TestApprovalCommandVisibleAndBounded(t *testing.T) {
	for _, cmd := range []string{"echo " + strings.Repeat("x", 5000), "echo " + strings.Repeat("\u20ac", 1800), "echo \u202eok\u200b\x00\x1b"} {
		d := proxy.InteractionRequestedData{Presentation: proxy.InteractionPresentation{Kind: "permission"}, Context: map[string]any{"toolName": "Bash", "input": map[string]any{"command": cmd}}}
		category, preview, _ := approvalPreview(d)
		if category != "command" || !strings.HasPrefix(preview, "echo ") || !utf8.ValidString(preview) || len(preview) > 4096 {
			t.Fatalf("bad preview: %q", preview)
		}
		if len(cmd) > 4096 {
			if !strings.HasSuffix(preview, " bytes omitted]") || strings.ContainsRune(preview, utf8.RuneError) {
				t.Fatalf("unsafe truncation: %q", preview)
			}
		} else if preview != "echo <U+202E>ok<U+200B><U+0000><U+001B>" {
			t.Fatalf("hidden controls: %q", preview)
		}
	}
}
