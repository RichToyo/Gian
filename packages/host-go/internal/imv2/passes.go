package imv2

import (
	"context"
	"sync"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/lanes"
)

// passes looks after the assistants, each in a lane of its own: a pass does whatever is due for one
// of them and says when to come again. News during a pass leads to exactly one more.
type passes struct {
	run   func(ctx context.Context, botID string) (again time.Time)
	now   func() time.Time
	after func(time.Duration, func()) (stop func() bool)
	lanes *lanes.Lanes

	mu      sync.Mutex
	waiting map[string]bool
	timers  map[string]func() bool // stops it
	closed  bool
}

func newPasses(opt RequestOptions, run func(context.Context, string) time.Time) *passes {
	return &passes{run: run, now: opt.Now, after: opt.After, lanes: lanes.New(), waiting: map[string]bool{}, timers: map[string]func() bool{}}
}

// kick asks for a pass as soon as possible.
func (p *passes) kick(botID string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed || p.waiting[botID] {
		return
	}
	p.waiting[botID] = p.lanes.Go(botID, func(ctx context.Context) {
		p.mu.Lock()
		p.waiting[botID] = false
		p.mu.Unlock()
		if ctx.Err() == nil {
			p.setTimer(botID, p.run(ctx, botID))
		}
	})
}

// setTimer replaces the time of the next pass. A pass knows everything that is due, so the last one
// is right.
func (p *passes) setTimer(botID string, at time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if stop := p.timers[botID]; stop != nil {
		stop()
		delete(p.timers, botID)
	}
	if !at.IsZero() && !p.closed {
		p.timers[botID] = p.after(max(at.Sub(p.now()), 100*time.Millisecond), func() { p.kick(botID) })
	}
}

// close ends the timers, and then the lanes in the way that is given.
func (p *passes) close(ctx context.Context, lanes func(context.Context) error) error {
	p.mu.Lock()
	p.closed = true
	for botID, stop := range p.timers {
		stop()
		delete(p.timers, botID)
	}
	p.mu.Unlock()
	return lanes(ctx)
}

// earliest returns the time that comes first. Zero stands for never.
func earliest(a, b time.Time) time.Time {
	if a.IsZero() || !b.IsZero() && b.Before(a) {
		return b
	}
	return a
}
