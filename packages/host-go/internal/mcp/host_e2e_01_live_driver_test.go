package mcp_test

import (
	"context"
	"fmt"
	"path/filepath"
	"sync"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

type spyLiveSessionDriver struct {
	mu           sync.Mutex
	inner        *pa.SQLiteSessionDriver
	sendCalls    []pa.SendMessageRequest
	stopCalls    []string
	failSendBusy bool
}

func (s *spyLiveSessionDriver) CreateSession(ctx context.Context, req pa.CreateSessionRequest) (storage.Session, error) {
	return s.inner.CreateSession(ctx, req)
}

func (s *spyLiveSessionDriver) SendMessage(ctx context.Context, req pa.SendMessageRequest) (pa.DeliveryResult, error) {
	s.mu.Lock()
	s.sendCalls = append(s.sendCalls, req)
	failBusy := s.failSendBusy
	s.mu.Unlock()
	if failBusy && req.Busy == "fail" {
		return pa.DeliveryResult{}, fmt.Errorf("session: session busy")
	}
	return s.inner.SendMessage(ctx, req)
}

func (s *spyLiveSessionDriver) StopSession(ctx context.Context, sessionID string) (bool, error) {
	s.mu.Lock()
	s.stopCalls = append(s.stopCalls, sessionID)
	s.mu.Unlock()
	return s.inner.StopSession(ctx, sessionID)
}

func (s *spyLiveSessionDriver) GetSession(ctx context.Context, sessionID string) (storage.Session, error) {
	return s.inner.GetSession(ctx, sessionID)
}

func TestHostE2E01_SessionSendAndStopUseLiveSessionDriver(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "gian.db")})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()

	evBus := bus.New()
	defer evBus.Close()
	spy := &spyLiveSessionDriver{inner: pa.NewSQLiteSessionDriver(db)}

	paEng, err := pa.NewEngine(pa.EngineOptions{
		DB:       db,
		DataDir:  dataDir,
		Bus:      evBus,
		Sessions: spy,
	})
	if err != nil {
		t.Fatalf("new pa engine: %v", err)
	}

	creds := mcp.NewCredentialStore(db, paEng, nil)
	disp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB:          db,
		Bus:         evBus,
		PA:          paEng,
		Credentials: creds,
	})
	if err != nil {
		t.Fatalf("new dispatcher: %v", err)
	}

	ws, err := db.Workspaces().Create(ctx, storage.Workspace{
		ID:   "ws-e2e01",
		Name: "ws",
		Path: dataDir,
	})
	if err != nil {
		t.Fatalf("create workspace: %v", err)
	}
	sess, err := db.Sessions().Create(ctx, storage.Session{
		ID:          "sess-worker-e2e01",
		WorkspaceID: &ws.ID,
		Executor:    "codex",
		Status:      "done",
	})
	if err != nil {
		t.Fatalf("create session: %v", err)
	}

	adminActor := mcp.Actor{
		Kind:         mcp.ActorExternalController,
		CredentialID: "cred-admin-e2e01",
		CallerID:     "caller-admin-e2e01",
		Role:         mcp.RoleAdmin,
		Grants:       []string{"session.send", "session.stop"},
	}

	// 1. session.send must dispatch through spy (pa.Engine.Sessions()), not a raw SQLiteSessionDriver.
	resSend := disp.Dispatch(ctx, adminActor, "req-send-1", "session.send", map[string]any{
		"session_id": sess.ID,
		"text":       "Follow-up check via live driver",
		"busy":       "queue",
	}, "idem-send-1")
	if !resSend.OK {
		t.Fatalf("session.send failed: %+v", resSend.Error)
	}

	spy.mu.Lock()
	if len(spy.sendCalls) != 1 {
		spy.mu.Unlock()
		t.Fatalf("expected 1 live driver SendMessage call, got %d", len(spy.sendCalls))
	}
	if spy.sendCalls[0].SessionID != sess.ID || spy.sendCalls[0].Text != "Follow-up check via live driver" || spy.sendCalls[0].Busy != "queue" {
		got := spy.sendCalls[0]
		spy.mu.Unlock()
		t.Fatalf("unexpected SendMessage request: %+v", got)
	}
	spy.mu.Unlock()

	// 2. While running, busy=queue must route through live driver and return state=queued.
	resQueued := disp.Dispatch(ctx, adminActor, "req-send-2", "session.send", map[string]any{
		"session_id": sess.ID,
		"text":       "Queued follow-up",
		"busy":       "queue",
	}, "idem-send-queue")
	if !resQueued.OK {
		t.Fatalf("queued session.send failed: %+v", resQueued.Error)
	}

	// 3. While running, busy=steer must route through live driver.
	resSteer := disp.Dispatch(ctx, adminActor, "req-send-3", "session.send", map[string]any{
		"session_id": sess.ID,
		"text":       "Steer follow-up",
		"busy":       "steer",
	}, "idem-send-steer")
	if !resSteer.OK {
		t.Fatalf("steer session.send failed: %+v", resSteer.Error)
	}

	// 4. While running, busy=fail must return SESSION_BUSY.
	resFail := disp.Dispatch(ctx, adminActor, "req-send-4", "session.send", map[string]any{
		"session_id": sess.ID,
		"text":       "Should fail busy",
		"busy":       "fail",
	}, "idem-send-fail")
	if resFail.OK || resFail.Error == nil || resFail.Error.Code != mcp.ErrCodeSessionBusy {
		t.Fatalf("expected SESSION_BUSY for busy=fail on running session, got %+v", resFail)
	}

	// 5. session.stop must route through live driver StopSession.
	resStop := disp.Dispatch(ctx, adminActor, "req-stop-1", "session.stop", map[string]any{
		"session_id": sess.ID,
	}, "idem-stop-1")
	if !resStop.OK {
		t.Fatalf("session.stop failed: %+v", resStop.Error)
	}

	spy.mu.Lock()
	sendCount := len(spy.sendCalls)
	stopCalls := append([]string(nil), spy.stopCalls...)
	spy.mu.Unlock()
	if sendCount != 3 {
		t.Fatalf("expected 3 live driver SendMessage calls (start, queue, steer), got %d", sendCount)
	}
	if len(stopCalls) != 1 || stopCalls[0] != sess.ID {
		t.Fatalf("expected 1 live driver StopSession call for %q, got %v", sess.ID, stopCalls)
	}

	// 6. Verify SQLite fallback still works cleanly when Dispatcher has no PA engine.
	dispNoPA, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB:  db,
		Bus: evBus,
	})
	if err != nil {
		t.Fatalf("new dispatcher without PA: %v", err)
	}
	resFallbackSend := dispNoPA.Dispatch(ctx, adminActor, "req-fb-1", "session.send", map[string]any{
		"session_id": sess.ID,
		"text":       "Fallback send",
	}, "idem-fallback-send")
	if !resFallbackSend.OK {
		t.Fatalf("fallback session.send failed: %+v", resFallbackSend.Error)
	}
	resFallbackStop := dispNoPA.Dispatch(ctx, adminActor, "req-fb-2", "session.stop", map[string]any{
		"session_id": sess.ID,
	}, "idem-fallback-stop")
	if !resFallbackStop.OK {
		t.Fatalf("fallback session.stop failed: %+v", resFallbackStop.Error)
	}
}
