package main

import (
	"context"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// Messages to Workers waited for two hours while the Host was off, for example during an update.
// The start sends none of them and wakes nobody for them. Each assistant hears about its own
// once, with a message it gets anyway, and what is decided then ends the assignment.
func TestHostTellsAssistantsQuietlyWhatWasSetAside(t *testing.T) {
	ctx := context.Background()
	h := newWorkerHost(t)
	const late = "Then write the notes"
	idle, busy := h.assistant("Ada"), h.assistant("Ben")
	workers := map[string]pa.DelegateResult{idle.ID: h.delegate(idle, "STUB-HOLD one"), busy.ID: h.delegate(busy, "STUB-HOLD two")}
	h.eventually("both Workers to run", func() bool { return len(h.messages("codex", "")) == 2 })
	for _, bot := range []pa.Bot{idle, busy} {
		target, err := h.db.Sessions().Get(ctx, workers[bot.ID].SessionID)
		if err != nil {
			t.Fatal(err)
		}
		if sent, err := h.m45.PA.SendWorkerFollowup(ctx, bot.SessionID, target, pa.SendMessageRequest{Text: late, Busy: "queue"}); err != nil || sent.State != "queued" {
			t.Fatalf("queue: %+v, %v", sent, err)
		}
	}
	h.stop()

	raw, err := sqlite.Open(ctx, sqlite.Options{Path: h.dbPath(), LogWriter: io.Discard})
	if err != nil {
		t.Fatal(err)
	}
	twoHoursAgo := time.Now().UTC().Add(-2 * time.Hour).Format(time.RFC3339)
	finished := workers[idle.ID]
	for _, change := range [][]any{
		{`UPDATE queue_entries SET created_at = ?`, twoHoursAgo},
		// Ada's Worker was done, so the start has nothing else to report to Ada.
		{`UPDATE turns SET status = 'completed', completed_at = datetime('now') WHERE session_id = ?`, finished.SessionID},
		{`UPDATE sessions SET status = 'done' WHERE id = ?`, finished.SessionID},
		{`UPDATE pa_assignments SET status = 'completed' WHERE id = ?`, finished.AssignmentID},
	} {
		if _, err := raw.Writer().ExecContext(ctx, change[0].(string), change[1:]...); err != nil {
			t.Fatalf("%s: %v", change[0], err)
		}
	}
	_ = raw.Close()

	h.start()
	h.m2.Sessions.ResumeQueues()
	h.eventually("the report on Ben's interrupted Worker", func() bool { return len(h.reports(busy, "Gian restarted while this Worker was working")) == 1 })
	if got := h.reports(busy, late); len(got) != 1 || !strings.Contains(got[0].Text, "[Gian note]") || strings.Contains(got[0].Text, "Messages still in its queue") {
		t.Fatalf("Ben was told %+v, want the note in the report's turn", got)
	}
	if got := h.messages("claude", idle.SessionID); len(got) != 0 {
		t.Fatalf("the start woke Ada: %+v", got)
	}
	for _, text := range []string{"Good morning", "How is it going?"} {
		if _, err := h.m45.PA.SendBotMessage(ctx, idle.ID, pa.BotMessageRequest{Text: text}); err != nil {
			t.Fatal(err)
		}
		h.eventually("the end of Ada's turn", func() bool {
			return len(h.reports(idle, text)) == 1 && h.str(`SELECT COUNT(*) FROM turns WHERE session_id = ? AND status = 'running'`, idle.SessionID) == "0"
		})
	}
	if got := h.reports(idle, late); len(got) != 1 || !strings.Contains(got[0].Text, "Good morning") {
		t.Fatalf("Ada was told %d times, want once with the first message", len(got))
	}
	if got := h.str(`SELECT (SELECT COUNT(*) FROM turns WHERE instr(input_json, '[Gian note]')) + (SELECT COUNT(*) FROM events WHERE instr(data, '[Gian note]'))`); got != "0" {
		t.Fatalf("the note shows up %s times in the conversations", got)
	}

	// Ada takes the message out, the owner sends Ben's.
	entry := h.call(h.asAssistant(idle), "session.get", map[string]any{"session_id": finished.SessionID})["queue"].([]map[string]any)[0]
	if reason, _ := entry["hold_reason"].(string); reason == "" {
		t.Fatalf("session.get shows %+v, want why it waits", entry)
	}
	h.call(h.asAssistant(idle), "queue.remove", map[string]any{"session_id": finished.SessionID, "queue_id": entry["id"]})
	if got := h.str(`SELECT COUNT(*) FROM pa_assignments WHERE bot_id = ? AND status IN ('running', 'active')`, idle.ID); got != "0" {
		t.Fatalf("%s of Ada's assignments are open after queue.remove", got)
	}
	if got := h.messages("codex", ""); len(got) != 2 {
		t.Fatalf("a Worker got a message by itself: %+v", got)
	}
	target := workers[busy.ID].SessionID
	h.eventually("the Worker's agent", func() bool {
		_, err := h.m2.Sessions.RecoverSession(ctx, target)
		return err == nil
	})
	if _, _, _, err := h.m2.Sessions.SendQueueNow(ctx, target, nil); err != nil {
		t.Fatal(err)
	}
	h.eventually("the report on the message sent now", func() bool { return len(h.reports(busy, "Done.")) == 1 })
	if h.open() != "0" {
		t.Fatalf("%s assignments are open", h.open())
	}

	told := len(h.messages("claude", ""))
	h.stop()
	h.start()
	h.m2.Sessions.ResumeQueues()
	h.stop() // everything that was under way is done after this
	if got := len(h.messages("claude", "")); got != told {
		t.Fatalf("another start sent %d messages", got-told)
	}
}
