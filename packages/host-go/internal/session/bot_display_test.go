package session

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func TestBotWakeDisplayWire(t *testing.T) {
	ctx := context.Background()
	mgr, db, events, _, _ := newTestSessionEnv(t, "")
	ws, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "display", Path: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)
	for _, queued := range []bool{false, true} {
		s, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &ws.ID, Executor: "codex"})
		if err != nil {
			t.Fatal(err)
		}
		if queued {
			if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: s.ID, Text: "hold:through-steer"}); err != nil {
				t.Fatal(err)
			}
		}
		ch, cancel := events.Subscribe("event", 32)
		defer cancel()
		raw := "[IM DM (conv) | epoch 1 | delivered now]\n- [now | msg:id] owner: Hello\nNote: conversation_id=conv"
		d := PADispatch{SessionID: s.ID, DisplayOrigin: map[string]any{"kind": "dm"}, DisplayText: "Hello"}
		in := SendMessageInput{SessionID: s.ID, Text: raw, Busy: "queue", DeliveryID: "wake-" + s.ID}
		receipt, err := mgr.SendMessage(WithPADispatch(ctx, d), in)
		if err != nil {
			t.Fatal(err)
		}
		if queued {
			if receipt.State != "queued" {
				t.Fatal(receipt)
			}
			if _, _, _, err := mgr.SendQueueNow(ctx, s.ID, nil); err != nil {
				t.Fatal(err)
			}
		}
		var live map[string]any
		timeout := time.After(5 * time.Second)
		for live["event"] != "user_message" || live["session_id"] != s.ID {
			select {
			case frame := <-ch:
				b, err := json.Marshal(frame.Payload)
				live = nil
				if err != nil || json.Unmarshal(b, &live) != nil {
					t.Fatalf("invalid live frame: %s", b)
				}
			case <-timeout:
				t.Fatal("no live user event")
			}
		}
		response := httptest.NewRecorder()
		mux.ServeHTTP(response, httptest.NewRequest("GET", "/api/sessions/"+s.ID+"/events", nil))
		var page struct{ Events []map[string]any }
		if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &page) != nil {
			t.Fatal(response.Body.String())
		}
		var stored map[string]any
		for _, ev := range page.Events {
			if ev["event"] == "user_message" {
				stored = ev
			}
		}
		delivery, _ := live["data"].(map[string]any)["delivery_id"].(string)
		if delivery == "" || !queued && delivery != receipt.DeliveryID {
			t.Fatal("missing delivery identity")
		}
		want := map[string]any{"type": "user_message", "data": map[string]any{
			"text": "Hello", "origin": d.DisplayOrigin, "delivery_id": delivery,
			"context_items": nil, "composer_document": nil,
		}}
		for _, event := range []map[string]any{live, stored} {
			data, ok := event["data"].(map[string]any)
			if !ok || data["text"] != raw || data["delivery_id"] != delivery || data[botDisplayKey] != nil || !reflect.DeepEqual(event["display"], want) {
				t.Fatalf("queued=%v: got %+v, want display %+v", queued, event, want)
			}
		}
		if queued {
			var count int
			if err := db.Reader().QueryRow("SELECT count(*) FROM events WHERE session_id=? AND type='user.steer'", s.ID).Scan(&count); err != nil || count != 1 {
				t.Fatalf("expected one persisted steer, got %d: %v", count, err)
			}
		}
	}
}

