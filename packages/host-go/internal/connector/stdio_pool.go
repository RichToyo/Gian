package connector

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/google/uuid"
)

// A server may keep session state. Never reuse one bot's child for
// another bot, even when both have access to the same registry entry.
type stdioKey struct{ connector, session string }

type stdioPool struct {
	mu            sync.Mutex
	slots         map[stdioKey]*stdioSlot
	closed        bool
	secrets       StdioSecrets
	idle, timeout time.Duration
}

type stdioSlot struct {
	life    context.Context
	cancel  context.CancelFunc
	gate    chan struct{}
	process *stdioProcess
	timer   *time.Timer
	backoff time.Duration
	retryAt time.Time
}

func newStdioPool(opts ServiceOptions) *stdioPool {
	if opts.StdioIdleTTL <= 0 {
		opts.StdioIdleTTL = 10 * time.Minute
	}
	if opts.StdioCallTimeout <= 0 {
		opts.StdioCallTimeout = 30 * time.Second
	}
	return &stdioPool{slots: make(map[stdioKey]*stdioSlot), secrets: opts.StdioSecrets, idle: opts.StdioIdleTTL, timeout: opts.StdioCallTimeout}
}

func (s *Service) CloseStdio() {
	p := s.stdio
	p.mu.Lock()
	defer p.mu.Unlock()
	p.closed = true
	p.stopLocked("")
}

// Cancel outstanding exchanges and wait for teardown before allowing a
// fresh lookup. No caller holding a slot gate needs the pool lock.
func (p *stdioPool) stopLocked(id string) {
	var wg sync.WaitGroup
	for key, slot := range p.slots {
		if id != "" && key.connector != id {
			continue
		}
		delete(p.slots, key)
		slot.cancel()
		wg.Go(func() {
			slot.gate <- struct{}{}
			if slot.timer != nil {
				slot.timer.Stop()
			}
			if slot.process != nil {
				slot.process.stop()
			}
			<-slot.gate
		})
	}
	wg.Wait()
}

func (s *Service) slot(ctx context.Context, key stdioKey, expected string) (*stdioSlot, ExternalConnector, error) {
	p := s.stdio
	p.mu.Lock()
	defer p.mu.Unlock()
	c, err := s.GetExternalConnector(ctx, key.connector)
	if err != nil || p.closed || !c.Enabled || c.Transport != "stdio" || (expected != "" && c.UpdatedAt != expected) {
		return nil, c, ErrNotFound
	}
	if validateExternalMetadata(c) != nil || validateStdio(&c, nil) != nil {
		return nil, c, ErrInvalidArgument
	}
	slot := p.slots[key]
	if slot == nil {
		if len(p.slots) >= 64 {
			return nil, c, ErrRateLimited
		}
		life, cancel := context.WithCancel(context.Background())
		slot = &stdioSlot{life: life, cancel: cancel, gate: make(chan struct{}, 1)}
		p.slots[key] = slot
		// Arm expiry even if cancellation wins before the first acquisition.
		slot.gate <- struct{}{}
		p.release(key, slot)
	}
	return slot, c, nil
}

func (p *stdioPool) release(key stdioKey, slot *stdioSlot) {
	// An expired timer must not evict a process acquired again since
	// the timer fired. Compare timer identity under the slot gate.
	var timer *time.Timer
	timer = time.AfterFunc(p.idle, func() {
		p.mu.Lock()
		defer p.mu.Unlock()
		if p.slots[key] != slot {
			return
		}
		select {
		case slot.gate <- struct{}{}:
			defer func() { <-slot.gate }()
			if slot.timer == timer {
				delete(p.slots, key)
				slot.cancel()
				if slot.process != nil {
					slot.process.stop()
				}
			}
		default:
		}
	})
	slot.timer = timer
	<-slot.gate
}

func (slot *stdioSlot) failed() {
	if slot.process != nil {
		slot.process.stop()
		slot.process = nil
	}
	slot.backoff = min(2*time.Second, max(100*time.Millisecond, slot.backoff*2))
	slot.retryAt = time.Now().Add(slot.backoff)
}

