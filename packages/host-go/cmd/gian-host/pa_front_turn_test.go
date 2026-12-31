package main

import (
	"context"
	"errors"
	"reflect"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

func TestBuildFrontTurnConfigAllFourProviders(t *testing.T) {
	tests := []struct {
		name             string
		provider         string
		cfg              pa.FrontSettings
		opts             []proxy.ConfigOption
		resolvedForModel bool
		want             proxy.ConfigMap
	}{
		// --- Explicit model + effort pass-through across all 4 providers ---
		{
			name:     "antigravity_explicit_model_and_high_thinking_no_catalog",
			provider: "io.gian.antigravity",
			cfg:      pa.FrontSettings{Model: "gemini-4-neon", Effort: "high"},
			want:     proxy.ConfigMap{"model": "gemini-4-neon", "thinking": "high"},
		},
		{
			name:     "antigravity_explicit_model_and_xhigh_thinking_live_catalog",
			provider: "io.gian.antigravity",
			cfg:      pa.FrontSettings{Model: "gemini-helium", Effort: "xhigh"},
			opts: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "gemini-helium"}}},
				{ID: "thinking", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "low"}, {Value: "medium"}, {Value: "high"}, {Value: "xhigh"}}},
			},
			want: proxy.ConfigMap{"model": "gemini-helium", "thinking": "xhigh"},
		},
		{
			name:     "claude_explicit_model_and_high_effort",
			provider: "claude",
			cfg:      pa.FrontSettings{Model: "claude-opus-4-6", Effort: "high"},
			opts: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "claude-opus-4-6"}}},
				{ID: "effort", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "low"}, {Value: "medium"}, {Value: "high"}, {Value: "max"}}},
			},
			want: proxy.ConfigMap{"model": "claude-opus-4-6", "effort": "high"},
		},
		{
			name:     "codex_explicit_model_and_xhigh_effort",
			provider: "codex",
			cfg:      pa.FrontSettings{Model: "gpt-6.3-astra", Effort: "xhigh"},
			opts: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "gpt-6.3-astra"}}},
				{ID: "effort", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "low"}, {Value: "medium"}, {Value: "high"}, {Value: "xhigh"}}},
			},
			want: proxy.ConfigMap{"model": "gpt-6.3-astra", "effort": "xhigh"},
		},
		{
			name:     "codex_custom_role_effort_option_id",
			provider: "codex",
			cfg:      pa.FrontSettings{Model: "gpt-6.3-astra", Effort: "medium"},
			opts: []proxy.ConfigOption{
				{ID: "model", Role: "model", Binding: "turn", Control: "select"},
				{ID: "reasoning_effort", Role: "effort", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "low"}, {Value: "medium"}, {Value: "high"}}},
			},
			want: proxy.ConfigMap{"model": "gpt-6.3-astra", "reasoning_effort": "medium"},
		},
		{
			name:     "kimi_explicit_model_and_medium_thinking",
			provider: "kimi",
			cfg:      pa.FrontSettings{Model: "kimi-code/k3.1-pro", Effort: "medium"},
			opts: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "kimi-code/k3.1-pro"}}},
				{ID: "thinking", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "off"}, {Value: "low"}, {Value: "medium"}, {Value: "high"}}},
			},
			want: proxy.ConfigMap{"model": "kimi-code/k3.1-pro", "thinking": "medium"},
		},
		{
			name:     "kimi_explicit_on_thinking_toggle",
			provider: "kimi",
			cfg:      pa.FrontSettings{Model: "kimi-k2-thinking", Effort: "on"},
			opts: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "kimi-k2-thinking"}}},
				{ID: "thinking", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "on"}, {Value: "off"}}},
			},
			want: proxy.ConfigMap{"model": "kimi-k2-thinking", "thinking": "on"},
		},

		// --- Owner Option A defaults: unset model omitted, unset effort defaults to fast low tier ---
		{
			name:     "option_a_antigravity_unset_model_and_effort_no_catalog",
			provider: "io.gian.antigravity",
			cfg:      pa.FrontSettings{},
			want:     proxy.ConfigMap{"thinking": "low"},
		},
		{
			name:     "option_a_claude_unset_model_and_effort_no_catalog",
			provider: "claude",
			cfg:      pa.FrontSettings{},
			want:     proxy.ConfigMap{"effort": "low"},
		},
		{
			name:     "option_a_codex_unset_model_and_effort_no_catalog",
			provider: "codex",
			cfg:      pa.FrontSettings{},
			want:     proxy.ConfigMap{"effort": "low"},
		},
		{
			name:     "option_a_kimi_unset_model_and_effort_no_catalog",
			provider: "kimi",
			cfg:      pa.FrontSettings{},
			want:     proxy.ConfigMap{"thinking": "low"},
		},
		{
			name:     "option_a_kimi_toggle_only_maps_to_off",
			provider: "kimi",
			cfg:      pa.FrontSettings{},
			opts: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "kimi-k2-thinking"}}},
				{ID: "thinking", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "on"}, {Value: "off"}}},
			},
			want: proxy.ConfigMap{"thinking": "off"},
		},
		{
			name:     "option_a_kimi_always_thinking_toggle_maps_to_on",
			provider: "kimi",
			cfg:      pa.FrontSettings{},
			opts: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "kimi-always"}}},
				{ID: "thinking", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "on"}}},
			},
			want: proxy.ConfigMap{"thinking": "on"},
		},
		{
			name:     "option_a_kimi_effort_tiers_prefers_low",
			provider: "kimi",
			cfg:      pa.FrontSettings{Model: "kimi-code/k3.1-pro"},
			opts: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "kimi-code/k3.1-pro"}}},
				{ID: "thinking", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "off"}, {Value: "low"}, {Value: "medium"}, {Value: "high"}}},
			},
			want: proxy.ConfigMap{"model": "kimi-code/k3.1-pro", "thinking": "low"},
		},
		{
			name:     "option_a_codex_minimal_when_low_not_advertised",
			provider: "codex",
			cfg:      pa.FrontSettings{},
			opts: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "gpt-6.3-astra"}}},
				{ID: "effort", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "minimal"}, {Value: "medium"}, {Value: "high"}}},
			},
			want: proxy.ConfigMap{"effort": "minimal"},
		},
		{
			name:     "option_a_antigravity_medium_when_low_not_advertised",
			provider: "io.gian.antigravity",
			cfg:      pa.FrontSettings{Model: "gemini-4-neon"},
			opts: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "gemini-4-neon"}}},
				{ID: "thinking", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "medium"}, {Value: "high"}}},
			},
			want: proxy.ConfigMap{"model": "gemini-4-neon", "thinking": "medium"},
		},

		// --- Edge cases preventing proxy validation rejections under Option A ---
		{
			name:     "option_a_claude_omits_default_effort_when_disabled_for_haiku",
			provider: "claude",
			cfg:      pa.FrontSettings{Model: "haiku"},
			opts: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select", DefaultValue: "claude-sonnet-4-6", Choices: []proxy.ConfigChoice{{Value: "claude-sonnet-4-6"}, {Value: "haiku"}}},
				{
					ID:          "effort",
					Binding:     "turn",
					Control:     "select",
					Choices:     []proxy.ConfigChoice{{Value: "low"}, {Value: "medium"}, {Value: "high"}},
					EnabledWhen: []proxy.ConfigCondition{{OptionID: "model", OneOf: []any{"claude-sonnet-4-6"}}},
				},
			},
			want: proxy.ConfigMap{"model": "haiku"},
		},
		{
			name:     "option_a_antigravity_native_variant_suffix_omits_conflicting_thinking",
			provider: "io.gian.antigravity",
			cfg:      pa.FrontSettings{Model: "gemini-3-pro-high"},
			want:     proxy.ConfigMap{"model": "gemini-3-pro-high"},
		},
		{
			name:     "option_a_omits_default_effort_when_live_catalog_has_no_effort_option",
			provider: "kimi",
			cfg:      pa.FrontSettings{Model: "kimi-k2-turbo"},
			opts: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select", DefaultValue: "kimi-k2-turbo", Choices: []proxy.ConfigChoice{{Value: "kimi-k2-turbo"}}},
			},
			want: proxy.ConfigMap{"model": "kimi-k2-turbo"},
		},
		{
			name:     "explicit_effort_preserved_even_if_live_catalog_omits_effort_option",
			provider: "kimi",
			cfg:      pa.FrontSettings{Model: "kimi-code/k3.1-pro", Effort: "high"},
			opts: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select", DefaultValue: "kimi-k2-turbo", Choices: []proxy.ConfigChoice{{Value: "kimi-k2-turbo"}, {Value: "kimi-code/k3.1-pro"}}},
			},
			want: proxy.ConfigMap{"model": "kimi-code/k3.1-pro", "thinking": "high"},
		},
		{
			name:     "claude_opus_1m_brackets_explicit_passthrough",
			provider: "claude",
			cfg:      pa.FrontSettings{Model: "opus[1m]", Effort: "high"},
			opts: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "opus[1m]"}}},
				{ID: "effort", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "low"}, {Value: "medium"}, {Value: "high"}, {Value: "max"}}},
			},
			want: proxy.ConfigMap{"model": "opus[1m]", "effort": "high"},
		},
		{
			name:             "resolved_model_empty_effort_choices_omits_thinking",
			provider:         "io.gian.antigravity",
			cfg:              pa.FrontSettings{Model: "gemini-no-think"},
			resolvedForModel: true,
			opts: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "gemini-no-think"}}},
				{ID: "thinking", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{}},
			},
			want: proxy.ConfigMap{"model": "gemini-no-think"},
		},
		{
			name:             "resolved_model_zero_options_omits_thinking",
			provider:         "io.gian.antigravity",
			cfg:              pa.FrontSettings{Model: "gemini-plain"},
			resolvedForModel: true,
			opts:             nil,
			want:             proxy.ConfigMap{"model": "gemini-plain"},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := buildFrontTurnConfig(tc.provider, tc.cfg, tc.opts, tc.resolvedForModel)
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("buildFrontTurnConfig(%q, %+v) = %#v, want %#v", tc.provider, tc.cfg, got, tc.want)
			}
		})
	}
}

