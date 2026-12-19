package session

import (
	"context"
	"encoding/json"
	"reflect"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func TestSessionToWire_TurnConfigFieldsIdleAndLive(t *testing.T) {
	ctx := context.Background()
	mgr, _, _, _, _ := newTestSessionEnv(t, "")

	mode := "ask"
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{
		Executor:     "codex",
		ApprovalMode: &mode,
		TurnConfig: map[string]any{
			"model":  "claude-settings-custom",
			"effort": "high",
		},
	})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	// Exercise Claude's ephemeral permission_mode injection path on sessionToWire.
	sess.Executor = "claude"

	// Live session: turn_config, turn_config_options, and turn_config_revision populated.
	mgr.liveMu.Lock()
	ls := mgr.live[sess.ID]
	ls.turnConfigOptions = []proxy.ConfigOption{
		{ID: "model", DisplayName: "Model", Binding: "turn", Control: "select", Required: true},
		{ID: "permission_mode", DisplayName: "Mode", Binding: "turn", Control: "select", DefaultValue: "default"},
	}
	ls.turnConfigRevision = "rev-live-1"
	mgr.liveMu.Unlock()

	liveWire := mgr.sessionToWire(ctx, sess)
	if !reflect.DeepEqual(liveWire.TurnConfig, map[string]any{"model": "claude-settings-custom", "effort": "high"}) {
		t.Fatalf("live TurnConfig = %#v, want persisted map without injected permission_mode", liveWire.TurnConfig)
	}
	if len(liveWire.TurnConfigOptions) != 2 {
		t.Fatalf("live TurnConfigOptions len = %d, want 2", len(liveWire.TurnConfigOptions))
	}
	if liveWire.TurnConfigRevision == nil || *liveWire.TurnConfigRevision != "rev-live-1" {
		t.Fatalf("live TurnConfigRevision = %v, want rev-live-1", liveWire.TurnConfigRevision)
	}

	// Idle session (no live proxy stream): turn_config is still populated; live-only fields omitted.
	mgr.liveMu.Lock()
	delete(mgr.live, sess.ID)
	mgr.liveMu.Unlock()

	idleWire := mgr.sessionToWire(ctx, sess)
	if !reflect.DeepEqual(idleWire.TurnConfig, map[string]any{"model": "claude-settings-custom", "effort": "high"}) {
		t.Fatalf("idle TurnConfig = %#v, want persisted map", idleWire.TurnConfig)
	}
	if idleWire.TurnConfigOptions != nil || idleWire.TurnConfigRevision != nil {
		t.Fatalf("idle live-only fields should be nil: opts=%v rev=%v", idleWire.TurnConfigOptions, idleWire.TurnConfigRevision)
	}
}

