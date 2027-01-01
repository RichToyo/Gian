package main

import (
	"context"
	"sync"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

const (
	frontIdleTTL      = 10 * time.Minute
	frontWarmCooldown = time.Second
	frontWarmBackoff  = 15 * time.Second
	frontWarmTimeout  = 45 * time.Second
)

type frontPoolKey struct{ agent, provider string }

func frontKey(cfg pa.FrontSettings) frontPoolKey { return frontPoolKey{cfg.AgentID, cfg.Provider} }
func sameFrontConfig(a, b pa.FrontSettings) bool {
	return a.AgentID == b.AgentID && a.Provider == b.Provider && a.Mode == b.Mode && a.Model == b.Model && a.Effort == b.Effort
}

type frontStandby struct {
	available     bool
	cfg           pa.FrontSettings
	ctx           context.Context
	cancel        context.CancelFunc
	done, claimed chan struct{}
	slot          *frontSlot // published under pool.mu only after preparation finishes
	expires       time.Time
}

type frontPool struct {
	shutdownOnce           sync.Once
	watchDone              chan struct{}
	front                  *paFront
	ctx                    context.Context
	cancel                 context.CancelFunc
	mu                     sync.Mutex
	closed                 bool
	ready                  map[frontPoolKey]*frontStandby // includes pending warmers; never waited on by a turn
	all                    map[*frontStandby]struct{}     // includes consumed slots until synchronous teardown finishes
	retry                  map[frontPoolKey]time.Time
	expired                map[frontPoolKey]bool
	desired                map[frontPoolKey]pa.FrontSettings
	wake                   chan struct{}
	wg                     sync.WaitGroup
	ttl, cooldown, backoff time.Duration
}

func newFrontPool(ctx context.Context, f *paFront, ttl, cooldown, backoff time.Duration) *frontPool {
	ctx, cancel := context.WithCancel(ctx)
	return &frontPool{front: f, ctx: ctx, cancel: cancel, ready: map[frontPoolKey]*frontStandby{}, all: map[*frontStandby]struct{}{},
		retry: map[frontPoolKey]time.Time{}, expired: map[frontPoolKey]bool{}, desired: map[frontPoolKey]pa.FrontSettings{},
		wake: make(chan struct{}, 1), ttl: ttl, cooldown: cooldown, backoff: backoff}
}

func (p *frontPool) signal() {
	select {
	case p.wake <- struct{}{}:
	default:
	}
}

func (f *paFront) startWarmPool(ctx context.Context) {
	f.pool = newFrontPool(ctx, f, frontIdleTTL, frontWarmCooldown, frontWarmBackoff)
	p := f.pool
	p.start()
}

func (p *frontPool) start() {
	// These callbacks do no database work and never wait under an engine lock.
	p.front.engine.OnFrontChanged(p.signal)
	p.front.sessions.OnIsolatedAgentChanged(p.signal)
	p.wg.Add(1)
	go func() {
		defer p.wg.Done()
		// Reconciliation also catches externally changed launch files/settings and
		// recovers from coalesced notifications. Expired idle slots stay retired.
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		p.refresh()
		for {
			select {
			case <-p.ctx.Done():
				return
			case <-p.wake:
				p.refresh()
			case <-ticker.C:
				p.refresh()
			}
		}
	}()
	// Context cancellation has the same resource cleanup as Close.
	p.watchDone = make(chan struct{})
	go func() { defer close(p.watchDone); <-p.ctx.Done(); p.shutdown() }()
}

func (p *frontPool) refresh() {
	bots, err := p.front.engine.ListBots(p.ctx)
	if err != nil {
		return
	}
	desired := map[frontPoolKey]pa.FrontSettings{}
	for _, b := range bots {
		if b.Front.CanProbe() && b.Front.AgentReady {
			key := frontKey(b.Front)
			// Capacity is per agent/provider. If bots choose different models, claim
			// validates the exact config and falls back without waiting on this slot.
			if _, exists := desired[key]; !exists {
				desired[key] = b.Front
			}
		}
	}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	for key, old := range p.desired {
		cfg, ok := desired[key]
		if !ok || !sameFrontConfig(old, cfg) {
			if e := p.ready[key]; e != nil {
				delete(p.ready, key)
				e.cancel()
			}
			delete(p.expired, key)
			delete(p.retry, key)
		}
	}
	p.desired = desired
	entries := make(map[frontPoolKey]*frontStandby, len(p.ready))
	for key, e := range p.ready {
		if e.slot != nil {
			entries[key] = e
		}
	}
	p.mu.Unlock()
	for key, e := range entries {
		_, fingerprint, err := p.front.slotSpec(p.ctx, e.cfg, e.slot.dir)
		if err != nil || fingerprint != e.slot.fingerprint {
			p.mu.Lock()
			if p.ready[key] == e {
				delete(p.ready, key)
				e.cancel()
				delete(p.expired, key)
			}
			p.mu.Unlock()
		}
	}
	for _, cfg := range desired {
		p.request(cfg, false)
	}
}

func (p *frontPool) request(cfg pa.FrontSettings, demand bool) {
	key := frontKey(cfg)
	p.mu.Lock()
	defer p.mu.Unlock()
	want, ok := p.desired[key]
	if p.closed || p.ctx.Err() != nil || !ok || !sameFrontConfig(want, cfg) || p.ready[key] != nil {
		return
	}
	if demand {
		delete(p.expired, key)
	}
	if p.expired[key] || time.Now().Before(p.retry[key]) {
		return
	}
	ctx, cancel := context.WithCancel(p.ctx)
	e := &frontStandby{cfg: cfg, ctx: ctx, cancel: cancel, done: make(chan struct{}), claimed: make(chan struct{})}
	p.ready[key] = e
	p.all[e] = struct{}{}
	p.wg.Add(1)
	go p.warm(key, e)
}

func (p *frontPool) warm(key frontPoolKey, e *frontStandby) {
	defer p.wg.Done()
	defer close(e.done)
	var slot *frontSlot
	defer func() {
		e.cancel()
		p.mu.Lock()
		if p.ready[key] == e {
			delete(p.ready, key)
		}
		p.mu.Unlock()
		if slot != nil {
			slot.close()
		}
		p.mu.Lock()
		delete(p.all, e)
		p.mu.Unlock()
	}()
	timer := time.NewTimer(p.cooldown)
	defer timer.Stop()
	select {
	case <-e.ctx.Done():
		return
	case <-timer.C:
	}
	ctx, cancel := context.WithTimeout(e.ctx, frontWarmTimeout)
	var timing frontTiming
	var err error
	slot, _, err = p.front.prepareSlot(e.ctx, ctx, e.cfg, &timing, func(s *frontSlot) {
		p.mu.Lock()
		e.slot = s
		if p.ready[key] != e || p.closed {
			e.cancel()
		}
		p.mu.Unlock()
	})
	cancel()
	if err != nil {
		if e.ctx.Err() == nil {
			p.mu.Lock()
			p.retry[key] = time.Now().Add(p.backoff)
			p.mu.Unlock()
		}
		return
	}
	p.mu.Lock()
	if p.closed || p.ready[key] != e || e.ctx.Err() != nil || slot.ctx.Err() != nil {
		p.mu.Unlock()
		return
	}
	e.available = true
	e.expires = time.Now().Add(p.ttl)
	p.mu.Unlock()
	timer.Reset(p.ttl)
	select {
	case <-e.claimed:
		// Claimed slots have no idle TTL, and can never reenter the ready map.
		select {
		case <-e.ctx.Done():
		case <-slot.ctx.Done():
		case <-slot.client.WaitDone():
		}
	case <-timer.C:
		p.mu.Lock()
		if p.ready[key] == e {
			p.expired[key] = true
		}
		p.mu.Unlock()
	case <-slot.ctx.Done():
		if e.ctx.Err() == nil {
			p.mu.Lock()
			p.retry[key] = time.Now().Add(p.backoff)
			p.mu.Unlock()
		}
	case <-slot.client.WaitDone():
		if e.ctx.Err() == nil {
			p.mu.Lock()
			p.retry[key] = time.Now().Add(p.backoff)
			p.mu.Unlock()
		}
	case <-e.ctx.Done():
	}
}

func (p *frontPool) claim(ctx context.Context, cfg pa.FrontSettings) (*frontSlot, func()) {
	key := frontKey(cfg)
	p.mu.Lock()
	e := p.ready[key]
	if p.closed || p.ctx.Err() != nil || e == nil || !e.available {
		p.mu.Unlock()
		return nil, nil
	}
	delete(p.ready, key)
	close(e.claimed)
	slot := e.slot
	valid := sameFrontConfig(e.cfg, cfg) && time.Now().Before(e.expires) && e.ctx.Err() == nil && slot.ctx.Err() == nil && !slot.client.IsClosed()
	p.mu.Unlock()
	release := func() { e.cancel(); <-e.done }
	if valid {
		_, fingerprint, err := p.front.slotSpec(ctx, cfg, slot.dir)
		valid = err == nil && fingerprint == slot.fingerprint
	}
	select {
	case <-slot.client.WaitDone():
		valid = false
	default:
	}
	if !valid {
		e.cancel()
		return nil, nil
	}
	return slot, release
}

func (p *frontPool) shutdown() {
	p.shutdownOnce.Do(func() {
		p.mu.Lock()
		p.closed = true
		p.cancel()
		for e := range p.all {
			e.cancel()
		}
		p.mu.Unlock()
		p.wg.Wait()
	})
}

func (p *frontPool) Close() {
	p.shutdown()
	if p.watchDone != nil {
		<-p.watchDone
	}
}

func (f *paFront) Close() {
	if f.pool != nil {
		f.pool.Close()
	}
}
