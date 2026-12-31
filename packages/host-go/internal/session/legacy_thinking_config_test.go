package session

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/catalog"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

func TestResolveLegacyThinkingOptionID(t *testing.T) {
	choices := []proxy.ConfigChoice{
		{Value: "low", DisplayName: "Low"},
		{Value: "medium", DisplayName: "Medium"},
		{Value: "high", DisplayName: "High"},
	}
	tests := []struct {
		name   string
		opts   []proxy.ConfigOption
		val    string
		wantID string
		wantOK bool
	}{
		{
			name:   "empty_options_fallback_to_effort",
			opts:   nil,
			val:    "high",
			wantID: "effort",
			wantOK: true,
		},
		{
			name: "antigravity_and_kimi_thinking_id",
			opts: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select"},
				{ID: "thinking", Binding: "turn", Control: "select", Choices: choices},
			},
			val:    "high",
			wantID: "thinking",
			wantOK: true,
		},
		{
			name: "grok_reasoning_effort_id",
			opts: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select"},
				{ID: "reasoning_effort", Binding: "turn", Control: "select", Choices: choices},
			},
			val:    "medium",
			wantID: "reasoning_effort",
			wantOK: true,
		},
		{
			name: "codex_claude_dsh_effort_id",
			opts: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select"},
				{ID: "effort", Binding: "turn", Control: "select", Choices: choices},
			},
			val:    "low",
			wantID: "effort",
			wantOK: true,
		},
		{
			name: "semantic_role_metadata_takes_precedence",
			opts: []proxy.ConfigOption{
				{ID: "effort", Binding: "turn", Control: "select", Choices: choices},
				{ID: "reasoning_depth", Binding: "turn", Role: "thinking", Control: "select", Choices: choices},
			},
			val:    "high",
			wantID: "reasoning_depth",
			wantOK: true,
		},
		{
			name: "claude_opus_xhigh_preserved_when_default_model_choices_omit_it",
			opts: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select"},
				{ID: "effort", Binding: "turn", Control: "select", Choices: choices},
			},
			val:    "xhigh",
			wantID: "effort",
			wantOK: true,
		},
		{
			name: "kimi_thinking_preserved_when_default_model_choices_omit_it",
			opts: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select"},
				{ID: "thinking", Binding: "turn", Control: "select", Choices: choices},
			},
			val:    "ultra",
			wantID: "thinking",
			wantOK: true,
		},
		{
			name: "blank_value_is_rejected",
			opts: []proxy.ConfigOption{
				{ID: "thinking", Binding: "turn", Control: "select", Choices: choices},
			},
			val:    "   ",
			wantID: "",
			wantOK: false,
		},
		{
			name: "control_char_value_is_rejected",
			opts: []proxy.ConfigOption{
				{ID: "effort", Binding: "turn", Control: "select", Choices: choices},
			},
			val:    "xhigh\n",
			wantID: "",
			wantOK: false,
		},
		{
			name: "non_empty_options_without_thinking_option",
			opts: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select"},
			},
			val:    "high",
			wantID: "",
			wantOK: false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			gotID, gotOK := resolveLegacyThinkingOptionID(tc.opts, tc.val)
			if gotID != tc.wantID || gotOK != tc.wantOK {
				t.Fatalf("resolveLegacyThinkingOptionID(%v, %q) = (%q, %v), want (%q, %v)",
					tc.opts, tc.val, gotID, gotOK, tc.wantID, tc.wantOK)
			}
		})
	}
}