func (s *Service) withStdio(ctx context.Context, key stdioKey, expected string, refresh bool, op func(*stdioProcess) error) error {
	slot, c, err := s.slot(ctx, key, expected)
	if err != nil {
		return err
	}
	select {
	case slot.gate <- struct{}{}:
	case <-slot.life.Done():
		return ErrNotFound
	case <-ctx.Done():
		return ctx.Err()
	}
	if slot.timer != nil {
		slot.timer.Stop()
	}
	defer s.stdio.release(key, slot)
	if slot.life.Err() != nil {
		return ErrNotFound
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	unsubscribe := context.AfterFunc(slot.life, cancel)
	defer unsubscribe()
	if slot.process != nil {
		select {
		case <-slot.process.done:
			slot.failed()
		default:
		}
	}
	if wait := time.Until(slot.retryAt); wait > 0 {
		select {
		case <-time.After(wait):
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	fresh := slot.process == nil
	if fresh {
		slot.process, err = s.stdio.start(ctx, c)
		if err != nil {
			slot.failed()
			return err
		}
	}
	proc := slot.process
	interrupt := context.AfterFunc(ctx, proc.stop)
	proc.discoveryBytes = 0
	if fresh {
		proc.tools, err = initializeMCP(proc.exchange, true)
	} else if refresh {
		proc.tools, err = listMCPTools(proc.exchange, "")
	}
	if err == nil {
		err = op(proc)
	}
	if !interrupt() || ctx.Err() != nil {
		slot.failed()
		return ctx.Err()
	}
	if err != nil && !errors.Is(err, ErrNotFound) {
		slot.failed()
	} else {
		slot.backoff = 0
	}
	return err
}

func (s *Service) probeStdio(ctx context.Context, c ExternalConnector) ([]ToolSummary, error) {
	key := stdioKey{c.ID, "probe:" + uuid.NewString()}
	defer func() {
		s.stdio.mu.Lock()
		defer s.stdio.mu.Unlock()
		if slot := s.stdio.slots[key]; slot != nil {
			delete(s.stdio.slots, key)
			slot.cancel()
			if slot.timer != nil {
				slot.timer.Stop()
			}
			if slot.process != nil {
				slot.process.stop()
			}
		}
	}()
	var tools []ToolSummary
	err := s.withStdio(ctx, key, c.UpdatedAt, true, func(p *stdioProcess) error {
		tools = redactTools(toolSummaries(p.tools), p.secrets)
		return nil
	})
	return tools, err
}

// StdioTools returns public schemas only. Callers authorize the registry
// ID against current session policy before both discovery and invocation.
func (s *Service) StdioTools(ctx context.Context, session, id string) ([]StdioTool, error) {
	ctx, cancel := context.WithTimeout(ctx, testTimeout)
	defer cancel()
	var tools []StdioTool
	err := s.withStdio(ctx, stdioKey{id, session}, "", true, func(p *stdioProcess) error {
		tools = p.publicTools(id)
		return nil
	})
	return tools, err
}

func (s *Service) CallStdio(ctx context.Context, session, id, name string, args json.RawMessage) (json.RawMessage, error) {
	ctx, cancel := context.WithTimeout(ctx, s.stdio.timeout)
	defer cancel()
	var result json.RawMessage
	err := s.withStdio(ctx, stdioKey{id, session}, "", false, func(p *stdioProcess) error {
		for _, tool := range p.publicTools(id) {
			if tool.Name != name {
				continue
			}
			if len(args) == 0 || string(args) == "null" {
				args = json.RawMessage("{}")
			}
			raw, err := p.exchange(probeRequest{"2.0", "call", "tools/call", map[string]any{"name": tool.original, "arguments": args}}, "")
			if err != nil {
				return err
			}
			result, err = p.publicResult(raw)
			return err
		}
		return ErrNotFound
	})
	return result, err
}
