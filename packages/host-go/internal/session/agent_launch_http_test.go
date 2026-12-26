package session_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/agentlaunch"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/httpapi"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func setupBE123HTTPTestServer(t *testing.T) (*httpapi.Server, *sqlite.DB, *session.Manager, agentlaunch.SecretStore, string) {
	t.Helper()
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{
		Path:        filepath.Join(dataDir, "gian-v2.db"),
		DefaultHost: "127.0.0.1",
		DefaultPort: 8990,
		LogWriter:   &bytes.Buffer{},
	})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	secStore, err := agentlaunch.NewEncryptedFileSecretStore(dataDir)
	if err != nil {
		t.Fatalf("new secret store: %v", err)
	}

	mgr, err := session.NewManager(ctx, session.ManagerOptions{
		DB:          db,
		Supervisor:  proxy.NewSupervisor(),
		DataDir:     dataDir,
		SecretStore: secStore,
	})
	if err != nil {
		t.Fatalf("new session manager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	srv := httpapi.NewHandler(httpapi.ServerDeps{
		Config: config.Config{
			Host:           "127.0.0.1",
			Port:           8990,
			ReleaseVersion: "0.8.2",
			DataDir:        dataDir,
		},
		Store:                 db,
		RegisterSessionRoutes: mgr.RegisterRoutes,
	})
	t.Cleanup(func() { _ = srv.Close() })
	return srv, db, mgr, secStore, dataDir
}

