package httpapi_test

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/connector"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/httpapi"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/schedule"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestPALifecycleAuthenticatedObservabilityAndCapabilities(t *testing.T) {
	dir := t.TempDir()
	db, err := sqlite.Open(t.Context(), sqlite.Options{Path: filepath.Join(dir, "test.db"), LogWriter: io.Discard})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	engine, err := pa.NewEngine(pa.EngineOptions{DB: db, DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(t.Context(), `INSERT INTO sessions(id,executor,name,status,session_type,archived) VALUES('observer-sess','codex','Observer','idle','pa_bot',0); INSERT INTO pa_bots(id,name,session_id) VALUES('observer','Observer','observer-sess'); INSERT INTO pa_jobs(id,bot_id,title,goal,status,updated_at) VALUES('old','observer','Review','','open','2020-01-01T00:00:00Z')`); err != nil {
		t.Fatal(err)
	}
	scheduler, err := schedule.NewEngine(schedule.EngineOptions{DB: db})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := scheduler.ScheduleOneShotDeadline(t.Context(), "observer", "observer-sess", time.Now().Add(time.Hour).UTC().Format(time.RFC3339), "Check build status", "", ""); err != nil {
		t.Fatal(err)
	}
	conn, err := connector.NewService(connector.ServiceOptions{DB: db, DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	ttl := int64(600)
	limit := 1
	if _, err := conn.CreateBinding(t.Context(), "observer", connector.CreateBindingRequest{Name: "Watcher", TTLSeconds: &ttl, MaxEvents: &limit}); err != nil {
		t.Fatal(err)
	}
	server := httpapi.NewHandler(httpapi.ServerDeps{Config: config.Config{Host: "127.0.0.1", AuthRequired: true, DesktopToken: "test-desktop"}, Store: db, ValidateToken: func(value string) (string, bool) { return "owner", value == "test-session" }, RegisterExtraRoutes: func(mux *http.ServeMux) { engine.RegisterRoutes(mux); conn.RegisterRoutes(mux) }})
	defer server.Close()
	request := func(path, desktop, session string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("GET", path, nil)
		if desktop != "" {
			req.Header.Set("X-Gian-Desktop-Token", desktop)
		}
		if session != "" {
			req.Header.Set("Authorization", "Bearer "+session)
		}
		rec := httptest.NewRecorder()
		server.ServeHTTP(rec, req)
		return rec
	}
	for _, prefix := range []string{"/api/pa/bots/observer/", "/api/bots/observer/"} {
		for _, suffix := range []string{"jobs", "workers", "deadlines", "connectors"} {
			path := prefix + suffix
			for _, credentials := range [][2]string{{"", ""}, {"test-desktop", ""}, {"test-desktop", "wrong"}} {
				if rec := request(path, credentials[0], credentials[1]); rec.Code != 401 {
					t.Fatalf("auth %s: %d", path, rec.Code)
				}
			}
			rec := request(path, "test-desktop", "test-session")
			if rec.Code != 200 {
				t.Fatalf("%s: %d %s", path, rec.Code, rec.Body)
			}
			var body map[string]any
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatal(err)
			}
			switch suffix {
			case "jobs":
				job := body["jobs"].([]any)[0].(map[string]any)
				for _, key := range []string{"activeWorkers", "completedWorkers", "failedWorkers", "lastWorkerAt", "staleCandidate"} {
					if _, ok := job[key]; !ok {
						t.Errorf("missing job field %s", key)
					}
				}
				if job["staleCandidate"] != true {
					t.Fatalf("stale candidate: %+v", job)
				}
			case "workers":
				if body["activeWorkers"] != float64(0) {
					t.Fatalf("workers: %+v", body)
				}
			case "deadlines":
				if body["pendingDeadlines"] != float64(1) {
					t.Fatalf("deadlines: %+v", body)
				}
				deadline := body["deadlines"].([]any)[0].(map[string]any)
				if deadline["note"] != "Check build status" {
					t.Fatalf("deadline note: %+v", deadline)
				}
			case "connectors":
				binding := body["bindings"].([]any)[0].(map[string]any)
				if binding["max_events"] != float64(1) || binding["accepted_events"] != float64(0) || binding["expires_at"] == nil {
					t.Fatalf("connector: %+v", binding)
				}
			}
		}
	}
	for _, path := range []string{"/health", "/api/capabilities"} {
		rec := request(path, "test-desktop", "test-session")
		var body struct {
			Features map[string]any `json:"features"`
		}
		if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &body) != nil || body.Features["paLifecycleV2"] != true {
			t.Fatalf("feature gate %s: %d %s", path, rec.Code, rec.Body)
		}
	}
	for _, suffix := range []string{"jobs", "workers", "deadlines"} {
		if rec := request("/api/pa/bots/missing/"+suffix, "test-desktop", "test-session"); rec.Code != 404 {
			t.Fatalf("missing bot: %d", rec.Code)
		}
	}
}
