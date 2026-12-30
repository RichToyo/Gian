package pa_test

import (
	"context"
	"errors"
	"sync"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

func TestFinishWaitingWorkConcurrentRetries(t *testing.T) {
	ctx := context.Background()
	e, db, _, _ := setupPATestEnv(t)
	bot, err := e.CreateBot(ctx, pa.CreateBotRequest{Name: "Coordinator", AgentID: "agent-claude", WorkspaceID: "ws-1"})
	if err != nil {
		t.Fatal(err)
	}
	job, err := e.OpenWork(ctx, bot.ID, "Review", "Verify delivery")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(ctx, "UPDATE pa_jobs SET status='waiting' WHERE id=?", job.ID); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	start := make(chan struct{})
	for range 12 {
		wg.Go(func() {
			<-start
			got, err := e.FinishWork(ctx, bot.ID, job.ID, " Reviewed ", "")
			if err != nil || got.ID != job.ID || got.Status != "done" || got.Outcome != "succeeded" || got.Summary != "Reviewed" {
				t.Errorf("retry: %+v, %v", got, err)
			}
		})
	}
	close(start)
	wg.Wait()
	for _, different := range [][2]string{{"Reviewed", "failed"}, {"Different", "succeeded"}} {
		if _, err := e.FinishWork(ctx, bot.ID, job.ID, different[0], different[1]); !errors.Is(err, pa.ErrConflict) {
			t.Fatalf("conflicting finish: %v", err)
		}
	}
	var n int
	if err := db.Reader().QueryRowContext(ctx, "SELECT count(*) FROM pa_events WHERE job_id=? AND kind='work.finished'", job.ID).Scan(&n); err != nil || n != 1 {
		t.Fatalf("finish events=%d err=%v", n, err)
	}
}

func TestFinishResolvesOnlyLiveWorkAndRelevantReports(t *testing.T) {
	ctx := context.Background()
	e, db, _, _ := setupPATestEnv(t)
	bot, err := e.CreateBot(ctx, pa.CreateBotRequest{Name: "Supervisor", AgentID: "agent-claude"})
	if err != nil {
		t.Fatal(err)
	}
	open := func(title string) pa.Job {
		job, err := e.OpenWorkWithOrigin(ctx, bot.ID, title, "", nil)
		if err != nil {
			t.Fatal(err)
		}
		return job
	}
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := db.Writer().ExecContext(ctx, q, args...); err != nil {
			t.Fatal(err)
		}
	}
	a, b := open("First"), open("Second")
	exec("UPDATE pa_jobs SET status='waiting' WHERE id=?", a.ID)
	if _, err := e.FinishWork(ctx, bot.ID, "", "checked", ""); !errors.Is(err, pa.ErrConflict) {
		t.Fatalf("implicit selection ignored waiting item: %v", err)
	}
	exec(`INSERT INTO pa_events(id,bot_id,job_id,kind,turn_source,payload_json) VALUES ('other',?,?,'owner.message','dm','{}')`, bot.ID, b.ID)
	exec(`INSERT INTO pa_events(id,bot_id,job_id,kind,turn_source,payload_json) VALUES ('report',?,?,'worker.completed','dm','{"wake":true,"delivery_state":"delivered"}')`, bot.ID, a.ID)
	if _, err := e.FinishWork(ctx, bot.ID, a.ID, "checked", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := e.FinishWork(ctx, bot.ID, "", "checked", ""); !errors.Is(err, pa.ErrConflict) {
		t.Fatalf("unconsumed owner message: %v", err)
	}
	exec("DELETE FROM pa_events WHERE id='other'")
	exec("UPDATE pa_jobs SET status='waiting' WHERE id=?", b.ID)
	got, err := e.FinishWork(ctx, bot.ID, "", "checked", "")
	if err != nil || got.ID != b.ID {
		t.Fatalf("implicit waiting job: %+v, %v", got, err)
	}
	c := open("Cancelled")
	if _, _, err := e.CancelJob(ctx, c.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := e.FinishWork(ctx, bot.ID, c.ID, "checked", ""); !errors.Is(err, pa.ErrConflict) {
		t.Fatalf("cancelled job: %v", err)
	}
}
