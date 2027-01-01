package httpapi_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/auth"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/httpapi"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestRoutingProfilesHTTPAuthValidationAndReset(t *testing.T) {
	srv, db, _, _ := newTestServer(t, func(c *config.Config) { c.AuthRequired = true })
	if _, err := db.Agents().Create(context.Background(), storage.Agent{ID: "a", Name: "Agent", PluginID: "codex", Enabled: true}); err != nil {
		t.Fatal(err)
	}
	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar}
	call := func(method, path, body string) (int, []byte) {
		t.Helper()
		req, err := http.NewRequest(method, srv.URL+path, bytes.NewBufferString(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		data, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return resp.StatusCode, data
	}
	base := "/api/pa/routing-profiles"
	for _, method := range []string{"GET", "PUT", "DELETE"} {
		path := base
		if method != "GET" {
			path += "/a"
		}
		if code, _ := call(method, path, `{}`); code != http.StatusUnauthorized {
			t.Fatalf("%s unauthenticated=%d", method, code)
		}
	}
	if code, body := call("POST", "/api/auth/login", `{"username":"owner","password":"secret-pass"}`); code != 200 {
		t.Fatalf("login=%d %s", code, body)
	}
	code, body := call("GET", base, "")
	var list struct {
		Profiles []storage.AgentRoutingProfile `json:"profiles"`
	}
	if err := json.Unmarshal(body, &list); err != nil || code != 200 || len(list.Profiles) != 1 || list.Profiles[0].PoolWeight != 1 || !list.Profiles[0].PADelegationEnabled {
		t.Fatalf("defaults=%d %s %v", code, body, err)
	}
	for _, tc := range []struct {
		name, body string
		code       int
	}{
		{"zero weight", `{"poolWeight":0}`, 400},
		{"negative weight", `{"poolWeight":-1}`, 400},
		{"large weight", `{"poolWeight":101}`, 400},
		{"low water negative", `{"lowWaterRatio":-0.1}`, 400},
		{"low water large", `{"lowWaterRatio":1.1}`, 400},
		{"pacing", `{"pacingMode":"daily"}`, 400},
		{"effort", `{"maxEffort":"ultra"}`, 400},
		{"difficulty", `{"allowedDifficulties":["hard"]}`, 400},
		{"tag", `{"specialties":["bad tag"]}`, 400},
		{"wrong type", `{"paDelegationEnabled":"false"}`, 400},
		{"null field", `{"paDelegationEnabled":null}`, 400},
		{"null root", `null`, 400},
		{"array root", `[]`, 400},
		{"unknown field", `{"weight":4}`, 400},
		{"read-only id", `{"agentId":"other"}`, 400},
		{"read-only timestamp", `{"updatedAt":"now"}`, 400},
		{"trailing JSON", `{} {}`, 400},
		{"overflow", `{"poolWeight":1e1000}`, 400},
		{"oversized", `{"planLabel":"` + strings.Repeat("x", 33<<10) + `"}`, 413},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if code, body := call("PUT", base+"/a", tc.body); code != tc.code {
				t.Fatalf("%d %s", code, body)
			}
		})
	}
	code, body = call("PUT", base+"/a", `{"planLabel":"Ultra 20x","poolWeight":4,"specialties":[" Go ","go"],"paDelegationEnabled":false,"lowWaterRatio":0}`)
	var result struct {
		Profile storage.AgentRoutingProfile `json:"profile"`
	}
	if err := json.Unmarshal(body, &result); err != nil || code != 200 || result.Profile.PoolWeight != 4 || result.Profile.PADelegationEnabled || len(result.Profile.Specialties) != 1 || result.Profile.Specialties[0] != "go" || result.Profile.LowWaterRatio != 0 || result.Profile.UpdatedAt == "" {
		t.Fatalf("put=%d %s %v", code, body, err)
	}
	// PUT replaces the override; omitted members return to defaults.
	code, body = call("PUT", base+"/a", `{}`)
	if err := json.Unmarshal(body, &result); err != nil || code != 200 || result.Profile.PoolWeight != 1 || !result.Profile.PADelegationEnabled || result.Profile.LowWaterRatio != .15 {
		t.Fatalf("replace=%d %s", code, body)
	}
	for range 2 {
		if code, body := call("DELETE", base+"/a", ""); code != 204 || len(body) != 0 {
			t.Fatalf("delete=%d %s", code, body)
		}
	}
	code, body = call("GET", base, "")
	if err := json.Unmarshal(body, &list); err != nil || code != 200 || list.Profiles[0].UpdatedAt != "" {
		t.Fatalf("reset=%d %s", code, body)
	}
	for _, method := range []string{"PUT", "DELETE"} {
		code, body := call(method, base+"/missing", `{}`)
		var failure map[string]string
		if json.Unmarshal(body, &failure) != nil || code != 404 || failure["code"] != "not_found" {
			t.Fatalf("missing=%d %s", code, body)
		}
	}
	// Internal database failures use the existing sanitized Host error envelope.
	if _, err := db.Writer().ExecContext(context.Background(), `DROP TABLE agent_routing_profiles`); err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{"GET", "PUT", "DELETE"} {
		path := base
		if method != "GET" {
			path += "/a"
		}
		code, body := call(method, path, `{}`)
		if code != 500 || strings.Contains(string(body), "SQL") || strings.Contains(string(body), "agent_routing_profiles") || !strings.Contains(string(body), "internal server error") {
			t.Fatalf("internal failure=%d %s", code, body)
		}
	}

}

