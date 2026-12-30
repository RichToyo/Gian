package session

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

type stubHostServiceIssuer struct {
	mu          sync.Mutex
	endpoint    string
	prepared    map[string]string
	activated   map[string]bool
	revoked     map[string]int
	revokeCalls map[string]int
	activateErr error
}

func newStubHostServiceIssuer(endpoint string) *stubHostServiceIssuer {
	return &stubHostServiceIssuer{
		endpoint:    endpoint,
		prepared:    map[string]string{},
		activated:   map[string]bool{},
		revoked:     map[string]int{},
		revokeCalls: map[string]int{},
	}
}

func (s *stubHostServiceIssuer) Prepare(_ context.Context, sessionID string, provisional bool) (*HostServiceLease, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	credID := "cred-" + sessionID
	tok := "gian_mcp_v1.00000000-0000-0000-0000-000000000001.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	s.prepared[sessionID] = tok
	return &HostServiceLease{
		CredentialID: credID,
		Provisional:  provisional,
		Descriptor: proxy.HostServiceDescriptor{
			ID:       "gian",
			Protocol: "mcp",
			Transport: proxy.HostServiceTransport{
				Type: "streamable-http",
				URL:  s.endpoint,
				Headers: map[string]string{
					"Authorization": "Bearer " + tok,
				},
			},
		},
		Activate: func(_ context.Context) error {
			s.mu.Lock()
			defer s.mu.Unlock()
			s.activated[sessionID] = true
			return s.activateErr
		},
		Revoke: func(_ context.Context) error {
			s.mu.Lock()
			defer s.mu.Unlock()
			s.revoked[sessionID]++
			return nil
		},
	}, nil
}

func (s *stubHostServiceIssuer) RevokeSession(_ context.Context, sessionID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.revokeCalls[sessionID]++
	return nil
}

// TestHostP01_SessionCreateAndForkPopulateHostServices verifies HOST-P0-1:
// both SessionCreate and SessionFork populate HostServices (gian_mcp_v1) when the proxy
// advertises integration.mcp.streamableHttp, activate the provisional lease on publish,
// revoke credentials on delete, and omit HostServices when the capability is absent.
func TestHostP01_SessionCreateAndForkPopulateHostServices(t *testing.T) {
	testLeaseLifecycle(t, "codex")
}

func TestZCodeCodingAndBotHostServices(t *testing.T) {
	testLeaseLifecycle(t, "com.zhipu.zcode")
}

func TestClaudeSessionMCPAndApproval(t *testing.T) {
	testLeaseLifecycle(t, "claude")
}

