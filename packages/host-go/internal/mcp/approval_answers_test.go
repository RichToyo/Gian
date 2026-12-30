package mcp_test

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

// TestApprovalAnswersMatchRecorded079 answers 195 approvals and questions and
// compares with what Gian 0.7.9 let through. Its answers were recorded from the
// old TypeScript source, see testdata/record-079.mjs. The cases are odd on
// purpose: agents send options, choices and "required" in shapes that only
// JavaScript's rules for truth, numbers and white space explain.
//
// A refused answer must not reach the agent either.
func TestApprovalAnswersMatchRecorded079(t *testing.T) {
	raw, err := os.ReadFile("testdata/approval-answers-079.json")
	if err != nil {
		t.Fatal(err)
	}
	var recorded struct {
		Cases []struct {
			Name        string
			Accepted    bool
			Option      string
			Answers     map[string]any
			Subject     json.RawMessage // as text: 1e999 has to stay 1e999
			SubjectText string          `json:"subject_text"`
		}
	}
	if err := json.Unmarshal(raw, &recorded); err != nil {
		t.Fatal(err)
	}
	if len(recorded.Cases) < 195 {
		t.Fatalf("%d recorded cases, want 195", len(recorded.Cases))
	}

	ctx := context.Background()
	st := setupMCPStack(t)
	var mu sync.Mutex
	reached := map[string]int{}
	disp, err := mcp.NewDispatcher(mcp.DispatcherOptions{
		DB:          st.db,
		Credentials: st.dispatcher.Credentials(),
		InteractionRuntime: interactionFunc(func(_ context.Context, req mcp.InteractionRespondRequest) error {
			mu.Lock()
			defer mu.Unlock()
			reached[req.InteractionID]++
			return nil
		}),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer disp.Close()
	cred, err := disp.Credentials().IssueExternalCredential(ctx, "ctrl-answers-079", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	actor, err := disp.Credentials().AuthenticateBearer(ctx, "Bearer "+cred.Token)
	if err != nil {
		t.Fatal(err)
	}
	sess, err := st.db.Sessions().Create(ctx, storage.Session{ID: "sess-answers-079", Executor: "claude", Status: "idle"})
	if err != nil {
		t.Fatal(err)
	}

	for i, c := range recorded.Cases {
		subject := c.SubjectText
		if subject == "" {
			subject = string(c.Subject)
		}
		id := fmt.Sprintf("int-answers-%d", i)
		if _, err := st.db.Writer().ExecContext(ctx, `
			INSERT INTO proxy_interactions (id, session_id, category, status, revision, subject_json, native_options_json, created_at)
			VALUES (?, ?, 'native_choice', 'pending', 1, ?, '[{"optionId":"submit","label":"Submit"},{"optionId":"cancel","label":"Cancel"}]', datetime('now'))
		`, id, sess.ID, subject); err != nil {
			t.Fatalf("%s: %v", c.Name, err)
		}
		params := map[string]any{"session_id": sess.ID, "interaction_id": id, "native_option_id": c.Option}
		if c.Answers != nil {
			params["answers"] = c.Answers
		}
		res := disp.Dispatch(ctx, actor, id, "interaction.respond", params, "idem-"+id)
		if res.OK != c.Accepted {
			t.Errorf("%s: accepted is %v, 0.7.9 said %v (%+v)", c.Name, res.OK, c.Accepted, res.Error)
		}
		mu.Lock()
		calls := reached[id]
		mu.Unlock()
		if (calls == 1) != c.Accepted || calls > 1 {
			t.Errorf("%s: reached the agent %d times, accepted is %v", c.Name, calls, c.Accepted)
		}
	}
}
