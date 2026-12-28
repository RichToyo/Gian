package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"testing"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
)

func TestMessageAttachmentRoutes(t *testing.T) {
	h := newIMHost(t)
	ctx := t.Context()
	bot, dm := h.assistant("Reader")
	channel := h.channel("files", bot)
	mux := http.NewServeMux()
	h.m45.RegisterExtraRoutes(mux)
	h.m2.Sessions.RegisterRoutes(mux)
	events, cancel := h.bus.Subscribe("event", 64)
	defer cancel()

	request := func(method, path string, body []byte, status int) []byte {
		t.Helper()
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(method, path, bytes.NewReader(body)))
		if rec.Code != status {
			t.Fatalf("%s %s: got %d, want %d", method, path, rec.Code, status)
		}
		return rec.Body.Bytes()
	}
	next := func(id string) session.EventRecord {
		t.Helper()
		timeout := time.After(15 * time.Second)
		for {
			select {
			case ev := <-events:
				if ev.SessionID != id {
					continue
				}
				var msg session.EventRecord
				raw, err := json.Marshal(ev.Payload)
				if err != nil {
					t.Fatal(err)
				}
				if err := json.Unmarshal(raw, &msg); err != nil {
					t.Fatal(err)
				}
				if msg.Type == "user_message" {
					return msg
				}
			case <-timeout:
				t.Fatalf("no live user_message for %q", id)
			}
		}
	}
	check := func(live session.EventRecord, want string, body []byte) {
		t.Helper()
		var page session.EventHistoryPage
		raw := request("GET", "/api/sessions/"+live.SessionID+"/events", nil, 200)
		if err := json.Unmarshal(raw, &page); err != nil {
			t.Fatal(err)
		}
		var stored session.EventRecord
		for _, ev := range page.Events {
			if ev.ID == live.ID {
				stored = ev
			}
		}
		for _, ev := range []session.EventRecord{live, stored} {
			if ev.Type != "user_message" {
				t.Fatal("missing user_message in history")
			}
			data := ev.Data
			if ev.Display != nil {
				data = ev.Display.Data
			}
			files, _ := data["attachments"].([]any)
			if len(files) != 1 {
				t.Fatalf("expected one attachment, got %v", files)
			}
			got := files[0].(map[string]any)["url"].(string)
			if got != want {
				t.Errorf("attachment URL = %q, want %q", got, want)
			}
			if !bytes.Equal(request("GET", got, nil, 200), body) {
				t.Fatal("wrong attachment bytes")
			}
		}
		t.Logf("live and history: GET %s returned 200 with %d matching bytes", want, len(body))
	}

	for _, conv := range []string{dm, channel} {
		data := []byte("file in " + conv)
		base := "/api/pa/channels/" + url.PathEscape(conv) + "/attachments"
		var ref contract.AttachmentRef
		raw := request("POST", base+"?filename=project%20plan-1.txt", data, 201)
		if err := json.Unmarshal(raw, &ref); err != nil || ref.ID == "" {
			t.Fatalf("upload: %s (%v)", raw, err)
		}
		rt := h.m45.IMV2
		_, err := rt.LocalClient().SendMessage(ctx, contract.SendMessageCmd{
			ClientMsgID: "send-" + conv, Actor: rt.LocalOwner(), ConversationID: conv,
			Body: "q-file", Attachments: []contract.AttachmentRef{ref},
		})
		if err != nil {
			t.Fatal(err)
		}
		live := next(bot.SessionID)
		input := live.Data["input"].([]any)
		cache := filepath.Base(input[len(input)-1].(map[string]any)["path"].(string))
		broken := "/api/sessions/" + bot.SessionID + "/attachments/" + url.PathEscape(cache)
		request("GET", broken, nil, 404)
		want := base + "/" + url.PathEscape(ref.ID)
		check(live, want, data)
		h.answered(conv, "", "answer q-file")
		// Recreate the bad URL stored by the earlier Host and read it back.
		h.exec("UPDATE events SET data=json_set(data, '$.attachments[0].url', ?) WHERE id=?", broken, live.ID)
		check(live, want, data)
		request("GET", base+"/..%2F"+url.PathEscape(ref.ID), nil, 404)
		if conv == dm {
			request("GET", "/api/pa/channels/"+url.PathEscape(channel)+"/attachments/"+url.PathEscape(ref.ID), nil, 404)
		}
	}

	ws, agent := "ws-1", "agent-1"
	sess, err := h.m2.Sessions.CreateSession(ctx, session.CreateSessionInput{WorkspaceID: &ws, AgentID: &agent, Executor: "claude"})
	if err != nil {
		t.Fatal(err)
	}
	base := "/api/sessions/" + sess.ID + "/attachments"
	var item proxy.InputItem
	raw := request("POST", base+"?filename=photo%20%231.png", imTestPNG, 201)
	if err := json.Unmarshal(raw, &item); err != nil {
		t.Fatal(err)
	}
	item.Type = "localImage"
	if _, err := h.m2.Sessions.SendMessage(ctx, session.SendMessageInput{
		SessionID: sess.ID, Items: []proxy.InputItem{{Type: "text", Text: "q-image"}, item},
	}); err != nil {
		t.Fatal(err)
	}
	check(next(sess.ID), base+"/"+url.PathEscape(item.Name), imTestPNG)
}
