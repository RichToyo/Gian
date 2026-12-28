package proxy

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestStreamRegistrationSessionReattach(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	c, err := Spawn(ctx, helperSpawnSpec(t, "normal", nil, nil))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close(context.Background())
	if _, err := c.Initialize(ctx); err != nil {
		t.Fatal(err)
	}
	params := SessionCreateParams{
		SessionID: "owner", Workspace: WorkspaceSpec{CWD: t.TempDir()},
		NativeSession: &NativeSessionRef{ID: "native"},
	}
	first, err := c.SessionCreate(ctx, params)
	if err != nil {
		t.Fatal(err)
	}
	streamID := first.Session.StreamID
	end := &Notification{
		SessionID: params.SessionID, StreamID: streamID, EventID: "done", Sequence: 1,
		Scope: ScopeTurn, TurnID: "first", FrameType: FrameTurnCompleted, Method: NotifyTurnCompleted,
	}
	if err := c.validateNotificationOrdering(end); err != nil {
		t.Fatal(err)
	}
	if err := c.registerStreamOwner(streamID, "other"); !errors.Is(err, ErrProtocolViolation) {
		t.Fatalf("another owner claimed a live stream: %v", err)
	}
	again, err := c.SessionCreate(ctx, params)
	if err != nil || again.Session.StreamID != streamID || !c.StreamReady(params.SessionID, streamID) {
		t.Fatalf("same-stream session.create: stream=%q err=%v", again.Session.StreamID, err)
	}
	if err := c.validateNotificationOrdering(end); !errors.Is(err, errCanonicalDuplicate) {
		t.Fatalf("reattach lost event deduplication: %v", err)
	}
	next := &Notification{
		SessionID: params.SessionID, StreamID: streamID, EventID: "start", Sequence: 2,
		Scope: ScopeTurn, TurnID: "first", FrameType: FrameTurnStarted, Method: NotifyTurnStarted,
	}
	if err := c.validateNotificationOrdering(next); !errors.Is(err, ErrProtocolViolation) || !strings.Contains(err.Error(), "after terminal") {
		t.Fatalf("reattach lost terminal fencing: %v", err)
	}
	next.TurnID = "second"
	if err := c.validateNotificationOrdering(next); err != nil {
		t.Fatalf("reattach lost sequence cursor: %v", err)
	}
	if !c.retireStream(params.SessionID, streamID) {
		t.Fatal("could not retire the live stream")
	}
	if _, err := c.SessionCreate(ctx, params); !errors.Is(err, ErrProtocolViolation) {
		t.Fatalf("same owner reopened a retired stream: %v", err)
	}
}

func TestStreamRegistrationRejectsBufferedFaults(t *testing.T) {
	for _, tc := range []struct {
		name string
		size int
		want string
	}{
		{"gap", 100, "unexpected sequence 2 (expected 1)"},
		{"overflow", MaxNDJSONLineBytes + 1, "buffer exceeded"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := &Client{
				initialized: true,
				opening:     make(map[string]*streamBuffer),
				streams:     make(map[string]*streamSeqState),
				retired:     make(map[string]struct{}),
			}
			var faults []SessionFault
			c.spec.OnSessionFault = func(f SessionFault) { faults = append(faults, f) }
			c.spec.OnNotification = func(*Notification) { t.Fatal("invalid notification delivered") }
			discard, err := c.beginStream("a")
			if err != nil {
				t.Fatal(err)
			}
			defer discard()
			frame := &Notification{SessionID: "a", StreamID: "new", Sequence: 2, EventID: "e2"}
			if !c.bufferOpeningFrame(frame, nil, tc.size) {
				t.Fatal("opening frame not buffered")
			}
			if err := c.registerStreamOwner("new", "a"); err != nil {
				t.Fatal(err)
			}
			if len(faults) != 1 || !strings.Contains(faults[0].Err.Error(), tc.want) || c.streams["new"] != nil {
				t.Fatalf("expected one scoped fault and no owner, got %+v", faults)
			}
			if !c.bufferOpeningFrame(frame, nil, 100) {
				t.Fatal("retired traffic escaped quarantine")
			}
			if err := c.registerStreamOwner("new", "a"); !errors.Is(err, ErrProtocolViolation) {
				t.Fatalf("retired stream was reusable: %v", err)
			}
		})
	}
}
