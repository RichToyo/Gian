package httpapi_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/auth"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/httpapi"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

func strPtr(s string) *string { return &s }

func newTestServer(t *testing.T, mutateCfg func(*config.Config)) (*httptest.Server, *sqlite.DB, string, *auth.Manager) {
	t.Helper()
	webDist := t.TempDir()
	if err := os.WriteFile(filepath.Join(webDist, "index.html"), []byte("<html><body>SPA</body></html>"), 0o600); err != nil {
		t.Fatalf("write index.html: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(webDist, "assets"), 0o700); err != nil {
		t.Fatalf("mkdir assets: %v", err)
	}
	if err := os.WriteFile(filepath.Join(webDist, "assets", "app.js"), []byte("console.log('ok');"), 0o600); err != nil {
		t.Fatalf("write app.js: %v", err)
	}

	dataDir := t.TempDir()
	db, err := sqlite.Open(context.Background(), sqlite.Options{
		Path:        filepath.Join(dataDir, "gian-v2.db"),
		DefaultHost: "127.0.0.1",
		DefaultPort: 8990,
		LogWriter:   io.Discard,
	})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	cfg := config.Config{
		Host:           "127.0.0.1",
		Port:           8990,
		DataDir:        dataDir,
		WebDist:        webDist,
		ReleaseVersion: "0.8.0",
		InstanceID:     "inst-abc",
	}
	if mutateCfg != nil {
		mutateCfg(&cfg)
	}

	authMgr := auth.NewManager(auth.ManagerOptions{
		Required: cfg.AuthRequired,
		Store:    db,
		DataDir:  dataDir,
	})
	if cfg.AuthRequired {
		if err := authMgr.EnsureConfigured(context.Background(), "owner", "secret-pass", io.Discard); err != nil {
			t.Fatalf("EnsureConfigured: %v", err)
		}
	}

	evBus := bus.New()
	t.Cleanup(evBus.Close)

	hub := ws.NewHub(ws.HubOptions{})
	t.Cleanup(func() { _ = hub.Close(context.Background()) })

	oobMux := http.NewServeMux()
	oobMux.HandleFunc("/internal/mcp", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"mcp":true}`))
	})

	srv := httptest.NewUnstartedServer(nil)
	expectedOrigin := "http://" + srv.Listener.Addr().String()
	apiSrv := httpapi.NewHandler(httpapi.ServerDeps{
		Config:         cfg,
		Store:          db,
		Bus:            evBus,
		WSHub:          hub,
		Auth:           authMgr,
		ExpectedOrigin: expectedOrigin,
		OutOfBandMux:   oobMux,
	})
	srv.Config.Handler = apiSrv
	srv.Start()
	t.Cleanup(func() {
		srv.Close()
		_ = apiSrv.Close()
	})
	return srv, db, webDist, authMgr
}

func TestHealthMenubar503PresentSPAAndDesktopMiddlewareOrder(t *testing.T) {
	// Restored P1-22 assertions: /health, missing/present /menubar.html, SPA fallback vs /api/* 404,
	// and Desktop token boundary + static-before-requireAuth middleware order.
	srv, _, webDist, _ := newTestServer(t, func(c *config.Config) {
		c.DesktopToken = "super-secret-desktop-tok"
		c.AuthRequired = true
	})

	// 1. Missing X-Gian-Desktop-Token -> 401 desktop_client_required even on /health.
	unauthHealth, err := http.Get(srv.URL + "/health")
	if err != nil {
		t.Fatalf("GET /health unauth: %v", err)
	}
	var errBody map[string]string
	_ = json.NewDecoder(unauthHealth.Body).Decode(&errBody)
	unauthHealth.Body.Close()
	if unauthHealth.StatusCode != http.StatusUnauthorized || errBody["error"] != "desktop_client_required" {
		t.Fatalf("expected 401 desktop_client_required, got status=%d body=%v", unauthHealth.StatusCode, errBody)
	}

	doDesk := func(path string) *http.Response {
		t.Helper()
		req, _ := http.NewRequest(http.MethodGet, srv.URL+path, nil)
		req.Header.Set(httpapi.DesktopTokenHeader, "super-secret-desktop-tok")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("GET %s: %v", path, err)
		}
		return resp
	}

	// 2. With Desktop token: GET /health returns 200 (public bypass of requireAuth).
	rHealth := doDesk("/health")
	var health map[string]any
	_ = json.NewDecoder(rHealth.Body).Decode(&health)
	rHealth.Body.Close()
	if rHealth.StatusCode != http.StatusOK || health["ok"] != true || health["version"] != "0.8.0" || health["instanceId"] != "inst-abc" {
		t.Fatalf("unexpected health response: status=%d body=%v", rHealth.StatusCode, health)
	}

	// 3. Static SPA `/` MUST succeed BEFORE requireAuth (no gian_session cookie needed).
	rSPA := doDesk("/")
	spaBody, _ := io.ReadAll(rSPA.Body)
	rSPA.Body.Close()
	if rSPA.StatusCode != http.StatusOK || !strings.Contains(string(spaBody), "SPA") {
		t.Fatalf("expected static SPA 200 before requireAuth, got status=%d body=%q", rSPA.StatusCode, string(spaBody))
	}

	// 4. Missing /menubar.html -> 503 Menubar entry is unavailable (never SPA fallback).
	rMBMiss := doDesk("/menubar.html")
	mbMissBody, _ := io.ReadAll(rMBMiss.Body)
	rMBMiss.Body.Close()
	if rMBMiss.StatusCode != http.StatusServiceUnavailable || string(mbMissBody) != "Menubar entry is unavailable" {
		t.Fatalf("expected 503 Menubar entry is unavailable, got status=%d body=%q", rMBMiss.StatusCode, string(mbMissBody))
	}

	// 5. Present /menubar.html -> 200 text/html.
	if err := os.WriteFile(filepath.Join(webDist, "menubar.html"), []byte("<html>Menubar</html>"), 0o600); err != nil {
		t.Fatalf("write menubar.html: %v", err)
	}
	rMBOk := doDesk("/menubar.html")
	mbOkBody, _ := io.ReadAll(rMBOk.Body)
	rMBOk.Body.Close()
	if rMBOk.StatusCode != http.StatusOK || string(mbOkBody) != "<html>Menubar</html>" {
		t.Fatalf("expected 200 menubar html, got status=%d body=%q", rMBOk.StatusCode, string(mbOkBody))
	}

	// 6. GET /api/settings without web session -> 401 unauthorized (static did NOT swallow /api/*).
	rAPI := doDesk("/api/settings")
	rAPI.Body.Close()
	if rAPI.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 unauthorized on /api/settings, got %d", rAPI.StatusCode)
	}
}

func TestStaticOpenRootConfinementIncludesIndexHTMLSymlinkEscape(t *testing.T) {
	srv, _, webDist, _ := newTestServer(t, nil)

	outside := filepath.Join(t.TempDir(), "secret.txt")
	if err := os.WriteFile(outside, []byte("TOP-SECRET-OUTSIDE"), 0o600); err != nil {
		t.Fatalf("write outside: %v", err)
	}
	if err := os.Symlink(outside, filepath.Join(webDist, "escape.txt")); err != nil {
		t.Fatalf("symlink escape.txt: %v", err)
	}
	_ = os.Remove(filepath.Join(webDist, "index.html"))
	if err := os.Symlink(outside, filepath.Join(webDist, "index.html")); err != nil {
		t.Fatalf("symlink index.html: %v", err)
	}

	for _, targetPath := range []string{"/escape.txt", "/index.html", "/spa/fallback/route"} {
		resp, err := http.Get(srv.URL + targetPath)
		if err != nil {
			t.Fatalf("GET %s: %v", targetPath, err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if strings.Contains(string(body), "TOP-SECRET-OUTSIDE") {
			t.Fatalf("os.OpenRoot confinement failed on %s: leaked outside file!", targetPath)
		}
		if resp.StatusCode == http.StatusOK {
			t.Fatalf("expected non-200 for escaped symlink %s, got %d", targetPath, resp.StatusCode)
		}
	}
}

func TestInternalRoutesNeverSPAFallbackAndExactMCPBypassAndCompanyIMGuards(t *testing.T) {
	srv, db, _, _ := newTestServer(t, func(c *config.Config) {
		c.DesktopToken = "desk-tok-1"
	})
	if _, err := db.Writer().ExecContext(context.Background(), `INSERT INTO im_conversations (id, kind, name, sync_state) VALUES ('chan-1', 'channel', 'Test Channel', 'local_only')`); err != nil {
		t.Fatalf("seed im conversation: %v", err)
	}

	// P2-2: Exact /internal/mcp bypasses Desktop token.
	mcpResp, err := http.Get(srv.URL + "/internal/mcp")
	if err != nil || mcpResp.StatusCode != http.StatusOK {
		t.Fatalf("expected exact /internal/mcp to bypass desktop auth, got resp=%v err=%v", mcpResp, err)
	}
	mcpResp.Body.Close()

	// /internal/mcp-extra without token -> 401 (does NOT bypass Desktop auth).
	mcpExtraUnauth, err := http.Get(srv.URL + "/internal/mcp-extra")
	if err != nil || mcpExtraUnauth.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected /internal/mcp-extra to require desktop auth (401), got resp=%v err=%v", mcpExtraUnauth, err)
	}
	mcpExtraUnauth.Body.Close()

	// P1-1 & P2-2: Canonical AND noncanonical reserved paths (//internal/unknown, /./internal/unknown,
	// //api/settings) WITH valid Desktop token MUST return 404 JSON (NEVER 200 SPA fallback!).
	for _, p := range []string{"/internal/unknown", "/internal/mcp-extra", "/internal", "//internal/unknown", "/./internal/unknown", "//api/settings"} {
		req, _ := http.NewRequest(http.MethodGet, srv.URL+p, nil)
		req.Header.Set(httpapi.DesktopTokenHeader, "desk-tok-1")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("GET %s: %v", p, err)
		}
		var b map[string]string
		_ = json.NewDecoder(resp.Body).Decode(&b)
		resp.Body.Close()
		if resp.StatusCode != http.StatusNotFound || b["error"] != "not_found" {
			t.Fatalf("expected 404 JSON on %s (no SPA fallback), got status=%d body=%v", p, resp.StatusCode, b)
		}
	}

	// P2-3: /menubar.html MUST return dedicated 503 even when WebDist is empty or inaccessible.
	for _, badDist := range []string{"", filepath.Join(t.TempDir(), "does-not-exist")} {
		noDistSrv, _, _, _ := newTestServer(t, func(c *config.Config) {
			c.WebDist = badDist
		})
		resp, err := http.Get(noDistSrv.URL + "/menubar.html")
		if err != nil {
			t.Fatalf("GET /menubar.html (WebDist=%q): %v", badDist, err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("expected 503 for /menubar.html when WebDist=%q, got %d", badDist, resp.StatusCode)
		}
	}

	// P1-2: Early auth rejection on Company IM route still sets Cache-Control: no-store.
	imUnauth, err := http.Get(srv.URL + "/api/im/status")
	if err != nil {
		t.Fatalf("GET /api/im/status unauth: %v", err)
	}
	imUnauth.Body.Close()
	if imUnauth.StatusCode != http.StatusUnauthorized || imUnauth.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("expected 401 + Cache-Control: no-store, got status=%d cc=%q", imUnauth.StatusCode, imUnauth.Header.Get("Cache-Control"))
	}

	// P1-2: Spoofed Host header on Company IM route -> 403 IM_LOCAL_ONLY + no-store.
	spoofReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/im/status", nil)
	spoofReq.Host = "evil.example:8990"
	spoofReq.Header.Set(httpapi.DesktopTokenHeader, "desk-tok-1")
	spoofResp, err := http.DefaultClient.Do(spoofReq)
	if err != nil {
		t.Fatalf("spoofed Host request: %v", err)
	}
	var spoofBody map[string]string
	_ = json.NewDecoder(spoofResp.Body).Decode(&spoofBody)
	spoofResp.Body.Close()
	if spoofResp.StatusCode != http.StatusForbidden || spoofBody["code"] != "IM_LOCAL_ONLY" || spoofResp.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("expected 403 IM_LOCAL_ONLY + no-store, got status=%d body=%v cc=%q", spoofResp.StatusCode, spoofBody, spoofResp.Header.Get("Cache-Control"))
	}

	// Bare "?" query on non-paged Company IM route -> 400 INVALID_ARGUMENT.
	qReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/im/status?", nil)
	qReq.Header.Set(httpapi.DesktopTokenHeader, "desk-tok-1")
	qResp, err := http.DefaultClient.Do(qReq)
	if err != nil {
		t.Fatalf("bare query request: %v", err)
	}
	qResp.Body.Close()
	if qResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 on bare ? query, got %d", qResp.StatusCode)
	}

	// Non-collision: 0.7.9 /api/im/{channelId}/translation/state still returns 200 with query params.
	trReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/im/chan-1/translation/state?check=1", nil)
	trReq.Header.Set(httpapi.DesktopTokenHeader, "desk-tok-1")
	trResp, err := http.DefaultClient.Do(trReq)
	if err != nil || trResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on translation state, got resp=%v err=%v", trResp, err)
	}
	trResp.Body.Close()
}

func TestAuthRoutesSessionsArchiveStatesAndAgentsDTOIncludingGrokNullProxy(t *testing.T) {
	srv, db, _, _ := newTestServer(t, func(c *config.Config) {
		c.AuthRequired = true
	})
	ctx := context.Background()

	_, err := db.Agents().Create(ctx, storage.Agent{
		Name:        "Codex Main",
		PluginID:    "codex",
		Executor:    "codex",
		Enabled:     true,
		RuntimeJSON: `{"internal_secret":"must-not-leak"}`,
		ConfigJSON:  `{"private":true}`,
	})
	if err != nil {
		t.Fatalf("seed codex agent: %v", err)
	}
	_, err = db.Agents().Create(ctx, storage.Agent{
		Name:     "Grok CLI",
		PluginID: "grok",
		Executor: "grok",
		Enabled:  true,
	})
	if err != nil {
		t.Fatalf("seed grok agent: %v", err)
	}

	sAct, _ := db.Sessions().Create(ctx, storage.Session{Executor: "codex", Name: strPtr("Active")})
	sArc, _ := db.Sessions().Create(ctx, storage.Session{Executor: "claude", Name: strPtr("Archived")})
	_, _ = db.Sessions().SetArchived(ctx, sArc.ID, true, sArc.Revision)

	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar}

	r1, _ := client.Get(srv.URL + "/api/sessions")
	r1.Body.Close()
	if r1.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 before login, got %d", r1.StatusCode)
	}

	loginResp, err := client.Post(srv.URL+"/api/auth/login", "application/json", bytes.NewBufferString(`{"username":"owner","password":"secret-pass"}`))
	if err != nil || loginResp.StatusCode != http.StatusOK {
		t.Fatalf("login failed: resp=%v err=%v", loginResp, err)
	}
	loginResp.Body.Close()

	wsTokResp, err := client.Get(srv.URL + "/api/auth/ws-token")
	if err != nil || wsTokResp.StatusCode != http.StatusOK {
		t.Fatalf("ws-token failed: resp=%v err=%v", wsTokResp, err)
	}
	var tokBody map[string]string
	_ = json.NewDecoder(wsTokResp.Body).Decode(&tokBody)
	wsTokResp.Body.Close()
	if len(tokBody["token"]) != 64 {
		t.Fatalf("expected 64-char hex ws-token, got %q", tokBody["token"])
	}

	checkSessions := func(query string, wantCount int, wantID string) {
		t.Helper()
		resp, err := client.Get(srv.URL + "/api/sessions" + query)
		if err != nil || resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /api/sessions%s failed: resp=%v err=%v", query, resp, err)
		}
		var list []map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&list)
		resp.Body.Close()
		if len(list) != wantCount {
			t.Fatalf("GET /api/sessions%s: expected %d sessions, got %d (%v)", query, wantCount, len(list), list)
		}
		if wantID != "" && list[0]["id"] != wantID {
			t.Fatalf("GET /api/sessions%s: expected id=%s, got %v", query, wantID, list[0]["id"])
		}
	}
	checkSessions("", 1, sAct.ID)
	checkSessions("?archived=false", 1, sAct.ID)
	checkSessions("?archived=true", 1, sArc.ID)
	checkSessions("?archived=all", 2, "")

	// P1-8: Codex has proxy="codex", Grok has proxy=null, zero internal persistence columns leaked.
	agResp, err := client.Get(srv.URL + "/api/agents")
	if err != nil || agResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/agents failed: resp=%v err=%v", agResp, err)
	}
	rawAgents, _ := io.ReadAll(agResp.Body)
	agResp.Body.Close()
	if strings.Contains(string(rawAgents), "internal_secret") || strings.Contains(string(rawAgents), "runtime_json") || strings.Contains(string(rawAgents), "config_json") {
		t.Fatalf("GET /api/agents leaked internal persistence fields: %s", string(rawAgents))
	}
	var agBody struct {
		Agents []map[string]any `json:"agents"`
	}
	_ = json.Unmarshal(rawAgents, &agBody)
	if len(agBody.Agents) != 2 {
		t.Fatalf("expected 2 agents, got %d", len(agBody.Agents))
	}
	byPlugin := map[string]map[string]any{}
	for _, a := range agBody.Agents {
		byPlugin[a["pluginId"].(string)] = a
	}
	if byPlugin["codex"]["proxy"] != "codex" {
		t.Fatalf("expected codex proxy='codex', got %v", byPlugin["codex"]["proxy"])
	}
	if byPlugin["grok"]["proxy"] != "grok" {
		t.Fatalf("expected grok proxy='grok', got %v", byPlugin["grok"]["proxy"])
	}

	outResp, err := client.Post(srv.URL+"/api/auth/logout", "application/json", nil)
	if err != nil || outResp.StatusCode != http.StatusOK {
		t.Fatalf("logout failed: resp=%v err=%v", outResp, err)
	}
	outResp.Body.Close()
	afterOut, _ := client.Get(srv.URL + "/api/sessions")
	afterOut.Body.Close()
	if afterOut.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 after logout, got %d", afterOut.StatusCode)
	}
}

func TestCapabilitiesAndHealthSlackBridgeFeatureFlag(t *testing.T) {
	cases := []struct {
		name       string
		cap        *httpapi.SlackBridgeCapability
		wantBool   bool
		wantReason string
	}{
		{
			name:       "default unsupported",
			cap:        nil,
			wantBool:   false,
			wantReason: "unsupported",
		},
		{
			name:       "local IM unavailable",
			cap:        &httpapi.SlackBridgeCapability{Available: false, Reason: "im_unavailable"},
			wantBool:   false,
			wantReason: "im_unavailable",
		},
		{
			name:       "slack bridge available",
			cap:        &httpapi.SlackBridgeCapability{Available: true},
			wantBool:   true,
			wantReason: "",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httpapi.NewHandler(httpapi.ServerDeps{
				Config: config.Config{
					Host:           "127.0.0.1",
					Port:           8990,
					ReleaseVersion: "0.8.2",
				},
				SlackBridgeCapability: tc.cap,
			})
			defer func() { _ = srv.Close() }()

			// 1. Check GET /health
			hReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8990/health", nil)
			hRec := httptest.NewRecorder()
			srv.ServeHTTP(hRec, hReq)
			if hRec.Code != http.StatusOK {
				t.Fatalf("GET /health: %d %s", hRec.Code, hRec.Body.String())
			}
			if strings.Contains(hRec.Body.String(), "mcpSseServers") {
				t.Fatalf("/health must not expose mcpSseServers: %s", hRec.Body.String())
			}
			var health httpapi.HealthPayload
			if err := json.Unmarshal(hRec.Body.Bytes(), &health); err != nil {
				t.Fatalf("decode /health: %v", err)
			}
			if !health.Features.AgentSwitch {
				t.Fatal("missing next-turn agent switch capability")
			}
			if !health.Features.RoutingProfiles {
				t.Fatal("missing routingProfiles capability on /health")
			}
			if !health.Features.MCPHTTPHeaders {
				t.Fatal("missing mcpHttpHeaders capability on /health")
			}
			if !health.Features.SystemProxyStatus {
				t.Fatal("missing systemProxyStatus capability on /health")
			}
			if !health.Features.MemoryClaims {
				t.Fatal("missing memoryClaims capability on /health")
			}
			if health.Features.SlackBridge != tc.wantBool ||
				health.Features.SlackBridgeStatus.Available != tc.wantBool ||
				health.Features.SlackBridgeStatus.Reason != tc.wantReason {
				t.Fatalf("unexpected /health features: %+v", health.Features)
			}

			// 2. Check GET /api/capabilities
			cReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8990/api/capabilities", nil)
			cRec := httptest.NewRecorder()
			srv.ServeHTTP(cRec, cReq)
			if cRec.Code != http.StatusOK {
				t.Fatalf("GET /api/capabilities: %d %s", cRec.Code, cRec.Body.String())
			}
			if cRec.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("expected Cache-Control: no-store on /api/capabilities, got %q", cRec.Header().Get("Cache-Control"))
			}
			if strings.Contains(cRec.Body.String(), "mcpSseServers") {
				t.Fatalf("/api/capabilities must not expose mcpSseServers: %s", cRec.Body.String())
			}
			var caps httpapi.CapabilitiesPayload
			if err := json.Unmarshal(cRec.Body.Bytes(), &caps); err != nil {
				t.Fatalf("decode /api/capabilities: %v", err)
			}
			if caps.Version != "0.8.2" ||
				!caps.Features.RoutingProfiles ||
				!caps.Features.MCPHTTPHeaders ||
				!caps.Features.SystemProxyStatus ||
				!caps.Features.MemoryClaims ||
				caps.Features.SlackBridge != tc.wantBool ||
				caps.Features.SlackBridgeStatus.Available != tc.wantBool ||
				caps.Features.SlackBridgeStatus.Reason != tc.wantReason {
				t.Fatalf("unexpected /api/capabilities payload: %+v", caps)
			}
		})
	}
}
