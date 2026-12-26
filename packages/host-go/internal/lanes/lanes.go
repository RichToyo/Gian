// Package lanes runs work in order within a lane, and lanes independent of each other. It is for
// work that may wait for an agent: one that hangs only holds up its own lane.
package lanes

import (
	"context"
	"sync"
)

// MaxWaiting is how much work may wait in one lane.
const MaxWaiting = 200

type Lanes struct {
	ctx    context.Context
	cancel context.CancelFunc
	done   chan struct{} // closed once intake has stopped and the last lane exits

	mu      sync.Mutex
	closed  bool
	waiting map[string][]func(context.Context) // a lane exists while somebody works in it
}

func New() *Lanes {
	ctx, cancel := context.WithCancel(context.Background())
	return &Lanes{ctx: ctx, cancel: cancel, done: make(chan struct{}), waiting: map[string][]func(context.Context){}}
}

// Go files work into a lane and returns at once. It reports false when the work won't run because
// the lane is full or closed.
func (l *Lanes) Go(lane string, work func(context.Context)) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	line, busy := l.waiting[lane]
	if l.closed || len(line) >= MaxWaiting {
		return false
	}
	if busy {
		l.waiting[lane] = append(line, work)
		return true
	}
	l.waiting[lane] = nil
	go l.run(lane, work)
	return true
}

func (l *Lanes) run(lane string, work func(context.Context)) {
	for {
		work(l.ctx)
		l.mu.Lock()
		line := l.waiting[lane]
		if len(line) == 0 || l.ctx.Err() != nil {
			delete(l.waiting, lane)
			if l.closed && len(l.waiting) == 0 {
				close(l.done)
			}
			l.mu.Unlock()
			return
		}
		work, l.waiting[lane] = line[0], line[1:]
		l.mu.Unlock()
	}
}

// Closed reports whether Close or Finish was called.
func (l *Lanes) Closed() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.closed
}

// Close takes no more work, drops what hasn't started, cancels the rest and waits for it to
// return, at most until ctx ends.
func (l *Lanes) Close(ctx context.Context) error {
	return l.shutdown(ctx, true)
}

// Finish takes no more work and waits for what is there. When ctx ends it cancels the rest.
func (l *Lanes) Finish(ctx context.Context) error {
	return l.shutdown(ctx, false)
}

func (l *Lanes) shutdown(ctx context.Context, drop bool) error {
	l.mu.Lock()
	if !l.closed {
		l.closed = true
		if len(l.waiting) == 0 {
			close(l.done)
		}
	}
	if drop {
		l.discardLocked()
	}
	l.mu.Unlock()
	select {
	case <-l.done:
		l.cancel()
		return nil
	case <-ctx.Done():
		l.mu.Lock()
		l.discardLocked()
		l.mu.Unlock()
		return ctx.Err()
	}
}

func (l *Lanes) discardLocked() {
	l.cancel()
	// Retain only the active lane keys, even if a worker ignores cancellation.
	for lane := range l.waiting {
		l.waiting[lane] = nil
	}
}
