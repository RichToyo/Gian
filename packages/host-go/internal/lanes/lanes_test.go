package lanes

import (
	"context"
	"runtime"
	"slices"
	"sync"
	"testing"
	"time"
)

func TestLanesKeepOrderAndDontBlockEachOther(t *testing.T) {
	l := New()
	hang := make(chan struct{})
	l.Go("a", func(context.Context) { <-hang })
	var mu sync.Mutex
	var got []int
	for i := range 50 {
		l.Go("a", func(context.Context) { mu.Lock(); got = append(got, i); mu.Unlock() })
	}
	other := make(chan struct{})
	l.Go("b", func(context.Context) { close(other) })
	select {
	case <-other:
	case <-time.After(5 * time.Second):
		t.Fatal("lane b waits for lane a")
	}
	close(hang)
	if err := l.Finish(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(got) != 50 || !slices.IsSorted(got) {
		t.Fatalf("got %v", got)
	}
	if len(l.waiting) != 0 {
		t.Fatalf("%d lanes left", len(l.waiting))
	}
	if l.Go("a", func(context.Context) {}) {
		t.Fatal("closed lanes must refuse work")
	}
}

func TestLaneIsBounded(t *testing.T) {
	l := New()
	hang := make(chan struct{})
	l.Go("a", func(context.Context) { <-hang })
	for range MaxWaiting {
		if !l.Go("a", func(context.Context) {}) {
			t.Fatal("refused too early")
		}
	}
	if l.Go("a", func(context.Context) {}) {
		t.Fatal("a full lane must refuse work")
	}
	close(hang)
	_ = l.Finish(context.Background())
}

func TestShutdownReleasesQueuedWorkBeforeBlockedLaneReturns(t *testing.T) {
	for _, method := range []string{"Close", "Finish"} {
		t.Run(method, func(t *testing.T) {
			l := New()
			started, release := make(chan struct{}), make(chan struct{})
			defer func() {
				close(release)
				_ = l.Finish(context.Background())
			}()
			l.Go("blocked", func(context.Context) {
				close(started)
				<-release
			})
			<-started
			l.Go("blocked", func(context.Context) { t.Error("ran discarded work") })
			shutdown := l.Close
			if method == "Finish" {
				shutdown = l.Finish
			}
			ctx, cancel := context.WithCancel(t.Context())
			cancel()
			if err := shutdown(ctx); err != context.Canceled {
				t.Fatalf("shutdown: %v", err)
			}
			l.mu.Lock()
			defer l.mu.Unlock()
			if n := len(l.waiting["blocked"]); n != 0 {
				t.Fatalf("retained %d queued callbacks after cancellation", n)
			}
		})
	}
}

func TestCanceledFinishDoesNotAccumulateWaiters(t *testing.T) {
	l := New()
	started, release := make(chan struct{}), make(chan struct{})
	l.Go("blocked", func(context.Context) {
		close(started)
		<-release
	})
	<-started
	defer func() {
		close(release)
		_ = l.Finish(context.Background())
	}()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	const attempts = 64
	before := runtime.NumGoroutine()
	for range attempts {
		if err := l.Finish(ctx); err != context.Canceled {
			t.Fatal(err)
		}
	}
	// The worker cannot exit before release. Allow incidental runtime
	// goroutines, but not a new blocked waiter per shutdown attempt.
	if growth := runtime.NumGoroutine() - before; growth >= attempts/2 {
		t.Fatalf("%d canceled waits left %d extra goroutines", attempts, growth)
	}
}

func TestCloseCancelsAndDropsTheRest(t *testing.T) {
	l := New()
	started := make(chan struct{})
	l.Go("a", func(ctx context.Context) { close(started); <-ctx.Done() })
	l.Go("a", func(context.Context) { t.Error("must not start after Close") })
	<-started
	if err := l.Close(context.Background()); err != nil {
		t.Fatal(err)
	}

	l = New()
	started = make(chan struct{})
	release := make(chan struct{})
	l.Go("a", func(context.Context) { close(started); <-release })
	<-started
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if err := l.Close(ctx); err == nil {
		t.Fatal("Close must not wait longer than its ctx")
	}
	close(release)
}
