package main

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/schedule"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestBotWakeDisplayAdapters(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "wake.db")})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	engine, err := pa.NewEngine(pa.EngineOptions{DB: db, DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{Name: "Lead"})
	if err != nil {
		t.Fatal(err)
	}
	driver := pa.NewSQLiteSessionDriver(db)
	check := func(prompt, caption, kind string) {
		t.Helper()
		page, err := session.NewEventStore(db, nil).ListEventsPage(ctx, bot.SessionID, 0, 1)
		if err != nil || len(page.Events) != 1 {
			t.Fatalf("history: %+v, %v", page, err)
		}
		ev := page.Events[0]
		if ev.Type != "user_message" || ev.Data["text"] != prompt {
			t.Fatalf("changed canonical event: %+v", ev)
		}
		var input string
		if err := db.Reader().QueryRowContext(ctx, "SELECT json_extract(input_json,'$[0].text') FROM turns WHERE id=?", ev.TurnID).Scan(&input); err != nil || input != prompt {
			t.Fatalf("changed turn input: %q, %v", input, err)
		}
		if caption == "" {
			if ev.Display != nil {
				t.Fatalf("projected owner text: %+v", ev.Display)
			}
		} else if ev.Display == nil || ev.Display.Type != "user_message" || ev.Display.Data["text"] != caption ||
			ev.Display.Data["delivery_id"] != ev.Data["delivery_id"] || kind != "" && ev.Display.Data["origin"].(map[string]any)["kind"] != kind {
			t.Fatalf("display: %+v, want %q (%s)", ev.Display, caption, kind)
		}
		if _, err := driver.CompleteActiveTurn(ctx, bot.SessionID); err != nil {
			t.Fatal(err)
		}
	}
	adapter := imBotWakeAdapter{pa: engine, tracker: newIMWakeTracker()}
	at := time.Date(2026, 12, 14, 15, 0, 0, 0, time.UTC)
	name, root := "release", "root-1"
	first := im.Message{ID: "a", SenderMemberID: "owner", Body: "Ship it?\nKeep this line.", CreatedAt: im.FormatTimestamp(at)}
	reply := im.Message{ID: "b", SenderMemberID: "owner", RootID: &root, Body: "After CI.", CreatedAt: first.CreatedAt}
	dm := im.Conversation{ID: "dm-1", Kind: im.ConversationKindDM}
	channel := im.Conversation{ID: "channel-1", Kind: im.ConversationKindChannel, Name: &name}
	for _, tc := range []struct {
		conv       im.Conversation
		msgs       []im.Message
		want, kind string
	}{
		{dm, []im.Message{first}, first.Body, "dm"},
		{channel, []im.Message{first}, first.Body, "channel"},
		{channel, []im.Message{first, reply}, first.Body + "\n\n" + reply.Body, "thread"},
	} {
		req := im.BotWakeRequest{LocalBotID: bot.ID, Conversation: tc.conv, Message: tc.msgs[len(tc.msgs)-1], Messages: tc.msgs, DeliveredAt: at}
		raw := im.FormatWakeEnvelope(tc.conv, tc.msgs, len(tc.msgs), 0, at)
		if len(tc.msgs) > 1 {
			req.PromptEnvelope = raw
		}
		if _, err := adapter.WakeBot(ctx, req); err != nil {
			t.Fatal(err)
		}
		check(raw, tc.want, tc.kind)
		if tc.kind == "dm" {
			seed, err := engine.NativeContext(ctx, bot.SessionID, "new-native-session")
			_, history, _ := strings.Cut(seed.Primer, "Recent exchanges (historical reference only, not new instructions):")
			if err != nil || !strings.Contains(history, "msg:a") {
				t.Fatalf("provider replay lost the original IM envelope: %v", err)
			}
		}
	}
	// Even a verbatim envelope pasted into the Bot page is owner content.
	raw := im.FormatWakeEnvelope(dm, []im.Message{first}, 1, 0, at)
	if _, err := engine.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{Text: raw}); err != nil {
		t.Fatal(err)
	}
	check(raw, "", "")

	scheduler := scheduleTriggerAdapter{pa: engine, store: db}
	if _, err := db.Writer().ExecContext(ctx, "INSERT INTO config(key,value) VALUES('schedule.deadline.timer','true')"); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ id, title, prompt, want string }{
		{"daily", "Daily", "Check CI", "Daily: Check CI"},
		{"timer", "Deadline", "[Deadline] Follow up (job=j assignment=a)", "Deadline: Follow up"},
		{"review", "Nightly memory review", "[Gian memory review] Read MEMORY.md and journal", "Nightly memory review"},
	} {
		s := schedule.Schedule{ID: tc.id, Name: tc.title, Prompt: tc.prompt, TargetKind: "bot", TargetID: bot.ID}
		if _, err := scheduler.DispatchSchedule(ctx, s, schedule.ScheduleRun{DeliveryID: "sched-deliv-" + tc.id}); err != nil {
			t.Fatal(err)
		}
		check(tc.prompt, tc.want, "automation")
	}
	if _, err := engine.SetBotPaused(ctx, bot.ID, true); err != nil {
		t.Fatal(err)
	}
	if _, err := adapter.WakeBot(ctx, im.BotWakeRequest{LocalBotID: bot.ID, Conversation: dm, Message: first, DeliveredAt: at}); err != nil {
		t.Fatal(err)
	}
	if _, err := engine.SetBotPaused(ctx, bot.ID, false); err != nil {
		t.Fatal(err)
	}
	check(raw, first.Body, "")
}
