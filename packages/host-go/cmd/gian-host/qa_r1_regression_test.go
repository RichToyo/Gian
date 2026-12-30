package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/httpapi"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

func setupQAR1TestStack(t *testing.T) (http.Handler, *sqlite.DB, *m2Runtime, *m4m5Runtime, string) {
	t.Helper()
	ctx := context.Background()
	tmpDir := t.TempDir()
	dataDir := filepath.Join(tmpDir, "data")
	bundledDir := filepath.Join(tmpDir, "proxies")
	if err := os.MkdirAll(bundledDir, 0o755); err != nil {
		t.Fatalf("mkdir proxies: %v", err)
	}
	for _, binName := range []string{
		"antigravity-proxy", "cc-proxy", "codex-proxy",
		"dsh-proxy", "grok-proxy", "kimi-proxy", "zcode-proxy",
	} {
		if err := os.WriteFile(filepath.Join(bundledDir, binName), []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
			t.Fatalf("write stub proxy %s: %v", binName, err)
		}
	}

	// Create a fake local ~/.local/bin with claude, codex, agy so minimal PATH discovery works.
	fakeHome := filepath.Join(tmpDir, "home")
	localBin := filepath.Join(fakeHome, ".local", "bin")
	if err := os.MkdirAll(localBin, 0o755); err != nil {
		t.Fatalf("mkdir local bin: %v", err)
	}
	for _, cli := range []string{"claude", "codex", "agy"} {
		if err := os.WriteFile(filepath.Join(localBin, cli), []byte("#!/bin/sh\necho 1.0.0\n"), 0o755); err != nil {
			t.Fatalf("write fake cli %s: %v", cli, err)
		}
	}
	t.Setenv("HOME", fakeHome)
	t.Setenv("PATH", "/usr/bin:/bin")

	store, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "gian.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })

	evBus := bus.New()
	wsHub := ws.NewHub(ws.HubOptions{})
	t.Cleanup(func() { _ = wsHub.Close(context.Background()) })

	cfg := shippedIM(config.Config{
		Host:              "127.0.0.1",
		Port:              48089,
		DataDir:           dataDir,
		ReleaseVersion:    "0.8.0",
		InstanceID:        "qa-r1-test-inst",
		BundledProxiesDir: bundledDir,
	})

	m2, err := newM2Runtime(ctx, cfg, store, evBus, wsHub, nil, nil)
	if err != nil {
		t.Fatalf("newM2Runtime: %v", err)
	}
	t.Cleanup(func() { _ = m2.Close(context.Background()) })

	m4m5, err := newM4M5Runtime(ctx, cfg, "http://127.0.0.1:48089", store, evBus, wsHub, m2.Sessions, nil, nil)
	if err != nil {
		t.Fatalf("newM4M5Runtime: %v", err)
	}
	t.Cleanup(func() { _ = m4m5.Close(context.Background()) })

	srv := httpapi.NewHandler(httpapi.ServerDeps{
		Config:                cfg,
		Store:                 store,
		Bus:                   evBus,
		WSHub:                 wsHub,
		RegisterSessionRoutes: m2.Sessions.RegisterRoutes,
		RegisterExtraRoutes:   m4m5.RegisterExtraRoutes,
		RegisterIMRoutes:      m4m5.RegisterIMRoutes,
	})
	t.Cleanup(func() { _ = srv.Close() })
	return srv, store, m2, m4m5, fakeHome
}