type staticRouteAdvisor struct {
	quotas   map[string]pa.RouteQuota
	catalogs map[string]pa.RouteCatalog
}

func (a staticRouteAdvisor) RouteQuota(_ context.Context, ag storage.Agent, _ time.Time) (pa.RouteQuota, error) {
	if q, ok := a.quotas[ag.ID]; ok {
		return q, nil
	}
	return pa.RouteQuota{State: "unknown", Windows: []pa.RouteQuotaWindow{}}, nil
}

func (a staticRouteAdvisor) RouteCatalog(_ context.Context, ag storage.Agent) (pa.RouteCatalog, error) {
	if c, ok := a.catalogs[ag.ID]; ok {
		return c, nil
	}
	return pa.RouteCatalog{}, nil
}

func TestPARoutesHTTPPreviewAuthValidationAndRanking(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{
		Path:        dataDir + "/gian-v2.db",
		DefaultHost: "127.0.0.1",
		DefaultPort: 8990,
		LogWriter:   io.Discard,
	})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	evBus := bus.New()
	t.Cleanup(evBus.Close)

	engine, err := pa.NewEngine(pa.EngineOptions{
		DB:      db,
		DataDir: dataDir,
		Bus:     evBus,
	})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}

	if _, err := db.Agents().Create(ctx, storage.Agent{
		ID:         "agent-general",
		Name:       "Generalist",
		PluginID:   "codex",
		Executor:   "codex",
		Enabled:    true,
		ConfigJSON: `{"models":["gpt-5.4"],"efforts":["low","medium","high"]}`,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Agents().Create(ctx, storage.Agent{
		ID:         "agent-go",
		Name:       "Go Specialist",
		PluginID:   "claude",
		Executor:   "claude",
		Enabled:    true,
		ConfigJSON: `{"models":["claude-sonnet-5"],"efforts":["low","medium","high"],"capabilities":["integration.mcp.stream_http"]}`,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Agents().Create(ctx, storage.Agent{
		ID:         "agent-disabled",
		Name:       "Disabled Agent",
		PluginID:   "codex",
		Executor:   "codex",
		Enabled:    false,
		ConfigJSON: `{"models":["gpt-5.4"],"efforts":["medium"]}`,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.RoutingProfiles().Put(ctx, storage.AgentRoutingProfile{
		AgentID:             "agent-go",
		PlanLabel:           "Pro",
		PoolWeight:          1,
		PacingMode:          "auto",
		Specialties:         []string{"go", "review"},
		AllowedDifficulties: []string{"standard", "complex"},
		PADelegationEnabled: true,
		LowWaterRatio:       0.15,
	}); err != nil {
		t.Fatal(err)
	}

	remHigh := 0.80
	remMed := 0.75
	usedHigh := 0.20
	usedMed := 0.25
	engine.SetRouteAdvisor(staticRouteAdvisor{
		quotas: map[string]pa.RouteQuota{
			"agent-general": {
				State:          "fresh",
				RemainingRatio: &remHigh,
				Windows:        []pa.RouteQuotaWindow{{UsedRatio: &usedHigh}},
			},
			"agent-go": {
				State:          "fresh",
				RemainingRatio: &remMed,
				Windows:        []pa.RouteQuotaWindow{{UsedRatio: &usedMed}},
			},
		},
		catalogs: map[string]pa.RouteCatalog{
			"agent-general": {Models: []string{"gpt-5.4"}, Efforts: []string{"low", "medium", "high"}},
			"agent-go":      {Models: []string{"claude-sonnet-5"}, Efforts: []string{"low", "medium", "high"}, Capabilities: []string{"integration.mcp.stream_http"}},
		},
	})

	cfg := config.Config{
		Host:           "127.0.0.1",
		Port:           8990,
		DataDir:        dataDir,
		ReleaseVersion: "0.8.7",
		AuthRequired:   true,
	}
	authMgr := auth.NewManager(auth.ManagerOptions{Required: true, Store: db, DataDir: dataDir})
	if err := authMgr.EnsureConfigured(ctx, "owner", "secret-pass", io.Discard); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewUnstartedServer(nil)
	apiSrv := httpapi.NewHandler(httpapi.ServerDeps{
		Config:              cfg,
		Store:               db,
		Bus:                 evBus,
		Auth:                authMgr,
		ExpectedOrigin:      "http://" + srv.Listener.Addr().String(),
		RegisterExtraRoutes: engine.RegisterRoutes,
	})
	srv.Config.Handler = apiSrv
	srv.Start()
	t.Cleanup(func() {
		srv.Close()
		_ = apiSrv.Close()
	})

	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar}
	get := func(path string) (int, http.Header, []byte) {
		t.Helper()
		resp, err := client.Get(srv.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		data, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return resp.StatusCode, resp.Header, data
	}

	// 1. Unauthenticated GET /api/pa/routes is rejected with 401.
	if code, _, _ := get("/api/pa/routes"); code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated GET /api/pa/routes=%d, want 401", code)
	}

	// Log in.
	loginResp, err := client.Post(srv.URL+"/api/auth/login", "application/json", bytes.NewBufferString(`{"username":"owner","password":"secret-pass"}`))
	if err != nil || loginResp.StatusCode != http.StatusOK {
		t.Fatalf("login failed: resp=%v err=%v", loginResp, err)
	}
	loginResp.Body.Close()

	// 2. Authenticated GET /api/capabilities advertises routingProfiles: true.
	if code, _, body := get("/api/capabilities"); code != http.StatusOK {
		t.Fatalf("capabilities=%d %s", code, body)
	} else {
		var caps httpapi.CapabilitiesPayload
		if err := json.Unmarshal(body, &caps); err != nil || !caps.Features.RoutingProfiles {
			t.Fatalf("expected routingProfiles=true, got %+v err=%v", caps, err)
		}
	}

	// 3. Default difficulty=standard ranks higher-capacity generalist first.
	code, hdr, body := get("/api/pa/routes")
	if code != http.StatusOK || hdr.Get("Cache-Control") != "no-store" {
		t.Fatalf("default routes=%d cc=%q body=%s", code, hdr.Get("Cache-Control"), body)
	}
	var res struct {
		Candidates []pa.RouteCandidate `json:"candidates"`
	}
	if err := json.Unmarshal(body, &res); err != nil || len(res.Candidates) != 2 {
		t.Fatalf("decode default routes: err=%v candidates=%d body=%s", err, len(res.Candidates), body)
	}
	if res.Candidates[0].AgentID != "agent-general" || !res.Candidates[0].Recommended || res.Candidates[0].Effort != "medium" {
		t.Fatalf("unexpected default top candidate: %+v", res.Candidates[0])
	}
	assertHumanReadableReasons := func(t *testing.T, candidates []pa.RouteCandidate) {
		t.Helper()
		for _, c := range candidates {
			if len(c.Reasons) == 0 {
				t.Fatalf("candidate %s returned empty reasons", c.AgentID)
			}
			seen := make(map[string]bool, len(c.Reasons))
			for _, r := range c.Reasons {
				if seen[r] {
					t.Fatalf("candidate %s has duplicate reason %q in %q", c.AgentID, r, c.Reasons)
				}
				seen[r] = true
				for _, legacy := range []string{"enabled_agent", "difficulty:", "exact_owner_", "Pool weight ", "Tightest reported ", "Active sessions:"} {
					if strings.Contains(r, legacy) {
						t.Fatalf("candidate %s leaked legacy reason %q (%q)", c.AgentID, legacy, r)
					}
				}
			}
		}
	}
	assertHumanReadableReasons(t, res.Candidates)
	if !strings.Contains(strings.Join(res.Candidates[0].Reasons, " | "), "Standard capacity pool (1x weight)") {
		t.Fatalf("expected human-readable pool weight reason, got %q", res.Candidates[0].Reasons)
	}
	if !strings.Contains(strings.Join(res.Candidates[0].Reasons, " | "), "Idle right now (no active sessions)") {
		t.Fatalf("expected human-readable idle sessions reason, got %q", res.Candidates[0].Reasons)
	}

	// 4. Both comma-separated and repeated tags boost Go Specialist to rank 1.
	for _, query := range []string{
		"/api/pa/routes?difficulty=standard&tags=go,review",
		"/api/pa/routes?difficulty=standard&tags=Go&tags=review",
		"/api/pa/routes?tags=go,review&tags=go",
	} {
		code, _, body = get(query)
		if err := json.Unmarshal(body, &res); err != nil || code != http.StatusOK || len(res.Candidates) != 2 {
			t.Fatalf("%s -> %d %s %v", query, code, body, err)
		}
		if res.Candidates[0].AgentID != "agent-go" || !res.Candidates[0].Recommended {
			t.Fatalf("%s expected agent-go first, got %+v", query, res.Candidates)
		}
	}

	// 5. Empty tags query param is tolerated; difficulty=simple excludes agent-go via allowedDifficulties.
	code, _, body = get("/api/pa/routes?difficulty=simple&tags=")
	if err := json.Unmarshal(body, &res); err != nil || code != http.StatusOK || len(res.Candidates) != 2 {
		t.Fatalf("simple routes=%d %s %v", code, body, err)
	}
	if res.Candidates[0].AgentID != "agent-general" || res.Candidates[0].Effort != "low" || !res.Candidates[1].Excluded || res.Candidates[1].Recommended {
		t.Fatalf("unexpected simple candidates: %+v", res.Candidates)
	}

	// 6. Optional filters: required_capabilities, agent_id, model, effort, deadline_at, estimated_minutes.
	deadline := time.Now().UTC().Add(2 * time.Hour).Format(time.RFC3339)
	code, _, body = get("/api/pa/routes?difficulty=complex&required_capabilities=cua,browser&agent_id=agent-go&model=claude-sonnet-5&effort=high&estimated_minutes=15&deadline_at=" + deadline)
	if err := json.Unmarshal(body, &res); err != nil || code != http.StatusOK || len(res.Candidates) != 1 {
		t.Fatalf("filtered routes=%d %s %v", code, body, err)
	}
	if res.Candidates[0].AgentID != "agent-go" || res.Candidates[0].Model != "claude-sonnet-5" || res.Candidates[0].Effort != "high" {
		t.Fatalf("unexpected filtered candidate: %+v", res.Candidates[0])
	}
	assertHumanReadableReasons(t, res.Candidates)
	lockedReasons := strings.Join(res.Candidates[0].Reasons, " | ")
	for _, want := range []string{
		"Pinned to this agent as requested",
		"Pinned to model claude-sonnet-5 as requested",
		"Using requested high reasoning effort",
		"Can finish the estimated 15-minute task before the " + deadline + " deadline",
	} {
		if !strings.Contains(lockedReasons, want) {
			t.Fatalf("missing %q in filtered reasons %q", want, res.Candidates[0].Reasons)
		}
	}

	// 7. Validation errors -> 400 invalid_argument.
	for _, badQuery := range []string{
		"/api/pa/routes?difficulty=hard",
		"/api/pa/routes?difficulty=",
		"/api/pa/routes?difficulty=simple&difficulty=complex",
		"/api/pa/routes?tags=bad%20tag",
		"/api/pa/routes?tags=go,,review",
		"/api/pa/routes?agent_id=%20",
		"/api/pa/routes?agent_id=agent-go&agent_id=agent-general",
		"/api/pa/routes?model=a&model=b",
		"/api/pa/routes?effort=low&effort=high",
		"/api/pa/routes?deadline_at=not-a-timestamp",
		"/api/pa/routes?estimated_minutes=0",
		"/api/pa/routes?estimated_minutes=-5",
		"/api/pa/routes?estimated_minutes=abc",
	} {
		code, _, body = get(badQuery)
		var failure map[string]string
		if json.Unmarshal(body, &failure) != nil || code != http.StatusBadRequest || failure["code"] != "invalid_argument" {
			t.Fatalf("%s -> %d %s", badQuery, code, body)
		}
	}

	// 8. Unknown locked agent -> 404 not_found.
	code, _, body = get("/api/pa/routes?agent_id=missing-agent")
	var failure map[string]string
	if json.Unmarshal(body, &failure) != nil || code != http.StatusNotFound || failure["code"] != "not_found" {
		t.Fatalf("missing agent=%d %s", code, body)
	}

	// 9. Disabled locked agent -> 409 agent_not_ready.
	code, _, body = get("/api/pa/routes?agent_id=agent-disabled")
	if json.Unmarshal(body, &failure) != nil || code != http.StatusConflict || failure["code"] != "agent_not_ready" {
		t.Fatalf("disabled agent=%d %s", code, body)
	}

	// 10. Internal DB failure -> 500 with sanitized error envelope (no SQL/table leak).
	if _, err := db.Writer().ExecContext(ctx, `DROP TABLE agent_routing_profiles`); err != nil {
		t.Fatal(err)
	}
	code, _, body = get("/api/pa/routes")
	if code != http.StatusInternalServerError || strings.Contains(string(body), "SQL") || strings.Contains(string(body), "agent_routing_profiles") || !strings.Contains(string(body), "internal server error") {
		t.Fatalf("internal failure=%d %s", code, body)
	}
}