func TestResolveLegacyThinkingOptionIDForModel(t *testing.T) {
	defaultChoices := []proxy.ConfigChoice{
		{Value: "low", DisplayName: "Low"},
		{Value: "medium", DisplayName: "Medium"},
		{Value: "high", DisplayName: "High"},
	}
	opusChoices := []proxy.ConfigChoice{
		{Value: "low", DisplayName: "Low"},
		{Value: "medium", DisplayName: "Medium"},
		{Value: "high", DisplayName: "High"},
		{Value: "xhigh", DisplayName: "Extra High"},
	}

	tests := []struct {
		name          string
		opts          []proxy.ConfigOption
		selectedModel string
		val           string
		wantID        string
		wantOK        bool
	}{
		{
			name: "prefers_model_matching_option_when_multiple_thinking_options_exist",
			opts: []proxy.ConfigOption{
				{
					ID:          "thinking",
					Role:        "thinking",
					Binding:     "turn",
					Control:     "select",
					Choices:     []proxy.ConfigChoice{{Value: "on", DisplayName: "On"}, {Value: "off", DisplayName: "Off"}},
					EnabledWhen: []proxy.ConfigCondition{{OptionID: "model", OneOf: []any{"kimi-default"}}},
				},
				{
					ID:          "reasoning_effort",
					Role:        "effort",
					Binding:     "turn",
					Control:     "select",
					Choices:     opusChoices,
					EnabledWhen: []proxy.ConfigCondition{{OptionID: "model", OneOf: []any{"kimi-pro"}}},
				},
			},
			selectedModel: "kimi-pro",
			val:           "xhigh",
			wantID:        "reasoning_effort",
			wantOK:        true,
		},
		{
			name: "preserves_explicit_value_when_only_default_model_choices_are_advertised",
			opts: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select"},
				{
					ID:          "effort",
					Binding:     "turn",
					Control:     "select",
					Choices:     defaultChoices,
					EnabledWhen: []proxy.ConfigCondition{{OptionID: "model", OneOf: []any{"claude-sonnet-4-6"}}},
				},
			},
			selectedModel: "claude-opus-4-6",
			val:           "xhigh",
			wantID:        "effort",
			wantOK:        true,
		},
		{
			name: "returns_false_when_no_thinking_option_is_advertised",
			opts: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select"},
				{ID: "approval_mode", Binding: "turn", Control: "select"},
			},
			selectedModel: "claude-opus-4-6",
			val:           "xhigh",
			wantID:        "",
			wantOK:        false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			gotID, gotOK := resolveLegacyThinkingOptionIDForModel(tc.opts, tc.selectedModel, tc.val)
			if gotID != tc.wantID || gotOK != tc.wantOK {
				t.Fatalf("resolveLegacyThinkingOptionIDForModel(%v, %q, %q) = (%q, %v), want (%q, %v)",
					tc.opts, tc.selectedModel, tc.val, gotID, gotOK, tc.wantID, tc.wantOK)
			}
		})
	}
}