func TestHandleProxyNotification_TurnConfigUpdatedBeforeEmitAndCatalogChanged(t *testing.T) {
	ctx := context.Background()
	mgr, _, evBus, _, _ := newTestSessionEnv(t, "")

	sess, err := mgr.CreateSession(ctx, CreateSessionInput{Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	mgr.liveMu.Lock()
	ls := mgr.live[sess.ID]
	ls.client = &proxy.Client{}
	ls.streamID = "stream-1"
	mgr.clientMeta[ls.client] = clientBindingMeta{executor: "antigravity", agentID: "agent-42"}
	client := ls.client
	mgr.liveMu.Unlock()

	updatedSub, unsubUpdated := evBus.Subscribe("session:updated", 16)
	defer unsubUpdated()
	catSub, unsubCat := evBus.Subscribe("catalog:changed", 16)
	defer unsubCat()

	// 1. State + TurnConfigOptions: emitted wire must already contain updated options and revision.
	opts1 := []proxy.ConfigOption{{ID: "model", DisplayName: "Model", Binding: "turn", Control: "select"}}
	mgr.handleProxyNotification(&proxy.Notification{
		Client:    client,
		SessionID: sess.ID,
		StreamID:  "stream-1",
		Scope:     proxy.ScopeSession,
		Data: proxy.SessionUpdatedData{
			State:              "idle",
			TurnConfigOptions:  opts1,
			TurnConfigRevision: "rev-1",
		},
	})
	select {
	case ev := <-updatedSub:
		payload := ev.Payload.(map[string]any)
		wire := payload["session"].(storage.SessionWire)
		if len(wire.TurnConfigOptions) != 1 || wire.TurnConfigRevision == nil || *wire.TurnConfigRevision != "rev-1" {
			t.Fatalf("expected updated turn_config_options/revision in emitted session:updated, got opts=%v rev=%v",
				wire.TurnConfigOptions, wire.TurnConfigRevision)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for session:updated")
	}

	// 2. Options-only update (no State) emits session:updated.
	opts2 := []proxy.ConfigOption{
		{ID: "model", DisplayName: "Model", Binding: "turn", Control: "select"},
		{ID: "thinking", DisplayName: "Thinking", Binding: "turn", Control: "select"},
	}
	mgr.handleProxyNotification(&proxy.Notification{
		Client:    client,
		SessionID: sess.ID,
		StreamID:  "stream-1",
		Scope:     proxy.ScopeSession,
		Data: proxy.SessionUpdatedData{
			TurnConfigOptions:  opts2,
			TurnConfigRevision: "rev-2",
		},
	})
	select {
	case ev := <-updatedSub:
		wire := ev.Payload.(map[string]any)["session"].(storage.SessionWire)
		if len(wire.TurnConfigOptions) != 2 || wire.TurnConfigRevision == nil || *wire.TurnConfigRevision != "rev-2" {
			t.Fatalf("expected options-only session:updated with 2 opts and rev-2, got opts=%v rev=%v",
				wire.TurnConfigOptions, wire.TurnConfigRevision)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for options-only session:updated")
	}

	// 3. Duplicate unchanged options+revision does NOT emit.
	mgr.handleProxyNotification(&proxy.Notification{
		Client:    client,
		SessionID: sess.ID,
		StreamID:  "stream-1",
		Scope:     proxy.ScopeSession,
		Data: proxy.SessionUpdatedData{
			TurnConfigOptions:  opts2,
			TurnConfigRevision: "rev-2",
		},
	})
	select {
	case ev := <-updatedSub:
		t.Fatalf("unexpected session:updated for unchanged turnConfigOptions: %+v", ev.Payload)
	case <-time.After(50 * time.Millisecond):
	}

	// 4. catalog:changed includes executor and agentId from clientMeta.
	mgr.handleProxyNotification(&proxy.Notification{
		Client:    client,
		FrameType: proxy.FrameCatalogChanged,
		Data:      proxy.CatalogChangedData{Reason: "models_refreshed", Revision: "rev-9"},
	})
	select {
	case ev := <-catSub:
		payload := ev.Payload.(map[string]any)
		if payload["executor"] != "antigravity" || payload["agentId"] != "agent-42" {
			t.Fatalf("catalog:changed payload = %+v, want executor=antigravity agentId=agent-42", payload)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for catalog:changed")
	}
}

func TestDispatchReservedTurn_PersistedTurnConfigAndLegacyPrecedence(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")

	readTurnCfg := func(sessionID string, turnNum int) map[string]any {
		t.Helper()
		var raw string
		if err := db.Reader().QueryRowContext(ctx,
			`SELECT config_json FROM turns WHERE session_id = ? AND turn_number = ?`,
			sessionID, turnNum,
		).Scan(&raw); err != nil {
			t.Fatalf("query turn %d config_json: %v", turnNum, err)
		}
		var got map[string]any
		if err := json.Unmarshal([]byte(raw), &got); err != nil {
			t.Fatalf("unmarshal config_json %q: %v", raw, err)
		}
		for _, k := range []string{"quiet_completion", "turn_origin", "internal_event_kind"} {
			delete(got, k)
		}
		return got
	}

	waitDone := func(sessionID string) {
		t.Helper()
		waitUntil(t, 3*time.Second, func() bool {
			cur, err := mgr.GetSession(ctx, sessionID)
			return err == nil && cur.Status == "done"
		}, "turn completion")
	}

	// 1. DSH-style persisted turn_config_json is merged as base (not `{}`),
	//    and unadvertised keys are skipped when advertisedOpts is non-empty.
	sessDSH, err := mgr.CreateSession(ctx, CreateSessionInput{
		Executor: "codex",
		TurnConfig: map[string]any{
			"model":             "deepseek-flash",
			"provider":          "deepseek",
			"permission_preset": "auto",
			"effort":            "medium",
			"unadvertised_key":  "drop-me",
		},
	})
	if err != nil {
		t.Fatalf("CreateSession DSH: %v", err)
	}
	mgr.liveMu.Lock()
	mgr.live[sessDSH.ID].turnConfigOptions = []proxy.ConfigOption{
		{ID: "model", Binding: "turn", Control: "select"},
		{ID: "provider", Binding: "turn", Control: "select"},
		{ID: "permission_preset", Binding: "turn", Control: "select"},
		{ID: "effort", Binding: "turn", Control: "select"},
	}
	mgr.liveMu.Unlock()
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sessDSH.ID, Text: "hi"}); err != nil {
		t.Fatalf("SendMessage DSH: %v", err)
	}
	wantDSH := map[string]any{
		"model":             "deepseek-flash",
		"provider":          "deepseek",
		"permission_preset": "auto",
		"effort":            "medium",
	}
	if got := readTurnCfg(sessDSH.ID, 1); !reflect.DeepEqual(got, wantDSH) {
		t.Fatalf("DSH turn 1 config = %#v, want %#v", got, wantDSH)
	}
	waitDone(sessDSH.ID)

	// 2. Legacy setter (PatchSession + syncLegacyTurnConfig) overrides persisted turn_config_json,
	//    and clearing effort removes stale thinking key.
	newEffort := "high"
	patched, err := mgr.PatchSession(ctx, sessDSH.ID, SessionPatch{ThinkingEffort: &newEffort})
	if err != nil {
		t.Fatalf("PatchSession effort: %v", err)
	}
	mgr.syncLegacyTurnConfig(ctx, patched, "thinking_effort", newEffort)
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sessDSH.ID, Text: "hi 2"}); err != nil {
		t.Fatalf("SendMessage DSH 2: %v", err)
	}
	if got := readTurnCfg(sessDSH.ID, 2); got["effort"] != "high" || got["model"] != "deepseek-flash" {
		t.Fatalf("DSH turn 2 config = %#v, want effort=high model=deepseek-flash", got)
	}
	waitDone(sessDSH.ID)

	clearEffort := ""
	patched, err = mgr.PatchSession(ctx, sessDSH.ID, SessionPatch{ThinkingEffort: &clearEffort})
	if err != nil {
		t.Fatalf("PatchSession clear effort: %v", err)
	}
	mgr.syncLegacyTurnConfig(ctx, patched, "thinking_effort", clearEffort)
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sessDSH.ID, Text: "hi 3"}); err != nil {
		t.Fatalf("SendMessage DSH 3: %v", err)
	}
	if got := readTurnCfg(sessDSH.ID, 3); got["effort"] != nil {
		t.Fatalf("DSH turn 3 config should have cleared effort, got %#v", got)
	}
	waitDone(sessDSH.ID)

	// 3. session:set_turn_config (mergeSessionJSONFields) updates legacy column so a custom
	//    claude-settings-* model isn't shadowed by a previously-saved supported model.
	initialModel := "claude-sonnet-4"
	sessCustom, err := mgr.CreateSession(ctx, CreateSessionInput{
		Executor: "codex",
		Model:    &initialModel,
		TurnConfig: map[string]any{
			"model": "claude-sonnet-4",
		},
	})
	if err != nil {
		t.Fatalf("CreateSession custom: %v", err)
	}
	mgr.liveMu.Lock()
	mgr.live[sessCustom.ID].turnConfigOptions = []proxy.ConfigOption{
		{
			ID:      "model",
			Binding: "turn",
			Control: "select",
			Choices: []proxy.ConfigChoice{{Value: "claude-sonnet-4", DisplayName: "Sonnet"}},
		},
	}
	mgr.liveMu.Unlock()

	if err := mgr.mergeSessionJSONFields(ctx, sessCustom.ID, nil, map[string]any{"model": "claude-settings-xyz"}, nil, nil); err != nil {
		t.Fatalf("mergeSessionJSONFields custom model: %v", err)
	}
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sessCustom.ID, Text: "custom"}); err != nil {
		t.Fatalf("SendMessage custom: %v", err)
	}
	if got := readTurnCfg(sessCustom.ID, 1); got["model"] != "claude-settings-xyz" {
		t.Fatalf("custom model turn config = %#v, want model=claude-settings-xyz", got)
	}
	waitDone(sessCustom.ID)
}

