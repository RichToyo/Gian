package pa_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/connector"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/schedule"
)

func TestLifecycleWorkerOutcomesStatsAndStallMetadata(t *testing.T) {
	e, db, _, _ := setupPATestEnv(t)
	bot := newContextBot(t, e)
	job := contextJob(t, e, bot.ID)
	delegate := func(title string) pa.DelegateResult {
		result, err := e.Delegate(t.Context(), bot.ID, pa.DelegateRequest{RouteRequest: pa.RouteRequest{Difficulty: "simple", AgentID: "agent-claude"}, JobID: job.ID, Title: title, Spec: "Review the work", Reason: "Independent evidence"})
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	a, b := delegate("First"), delegate("Second")
	status := func() pa.StatusFull {
		v, err := e.GetStatus(t.Context(), bot.ID, pa.StatusRequest{Mode: "full"})
		if err != nil {
			t.Fatal(err)
		}
		return v.(pa.StatusFull)
	}
	initial := status().Jobs[0]
	if initial.ActiveWorkers != 2 || initial.CompletedWorkers != 0 || initial.FailedWorkers != 0 || initial.LastWorkerAt == nil || initial.StaleCandidate {
		t.Fatalf("initial stats: %+v", initial)
	}
	old := time.Now().Add(-time.Hour).UTC().Format(time.RFC3339Nano)
	for _, q := range []string{`UPDATE pa_assignments SET updated_at=? WHERE session_id=?`, `UPDATE sessions SET updated_at=? WHERE id=?`, `UPDATE events SET created_at=? WHERE session_id=?`} {
		if _, err := db.Writer().ExecContext(t.Context(), q, old, a.SessionID); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.Writer().ExecContext(t.Context(), `INSERT INTO proxy_interactions(id,session_id,category,status) VALUES('pending-lifecycle',?,'question','pending')`, a.SessionID); err != nil {
		t.Fatal(err)
	}
	if err := e.ReportStalledWorkers(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := e.ReportStalledWorkers(t.Context()); err != nil {
		t.Fatal(err)
	}
	var activity string
	var pending bool
	var count int
	if err := db.Reader().QueryRowContext(t.Context(), `SELECT json_extract(payload_json,'$.lastActivityAt'),json_extract(payload_json,'$.hasPendingInteraction'),COUNT(*) FROM pa_events WHERE assignment_id=? AND kind='worker.stalled'`, a.AssignmentID).Scan(&activity, &pending, &count); err != nil || activity == "" || !pending || count != 1 {
		t.Fatalf("stall: %q %v %d %v", activity, pending, count, err)
	}
	worker, err := e.GetAssignment(t.Context(), a.AssignmentID)
	if err != nil || worker.LastActivityAt == nil || !worker.HasPendingInteraction {
		t.Fatalf("worker metadata: %+v %v", worker, err)
	}
	if _, err := db.Writer().ExecContext(t.Context(), `UPDATE proxy_interactions SET status='resolved' WHERE id='pending-lifecycle'`); err != nil {
		t.Fatal(err)
	}
	if err := e.ReportStalledWorkers(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := db.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM pa_events WHERE assignment_id=? AND kind='worker.stalled'`, a.AssignmentID).Scan(&count); err != nil || count != 2 {
		t.Fatalf("interaction state change: %d %v", count, err)
	}
	if _, _, err := e.CompleteAssignment(t.Context(), a.AssignmentID, "completed", "Checks passed"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := e.CompleteAssignment(t.Context(), b.AssignmentID, "failed", "One check failed"); err != nil {
		t.Fatal(err)
	}
	after := status().Jobs[0]
	if after.Status != "open" || after.ActiveWorkers != 0 || after.CompletedWorkers != 1 || after.FailedWorkers != 1 || after.LastWorkerAt == nil {
		t.Fatalf("worker completion is not acceptance: %+v", after)
	}
	if err := db.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM pa_events WHERE job_id=? AND kind='work.progress' AND json_extract(payload_json,'$.source')='worker_outcome' AND json_extract(payload_json,'$.note')<>''`, job.ID).Scan(&count); err != nil || count != 2 {
		t.Fatalf("outcome notes: %d %v", count, err)
	}
}

func TestLifecycleStaleCleanupAndConcurrentCancel(t *testing.T) {
	e, db, _, dir := setupPATestEnv(t)
	bot := newContextBot(t, e)
	job := contextJob(t, e, bot.ID)
	if _, _, err := e.CancelStaleJob(t.Context(), job.ID); !errors.Is(err, pa.ErrConflict) {
		t.Fatalf("fresh stale cleanup: %v", err)
	}
	old := time.Now().Add(-48 * time.Hour).UTC().Format(time.RFC3339Nano)
	if _, err := db.Writer().ExecContext(t.Context(), `UPDATE pa_jobs SET updated_at=? WHERE id=?`, old, job.ID); err != nil {
		t.Fatal(err)
	}
	// Use a small custom threshold to verify the configurable host option too.
	custom, err := pa.NewEngine(pa.EngineOptions{DB: db, DataDir: dir, StaleJobAfter: time.Hour})
	if err != nil {
		t.Fatal(err)
	}
	v, err := custom.GetStatus(t.Context(), bot.ID, pa.StatusRequest{Mode: "full"})
	if err != nil {
		t.Fatal(err)
	}
	stale := v.(pa.StatusFull).Jobs[0]
	if !stale.StaleCandidate || stale.LastWorkerAt != nil {
		t.Fatalf("stale observation: %+v", stale)
	}
	var wg sync.WaitGroup
	for range 10 {
		wg.Go(func() {
			got, _, err := custom.CancelStaleJob(t.Context(), job.ID)
			if err != nil || got.Status != "cancelled" {
				t.Errorf("idempotent stale cancel: %+v %v", got, err)
			}
		})
	}
	wg.Wait()
	var count int
	if err := db.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM pa_events WHERE job_id=? AND kind='work.cancelled'`, job.ID).Scan(&count); err != nil || count != 1 {
		t.Fatalf("cancel events: %d %v", count, err)
	}
	active := contextJob(t, e, bot.ID)
	worker, err := e.Delegate(t.Context(), bot.ID, pa.DelegateRequest{RouteRequest: pa.RouteRequest{Difficulty: "simple", AgentID: "agent-claude"}, JobID: active.ID, Title: "Active", Spec: "Review", Reason: "Evidence"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(t.Context(), `UPDATE pa_jobs SET updated_at=? WHERE id=?`, old, active.ID); err != nil {
		t.Fatal(err)
	}
	if _, _, err := e.CancelStaleJob(t.Context(), active.ID); !errors.Is(err, pa.ErrConflict) {
		t.Fatalf("active stale cleanup: %v", err)
	}
	assignment, err := e.GetAssignment(t.Context(), worker.AssignmentID)
	if err != nil || assignment.Status != "running" {
		t.Fatalf("unsafe cleanup stopped Worker: %+v %v", assignment, err)
	}
}

func TestLifecycleConnectorDeadlineCancellationAndIsolation(t *testing.T) {
	e, db, _, dir := setupPATestEnv(t)
	bot := newContextBot(t, e)
	scheduler, err := schedule.NewEngine(schedule.EngineOptions{DB: db})
	if err != nil {
		t.Fatal(err)
	}
	e.SetDeadlineScheduler(scheduler)
	conn, err := connector.NewService(connector.ServiceOptions{DB: db, DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	binding, err := conn.CreateBinding(t.Context(), bot.ID, connector.CreateBindingRequest{Name: "Build watcher"})
	if err != nil {
		t.Fatal(err)
	}
	other, err := conn.CreateBinding(t.Context(), bot.ID, connector.CreateBindingRequest{Name: "Other watcher"})
	if err != nil {
		t.Fatal(err)
	}
	set := func(bindingID, kind string) pa.DeadlineResult {
		result, err := e.ScheduleDeadline(t.Context(), bot.ID, pa.DeadlineRequest{DueAt: time.Now().Add(time.Hour).UTC().Format(time.RFC3339), Note: "Check build", CancelOnConnectorBindingID: bindingID, CancelOnEventKind: kind})
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	anyEvent, filtered, otherBound, unrelated := set(binding.Binding.ID, ""), set(binding.Binding.ID, "build.done"), set(other.Binding.ID, ""), set("", "")
	ingest := func(id, kind string) {
		raw := []byte(fmt.Sprintf(`{"id":%q,"kind":%q,"data":{}}`, id, kind))
		if _, err := conn.IngestEvent(t.Context(), binding.Binding, raw); err != nil {
			t.Fatal(err)
		}
	}
	assertStatus := func(id, want string) {
		got, err := scheduler.Get(t.Context(), id)
		if err != nil || got.Status != want {
			t.Fatalf("deadline %s: %+v %v", id, got, err)
		}
	}
	ingest("started", "build.started")
	assertStatus(anyEvent.TimerID, "archived")
	assertStatus(filtered.TimerID, "active")
	assertStatus(otherBound.TimerID, "active")
	assertStatus(unrelated.TimerID, "active")
	ingest("finished", "build.done")
	ingest("finished", "build.done")
	assertStatus(filtered.TimerID, "archived")
	assertStatus(otherBound.TimerID, "active")
	assertStatus(unrelated.TimerID, "active")
	var raw string
	var count int
	if err := db.Reader().QueryRowContext(t.Context(), `SELECT payload_json FROM pa_events WHERE kind='deadline.cancelled' AND json_extract(payload_json,'$.timer_id')=?`, filtered.TimerID).Scan(&raw); err != nil {
		t.Fatal(err)
	}
	var audit map[string]any
	if err := json.Unmarshal([]byte(raw), &audit); err != nil {
		t.Fatal(err)
	}
	if audit["cancelled_by_event_id"] != "finished" || audit["binding_id"] != binding.Binding.ID || audit["cancelled_at"] == "" {
		t.Fatalf("audit: %s", raw)
	}
	if err := db.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM pa_events WHERE kind='deadline.cancelled' AND json_extract(payload_json,'$.timer_id')=?`, filtered.TimerID).Scan(&count); err != nil || count != 1 {
		t.Fatalf("cancel audit duplicates: %d %v", count, err)
	}
	second := newContextBot(t, e)
	if _, err := e.ScheduleDeadline(t.Context(), second.ID, pa.DeadlineRequest{DueAt: time.Now().Add(time.Hour).UTC().Format(time.RFC3339), Note: "Other bot", CancelOnConnectorBindingID: binding.Binding.ID}); !errors.Is(err, pa.ErrPermissionDenied) {
		t.Fatalf("cross-bot binding: %v", err)
	}
	if _, err := e.ScheduleDeadline(t.Context(), bot.ID, pa.DeadlineRequest{DueAt: time.Now().Add(time.Hour).UTC().Format(time.RFC3339), Note: "Invalid", CancelOnEventKind: "build.done"}); !errors.Is(err, pa.ErrInvalidArgument) {
		t.Fatalf("kind without binding: %v", err)
	}
	// An expired binding can still be visible before maintenance; the transactional
	// rejection must remain a PA permission error rather than an internal error.
	if _, err := db.Writer().ExecContext(t.Context(), `UPDATE pa_connector_lifecycle SET expires_at='2020-01-01T00:00:00.000000000Z' WHERE binding_id=?`, other.Binding.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := e.ScheduleDeadline(t.Context(), bot.ID, pa.DeadlineRequest{DueAt: time.Now().Add(time.Hour).UTC().Format(time.RFC3339), Note: "Expired watcher", CancelOnConnectorBindingID: other.Binding.ID}); !errors.Is(err, pa.ErrPermissionDenied) {
		t.Fatalf("expired binding error code: %v", err)
	}
	// Bypass PA validation to verify the scheduler transaction itself fails closed.
	if _, _, err := scheduler.ScheduleConnectorDeadline(t.Context(), second.ID, second.SessionID, time.Now().Add(time.Hour).UTC().Format(time.RFC3339), "Other bot", "", "", binding.Binding.ID, ""); !errors.Is(err, schedule.ErrPermissionDenied) {
		t.Fatalf("scheduler cross-bot binding: %v", err)
	}
}

func TestLifecycleCancelRetryDoesNotReplaySessionCleanup(t *testing.T) {
	e, _, _, _ := setupPATestEnv(t)
	bot := newContextBot(t, e)
	job := contextJob(t, e, bot.ID)
	worker, err := e.Delegate(t.Context(), bot.ID, pa.DelegateRequest{RouteRequest: pa.RouteRequest{Difficulty: "simple", AgentID: "agent-claude"}, JobID: job.ID, Title: "Worker", Spec: "Review", Reason: "Evidence"})
	if err != nil {
		t.Fatal(err)
	}
	var cleanups atomic.Int32
	e.SetOnAssignmentEnded(func(_ context.Context, _, sessionID, _ string) {
		if sessionID != worker.SessionID {
			t.Error("unrelated session cleanup")
		}
		cleanups.Add(1)
	})
	if _, _, err := e.CancelJob(t.Context(), job.ID); err != nil {
		t.Fatal(err)
	}
	if cleanups.Load() != 1 {
		t.Fatalf("initial cleanup calls=%d", cleanups.Load())
	}
	// The Worker session may now hold resources for later work. Repeated closure
	// must not revoke those resources through a session-wide cleanup callback.
	if _, _, err := e.CancelJob(t.Context(), job.ID); err != nil {
		t.Fatal(err)
	}
	if cleanups.Load() != 1 {
		t.Fatalf("duplicate cancel replayed cleanup: %d", cleanups.Load())
	}
}

func TestLifecycleStaleCleanupDoesNotEndCompletedWorkerResources(t *testing.T) {
	e, db, _, dir := setupPATestEnv(t)
	bot := newContextBot(t, e)
	job := contextJob(t, e, bot.ID)
	worker, err := e.Delegate(t.Context(), bot.ID, pa.DelegateRequest{RouteRequest: pa.RouteRequest{Difficulty: "simple", AgentID: "agent-claude"}, JobID: job.ID, Title: "Prior work", Spec: "Review", Reason: "Evidence"})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := e.CompleteAssignment(t.Context(), worker.AssignmentID, "completed", "Reviewed"); err != nil {
		t.Fatal(err)
	}
	later, err := pa.NewEngine(pa.EngineOptions{DB: db, DataDir: dir, Clock: func() time.Time { return time.Now().Add(48 * time.Hour) }})
	if err != nil {
		t.Fatal(err)
	}
	var cleanups atomic.Int32
	later.SetOnAssignmentEnded(func(context.Context, string, string, string) { cleanups.Add(1) })
	if _, _, err := later.CancelStaleJob(t.Context(), job.ID); err != nil {
		t.Fatal(err)
	}
	if cleanups.Load() != 0 {
		t.Fatalf("stale cleanup touched a completed Worker's later resources: %d", cleanups.Load())
	}
}

func TestLifecycleRESTCancelJobStaleOnly(t *testing.T) {
	e, db, _, _ := setupPATestEnv(t)
	bot := newContextBot(t, e)
	mux := http.NewServeMux()
	e.RegisterRoutes(mux)

	old := time.Now().Add(-48 * time.Hour).UTC().Format(time.RFC3339Nano)
	postCancel := func(jobID, query, body string) *httptest.ResponseRecorder {
		var req *http.Request
		if body == "" {
			req = httptest.NewRequest(http.MethodPost, "/api/pa/jobs/"+jobID+"/cancel"+query, nil)
		} else {
			req = httptest.NewRequest(http.MethodPost, "/api/pa/jobs/"+jobID+"/cancel"+query, strings.NewReader(body))
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		return rec
	}

	// 1. Active worker job (even if old) must be rejected with 409 and never stop the worker.
	activeJob := contextJob(t, e, bot.ID)
	worker, err := e.Delegate(t.Context(), bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "simple", AgentID: "agent-claude"},
		JobID:        activeJob.ID,
		Title:        "Active Worker",
		Spec:         "Keep running",
		Reason:       "Verify stale_only never stops active workers",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(t.Context(), `UPDATE pa_jobs SET updated_at=? WHERE id=?`, old, activeJob.ID); err != nil {
		t.Fatal(err)
	}
	var endedCalls atomic.Int32
	e.SetOnAssignmentEnded(func(context.Context, string, string, string) { endedCalls.Add(1) })

	activeCases := []struct {
		name  string
		query string
		body  string
	}{
		{name: "json body stale_only true", body: `{"stale_only": true}`},
		{name: "query stale_only true", query: "?stale_only=true"},
		{name: "body true overrides query false", query: "?stale_only=false", body: `{"stale_only": true}`},
		{name: "query true with empty json object", query: "?stale_only=true", body: `{}`},
	}
	for _, tc := range activeCases {
		t.Run("active_worker/"+tc.name, func(t *testing.T) {
			rec := postCancel(activeJob.ID, tc.query, tc.body)
			if rec.Code != http.StatusConflict {
				t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
			}
			var errResp map[string]string
			if err := json.Unmarshal(rec.Body.Bytes(), &errResp); err != nil {
				t.Fatal(err)
			}
			if errResp["code"] != "stale_only_conflict" || errResp["error"] == "" {
				t.Fatalf("unexpected conflict response: %+v", errResp)
			}
			var workerTurnStatus string
			if err := db.Reader().QueryRowContext(t.Context(), `SELECT status FROM turns WHERE session_id=?`, worker.SessionID).Scan(&workerTurnStatus); err != nil {
				t.Fatal(err)
			}
			if workerTurnStatus != "running" {
				t.Fatalf("stale_only stopped active worker turn: %q", workerTurnStatus)
			}
			assignment, err := e.GetAssignment(t.Context(), worker.AssignmentID)
			if err != nil || assignment.Status != "running" {
				t.Fatalf("stale_only altered active assignment: %+v %v", assignment, err)
			}
			if endedCalls.Load() != 0 {
				t.Fatalf("stale_only triggered assignment cleanup: %d", endedCalls.Load())
			}
		})
	}

	// 2. Fresh (non-stale) job with zero active workers must be rejected with 409.
	freshJob := contextJob(t, e, bot.ID)
	freshCases := []struct {
		name  string
		query string
		body  string
	}{
		{name: "json body stale_only true", body: `{"stale_only": true}`},
		{name: "query stale_only true", query: "?stale_only=true"},
	}
	for _, tc := range freshCases {
		t.Run("fresh_job/"+tc.name, func(t *testing.T) {
			rec := postCancel(freshJob.ID, tc.query, tc.body)
			if rec.Code != http.StatusConflict {
				t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
			}
			var errResp map[string]string
			if err := json.Unmarshal(rec.Body.Bytes(), &errResp); err != nil {
				t.Fatal(err)
			}
			if errResp["code"] != "stale_only_conflict" || errResp["error"] == "" {
				t.Fatalf("unexpected conflict response: %+v", errResp)
			}
			var status string
			if err := db.Reader().QueryRowContext(t.Context(), `SELECT status FROM pa_jobs WHERE id=?`, freshJob.ID).Scan(&status); err != nil {
				t.Fatal(err)
			}
			if status != "open" {
				t.Fatalf("fresh job status changed to %q", status)
			}
		})
	}

	// 3. Stale jobs with zero active workers cancel cleanly and remain idempotent on retry.
	staleSuccessCases := []struct {
		name  string
		query string
		body  string
	}{
		{name: "json body stale_only true", body: `{"stale_only": true}`},
		{name: "query stale_only true", query: "?stale_only=true"},
	}
	for _, tc := range staleSuccessCases {
		t.Run("stale_job/"+tc.name, func(t *testing.T) {
			staleJob := contextJob(t, e, bot.ID)
			if _, err := db.Writer().ExecContext(t.Context(), `UPDATE pa_jobs SET updated_at=? WHERE id=?`, old, staleJob.ID); err != nil {
				t.Fatal(err)
			}
			for attempt := range 2 {
				rec := postCancel(staleJob.ID, tc.query, tc.body)
				if rec.Code != http.StatusOK {
					t.Fatalf("attempt %d status=%d body=%s", attempt, rec.Code, rec.Body.String())
				}
				var resp struct {
					Job        pa.Job   `json:"job"`
					StopErrors []string `json:"stopErrors"`
				}
				if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
					t.Fatal(err)
				}
				if resp.Job.Status != "cancelled" || len(resp.StopErrors) != 0 {
					t.Fatalf("attempt %d unexpected response: %+v", attempt, resp)
				}
			}
			var cancelEvents int
			if err := db.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM pa_events WHERE job_id=? AND kind='work.cancelled'`, staleJob.ID).Scan(&cancelEvents); err != nil || cancelEvents != 1 {
				t.Fatalf("expected 1 cancel event, got %d (%v)", cancelEvents, err)
			}
		})
	}

	// 4. Precedence and default behavior for non-stale cancellation.
	precedenceCases := []struct {
		name  string
		query string
		body  string
	}{
		{name: "empty body defaults to false"},
		{name: "body false overrides query true", query: "?stale_only=true", body: `{"stale_only": false}`},
	}
	for _, tc := range precedenceCases {
		t.Run("precedence/"+tc.name, func(t *testing.T) {
			job := contextJob(t, e, bot.ID)
			rec := postCancel(job.ID, tc.query, tc.body)
			if rec.Code != http.StatusOK {
				t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
			}
			var resp struct {
				Job pa.Job `json:"job"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
				t.Fatal(err)
			}
			if resp.Job.Status != "cancelled" {
				t.Fatalf("expected cancelled job, got %+v", resp.Job)
			}
		})
	}

	// 5. Invalid query or body values return 400 Bad Request.
	invalidCases := []struct {
		name  string
		query string
		body  string
	}{
		{name: "malformed json", body: `{bad`},
		{name: "json null body", body: `null`},
		{name: "json array body", body: `[]`},
		{name: "trailing json tokens", body: `{"stale_only": true} {}`},
		{name: "string stale_only in body", body: `{"stale_only": "true"}`},
		{name: "number stale_only in body", body: `{"stale_only": 1}`},
		{name: "null stale_only in body", body: `{"stale_only": null}`},
		{name: "invalid query boolean", query: "?stale_only=notabool"},
		{name: "empty query boolean", query: "?stale_only="},
		{name: "duplicate query param", query: "?stale_only=true&stale_only=false"},
		{name: "invalid query with valid body", query: "?stale_only=bogus", body: `{"stale_only": true}`},
		{name: "valid query with invalid body", query: "?stale_only=true", body: `{"stale_only": "yes"}`},
	}
	for _, tc := range invalidCases {
		t.Run("invalid/"+tc.name, func(t *testing.T) {
			rec := postCancel(freshJob.ID, tc.query, tc.body)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
			}
			var errResp map[string]string
			if err := json.Unmarshal(rec.Body.Bytes(), &errResp); err != nil {
				t.Fatal(err)
			}
			if errResp["code"] != "invalid_argument" || errResp["error"] == "" {
				t.Fatalf("unexpected 400 response: %+v", errResp)
			}
		})
	}
}

func TestLifecycleRESTDeadlinesNoteField(t *testing.T) {
	e, db, _, _ := setupPATestEnv(t)
	bot := newContextBot(t, e)
	scheduler, err := schedule.NewEngine(schedule.EngineOptions{DB: db})
	if err != nil {
		t.Fatal(err)
	}
	e.SetDeadlineScheduler(scheduler)

	shortNote := "Check release build"
	longNote := "Verify the full staging deployment, smoke-test webhook delivery, and confirm zero regressions before cutting the final release tag"
	fallbackNote := "Direct scheduler reminder"

	shortRes, err := e.ScheduleDeadline(t.Context(), bot.ID, pa.DeadlineRequest{
		DueAt: time.Now().Add(time.Hour).UTC().Format(time.RFC3339),
		Note:  shortNote,
	})
	if err != nil {
		t.Fatal(err)
	}
	longRes, err := e.ScheduleDeadline(t.Context(), bot.ID, pa.DeadlineRequest{
		DueAt: time.Now().Add(2 * time.Hour).UTC().Format(time.RFC3339),
		Note:  longNote,
	})
	if err != nil {
		t.Fatal(err)
	}
	directID, _, err := scheduler.ScheduleOneShotDeadline(t.Context(), bot.ID, bot.SessionID, time.Now().Add(3*time.Hour).UTC().Format(time.RFC3339), fallbackNote, "", "")
	if err != nil {
		t.Fatal(err)
	}

	mux := http.NewServeMux()
	e.RegisterRoutes(mux)

	wantNotes := map[string]string{
		shortRes.TimerID: shortNote,
		longRes.TimerID:  longNote,
		directID:         fallbackNote,
	}

	for _, prefix := range []string{"/api/pa/bots/", "/api/bots/"} {
		t.Run(prefix, func(t *testing.T) {
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, prefix+bot.ID+"/deadlines", nil))
			if rec.Code != http.StatusOK {
				t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
			}
			var body struct {
				Deadlines        []map[string]any `json:"deadlines"`
				PendingDeadlines int              `json:"pendingDeadlines"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatal(err)
			}
			if body.PendingDeadlines != len(wantNotes) || len(body.Deadlines) != len(wantNotes) {
				t.Fatalf("unexpected count: pending=%d len=%d body=%s", body.PendingDeadlines, len(body.Deadlines), rec.Body.String())
			}
			seen := map[string]string{}
			for _, item := range body.Deadlines {
				id, _ := item["timer_id"].(string)
				note, ok := item["note"].(string)
				if !ok {
					t.Fatalf("deadline %q missing string note field: %+v", id, item)
				}
				seen[id] = note
				for _, required := range []string{"timer_id", "note", "status", "metadata", "cancel_on_connector_binding_id", "cancel_on_event_kind", "cancelled_by_event_id", "cancelled_at"} {
					if _, exists := item[required]; !exists {
						t.Errorf("deadline %q missing field %q", id, required)
					}
				}
			}
			for id, want := range wantNotes {
				if got := seen[id]; got != want {
					t.Errorf("deadline %q note=%q, want %q", id, got, want)
				}
			}
		})
	}
}