func TestDispatchLegacyThinkingEffortMappingAndPrecedence(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")

	choices := []proxy.ConfigChoice{
		{Value: "low", DisplayName: "Low"},
		{Value: "medium", DisplayName: "Medium"},
		{Value: "high", DisplayName: "High"},
	}

	cases := []struct {
		name           string
		thinkingEffort string
		advertisedOpts []proxy.ConfigOption
		turnConfig     map[string]any
		wantConfig     map[string]any
	}{
		{
			name:           "agy_kimi_zcode_routes_to_thinking",
			thinkingEffort: "high",
			advertisedOpts: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select"},
				{ID: "thinking", Binding: "turn", Control: "select", Choices: choices},
			},
			wantConfig: map[string]any{"thinking": "high"},
		},
		{
			name:           "grok_routes_to_reasoning_effort",
			thinkingEffort: "medium",
			advertisedOpts: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select"},
				{ID: "reasoning_effort", Binding: "turn", Control: "select", Choices: choices},
			},
			wantConfig: map[string]any{"reasoning_effort": "medium"},
		},
		{
			name:           "codex_cc_dsh_routes_to_effort",
			thinkingEffort: "low",
			advertisedOpts: []proxy.ConfigOption{
				{ID: "model", Binding: "turn", Control: "select"},
				{ID: "effort", Binding: "turn", Control: "select", Choices: choices},
			},
			wantConfig: map[string]any{"effort": "low"},
		},
		{
			name:           "codex_effort_missing_from_choices",
			thinkingEffort: "ultra",
			advertisedOpts: []proxy.ConfigOption{{ID: "effort", Binding: "turn", Control: "select", Choices: choices}},
			wantConfig:     map[string]any{"effort": "ultra"},
		},
		{
			name:           "codex_effort_missing_from_catalog",
			thinkingEffort: "Future-Tier.v2",
			advertisedOpts: []proxy.ConfigOption{{ID: "model", Binding: "turn", Control: "select"}},
			wantConfig:     map[string]any{"effort": "Future-Tier.v2"},
		},
		{
			name:           "explicit_codex_effort_wins_over_unlisted_session_effort",
			thinkingEffort: "max",
			advertisedOpts: []proxy.ConfigOption{{ID: "effort", Binding: "turn", Control: "select", Choices: choices}},
			turnConfig:     map[string]any{"effort": "none"},
			wantConfig:     map[string]any{"effort": "none"},
		},
		{
			name:           "explicit_thinking_wins_over_legacy_effort",
			thinkingEffort: "low",
			advertisedOpts: []proxy.ConfigOption{
				{ID: "thinking", Binding: "turn", Control: "select", Choices: choices},
			},
			turnConfig: map[string]any{"thinking": "high"},
			wantConfig: map[string]any{"thinking": "high"},
		},
		{
			name:           "explicit_effort_wins_without_adding_legacy_thinking",
			thinkingEffort: "low",
			advertisedOpts: []proxy.ConfigOption{
				{ID: "thinking", Binding: "turn", Control: "select", Choices: choices},
			},
			turnConfig: map[string]any{"effort": "high"},
			wantConfig: map[string]any{"effort": "high"},
		},
		{
			name:           "explicit_reasoning_effort_wins_without_adding_legacy_effort",
			thinkingEffort: "low",
			advertisedOpts: []proxy.ConfigOption{
				{ID: "effort", Binding: "turn", Control: "select", Choices: choices},
			},
			turnConfig: map[string]any{"reasoning_effort": "high"},
			wantConfig: map[string]any{"reasoning_effort": "high"},
		},
		{
			name:           "empty_options_fallback_to_effort",
			thinkingEffort: "high",
			advertisedOpts: nil,
			wantConfig:     map[string]any{"effort": "high"},
		},
		{
			name:           "empty_options_explicit_thinking_prevents_effort_injection",
			thinkingEffort: "low",
			advertisedOpts: nil,
			turnConfig:     map[string]any{"thinking": "high"},
			wantConfig:     map[string]any{"thinking": "high"},
		},
		{
			name:           "blank_explicit_thinking_falls_back_to_legacy",
			thinkingEffort: "high",
			advertisedOpts: []proxy.ConfigOption{
				{ID: "thinking", Binding: "turn", Control: "select", Choices: choices},
			},
			turnConfig: map[string]any{"thinking": "   "},
			wantConfig: map[string]any{"thinking": "high"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			effort := tc.thinkingEffort
			sess, err := mgr.CreateSession(ctx, CreateSessionInput{
				Executor:       "codex",
				ThinkingEffort: &effort,
			})
			if err != nil {
				t.Fatalf("CreateSession: %v", err)
			}

			mgr.liveMu.Lock()
			ls := mgr.live[sess.ID]
			if ls == nil {
				mgr.liveMu.Unlock()
				t.Fatalf("expected live session for %s", sess.ID)
			}
			ls.turnConfigOptions = append([]proxy.ConfigOption(nil), tc.advertisedOpts...)
			mgr.liveMu.Unlock()

			if _, err := mgr.SendMessage(ctx, SendMessageInput{
				SessionID:  sess.ID,
				Text:       "hello",
				TurnConfig: tc.turnConfig,
			}); err != nil {
				t.Fatalf("SendMessage: %v", err)
			}

			var configJSON string
			if err := db.Reader().QueryRowContext(ctx,
				`SELECT config_json FROM turns WHERE session_id = ? AND turn_number = 1`,
				sess.ID,
			).Scan(&configJSON); err != nil {
				t.Fatalf("query turn config_json: %v", err)
			}

			var got map[string]any
			if err := json.Unmarshal([]byte(configJSON), &got); err != nil {
				t.Fatalf("unmarshal config_json %q: %v", configJSON, err)
			}
			// Ignore host-injected metadata if present; inspect thinking/effort keys.
			filtered := map[string]any{}
			for k, v := range got {
				if k == "quiet_completion" || k == "turn_origin" || k == "internal_event_kind" {
					continue
				}
				filtered[k] = v
			}
			if !reflect.DeepEqual(filtered, tc.wantConfig) {
				t.Fatalf("turn config = %v, want %v (raw=%s)", filtered, tc.wantConfig, configJSON)
			}

			waitUntil(t, 3*time.Second, func() bool {
				current, getErr := mgr.GetSession(ctx, sess.ID)
				return getErr == nil && current.Status == "done"
			}, "turn completion")
		})
	}
}

