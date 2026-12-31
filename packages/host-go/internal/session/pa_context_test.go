package session

import (
	"context"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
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
	ctx = WithPADispatch(ctx, PADispatch{SessionID: sess.ID, Memory: func() string { return "only in DM" }})
	in := SendMessageInput{SessionID: sess.ID, ContextItems: []any{map[string]any{"type": "pastedText", "text": "paste"}}}
	items, _, accepted := m.providerInput(ctx, in, nil)
	accepted()
	if len(items) != 1 || !strings.Contains(items[0].Text, "paste") {
		t.Fatal(items)
	}
	for _, want := range []string{"Lead", "Custom directions", "only in DM", "pa.routes", "pa.work", "pa.delegate", "pa.finish", "pa.deadline", "MEMORY.md"} {
		if !strings.Contains(items[0].Text, want) {
			t.Error(want)
		}
	}
	if got, _, _ := m.providerInput(context.Background(), in, nil); len(got) != 1 || got[0].Text != "paste" {
		t.Fatal("private memory leaked")
	}
	in.SessionID = "regular"
	if got, _, _ := m.providerInput(ctx, in, nil); len(got) != 1 || got[0].Text != "paste" {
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
		"Always reply in a thread", "top_level: true", "also_send: true",
		"at most once per turn", "2-4 short sequential im_send", "im_find", "Ordinary assistant text is not delivered to IM", "Use im_send for IM", "pa.connectors.list {}", "Delegate coding", "stay silent or react",
		"Quick-ack rule: after worker_delegate succeeds",
		"in the same turn",
		"instead of running extra serial rounds before replying",
		"gian_pa_call canonical params",
		"im.messages.send (write)",
		"pa.delegate (write)",
		"pa.work (write)",
	} {
		if !strings.Contains(items[0].Text, want) {
			t.Errorf("bot context missing guidance %q", want)
		}
	}
}

func TestPAQuickAckRulePresentInBotCharter(t *testing.T) {
	ctx := context.Background()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: t.TempDir() + "/quickack.db"})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	sess, err := db.Sessions().Create(ctx, storage.Session{ID: "bot-quick-ack", Executor: "claude", Status: "done"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO pa_bots(id,name,session_id,instructions) VALUES ('qa-bot','Lead',?,'Respond fast')`, sess.ID); err != nil {
		t.Fatal(err)
	}
	m := &Manager{db: db}
	charter, _, _ := m.paContext(ctx, sess.ID)
	for _, want := range []string{
		"Quick-ack rule: after worker_delegate succeeds",
		"send your brief owner acknowledgment in the same turn",
		"instead of running extra serial rounds before replying",
	} {
		if !strings.Contains(charter, want) {
			t.Fatalf("botCharter missing quick-ack rule fragment %q:\n%s", want, charter)
		}
	}
}

func TestPAContextRetriesUntilAcceptedAndSurvivesRestart(t *testing.T) {
	ctx := t.Context()
	m, db, _, _, _ := newTestSessionEnv(t, "")
	exec := func(q string) {
		t.Helper()
		if _, err := db.Writer().ExecContext(ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	exec("INSERT INTO sessions(id,executor,native_session_id) VALUES('primary','fake','first')")
	exec("INSERT INTO pa_bots(id,name,session_id,instructions) VALUES('bot','Lead','primary','Check sources')")
	check := func(want string, accept bool) {
		t.Helper()
		got, _, ack := m.paContext(ctx, "primary")
		if want == "" {
			if got != "" || ack != nil {
				t.Fatalf("unexpected context %q", got)
			}
			return
		}
		if !strings.Contains(got, want) || ack == nil {
			t.Fatalf("missing %q or acknowledgement", want)
		}
		if accept {
			ack()
		}
	}
	check("Charter: Check sources", false)
	check("Charter: Check sources", true)
	m = &Manager{db: db}
	check("", false)
	exec("UPDATE pa_native_seed_receipts SET rules_version='0.7.9'")
	if text, _, ack := m.paContext(ctx, "primary"); text != "" || ack == nil {
		t.Fatalf("unexpected replay on upgrade: %q", text)
	} else {
		ack()
	}
	check("", false)
	exec("UPDATE pa_bots SET instructions='Include links'")
	check("[Gian charter update] Include links", false)
	check("[Gian charter update] Include links", true)
	check("", false)
	exec("UPDATE pa_bots SET instructions=''")
	check("[Gian charter update] (cleared)", true)
	check("", false)
	exec("UPDATE sessions SET native_session_id='second'")
	check("[Gian bot] You are Lead", true)
	check("", false)
}

func TestPASteadyStateEventsArePayloadOnly(t *testing.T) {
	ctx := t.Context()
	m, db, _, _, _ := newTestSessionEnv(t, "")
	if _, err := db.Writer().ExecContext(ctx, `
  INSERT INTO sessions(id,executor) VALUES('primary','fake');
  INSERT INTO pa_bots(id,name,session_id,instructions) VALUES('bot','Lead','primary','Check sources');
 `); err != nil {
		t.Fatal(err)
	}
	reads := 0
	m.SetPAOpenWorkItemsProvider(func(context.Context, string, any) ([]PAWorkItemSummary, error) { reads++; return nil, nil })
	in := SendMessageInput{SessionID: "primary"}
	_, _, ack := m.providerInput(ctx, in, nil)
	ack()
	for _, kind := range []string{"dm", "worker.completed", "schedule", "connector"} {
		event := WithPADispatch(ctx, PADispatch{SessionID: in.SessionID, TriggerKind: kind})
		payload := proxy.InputItem{Type: "text", Text: "Event " + kind}
		got, n, ack := m.providerInput(event, in, []proxy.InputItem{payload})
		if n != 0 || ack != nil || len(got) != 1 || got[0].Text != payload.Text {
			t.Fatalf("%s: unexpected context: %+v", kind, got)
		}
	}
	if reads != 1 {
		t.Fatalf("open work queried %d times", reads)
	}
}
