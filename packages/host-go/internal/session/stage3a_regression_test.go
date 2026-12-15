package session

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/catalog"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func TestStage3A_InteractionDecisionMapping_CodexAndKimiActions(t *testing.T) {
	codexCmdOpts := []NativeInteractionOption{
		{OptionID: "accept", Label: "Approve", Kind: "other"},
		{OptionID: "acceptForSession", Label: "Approve for session", Kind: "other"},
		{OptionID: "decline", Label: "Decline", Kind: "other"},
	}
	codexPermOpts := []NativeInteractionOption{
		{OptionID: "grantForTurn", Label: "Allow for turn", Kind: "other"},
		{OptionID: "grantForSession", Label: "Allow for session", Kind: "other"},
		{OptionID: "deny", Label: "Deny", Kind: "other"},
	}
	kimiWebOpts := []NativeInteractionOption{
		{OptionID: "approved", Label: "Approve", Kind: "other"},
		{OptionID: "rejected", Label: "Reject", Kind: "other"},
	}

	cases := []struct {
		name     string
		decision string
		opts     []NativeInteractionOption
		wantAct  string
		wantErr  bool
	}{
		{"codex allow_once -> accept", "allow_once", codexCmdOpts, "accept", false},
		{"codex allow_session -> acceptForSession", "allow_session", codexCmdOpts, "acceptForSession", false},
		{"codex decline -> decline", "decline", codexCmdOpts, "decline", false},
		{"codex perm allow_once -> grantForTurn", "allow_once", codexPermOpts, "grantForTurn", false},
		{"codex perm allow_session -> grantForSession", "allow_session", codexPermOpts, "grantForSession", false},
		{"codex perm decline -> deny", "decline", codexPermOpts, "deny", false},
		{"kimi allow_once -> approved", "allow_once", kimiWebOpts, "approved", false},
		{"kimi decline -> rejected", "decline", kimiWebOpts, "rejected", false},
		{
			name:     "codex allow_once MUST NOT escalate to acceptForSession",
			decision: "allow_once",
			opts: []NativeInteractionOption{
				{OptionID: "acceptForSession", Label: "Approve for session", Kind: "other"},
				{OptionID: "decline", Label: "Decline", Kind: "other"},
			},
			wantErr: true,
		},
		{
			name:     "codex allow_once MUST NOT escalate to grantForSession",
			decision: "allow_once",
			opts: []NativeInteractionOption{
				{OptionID: "grantForSession", Label: "Allow for session", Kind: "other"},
				{OptionID: "deny", Label: "Deny", Kind: "other"},
			},
			wantErr: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			act, _, err := validateApprovalChoice(RespondInteractionInput{
				Decision: tc.decision,
			}, Interaction{
				Category:      "command",
				NativeOptions: tc.opts,
			})
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected error for %s, got action=%q", tc.name, act)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error for %s: %v", tc.name, err)
			}
			if act != tc.wantAct {
				t.Fatalf("action mismatch: want %q, got %q", tc.wantAct, act)
			}
		})
	}
}

