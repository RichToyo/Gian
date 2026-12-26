package schedule_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/schedule"
)

func TestScheduleMetadataLifecycle(t *testing.T) {
	ctx := context.Background()
	eng, db, _, disp := setupScheduleEnv(t, time.Now())
	if _, err := db.Writer().Exec(`INSERT INTO sessions (id, executor) VALUES ('worker', 'codex')`); err != nil {
		t.Fatal(err)
	}
	s, err := eng.Create(ctx, schedule.CreateScheduleRequest{
		ControlSessionID: "worker", CreatedBy: "actor", Name: "Check", Prompt: "Check status",
		Trigger: schedule.ScheduleTrigger{Kind: "cron", Expression: "0 9 * * *"}, Timezone: "UTC",
	})
	check := func(s schedule.Schedule, err error, status, reason string) {
		t.Helper()
		if err != nil || s.CreatedBy != "actor" || s.Status != status ||
			(reason == "" && s.StatusReason != nil) ||
			(reason != "" && (s.StatusReason == nil || *s.StatusReason != reason)) {
			t.Fatalf("want %s/%q by actor, got %+v err=%v", status, reason, s, err)
		}
	}
	check(s, err, "active", "")
	s, err = eng.Pause(ctx, s.ID, &s.Revision)
	check(s, err, "paused", "manual")
	name := "Renamed"
	s, err = eng.Update(ctx, s.ID, schedule.UpdateScheduleRequest{Name: &name})
	check(s, err, "paused", "manual")
	s, err = eng.Resume(ctx, s.ID, &s.Revision)
	check(s, err, "active", "")

	for _, blocked := range []bool{false, true} {
		if blocked {
			if _, err := db.Writer().Exec(`UPDATE sessions SET archived=1 WHERE id='worker'`); err != nil {
				t.Fatal(err)
			}
		}
		disp.failNext = true
		run, err := eng.RunNow(ctx, s.ID)
		if err != nil || run.Status != "failed" {
			t.Fatalf("expected failed dispatch: %+v err=%v", run, err)
		}
		got, err := eng.Get(ctx, s.ID)
		if !blocked {
			check(got, err, "active", "")
			continue
		}
		check(got, err, "paused", "lifecycle_blocked")
		if got.NextRunAt != "" {
			t.Fatal("blocked schedule retained a next run")
		}
	}
}

func TestScheduleMetadataLegacyAndManualOverride(t *testing.T) {
	ctx := context.Background()
	eng, db, _, _ := setupScheduleEnv(t, time.Now())
	if _, err := db.Writer().Exec(`
		INSERT INTO schedules (id, name, prompt, trigger_json, status)
		VALUES ('imported', 'Check', 'Run', '{"kind":"cron","expression":"0 9 * * *"}', 'paused');
		INSERT INTO config (key, value) VALUES ('import.legacy_meta.schedule.imported',
			'{"creator_actor_id":"legacy-actor","status_reason":"invalid_definition"}');
	`); err != nil {
		t.Fatal(err)
	}
	s, err := eng.Get(ctx, "imported")
	if err != nil || s.CreatedBy != "legacy-actor" || s.StatusReason == nil || *s.StatusReason != "invalid_definition" {
		t.Fatalf("missing imported metadata: %+v err=%v", s, err)
	}
	s, err = eng.Resume(ctx, s.ID, &s.Revision)
	if err != nil || s.StatusReason != nil || s.CreatedBy != "legacy-actor" {
		t.Fatalf("unexpected resumed metadata: %+v err=%v", s, err)
	}
	s, err = eng.Pause(ctx, s.ID, &s.Revision)
	if err != nil || s.StatusReason == nil || *s.StatusReason != "manual" || s.CreatedBy != "legacy-actor" {
		t.Fatalf("stale imported reason: %+v err=%v", s, err)
	}
}

func TestScheduleMetadataHTTP(t *testing.T) {
	eng, db, _, disp := setupScheduleEnv(t, time.Now())
	if _, err := db.Writer().Exec(`INSERT INTO sessions (id, executor) VALUES ('http-session', 'codex')`); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	eng.RegisterRoutes(mux)
	request := func(method, path, body string, code int) map[string]any {
		t.Helper()
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(method, "/api/schedules"+path, strings.NewReader(body)))
		var obj map[string]any
		if rec.Code != code || json.Unmarshal(rec.Body.Bytes(), &obj) != nil {
			t.Fatalf("%s %s: %d %s", method, path, rec.Code, rec.Body.String())
		}
		return obj
	}
	check := func(obj map[string]any, status string, reason any) {
		t.Helper()
		got, ok := obj["status_reason"]
		if !ok || got != reason || obj["status"] != status || obj["created_by"] != "owner" {
			t.Fatalf("want %s/%v by owner, got %v", status, reason, obj)
		}
		if trigger := obj["trigger"].(map[string]any); len(trigger) != 2 {
			t.Fatalf("private metadata leaked into trigger: %v", trigger)
		}
	}
	created := request("POST", "", `{"name":"Check","prompt":"Run","timezone":"UTC",
		"control_session_id":"http-session","trigger":{"kind":"cron","expression":"0 9 * * *"}}`, 201)
	check(created, "active", nil)
	path := "/" + created["id"].(string)
	check(request("POST", path+"/pause", "{}", 200), "paused", "manual")
	check(request("POST", path+"/resume", "{}", 200), "active", nil)
	if _, err := db.Writer().Exec(`UPDATE sessions SET status='closed' WHERE id='http-session'`); err != nil {
		t.Fatal(err)
	}
	disp.failNext = true
	run := request("POST", path+"/run", "{}", 200)["run"].(map[string]any)
	if run["status"] != "failed" {
		t.Fatalf("expected failed run, got %v", run)
	}
	items := request("GET", "?status=paused", "", 200)["schedules"].([]any)
	if len(items) != 1 {
		t.Fatalf("expected one paused schedule, got %d", len(items))
	}
	check(items[0].(map[string]any), "paused", "lifecycle_blocked")
	if _, err := db.Writer().Exec(`UPDATE sessions SET status='idle' WHERE id='http-session'`); err != nil {
		t.Fatal(err)
	}
	check(request("POST", path+"/resume", "{}", 200), "active", nil)
}