func TestBotWakeDisplayMetadata(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	s, err := db.Sessions().Create(ctx, storage.Session{ID: "display", Executor: "codex", Status: "done"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.Writer().Exec("INSERT INTO turns(id,session_id,turn_number,status) VALUES('turn',?,1,'running')", s.ID); err != nil {
		t.Fatal(err)
	}
	raw := "[Gian event / worker / worker.approval / id]\n" + strings.Repeat("private", EventArtifactThresholdBytes)
	text := strings.Repeat("read this file ", 1500)
	data := map[string]any{
		"text": raw, "delivery_id": "delivery", "origin": map[string]any{"kind": "thread", "rootId": "r"},
		"input":          []proxy.InputItem{{Type: "text", Text: raw}, {Type: "localFile", Path: "/attachments/display/report.pdf", Name: "report.pdf"}},
		"attachments":    []map[string]any{{"name": "report.pdf", "mime": "application/pdf", "url": "/attachments/display/report.pdf"}},
		"context_items":  []any{map[string]any{"type": "folder", "path": "/src"}},
		"scheduled_task": map[string]any{"schedule_id": "s", "run_id": "r", "schedule_name": "Daily"},
	}
	d := PADispatch{SessionID: s.ID, DisplayText: text + "\nAttachment: report.pdf"}
	live, err := mgr.events.AppendEvent(WithPADispatch(ctx, d), s.ID, "turn", "", "user_message", data)
	if err != nil {
		t.Fatal(err)
	}
	history, _, err := NewEventStore(db, nil).ListEvents(ctx, s.ID, ListEventsOptions{})
	if err != nil || len(history) != 1 || history[0].Data["text"] != raw {
		t.Fatal("canonical event not restored", err)
	}
	a, err := json.Marshal(live.Display)
	var decoded EventDisplay
	if err != nil || json.Unmarshal(a, &decoded) != nil || !reflect.DeepEqual(&decoded, history[0].Display) || strings.Contains(string(a), "private") || live.Display == nil ||
		live.Display.Data["text"] != text || len(live.Display.Data["input"].([]any)) != 1 ||
		!reflect.DeepEqual(live.Display.Data["attachments"], data["attachments"]) {
		t.Fatal("attachment or artifact projection mismatch")
	}
	for _, key := range []string{"origin", "delivery_id", "context_items", "scheduled_task"} {
		if !reflect.DeepEqual(data[key], history[0].Display.Data[key]) {
			t.Fatalf("lost %s", key)
		}
	}
	// A coding session cannot inherit a bot's display, even with identical text.
	d.SessionID = "another"
	plain, err := mgr.events.AppendEvent(WithPADispatch(ctx, d), s.ID, "turn", "", "user_message", data)
	if err != nil || plain.Display != nil || plain.Data["text"] != raw {
		t.Fatal("unrelated message changed", err)
	}
}

func TestBotWakeDisplayAttachmentCards(t *testing.T) {
	const file = "Attachment: report.pdf"
	card := map[string]any{"name": "report.pdf", "mime": "application/pdf", "url": "/files/report.pdf", "size": int64(512)}
	image := map[string]any{"name": "view.png", "mime": "image/png", "url": "/files/view.png"}
	for _, tc := range []struct {
		name, caption, want string
		cards               []map[string]any
	}{
		{"card only", file, "", []map[string]any{card}},
		{"body and folder", "Review\nFolder: src\n" + file, "Review\nFolder: src", []map[string]any{card}},
		{"two cards", file + "\nAttachment: view.png", "", []map[string]any{card, image}},
		{"partial", file + "\nAttachment: view.png", "Attachment: view.png", []map[string]any{card}},
		{"no cards", file, file, nil},
		{"incomplete", file, file, []map[string]any{{"name": "report.pdf"}}},
		{"invalid size", file, file, []map[string]any{{"name": "report.pdf", "mime": "application/pdf", "url": "/files/report.pdf", "size": "invalid"}}},
		{"literal body", file + "\nDetails\n" + file, file + "\nDetails", []map[string]any{card}},
		{"repeated name", file + "\n" + file, file, []map[string]any{card}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			raw := map[string]any{"attachments": tc.cards, "input": []proxy.InputItem{{Type: "text", Text: "private prompt"}}}
			encoded, _ := json.Marshal(raw)
			var stored map[string]any
			if err := json.Unmarshal(encoded, &stored); err != nil {
				t.Fatal(err)
			}
			for _, data := range []map[string]any{raw, stored} {
				got := botUserDisplay(tc.caption, data).Data
				if got["text"] != tc.want || got["input"] != nil || !reflect.DeepEqual(got["attachments"], data["attachments"]) {
					t.Fatalf("display: %+v, want text %q and original cards", got, tc.want)
				}
			}
		})
	}
}
