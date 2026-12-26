package proxy

import (
	"context"
	"errors"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

func TestSpawnRejectsAlreadyCanceledContext(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	c, err := Spawn(ctx, helperSpawnSpec(t, "normal", nil, nil))
	if c != nil {
		_ = c.Close(t.Context())
		t.Fatal("started a process for a canceled request")
	}
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("spawn: %v", err)
	}
}

func TestStdoutEOFEndsPendingCallAndReapsLeader(t *testing.T) {
	spec := helperSpawnSpec(t, "normal", nil, nil)
	spec.Command = "/bin/sh"
	spec.Args = []string{"-c", "read -r line; exec 1>&-; exec sleep 30"}
	spec.CallLimit = 2 * time.Second
	c, err := Spawn(t.Context(), spec)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close(t.Context())
	if err := c.Call(t.Context(), "initialize", nil, nil); !errors.Is(err, ErrProcessExited) {
		t.Fatalf("lost response pipe: %v", err)
	}
	select {
	case <-c.WaitDone():
	case <-time.After(2 * time.Second):
		t.Fatal("leader survived loss of its response pipe")
	}
}

func TestClaimedCreateReplyWinsCallLimit(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		c := &Client{
			spec:            SpawnSpec{WriteTimeout: time.Second, CallLimit: time.Minute},
			maxLineLen:      MaxNDJSONLineBytes,
			writeCh:         make(chan *outboundWrite),
			pending:         make(map[string]*pendingRPC),
			expiredIDs:      make(map[string]struct{}),
			timedOutCreates: make(map[string]string),
		}
		done := make(chan error, 1)
		go func() {
			done <- c.callInternal(t.Context(), "session.create", nil, nil, "session")
		}()
		msg := <-c.writeCh
		msg.done <- nil
		synctest.Wait()

		// Pause resolvePending between claiming the response under mu and
		// delivering it. No late response remains to clean up this create.
		c.mu.Lock()
		p := c.pending["req-1"]
		delete(c.pending, "req-1")
		c.mu.Unlock()
		time.Sleep(time.Minute)
		synctest.Wait()
		p.ch <- rpcResponseResult{result: []byte("{}")}
		if err := <-done; err != nil {
			t.Fatalf("discarded claimed reply: %v (late creates: %d)", err, len(c.timedOutCreates))
		}
	})
}

func TestSupervisorReleasesIdleKeyLocks(t *testing.T) {
	s := NewSupervisor()
	var wg sync.WaitGroup
	var completed int
	for range 32 {
		wg.Go(func() {
			unlock := s.LockKey("session")
			defer unlock()
			completed++ // Same-key callers must remain serialized.
		})
	}
	wg.Wait()
	if completed != 32 {
		t.Fatalf("completed %d critical sections", completed)
	}
	if n := len(s.keyLocks); n != 0 {
		t.Fatalf("retained %d idle key locks", n)
	}
}