func TestStage3A_AutoSpawnOnInspect_BootstrapDiscoveryAndNativeList(t *testing.T) {
	ctx := context.Background()
	baseMgr, db, evBus, hub, dataDir := newTestSessionEnv(t, "")
	_ = baseMgr.Close(ctx)

	var normalSpawns atomic.Int32
	var bootstrapSpawns atomic.Int32

	sup := proxy.NewSupervisor()
	catMgr := catalog.NewManager(catalog.ManagerOptions{DataDir: dataDir})
	mgr, err := NewManager(ctx, ManagerOptions{
		DB:                 db,
		Bus:                evBus,
		WSHub:              hub,
		Supervisor:         sup,
		Catalog:            catMgr,
		AutoSpawnOnInspect: true,
		DataDir:            dataDir,
		ProxySpawner: func(_ context.Context, sess storage.Session, wsPath string) (proxy.SpawnSpec, error) {
			normalSpawns.Add(1)
			return proxy.SpawnSpec{
				Command: os.Args[0],
				Args:    []string{"-test.run=^TestSessionProxyHelperProcess$"},
				WorkDir: wsPath,
				EnvOptions: proxy.ProxyEnvOptions{
					PluginID:       proxy.CanonicalProviderID(sess.Executor),
					PluginDataDir:  dataDir,
					ExtraOverrides: map[string]string{"GIAN_TEST_SESSION_PROXY": "1"},
				},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer func() { _ = mgr.Close(ctx) }()

	ag, err := db.Agents().Create(ctx, storage.Agent{
		ID:       "ag-inspect-1",
		Name:     "Inspect Codex",
		PluginID: "codex",
		Executor: "codex",
		HomePath: t.TempDir(),
		Enabled:  true,
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}

	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)

	// 1. GET /api/proxy/codex/capabilities spawns on demand when AutoSpawnOnInspect=true
	capRec := httptest.NewRecorder()
	mux.ServeHTTP(capRec, httptest.NewRequest("GET", "/api/proxy/codex/capabilities", nil))
	if capRec.Code != http.StatusOK || !strings.Contains(capRec.Body.String(), `"protocolVersion":"2.3"`) {
		t.Fatalf("expected capabilities 200 with protocolVersion 2.3, got %d: %s", capRec.Code, capRec.Body.String())
	}

	// 2. GET /api/proxy/codex/native-sessions?agent=ag-inspect-1 spawns agent-bound proxy on demand
	nlRec := httptest.NewRecorder()
	mux.ServeHTTP(nlRec, httptest.NewRequest("GET", "/api/proxy/codex/native-sessions?agent="+ag.ID+"&limit=5", nil))
	if nlRec.Code != http.StatusOK {
		t.Fatalf("expected native-sessions 200, got %d: %s", nlRec.Code, nlRec.Body.String())
	}
	var nlBody struct {
		Sessions []proxy.NativeSessionSummary `json:"sessions"`
	}
	if err := json.Unmarshal(nlRec.Body.Bytes(), &nlBody); err != nil || nlBody.Sessions == nil {
		t.Fatalf("invalid native-sessions body: %s (err=%v)", nlRec.Body.String(), err)
	}

	// 3. GET /api/agents/{id}/customizations succeeds on demand
	cuRec := httptest.NewRecorder()
	mux.ServeHTTP(cuRec, httptest.NewRequest("GET", "/api/agents/"+ag.ID+"/customizations?kinds=skill", nil))
	if cuRec.Code != http.StatusOK || !strings.Contains(cuRec.Body.String(), `"status":"ok"`) {
		t.Fatalf("expected customizations ok, got %d: %s", cuRec.Code, cuRec.Body.String())
	}

	// 4. POST /api/agents/{id}/official-quota/refresh succeeds on demand
	qRec := httptest.NewRecorder()
	mux.ServeHTTP(qRec, httptest.NewRequest("POST", "/api/agents/"+ag.ID+"/official-quota/refresh", nil))
	if qRec.Code != http.StatusOK {
		t.Fatalf("expected quota refresh 200, got %d: %s", qRec.Code, qRec.Body.String())
	}

	// 5. EnsureBootstrapProxy sets RuntimeBootstrap=true and clears RuntimeBin
	bootMgr, err := NewManager(ctx, ManagerOptions{
		DB:                 db,
		Bus:                evBus,
		WSHub:              hub,
		Supervisor:         proxy.NewSupervisor(),
		Catalog:            catMgr,
		AutoSpawnOnInspect: true,
		DataDir:            dataDir,
		ProxySpawner: func(_ context.Context, sess storage.Session, wsPath string) (proxy.SpawnSpec, error) {
			bootstrapSpawns.Add(1)
			return proxy.SpawnSpec{
				Command: os.Args[0],
				Args:    []string{"-test.run=^TestSessionProxyHelperProcess$"},
				WorkDir: wsPath,
				EnvOptions: proxy.ProxyEnvOptions{
					PluginID:       proxy.CanonicalProviderID(sess.Executor),
					PluginDataDir:  dataDir,
					RuntimeBin:     "/should/be/cleared/in/bootstrap",
					ExtraOverrides: map[string]string{"GIAN_TEST_SESSION_PROXY": "1"},
				},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager bootMgr: %v", err)
	}
	defer func() { _ = bootMgr.Close(ctx) }()

	bootClient, err := bootMgr.EnsureBootstrapProxy(ctx, "codex")
	if err != nil || bootClient == nil {
		t.Fatalf("EnsureBootstrapProxy failed: %v", err)
	}
	if !bootClient.HasCapability(proxy.CapRuntimeDiscover) {
		t.Fatalf("expected bootstrap client to advertise runtime.discover")
	}
	if normalSpawns.Load() < 2 || bootstrapSpawns.Load() != 1 {
		t.Fatalf("unexpected spawn counts: normal=%d bootstrap=%d", normalSpawns.Load(), bootstrapSpawns.Load())
	}
}
