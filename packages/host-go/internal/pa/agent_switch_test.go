package pa_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

func TestNextTurnAgentSwitch(t *testing.T) {
	ctx := t.Context()
	e, db, _, _ := setupPATestEnv(t)
	bot, err := e.CreateBot(ctx, pa.CreateBotRequest{Name: "Switch", AgentID: "agent-claude", WorkspaceID: "ws-1"})
	if err != nil {
		t.Fatal(err)
	}
	send := func() (pa.DeliveryResult, error) {
		return e.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{Text: "hello"})
	}
	old, err := send()
	if err != nil || old.State != "started" {
		t.Fatalf("initial delivery %+v: %v", old, err)
	}
	mux := http.NewServeMux()
	e.RegisterRoutes(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("PATCH", "/api/pa/bots/"+bot.ID, strings.NewReader(`{"agentId":"agent-codex"}`)))
	var got struct {
		Bot                pa.Bot
		AgentID, Effective string
	}
	if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &got) != nil || got.Bot.SessionID != old.SessionID || got.Bot.PendingAgentID != "agent-codex" || got.AgentID != "agent-codex" || got.Effective != "next-turn" {
		t.Fatalf("PATCH %d: %s", rec.Code, rec.Body.String())
	}
	held, err := send()
	if err != nil || held.State != "pending" || held.DeliveryID == "" || held.TurnID != "" {
		t.Fatalf("busy switch: %+v %v", held, err)
	}
	var status string
	if err = db.Reader().QueryRowContext(ctx, "SELECT status FROM turns WHERE id=?", old.TurnID).Scan(&status); err != nil || status != "running" {
		t.Fatalf("interrupted turn: %s %v", status, err)
	}
	if _, err = db.Writer().ExecContext(ctx, `INSERT INTO schedules(id,control_session_id,target_kind,target_id,name,prompt,trigger_json)
		VALUES('automation',?1,'session',?1,'Follow up','Check','{}')`, old.SessionID); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Writer().ExecContext(ctx, `INSERT INTO events(id,session_id,turn_id,call_id,type,data)
		VALUES('original',?,?,'input','user_message','{"text":"Before switch"}')`, old.SessionID, old.TurnID); err != nil {
		t.Fatal(err)
	}
	if s, err := e.EnsureConversation(ctx, bot.ID); err != nil || s.ID != old.SessionID {
		t.Fatalf("read rotated session: %s %v", s.ID, err)
	}
	if _, err = e.DrainBotQueue(ctx, bot.ID); err != nil {
		t.Fatal(err)
	}
	var next pa.DeliveryResult
	if err = db.Reader().QueryRowContext(ctx, "SELECT session_id, state, turn_id FROM tool_deliveries WHERE id=?", held.DeliveryID).
		Scan(&next.SessionID, &next.State, &next.TurnID); err != nil || next.State != "started" || next.SessionID == old.SessionID || next.TurnID == "" {
		t.Fatalf("held delivery %+v: %v", next, err)
	}
	current, err := e.GetBot(ctx, bot.ID)
	if err != nil || current.PendingAgentID != "" || current.SessionID != next.SessionID {
		t.Fatalf("binding: %+v %v", current, err)
	}
	s, err := e.Sessions().GetSession(ctx, next.SessionID)
	if err != nil || s.AgentID == nil || *s.AgentID != "agent-codex" || s.WorkspaceID == nil || *s.WorkspaceID != "ws-1" {
		t.Fatalf("new session: %+v %v", s, err)
	}
	prev, err := e.Sessions().GetSession(ctx, old.SessionID)
	if err != nil || !prev.Archived || *prev.AgentID != "agent-claude" {
		t.Fatalf("history session: %+v %v", prev, err)
	}
	if reply, err := e.BotForFinishedSession(ctx, old.SessionID); err != nil || reply.ID != bot.ID || reply.SessionID != old.SessionID {
		t.Fatalf("lost old turn reply after rotation: %+v %v", reply, err)
	}
	var control, target string
	if err = db.Reader().QueryRowContext(ctx, "SELECT control_session_id,target_id FROM schedules WHERE id='automation'").Scan(&control, &target); err != nil || target != next.SessionID || control != next.SessionID {
		t.Fatalf("automation lost on switch: %s %s %v", control, target, err)
	}
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("GET", "/api/pa/bots/"+bot.ID+"/channel", nil))
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), "Before switch") {
		t.Fatalf("missing DM history: %d %s", rec.Code, rec.Body)
	}
}