func testLeaseLifecycle(t *testing.T, executor string) {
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
		ID:   "ws-host-p0-1",
		Name: "HostP01",
		Path: wsDir,
	})
	if err != nil {
		t.Fatalf("create workspace: %v", err)
	}

	recPath := filepath.Join(dir, "recorded-host-services.ndjson")
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	issuer := newStubHostServiceIssuer("http://127.0.0.1:8990/internal/mcp")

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
					PluginID:      executor,
					PluginDataDir: dir,
					UserHome:      dir,
					ExtraOverrides: map[string]string{
						"GIAN_TEST_SESSION_PROXY":              "1",
						"GIAN_TEST_PROXY_PLUGIN_ID":            executor,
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
	parentName := "Parent MCP Session"
	created, err := mgr.CreateSession(ctx, CreateSessionInput{
		WorkspaceID: &wsID,
		Executor:    executor,
		Name:        &parentName,
	})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	forked, _, err := mgr.ForkSession(ctx, ForkSessionInput{
		SourceSessionID: created.ID,
		Name:            "Forked MCP Session",
		Anchor:          ForkAnchorInput{Type: "head"},
	})
	if err != nil {
		t.Fatalf("ForkSession: %v", err)
	}

	raw, err := os.ReadFile(recPath)
	if err != nil {
		t.Fatalf("read recorded host services: %v", err)
	}
	type record struct {
		Method       string                        `json:"method"`
		SessionID    string                        `json:"sessionId"`
		HostServices []proxy.HostServiceDescriptor `json:"hostServices"`
	}
	var records []record
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var r record
		if err := json.Unmarshal([]byte(line), &r); err != nil {
			t.Fatalf("unmarshal record %q: %v", line, err)
		}
		records = append(records, r)
	}
	if len(records) < 2 {
		t.Fatalf("expected >=2 recorded RPCs (session.create + session.fork), got %d", len(records))
	}
	checkHostSvc := func(rec record, wantMethod, wantSessID string) {
		t.Helper()
		if rec.Method != wantMethod || rec.SessionID != wantSessID {
			t.Fatalf("expected %s for %s, got %s for %s", wantMethod, wantSessID, rec.Method, rec.SessionID)
		}
		if len(rec.HostServices) != 1 {
			t.Fatalf("%s: expected 1 hostService descriptor, got %d", wantMethod, len(rec.HostServices))
		}
		hs := rec.HostServices[0]
		if hs.ID != "gian" || hs.Protocol != "mcp" || hs.Transport.Type != "streamable-http" {
			t.Fatalf("%s: unexpected hostService %+v", wantMethod, hs)
		}
		if hs.Transport.URL != "http://127.0.0.1:8990/internal/mcp" {
			t.Fatalf("%s: unexpected url %q", wantMethod, hs.Transport.URL)
		}
		if !strings.HasPrefix(hs.Transport.Headers["Authorization"], "Bearer gian_mcp_v1.") {
			t.Fatalf("%s: unexpected Authorization header %q", wantMethod, hs.Transport.Headers["Authorization"])
		}
	}
	checkHostSvc(records[0], "session.create", created.ID)
	checkHostSvc(records[1], "session.fork", forked.ID)

	issuer.mu.Lock()
	parentAct := issuer.activated[created.ID]
	forkAct := issuer.activated[forked.ID]
	issuer.mu.Unlock()
	if !parentAct || !forkAct {
		t.Fatalf("expected both parent (%v) and forked (%v) provisional leases activated", parentAct, forkAct)
	}

	if err := mgr.DeleteSession(ctx, forked.ID, nil); err != nil {
		t.Fatalf("DeleteSession(forked): %v", err)
	}
	issuer.mu.Lock()
	revCount := issuer.revokeCalls[forked.ID]
	issuer.mu.Unlock()
	if revCount == 0 {
		t.Fatalf("expected DeleteSession to revoke host services for forked session")
	}

	if executor == "claude" {
		ls := mgr.getLiveSession(created.ID)
		if ls == nil || shouldAttachHostServices(created, map[string]any{"gian.translation": true}, ls.client) {
			t.Fatal("text-only sessions cannot receive Gian MCP")
		}
		check := func(explicit map[string]any, want string) {
			t.Helper()
			s, err := mgr.GetSession(ctx, created.ID)
			if err != nil {
				t.Fatal(err)
			}
			cfg, err := mgr.claudeTurnConfig(ctx, s, explicit)
			if err != nil || cfg["permission_mode"] != want || cfg["approval_mode"] != nil {
				t.Fatalf("want %s, got %v, %v", want, cfg, err)
			}
		}
		if err := mgr.mergeSessionJSONFields(ctx, created.ID, map[string]any{"permission_mode": "acceptEdits"}, nil, nil, nil); err != nil {
			t.Fatal(err)
		}
		check(nil, "acceptEdits")
		var sessionJSON string
		if err := db.Reader().QueryRowContext(ctx, "SELECT session_config_json FROM sessions WHERE id = ?", created.ID).Scan(&sessionJSON); err != nil || sessionJSON != "{}" {
			t.Fatalf("turn-only mode leaked to session.create: %v", err)
		}
		for _, native := range []string{"auto", "dontAsk", "acceptEdits", "plan", "bypassPermissions"} {
			if err := mgr.mergeSessionJSONFields(ctx, created.ID, nil, map[string]any{"permission_mode": native}, nil, nil); err != nil {
				t.Fatal(err)
			}
			check(nil, native)
		}
		for _, tc := range [][2]string{{"ask", "default"}, {"plan", "plan"}, {"auto", "acceptEdits"}, {"full-access", "bypassPermissions"}, {"custom", "default"}} {
			if _, err := mgr.PatchSession(ctx, created.ID, SessionPatch{ApprovalMode: &tc[0]}); err != nil {
				t.Fatal(err)
			}
			check(nil, tc[1])
			check(map[string]any{"approval_mode": "ask"}, "default")
			check(map[string]any{"permission_mode": "dontAsk"}, "dontAsk")
		}
		return
	}
	actor := "bot:test"
	bot := CreateSessionInput{WorkspaceID: &wsID, Executor: executor, SessionType: "manager", CreatedByActorID: &actor}
	if executor == "com.zhipu.zcode" {
		bot.SessionType = "pa_bot"
		createdBot, err := mgr.CreateSession(ctx, bot)
		if err != nil {
			t.Fatalf("create ZCode bot: %v", err)
		}
		issuer.mu.Lock()
		active := issuer.activated[createdBot.ID]
		issuer.mu.Unlock()
		if !active {
			t.Fatal("missing activated Host MCP lease for ZCode bot")
		}
	}
	issuer.mu.Lock()
	issuer.activateErr = context.DeadlineExceeded
	issuer.mu.Unlock()
	if _, err := mgr.CreateSession(ctx, bot); err == nil || !strings.Contains(err.Error(), "activate host services") {
		t.Fatalf("expected failed activation to abort bot attachment, got %v", err)
	}
	mgr.SetHostServices(nil)
	if _, err := mgr.CreateSession(ctx, bot); err == nil || !strings.Contains(err.Error(), "PA bot requires") {
		t.Fatalf("expected missing issuer to abort bot attachment, got %v", err)
	}
}
