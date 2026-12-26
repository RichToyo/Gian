package session

import (
	"context"
	"encoding/json"
	"reflect"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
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
			name: "unsupported_choice_is_rejected",
			opts: []proxy.ConfigOption{
				{ID: "thinking", Binding: "turn", Control: "select", Choices: choices},
			},
			val:    "ultra",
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
