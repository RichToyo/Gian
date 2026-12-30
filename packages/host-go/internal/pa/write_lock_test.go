package pa_test

import (
	"context"
	"database/sql"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func TestSendWorkerFollowupBeginTxFailureReleasesWriter(t *testing.T) {
	env := newDeliveryEnv(t)
	bot := env.bot("Ada")
	env.job(bot, "Release")
	worker := env.worker(bot, "Build")
	env.workerDone(worker.SessionID, "completed", "Built")
	target, err := env.db.Sessions().Get(context.Background(), worker.SessionID)
	if err != nil {
		t.Fatal(err)
	}

	// Cancel after the ownership reads, when the assignment timestamp is sampled.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	engine, err := pa.NewEngine(pa.EngineOptions{DB: env.db, DataDir: env.dir, Sessions: env.drv, Clock: func() time.Time {
		cancel()
		return time.Now()
	}})
	if err != nil {
		t.Fatal(err)
	}
	req := pa.SendMessageRequest{Text: "Run the tests"}
	if _, err := engine.SendWorkerFollowup(ctx, bot.SessionID, target, req); err != context.Canceled {
		t.Fatalf("got %v, want the original context.Canceled", err)
	}
	done := make(chan error, 1)
	go func() {
		_, err := engine.SendWorkerFollowup(context.Background(), bot.SessionID, target, req)
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("follow-up could not reacquire the writer")
	}
}

type panicSessionCreator struct{ *pa.SQLiteSessionDriver }

func (p panicSessionCreator) CreateSessionTx(context.Context, *sql.Tx, pa.CreateSessionRequest) (storage.Session, error) {
	panic("session creation failed")
}

func TestCreateBotPanicReleasesWriterAndTransaction(t *testing.T) {
	_, db, _, dir := setupPATestEnv(t)
	engine, err := pa.NewEngine(pa.EngineOptions{DB: db, DataDir: dir, Sessions: panicSessionCreator{pa.NewSQLiteSessionDriver(db)}})
	if err != nil {
		t.Fatal(err)
	}
	func() {
		defer func() {
			if got := recover(); got != "session creation failed" {
				t.Fatalf("unexpected panic: %v", got)
			}
		}()
		_, _ = engine.CreateBot(context.Background(), pa.CreateBotRequest{Name: "Ada", AgentID: "agent-claude"})
	}()
	if db.Writer().Stats().InUse != 0 {
		t.Fatal("writer transaction still open")
	}
	done := make(chan error, 1)
	go func() { done <- engine.DeleteBot(context.Background(), "missing") }()
	select {
	case err := <-done:
		if err != pa.ErrNotFound {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("writer remained locked after panic")
	}
}
