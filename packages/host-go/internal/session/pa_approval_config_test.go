package session

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestCodexFullAccessModeDispatchesOnInitialAndFollowupTurns(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	mode := "full-access"
	worker, err := mgr.CreateSession(ctx, CreateSessionInput{
		Executor: "codex", ApprovalMode: &mode,
		TurnConfig: map[string]any{
			"approval_mode": "full-access", "approval_policy": "never", "sandbox_mode": "danger-full-access",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	for turn := 1; turn <= 2; turn++ {
		if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: worker.ID, Text: "Codex full-access turn", TurnConfig: map[string]any{
			"approval_mode": "full-access", "approval_policy": "never", "sandbox_mode": "danger-full-access",
		}}); err != nil {
			t.Fatalf("turn %d: %v", turn, err)
		}
		var configJSON string
		if err := db.Reader().QueryRowContext(ctx, `SELECT config_json FROM turns WHERE session_id = ? AND turn_number = ?`, worker.ID, turn).Scan(&configJSON); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(configJSON, `"approval_mode":"full-access"`) {
			t.Fatalf("turn %d lost full-access mode: %s", turn, configJSON)
		}
		waitUntil(t, 3*time.Second, func() bool {
			current, getErr := mgr.GetSession(ctx, worker.ID)
			return getErr == nil && current.Status == "done"
		}, "Codex turn completion")
	}
}