func newMultiExecutorThinkingTestEnv(t *testing.T) (*Manager, *sqlite.DB) {
	t.Helper()
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "gian.db")})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	b := bus.New()
	hub := ws.NewHub(ws.HubOptions{})
	sup := proxy.NewSupervisor()
	catMgr := catalog.NewManager(catalog.ManagerOptions{DataDir: dataDir})

	spawner := func(_ context.Context, sess storage.Session, workspacePath string) (proxy.SpawnSpec, error) {
		return proxy.SpawnSpec{
			Command: os.Args[0],
			Args:    []string{"-test.run=^TestSessionProxyHelperProcess$"},
			WorkDir: workspacePath,
			EnvOptions: proxy.ProxyEnvOptions{
				PluginID:      sess.Executor,
				PluginDataDir: dataDir,
				UserHome:      dataDir,
				ExtraOverrides: map[string]string{
					"GIAN_TEST_SESSION_PROXY":   "1",
					"GIAN_TEST_PROXY_PLUGIN_ID": sess.Executor,
				},
			},
		}, nil
	}

	mgr, err := NewManager(ctx, ManagerOptions{
		DB:           db,
		Bus:          b,
		WSHub:        hub,
		Supervisor:   sup,
		Catalog:      catMgr,
		ProxySpawner: spawner,
		DataDir:      dataDir,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })
	return mgr, db
}

