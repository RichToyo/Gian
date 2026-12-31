package session

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func spawnAgentBoundClaudeTestClient(t *testing.T, recordResolvePath string) *proxy.Client {
	t.Helper()
	overrides := map[string]string{
		"GIAN_TEST_SESSION_PROXY":   "1",
		"GIAN_TEST_PROXY_PLUGIN_ID": "claude",
		"GIAN_TEST_PROXY_SCOPE":     "session",
	}
	if recordResolvePath != "" {
		overrides["GIAN_TEST_PROXY_RECORD_CATALOG_RESOLVE"] = recordResolvePath
	}
	client, err := proxy.Spawn(t.Context(), proxy.SpawnSpec{
		Command: os.Args[0],
		Args:    []string{"-test.run=^TestSessionProxyHelperProcess$"},
		EnvOptions: proxy.ProxyEnvOptions{
			PluginID:       "claude",
			PluginDataDir:  t.TempDir(),
			ExtraOverrides: overrides,
		},
	})
	if err != nil {
		t.Fatalf("spawn helper proxy: %v", err)
	}
	t.Cleanup(func() {
		_ = client.Close(context.Background())
	})
	if _, err := client.Initialize(t.Context()); err != nil {
		t.Fatalf("initialize helper proxy: %v", err)
	}
	return client
}

func TestAgentBoundClientCatalogAndCapabilities(t *testing.T) {
	ctx := t.Context()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")

	agentHome := t.TempDir()
	ag, err := db.Agents().Create(ctx, storage.Agent{
		ID:       "agent-claude-bot",
		Name:     "Claude Bot",
		PluginID: "claude",
		Executor: "claude",
		HomeMode: "isolated",
		HomePath: agentHome,
		Enabled:  true,
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}

	resolveRec := filepath.Join(t.TempDir(), "catalog-resolve.jsonl")
	client := spawnAgentBoundClaudeTestClient(t, resolveRec)

	// Attach ONLY as a per-session agent-bound live session client (typical for
	// ProcessScopeSession proxies like Claude Code). Do NOT register under
	// supervisor agent/executor keys or create any agentless live session.
	mgr.liveMu.Lock()
	mgr.live["sess-claude-bot"] = &liveSession{
		client:    client,
		agentID:   ag.ID,
		agentHome: agentHome,
	}
	mgr.liveMu.Unlock()

	if _, ok := mgr.supervisor.Get(agentSupervisorKey(ag.ID)); ok {
		t.Fatal("precondition failed: unexpected supervisor agent key")
	}
	if _, ok := mgr.supervisor.Get(executorSupervisorKey("claude")); ok {
		t.Fatal("precondition failed: unexpected supervisor executor key")
	}
	if _, ok := mgr.lookupProxyClient(ctx, "claude"); ok {
		t.Fatal("precondition failed: unexpected generic proxy client")
	}

	// 1. CatalogConfigOptionsForAgent must find the agent-bound client.
	opts, err := mgr.CatalogConfigOptionsForAgent(ctx, ag.ID, "claude")
	if err != nil {
		t.Fatalf("CatalogConfigOptionsForAgent: %v", err)
	}
	if len(opts) == 0 || opts[0].ID != "model" {
		t.Fatalf("expected agent-bound model catalog options, got %+v", opts)
	}

	// 2. ResolveCatalogOptionsForAgent must route catalog.resolve through the agent-bound client.
	resolvedOpts, resolved, err := mgr.ResolveCatalogOptionsForAgent(ctx, ag.ID, "claude", "gpt-5-mini")
	if err != nil {
		t.Fatalf("ResolveCatalogOptionsForAgent: %v", err)
	}
	if !resolved {
		t.Fatalf("expected resolved=true via agent-bound client, got resolved=false opts=%+v", resolvedOpts)
	}
	rawRec, err := os.ReadFile(resolveRec)
	if err != nil {
		t.Fatalf("read recorded catalog.resolve: %v", err)
	}
	lines := strings.Split(strings.TrimSpace(string(rawRec)), "\n")
	if len(lines) != 1 {
		t.Fatalf("expected 1 catalog.resolve call on agent-bound client, got %d: %s", len(lines), string(rawRec))
	}
	var call struct {
		CatalogRevision string         `json:"catalogRevision"`
		TurnConfig      map[string]any `json:"turnConfig"`
	}
	if err := json.Unmarshal([]byte(lines[0]), &call); err != nil {
		t.Fatalf("unmarshal recorded catalog.resolve: %v", err)
	}
	if call.CatalogRevision != "cat-1" || call.TurnConfig["model"] != "gpt-5-mini" {
		t.Fatalf("unexpected catalog.resolve payload: %+v", call)
	}

	// 3. ProxyCapabilitiesForAgent must return the agent-bound client's capabilities
	//    both with explicit executor and with empty executor (as called by PA wiring).
	for _, execArg := range []string{"claude", ""} {
		caps := mgr.ProxyCapabilitiesForAgent(ctx, ag.ID, execArg)
		if len(caps) == 0 {
			t.Fatalf("ProxyCapabilitiesForAgent(executor=%q) returned empty capabilities", execArg)
		}
		if caps[proxy.CapHostOnlyStrict] != 1 || caps[proxy.CapCatalogResolve] != 1 {
			t.Fatalf("ProxyCapabilitiesForAgent(executor=%q) missing expected caps: %+v", execArg, caps)
		}
	}
}

func TestAgentBoundClientClosedSkipped(t *testing.T) {
	ctx := t.Context()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")

	agentHome := t.TempDir()
	ag, err := db.Agents().Create(ctx, storage.Agent{
		ID:       "agent-claude-closed",
		Name:     "Closed Claude Bot",
		PluginID: "claude",
		Executor: "claude",
		HomeMode: "isolated",
		HomePath: agentHome,
		Enabled:  true,
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}

	client := spawnAgentBoundClaudeTestClient(t, "")
	mgr.liveMu.Lock()
	mgr.live["sess-claude-closed"] = &liveSession{
		client:    client,
		agentID:   ag.ID,
		agentHome: agentHome,
	}
	mgr.liveMu.Unlock()

	if err := client.Close(ctx); err != nil {
		t.Fatalf("close client: %v", err)
	}
	if !client.IsClosed() {
		t.Fatal("expected client.IsClosed() == true")
	}

	opts, err := mgr.CatalogConfigOptionsForAgent(ctx, ag.ID, "claude")
	if err != nil || opts != nil {
		t.Fatalf("CatalogConfigOptionsForAgent with closed client = (%+v, %v), want (nil, nil)", opts, err)
	}
	resolvedOpts, resolved, err := mgr.ResolveCatalogOptionsForAgent(ctx, ag.ID, "claude", "gpt-5-mini")
	if err != nil || resolved || resolvedOpts != nil {
		t.Fatalf("ResolveCatalogOptionsForAgent with closed client = (%+v, %t, %v), want (nil, false, nil)", resolvedOpts, resolved, err)
	}
	if caps := mgr.ProxyCapabilitiesForAgent(ctx, ag.ID, "claude"); caps != nil {
		t.Fatalf("ProxyCapabilitiesForAgent(claude) with closed client = %+v, want nil", caps)
	}
	if caps := mgr.ProxyCapabilitiesForAgent(ctx, ag.ID, ""); caps != nil {
		t.Fatalf("ProxyCapabilitiesForAgent('') with closed client = %+v, want nil", caps)
	}
}
