package session

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestStage3_KimiWebVsACPLaneHostServicesAndResumeHistoryNone(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	dir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "gian.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	defer db.Close()

	wsDir := t.TempDir()
	wsRec, err := db.Workspaces().Create(ctx, storage.Workspace{
		ID:   "ws-stage3-kimi",
		Name: "Stage3Kimi",
		Path: wsDir,
	})
	if err != nil {
		t.Fatalf("create workspace: %v", err)
	}

	recPath := filepath.Join(dir, "kimi-host-services.ndjson")
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	issuer := newStubHostServiceIssuer("http://127.0.0.1:18995/internal/mcp")

	mgr, err := NewManager(ctx, ManagerOptions{
		DB:           db,
		Bus:          bus.New(),
		Supervisor:   proxy.NewSupervisor(),
		HostServices: issuer,
		DataDir:      dir,
		ProxySpawner: func(_ context.Context, sess storage.Session, _ string) (proxy.SpawnSpec, error) {
			return proxy.SpawnSpec{
				Command: exe,
				Args:    []string{"-test.run=^TestSessionProxyHelperProcess$"},
				EnvOptions: proxy.ProxyEnvOptions{
					PluginID:      "kimi",
					PluginDataDir: dir,
					UserHome:      dir,
					ExtraOverrides: map[string]string{
						"GIAN_TEST_SESSION_PROXY":              "1",
						"GIAN_TEST_PROXY_PLUGIN_ID":            "kimi",
						"GIAN_TEST_PROXY_RECORD_HOST_SERVICES": recPath,
					},
				},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer func() { _ = mgr.Close(context.Background()) }()

	wsID := wsRec.ID
	webName := "Kimi Web Regular"
	webSess, err := mgr.CreateSession(ctx, CreateSessionInput{
		WorkspaceID: &wsID,
		Executor:    "kimi",
		Name:        &webName,
	})
	if err != nil {
		t.Fatalf("CreateSession web: %v", err)
	}

	acpName := "Kimi ACP Worker"
	acpSess, err := mgr.CreateSession(ctx, CreateSessionInput{
		WorkspaceID: &wsID,
		Executor:    "kimi",
		Name:        &acpName,
		SessionType: "pa_worker",
	})
	if err != nil {
		t.Fatalf("CreateSession acp: %v", err)
	}

	// Older PA sessions can retain the default session type and no creator metadata.
	migrated, err := db.Sessions().Create(ctx, storage.Session{ID: "legacy-kimi", WorkspaceID: &wsID, Executor: "kimi", Status: "done"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO pa_bots(id,name,session_id,instructions) VALUES ('legacy','Migrated',?,'coordinate')`, migrated.ID); err != nil {
		t.Fatal(err)
	}
	if err := mgr.attachLiveProxySession(ctx, &migrated, wsDir, nil, nil, false); err != nil {
		t.Fatal(err)
	}

	raw, err := os.ReadFile(recPath)
	if err != nil {
		t.Fatalf("read record file: %v", err)
	}
	type record struct {
		Method       string                        `json:"method"`
		SessionID    string                        `json:"sessionId"`
		HostServices []proxy.HostServiceDescriptor `json:"hostServices"`
	}
	bySess := map[string]record{}
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var r record
		if err := json.Unmarshal([]byte(line), &r); err == nil {
			bySess[r.SessionID] = r
		}
	}
	if got := len(bySess[webSess.ID].HostServices); got != 1 {
		t.Fatalf("regular kimi session on Gian-tool-capable proxy must attach 1 hostService, got %d", got)
	}
	if got := len(bySess[migrated.ID].HostServices); got != 1 {
		t.Fatalf("migrated bot requires one session lease, got %d", got)
	}
	if got := len(bySess[acpSess.ID].HostServices); got != 1 {
		t.Fatalf("pa_worker kimi session must attach 1 hostService (ACP lane), got %d", got)
	}

	// Verify sessionHasPersistedHistory distinguishes initial adoption from resume.
	if mgr.sessionHasPersistedHistory(ctx, acpSess.ID) {
		t.Fatalf("fresh session should not report persisted history")
	}
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: acpSess.ID, Text: "hello acp", Busy: "fail"}); err != nil {
		t.Fatalf("SendMessage acp: %v", err)
	}
	waitUntil(t, 5*time.Second, func() bool {
		return mgr.sessionHasPersistedHistory(ctx, acpSess.ID)
	}, "acp session persisted turn")

	// Verify nil-client sessions still omit HostServices, while live MCP-capable
	// sessions attach HostServices across normal coding, PA bot, and worker sessions.
	if shouldAttachHostServices(storage.Session{Executor: "io.gian.antigravity", SessionType: ""}, nil, nil) {
		t.Fatalf("nil client must return false")
	}
	if ls := mgr.getLiveSession(webSess.ID); ls == nil || !shouldAttachHostServices(storage.Session{Executor: "io.gian.antigravity", SessionType: ""}, nil, ls.client) {
		t.Fatalf("normal coding session on MCP-capable Antigravity proxy must attach HostServices")
	}
	if ls := mgr.getLiveSession(webSess.ID); ls == nil || shouldAttachHostServices(storage.Session{Executor: "io.gian.antigravity", SessionType: "translation"}, nil, ls.client) {
		t.Fatalf("text-only translation session must NOT attach HostServices")
	}
	if isPASessionType("") || isPASessionType("regular") || !isPASessionType("pa_worker") || !isPASessionType("manager") {
		t.Fatalf("unexpected isPASessionType classification")
	}
}

func TestStage3_StopSessionPreservesProxyTurnCompletedEvent(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	dir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "gian.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	defer db.Close()

	wsDir := t.TempDir()
	wsRec, err := db.Workspaces().Create(ctx, storage.Workspace{
		ID:   "ws-stage3-stop",
		Name: "Stage3Stop",
		Path: wsDir,
	})
	if err != nil {
		t.Fatalf("create workspace: %v", err)
	}

	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}

	mgr, err := NewManager(ctx, ManagerOptions{
		DB:         db,
		Bus:        bus.New(),
		Supervisor: proxy.NewSupervisor(),
		DataDir:    dir,
		ProxySpawner: func(_ context.Context, sess storage.Session, _ string) (proxy.SpawnSpec, error) {
			return proxy.SpawnSpec{
				Command: exe,
				Args:    []string{"-test.run=^TestSessionProxyHelperProcess$"},
				EnvOptions: proxy.ProxyEnvOptions{
					PluginID:      "codex",
					PluginDataDir: dir,
					UserHome:      dir,
					ExtraOverrides: map[string]string{
						"GIAN_TEST_SESSION_PROXY": "1",
					},
				},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer func() { _ = mgr.Close(context.Background()) }()

	wsID := wsRec.ID
	name := "StopSession Interrupt Event"
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{
		WorkspaceID: &wsID,
		Executor:    "codex",
		Name:        &name,
	})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	rec, err := mgr.SendMessage(ctx, SendMessageInput{
		SessionID: sess.ID,
		Text:      "hold:interrupt-test",
		Busy:      "fail",
	})
	if err != nil {
		t.Fatalf("SendMessage: %v", err)
	}

	waitUntil(t, 5*time.Second, func() bool {
		s, gErr := mgr.GetSession(ctx, sess.ID)
		return gErr == nil && s.Status == "running"
	}, "session running")

	alreadyIdle, err := mgr.StopSession(ctx, sess.ID, nil)
	if err != nil {
		t.Fatalf("StopSession: %v", err)
	}
	if alreadyIdle {
		t.Fatalf("expected alreadyIdle=false for active turn")
	}

	// Authoritative proxy turn.completed(stopReason=interrupted) must NOT be dropped:
	// it must persist state.turn-completed with status=stopped and transition turn/session cleanly.
	waitUntil(t, 5*time.Second, func() bool {
		var count int
		_ = db.Reader().QueryRowContext(ctx, `
			SELECT COUNT(1) FROM events
			WHERE session_id = ? AND turn_id = ? AND type = 'state.turn-completed'
		`, sess.ID, rec.TurnID).Scan(&count)
		return count == 1
	}, "state.turn-completed event persisted on interrupt")

	var turnStatus, stopReason string
	if err := db.Reader().QueryRowContext(ctx, `SELECT status, COALESCE(stop_reason, '') FROM turns WHERE id = ?`, rec.TurnID).Scan(&turnStatus, &stopReason); err != nil {
		t.Fatalf("query turn: %v", err)
	}
	if turnStatus != "stopped" || stopReason != "interrupted" {
		t.Fatalf("unexpected turn state after interrupt: status=%q stop_reason=%q", turnStatus, stopReason)
	}
}

func TestStage3_ForkSessionPreservesTurnConfigOptions(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	dir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "gian.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	defer db.Close()

	wsDir := t.TempDir()
	wsRec, err := db.Workspaces().Create(ctx, storage.Workspace{
		ID:   "ws-stage3-fork-opts",
		Name: "Stage3ForkOpts",
		Path: wsDir,
	})
	if err != nil {
		t.Fatalf("create workspace: %v", err)
	}

	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}

	mgr, err := NewManager(ctx, ManagerOptions{
		DB:         db,
		Bus:        bus.New(),
		Supervisor: proxy.NewSupervisor(),
		DataDir:    dir,
		ProxySpawner: func(_ context.Context, sess storage.Session, _ string) (proxy.SpawnSpec, error) {
			return proxy.SpawnSpec{
				Command: exe,
				Args:    []string{"-test.run=^TestSessionProxyHelperProcess$"},
				EnvOptions: proxy.ProxyEnvOptions{
					PluginID:      "io.gian.antigravity",
					PluginDataDir: dir,
					UserHome:      dir,
					ExtraOverrides: map[string]string{
						"GIAN_TEST_SESSION_PROXY":   "1",
						"GIAN_TEST_PROXY_PLUGIN_ID": "io.gian.antigravity",
					},
				},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer func() { _ = mgr.Close(context.Background()) }()

	wsID := wsRec.ID
	name := "AGY Parent"
	effort := "low"
	parent, err := mgr.CreateSession(ctx, CreateSessionInput{
		WorkspaceID:    &wsID,
		Executor:       "io.gian.antigravity",
		Name:           &name,
		ThinkingEffort: &effort,
	})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	// Simulate Antigravity's advertised turnConfigOptions (model + thinking, NO effort).
	mgr.liveMu.Lock()
	if ls := mgr.live[parent.ID]; ls != nil {
		ls.turnConfigOptions = []proxy.ConfigOption{
			{ID: "model", Binding: "turn", Control: "select"},
			{ID: "thinking", Binding: "turn", Control: "select"},
		}
		ls.turnConfigRevision = "rev-agy-1"
	}
	mgr.liveMu.Unlock()

	forked, _, err := mgr.ForkSession(ctx, ForkSessionInput{
		SourceSessionID: parent.ID,
		Name:            "AGY Forked",
		Anchor:          ForkAnchorInput{Type: "head"},
	})
	if err != nil {
		t.Fatalf("ForkSession: %v", err)
	}

	mgr.liveMu.RLock()
	forkLive := mgr.live[forked.ID]
	var gotIDs []string
	var gotRev string
	if forkLive != nil {
		gotRev = forkLive.turnConfigRevision
		for _, o := range forkLive.turnConfigOptions {
			gotIDs = append(gotIDs, o.ID)
		}
	}
	mgr.liveMu.RUnlock()

	if len(gotIDs) != 2 || gotIDs[0] != "model" || gotIDs[1] != "thinking" || gotRev != "rev-agy-1" {
		t.Fatalf("ForkSession lost turnConfigOptions: ids=%v rev=%q", gotIDs, gotRev)
	}
}

func TestStage3_RecoverSessionToleratesReplayCapabilityNotSupported(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	dir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "gian.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	defer db.Close()

	wsDir := t.TempDir()
	wsRec, err := db.Workspaces().Create(ctx, storage.Workspace{
		ID:   "ws-stage3-kimi-acp-recover",
		Name: "Stage3KimiACPRecover",
		Path: wsDir,
	})
	if err != nil {
		t.Fatalf("create workspace: %v", err)
	}

	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}

	mgr, err := NewManager(ctx, ManagerOptions{
		DB:         db,
		Bus:        bus.New(),
		Supervisor: proxy.NewSupervisor(),
		DataDir:    dir,
		ProxySpawner: func(_ context.Context, sess storage.Session, _ string) (proxy.SpawnSpec, error) {
			return proxy.SpawnSpec{
				Command: exe,
				Args:    []string{"-test.run=^TestSessionProxyHelperProcess$"},
				EnvOptions: proxy.ProxyEnvOptions{
					PluginID:      "kimi",
					PluginDataDir: dir,
					UserHome:      dir,
					ExtraOverrides: map[string]string{
						"GIAN_TEST_SESSION_PROXY":      "1",
						"GIAN_TEST_PROXY_PLUGIN_ID":    "kimi",
						"GIAN_TEST_REPLAY_UNSUPPORTED": "1",
					},
				},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer func() { _ = mgr.Close(context.Background()) }()

	wsID := wsRec.ID
	name := "Kimi ACP Session"
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{
		WorkspaceID: &wsID,
		Executor:    "kimi",
		Name:        &name,
	})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	// Detach live handle to simulate Host restart, then recover.
	if old := mgr.takeLiveSession(sess.ID); old != nil {
		mgr.releaseLiveSessionClient(ctx, old)
	}

	recovered, err := mgr.RecoverSession(ctx, sess.ID)
	if err != nil {
		t.Fatalf("RecoverSession must tolerate CAPABILITY_NOT_SUPPORTED from session.replay, got: %v", err)
	}
	if recovered.ID != sess.ID {
		t.Fatalf("unexpected recovered session ID: %q", recovered.ID)
	}
	if mgr.getLiveSession(sess.ID) == nil {
		t.Fatalf("expected live session to be attached after recovery")
	}
}

func TestStage3_RecoverZeroTurnSessionFallsBackOnNativeSessionNotFound(t *testing.T) {
	for _, executor := range []string{"codex", "io.minimax.code"} {
		t.Run(executor, func(t *testing.T) { testDeferredPersistence(t, executor) })
	}
}

func testDeferredPersistence(t *testing.T, executor string) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	dir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "gian.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	defer db.Close()

	wsDir := t.TempDir()
	wsRec, err := db.Workspaces().Create(ctx, storage.Workspace{
		ID:   "ws-stage3-codex-0turn-recover",
		Name: "Stage3Codex0TurnRecover",
		Path: wsDir,
	})
	if err != nil {
		t.Fatalf("create workspace: %v", err)
	}

	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}

	var rejectID string
	var nativePrefix string
	issuer := newStubHostServiceIssuer("http://127.0.0.1:8990/internal/mcp")
	mgr, err := NewManager(ctx, ManagerOptions{
		HostServices: issuer,
		DB:           db,
		Bus:          bus.New(),
		Supervisor:   proxy.NewSupervisor(),
		DataDir:      dir,
		ProxySpawner: func(_ context.Context, sess storage.Session, _ string) (proxy.SpawnSpec, error) {
			extra := map[string]string{
				"GIAN_TEST_SESSION_PROXY":      "1",
				"GIAN_TEST_PROXY_PLUGIN_ID":    executor,
				"GIAN_TEST_REPLAY_UNSUPPORTED": "1",
			}
			if executor == "io.minimax.code" {
				extra["GIAN_TEST_PROXY_SCOPE"] = "session"
			}
			if rejectID != "" {
				extra["GIAN_TEST_REJECT_NATIVE_SESSION"] = rejectID
			}
			if nativePrefix != "" {
				extra["GIAN_TEST_NATIVE_PREFIX"] = nativePrefix
			}
			return proxy.SpawnSpec{
				Command: exe,
				Args:    []string{"-test.run=^TestSessionProxyHelperProcess$"},
				EnvOptions: proxy.ProxyEnvOptions{
					PluginID:       executor,
					PluginDataDir:  dir,
					UserHome:       dir,
					ExtraOverrides: extra,
				},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer func() { _ = mgr.Close(context.Background()) }()

	wsID := wsRec.ID
	name := "Bot A"
	actor := "bot:recovery"
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{
		WorkspaceID:      &wsID,
		Executor:         executor,
		CreatedByActorID: &actor,
		Name:             &name,
		SessionType:      "manager",
	})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	if sess.NativeSessionID == nil || *sess.NativeSessionID == "" {
		t.Fatalf("expected initial native_session_id, got %+v", sess.NativeSessionID)
	}
	staleNative := *sess.NativeSessionID

	if !issuer.activated[sess.ID] {
		t.Fatal("missing PA bot MCP lease")
	}
	// Simulate a restart before the first prompt made the native ID durable.
	if old := mgr.takeLiveSession(sess.ID); old != nil {
		mgr.releaseLiveSessionClient(ctx, old)
	}
	_ = mgr.supervisor.ShutdownAll(ctx)
	rejectID = staleNative
	nativePrefix = "fresh-"

	recovered, err := mgr.RecoverSession(ctx, sess.ID)
	if err != nil {
		t.Fatalf("RecoverSession on 0-turn session MUST fall back to fresh native session on NATIVE_SESSION_NOT_FOUND, got: %v", err)
	}
	if recovered.NativeSessionID == nil || *recovered.NativeSessionID != "fresh-"+sess.ID {
		t.Fatalf("expected persisted fresh native_session_id %q, got %+v", "fresh-"+sess.ID, recovered.NativeSessionID)
	}

	// Safety invariant: once the session HAS persisted turns, NATIVE_SESSION_NOT_FOUND must NOT silently wipe history.
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO turns (id, session_id, turn_number, status, input_json, config_json)
		VALUES ('turn-hist-1', ?, 1, 'completed', '[]', '{}')
	`, sess.ID); err != nil {
		t.Fatalf("seed persisted turn: %v", err)
	}
	if old := mgr.takeLiveSession(sess.ID); old != nil {
		mgr.releaseLiveSessionClient(ctx, old)
	}
	_ = mgr.supervisor.ShutdownAll(ctx)
	rejectID = "fresh-" + sess.ID
	nativePrefix = "should-not-replace-"

	if _, err := mgr.RecoverSession(ctx, sess.ID); !isNativeSessionNotFoundErr(err) {
		t.Fatalf("expected NATIVE_SESSION_NOT_FOUND to fail closed when session has persisted history, got: %v", err)
	}
}

func TestStage3_AttachPopulatesCatalogTurnConfigOptions(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	dir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "gian.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	defer db.Close()

	wsDir := t.TempDir()
	wsRec, err := db.Workspaces().Create(ctx, storage.Workspace{
		ID:   "ws-stage3-dsh-opts",
		Name: "Stage3DshOpts",
		Path: wsDir,
	})
	if err != nil {
		t.Fatalf("create workspace: %v", err)
	}

	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}

	mgr, err := NewManager(ctx, ManagerOptions{
		DB:         db,
		Bus:        bus.New(),
		Supervisor: proxy.NewSupervisor(),
		DataDir:    dir,
		ProxySpawner: func(_ context.Context, sess storage.Session, _ string) (proxy.SpawnSpec, error) {
			return proxy.SpawnSpec{
				Command: exe,
				Args:    []string{"-test.run=^TestSessionProxyHelperProcess$"},
				EnvOptions: proxy.ProxyEnvOptions{
					PluginID:      "ai.deepseek.harness",
					PluginDataDir: dir,
					UserHome:      dir,
					ExtraOverrides: map[string]string{
						"GIAN_TEST_SESSION_PROXY":   "1",
						"GIAN_TEST_PROXY_PLUGIN_ID": "ai.deepseek.harness",
					},
				},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer func() { _ = mgr.Close(context.Background()) }()

	wsID := wsRec.ID
	name := "DSH Catalog Turn Opts"
	autoMode := "auto"
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{
		WorkspaceID:  &wsID,
		Executor:     "ai.deepseek.harness",
		Name:         &name,
		ApprovalMode: &autoMode,
	})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	mgr.liveMu.RLock()
	ls := mgr.live[sess.ID]
	var gotIDs []string
	if ls != nil {
		for _, o := range ls.turnConfigOptions {
			gotIDs = append(gotIDs, o.ID)
		}
	}
	mgr.liveMu.RUnlock()

	if len(gotIDs) == 0 || gotIDs[0] != "model" {
		t.Fatalf("expected catalog turnConfigOptions to populate liveSession when session.create omits them, got %v", gotIDs)
	}
}