type stubFrontCatalogClient struct {
	caps          map[string]bool
	catalogList   func(ctx context.Context) (proxy.CatalogResult, error)
	catalogRes    func(ctx context.Context, params proxy.CatalogResolveParams) (proxy.CatalogResolveResult, error)
	resolveCalls  atomic.Int32
	listCalls     atomic.Int32
	lastResParams proxy.CatalogResolveParams
}

func (s *stubFrontCatalogClient) HasCapability(cap string) bool {
	return s.caps[cap]
}

func (s *stubFrontCatalogClient) CatalogList(ctx context.Context) (proxy.CatalogResult, error) {
	s.listCalls.Add(1)
	if s.catalogList == nil {
		return proxy.CatalogResult{}, errors.New("not implemented")
	}
	return s.catalogList(ctx)
}

func (s *stubFrontCatalogClient) CatalogResolve(ctx context.Context, params proxy.CatalogResolveParams) (proxy.CatalogResolveResult, error) {
	s.resolveCalls.Add(1)
	s.lastResParams = params
	if s.catalogRes == nil {
		return proxy.CatalogResolveResult{}, errors.New("not implemented")
	}
	return s.catalogRes(ctx, params)
}

type stubFrontSessionCatalog struct {
	listFn    func(ctx context.Context, agentID, executor string) ([]proxy.ConfigOption, error)
	resolveFn func(ctx context.Context, agentID, executor, model string) ([]proxy.ConfigOption, bool, error)
}

