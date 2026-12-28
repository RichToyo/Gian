package pa_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

type decisionDirectory struct {
	pa.UnifiedIMBridge
	bots []pa.Bot
}

func (d decisionDirectory) ListDirectoryItems(context.Context, int) ([]map[string]any, error) {
	var items []map[string]any
	for _, b := range d.bots {
		items = append(items, map[string]any{
			"channelId": "dm:" + b.ID, "epoch": b.ID, "kind": "dm", "title": b.Name,
			"revision": 0, "busy": false, "unread": 0,
			"members": []map[string]any{{"kind": "bot", "id": b.ID, "name": b.Name}},
		})
	}
	return items, nil
}

func TestOwnerDecisionsOldestFirst(t *testing.T) {
	env := newDeliveryEnv(t)
	ada, ben := env.bot("Ada"), env.bot("Ben")
	env.eng.SetUnifiedIMBridge(decisionDirectory{bots: []pa.Bot{ben, ada}})
	mux := http.NewServeMux()
	env.eng.RegisterRoutes(mux)
	get := func(t *testing.T, path string, dst any) {
		t.Helper()
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest("GET", "/api/pa/"+path, nil))
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), dst) != nil {
			t.Fatalf("%s: %d %s", path, w.Code, w.Body)
		}
	}
	// PA writes RFC 3339; approvals use SQLite UTC, including older rows
	// without fractions. Their text order is not their chronological order.
	env.exec(`INSERT INTO pa_asks(id,bot_id,question,created_at) VALUES
		('ask',?,'Question','2026-01-01T10:00:01.250Z'),
		('other',?,'Other question','2026-01-01T10:00:01.500Z')`, ada.ID, ben.ID)
	env.exec(`INSERT INTO proxy_interactions(id,session_id,category,description) VALUES ('review',?,'command','Approval')`, ada.SessionID)
	for _, tc := range []struct {
		name, approvalAt, firstID string
		titles                    []string
	}{
		{"older ask", "2026-01-01 10:00:02", "ask", []string{"Question", "Approval"}},
		{"older approval", "2026-01-01 10:00:01", "review", []string{"Approval", "Question"}},
		{"same second", "2026-01-01 10:00:01.251", "ask", []string{"Question", "Approval"}},
		{"equal time by ID", "2026-01-01 10:00:01.250", "ask", []string{"Question", "Approval"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env.exec("UPDATE proxy_interactions SET created_at=? WHERE id='review'", tc.approvalAt)
			var view pa.BotActivityView
			get(t, "bots/"+ada.ID+"/activity", &view)
			if len(view.NeedsYou) != 2 || view.NeedsYou[0].ID != tc.firstID || view.NeedsYou[0].At > view.NeedsYou[1].At {
				t.Errorf("needsYou: %+v", view.NeedsYou)
			}
			var history struct {
				Items []struct {
					Text     string
					Decision *struct{ Target struct{ ChannelID string } }
				}
			}
			get(t, "channels/dm:"+ada.ID+"/history", &history)
			var titles []string
			for _, row := range history.Items {
				if row.Decision != nil {
					if row.Decision.Target.ChannelID != "dm:"+ada.ID {
						t.Fatal("wrong conversation target")
					}
					titles = append(titles, row.Text)
				}
			}
			if !slices.Equal(titles, tc.titles) {
				t.Errorf("open messages: %v, want %v", titles, tc.titles)
			}
		})
	}
	var directory struct {
		Items []struct {
			ChannelID string
			NeedsYou  int
		}
	}
	get(t, "channels", &directory)
	rows := directory.Items
	if len(rows) != 2 || rows[0].ChannelID != "dm:"+ada.ID || rows[0].NeedsYou != 2 || rows[1].ChannelID != "dm:"+ben.ID || rows[1].NeedsYou != 1 {
		t.Errorf("waiting conversations: %+v", rows)
	}
}

func TestTaskDecisionsOrderedBeforePaging(t *testing.T) {
	env := newDeliveryEnv(t)
	bot := env.bot("Ada")
	first := env.job(bot, "First")
	env.exec(`INSERT INTO pa_asks(id,bot_id,job_id,question,created_at) VALUES ('ask',?,?,'Ready?','2026-01-01T10:00:00Z')`, bot.ID, first.ID)
	env.clock.advance(time.Second)
	second := env.job(bot, "Second")
	worker := env.worker(bot, "Build")
	env.request(worker.SessionID, "review")
	env.exec(`UPDATE proxy_interactions SET created_at='2026-01-01 10:00:01' WHERE id='review'`)
	env.exec(`INSERT INTO inbox_items (id,source_kind,status,title,target_json,display_json,actions_json)
		VALUES ('approval:review','session.approval','pending','Run','{}','{}','[]')`)
	cursor := ""
	for _, id := range []string{first.ID, second.ID} {
		items, next, err := env.eng.ListTaskProjections(t.Context(), bot.ID, cursor, 1)
		if err != nil || len(items) != 1 || items[0].TaskID != id || items[0].OwnerDecision == nil {
			t.Fatalf("page %q: %+v, %v; want %s", cursor, items, err, id)
		}
		cursor = next
	}

	// The Web treats both fields on one task as aliases for one question.
	env.exec("UPDATE pa_asks SET job_id=? WHERE id='ask'", second.ID)
	task, err := env.eng.GetTaskProjection(t.Context(), bot.ID, second.ID)
	if err != nil || task.OwnerDecision == nil || task.OwnerDecision.OccurrenceID != "ask" || task.Decision != nil {
		t.Fatalf("expected only the older ask on the task: %+v, %v", task, err)
	}
	env.exec("UPDATE pa_asks SET status='answered' WHERE id='ask'")
	task, err = env.eng.GetTaskProjection(t.Context(), bot.ID, second.ID)
	if err != nil || task.OwnerDecision == nil || task.Decision == nil || task.Decision.InteractionID != "review" || task.OwnerDecision.OccurrenceID != task.Decision.OccurrenceID {
		t.Fatalf("expected the next approval after answering: %+v, %v", task, err)
	}
}
