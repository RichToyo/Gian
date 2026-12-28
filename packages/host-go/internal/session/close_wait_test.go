package session

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// closeInTime closes the manager and fails if that goes on long after the end of ctx.
func closeInTime(ctx context.Context, t *testing.T, m *Manager) error {
	t.Helper()
	closed := make(chan error, 1)
	go func() { closed <- m.Close(ctx) }()
	select {
	case err := <-closed:
		return err
	case <-time.After(10 * time.Second):
		t.Fatal("Close waits for background work without its time limit")
		return nil
	}
}

// A waiting message that can't go on, because something else in its session hangs.
func TestCloseEndsWithItsContextAndNamesTheWork(t *testing.T) {
	t.Parallel()
	e := newQueueEnv(t)
	lanes := func() int { e.queue.mu.Lock(); defer e.queue.mu.Unlock(); return len(e.queue.lanes) }
	waitUntil(t, 5*time.Second, func() bool { return lanes() == 0 }, "the new session's queue is done")
	unlock := e.lockSessionOp(e.sess.ID)
	e.startQueue(e.sess.ID, 0)
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	err := closeInTime(ctx, t, e.Manager)
	if !errors.Is(err, context.DeadlineExceeded) || !strings.Contains(err.Error(), "startQueue (in lockSessionOp)") {
		t.Fatalf("got %v", err)
	}
	unlock()
	e.bgWG.Wait() // it ends by itself once it can
	e.writeMu.Unlock()
}

func TestCloseWithoutTimeLeftStillSeesThatAllIsDone(t *testing.T) {
	t.Parallel()
	e := newQueueEnv(t)
	if err := e.supervisor.ShutdownAll(context.Background()); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := e.Manager.Close(ctx); err != nil {
		t.Fatalf("got %v", err)
	}
	if !e.writeMu.TryLock() {
		t.Fatal("writes are over although nothing was left running")
	}
	e.writeMu.Unlock()
}

// Work that outlives Close writes nothing any more: not between Close and the end of the database,
// and not into the closed database.
func TestWorkLeftBehindByCloseNeverWrites(t *testing.T) {
	t.Parallel()
	e := newQueueEnv(t)
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	goOn, writing, written := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	begun, inTime := make(chan struct{}), make(chan error, 1)
	if !e.inBackground(func() {
		<-goOn
		close(writing)
		_, err := e.CreateTask(context.Background(), "too late", nil)
		written <- err
	}) || !e.inBackground(func() {
		inTime <- func() error { // a write that has begun before the time is over still ends in order
			e.writeMu.Lock()
			defer e.writeMu.Unlock()
			tx, err := e.db.Writer().Begin()
			close(begun)
			if err != nil {
				return err
			}
			<-ctx.Done()
			time.Sleep(5 * time.Millisecond)
			_, err = tx.Exec(`UPDATE sessions SET name = 'in time' WHERE id = ?`, e.sess.ID)
			return errors.Join(err, tx.Commit())
		}()
	}) {
		t.Fatal("not started")
	}
	<-begun
	if err := closeInTime(ctx, t, e.Manager); !errors.Is(err, context.DeadlineExceeded) || !strings.Contains(err.Error(), "TestWorkLeftBehindByCloseNeverWrites") {
		t.Fatalf("got %v", err)
	}
	if e.writeMu.TryLock() {
		t.Fatal("Close returned before it had stopped the writes")
	}
	if err := <-inTime; err != nil {
		t.Fatal(err)
	}

	t.Cleanup(e.writeMu.Unlock) // lets the late write go, or the environment could never close
	close(goOn)
	<-writing
	select {
	case err := <-written:
		t.Fatalf("a write after Close: %v", err)
	case <-time.After(200 * time.Millisecond):
	}
	var name string
	var tasks int
	if err := e.db.Reader().QueryRow(`SELECT name, (SELECT COUNT(*) FROM tasks) FROM sessions WHERE id = ?`, e.sess.ID).Scan(&name, &tasks); err != nil || name != "in time" || tasks != 0 {
		t.Fatalf("name %q, %d tasks, %v", name, tasks, err)
	}
	if err := errors.Join(e.db.Checkpoint(context.Background()), e.db.Close()); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-written:
		t.Fatalf("a write into the closed database: %v", err)
	case <-time.After(200 * time.Millisecond):
	}
}

// A write that has begun may end first, but a stuck one can't hold Close up.
func TestCloseGivesARunningWriteALittleTime(t *testing.T) {
	t.Parallel()
	for name, stuck := range map[string]bool{"short": false, "stuck": true} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			e := newQueueEnv(t)
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
			defer cancel()
			var ended atomic.Bool
			begun, letGo, released := make(chan struct{}), make(chan struct{}), make(chan struct{})
			if !e.inBackground(func() {
				e.writeMu.Lock()
				close(begun)
				<-ctx.Done()
				if stuck {
					<-letGo
				} else {
					time.Sleep(50 * time.Millisecond)
				}
				ended.Store(true)
				e.writeMu.Unlock()
				close(released)
				<-letGo
			}) {
				t.Fatal("not started")
			}
			<-begun
			if err := closeInTime(ctx, t, e.Manager); !errors.Is(err, context.DeadlineExceeded) {
				t.Fatalf("got %v", err)
			}
			if ended.Load() == stuck {
				t.Fatalf("the write has ended: %v", ended.Load())
			}
			close(letGo)
			<-released
			waitUntil(t, 5*time.Second, func() bool {
				if e.writeMu.TryLock() {
					e.writeMu.Unlock()
					return false
				}
				return true
			}, "writes are over after the last one")
			e.writeMu.Unlock()
		})
	}
}

func TestRunningBackgroundWork(t *testing.T) {
	const m = "example.test/internal/session.(*Manager)."
	dump := strings.Join([]string{
		"goroutine 1 [running]:\nmain.main()\n\t/x/main.go:1 +0x1",
		"goroutine 2 [select]:\n" + m + "runQuotaRefresh(0x1)\n\t/x/a.go:1 +0x1\n" + m + "NewManager.func1()\n\t/x/a.go:2 +0x1\nsync.(*WaitGroup).Go.func1()\n\t/x/w.go:1 +0x1\ncreated by sync.(*WaitGroup).Go in goroutine 1\n\t/x/w.go:2 +0x1",
		"goroutine 3 [select]:\n" + m + "scheduleTurnReconcile.func1()\n\t/x/a.go:1 +0x1\ncreated by " + m + "scheduleTurnReconcile in goroutine 5\n\t/x/a.go:2 +0x1",
		"goroutine 4 [select]:\n" + m + "SendMessage(0x1)\n\t/x/a.go:1 +0x1\ncreated by net/http.(*Server).Serve in goroutine 1\n\t/x/a.go:2 +0x1",
		"goroutine 6 [select]:\nexample.test/internal/imv2.run()\n\t/x/a.go:1 +0x1\ncreated by sync.(*WaitGroup).Go in goroutine 1\n\t/x/w.go:2 +0x1",
	}, "\n\n")
	if got := runningBackgroundWork(dump); !slices.Equal(got, []string{"NewManager (in runQuotaRefresh)", "scheduleTurnReconcile"}) {
		t.Fatalf("got %q", got)
	}
}
