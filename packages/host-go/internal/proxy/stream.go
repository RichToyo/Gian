package proxy

import "fmt"

type openingFrame struct {
	n   *Notification
	err error
}

type streamBuffer struct {
	frames   []openingFrame
	bytes    int
	overflow bool
}

// Reserve before writing the RPC, not when its response wakes the caller.
// Unknown streams cannot establish ownership: only a validated result can.
func (c *Client) beginStream(sessionID string) (func(), error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if sessionID == "" || c.opening[sessionID] != nil {
		return nil, fmt.Errorf("%w: invalid or concurrent stream open for %q", ErrPreDispatch, sessionID)
	}
	b := &streamBuffer{}
	c.opening[sessionID] = b
	return func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		if c.opening[sessionID] == b {
			delete(c.opening, sessionID)
		}
	}, nil
}

func (c *Client) registerStreamOwner(streamID, sessionID string) error {
	c.mu.Lock()
	_, retired := c.retired[streamID]
	st := c.streams[streamID]
	if streamID == "" || sessionID == "" || retired || c.closed || c.shuttingDown ||
		(st != nil && (st.sessionID != sessionID || st.opening != nil)) {
		c.mu.Unlock()
		return fmt.Errorf("%w: invalid stream %q for session %q", ErrProtocolViolation, streamID, sessionID)
	}
	if st != nil {
		// A same-owner resume is a snapshot. The reader kept routing this
		// generation during the RPC; retain its cursor, dedup and turn fences.
		delete(c.opening, sessionID)
		c.mu.Unlock()
		return nil
	}
	c.streams[streamID] = &streamSeqState{
		sessionID:     sessionID,
		opening:       c.opening[sessionID],
		seenEventIDs:  make(map[string]string),
		terminalTurns: make(map[string]bool),
	}
	delete(c.opening, sessionID)
	c.mu.Unlock()
	if !c.spec.DeferStreamNotifications {
		c.ActivateStream(sessionID, streamID)
	}
	return nil
}

func (c *Client) bufferOpeningFrame(n *Notification, err error, size int) bool {
	if n.SessionID == "" || n.StreamID == "" {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, retired := c.retired[n.StreamID]; retired {
		return true
	}
	b := c.opening[n.SessionID]
	if st := c.streams[n.StreamID]; st != nil {
		if st.sessionID != n.SessionID {
			return false
		}
		b = st.opening
	}
	if b == nil {
		return false
	}
	// Bound both decoded frame count and wire bytes. Overflow faults the
	// opening stream rather than losing an event or blocking the shared reader.
	if b.overflow || len(b.frames) >= 64 || b.bytes+size > MaxNDJSONLineBytes {
		b.overflow = true
		return true
	}
	b.frames = append(b.frames, openingFrame{n, err})
	b.bytes += size
	return true
}

// ActivateStream drains only the confirmed generation. Keep the gate in place
// through callbacks so the reader cannot overtake an earlier notification.
func (c *Client) ActivateStream(sessionID, streamID string) {
	for {
		c.mu.Lock()
		st := c.streams[streamID]
		if st == nil || st.sessionID != sessionID || st.opening == nil {
			c.mu.Unlock()
			return
		}
		b := st.opening
		if b.overflow {
			c.mu.Unlock()
			_ = c.deliverNotification(&Notification{SessionID: sessionID, StreamID: streamID},
				fmt.Errorf("%w: opening notification buffer exceeded for stream %q", ErrProtocolViolation, streamID))
			return
		}
		if len(b.frames) == 0 {
			st.opening = nil
			c.mu.Unlock()
			return
		}
		frame := b.frames[0]
		b.frames[0] = openingFrame{}
		b.frames = b.frames[1:]
		c.mu.Unlock()
		if frame.n.StreamID == streamID {
			_ = c.deliverNotification(frame.n, frame.err)
		}
	}
}

// StreamReady checks the exact generation independently of process health.
func (c *Client) StreamReady(sessionID, streamID string) bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	st := c.streams[streamID]
	return !c.closed && st != nil && st.sessionID == sessionID && st.opening == nil
}

func (c *Client) retireStream(sessionID, streamID string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	st := c.streams[streamID]
	if st == nil || st.sessionID != sessionID {
		return false
	}
	delete(c.streams, streamID)
	c.retired[streamID] = struct{}{}
	return true
}
