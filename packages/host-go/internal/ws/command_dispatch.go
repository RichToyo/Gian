package ws

import (
	"context"
	"time"
)

const maxConcurrentDispatches = 32
const maxPendingCommands = 8
const maxPendingCommandBytes = 2 * 1024 * 1024
const dispatchTimeout = 2 * time.Minute

type queuedCommand struct {
	ctx      context.Context
	raw      []byte
	envelope commandEnvelope
	command  registeredCommand
}

// RegisterDispatchCommand allows an active turn RPC to finish after disconnect.
// Other registered commands retain their connection cancellation signal.
func (h *Hub) RegisterDispatchCommand(name string, mutating bool, handler CommandHandler) {
	h.mu.Lock()
	h.commands[name] = registeredCommand{mutating: mutating, handler: handler, dispatch: true}
	h.mu.Unlock()
}

// RegisterControlCommand bypasses the ordinary FIFO. Stop must never wait for a
// steer, or for a queued edit waiting on the session lock held by that steer.
func (h *Hub) RegisterControlCommand(name string, mutating bool, handler CommandHandler) {
	h.mu.Lock()
	h.commands[name] = registeredCommand{mutating: mutating, handler: handler, control: true}
	h.mu.Unlock()
}

// enqueueCommand keeps all registered handlers off the reader, preserving their
// per-connection order. Both pending bytes and workers are bounded, even across
// disconnect/reconnect. Pending commands are discarded on disconnect/shutdown.
func (c *Client) enqueueCommand(ctx context.Context, raw []byte, envelope commandEnvelope, command registeredCommand) bool {
	h := c.hub
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed || ctx.Err() != nil || len(c.commands) >= maxPendingCommands || c.commandBytes+len(raw) > maxPendingCommandBytes {
		return false
	}
	if !c.dispatching && h.activeDispatches >= maxConcurrentDispatches {
		return false
	}
	c.commands = append(c.commands, queuedCommand{ctx, raw, envelope, command})
	c.commandBytes += len(raw)
	if !c.dispatching {
		c.dispatching = true
		h.activeDispatches++
		h.dispatchWG.Add(1)
		go c.runCommands(ctx)
	}
	return true
}

func (c *Client) runCommands(connCtx context.Context) {
	h := c.hub
	defer h.dispatchWG.Done()
	for {
		h.mu.Lock()
		if h.closed || connCtx.Err() != nil || len(c.commands) == 0 {
			c.commands = nil
			c.commandBytes = 0
			c.dispatching = false
			h.activeDispatches--
			h.mu.Unlock()
			return
		}
		job := c.commands[0]
		c.commands[0] = queuedCommand{}
		c.commands = c.commands[1:]
		c.commandBytes -= len(job.raw)
		h.mu.Unlock()
		func() {
			runCtx, cancel := h.commandContext(job.ctx, job.command.dispatch)
			defer cancel()
			c.runCommand(runCtx, job.raw, job.envelope, job.command)
		}()
	}
}

func (h *Hub) commandContext(ctx context.Context, detached bool) (context.Context, context.CancelFunc) {
	if detached {
		ctx = context.WithoutCancel(ctx)
	}
	runCtx, cancel := context.WithTimeout(ctx, dispatchTimeout)
	stop := context.AfterFunc(h.dispatchCtx, cancel)
	return runCtx, func() { stop(); cancel() }
}

// tryControl has its own bounded admission budget so ordinary worker saturation
// cannot starve Stop. It never queues a second control RPC on one connection.
func (c *Client) tryControl(ctx context.Context, run func(context.Context)) bool {
	h := c.hub
	h.mu.Lock()
	if h.closed || c.controlRunning || h.activeControls >= maxConcurrentDispatches {
		h.mu.Unlock()
		return false
	}
	c.controlRunning = true
	h.activeControls++
	h.dispatchWG.Add(1)
	h.mu.Unlock()
	go func() {
		defer h.dispatchWG.Done()
		defer func() { h.mu.Lock(); c.controlRunning = false; h.activeControls--; h.mu.Unlock() }()
		runCtx, cancel := h.commandContext(ctx, false)
		defer cancel()
		run(runCtx)
	}()
	return true
}

func (h *Hub) waitDispatches(ctx context.Context) error {
	done := make(chan struct{})
	go func() { h.dispatchWG.Wait(); close(done) }()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