func TestDispatchNonDefaultModelThinkingEffortPreservation(t *testing.T) {
	ctx := context.Background()
	mgr, db := newMultiExecutorThinkingTestEnv(t)

	claudeDefaultEffortChoices := []proxy.ConfigChoice{
		{Value: "low", DisplayName: "Low"},
		{Value: "medium", DisplayName: "Medium"},
		{Value: "high", DisplayName: "High"},
	}
	kimiDefaultThinkingChoices := []proxy.ConfigChoice{
		{Value: "on", DisplayName: "On"},
		{Value: "off", DisplayName: "Off"},
	}

	cases := []struct {
		name           string
		executor       string
		sessionType    string
		model          string
		thinkingEffort string
		advertisedOpts []proxy.ConfigOption
		turnConfig     map[string]any
		wantConfig     map[string]any
	}{
		{
			name:           "claude_opus_xhigh_preserved_when_default_model_advertises_low_medium_high",
			executor:       "claude",
			model:          "claude-opus-4-6",
			thinkingEffort: "xhigh",
			advertisedOpts: []proxy.ConfigOption{
				{
					ID:           "model",
					Binding:      "turn",
					Control:      "select",
					DefaultValue: "claude-sonnet-4-6",
					Choices: []proxy.ConfigChoice{
						{Value: "claude-sonnet-4-6", DisplayName: "Sonnet"},
						{Value: "claude-opus-4-6", DisplayName: "Opus"},
					},
				},
				{
					ID:           "effort",
					Binding:      "turn",
					Control:      "select",
					DefaultValue: "medium",
					Choices:      claudeDefaultEffortChoices,
				},
			},
			wantConfig: map[string]any{
				"model":           "claude-opus-4-6",
				"effort":          "xhigh",
				"permission_mode": "default",
			},
		},
		{
			name:           "kimi_non_default_model_explicit_thinking_preserved",
			executor:       "kimi",
			model:          "kimi-k2-thinking",
			thinkingEffort: "high",
			advertisedOpts: []proxy.ConfigOption{
				{
					ID:           "model",
					Binding:      "turn",
					Control:      "select",
					DefaultValue: "kimi-k2-default",
					Choices: []proxy.ConfigChoice{
						{Value: "kimi-k2-default", DisplayName: "Kimi Default"},
						{Value: "kimi-k2-thinking", DisplayName: "Kimi Thinking"},
					},
				},
				{
					ID:           "thinking",
					Binding:      "turn",
					Control:      "select",
					DefaultValue: "on",
					Choices:      kimiDefaultThinkingChoices,
				},
			},
			wantConfig: map[string]any{
				"model":    "kimi-k2-thinking",
				"thinking": "high",
			},
		},
		{
			name:           "worker_session_non_default_model_with_explicit_effort_lock",
			executor:       "claude",
			sessionType:    "worker",
			model:          "claude-opus-4-6",
			thinkingEffort: "xhigh",
			advertisedOpts: []proxy.ConfigOption{
				{
					ID:           "model",
					Binding:      "turn",
					Control:      "select",
					DefaultValue: "claude-sonnet-4-6",
					Choices: []proxy.ConfigChoice{
						{Value: "claude-sonnet-4-6", DisplayName: "Sonnet"},
						{Value: "claude-opus-4-6", DisplayName: "Opus"},
					},
				},
				{
					ID:           "effort",
					Binding:      "turn",
					Control:      "select",
					DefaultValue: "medium",
					Choices:      claudeDefaultEffortChoices,
				},
			},
			wantConfig: map[string]any{
				"model":           "claude-opus-4-6",
				"effort":          "xhigh",
				"permission_mode": "default",
			},
		},
		{
			name:           "codex_effort_lock_preserved_with_empty_advertised_options",
			executor:       "codex",
			sessionType:    "worker",
			model:          "gpt-5.4",
			thinkingEffort: "xhigh",
			advertisedOpts: nil,
			wantConfig: map[string]any{
				"model":  "gpt-5.4",
				"effort": "xhigh",
			},
		},
		{
			name:           "codex_effort_lock_preserved_with_partial_advertised_options_omitting_effort",
			executor:       "codex",
			sessionType:    "worker",
			model:          "gpt-5.4",
			thinkingEffort: "max",
			advertisedOpts: []proxy.ConfigOption{
				{
					ID:      "model",
					Binding: "turn",
					Control: "select",
					Choices: []proxy.ConfigChoice{{Value: "gpt-5.4", DisplayName: "GPT-5.4"}},
				},
			},
			wantConfig: map[string]any{
				"model":  "gpt-5.4",
				"effort": "max",
			},
		},
		{
			name:           "non_codex_agent_without_thinking_option_does_not_inject_key",
			executor:       "claude",
			model:          "claude-haiku-4-5",
			thinkingEffort: "xhigh",
			advertisedOpts: []proxy.ConfigOption{
				{
					ID:      "model",
					Binding: "turn",
					Control: "select",
					Choices: []proxy.ConfigChoice{{Value: "claude-haiku-4-5", DisplayName: "Haiku"}},
				},
				{
					ID:      "permission_mode",
					Binding: "turn",
					Control: "select",
				},
			},
			wantConfig: map[string]any{
				"model":           "claude-haiku-4-5",
				"permission_mode": "default",
			},
		},
		{
			name:           "kimi_agent_without_thinking_option_does_not_inject_key",
			executor:       "kimi",
			model:          "kimi-k2-fast",
			thinkingEffort: "high",
			advertisedOpts: []proxy.ConfigOption{
				{
					ID:      "model",
					Binding: "turn",
					Control: "select",
					Choices: []proxy.ConfigChoice{{Value: "kimi-k2-fast", DisplayName: "Kimi Fast"}},
				},
			},
			wantConfig: map[string]any{
				"model": "kimi-k2-fast",
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			model := tc.model
			effort := tc.thinkingEffort
			sess, err := mgr.CreateSession(ctx, CreateSessionInput{
				Executor:       tc.executor,
				SessionType:    tc.sessionType,
				Model:          &model,
				ThinkingEffort: &effort,
			})
			if err != nil {
				t.Fatalf("CreateSession: %v", err)
			}

			mgr.liveMu.Lock()
			ls := mgr.live[sess.ID]
			if ls == nil {
				mgr.liveMu.Unlock()
				t.Fatalf("expected live session for %s", sess.ID)
			}
			ls.turnConfigOptions = append([]proxy.ConfigOption(nil), tc.advertisedOpts...)
			mgr.liveMu.Unlock()

			if _, err := mgr.SendMessage(ctx, SendMessageInput{
				SessionID:  sess.ID,
				Text:       "hello",
				TurnConfig: tc.turnConfig,
			}); err != nil {
				t.Fatalf("SendMessage: %v", err)
			}

			var configJSON string
			if err := db.Reader().QueryRowContext(ctx,
				`SELECT config_json FROM turns WHERE session_id = ? AND turn_number = 1`,
				sess.ID,
			).Scan(&configJSON); err != nil {
				t.Fatalf("query turn config_json: %v", err)
			}

			var got map[string]any
			if err := json.Unmarshal([]byte(configJSON), &got); err != nil {
				t.Fatalf("unmarshal config_json %q: %v", configJSON, err)
			}
			filtered := map[string]any{}
			for k, v := range got {
				if k == "quiet_completion" || k == "turn_origin" || k == "internal_event_kind" || k == "owner_dm_turn_id" {
					continue
				}
				filtered[k] = v
			}
			if !reflect.DeepEqual(filtered, tc.wantConfig) {
				t.Fatalf("turn config = %v, want %v (raw=%s)", filtered, tc.wantConfig, configJSON)
			}

			waitUntil(t, 3*time.Second, func() bool {
				current, getErr := mgr.GetSession(ctx, sess.ID)
				return getErr == nil && current.Status == "done"
			}, "turn completion")
		})
	}
}