func doJSONReq(t *testing.T, h http.Handler, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var rdr *bytes.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal body: %v", err)
		}
		rdr = bytes.NewReader(b)
	} else {
		rdr = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, path, rdr)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestBE3_CapabilitiesAndSettingsSkinsHTTP(t *testing.T) {
	srv, _, _, _, _ := setupBE123HTTPTestServer(t)

	// 1. /health and /api/capabilities advertise features.agentLaunch=true & features.themeSkins=true.
	for _, ep := range []string{"/health", "/api/capabilities"} {
		rec := doJSONReq(t, srv, http.MethodGet, ep, nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s: status=%d body=%s", ep, rec.Code, rec.Body.String())
		}
		var payload struct {
			Features struct {
				AgentLaunch bool `json:"agentLaunch"`
				ThemeSkins  bool `json:"themeSkins"`
			} `json:"features"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
			t.Fatalf("decode %s: %v", ep, err)
		}
		if !payload.Features.AgentLaunch || !payload.Features.ThemeSkins {
			t.Fatalf("expected agentLaunch=true & themeSkins=true on %s, got %+v", ep, payload.Features)
		}
	}

	// 2. PATCH /api/settings persists appearance_mode, skin_light, skin_dark, sidebar_translucency, frame_opacity.
	patchRec := doJSONReq(t, srv, http.MethodPatch, "/api/settings", map[string]any{
		"appearance_mode":      "system",
		"skin_light":           "wisteria",
		"skin_dark":            "lantern",
		"sidebar_translucency": "on",
		"frame_opacity":        70,
	})
	if patchRec.Code != http.StatusOK {
		t.Fatalf("PATCH /api/settings: status=%d body=%s", patchRec.Code, patchRec.Body.String())
	}
	getRec := doJSONReq(t, srv, http.MethodGet, "/api/settings", nil)
	if getRec.Code != http.StatusOK {
		t.Fatalf("GET /api/settings: status=%d", getRec.Code)
	}
	var cfg storage.SystemConfig
	if err := json.Unmarshal(getRec.Body.Bytes(), &cfg); err != nil {
		t.Fatalf("decode settings: %v", err)
	}
	if cfg.AppearanceMode != "system" || cfg.SkinLight != "wisteria" || cfg.SkinDark != "lantern" ||
		cfg.SidebarTranslucency == nil || *cfg.SidebarTranslucency != "on" ||
		cfg.FrameOpacity == nil || *cfg.FrameOpacity != 70 {
		t.Fatalf("unexpected persisted settings: %+v", cfg)
	}
	if cfg.Theme != "system" {
		t.Fatalf("unexpected derived fields: theme=%s", cfg.Theme)
	}

	// 3. A skin that was removed is accepted and answered with Default; that preserves stored sidebar_translucency and frame_opacity.
	goneRec := doJSONReq(t, srv, http.MethodPatch, "/api/settings", map[string]any{
		"skin_light": "opaline",
		"skin_dark":  "abyssal",
	})
	if goneRec.Code != http.StatusOK {
		t.Fatalf("PATCH removed skins: status=%d body=%s", goneRec.Code, goneRec.Body.String())
	}
	var goneCfg storage.SystemConfig
	if err := json.Unmarshal(goneRec.Body.Bytes(), &goneCfg); err != nil {
		t.Fatalf("decode settings: %v", err)
	}
	if goneCfg.SkinLight != "default-light" || goneCfg.SkinDark != "default-dark" ||
		goneCfg.SidebarTranslucency == nil || *goneCfg.SidebarTranslucency != "on" ||
		goneCfg.FrameOpacity == nil || *goneCfg.FrameOpacity != 70 {
		t.Fatalf("unexpected settings after removed skins: %+v", goneCfg)
	}

	// 4. Reject dark skin id in skin_light.
	badRec := doJSONReq(t, srv, http.MethodPatch, "/api/settings", map[string]any{"skin_light": "lantern"})
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for dark skin in skin_light, got %d body=%s", badRec.Code, badRec.Body.String())
	}
}

func TestPutLaunchRestartSessions(t *testing.T) {
	for _, tc := range []struct {
		name, patch string
		stop        bool
	}{
		{"wrapped false", `{"launch":{"customArgs":["--debug"],"env":[{"key":"LEVEL","value":"info"}]},"restartSessions":false}`, false},
		{"flat false", `{"customArgs":["--debug"],"env":[{"key":"LEVEL","value":"info"}],"restartSessions":false}`, false},
		{"true", `{"launch":{"customArgs":["--debug"],"env":[{"key":"LEVEL","value":"info"}]},"restartSessions":true}`, true},
		{"default", `{"customArgs":["--debug"],"env":[{"key":"LEVEL","value":"info"}]}`, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv, db, mgr, _, dir := setupBE123HTTPTestServer(t)
			ctx := t.Context()
			rec := doJSONReq(t, srv, "POST", "/api/agents", json.RawMessage(`{"pluginId":"claude","launch":{"customEnv":{"OLD":"x"}}}`))
			var ag storage.UserAgentStatusWire
			if rec.Code != 201 || json.Unmarshal(rec.Body.Bytes(), &ag) != nil || ag.ID == "" {
				t.Fatalf("create: %s", rec.Body)
			}
			ws, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "test", Path: dir})
			if err != nil {
				t.Fatal(err)
			}
			s, err := db.Sessions().Create(ctx, storage.Session{WorkspaceID: &ws.ID, AgentID: &ag.ID, Executor: "claude", Status: "running", SessionType: "coding"})
			if err != nil {
				t.Fatal(err)
			}
			rec = doJSONReq(t, srv, "PUT", "/api/agents/"+ag.ID+"/launch", json.RawMessage(tc.patch))
			var got struct {
				StoppedSessions   *int
				StoppedSessionIDs []string
			}
			wantStopped, wantRunning := []string{}, []string{s.ID}
			if tc.stop {
				wantStopped, wantRunning = wantRunning, wantStopped
			}
			if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &got) != nil || got.StoppedSessions == nil ||
				*got.StoppedSessions != len(wantStopped) || !slices.Equal(got.StoppedSessionIDs, wantStopped) {
				t.Fatalf("unexpected stop report: %s", rec.Body)
			}
			if ids, err := mgr.ActiveAgentSessionIDs(ctx, ag.ID); err != nil || !slices.Equal(ids, wantRunning) {
				t.Fatalf("active sessions: %v, err: %v", ids, err)
			}
			row, err := db.Agents().Get(ctx, ag.ID)
			if err != nil {
				t.Fatal(err)
			}
			cfg := agentlaunch.ParsePersistedConfig(row.LaunchJSON)
			if !slices.Equal(cfg.CustomArgs, []string{"--debug"}) || len(cfg.CustomEnv) != 1 || cfg.CustomEnv["LEVEL"] != "info" {
				t.Fatalf("unexpected persisted launch: %+v", cfg)
			}
		})
	}
}

func TestLaunchUnsetSecretLifecycle(t *testing.T) {
	srv, db, _, store, dir := setupBE123HTTPTestServer(t)
	ctx := t.Context()
	const placeholder = `{"env":[{"key":"DRAFT","secret":true,"unset":true}]}`
	const set = `{"env":[{"key":"DRAFT","secret":true,"value":"fixture-value"}]}`
	request := func(method, path, body string, status int) string {
		t.Helper()
		var data any
		if body != "" {
			data = json.RawMessage(body)
		}
		rec := doJSONReq(t, srv, method, path, data)
		out := rec.Body.String()
		if rec.Code != status || strings.Contains(out, "unsetSecretEnvKeys") || strings.Contains(out, "fixture-value") {
			t.Fatalf("unexpected status or private data in %s %s: %d", method, path, rec.Code)
		}
		return out
	}
	created := request("POST", "/api/agents", `{"pluginId":"claude","launch":`+placeholder+`}`, 201)
	var ag storage.UserAgentStatusWire
	if err := json.Unmarshal([]byte(created), &ag); err != nil || ag.ID == "" {
		t.Fatalf("create: %v", err)
	}
	base := "/api/agents/" + ag.ID
	put := func(body string) { request("PUT", base+"/launch", body, 200) }
	check := func(present, hasValue bool) {
		t.Helper()
		raw := request("GET", base+"/launch", "", 200)
		var got struct {
			RuntimeInstalledAt json.RawMessage
			Launch             storage.AgentLaunchConfigWire
		}
		if err := json.Unmarshal([]byte(raw), &got); err != nil || string(got.RuntimeInstalledAt) != "null" {
			t.Fatalf("missing null install time: %v", err)
		}
		cfg := got.Launch
		if len(cfg.CustomEnv) != 0 || cfg.SecretEnvKeys == nil || cfg.Env == nil {
			t.Fatalf("unexpected launch shape: %+v", cfg)
		}
		if present {
			if len(cfg.Env) != 1 || cfg.Env[0].Key != "DRAFT" || !cfg.Env[0].Secret || cfg.Env[0].HasValue == nil ||
				*cfg.Env[0].HasValue != hasValue || cfg.Env[0].Value != "" {
				t.Fatalf("unexpected secret row: %+v", cfg.Env)
			}
		} else if len(cfg.Env) != 0 {
			t.Fatalf("removed row: %+v", cfg.Env)
		}
		var keys []string
		if hasValue {
			keys = []string{"DRAFT"}
		}
		value, ok, err := store.Get(ctx, ag.ID, "DRAFT")
		if err != nil || ok != hasValue || (ok && value != "fixture-value") || !slices.Equal(cfg.SecretEnvKeys, keys) {
			t.Fatalf("unexpected secret state: keys=%v stored=%v err=%v", cfg.SecretEnvKeys, ok, err)
		}
		row, err := db.Agents().Get(ctx, ag.ID)
		if err != nil || strings.Contains(row.LaunchJSON, "fixture-value") {
			t.Fatalf("unexpected persistence result: %v", err)
		}
		saved := agentlaunch.ParsePersistedConfig(row.LaunchJSON)
		if !slices.Equal(saved.SecretEnvKeys, keys) {
			t.Fatalf("unexpected secret lookup keys: %v", saved.SecretEnvKeys)
		}
		overrides, _, err := agentlaunch.BuildProxySpawnOverrides(agentlaunch.LaunchBuildInput{
			PluginID: "claude", BinaryPath: filepath.Join(dir, "cli"), Launch: saved, SecretValues: map[string]string{"DRAFT": "fixture-value"},
		})
		if _, injected := overrides["DRAFT"]; err != nil || injected != hasValue {
			t.Fatalf("unexpected spawn: injected=%v err=%v", injected, err)
		}
	}
	check(true, false)
	for _, ep := range []string{"/api/agents", base} {
		if !strings.Contains(request("GET", ep, "", 200), `"hasValue":false`) {
			t.Fatalf("missing placeholder on %s", ep)
		}
	}
	if strings.Contains(request("POST", base+"/launch-preview", "{}", 200), "DRAFT") {
		t.Fatal("saved placeholder appeared in preview")
	}
	for _, bad := range []string{
		`{"env":[{"key":"NEW","secret":true}]}`,
		`{"env":[{"key":"NEW","secret":true,"value":"","keepExisting":true}]}`,
		`{"env":[{"key":"1BAD","secret":true,"unset":true}]}`,
		`{"env":[{"key":"PATH","secret":true,"unset":true}]}`,
	} {
		request("PUT", base+"/launch", bad, 400)
	}
	put(set)
	check(true, true)
	put(`{"env":[{"key":"DRAFT","secret":true,"value":""}]}`)
	put(`{"env":[{"key":"DRAFT","secret":true,"keepExisting":true}]}`)
	for _, ep := range []string{"/launch-preview", "/probe"} {
		raw := request("POST", base+ep, `{"launch":`+placeholder+`}`, 200)
		if strings.Contains(raw, "DRAFT") || !strings.Contains(raw, `"valid":true`) {
			t.Fatalf("unexpected draft response: %s", raw)
		}
	}
	check(true, true)
	put(`{"launch":` + placeholder + `}`)
	check(true, false)
	put(`{"removeSecretEnvKeys":["DRAFT"]}`)
	check(false, false)
	put(`{"customEnv":{"DRAFT":"plain"}}`)
	put(placeholder)
	check(true, false)
	put(`{"env":[]}`)
	check(false, false)
	put(placeholder)
	put(`{"secretEnv":{"DRAFT":"fixture-value"}}`)
	check(true, true)
	put(`{"launch":{"env":[]}}`)
	check(false, false)
}

func TestBE1_BE2_AgentLaunchSecretsPreviewProbeAndStoppedSessions(t *testing.T) {
	ctx := context.Background()
	srv, db, _, secStore, tmpDir := setupBE123HTTPTestServer(t)

	// Create a fake executable claude binary returning a verified version.
	fakeClaude := filepath.Join(tmpDir, "claude")
	if err := os.WriteFile(fakeClaude, []byte("#!/bin/sh\necho '2.1.40 (Claude Code)'\n"), 0o700); err != nil {
		t.Fatalf("write fake claude: %v", err)
	}
	fakeClaudeV2 := filepath.Join(tmpDir, "claude-v2")
	if err := os.WriteFile(fakeClaudeV2, []byte("#!/bin/sh\necho '2.2.0 (Claude Code)'\n"), 0o700); err != nil {
		t.Fatalf("write fake claude v2: %v", err)
	}

	secretToken := "sk-ant-ultra-secret-token-never-expose"

	// 1. Catalog endpoints
	catRec := doJSONReq(t, srv, http.MethodGet, "/api/agents/launch-catalog", nil)
	if catRec.Code != http.StatusOK || !strings.Contains(catRec.Body.String(), `"claude"`) || !strings.Contains(catRec.Body.String(), `"codex"`) {
		t.Fatalf("GET /api/agents/launch-catalog: status=%d body=%s", catRec.Code, catRec.Body.String())
	}
	codexCatRec := doJSONReq(t, srv, http.MethodGet, "/api/proxies/codex/launch-catalog", nil)
	if codexCatRec.Code != http.StatusOK || !strings.Contains(codexCatRec.Body.String(), `"app-server"`) {
		t.Fatalf("GET /api/proxies/codex/launch-catalog: status=%d body=%s", codexCatRec.Code, codexCatRec.Body.String())
	}

	// 2. Reject creating agent with locked arg or locked env
	badCreate := doJSONReq(t, srv, http.MethodPost, "/api/agents", map[string]any{
		"name":     "Bad Claude",
		"pluginId": "claude",
		"launch": map[string]any{
			"customArgs": []string{"--permission-mode", "auto"},
			"customEnv":  map[string]string{"GIAN_HOST_BINDING_KEY": "nope"},
		},
	})
	if badCreate.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on locked flag/env, got %d body=%s", badCreate.Code, badCreate.Body.String())
	}
	if !strings.Contains(badCreate.Body.String(), "LOCKED_ARG") || !strings.Contains(badCreate.Body.String(), "LOCKED_ENV") {
		t.Fatalf("expected structured validation codes, got %s", badCreate.Body.String())
	}

	// 3. Create valid Claude agent with custom runtime, customArgs, plain env, and secret env
	createRec := doJSONReq(t, srv, http.MethodPost, "/api/agents", map[string]any{
		"name":     "Claude Code",
		"pluginId": "claude",
		"runtime":  map[string]any{"kind": "custom", "path": fakeClaude},
		"defaults": map[string]any{"model": "opus", "thinking": "high", "mode": "default"},
		"launch": map[string]any{
			"customArgs": []string{"--append-system-prompt", "Answer briefly.", "--max-turns", "40"},
			"customEnv":  map[string]string{"LOG_LEVEL": "info"},
			"secretEnv":  map[string]string{"MY_API_TOKEN": secretToken},
		},
	})
	if createRec.Code != http.StatusCreated {
		t.Fatalf("POST /api/agents: status=%d body=%s", createRec.Code, createRec.Body.String())
	}
	if strings.Contains(createRec.Body.String(), secretToken) {
		t.Fatalf("CRITICAL: secret token leaked in POST /api/agents response!")
	}
	var created struct {
		ID    string                      `json:"id"`
		Agent storage.UserAgentStatusWire `json:"agent"`
	}
	if err := json.Unmarshal(createRec.Body.Bytes(), &created); err != nil {
		t.Fatalf("decode created agent: %v", err)
	}
	agID := created.ID

	// Verify SQLite agents.launch_json NEVER contains plaintext secret value!
	dbRow, err := db.Agents().Get(ctx, agID)
	if err != nil {
		t.Fatalf("get db agent: %v", err)
	}
	if strings.Contains(dbRow.LaunchJSON, secretToken) {
		t.Fatalf("CRITICAL: secret token stored in SQLite agents.launch_json!")
	}
	// Verify SecretStore holds the secret outside SQLite.
	storedVal, ok, err := secStore.Get(ctx, agID, "MY_API_TOKEN")
	if err != nil || !ok || storedVal != secretToken {
		t.Fatalf("expected secret in SecretStore, ok=%v err=%v", ok, err)
	}

	// 4. Verify GET /api/agents/{id}, GET /api/agents, and GET /api/agents/{id}/launch mask secret
	for _, ep := range []string{"/api/agents", "/api/agents/" + agID, "/api/agents/" + agID + "/launch"} {
		rec := doJSONReq(t, srv, http.MethodGet, ep, nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s: status=%d", ep, rec.Code)
		}
		if strings.Contains(rec.Body.String(), secretToken) {
			t.Fatalf("CRITICAL: secret token leaked in GET %s!", ep)
		}
		if strings.Contains(rec.Body.String(), "launch_json") {
			t.Fatalf("internal column launch_json leaked in GET %s!", ep)
		}
	}

	// 5. Launch preview uses exact builder and masks secret
	prevRec := doJSONReq(t, srv, http.MethodPost, "/api/agents/"+agID+"/launch-preview", map[string]any{})
	if prevRec.Code != http.StatusOK {
		t.Fatalf("POST launch-preview: status=%d body=%s", prevRec.Code, prevRec.Body.String())
	}
	if strings.Contains(prevRec.Body.String(), secretToken) {
		t.Fatalf("CRITICAL: secret token leaked in launch-preview!")
	}
	var preview struct {
		agentlaunch.LaunchSpec
		RunningSessionCount int      `json:"runningSessionCount"`
		RunningSessionIDs   []string `json:"runningSessionIds"`
	}
	if err := json.Unmarshal(prevRec.Body.Bytes(), &preview); err != nil {
		t.Fatalf("decode launch-preview: %v", err)
	}
	if !preview.Valid || preview.Command != fakeClaude {
		t.Fatalf("unexpected launch-preview: %+v", preview)
	}
	// Check exact parity with BuildProxySpawnOverrides (same builder as real spawn).
	overrides, spawnSpec, err := agentlaunch.BuildProxySpawnOverrides(agentlaunch.LaunchBuildInput{
		PluginID:     "claude",
		BinaryPath:   fakeClaude,
		Defaults:     storage.AgentProxyDefaultsWire{Model: "opus", Thinking: "high", Mode: "default"},
		Launch:       agentlaunch.ParsePersistedConfig(dbRow.LaunchJSON),
		SecretValues: map[string]string{"MY_API_TOKEN": secretToken},
	})
	if err != nil {
		t.Fatalf("BuildProxySpawnOverrides: %v", err)
	}
	if !slices.Equal(preview.Argv, spawnSpec.Argv) {
		t.Fatalf("preview argv %v != spawn argv %v", preview.Argv, spawnSpec.Argv)
	}
	if overrides["MY_API_TOKEN"] != secretToken {
		t.Fatalf("expected resolved secret in spawn overrides")
	}

	// 6. Structured probe endpoint (both saved path and draft invalid path)
	probeOK := doJSONReq(t, srv, http.MethodPost, "/api/agents/"+agID+"/probe", map[string]any{})
	if probeOK.Code != http.StatusOK {
		t.Fatalf("POST probe: status=%d body=%s", probeOK.Code, probeOK.Body.String())
	}
	var probeRes agentlaunch.ProbeResult
	if err := json.Unmarshal(probeOK.Body.Bytes(), &probeRes); err != nil {
		t.Fatalf("decode probe: %v", err)
	}
	if !probeRes.OK || probeRes.Binary.Code != "OK" || probeRes.Binary.Version != "2.1.40" || probeRes.Binary.Verification != "verified" {
		t.Fatalf("unexpected OK probe result: %+v", probeRes)
	}

	probeMissing := doJSONReq(t, srv, http.MethodPost, "/api/agents/"+agID+"/probe", map[string]any{
		"runtime": map[string]any{"kind": "custom", "path": filepath.Join(tmpDir, "does-not-exist")},
	})
	var probeMissRes agentlaunch.ProbeResult
	_ = json.Unmarshal(probeMissing.Body.Bytes(), &probeMissRes)
	if probeMissRes.OK || probeMissRes.Binary.Code != "NOT_FOUND" {
		t.Fatalf("expected NOT_FOUND on missing draft path, got %+v", probeMissRes)
	}

	// 7. BE-2 + B6: Seed 2 running sessions owned by this agent, check impact, test restartSessions=false vs true!
	ws, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "ws1", Path: tmpDir})
	if err != nil {
		t.Fatalf("create workspace: %v", err)
	}
	s1, err := db.Sessions().Create(ctx, storage.Session{WorkspaceID: &ws.ID, AgentID: &agID, Executor: "claude", Status: "running", SessionType: "coding"})
	if err != nil {
		t.Fatalf("create session 1: %v", err)
	}
	s2, err := db.Sessions().Create(ctx, storage.Session{WorkspaceID: &ws.ID, AgentID: &agID, Executor: "claude", Status: "running", SessionType: "coding"})
	if err != nil {
		t.Fatalf("create session 2: %v", err)
	}

	impactRec := doJSONReq(t, srv, http.MethodGet, "/api/agents/"+agID+"/impact", nil)
	if impactRec.Code != http.StatusOK {
		t.Fatalf("GET impact: status=%d", impactRec.Code)
	}
	var impact struct {
		RunningSessionCount int      `json:"runningSessionCount"`
		RunningSessionIDs   []string `json:"runningSessionIds"`
	}
	_ = json.Unmarshal(impactRec.Body.Bytes(), &impact)
	if impact.RunningSessionCount != 2 || len(impact.RunningSessionIDs) != 2 {
		t.Fatalf("expected 2 running sessions in impact, got %+v", impact)
	}

	// PATCH with restartSessions=false keeps sessions running (stoppedSessions=0) and preserves existing secret!
	restartFalse := false
	patchNoStop := doJSONReq(t, srv, http.MethodPatch, "/api/agents/"+agID, map[string]any{
		"restartSessions": restartFalse,
		"launch": map[string]any{
			"customArgs": []string{"--max-turns", "60"},
			"env": []map[string]any{
				{"key": "MY_API_TOKEN", "secret": true, "keepExisting": true},
				{"key": "LOG_LEVEL", "value": "debug", "secret": false},
			},
		},
	})
	if patchNoStop.Code != http.StatusOK {
		t.Fatalf("PATCH no-restart: status=%d body=%s", patchNoStop.Code, patchNoStop.Body.String())
	}
	var noStopResp struct {
		StoppedSessions   int      `json:"stoppedSessions"`
		StoppedSessionIDs []string `json:"stoppedSessionIds"`
	}
	_ = json.Unmarshal(patchNoStop.Body.Bytes(), &noStopResp)
	if noStopResp.StoppedSessions != 0 || len(noStopResp.StoppedSessionIDs) != 0 {
		t.Fatalf("expected 0 stopped sessions when restartSessions=false, got %+v", noStopResp)
	}
	// Secret still intact!
	if v, ok, _ := secStore.Get(ctx, agID, "MY_API_TOKEN"); !ok || v != secretToken {
		t.Fatalf("expected preserved secret after keepExisting update")
	}

	// PATCH changing runtime path (default restartSessions=true) stops both sessions and returns stoppedSessions=2!
	patchRuntime := doJSONReq(t, srv, http.MethodPatch, "/api/agents/"+agID, map[string]any{
		"runtime": map[string]any{"kind": "custom", "path": fakeClaudeV2},
	})
	if patchRuntime.Code != http.StatusOK {
		t.Fatalf("PATCH runtime: status=%d body=%s", patchRuntime.Code, patchRuntime.Body.String())
	}
	var rtResp struct {
		StoppedSessions   int                         `json:"stoppedSessions"`
		StoppedSessionIDs []string                    `json:"stoppedSessionIds"`
		Agent             storage.UserAgentStatusWire `json:"agent"`
	}
	if err := json.Unmarshal(patchRuntime.Body.Bytes(), &rtResp); err != nil {
		t.Fatalf("decode runtime patch: %v", err)
	}
	if rtResp.StoppedSessions != 2 || len(rtResp.StoppedSessionIDs) != 2 {
		t.Fatalf("expected stoppedSessions=2, got %+v", rtResp)
	}
	wantStopped := []string{s1.ID, s2.ID}
	slices.Sort(wantStopped)
	if !slices.Equal(rtResp.StoppedSessionIDs, wantStopped) {
		t.Fatalf("stoppedSessionIds=%v want=%v", rtResp.StoppedSessionIDs, wantStopped)
	}
	if rtResp.Agent.Runtime == nil || rtResp.Agent.Runtime.Kind != "custom" || rtResp.Agent.Runtime.Path != fakeClaudeV2 {
		t.Fatalf("expected updated custom runtime binding, got %+v", rtResp.Agent.Runtime)
	}

	// 8. Secret rotation bumps secretRevision (changing agent fingerprint) without leaking value
	beforeRot, _ := db.Agents().Get(ctx, agID)
	rotRec := doJSONReq(t, srv, http.MethodPut, "/api/agents/"+agID+"/launch", map[string]any{
		"secretEnv": map[string]string{"MY_API_TOKEN": "rotated-secret-val"},
	})
	if rotRec.Code != http.StatusOK || strings.Contains(rotRec.Body.String(), "rotated-secret-val") {
		t.Fatalf("PUT launch rotation failed or leaked secret: status=%d body=%s", rotRec.Code, rotRec.Body.String())
	}
	afterRot, _ := db.Agents().Get(ctx, agID)
	if beforeRot.LaunchJSON == afterRot.LaunchJSON {
		t.Fatalf("expected launch_json secretRevision to bump on secret rotation")
	}
	if strings.Contains(afterRot.LaunchJSON, "rotated-secret-val") {
		t.Fatalf("CRITICAL: rotated secret leaked into SQLite!")
	}

	// 9. DELETE /api/agents/{id} deletes associated secrets from SecretStore
	delRec := doJSONReq(t, srv, http.MethodDelete, "/api/agents/"+agID, nil)
	if delRec.Code != http.StatusOK {
		t.Fatalf("DELETE agent: status=%d body=%s", delRec.Code, delRec.Body.String())
	}
	if _, ok, _ := secStore.Get(ctx, agID, "MY_API_TOKEN"); ok {
		t.Fatalf("expected secret deleted after agent deletion")
	}
}

func TestAgentLaunchHTTP_AntigravitySupportedAndValidated(t *testing.T) {
	srv, _, _, _, tmpDir := setupBE123HTTPTestServer(t)

	fakeAgy := filepath.Join(tmpDir, "agy")
	if err := os.WriteFile(fakeAgy, []byte("#!/bin/sh\necho '1.6.1'\n"), 0o700); err != nil {
		t.Fatalf("write fake agy: %v", err)
	}

	// 1. All-catalogs list and both canonical + alias proxy catalog endpoints report supported=true.
	allRec := doJSONReq(t, srv, http.MethodGet, "/api/agents/launch-catalog", nil)
	if allRec.Code != http.StatusOK || !strings.Contains(allRec.Body.String(), `"io.gian.antigravity"`) {
		t.Fatalf("GET /api/agents/launch-catalog: status=%d body=%s", allRec.Code, allRec.Body.String())
	}
	for _, id := range []string{"io.gian.antigravity", "antigravity"} {
		rec := doJSONReq(t, srv, http.MethodGet, "/api/proxies/"+id+"/launch-catalog", nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET /api/proxies/%s/launch-catalog: status=%d body=%s", id, rec.Code, rec.Body.String())
		}
		var cat agentlaunch.ProviderLaunchCatalog
		if err := json.Unmarshal(rec.Body.Bytes(), &cat); err != nil {
			t.Fatalf("decode catalog: %v", err)
		}
		if !cat.Supported || cat.PluginID != "io.gian.antigravity" {
			t.Fatalf("expected supported io.gian.antigravity catalog for %s, got %+v", id, cat)
		}
	}

	// 2. Create Antigravity agent with customArgs -> launch.supported == true.
	createRec := doJSONReq(t, srv, http.MethodPost, "/api/agents", map[string]any{
		"name":     "Antigravity Custom",
		"pluginId": "io.gian.antigravity",
		"runtime":  map[string]any{"kind": "custom", "path": fakeAgy},
		"launch": map[string]any{
			"customArgs": []string{"--sandbox", "--add-dir", "/tmp/extra workspace"},
			"env": []map[string]any{
				{"key": "HTTP_PROXY", "value": "http://proxy.example.test:8080", "secret": false},
			},
		},
	})
	if createRec.Code != http.StatusCreated {
		t.Fatalf("POST /api/agents (antigravity): status=%d body=%s", createRec.Code, createRec.Body.String())
	}
	var created storage.UserAgentStatusWire
	if err := json.Unmarshal(createRec.Body.Bytes(), &created); err != nil {
		t.Fatalf("decode created agent: %v", err)
	}
	if created.Launch == nil || !created.Launch.Supported {
		t.Fatalf("expected launch.supported=true on created antigravity agent, got %+v", created.Launch)
	}
	if !slices.Equal(created.Launch.CustomArgs, []string{"--sandbox", "--add-dir", "/tmp/extra workspace"}) {
		t.Fatalf("unexpected created customArgs: %+v", created.Launch.CustomArgs)
	}

	// 3. GET /api/agents/{id}/launch and POST /api/agents/{id}/launch-preview reflect customArgs.
	getLaunchRec := doJSONReq(t, srv, http.MethodGet, "/api/agents/"+created.ID+"/launch", nil)
	if getLaunchRec.Code != http.StatusOK {
		t.Fatalf("GET launch: status=%d body=%s", getLaunchRec.Code, getLaunchRec.Body.String())
	}
	var launchResp struct {
		Launch  storage.AgentLaunchConfigWire     `json:"launch"`
		Catalog agentlaunch.ProviderLaunchCatalog `json:"catalog"`
	}
	if err := json.Unmarshal(getLaunchRec.Body.Bytes(), &launchResp); err != nil {
		t.Fatalf("decode launch resp: %v", err)
	}
	if !launchResp.Launch.Supported || !launchResp.Catalog.Supported {
		t.Fatalf("expected supported=true in GET launch response, got %+v", launchResp)
	}

	prevRec := doJSONReq(t, srv, http.MethodPost, "/api/agents/"+created.ID+"/launch-preview", map[string]any{})
	if prevRec.Code != http.StatusOK {
		t.Fatalf("POST launch-preview: status=%d body=%s", prevRec.Code, prevRec.Body.String())
	}
	var spec agentlaunch.LaunchSpec
	if err := json.Unmarshal(prevRec.Body.Bytes(), &spec); err != nil {
		t.Fatalf("decode launch-preview: %v", err)
	}
	wantArgv := []string{fakeAgy, "acp", "--sandbox", "--add-dir", "/tmp/extra workspace"}
	if !spec.Supported || !spec.Valid || !slices.Equal(spec.Argv, wantArgv) {
		t.Fatalf("unexpected launch-preview spec: supported=%v valid=%v argv=%v want=%v", spec.Supported, spec.Valid, spec.Argv, wantArgv)
	}

	// 4. Reject locked flags and unsafe inputs via PUT /api/agents/{id}/launch.
	badLocked := doJSONReq(t, srv, http.MethodPut, "/api/agents/"+created.ID+"/launch", map[string]any{
		"customArgs": []string{"--dangerously-skip-permissions"},
	})
	if badLocked.Code != http.StatusBadRequest || !strings.Contains(badLocked.Body.String(), "LOCKED_ARG") {
		t.Fatalf("expected 400 LOCKED_ARG, got status=%d body=%s", badLocked.Code, badLocked.Body.String())
	}
	badUnsafe := doJSONReq(t, srv, http.MethodPut, "/api/agents/"+created.ID+"/launch", map[string]any{
		"customArgsText": `--agent "unclosed`,
	})
	if badUnsafe.Code != http.StatusBadRequest || !strings.Contains(badUnsafe.Body.String(), "UNCLOSED_QUOTE") {
		t.Fatalf("expected 400 UNCLOSED_QUOTE, got status=%d body=%s", badUnsafe.Code, badUnsafe.Body.String())
	}
}
