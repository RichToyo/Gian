package main

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/catalog"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/desktop"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

func TestStage3A_DevProxyAndRuntimeResolution_AndManagedLockout(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	binDir := t.TempDir()

	codexBin := filepath.Join(binDir, "codex-proxy")
	overrideBin := filepath.Join(binDir, "custom-kimi-proxy")
	stubRuntime := filepath.Join(binDir, "stub-codex")
	for _, p := range []string{codexBin, overrideBin, stubRuntime} {
		if err := os.WriteFile(p, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
			t.Fatalf("write %s: %v", p, err)
		}
	}

	entriesJSON, _ := json.Marshal(map[string]string{"kimi": overrideBin})
	runtimesJSON, _ := json.Marshal(map[string]string{"codex": stubRuntime})

	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "gian-v2.db"), LogWriter: io.Discard})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	defer db.Close()
	catMgr := catalog.NewManager(catalog.ManagerOptions{DataDir: dataDir})

	// 1. Non-managed dev mode resolves both GIAN_DEV_PROXY_PACKAGES_DIR, GIAN_DEV_PROXY_ENTRIES, and GIAN_DEV_RUNTIME_BINS.
	devCfg := config.Config{
		DataDir:             dataDir,
		ReleaseVersion:      "0.8.0",
		ManagedPlugins:      false,
		DevProxyPackagesDir: binDir,
		DevProxyEntries:     string(entriesJSON),
		DevRuntimeBins:      string(runtimesJSON),
	}
	devSpawner := makeProductionProxySpawner(devCfg, db, catMgr)

	codexSpec, err := devSpawner(ctx, storage.Session{ID: "s-codex", Executor: "codex"}, t.TempDir())
	if err != nil {
		t.Fatalf("devSpawner codex: %v", err)
	}
	if !strings.HasSuffix(codexSpec.Command, "codex-proxy") {
		t.Fatalf("expected codex-proxy command, got %q", codexSpec.Command)
	}
	if !strings.HasSuffix(codexSpec.EnvOptions.RuntimeBin, "stub-codex") {
		t.Fatalf("expected stub-codex RuntimeBin, got %q", codexSpec.EnvOptions.RuntimeBin)
	}

	kimiSpec, err := devSpawner(ctx, storage.Session{ID: "s-kimi", Executor: "kimi"}, t.TempDir())
	if err != nil {
		t.Fatalf("devSpawner kimi: %v", err)
	}
	if !strings.HasSuffix(kimiSpec.Command, "custom-kimi-proxy") {
		t.Fatalf("expected custom-kimi-proxy command, got %q", kimiSpec.Command)
	}

	// 2. Managed mode (GIAN_MANAGED_PLUGINS=1) MUST ignore ALL dev proxy entries and fail closed!
	managedCfg := devCfg
	managedCfg.ManagedPlugins = true
	managedSpawner := makeProductionProxySpawner(managedCfg, db, catMgr)
	if badSpec, err := managedSpawner(ctx, storage.Session{ID: "s-managed", Executor: "codex"}, t.TempDir()); err == nil {
		t.Fatalf("GIAN_MANAGED_PLUGINS=1 MUST refuse dev proxy entries, got spec=%+v", badSpec)
	}

	// 3. SanitizeChildEnv MUST strip GIAN_DEV_PROXY_ENTRIES and GIAN_DEV_RUNTIME_BINS from proxy child env.
	sanitized := config.SanitizeChildEnv([]string{
		"PATH=/usr/bin",
		config.EnvDevProxyEntries + "={}",
		config.EnvDevRuntimeBins + "={}",
	})
	for _, kv := range sanitized {
		if strings.HasPrefix(kv, config.EnvDevProxyEntries+"=") || strings.HasPrefix(kv, config.EnvDevRuntimeBins+"=") {
			t.Fatalf("SanitizeChildEnv leaked %q", kv)
		}
	}
}