func TestModelSwitchClearsStaleThinkingEffortBeforeTurnDispatch(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")

	readTurnCfg := func(sessionID string, turnNum int) map[string]any {
		t.Helper()
		var raw string
		if err := db.Reader().QueryRowContext(ctx,
			`SELECT config_json FROM turns WHERE session_id = ? AND turn_number = ?`,
			sessionID, turnNum,
		).Scan(&raw); err != nil {
			t.Fatalf("query turn %d config_json: %v", turnNum, err)
		}
		var got map[string]any
		if err := json.Unmarshal([]byte(raw), &got); err != nil {
			t.Fatalf("unmarshal config_json %q: %v", raw, err)
		}
		for _, k := range []string{"quiet_completion", "turn_origin", "internal_event_kind"} {
			delete(got, k)
		}
		return got
	}

	readPersistedTurnCfg := func(sessionID string) map[string]any {
		t.Helper()
		var raw string
		if err := db.Reader().QueryRowContext(ctx,
			`SELECT turn_config_json FROM sessions WHERE id = ?`,
			sessionID,
		).Scan(&raw); err != nil {
			t.Fatalf("query session turn_config_json: %v", err)
		}
		var got map[string]any
		if err := json.Unmarshal([]byte(raw), &got); err != nil {
			t.Fatalf("unmarshal turn_config_json %q: %v", raw, err)
		}
		return got
	}

	staleGrokOpts := []proxy.ConfigOption{
		{ID: "model", Binding: "turn", Control: "select"},
		{
			ID:      "reasoning_effort",
			Binding: "turn",
			Role:    "effort",
			Control: "select",
			Choices: []proxy.ConfigChoice{
				{Value: "low", DisplayName: "Low"},
				{Value: "high", DisplayName: "High"},
			},
		},
		{ID: "permission_mode", Binding: "turn", Control: "select"},
	}

	t.Run("legacy_set_model_clears_stale_effort_while_advertised_options_are_stale", func(t *testing.T) {
		model := "grok-4.6"
		effort := "low"
		sess, err := mgr.CreateSession(ctx, CreateSessionInput{
			Executor:       "codex",
			Model:          &model,
			ThinkingEffort: &effort,
			TurnConfig: map[string]any{
				"model":           "grok-4.6",
				"permission_mode": "default",
			},
		})
		if err != nil {
			t.Fatalf("CreateSession: %v", err)
		}
		mgr.liveMu.Lock()
		mgr.live[sess.ID].turnConfigOptions = append([]proxy.ConfigOption(nil), staleGrokOpts...)
		mgr.liveMu.Unlock()

		// Switching to the same model preserves thinking_effort.
		sameModel := "grok-4.6"
		sameUpdated, err := mgr.PatchSession(ctx, sess.ID, SessionPatch{Model: &sameModel})
		if err != nil {
			t.Fatalf("PatchSession same model: %v", err)
		}
		mgr.syncLegacyTurnConfig(ctx, sameUpdated, "model", sameModel)
		if sameUpdated.ThinkingEffort == nil || *sameUpdated.ThinkingEffort != "low" {
			t.Fatalf("same-model switch cleared thinking_effort: got %v, want low", sameUpdated.ThinkingEffort)
		}

		// Switching to a non-reasoning model clears thinking_effort immediately
		// even though ls.turnConfigOptions has not been refreshed yet.
		nextModel := "gpt-4o-mini"
		updated, err := mgr.PatchSession(ctx, sess.ID, SessionPatch{Model: &nextModel})
		if err != nil {
			t.Fatalf("PatchSession next model: %v", err)
		}
		mgr.syncLegacyTurnConfig(ctx, updated, "model", nextModel)
		if updated.ThinkingEffort != nil {
			t.Fatalf("model switch left thinking_effort=%q, want nil", *updated.ThinkingEffort)
		}

		if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess.ID, Text: "hi"}); err != nil {
			t.Fatalf("SendMessage: %v", err)
		}
		want := map[string]any{"model": "gpt-4o-mini", "permission_mode": "default"}
		if got := readTurnCfg(sess.ID, 1); !reflect.DeepEqual(got, want) {
			t.Fatalf("turn 1 config = %#v, want %#v", got, want)
		}
		waitUntil(t, 3*time.Second, func() bool {
			cur, getErr := mgr.GetSession(ctx, sess.ID)
			return getErr == nil && cur.Status == "done"
		}, "turn completion")
	})

	t.Run("legacy_set_model_strips_persisted_thinking_key_and_simultaneous_patch_preserves_explicit", func(t *testing.T) {
		model := "grok-4.6"
		effort := "low"
		sess, err := mgr.CreateSession(ctx, CreateSessionInput{
			Executor:       "codex",
			Model:          &model,
			ThinkingEffort: &effort,
			TurnConfig: map[string]any{
				"model":            "grok-4.6",
				"reasoning_effort": "low",
				"permission_mode":  "default",
			},
		})
		if err != nil {
			t.Fatalf("CreateSession: %v", err)
		}
		mgr.liveMu.Lock()
		mgr.live[sess.ID].turnConfigOptions = append([]proxy.ConfigOption(nil), staleGrokOpts...)
		mgr.liveMu.Unlock()

		nextModel := "gpt-4o-mini"
		updated, err := mgr.PatchSession(ctx, sess.ID, SessionPatch{Model: &nextModel})
		if err != nil {
			t.Fatalf("PatchSession: %v", err)
		}
		mgr.syncLegacyTurnConfig(ctx, updated, "model", nextModel)
		wantPersisted := map[string]any{"model": "gpt-4o-mini", "permission_mode": "default"}
		if got := readPersistedTurnCfg(sess.ID); !reflect.DeepEqual(got, wantPersisted) {
			t.Fatalf("persisted turn_config = %#v, want %#v", got, wantPersisted)
		}

		// Simultaneous model + thinking_effort patch keeps the explicit effort.
		bothModel := "grok-4.6"
		bothEffort := "high"
		bothUpdated, err := mgr.PatchSession(ctx, sess.ID, SessionPatch{
			Model:          &bothModel,
			ThinkingEffort: &bothEffort,
		})
		if err != nil {
			t.Fatalf("PatchSession both: %v", err)
		}
		if bothUpdated.ThinkingEffort == nil || *bothUpdated.ThinkingEffort != "high" {
			t.Fatalf("simultaneous patch thinking_effort = %v, want high", bothUpdated.ThinkingEffort)
		}
	})

	t.Run("set_turn_config_model_switch_clears_stale_effort_unless_explicit", func(t *testing.T) {
		model := "grok-4.6"
		effort := "low"
		sess, err := mgr.CreateSession(ctx, CreateSessionInput{
			Executor:       "codex",
			Model:          &model,
			ThinkingEffort: &effort,
			TurnConfig: map[string]any{
				"model":            "grok-4.6",
				"reasoning_effort": "low",
				"permission_mode":  "default",
			},
		})
		if err != nil {
			t.Fatalf("CreateSession: %v", err)
		}
		mgr.liveMu.Lock()
		mgr.live[sess.ID].turnConfigOptions = append([]proxy.ConfigOption(nil), staleGrokOpts...)
		mgr.liveMu.Unlock()

		// Same model keeps reasoning_effort.
		if err := mgr.mergeSessionJSONFields(ctx, sess.ID, nil, map[string]any{"model": "grok-4.6"}, nil, nil); err != nil {
			t.Fatalf("merge same model: %v", err)
		}
		if got := readPersistedTurnCfg(sess.ID); got["reasoning_effort"] != "low" {
			t.Fatalf("same-model merge cleared reasoning_effort: %#v", got)
		}

		// Different model without explicit effort clears both turn_config key and legacy column.
		if err := mgr.mergeSessionJSONFields(ctx, sess.ID, nil, map[string]any{"model": "gpt-4o-mini"}, nil, nil); err != nil {
			t.Fatalf("merge next model: %v", err)
		}
		cur, err := mgr.GetSession(ctx, sess.ID)
		if err != nil {
			t.Fatalf("GetSession: %v", err)
		}
		if cur.ThinkingEffort != nil {
			t.Fatalf("merge model switch left thinking_effort=%q, want nil", *cur.ThinkingEffort)
		}
		wantPersisted := map[string]any{"model": "gpt-4o-mini", "permission_mode": "default"}
		if got := readPersistedTurnCfg(sess.ID); !reflect.DeepEqual(got, wantPersisted) {
			t.Fatalf("persisted turn_config = %#v, want %#v", got, wantPersisted)
		}

		// Different model with explicit effort preserves the explicit value.
		if err := mgr.mergeSessionJSONFields(ctx, sess.ID, nil, map[string]any{
			"model":            "grok-4.6",
			"reasoning_effort": "high",
		}, nil, nil); err != nil {
			t.Fatalf("merge explicit model+effort: %v", err)
		}
		cur, err = mgr.GetSession(ctx, sess.ID)
		if err != nil {
			t.Fatalf("GetSession after explicit: %v", err)
		}
		if cur.ThinkingEffort == nil || *cur.ThinkingEffort != "high" {
			t.Fatalf("explicit merge thinking_effort = %v, want high", cur.ThinkingEffort)
		}
		if got := readPersistedTurnCfg(sess.ID); got["reasoning_effort"] != "high" {
			t.Fatalf("explicit merge turn_config = %#v, want reasoning_effort=high", got)
		}
	})
}
