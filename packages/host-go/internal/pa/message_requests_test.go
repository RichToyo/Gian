package pa_test

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

// A caller that keeps its messages itself gets them back while the assistant is paused, and hears
// when it goes on.
func TestPausedAssistantRefusesMessages(t *testing.T) {
	env := newDeliveryEnv(t)
	ctx, bot := t.Context(), env.bot("Ada")
	var resumed []string
	env.eng.OnBotResumed(func(id string) { resumed = append(resumed, id) })
	for _, paused := range []bool{true, true, false, false} {
		if _, err := env.eng.SetBotPaused(ctx, bot.ID, paused); err != nil {
			t.Fatal(err)
		}
		_, err := env.eng.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{Text: "hello", DeliveryID: "d1", RefusePaused: true})
		if errors.Is(err, pa.ErrBotPaused) != paused || !paused && err != nil {
			t.Fatalf("paused %t: %v", paused, err)
		}
		var kept int
		if err := env.db.Reader().QueryRow(`SELECT COUNT(*) FROM pa_events WHERE json_extract(payload_json, '$.delivery_state') = 'held_paused'`).Scan(&kept); err != nil || kept != 0 {
			t.Fatalf("%d kept here as well, %v", kept, err)
		}
	}
	if !slices.Equal(resumed, []string{bot.ID}) {
		t.Fatalf("resumed %q", resumed)
	}
}

// "" has to mean that the assistant wrote nothing, and not that nobody could read it.
func TestAssistantTurnReply(t *testing.T) {
	env := newDeliveryEnv(t)
	bot := env.bot("Ada")
	for _, stmt := range []string{
		`INSERT INTO turns (id, session_id, turn_number, status) VALUES ('t1', ?1, 101, 'completed'), ('t2', ?1, 102, 'completed')`,
		`INSERT INTO events (id, session_id, turn_id, call_id, type, data) VALUES ('e1', ?1, 't1', 'c1', 'message', '{"text":"The answer."}')`,
	} {
		if _, err := env.db.Writer().Exec(stmt, bot.SessionID); err != nil {
			t.Fatal(err)
		}
	}
	for turn, want := range map[string]string{"t1": "The answer.", "t2": ""} {
		if got, err := env.eng.AssistantTurnReply(t.Context(), turn); err != nil || got != want {
			t.Errorf("%s: %q %v", turn, got, err)
		}
	}
	if got, err := env.eng.AssistantTurnReply(t.Context(), "gone"); err == nil {
		t.Errorf("a turn that is gone said %q", got)
	}
	ended, cancel := context.WithCancel(t.Context())
	cancel()
	if got, err := env.eng.AssistantTurnReply(ended, "t1"); err == nil {
		t.Errorf("read %q without a database", got)
	}
}