func TestStage3A_PAWorkerRealSessionDriverAndAutoComplete(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	wsDir := t.TempDir()

	// Write a tiny deterministic POSIX shell proxy speaking gian.proxy/2.3 over NDJSON stdio.
	proxyScript := filepath.Join(t.TempDir(), "fake-worker-proxy.py")
	scriptBody := `#!/usr/bin/env python3
import json, sys, time

for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    req = json.loads(line)
    rid = req.get("id")
    m = req.get("method")
    p = req.get("params") or {}
    if m == "initialize":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{
            "protocol":{"name":"gian.proxy","version":"2.3"},
            "plugin":{"id":"codex","name":"Codex","version":"0.4.5"},
            "process":{"scope":"shared"},
            "capabilities":{"event.usage":1}
        }}), flush=True)
    elif m == "catalog.list":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"catalogRevision":"r1","configOptions":[],"slashCommands":[]}}), flush=True)
    elif m == "session.create":
        sid = p.get("sessionId")
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{
            "session":{
                "id":sid,"streamId":"st-"+sid,"nativeSessionId":"nat-"+sid,"state":"idle",
                "configState":{},"turnConfigOptions":[],"turnConfigRevision":"rev1"
            }
        }}), flush=True)
    elif m == "turn.start":
        sid = p.get("sessionId")
        stid = "st-" + sid
        tid = p.get("turnId")
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"accepted":True,"turnId":tid}}), flush=True)
        now = "2026-12-14T00:00:00Z"
        for seq, (meth, data) in enumerate([
            ("turn.started", {}),
            ("content.delta", {"contentId":"c1","kind":"text","delta":"Worker verified real evidence"}),
            ("content.completed", {"contentId":"c1","kind":"text","content":"Worker verified real evidence"}),
            ("turn.completed", {"stopReason":"completed"}),
        ], start=1):
            print(json.dumps({"jsonrpc":"2.0","method":meth,"params":{
                "eventId":f"ev-{tid}-{seq}","sessionId":sid,"streamId":stid,
                "turnId":tid,"sourceTurnId":tid,"sequence":seq,"emittedAt":now,"data":data
            }}), flush=True)
    elif m in ("session.close", "shutdown"):
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"ok":True}}), flush=True)
        if m == "shutdown":
            break
    else:
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"ok":True}}), flush=True)
`
	if err := os.WriteFile(proxyScript, []byte(scriptBody), 0o700); err != nil {
		t.Fatalf("write fake proxy: %v", err)
	}

	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "gian-v2.db"), LogWriter: io.Discard})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	defer db.Close()

	evBus := bus.New()
	defer evBus.Close()
	wsHub := ws.NewHub(ws.HubOptions{
		ValidateToken: func(string, ws.ClientMode) (string, bool) { return "dev", true },
		Logger:        slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	defer func() { _ = wsHub.Close(ctx) }()

	entriesJSON, _ := json.Marshal(map[string]string{"codex": proxyScript})
	cfg := shippedIM(config.Config{
		Host:            "127.0.0.1",
		Port:            8990,
		DataDir:         dataDir,
		ReleaseVersion:  "0.8.0",
		DevProxyEntries: string(entriesJSON),
	})
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	m2, err := newM2Runtime(ctx, cfg, db, evBus, wsHub, desktop.NewGitHubBrokerClient(""), logger)
	if err != nil {
		t.Fatalf("newM2Runtime: %v", err)
	}
	defer func() { _ = m2.Close(ctx) }()

	m45, err := newM4M5Runtime(ctx, cfg, "http://127.0.0.1:8990", db, evBus, wsHub, m2.Sessions, desktop.NewBrowserBrokerClient(""), logger)
	if err != nil {
		t.Fatalf("newM4M5Runtime: %v", err)
	}
	defer func() { _ = m45.Close(ctx) }()

	wsRow, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "pa-ws", Path: wsDir})
	if err != nil {
		t.Fatalf("create workspace: %v", err)
	}
	ag, err := db.Agents().Create(ctx, storage.Agent{
		ID:       "ag-pa-codex",
		Name:     "PA Codex",
		PluginID: "codex",
		Executor: "codex",
		HomePath: t.TempDir(),
		Enabled:  true,
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}
	bot, err := m45.PA.CreateBot(ctx, pa.CreateBotRequest{
		ID:          "bot-pa-real",
		Name:        "PA Real Proxy Bot",
		AgentID:     ag.ID,
		WorkspaceID: wsRow.ID,
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}

	delRes, err := m45.PA.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{
			Difficulty: "standard",
			AgentID:    ag.ID,
		},
		Title:  "Verify Real Proxy Dispatch",
		Spec:   "Run deterministic check",
		Reason: "Stage3A regression",
	})
	if err != nil {
		t.Fatalf("Delegate: %v", err)
	}

	deadline := time.Now().Add(10 * time.Second)
	var foundEvidence string
	for time.Now().Before(deadline) {
		evs, _, err := m45.PA.ListEvents(ctx, bot.ID, "", 50)
		if err == nil {
			for _, ev := range evs {
				if ev.Kind == "worker.completed" && ev.AssignmentID == delRes.AssignmentID {
					var p map[string]any
					if json.Unmarshal(ev.Payload, &p) == nil {
						foundEvidence, _ = p["evidence"].(string)
					}
					break
				}
			}
		}
		if foundEvidence != "" {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !strings.Contains(foundEvidence, "Worker verified real evidence") {
		evs, _, _ := m45.PA.ListEvents(ctx, bot.ID, "", 50)
		sEvs, _ := m2.Sessions.GetSession(ctx, delRes.SessionID)
		t.Fatalf("expected worker.completed evidence from real proxy message, got %q; workerSess=%+v paEvents=%+v", foundEvidence, sEvs, evs)
	}

	// Verify shutdown cleanly closes all proxy clients without error.
	if err := m2.Close(ctx); err != nil {
		t.Fatalf("m2.Close: %v", err)
	}
	if _, ok := m2.Supervisor.Get("agent:" + ag.ID); ok {
		t.Fatalf("expected agent proxy client to be closed after m2.Close")
	}
}