func TestAgentSwitchConcurrentHolds(t *testing.T) {
	ctx := t.Context()
	e, db, _, dir := setupPATestEnv(t)
	bot, err := e.CreateBot(ctx, pa.CreateBotRequest{Name: "FIFO", AgentID: "agent-claude", WorkspaceID: "ws-1"})
	if err != nil {
		t.Fatal(err)
	}
	old, err := e.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{Text: "original"})
	if err != nil {
		t.Fatal(err)
	}
	agent := "agent-codex"
	if _, err := e.UpdateBot(ctx, bot.ID, pa.UpdateBotRequest{AgentID: &agent}); err != nil {
		t.Fatal(err)
	}
	const count = 8
	var wg sync.WaitGroup
	for i := range count {
		wg.Go(func() {
			id := fmt.Sprintf("held-%d", i)
			req := pa.BotMessageRequest{
				DeliveryID: id, Text: id, OwnerIM: i%2 == 0,
				Items:        []map[string]any{{"type": "text", "text": id}},
				ContextItems: []map[string]any{{"name": id}}, ComposerDocument: map[string]any{"label": id},
			}
			if i == 0 {
				req.Text = "" // structured input alone is valid
			}
			got, err := e.SendBotMessage(ctx, bot.ID, req)
			if err != nil || got.State != "pending" || got.DeliveryID != id {
				t.Errorf("hold %s: %+v %v", id, got, err)
			}
		})
	}
	wg.Wait()
	if err := e.SyncJournal(ctx, bot.ID); err != nil {
		t.Fatal(err)
	}
	if primer, err := pa.MemoryPrimer(dir, bot.ID, time.Now()); err != nil || strings.Contains(primer, "held-") {
		t.Fatalf("held input leaked into the first turn primer: %v", err)
	}
	for i := range count {
		if _, err := e.DrainBotQueue(ctx, bot.ID); err != nil {
			t.Fatal(err)
		}
		var expected, delivery, item, contextName, label string
		if err := db.Reader().QueryRowContext(ctx, `SELECT json_extract(payload_json,'$.delivery_id') FROM pa_events
			WHERE bot_id=? AND kind='bot.message' AND json_extract(payload_json,'$.wait_for_idle') ORDER BY rowid LIMIT 1 OFFSET ?`, bot.ID, i).Scan(&expected); err != nil {
			t.Fatal(err)
		}
		err := db.Reader().QueryRowContext(ctx, `SELECT d.id, json_extract(t.input_json,'$[1].text'),
			json_extract(t.config_json,'$.context_items[0].name'), json_extract(t.config_json,'$.composer_document.label')
			FROM turns t JOIN tool_deliveries d ON d.turn_id=t.id JOIN sessions s ON s.id=t.session_id
			WHERE t.status='running' AND s.agent_id=? AND s.id<>?`, agent, old.SessionID).Scan(&delivery, &item, &contextName, &label)
		if err != nil || delivery != expected || item != expected || contextName != expected || label != expected {
			t.Fatalf("turn %d: want %s, got %s %s %s %s: %v", i, expected, delivery, item, contextName, label, err)
		}
	}
	if _, err := e.DrainBotQueue(ctx, bot.ID); err != nil {
		t.Fatal(err)
	}
	var turns int
	if err := db.Reader().QueryRowContext(ctx, "SELECT COUNT(*) FROM turns").Scan(&turns); err != nil || turns != count+1 || e.ActiveBotLockCount() != 0 {
		t.Fatalf("turns %d, locks %d: %v", turns, e.ActiveBotLockCount(), err)
	}
}

func TestConcurrentAgentSwitch(t *testing.T) {
	ctx := t.Context()
	e, db, _, _ := setupPATestEnv(t)
	bot, err := e.CreateBot(ctx, pa.CreateBotRequest{Name: "Race", AgentID: "agent-claude", WorkspaceID: "ws-1"})
	if err != nil {
		t.Fatal(err)
	}
	agent := "agent-codex"
	if _, err = e.UpdateBot(ctx, bot.ID, pa.UpdateBotRequest{AgentID: &agent}); err != nil {
		t.Fatal(err)
	}
	results := make(chan error, 2)
	for range 2 {
		go func() {
			_, err := e.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{Text: "race", Busy: "queue"})
			results <- err
		}()
	}
	for range 2 {
		if err := <-results; err != nil {
			t.Error(err)
		}
	}
	var rotations int
	if err := db.Reader().QueryRowContext(ctx, "SELECT COUNT(*) FROM pa_events WHERE kind='bot.agent_switched' AND bot_id=?", bot.ID).Scan(&rotations); err != nil || rotations != 1 {
		t.Fatalf("rotations: %d %v", rotations, err)
	}
}