func TestQAR1_Case1_CamelCaseAgentCreateAndAllSevenPlugins(t *testing.T) {
	handler, _, _, _, _ := setupQAR1TestStack(t)

	expectedNames := map[string]string{
		"claude":              "Claude Code",
		"codex":               "Codex",
		"io.gian.antigravity": "Antigravity",
		"kimi":                "Kimi Code",
		"grok":                "Grok CLI",
		"ai.deepseek.harness": "DeepSeek Harness",
		"com.zhipu.zcode":     "ZCode",
	}

	for pluginID, wantName := range expectedNames {
		// 1. Draft defaults returns `name` and `cliPath`
		ddRec := httptest.NewRecorder()
		handler.ServeHTTP(ddRec, httptest.NewRequest(http.MethodGet, "/api/proxies/"+pluginID+"/draft-defaults", nil))
		if ddRec.Code != http.StatusOK {
			t.Fatalf("draft-defaults %s status=%d body=%s", pluginID, ddRec.Code, ddRec.Body.String())
		}
		var dd map[string]any
		_ = json.Unmarshal(ddRec.Body.Bytes(), &dd)
		if dd["name"] != wantName {
			t.Fatalf("draft-defaults %s name=%v want=%q", pluginID, dd["name"], wantName)
		}

		// 2. POST /api/agents with camelCase {"pluginId": ...} and NO name succeeds with 201 and auto-derived name!
		rec := httptest.NewRecorder()
		body := `{"pluginId":"` + pluginID + `"}`
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/agents", strings.NewReader(body)))
		if rec.Code != http.StatusCreated {
			t.Fatalf("POST /api/agents %s status=%d body=%s", pluginID, rec.Code, rec.Body.String())
		}
		var parsed struct {
			ID       string `json:"id"`
			Name     string `json:"name"`
			PluginID string `json:"pluginId"`
			Agent    struct {
				ID       string `json:"id"`
				Name     string `json:"name"`
				PluginID string `json:"pluginId"`
			} `json:"agent"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &parsed); err != nil {
			t.Fatalf("decode agent response: %v", err)
		}
		if parsed.Agent.ID == "" || parsed.Agent.Name != wantName || parsed.Agent.PluginID != pluginID {
			t.Fatalf("unexpected agent response for %s: %+v", pluginID, parsed)
		}
	}
}

func TestQAR1_Case2_PABotSessionConformsToSharedContract(t *testing.T) {
	handler, store, _, _, _ := setupQAR1TestStack(t)

	// Create PA bot & ensure conversation
	recBot := httptest.NewRecorder()
	handler.ServeHTTP(recBot, httptest.NewRequest(http.MethodPost, "/api/pa/bots", strings.NewReader(`{"name":"QA Helper Bot","executor":"claude"}`)))
	if recBot.Code != http.StatusCreated {
		t.Fatalf("POST /api/pa/bots status=%d body=%s", recBot.Code, recBot.Body.String())
	}
	var botResp struct {
		Bot struct {
			ID string `json:"id"`
		} `json:"bot"`
	}
	_ = json.Unmarshal(recBot.Body.Bytes(), &botResp)

	recConv := httptest.NewRecorder()
	handler.ServeHTTP(recConv, httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+botResp.Bot.ID+"/conversation", nil))
	if recConv.Code != http.StatusOK {
		t.Fatalf("POST /api/pa/bots/{id}/conversation status=%d body=%s", recConv.Code, recConv.Body.String())
	}

	// Also inject a legacy `pa_bot` row directly into SQLite to prove read-time normalization!
	if _, err := store.Writer().ExecContext(context.Background(), `
		INSERT INTO sessions (id, executor, status, session_type, archived, unread, quiet_for_owner)
		VALUES ('legacy-pa-bot-row', 'claude', 'done', 'pa_bot', 0, 0, 0)
	`); err != nil {
		t.Fatalf("insert legacy pa_bot session: %v", err)
	}

	// Verify GET /api/sessions returns ONLY valid @gian/shared session types ('coding', 'subtask', 'manager')
	recSess := httptest.NewRecorder()
	handler.ServeHTTP(recSess, httptest.NewRequest(http.MethodGet, "/api/sessions", nil))
	if recSess.Code != http.StatusOK {
		t.Fatalf("GET /api/sessions status=%d body=%s", recSess.Code, recSess.Body.String())
	}
	var sessions []map[string]any
	if err := json.Unmarshal(recSess.Body.Bytes(), &sessions); err != nil {
		t.Fatalf("decode sessions: %v body=%s", err, recSess.Body.String())
	}
	if len(sessions) < 2 {
		t.Fatalf("expected at least 2 sessions, got %d", len(sessions))
	}
	for _, s := range sessions {
		typ, _ := s["type"].(string)
		if typ != "coding" && typ != "subtask" && typ != "manager" {
			t.Fatalf("session %v violated @gian/shared isSession() type enum: got %q", s["id"], typ)
		}
	}
}

func TestQAR1_Case3_Case4_Case5_ProxiesAgentsReadinessAndZero404s(t *testing.T) {
	handler, _, _, _, fakeHome := setupQAR1TestStack(t)

	// 1. GET /api/proxies must populate top-level `plugins` with all 7 bundled proxies
	recProx := httptest.NewRecorder()
	handler.ServeHTTP(recProx, httptest.NewRequest(http.MethodGet, "/api/proxies", nil))
	if recProx.Code != http.StatusOK {
		t.Fatalf("GET /api/proxies status=%d body=%s", recProx.Code, recProx.Body.String())
	}
	var proxBody struct {
		Plugins []map[string]any `json:"plugins"`
		Catalog struct {
			Items []struct {
				PluginID      string            `json:"pluginId"`
				Logo          map[string]string `json:"logo"`
				Documentation map[string]string `json:"documentation"`
				Installation  struct {
					State  string `json:"state"`
					Source string `json:"source"`
				} `json:"installation"`
				Runtime struct {
					State string  `json:"state"`
					Path  *string `json:"path"`
				} `json:"runtime"`
			} `json:"items"`
		} `json:"catalog"`
	}
	if err := json.Unmarshal(recProx.Body.Bytes(), &proxBody); err != nil {
		t.Fatalf("decode /api/proxies: %v", err)
	}
	if len(proxBody.Plugins) != 7 {
		t.Fatalf("Case #4: expected 7 top-level plugins, got %d (%s)", len(proxBody.Plugins), recProx.Body.String())
	}
	if len(proxBody.Catalog.Items) != 7 {
		t.Fatalf("Case #4: expected 7 catalog items, got %d", len(proxBody.Catalog.Items))
	}

	// Verify Case #5: every advertised logo (both query and path variant) and doc URL returns 200 OK!
	for _, item := range proxBody.Catalog.Items {
		if item.Installation.State != "installed" {
			t.Fatalf("expected installed for %s, got %s", item.PluginID, item.Installation.State)
		}
		if item.PluginID == "claude" || item.PluginID == "codex" || item.PluginID == "io.gian.antigravity" {
			if item.Runtime.State != "ready" || item.Runtime.Path == nil || *item.Runtime.Path == "" {
				t.Fatalf("Case #3/#4: expected auto-discovered ready runtime for %s under minimal PATH, got %+v", item.PluginID, item.Runtime)
			}
		}
		for variant, url := range item.Logo {
			rLogo := httptest.NewRecorder()
			handler.ServeHTTP(rLogo, httptest.NewRequest(http.MethodGet, url, nil))
			if rLogo.Code != http.StatusOK || !strings.HasPrefix(rLogo.Header().Get("Content-Type"), "image/png") {
				t.Fatalf("Case #5: logo %s (%s) status=%d ct=%s", url, variant, rLogo.Code, rLogo.Header().Get("Content-Type"))
			}
			// Also verify path-style /api/proxies/{id}/logo/{variant}
			pathURL := "/api/proxies/" + item.PluginID + "/logo/" + variant
			rLogoPath := httptest.NewRecorder()
			handler.ServeHTTP(rLogoPath, httptest.NewRequest(http.MethodGet, pathURL, nil))
			if rLogoPath.Code != http.StatusOK {
				t.Fatalf("Case #5: path logo %s status=%d", pathURL, rLogoPath.Code)
			}
		}
		for docKey, docURL := range item.Documentation {
			rDoc := httptest.NewRecorder()
			handler.ServeHTTP(rDoc, httptest.NewRequest(http.MethodGet, docURL, nil))
			if rDoc.Code != http.StatusOK || len(bytes.TrimSpace(rDoc.Body.Bytes())) == 0 {
				t.Fatalf("Case #5: doc %s (%s) status=%d", docURL, docKey, rDoc.Code)
			}
		}
	}

	// Verify remaining Case #5 endpoints all return 200 OK
	for _, ep := range []string{
		"/api/apps",
		"/api/pa/channels",
		"/api/pa/followed-threads?limit=1",
		"/api/remote/working-trees",
	} {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, ep, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("Case #5: %s expected 200 OK, got %d: %s", ep, rec.Code, rec.Body.String())
		}
	}

	// Verify Case #3 runtime selection persistence endpoint + Case #4 GET /api/agents readiness
	customClaude := filepath.Join(fakeHome, "custom-claude")
	if err := os.WriteFile(customClaude, []byte("#!/bin/sh\necho 2.1.354\n"), 0o755); err != nil {
		t.Fatalf("write custom claude: %v", err)
	}
	selRec := httptest.NewRecorder()
	handler.ServeHTTP(selRec, httptest.NewRequest(http.MethodPut, "/api/proxies/claude/runtime", strings.NewReader(`{"path":"`+customClaude+`"}`)))
	if selRec.Code != http.StatusOK {
		t.Fatalf("PUT /api/proxies/claude/runtime status=%d body=%s", selRec.Code, selRec.Body.String())
	}

	for _, pid := range []string{"claude", "codex", "io.gian.antigravity"} {
		cRec := httptest.NewRecorder()
		handler.ServeHTTP(cRec, httptest.NewRequest(http.MethodPost, "/api/agents", strings.NewReader(`{"pluginId":"`+pid+`"}`)))
		if cRec.Code != http.StatusCreated {
			t.Fatalf("create %s agent status=%d body=%s", pid, cRec.Code, cRec.Body.String())
		}
	}
	agRec := httptest.NewRecorder()
	handler.ServeHTTP(agRec, httptest.NewRequest(http.MethodGet, "/api/agents", nil))
	if agRec.Code != http.StatusOK {
		t.Fatalf("GET /api/agents status=%d", agRec.Code)
	}
	var agList struct {
		Agents []storage.UserAgentStatusWire `json:"agents"`
	}
	_ = json.Unmarshal(agRec.Body.Bytes(), &agList)
	if len(agList.Agents) != 3 {
		t.Fatalf("expected 3 agents, got %d", len(agList.Agents))
	}
	for _, a := range agList.Agents {
		if !a.Ready || a.Plugin.State != "ready" || a.CLI.State != "ready" || a.Proxy == nil {
			t.Fatalf("Case #4: expected ready agent with non-null proxy & ready plugin/cli, got %+v", a)
		}
		if a.PluginID == "claude" && (a.CLI.Path == nil || *a.CLI.Path != customClaude) {
			t.Fatalf("Case #3: expected persisted custom claude path %q, got %+v", customClaude, a.CLI.Path)
		}
	}
}

func TestZCodeBrokenPathWrapperNeverReportsReady(t *testing.T) {
	handler, _, m2, _, home := setupQAR1TestStack(t)
	dir := filepath.Join(home, ".local", "bin")
	wrapper := filepath.Join(dir, "zcode")
	if err := os.WriteFile(wrapper, []byte("#!/bin/sh\necho 'MODULE_NOT_FOUND: missing ZCode.app' >&2\necho 'Node.js v24.14.0' >&2\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ZCODE_BIN", "")
	t.Setenv("ZCODE_CJS", "")
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
	const id = "com.zhipu.zcode"
	ag := storage.Agent{ID: "fixture", PluginID: id, Enabled: true}
	for _, source := range []string{"path", "override", "custom"} {
		if source == "override" {
			t.Setenv("ZCODE_BIN", wrapper)
		} else if source == "custom" {
			ag.RuntimeJSON = `{"kind":"custom","path":"` + wrapper + `"}`
		}
		status := m2.Sessions.HydrateAgent(t.Context(), ag)
		if status.Plugin.State != "ready" || status.Ready || status.CLI.State == "ready" || status.CLI.Path != nil || status.RuntimeProfile != nil {
			t.Fatalf("%s: unexpected status %+v", source, status)
		}
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/proxies/"+id+"/runtime", strings.NewReader(`{"path":"`+wrapper+`"}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("selected broken wrapper: %d", rec.Code)
	}
}

func TestQAR1_Case7_PABotChannel200WhenIMUnenrolled(t *testing.T) {
	handler, _, _, _, _ := setupQAR1TestStack(t)

	// Confirm IM is unenrolled
	imReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:48089/api/im/status", nil)
	imReq.Host = "127.0.0.1:48089"
	imRec := httptest.NewRecorder()
	handler.ServeHTTP(imRec, imReq)
	if imRec.Code != http.StatusOK || !strings.Contains(imRec.Body.String(), `"unenrolled"`) {
		t.Fatalf("expected unenrolled IM status, got %d %s", imRec.Code, imRec.Body.String())
	}

	// Create PA bot -> init conversation -> read channel -> MUST return 200 OK (never 501)!
	recBot := httptest.NewRecorder()
	handler.ServeHTTP(recBot, httptest.NewRequest(http.MethodPost, "/api/pa/bots", strings.NewReader(`{"name":"Channel Test Bot","executor":"claude"}`)))
	if recBot.Code != http.StatusCreated {
		t.Fatalf("POST /api/pa/bots status=%d body=%s", recBot.Code, recBot.Body.String())
	}
	var botResp struct {
		Bot struct {
			ID string `json:"id"`
		} `json:"bot"`
	}
	_ = json.Unmarshal(recBot.Body.Bytes(), &botResp)

	recConv := httptest.NewRecorder()
	handler.ServeHTTP(recConv, httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+botResp.Bot.ID+"/conversation", nil))
	if recConv.Code != http.StatusOK {
		t.Fatalf("POST /api/pa/bots/{id}/conversation status=%d body=%s", recConv.Code, recConv.Body.String())
	}

	recCh := httptest.NewRecorder()
	handler.ServeHTTP(recCh, httptest.NewRequest(http.MethodGet, "/api/pa/bots/"+botResp.Bot.ID+"/channel", nil))
	if recCh.Code != http.StatusOK {
		t.Fatalf("Case #7: GET /api/pa/bots/{id}/channel expected 200 OK, got %d: %s", recCh.Code, recCh.Body.String())
	}
	var page map[string]any
	if err := json.Unmarshal(recCh.Body.Bytes(), &page); err != nil {
		t.Fatalf("decode bot channel page: %v", err)
	}
	if page["version"] != float64(1) || page["viewerActorId"] != "owner" {
		t.Fatalf("unexpected bot channel page contract: %+v", page)
	}
	if _, ok := page["items"].([]any); !ok {
		t.Fatalf("expected items array in bot channel page: %+v", page)
	}

	// Verify /api/pa/channels does not synthesize this bot DM
	recDir := httptest.NewRecorder()
	handler.ServeHTTP(recDir, httptest.NewRequest(http.MethodGet, "/api/pa/channels", nil))
	if recDir.Code != http.StatusOK || strings.Contains(recDir.Body.String(), "dm:"+botResp.Bot.ID) {
		t.Fatalf("unexpected synthetic DM in /api/pa/channels, got %d %s", recDir.Code, recDir.Body.String())
	}
}

func TestQAR1_Case3_ResolveLocalRuntimeBinaryMinimalPath(t *testing.T) {
	tmpHome := t.TempDir()
	codexHome := filepath.Join(tmpHome, ".codex")
	_ = os.MkdirAll(codexHome, 0o700)
	customCodex := filepath.Join(tmpHome, "my-codex")
	_ = os.WriteFile(customCodex, []byte("#!/bin/sh\necho ok\n"), 0o755)
	_ = os.WriteFile(filepath.Join(codexHome, "config.toml"), []byte("CODEX_CLI_PATH = \""+customCodex+"\"\n"), 0o600)

	getenv := func(k string) string {
		switch k {
		case "HOME":
			return tmpHome
		case "PATH":
			return "/usr/bin:/bin"
		default:
			return ""
		}
	}
	if got := proxy.ResolveLocalRuntimeBinary("codex", getenv); got != customCodex {
		t.Fatalf("expected codex binary %q from config.toml under minimal PATH, got %q", customCodex, got)
	}
}
