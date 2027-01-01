package ws

import (
	"context"
	"encoding/json"
	"sync/atomic"
	"testing"
	"time"
)

func TestDispatchBoundsSurviveDisconnectAndShutdown(t *testing.T) {
	h := NewHub(HubOptions{})
	entered := make(chan struct{}, maxConcurrentDispatches)
	var active, finished atomic.Int32
	handler := func(ctx context.Context, _ *Client, _ json.RawMessage) (any, error) {
		active.Add(1)
		entered <- struct{}{}
		<-ctx.Done()
		active.Add(-1)
		finished.Add(1)
		return nil, ctx.Err()
	}
	cmd := registeredCommand{handler: handler, dispatch: true}
	clients := make([]*Client, maxConcurrentDispatches+1)
	for i := range clients {
		clients[i] = &Client{hub: h}
	}
	for i := 0; i < maxConcurrentDispatches; i++ {
		ctx, cancel := context.WithCancel(context.Background())
		c := clients[i]
		if !c.enqueueCommand(ctx, nil, commandEnvelope{}, cmd) {
			t.Fatal("dispatch unexpectedly refused")
		}
		select {
		case <-entered:
		case <-time.After(time.Second):
			t.Fatal("worker did not start")
		}
		cancel() // its reader is gone, but the active dispatch still owns its slot
	}
	if clients[maxConcurrentDispatches].enqueueCommand(context.Background(), nil, commandEnvelope{}, cmd) {
		t.Fatal("global bound bypassed")
	}
	// Saturating ordinary workers cannot consume the reserved control budget.
	controlEntered := make(chan struct{}, maxConcurrentDispatches)
	for i := 0; i < maxConcurrentDispatches; i++ {
		if !clients[i].tryControl(context.Background(), func(ctx context.Context) { controlEntered <- struct{}{}; <-ctx.Done() }) {
			t.Fatal("control starved")
		}
		select {
		case <-controlEntered:
		case <-time.After(time.Second):
			t.Fatal("control worker did not start")
		}
	}
	if clients[0].tryControl(context.Background(), func(context.Context) {}) {
		t.Fatal("parallel control on one connection")
	}
	if clients[maxConcurrentDispatches].tryControl(context.Background(), func(context.Context) {}) {
		t.Fatal("global control bound bypassed")
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := h.Close(ctx); err != nil {
		t.Fatal(err)
	}
	if active.Load() != 0 || finished.Load() != maxConcurrentDispatches {
		t.Fatalf("workers left: active=%d finished=%d", active.Load(), finished.Load())
	}
	h.mu.RLock()
	count := h.activeDispatches + h.activeControls
	h.mu.RUnlock()
	if count != 0 {
		t.Fatal("admission slots leaked")
	}
	if clients[0].enqueueCommand(context.Background(), nil, commandEnvelope{}, cmd) {
		t.Fatal("dispatch admitted after shutdown")
	}
}

func TestDispatchFIFOAndPendingBounds(t *testing.T) {
	h := NewHub(HubOptions{})
	defer h.Close(context.Background())
	c := &Client{hub: h}
	entered, release := make(chan struct{}), make(chan struct{})
	order := make(chan byte, maxPendingCommands)
	first := registeredCommand{handler: func(context.Context, *Client, json.RawMessage) (any, error) {
		close(entered)
		<-release
		return nil, nil
	}}
	if !c.enqueueCommand(context.Background(), nil, commandEnvelope{}, first) {
		t.Fatal("first refused")
	}
	<-entered
	next := registeredCommand{handler: func(_ context.Context, _ *Client, raw json.RawMessage) (any, error) { order <- raw[0]; return nil, nil }}
	for i := 0; i < maxPendingCommands; i++ {
		if !c.enqueueCommand(context.Background(), []byte{byte(i)}, commandEnvelope{}, next) {
			t.Fatal("pending command refused")
		}
	}
	if c.enqueueCommand(context.Background(), nil, commandEnvelope{}, next) {
		t.Fatal("pending count bound bypassed")
	}
	close(release)
	for i := 0; i < maxPendingCommands; i++ {
		select {
		case got := <-order:
			if got != byte(i) {
				t.Fatal("ordinary command order changed")
			}
		case <-time.After(time.Second):
			t.Fatal("pending command lost")
		}
	}
	if (&Client{hub: h}).enqueueCommand(context.Background(), make([]byte, maxPendingCommandBytes+1), commandEnvelope{}, next) {
		t.Fatal("pending byte bound bypassed")
	}
}

func TestDispatchKeepsRequestValuesAfterDisconnect(t *testing.T) {
	h := NewHub(HubOptions{})
	defer h.Close(context.Background())
	type key struct{}
	ctx, cancel := context.WithCancel(context.WithValue(context.Background(), key{}, "request"))
	c := &Client{hub: h}
	entered, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	cmd := registeredCommand{dispatch: true, handler: func(runCtx context.Context, _ *Client, _ json.RawMessage) (any, error) {
		defer close(done)
		close(entered)
		<-release
		if runCtx.Err() != nil || runCtx.Value(key{}) != "request" {
			t.Error("disconnect revoked dispatch or values")
		}
		return nil, nil
	}}
	if !c.enqueueCommand(ctx, nil, commandEnvelope{}, cmd) {
		t.Fatal("dispatch refused")
	}
	<-entered
	cancel()
	close(release)
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("worker leaked")
	}
}

func TestDisconnectDiscardsPendingCommands(t *testing.T) {
	h := NewHub(HubOptions{})
	defer h.Close(context.Background())
	c := &Client{hub: h}
	ctx, cancel := context.WithCancel(context.Background())
	entered, release := make(chan struct{}), make(chan struct{})
	var pendingRan atomic.Bool
	first := registeredCommand{dispatch: true, handler: func(context.Context, *Client, json.RawMessage) (any, error) {
		close(entered)
		<-release
		return nil, nil
	}}
	next := registeredCommand{handler: func(context.Context, *Client, json.RawMessage) (any, error) { pendingRan.Store(true); return nil, nil }}
	if !c.enqueueCommand(ctx, nil, commandEnvelope{}, first) {
		t.Fatal("first refused")
	}
	<-entered
	if !c.enqueueCommand(ctx, nil, commandEnvelope{}, next) {
		t.Fatal("pending command refused")
	}
	cancel()
	close(release)
	h.dispatchWG.Wait()
	if pendingRan.Load() {
		t.Fatal("disconnected pending command executed")
	}
	if len(c.commands) != 0 || c.commandBytes != 0 {
		t.Fatal("pending command data retained")
	}
}
