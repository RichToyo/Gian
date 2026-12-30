package session

import (
	"encoding/json"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

func TestApprovalAcrossConnectorRestarts(t *testing.T) {
	// Build against the actual connector SDK without adding it to the Host module.
	bin := filepath.Join(t.TempDir(), "connector")
	build := exec.Command("go", "build", "-o", bin, "../host-go/internal/session/testdata/approval_connector.go")
	build.Dir = "../../../proxies-go"
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build connector: %v: %s", err, out)
	}
	for _, prefix := range []string{"kimi-acp-int", "grok-perm", "grok-ext"} {
		t.Run(prefix, func(t *testing.T) {
			ctx := t.Context()
			mgr, db, _, _, _ := newTestSessionEnv(t, "")
			reg := NewInteractionKindRegistry()
			for attempt := 1; attempt <= 2; attempt++ {
				sess, err := mgr.CreateSession(ctx, CreateSessionInput{Executor: "codex", SessionType: "coding"})
				if err != nil {
					t.Fatal(err)
				}
				raw, err := exec.CommandContext(ctx, bin, prefix).Output()
				if err != nil {
					t.Fatal(err)
				}
				var request proxy.InteractionRequestedData
				if err := json.Unmarshal(raw, &request); err != nil {
					t.Fatal(err)
				}
				inserted, err := mgr.handleInteractionRequested(ctx, sess, &proxy.Notification{}, request, reg)
				if err != nil || !inserted {
					t.Fatalf("process %d: inserted=%v err=%v", attempt, inserted, err)
				}
			}
			var rows, ids, sessions int
			err := db.Reader().QueryRowContext(ctx, "SELECT COUNT(*), COUNT(DISTINCT id), COUNT(DISTINCT session_id) FROM proxy_interactions").Scan(&rows, &ids, &sessions)
			if err != nil || rows != 2 || ids != 2 || sessions != 2 {
				t.Fatalf("rows=%d ids=%d sessions=%d err=%v", rows, ids, sessions, err)
			}
		})
	}
}

func TestNativeButtonDecision(t *testing.T) {
	for _, tc := range []struct{ id, style, explicit, want string }{
		{"skip_interview", "secondary", "", "answered"},
		{"submit", "primary", "", "answered"},
		{"submit", "primary", "allow_once", "allow_once"},
		{"rejected", "", "", "decline"},
		{"opt-2", "danger", "", "decline"},
		{"approve_always", "primary", "", "allow_session"},
		{"allow_once", "danger", "", "allow_once"},
		{"grantForSession", "", "", "allow_session"},
	} {
		opts, _ := interactionOptions(proxy.InteractionRequestedData{Actions: []proxy.InteractionAction{{ID: tc.id, Style: tc.style}}})
		action, decision, err := validateApprovalChoice(RespondInteractionInput{NativeOptionID: tc.id, Decision: tc.explicit}, Interaction{NativeOptions: opts})
		if err != nil || action != tc.id || decision != tc.want {
			t.Errorf("%+v: action=%q decision=%q err=%v", tc, action, decision, err)
		}
	}
}
