package session

import (
	"context"
	"fmt"
	"log/slog"
	"runtime"
	"slices"
	"strings"
	"time"
)

// closeSettleTime lets work that has just ended be seen when Close had no time
// left to begin with.
const closeSettleTime = 50 * time.Millisecond

// closeWriteTime is how long Close waits for a write that has begun, when its
// time is over. Such a write is a transaction of a few milliseconds.
const closeWriteTime = 250 * time.Millisecond

// waitForBackground waits for the manager's background work, until ctx ends. It
// then says what is still running. That work ends with the process: from here on
// it can't begin another write, because the database is about to be closed.
func (m *Manager) waitForBackground(ctx context.Context) error {
	done := make(chan struct{})
	go func() {
		m.bgWG.Wait()
		close(done)
	}()
	over := ctx.Done()
	if ctx.Err() != nil {
		settled := make(chan struct{})
		time.AfterFunc(closeSettleTime, func() { close(settled) })
		over = settled
	}
	select {
	case <-done:
	case <-over:
	}
	select {
	case <-done: // also when the time was over at the same moment
		return nil
	default:
	}
	// Every write of the manager takes this lock. A write that has begun ends
	// first. When Close returns the lock is held, and nobody gets it any more.
	held := make(chan struct{})
	go func() {
		m.writeMu.Lock()
		close(held)
	}()
	select {
	case <-held:
	case <-time.After(closeWriteTime):
		slog.Warn("session: a write is still running after the time to close")
	}
	running := strings.Join(runningBackgroundWork(allGoroutines()), ", ")
	if running == "" {
		running = "unknown"
	}
	slog.Warn("session: closed although background work hasn't ended", "still_running", running)
	return fmt.Errorf("session: background work hasn't ended (%s): %w", running, ctx.Err())
}

func allGoroutines() string {
	for size := 1 << 20; ; size *= 2 {
		buf := make([]byte, size)
		if n := runtime.Stack(buf, true); n < size || size >= 1<<25 {
			return string(buf[:n])
		}
	}
}

// runningBackgroundWork names this package's background work in a dump of all
// goroutines, each with the place it has got to: "startQueue (in lockSessionOp)".
func runningBackgroundWork(dump string) []string {
	const pkg = "internal/session."
	var names []string
	for goroutine := range strings.SplitSeq(dump, "\n\n") {
		stack, creator, _ := strings.Cut(goroutine, "\ncreated by ")
		if !strings.HasPrefix(creator, "sync.(*WaitGroup).Go ") && !strings.Contains(creator, pkg+"(*Manager).scheduleTurnReconcile ") {
			continue
		}
		var calls []string // the present one first, the one it began with last
		for line := range strings.SplitSeq(stack, "\n") {
			if _, call, ok := strings.Cut(line, pkg); ok && !strings.HasPrefix(line, "\t") {
				name, _, _ := strings.Cut(strings.TrimPrefix(call, "(*Manager)."), "(")
				name, _, _ = strings.Cut(name, ".")
				calls = append(calls, name)
			}
		}
		if len(calls) == 0 {
			continue
		}
		name := calls[len(calls)-1]
		if calls[0] != name {
			name += " (in " + calls[0] + ")"
		}
		names = append(names, name)
	}
	slices.Sort(names)
	return slices.Compact(names)
}