func (s *stubFrontSessionCatalog) CatalogConfigOptionsForAgent(ctx context.Context, agentID, executor string) ([]proxy.ConfigOption, error) {
	if s.listFn == nil {
		return nil, nil
	}
	return s.listFn(ctx, agentID, executor)
}

func (s *stubFrontSessionCatalog) ResolveCatalogOptionsForAgent(ctx context.Context, agentID, executor, model string) ([]proxy.ConfigOption, bool, error) {
	if s.resolveFn == nil {
		return nil, false, nil
	}
	return s.resolveFn(ctx, agentID, executor, model)
}

func TestResolveFrontTurnOptionsSelectedModelCatalogResolve(t *testing.T) {
	t.Run("antigravity_gemini_3_flash_resolves_medium_not_default_low", func(t *testing.T) {
		client := &stubFrontCatalogClient{
			caps: map[string]bool{proxy.CapCatalogResolve: true},
			catalogRes: func(_ context.Context, params proxy.CatalogResolveParams) (proxy.CatalogResolveResult, error) {
				if params.CatalogRevision != "rev-agy-1" || params.SessionID != "sid-1" || params.StreamID != "stream-1" {
					t.Fatalf("unexpected catalog.resolve params: %+v", params)
				}
				if params.TurnConfig["model"] != "gemini-3-flash" {
					t.Fatalf("expected turnConfig.model=gemini-3-flash, got %+v", params.TurnConfig)
				}
				return proxy.CatalogResolveResult{
					CatalogResult: proxy.CatalogResult{
						CatalogRevision: "rev-agy-1",
						ConfigOptions: []proxy.ConfigOption{
							{ID: "model", Binding: "turn", Control: "select", DefaultValue: "gemini-3-flash"},
							{ID: "thinking", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "medium"}, {Value: "high"}}},
						},
					},
				}, nil
			},
		}
		sess := proxy.WireSession{
			ID:                 "sid-1",
			StreamID:           "stream-1",
			TurnConfigRevision: "rev-agy-1",
			// Default model options advertise "low", which gemini-3-flash rejects.
			TurnConfigOptions: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select", DefaultValue: "gemini-4-neon"},
				{ID: "thinking", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "low"}, {Value: "medium"}, {Value: "high"}}},
			},
		}
		cfg := pa.FrontSettings{AgentID: "ag-agy", Provider: "io.gian.antigravity", Model: "gemini-3-flash"}
		opts, resolved := resolveFrontTurnOptions(t.Context(), client, cfg, sess, nil)
		if !resolved || client.resolveCalls.Load() != 1 {
			t.Fatalf("expected resolved=true with 1 catalog.resolve call, got resolved=%t calls=%d", resolved, client.resolveCalls.Load())
		}
		got := buildFrontTurnConfig(cfg.Provider, cfg, opts, resolved)
		want := proxy.ConfigMap{"model": "gemini-3-flash", "thinking": "medium"}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("got %#v, want %#v", got, want)
		}
	})

	t.Run("kimi_toggle_model_resolves_off_via_catalog_list_and_resolve", func(t *testing.T) {
		client := &stubFrontCatalogClient{
			caps: map[string]bool{proxy.CapCatalogResolve: true},
			catalogList: func(_ context.Context) (proxy.CatalogResult, error) {
				return proxy.CatalogResult{
					CatalogRevision: "rev-kimi-1",
					ConfigOptions: []proxy.ConfigOption{
						{ID: "model", Binding: "turn", Control: "select", DefaultValue: "kimi-code/k3.1-pro"},
						{ID: "thinking", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "low"}, {Value: "medium"}, {Value: "high"}}},
					},
				}, nil
			},
			catalogRes: func(_ context.Context, params proxy.CatalogResolveParams) (proxy.CatalogResolveResult, error) {
				if params.CatalogRevision != "rev-kimi-1" || params.SessionID != "" || params.StreamID != "" {
					t.Fatalf("expected sessionless catalog.resolve with rev-kimi-1, got %+v", params)
				}
				return proxy.CatalogResolveResult{
					CatalogResult: proxy.CatalogResult{
						CatalogRevision: "rev-kimi-1",
						ConfigOptions: []proxy.ConfigOption{
							{ID: "model", Binding: "turn", Control: "select", DefaultValue: "kimi-k2-thinking"},
							{ID: "thinking", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "on"}, {Value: "off"}}},
						},
					},
				}, nil
			},
		}
		cfg := pa.FrontSettings{AgentID: "ag-kimi", Provider: "kimi", Model: "kimi-k2-thinking"}
		opts, resolved := resolveFrontTurnOptions(t.Context(), client, cfg, proxy.WireSession{ID: "sid-k", StreamID: "s-k"}, nil)
		if !resolved || client.listCalls.Load() != 1 || client.resolveCalls.Load() != 1 {
			t.Fatalf("expected list+resolve, got resolved=%t list=%d resolve=%d", resolved, client.listCalls.Load(), client.resolveCalls.Load())
		}
		got := buildFrontTurnConfig(cfg.Provider, cfg, opts, resolved)
		want := proxy.ConfigMap{"model": "kimi-k2-thinking", "thinking": "off"}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("got %#v, want %#v", got, want)
		}
	})

	t.Run("selected_model_without_thinking_option_omits_key", func(t *testing.T) {
		client := &stubFrontCatalogClient{
			caps: map[string]bool{proxy.CapCatalogResolve: true},
			catalogRes: func(_ context.Context, _ proxy.CatalogResolveParams) (proxy.CatalogResolveResult, error) {
				return proxy.CatalogResolveResult{
					CatalogResult: proxy.CatalogResult{
						CatalogRevision: "rev-1",
						ConfigOptions: []proxy.ConfigOption{
							{ID: "model", Binding: "turn", Control: "select", DefaultValue: "gemini-non-thinking"},
						},
					},
				}, nil
			},
		}
		sess := proxy.WireSession{
			ID:                 "sid-2",
			StreamID:           "stream-2",
			TurnConfigRevision: "rev-1",
			TurnConfigOptions: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select", DefaultValue: "gemini-4-neon"},
				{ID: "thinking", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "low"}, {Value: "medium"}}},
			},
		}
		cfg := pa.FrontSettings{AgentID: "ag-agy", Provider: "io.gian.antigravity", Model: "gemini-non-thinking"}
		opts, resolved := resolveFrontTurnOptions(t.Context(), client, cfg, sess, nil)
		got := buildFrontTurnConfig(cfg.Provider, cfg, opts, resolved)
		want := proxy.ConfigMap{"model": "gemini-non-thinking"}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("expected thinking omitted, got %#v want %#v", got, want)
		}
	})

	t.Run("codex_skips_catalog_resolve", func(t *testing.T) {
		client := &stubFrontCatalogClient{
			caps: map[string]bool{proxy.CapCatalogResolve: true},
			catalogRes: func(_ context.Context, _ proxy.CatalogResolveParams) (proxy.CatalogResolveResult, error) {
				t.Fatal("catalog.resolve must be skipped for codex")
				return proxy.CatalogResolveResult{}, nil
			},
		}
		sess := proxy.WireSession{
			ID:                 "sid-c",
			StreamID:           "stream-c",
			TurnConfigRevision: "rev-c",
			TurnConfigOptions: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select"},
				{ID: "effort", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "minimal"}, {Value: "low"}, {Value: "high"}}},
			},
		}
		cfg := pa.FrontSettings{AgentID: "ag-codex", Provider: "codex", Model: "gpt-6.3-astra"}
		opts, resolved := resolveFrontTurnOptions(t.Context(), client, cfg, sess, nil)
		if resolved || client.resolveCalls.Load() != 0 {
			t.Fatalf("codex must skip catalog.resolve: resolved=%t calls=%d", resolved, client.resolveCalls.Load())
		}
		got := buildFrontTurnConfig(cfg.Provider, cfg, opts, resolved)
		want := proxy.ConfigMap{"model": "gpt-6.3-astra", "effort": "low"}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("got %#v, want %#v", got, want)
		}
	})

	t.Run("catalog_resolve_timeout_falls_back_gracefully", func(t *testing.T) {
		client := &stubFrontCatalogClient{
			caps: map[string]bool{proxy.CapCatalogResolve: true},
			catalogRes: func(ctx context.Context, _ proxy.CatalogResolveParams) (proxy.CatalogResolveResult, error) {
				<-ctx.Done()
				return proxy.CatalogResolveResult{}, ctx.Err()
			},
		}
		sess := proxy.WireSession{
			ID:                 "sid-t",
			StreamID:           "stream-t",
			TurnConfigRevision: "rev-t",
			TurnConfigOptions: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select", DefaultValue: "gemini-4-neon"},
				{ID: "thinking", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "medium"}, {Value: "high"}}},
			},
		}
		cfg := pa.FrontSettings{AgentID: "ag-agy", Provider: "io.gian.antigravity", Model: "gemini-3-flash"}
		start := time.Now()
		opts, resolved := resolveFrontTurnOptions(t.Context(), client, cfg, sess, nil)
		elapsed := time.Since(start)
		if resolved {
			t.Fatal("expected resolved=false after timeout")
		}
		if elapsed > 1200*time.Millisecond {
			t.Fatalf("expected bounded ~500ms timeout, took %v", elapsed)
		}
		got := buildFrontTurnConfig(cfg.Provider, cfg, opts, resolved)
		want := proxy.ConfigMap{"model": "gemini-3-flash", "thinking": "medium"}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("fallback config = %#v, want %#v", got, want)
		}
	})

	t.Run("client_resolve_error_falls_back_to_session_manager", func(t *testing.T) {
		client := &stubFrontCatalogClient{
			caps: map[string]bool{proxy.CapCatalogResolve: true},
			catalogRes: func(_ context.Context, _ proxy.CatalogResolveParams) (proxy.CatalogResolveResult, error) {
				return proxy.CatalogResolveResult{}, errors.New("cold catalog busy")
			},
		}
		sessions := &stubFrontSessionCatalog{
			resolveFn: func(_ context.Context, agentID, executor, model string) ([]proxy.ConfigOption, bool, error) {
				if agentID != "ag-agy" || model != "gemini-3-flash" {
					t.Fatalf("unexpected fallback args: agent=%s exec=%s model=%s", agentID, executor, model)
				}
				return []proxy.ConfigOption{
					{ID: "model", Binding: "turn", Control: "select", DefaultValue: "gemini-3-flash"},
					{ID: "thinking", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "medium"}, {Value: "high"}}},
				}, true, nil
			},
		}
		sess := proxy.WireSession{ID: "sid-f", StreamID: "stream-f", TurnConfigRevision: "rev-f"}
		cfg := pa.FrontSettings{AgentID: "ag-agy", Provider: "io.gian.antigravity", Model: "gemini-3-flash"}
		opts, resolved := resolveFrontTurnOptions(t.Context(), client, cfg, sess, sessions)
		if !resolved {
			t.Fatal("expected resolved=true from session manager fallback")
		}
		got := buildFrontTurnConfig(cfg.Provider, cfg, opts, resolved)
		want := proxy.ConfigMap{"model": "gemini-3-flash", "thinking": "medium"}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("got %#v, want %#v", got, want)
		}
	})
}
