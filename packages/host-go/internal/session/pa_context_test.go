package session

import (
	"context"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"strings"
	"testing"
)

func TestBotProviderContextAndSteer(t *testing.T) {
	ctx := context.Background()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: t.TempDir() + "/bot.db"})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	sess, err := db.Sessions().Create(ctx, storage.Session{ID: "migrated", Executor: "claude", Status: "done"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO pa_bots(id,name,session_id,instructions) VALUES ('test','Lead',?,'Custom directions')`, sess.ID); err != nil {
		t.Fatal(err)
	}
	m := &Manager{db: db}
	ctx = WithPADispatch(ctx, PADispatch{SessionID: sess.ID, Memory: "only in DM"})
	in := SendMessageInput{SessionID: sess.ID, ContextItems: []any{map[string]any{"type": "pastedText", "text": "paste"}}}
	items := m.providerInput(ctx, in, nil)
	if len(items) != 1 || !strings.Contains(items[0].Text, "paste") {
		t.Fatal(items)
	}
	for _, want := range []string{"Lead", "Custom directions", "only in DM", "pa.routes", "pa.work", "pa.delegate", "pa.finish", "pa.deadline", "MEMORY.md"} {
		if !strings.Contains(items[0].Text, want) {
			t.Error(want)
		}
	}
	if strings.Contains(m.providerInput(context.Background(), in, nil)[0].Text, "only in DM") {
		t.Fatal("private memory leaked")
	}
	in.SessionID = "regular"
	if got := m.providerInput(ctx, in, nil); len(got) != 1 || got[0].Text != "paste" {
		t.Fatal("bot context leaked")
	}
	for _, kind := range []string{"reasoning", "tool", "diff", "state.turn-completed"} {
		r, err := NewEventStore(db, nil).DecodeStoredEvent(ctx, "id", "content.delta", `{"__gian_event":2,"display":{"type":"`+kind+`","data":{"text":"ok"}}}`)
		if err != nil || r.Display == nil || r.Display.Type != kind || r.Display.Data["text"] != "ok" {
			t.Fatal(kind, err)
		}
	}
	ev := hydrateEventRecordForWire(EventRecord{Type: "user.steer", Data: map[string]any{"input": []any{map[string]any{"text": "visible"}}}})
	if ev.Type != "user_message" || ev.Data["text"] != "visible" {
		t.Fatal(ev)
	}
	for _, want := range []string{
		"Use im.messages.send proactively with threads (root_id)",
		"ALWAYS reply inside that thread",
		"In channels (group chats), ALWAYS default to replying in a thread",
		"In DMs, proactively start or continue a thread",
		"also_send: true",
	} {
		if !strings.Contains(items[0].Text, want) {
			t.Errorf("bot context missing proactive threading guidance %q", want)
		}
	}
}
