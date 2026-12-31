package pa_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func TestFrontSettingsModelAndEffortUnlockedForFourAgents(t *testing.T) {
	ctx := t.Context()
	_, db, events, dir := setupPATestEnv(t)

	type agentSpec struct {
		name            string
		agentID         string
		provider        string
		tier            string
		configJSON      string
		liveOpts        []proxy.ConfigOption
		allowedModels   []string
		allowedEfforts  []string
		rejectedModels  []string
		rejectedEfforts []string
	}

	specs := []agentSpec{
		{
			name:       "antigravity",
			agentID:    "ag-antigravity",
			provider:   "io.gian.antigravity",
			tier:       "best_effort",
			configJSON: `{"model":"gemini-4-neon","models":["gemini-4-neon","gemini-3-flash"]}`,
			liveOpts: []proxy.ConfigOption{
				{
					ID:           "model",
					Role:         "model",
					Binding:      "turn",
					Control:      "select",
					DefaultValue: "gemini-4-neon",
					Choices: []proxy.ConfigChoice{
						{Value: "gemini-4-neon", DisplayName: "Gemini 4 Neon"},
						{Value: "gemini-helium", DisplayName: "Gemini Helium"},
					},
				},
				{
					ID:      "thinking",
					Role:    "effort",
					Binding: "turn",
					Control: "select",
					Choices: []proxy.ConfigChoice{
						{Value: "low", DisplayName: "Low"},
						{Value: "medium", DisplayName: "Medium"},
						{Value: "high", DisplayName: "High"},
						{Value: "xhigh", DisplayName: "Extra High"},
					},
				},
			},
			allowedModels:   []string{"gemini-4-neon", "gemini-helium", "gemini-3-flash"},
			allowedEfforts:  []string{"low", "medium", "high", "xhigh"},
			rejectedModels:  []string{"haiku", "gpt-6.3-astra", "kimi-code/k3.1-pro", "claude-opus-4-6", "-bad", "bad model", "nonexistent-model"},
			rejectedEfforts: []string{"bogus", "on", "off", "minimal", "max"},
		},
		{
			name:       "claude",
			agentID:    "ag-claude",
			provider:   "claude",
			tier:       "strict",
			configJSON: `{"model":"claude-sonnet-4-6","models":["claude-sonnet-4-6"]}`,
			liveOpts: []proxy.ConfigOption{
				{
					ID:      "model",
					Binding: "turn",
					Control: "select",
					Choices: []proxy.ConfigChoice{
						{Value: "claude-opus-4-6", DisplayName: "Claude Opus 4.6"},
						{Value: "claude-sonnet-4-6", DisplayName: "Claude Sonnet 4.6"},
					},
				},
				{
					ID:      "effort",
					Binding: "turn",
					Control: "select",
					Choices: []proxy.ConfigChoice{
						{Value: "low", DisplayName: "Low"},
						{Value: "medium", DisplayName: "Medium"},
						{Value: "high", DisplayName: "High"},
						{Value: "xhigh", DisplayName: "Extra High"},
						{Value: "max", DisplayName: "Max"},
					},
				},
			},
			allowedModels:   []string{"haiku", "claude-sonnet-4-6", "claude-opus-4-6"},
			allowedEfforts:  []string{"low", "medium", "high", "xhigh", "max"},
			rejectedModels:  []string{"gemini-4-neon", "gpt-6.3-astra", "kimi-code/k3.1-pro", "-bad", "invalid-model"},
			rejectedEfforts: []string{"bogus", "on", "off"},
		},
		{
			name:       "codex",
			agentID:    "ag-codex",
			provider:   "codex",
			tier:       "best_effort",
			configJSON: `{"model":"gpt-5.3-codex","models":["gpt-5.3-codex"]}`,
			liveOpts: []proxy.ConfigOption{
				{
					ID:      "model",
					Role:    "model",
					Binding: "turn",
					Control: "select",
					Choices: []proxy.ConfigChoice{
						{Value: "gpt-6.3-astra", DisplayName: "GPT 6.3 Astra"},
						{Value: "gpt-5.3-codex", DisplayName: "GPT 5.3 Codex"},
					},
				},
				{
					ID:      "effort",
					Role:    "effort",
					Binding: "turn",
					Control: "select",
					Choices: []proxy.ConfigChoice{
						{Value: "minimal", DisplayName: "Minimal"},
						{Value: "low", DisplayName: "Low"},
						{Value: "medium", DisplayName: "Medium"},
						{Value: "high", DisplayName: "High"},
						{Value: "xhigh", DisplayName: "Extra High"},
					},
				},
			},
			allowedModels:   []string{"gpt-6.3-astra", "gpt-5.3-codex"},
			allowedEfforts:  []string{"minimal", "low", "medium", "high", "xhigh"},
			rejectedModels:  []string{"haiku", "gemini-4-neon", "kimi-code/k3.1-pro", "-bad", "bad model"},
			rejectedEfforts: []string{"bogus", "on", "off", "none", "max"},
		},
		{
			name:       "kimi",
			agentID:    "ag-kimi",
			provider:   "kimi",
			tier:       "best_effort",
			configJSON: `{"model":"kimi-code/k3.1-pro","models":["kimi-code/k3.1-pro"]}`,
			liveOpts: []proxy.ConfigOption{
				{
					ID:      "model",
					Binding: "turn",
					Control: "select",
					Choices: []proxy.ConfigChoice{
						{Value: "kimi-code/k3.1-pro", DisplayName: "Kimi K3.1 Pro"},
						{Value: "kimi-for-coding", DisplayName: "Kimi For Coding"},
					},
				},
				{
					ID:      "thinking",
					Binding: "turn",
					Control: "select",
					Choices: []proxy.ConfigChoice{
						{Value: "on", DisplayName: "On"},
						{Value: "off", DisplayName: "Off"},
					},
				},
			},
			allowedModels:   []string{"kimi-code/k3.1-pro", "kimi-for-coding"},
			allowedEfforts:  []string{"off", "on"},
			rejectedModels:  []string{"haiku", "gemini-4-neon", "gpt-6.3-astra", "-bad", "invalid-kimi"},
			rejectedEfforts: []string{"bogus", "minimal", "low", "high"},
		},
	}

	optsByAgent := make(map[string][]proxy.ConfigOption, len(specs))
	capsByAgent := make(map[string]map[string]int, len(specs))
	for _, spec := range specs {
		if _, err := db.Agents().Create(ctx, storage.Agent{
			ID:         spec.agentID,
			Name:       spec.name,
			Executor:   spec.provider,
			PluginID:   spec.provider,
			ConfigJSON: spec.configJSON,
			Enabled:    true,
		}); err != nil {
			t.Fatalf("create agent %s: %v", spec.agentID, err)
		}
		optsByAgent[spec.agentID] = spec.liveOpts
		tierCap := proxy.CapHostOnlyBestEffort
		if spec.tier == "strict" {
			tierCap = proxy.CapHostOnlyStrict
		}
		capsByAgent[spec.agentID] = map[string]int{
			proxy.CapToolProfile:              1,
			tierCap:                           1,
			proxy.CapIntegrationMCPStreamHTTP: 1,
		}
	}

	e, err := pa.NewEngine(pa.EngineOptions{
		DB:      db,
		DataDir: dir,
		Bus:     events,
		CatalogOptionsProvider: func(_ context.Context, agentID, _ string) ([]proxy.ConfigOption, error) {
			return optsByAgent[agentID], nil
		},
		FrontCapabilities: func(_ context.Context, agentID string) map[string]int {
			return capsByAgent[agentID]
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	e.OnFrontOff(func(context.Context, string) error { return nil })

	mux := http.NewServeMux()
	e.RegisterRoutes(mux)

	request := func(t *testing.T, method, path, body string, wantStatus int) []byte {
		t.Helper()
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(method, path, strings.NewReader(body)))
		if rec.Code != wantStatus {
			t.Fatalf("%s %s body=%s: got status %d (%s), want %d", method, path, body, rec.Code, rec.Body.String(), wantStatus)
		}
		return rec.Body.Bytes()
	}

	for _, spec := range specs {
		t.Run(spec.name, func(t *testing.T) {
			createBody, _ := json.Marshal(map[string]any{
				"name":        "Bot-" + spec.name,
				"agentId":     spec.agentID,
				"workspaceId": "ws-1",
				"front":       map[string]any{"mode": "ack"},
			})
			var created struct {
				Bot pa.Bot `json:"bot"`
			}
			raw := request(t, "POST", "/api/pa/bots", string(createBody), http.StatusCreated)
			if err := json.Unmarshal(raw, &created); err != nil {
				t.Fatal(err)
			}
			botID := created.Bot.ID
			botPath := "/api/pa/bots/" + botID

			// Unset model and effort must remain empty strings in describeFront
			// (never overwritten with a hardcoded low effort or light model).
			if created.Bot.Front.Model != "" || created.Bot.Front.Effort != "" {
				t.Fatalf("expected unset model/effort to remain empty, got model=%q effort=%q",
					created.Bot.Front.Model, created.Bot.Front.Effort)
			}
			if !created.Bot.Front.Eligible || created.Bot.Front.State != "ready" {
				t.Fatalf("expected eligible/ready front settings, got %+v", created.Bot.Front)
			}

			// Verify all valid models (including non-flash/mini/turbo and live catalog models) succeed
			// and are returned verbatim by describeFront.
			for _, model := range spec.allowedModels {
				patchBody, _ := json.Marshal(map[string]any{
					"front": map[string]any{"mode": "ack", "model": model},
				})
				var patched struct {
					Bot pa.Bot `json:"bot"`
				}
				raw = request(t, "PATCH", botPath, string(patchBody), http.StatusOK)
				if err := json.Unmarshal(raw, &patched); err != nil {
					t.Fatal(err)
				}
				if patched.Bot.Front.Model != model {
					t.Fatalf("saved model=%q, describeFront returned %q", model, patched.Bot.Front.Model)
				}
				if patched.Bot.Front.State != "ready" || patched.Bot.Front.StateReason != "" {
					t.Fatalf("model %q unexpectedly marked invalid: %+v", model, patched.Bot.Front)
				}
			}

			// Verify all valid thinking/effort tiers succeed and are returned verbatim.
			for _, effort := range spec.allowedEfforts {
				patchBody, _ := json.Marshal(map[string]any{
					"front": map[string]any{"effort": effort},
				})
				var patched struct {
					Bot pa.Bot `json:"bot"`
				}
				raw = request(t, "PATCH", botPath, string(patchBody), http.StatusOK)
				if err := json.Unmarshal(raw, &patched); err != nil {
					t.Fatal(err)
				}
				if patched.Bot.Front.Effort != effort {
					t.Fatalf("saved effort=%q, describeFront returned %q", effort, patched.Bot.Front.Effort)
				}
				if patched.Bot.Front.State != "ready" || patched.Bot.Front.StateReason != "" {
					t.Fatalf("effort %q unexpectedly marked invalid: %+v", effort, patched.Bot.Front)
				}
			}

			// Verify clearing model and effort back to "" returns "" verbatim.
			var cleared struct {
				Bot pa.Bot `json:"bot"`
			}
			raw = request(t, "PATCH", botPath, `{"front":{"model":"","effort":""}}`, http.StatusOK)
			if err := json.Unmarshal(raw, &cleared); err != nil {
				t.Fatal(err)
			}
			if cleared.Bot.Front.Model != "" || cleared.Bot.Front.Effort != "" {
				t.Fatalf("expected cleared model/effort to return empty strings, got model=%q effort=%q",
					cleared.Bot.Front.Model, cleared.Bot.Front.Effort)
			}

			// Verify cross-agent and arbitrary invalid models are strictly rejected.
			for _, badModel := range spec.rejectedModels {
				patchBody, _ := json.Marshal(map[string]any{
					"front": map[string]any{"mode": "ack", "model": badModel},
				})
				request(t, "PATCH", botPath, string(patchBody), http.StatusConflict)
			}

			// Verify invalid effort values are strictly rejected.
			for _, badEffort := range spec.rejectedEfforts {
				patchBody, _ := json.Marshal(map[string]any{
					"front": map[string]any{"effort": badEffort},
				})
				request(t, "PATCH", botPath, string(patchBody), http.StatusBadRequest)
			}
		})
	}
}

func TestFrontSettingsLiveCatalogCustomEffortAndScopeUnchanged(t *testing.T) {
	ctx := t.Context()
	_, db, events, dir := setupPATestEnv(t)

	if _, err := db.Agents().Create(ctx, storage.Agent{
		ID:         "ag-codex-live",
		Name:       "CodexLive",
		Executor:   "codex",
		PluginID:   "codex",
		ConfigJSON: `{}`,
		Enabled:    true,
	}); err != nil {
		t.Fatal(err)
	}
	// Non-FrontTier agents must remain unsupported.
	for _, provider := range []string{"grok", "ai.deepseek.harness", "com.zhipu.zcode", "io.minimax.code", "pi"} {
		if _, err := db.Agents().Create(ctx, storage.Agent{
			ID:         "ag-" + provider,
			Name:       provider,
			Executor:   provider,
			PluginID:   provider,
			ConfigJSON: `{"model":"some-model"}`,
			Enabled:    true,
		}); err != nil {
			t.Fatal(err)
		}
	}

	e, err := pa.NewEngine(pa.EngineOptions{
		DB:      db,
		DataDir: dir,
		Bus:     events,
		CatalogOptionsProvider: func(_ context.Context, agentID, _ string) ([]proxy.ConfigOption, error) {
			if agentID != "ag-codex-live" {
				return nil, nil
			}
			return []proxy.ConfigOption{
				{
					ID:           "model",
					Role:         "model",
					Binding:      "turn",
					Control:      "select",
					DefaultValue: "gpt-6.3-astra",
					Choices:      []proxy.ConfigChoice{{Value: "gpt-6.3-astra", DisplayName: "GPT 6.3 Astra"}},
				},
				{
					ID:      "reasoning_effort",
					Role:    "effort",
					Binding: "turn",
					Control: "select",
					Choices: []proxy.ConfigChoice{{Value: "turbo_low", DisplayName: "Turbo Low"}},
				},
			}, nil
		},
		FrontCapabilities: func(_ context.Context, _ string) map[string]int {
			return map[string]int{
				proxy.CapToolProfile:              1,
				proxy.CapHostOnlyBestEffort:       1,
				proxy.CapIntegrationMCPStreamHTTP: 1,
			}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	e.OnFrontOff(func(context.Context, string) error { return nil })

	mux := http.NewServeMux()
	e.RegisterRoutes(mux)

	// Live catalog-only model (empty ConfigJSON) + live catalog role=="effort" custom value must succeed.
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("POST", "/api/pa/bots", strings.NewReader(`{
		"name":"CodexBot",
		"agentId":"ag-codex-live",
		"workspaceId":"ws-1",
		"front":{"mode":"ack","model":"gpt-6.3-astra","effort":"turbo_low"}
	}`)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201 for live catalog model+effort, got %d: %s", rec.Code, rec.Body.String())
	}
	var created struct {
		Bot pa.Bot `json:"bot"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created.Bot.Front.Model != "gpt-6.3-astra" || created.Bot.Front.Effort != "turbo_low" || !created.Bot.Front.Eligible {
		t.Fatalf("unexpected live catalog front settings: %+v", created.Bot.Front)
	}

	// Non-FrontTier agents must still be rejected with 409.
	for _, provider := range []string{"grok", "ai.deepseek.harness", "com.zhipu.zcode", "io.minimax.code", "pi"} {
		rec = httptest.NewRecorder()
		body, _ := json.Marshal(map[string]any{
			"name":        "Unsupported-" + provider,
			"agentId":     "ag-" + provider,
			"workspaceId": "ws-1",
			"front":       map[string]any{"mode": "ack"},
		})
		mux.ServeHTTP(rec, httptest.NewRequest("POST", "/api/pa/bots", strings.NewReader(string(body))))
		if rec.Code != http.StatusConflict {
			t.Fatalf("non-FrontTier provider %s must be rejected with 409, got %d: %s", provider, rec.Code, rec.Body.String())
		}
	}
}

func TestFrontSettingsColdStartUnverified(t *testing.T) {
	ctx := t.Context()
	_, db, events, dir := setupPATestEnv(t)

	if _, err := db.Agents().Create(ctx, storage.Agent{
		ID:         "ag-agy-cold",
		Name:       "AgyCold",
		Executor:   "io.gian.antigravity",
		PluginID:   "io.gian.antigravity",
		ConfigJSON: `{}`,
		Enabled:    true,
	}); err != nil {
		t.Fatal(err)
	}

	var liveOpts []proxy.ConfigOption
	var caps map[string]int
	e, err := pa.NewEngine(pa.EngineOptions{
		DB:      db,
		DataDir: dir,
		Bus:     events,
		CatalogOptionsProvider: func(_ context.Context, _, _ string) ([]proxy.ConfigOption, error) {
			return liveOpts, nil
		},
		FrontCapabilities: func(_ context.Context, _ string) map[string]int {
			return caps
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	e.OnFrontOff(func(context.Context, string) error { return nil })

	bot, err := e.CreateBot(ctx, pa.CreateBotRequest{
		Name:        "ColdBot",
		AgentID:     "ag-agy-cold",
		WorkspaceID: "ws-1",
		FrontOptions: pa.FrontOptions{
			PAFrontMode: json.RawMessage(`"ack"`),
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	// Simulate a previously saved valid model (from an earlier warm session) after a Host restart
	// when the live catalog and proxy capabilities have not yet been populated.
	if err := db.Settings().SetRaw(ctx, "pa_front_model:"+bot.ID, "gemini-3-flash"); err != nil {
		t.Fatal(err)
	}
	if err := db.Settings().SetRaw(ctx, "pa_front_effort:"+bot.ID, "medium"); err != nil {
		t.Fatal(err)
	}

	coldBot, err := e.GetBot(ctx, bot.ID)
	if err != nil {
		t.Fatal(err)
	}
	if coldBot.Front.StateReason != "unverified" {
		t.Fatalf("cold start with saved valid model must report unverified, got %+v", coldBot.Front)
	}
	if coldBot.Front.State != "configured" || !coldBot.Front.CanProbe() {
		t.Fatalf("cold start bot must allow S1 probe on demand, got %+v", coldBot.Front)
	}

	// Even if proxy capabilities are cached while live catalog is still unwarmed,
	// an unverified saved model must remain unverified (still CanProbe=true), never invalid_settings.
	caps = map[string]int{
		proxy.CapToolProfile:              1,
		proxy.CapHostOnlyBestEffort:       1,
		proxy.CapIntegrationMCPStreamHTTP: 1,
	}
	semiWarmBot, err := e.GetBot(ctx, bot.ID)
	if err != nil {
		t.Fatal(err)
	}
	if semiWarmBot.Front.StateReason != "unverified" || !semiWarmBot.Front.CanProbe() {
		t.Fatalf("unwarmed catalog must remain unverified with CanProbe=true, got %+v", semiWarmBot.Front)
	}

	// Syntactically invalid models and obviously invalid efforts must STILL fail closed as invalid_settings on cold start.
	for _, badModel := range []string{"../gemini-3-flash", "gemini-3-flash\n", "-bad", "bad model", "opus[]"} {
		if err := db.Settings().SetRaw(ctx, "pa_front_model:"+bot.ID, badModel); err != nil {
			t.Fatal(err)
		}
		b, err := e.GetBot(ctx, bot.ID)
		if err != nil {
			t.Fatal(err)
		}
		if b.Front.StateReason != "invalid_settings" || b.Front.CanProbe() {
			t.Fatalf("cold start must reject syntactically invalid model %q as invalid_settings, got %+v", badModel, b.Front)
		}
	}
	if err := db.Settings().SetRaw(ctx, "pa_front_model:"+bot.ID, "gemini-3-flash"); err != nil {
		t.Fatal(err)
	}
	if err := db.Settings().SetRaw(ctx, "pa_front_effort:"+bot.ID, "bogus"); err != nil {
		t.Fatal(err)
	}
	badEffBot, err := e.GetBot(ctx, bot.ID)
	if err != nil {
		t.Fatal(err)
	}
	if badEffBot.Front.StateReason != "invalid_settings" || badEffBot.Front.CanProbe() {
		t.Fatalf("cold start must reject bogus effort as invalid_settings, got %+v", badEffBot.Front)
	}
	if err := db.Settings().SetRaw(ctx, "pa_front_effort:"+bot.ID, "medium"); err != nil {
		t.Fatal(err)
	}

	// Once live catalog loads WITHOUT gemini-3-flash, status transitions to invalid_settings.
	liveOpts = []proxy.ConfigOption{
		{ID: "model", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "gemini-4-neon"}}},
		{ID: "thinking", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "medium"}, {Value: "high"}}},
	}
	loadedMissing, err := e.GetBot(ctx, bot.ID)
	if err != nil {
		t.Fatal(err)
	}
	if loadedMissing.Front.StateReason != "invalid_settings" || loadedMissing.Front.CanProbe() {
		t.Fatalf("loaded catalog missing saved model must report invalid_settings, got %+v", loadedMissing.Front)
	}

	// Once live catalog includes gemini-3-flash, status transitions to ready.
	liveOpts[0].Choices = append(liveOpts[0].Choices, proxy.ConfigChoice{Value: "gemini-3-flash"})
	loadedReady, err := e.GetBot(ctx, bot.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !loadedReady.Front.Eligible || loadedReady.Front.State != "ready" || loadedReady.Front.StateReason != "" {
		t.Fatalf("loaded catalog containing saved model must report ready, got %+v", loadedReady.Front)
	}
}

func TestFrontSettingsBracketModelIDs(t *testing.T) {
	for _, valid := range []string{
		"opus[1m]",
		"sonnet[1m]",
		"claude-opus-4-6[1m]",
		"anthropic/claude-opus-4-6[1m]",
		"kimi-code/k3.1-pro",
		"gemini-3-flash",
	} {
		if !pa.ValidFrontModel(valid) {
			t.Fatalf("ValidFrontModel(%q) = false, want true", valid)
		}
	}
	for _, invalid := range []string{
		"",
		"../opus[1m]",
		"a/../opus[1m]",
		"opus[1m]\n",
		"opus[1m]\r",
		"opus[1m]\x00",
		"opus[1m] ",
		" opus[1m]",
		"[1m]",
		"opus[]",
		"opus[1m",
		"opus]1m[",
		"opus[[1m]]",
		"opus[1m]/",
		"a//b",
		"-opus[1m]",
		strings.Repeat("a", 129),
	} {
		if pa.ValidFrontModel(invalid) {
			t.Fatalf("ValidFrontModel(%q) = true, want false", invalid)
		}
	}

	ctx := t.Context()
	_, db, events, dir := setupPATestEnv(t)
	if _, err := db.Agents().Create(ctx, storage.Agent{
		ID:         "ag-claude-1m",
		Name:       "Claude1M",
		Executor:   "claude",
		PluginID:   "claude",
		ConfigJSON: `{}`,
		Enabled:    true,
	}); err != nil {
		t.Fatal(err)
	}
	e, err := pa.NewEngine(pa.EngineOptions{
		DB:      db,
		DataDir: dir,
		Bus:     events,
		CatalogOptionsProvider: func(_ context.Context, _, _ string) ([]proxy.ConfigOption, error) {
			return []proxy.ConfigOption{
				{
					ID:           "model",
					Binding:      "turn",
					Control:      "select",
					DefaultValue: "claude-sonnet-4-6",
					Choices: []proxy.ConfigChoice{
						{Value: "claude-sonnet-4-6"},
						{Value: "opus[1m]"},
					},
				},
				{
					ID:      "effort",
					Binding: "turn",
					Control: "select",
					Choices: []proxy.ConfigChoice{{Value: "low"}, {Value: "medium"}, {Value: "high"}, {Value: "max"}},
				},
			}, nil
		},
		FrontCapabilities: func(_ context.Context, _ string) map[string]int {
			return map[string]int{
				proxy.CapToolProfile:              1,
				proxy.CapHostOnlyStrict:           1,
				proxy.CapIntegrationMCPStreamHTTP: 1,
			}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	e.OnFrontOff(func(context.Context, string) error { return nil })

	mux := http.NewServeMux()
	e.RegisterRoutes(mux)

	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("POST", "/api/pa/bots", strings.NewReader(`{
		"name":"Opus1MBot",
		"agentId":"ag-claude-1m",
		"workspaceId":"ws-1",
		"front":{"mode":"ack","model":"opus[1m]","effort":"high"}
	}`)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("saving opus[1m] must succeed with 201, got %d: %s", rec.Code, rec.Body.String())
	}
	var created struct {
		Bot pa.Bot `json:"bot"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created.Bot.Front.Model != "opus[1m]" || created.Bot.Front.Effort != "high" || !created.Bot.Front.Eligible || created.Bot.Front.State != "ready" {
		t.Fatalf("unexpected describeFront for opus[1m]: %+v", created.Bot.Front)
	}

	// Malicious or malformed bracketed model IDs must be rejected with 409.
	for _, bad := range []string{"../opus[1m]", "opus[1m]\n", "opus[]", "opus[1m", "opus[[1m]]"} {
		body, _ := json.Marshal(map[string]any{"front": map[string]any{"model": bad}})
		rec = httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest("PATCH", "/api/pa/bots/"+created.Bot.ID, strings.NewReader(string(body))))
		if rec.Code != http.StatusConflict {
			t.Fatalf("expected 409 for invalid model %q, got %d: %s", bad, rec.Code, rec.Body.String())
		}
	}
}

func TestFrontSettingsPerModelEffortValidation(t *testing.T) {
	ctx := t.Context()
	_, db, events, dir := setupPATestEnv(t)

	for _, ag := range []storage.Agent{
		{ID: "ag-agy-pm", Name: "AgyPM", Executor: "io.gian.antigravity", PluginID: "io.gian.antigravity", ConfigJSON: `{}`, Enabled: true},
		{ID: "ag-claude-pm", Name: "ClaudePM", Executor: "claude", PluginID: "claude", ConfigJSON: `{}`, Enabled: true},
		{ID: "ag-kimi-pm", Name: "KimiPM", Executor: "kimi", PluginID: "kimi", ConfigJSON: `{}`, Enabled: true},
	} {
		if _, err := db.Agents().Create(ctx, ag); err != nil {
			t.Fatal(err)
		}
	}

	e, err := pa.NewEngine(pa.EngineOptions{
		DB:      db,
		DataDir: dir,
		Bus:     events,
		CatalogOptionsProvider: func(_ context.Context, agentID, _ string) ([]proxy.ConfigOption, error) {
			switch agentID {
			case "ag-agy-pm":
				return []proxy.ConfigOption{
					{
						ID:           "model",
						Binding:      "turn",
						Control:      "select",
						DefaultValue: "gemini-4-neon",
						Choices: []proxy.ConfigChoice{
							{Value: "gemini-4-neon"},
							{Value: "gemini-3-flash"},
							{Value: "gemini-no-think"},
						},
					},
					{
						ID:      "thinking",
						Binding: "turn",
						Control: "select",
						Choices: []proxy.ConfigChoice{{Value: "low"}, {Value: "medium"}, {Value: "high"}, {Value: "xhigh"}},
					},
				}, nil
			case "ag-claude-pm":
				return []proxy.ConfigOption{
					{
						ID:           "model",
						Binding:      "turn",
						Control:      "select",
						DefaultValue: "claude-sonnet-4-6",
						Choices:      []proxy.ConfigChoice{{Value: "claude-sonnet-4-6"}, {Value: "opus[1m]"}, {Value: "haiku"}},
					},
					{
						ID:          "effort",
						Binding:     "turn",
						Control:     "select",
						Choices:     []proxy.ConfigChoice{{Value: "low"}, {Value: "medium"}, {Value: "high"}},
						EnabledWhen: []proxy.ConfigCondition{{OptionID: "model", OneOf: []any{"claude-sonnet-4-6", "opus[1m]"}}},
					},
				}, nil
			case "ag-kimi-pm":
				return []proxy.ConfigOption{
					{
						ID:           "model",
						Binding:      "turn",
						Control:      "select",
						DefaultValue: "kimi-k2-thinking",
						Choices:      []proxy.ConfigChoice{{Value: "kimi-k2-thinking"}},
					},
					{
						ID:      "thinking",
						Binding: "turn",
						Control: "select",
						Choices: []proxy.ConfigChoice{{Value: "on"}, {Value: "off"}},
					},
				}, nil
			}
			return nil, nil
		},
		CatalogResolveProvider: func(_ context.Context, agentID, _, model string) ([]proxy.ConfigOption, bool, error) {
			if agentID != "ag-agy-pm" {
				return nil, false, nil
			}
			switch model {
			case "gemini-3-flash":
				return []proxy.ConfigOption{
					{ID: "model", Binding: "turn", Control: "select", DefaultValue: "gemini-3-flash"},
					{ID: "thinking", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "medium"}, {Value: "high"}}},
				}, true, nil
			case "gemini-no-think":
				return []proxy.ConfigOption{
					{ID: "model", Binding: "turn", Control: "select", DefaultValue: "gemini-no-think"},
				}, true, nil
			}
			return nil, false, nil
		},
		FrontCapabilities: func(_ context.Context, agentID string) map[string]int {
			tier := proxy.CapHostOnlyBestEffort
			if agentID == "ag-claude-pm" {
				tier = proxy.CapHostOnlyStrict
			}
			return map[string]int{
				proxy.CapToolProfile:              1,
				tier:                              1,
				proxy.CapIntegrationMCPStreamHTTP: 1,
			}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	e.OnFrontOff(func(context.Context, string) error { return nil })

	mux := http.NewServeMux()
	e.RegisterRoutes(mux)

	req := func(method, path, body string, want int) []byte {
		t.Helper()
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(method, path, strings.NewReader(body)))
		if rec.Code != want {
			t.Fatalf("%s %s %s: got %d (%s), want %d", method, path, body, rec.Code, rec.Body.String(), want)
		}
		return rec.Body.Bytes()
	}

	// 1. Antigravity gemini-3-flash rejects "low", accepts "medium".
	req("POST", "/api/pa/bots", `{"name":"AgyBad","agentId":"ag-agy-pm","workspaceId":"ws-1","front":{"mode":"ack","model":"gemini-3-flash","effort":"low"}}`, http.StatusBadRequest)
	raw := req("POST", "/api/pa/bots", `{"name":"AgyGood","agentId":"ag-agy-pm","workspaceId":"ws-1","front":{"mode":"ack","model":"gemini-3-flash","effort":"medium"}}`, http.StatusCreated)
	var agyBot struct{ Bot pa.Bot }
	_ = json.Unmarshal(raw, &agyBot)
	// Patching effort alone against saved gemini-3-flash must also reject "low".
	req("PATCH", "/api/pa/bots/"+agyBot.Bot.ID, `{"front":{"effort":"low"}}`, http.StatusBadRequest)
	// Non-thinking model rejects any effort, accepts empty effort.
	req("PATCH", "/api/pa/bots/"+agyBot.Bot.ID, `{"front":{"model":"gemini-no-think","effort":"medium"}}`, http.StatusBadRequest)
	req("PATCH", "/api/pa/bots/"+agyBot.Bot.ID, `{"front":{"model":"gemini-no-think","effort":""}}`, http.StatusOK)
	// Direct DB seed of disallowed (gemini-3-flash, low) while live catalog is loaded reports invalid_settings.
	_ = db.Settings().SetRaw(ctx, "pa_front_model:"+agyBot.Bot.ID, "gemini-3-flash")
	_ = db.Settings().SetRaw(ctx, "pa_front_effort:"+agyBot.Bot.ID, "low")
	gotInvalid, err := e.GetBot(ctx, agyBot.Bot.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotInvalid.Front.StateReason != "invalid_settings" || gotInvalid.Front.CanProbe() {
		t.Fatalf("disallowed per-model effort must report invalid_settings, got %+v", gotInvalid.Front)
	}

	// 2. Claude EnabledWhen forbids effort on haiku, allows effort on opus[1m].
	req("POST", "/api/pa/bots", `{"name":"ClaudeBad","agentId":"ag-claude-pm","workspaceId":"ws-1","front":{"mode":"ack","model":"haiku","effort":"low"}}`, http.StatusBadRequest)
	req("POST", "/api/pa/bots", `{"name":"ClaudeGood","agentId":"ag-claude-pm","workspaceId":"ws-1","front":{"mode":"ack","model":"opus[1m]","effort":"high"}}`, http.StatusCreated)

	// 3. Kimi toggle model forbids "high", allows "off".
	req("POST", "/api/pa/bots", `{"name":"KimiBad","agentId":"ag-kimi-pm","workspaceId":"ws-1","front":{"mode":"ack","model":"kimi-k2-thinking","effort":"high"}}`, http.StatusBadRequest)
	req("POST", "/api/pa/bots", `{"name":"KimiGood","agentId":"ag-kimi-pm","workspaceId":"ws-1","front":{"mode":"ack","model":"kimi-k2-thinking","effort":"off"}}`, http.StatusCreated)
}

func TestUpdateBotAgentSwitchClearsStaleFrontSettings(t *testing.T) {
	ctx := t.Context()
	_, db, events, dir := setupPATestEnv(t)

	for _, ag := range []storage.Agent{
		{ID: "ag-sw-claude", Name: "Claude", Executor: "claude", PluginID: "claude", ConfigJSON: `{"models":["opus[1m]"]}`, Enabled: true},
		{ID: "ag-sw-codex", Name: "Codex", Executor: "codex", PluginID: "codex", ConfigJSON: `{"models":["gpt-6.3-astra"]}`, Enabled: true},
		{ID: "ag-sw-agy", Name: "Agy", Executor: "io.gian.antigravity", PluginID: "io.gian.antigravity", ConfigJSON: `{"models":["gemini-3-flash"]}`, Enabled: true},
	} {
		if _, err := db.Agents().Create(ctx, ag); err != nil {
			t.Fatal(err)
		}
	}

	e, err := pa.NewEngine(pa.EngineOptions{
		DB:      db,
		DataDir: dir,
		Bus:     events,
		FrontCapabilities: func(_ context.Context, agentID string) map[string]int {
			tier := proxy.CapHostOnlyBestEffort
			if agentID == "ag-sw-claude" {
				tier = proxy.CapHostOnlyStrict
			}
			return map[string]int{
				proxy.CapToolProfile:              1,
				tier:                              1,
				proxy.CapIntegrationMCPStreamHTTP: 1,
			}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	e.OnFrontOff(func(context.Context, string) error { return nil })

	mux := http.NewServeMux()
	e.RegisterRoutes(mux)

	patch := func(botID, body string) pa.Bot {
		t.Helper()
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest("PATCH", "/api/pa/bots/"+botID, strings.NewReader(body)))
		if rec.Code != http.StatusOK {
			t.Fatalf("PATCH %s: got %d (%s), want 200", body, rec.Code, rec.Body.String())
		}
		var out struct {
			Bot pa.Bot `json:"bot"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		return out.Bot
	}

	bot, err := e.CreateBot(ctx, pa.CreateBotRequest{
		Name:        "SwitchFrontBot",
		AgentID:     "ag-sw-claude",
		WorkspaceID: "ws-1",
		FrontOptions: pa.FrontOptions{
			Front: json.RawMessage(`{"mode":"ack","model":"opus[1m]","effort":"high"}`),
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if bot.Front.Model != "opus[1m]" || bot.Front.Effort != "high" {
		t.Fatalf("unexpected initial front: %+v", bot.Front)
	}

	// Switching agent_id without specifying new front.model/effort must clear stale settings.
	switched := patch(bot.ID, `{"agentId":"ag-sw-codex"}`)
	if switched.AgentID != "ag-sw-codex" || switched.Front.Model != "" || switched.Front.Effort != "" {
		t.Fatalf("stale front model/effort was not cleared on agent switch: %+v", switched.Front)
	}
	if switched.Front.StateReason == "invalid_settings" {
		t.Fatalf("stale settings must not cause invalid_settings after switch: %+v", switched.Front)
	}
	if _, ok, _ := db.Settings().GetRaw(ctx, "pa_front_model:"+bot.ID); ok {
		t.Fatal("pa_front_model key still present in config table after agent switch")
	}
	if _, ok, _ := db.Settings().GetRaw(ctx, "pa_front_effort:"+bot.ID); ok {
		t.Fatal("pa_front_effort key still present in config table after agent switch")
	}
	// Rotating the bot's session to the new agent on the next turn must immediately make S1 ready.
	if _, err := e.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{Text: "rotate"}); err != nil {
		t.Fatalf("rotate session after agent switch: %v", err)
	}
	rotated, err := e.GetBot(ctx, bot.ID)
	if err != nil {
		t.Fatal(err)
	}
	if rotated.Front.Model != "" || rotated.Front.Effort != "" || !rotated.Front.Eligible || rotated.Front.State != "ready" {
		t.Fatalf("bot should be ready with cleared front settings after session rotation: %+v", rotated.Front)
	}

	// Setting model+effort on the current agent and PATCHing the same agentId preserves them.
	saved := patch(bot.ID, `{"front":{"model":"gpt-6.3-astra","effort":"medium"}}`)
	if saved.Front.Model != "gpt-6.3-astra" || saved.Front.Effort != "medium" {
		t.Fatalf("unexpected saved front: %+v", saved.Front)
	}
	sameAgent := patch(bot.ID, `{"agentId":"ag-sw-codex","name":"RenamedBot"}`)
	if sameAgent.Front.Model != "gpt-6.3-astra" || sameAgent.Front.Effort != "medium" {
		t.Fatalf("same-agent PATCH must preserve front model/effort, got %+v", sameAgent.Front)
	}

	// Switching agentId while explicitly setting a new model clears only the omitted effort.
	switchedWithModel := patch(bot.ID, `{"agentId":"ag-sw-agy","front":{"model":"gemini-3-flash"}}`)
	if switchedWithModel.AgentID != "ag-sw-agy" || switchedWithModel.Front.Model != "gemini-3-flash" || switchedWithModel.Front.Effort != "" {
		t.Fatalf("agent switch with explicit model must keep new model and clear stale effort: %+v", switchedWithModel.Front)
	}
}

func TestFrontSettingsSlowCatalogResolveAllowsNonDefaultModelEffortAsUnverified(t *testing.T) {
	ctx := t.Context()
	_, db, events, dir := setupPATestEnv(t)

	if _, err := db.Agents().Create(ctx, storage.Agent{
		ID:         "ag-claude-slow",
		Name:       "ClaudeSlowResolve",
		Executor:   "claude",
		PluginID:   "claude",
		ConfigJSON: `{}`,
		Enabled:    true,
	}); err != nil {
		t.Fatal(err)
	}

	e, err := pa.NewEngine(pa.EngineOptions{
		DB:      db,
		DataDir: dir,
		Bus:     events,
		CatalogOptionsProvider: func(_ context.Context, _, _ string) ([]proxy.ConfigOption, error) {
			// Default model (claude-sonnet-4-6) advertises only low/medium/high,
			// whereas non-default opus[1m] supports xhigh/max.
			return []proxy.ConfigOption{
				{
					ID:           "model",
					Role:         "model",
					Binding:      "turn",
					Control:      "select",
					DefaultValue: "claude-sonnet-4-6",
					Choices: []proxy.ConfigChoice{
						{Value: "claude-sonnet-4-6"},
						{Value: "opus[1m]"},
					},
				},
				{
					ID:      "effort",
					Role:    "effort",
					Binding: "turn",
					Control: "select",
					Choices: []proxy.ConfigChoice{
						{Value: "low"},
						{Value: "medium"},
						{Value: "high"},
					},
				},
			}, nil
		},
		CatalogResolveProvider: func(rCtx context.Context, _, _, model string) ([]proxy.ConfigOption, bool, error) {
			// Simulate a slow catalog.resolve (700ms > 500ms resolve timeout).
			select {
			case <-time.After(700 * time.Millisecond):
				return []proxy.ConfigOption{
					{ID: "model", Role: "model", Binding: "turn", Control: "select", DefaultValue: model},
					{ID: "effort", Role: "effort", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "low"}, {Value: "medium"}, {Value: "high"}, {Value: "xhigh"}}},
				}, true, nil
			case <-rCtx.Done():
				return nil, false, rCtx.Err()
			}
		},
		FrontCapabilities: func(_ context.Context, _ string) map[string]int {
			return map[string]int{
				proxy.CapToolProfile:              1,
				proxy.CapHostOnlyStrict:           1,
				proxy.CapIntegrationMCPStreamHTTP: 1,
				proxy.CapCatalogResolve:           1,
			}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	e.OnFrontOff(func(context.Context, string) error { return nil })

	mux := http.NewServeMux()
	e.RegisterRoutes(mux)

	req := func(method, path, body string, want int) []byte {
		t.Helper()
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(method, path, strings.NewReader(body)))
		if rec.Code != want {
			t.Fatalf("%s %s %s: got %d (%s), want %d", method, path, body, rec.Code, rec.Body.String(), want)
		}
		return rec.Body.Bytes()
	}

	raw := req("POST", "/api/pa/bots", `{"name":"SlowBot","agentId":"ag-claude-slow","workspaceId":"ws-1","front":{"mode":"ack"}}`, http.StatusCreated)
	var created struct{ Bot pa.Bot }
	if err := json.Unmarshal(raw, &created); err != nil {
		t.Fatal(err)
	}
	botPath := "/api/pa/bots/" + created.Bot.ID

	// 1. Default model (or unset model) still strictly validates against the default live catalog -> rejects xhigh with 400.
	req("PATCH", botPath, `{"front":{"model":"","effort":"xhigh"}}`, http.StatusBadRequest)
	req("PATCH", botPath, `{"front":{"model":"claude-sonnet-4-6","effort":"xhigh"}}`, http.StatusBadRequest)

	// 2. Non-default model with syntactically invalid effort is still rejected with 400 even when catalog.resolve times out.
	req("PATCH", botPath, `{"front":{"model":"opus[1m]","effort":"bogus"}}`, http.StatusBadRequest)

	// 3. Non-default model (opus[1m]) with syntactically valid effort (xhigh) when catalog.resolve times out (>500ms)
	//    MUST allow saving (200, not 400) and describeFront MUST report unverified (not invalid_settings).
	patchedRaw := req("PATCH", botPath, `{"front":{"mode":"ack","model":"opus[1m]","effort":"xhigh"}}`, http.StatusOK)
	var patched struct{ Bot pa.Bot }
	if err := json.Unmarshal(patchedRaw, &patched); err != nil {
		t.Fatal(err)
	}
	if patched.Bot.Front.Model != "opus[1m]" || patched.Bot.Front.Effort != "xhigh" {
		t.Fatalf("expected saved opus[1m]+xhigh, got %+v", patched.Bot.Front)
	}
	if patched.Bot.Front.StateReason != "unverified" || patched.Bot.Front.State != "configured" || !patched.Bot.Front.CanProbe() {
		t.Fatalf("expected unverified/configured/CanProbe=true on slow catalog.resolve, got %+v", patched.Bot.Front)
	}

	gotBot, err := e.GetBot(ctx, created.Bot.ID)
	if err != nil {
		t.Fatal(err)
	}
	if gotBot.Front.StateReason != "unverified" || !gotBot.Front.CanProbe() {
		t.Fatalf("describeFront must treat slow-resolved non-default model effort as unverified (not invalid_settings), got %+v", gotBot.Front)
	}
}
