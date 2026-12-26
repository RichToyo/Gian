package mcp_test

import (
	"fmt"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

func TestPAContextWriteReplay(t *testing.T) {
	st := setupMCPStack(t)
	ctx := t.Context()
	bot, _, _ := setupScopeRelaxBot(t, st, "bot-replay", "Replay")
	startLiveBotTurn(t, st, bot, "dm", "", "", "", "Review")
	actor, err := st.dispatcher.Credentials().AuthenticateBearer(ctx, "Bearer "+mustIssueToken(t, st.dispatcher, bot, pa.SearchScopeDM))
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		method, kind string
		params       map[string]any
		corrupt      string
	}{
		{"pa.work", "work.opened", map[string]any{"title": "Review"}, `{"ok":true,"data":{"job_id":"old","status":"done"}}`},
		{"pa.ask", "ask.created", map[string]any{"question": "Ready?"}, `{"ok":true,"data":{"ask_id":"","status":"pending"}}`},
		{"pa.deadline", "deadline.scheduled", map[string]any{"due_at": time.Now().UTC().Add(time.Hour).Format(time.RFC3339), "note": "Review"}, `{"ok":true,"data":{"timer_id":"old","due_at":"bad"}}`},
	} {
		t.Run(tc.method, func(t *testing.T) {
			key := "same-" + tc.method
			call := func(id string) mcp.ToolResult {
				return st.dispatcher.Dispatch(ctx, actor, id, tc.method, tc.params, key)
			}
			replies := make(chan mcp.ToolResult, 8)
			start := make(chan struct{})
			for i := range cap(replies) {
				go func() { <-start; replies <- call(fmt.Sprint(i)) }()
			}
			close(start)
			var original string
			for range cap(replies) {
				res := <-replies
				if !res.OK {
					if res.Error == nil || res.Error.Code != mcp.ErrCodeConflict {
						t.Errorf("unexpected write error: %+v", res.Error)
					}
					continue
				}
				data := mustJSON(t, expansionData(t, res))
				if original != "" && original != data {
					t.Errorf("different replay: %s vs %s", original, data)
				}
				original = data
			}
			if res := call("valid"); !res.OK || res.RequestID != "valid" || mustJSON(t, expansionData(t, res)) != original {
				t.Fatalf("expected original result: %+v, original %s", res, original)
			}
			for _, raw := range []string{tc.corrupt, "null", `{"ok":false,"OK":true,"data":` + original + "}", `{"ok":true,"ok":true,"data":` + original + "}"} {
				if _, err := st.db.Writer().ExecContext(ctx, "UPDATE tool_requests SET result_json=? WHERE caller_id=? AND idempotency_key=?", raw, actor.CallerID, key); err != nil {
					t.Fatal(err)
				}
				res := call("corrupt")
				if res.OK || res.Error == nil || res.Error.Code != mcp.ErrCodeUnknownOutcome {
					t.Errorf("replayed corrupt success %s: %+v", raw, res)
				}
			}
			var count int
			if err := st.db.Reader().QueryRowContext(ctx, "SELECT COUNT(*) FROM pa_events WHERE bot_id=? AND kind=?", bot.ID, tc.kind).Scan(&count); err != nil || count != 1 {
				t.Errorf("%d events, err=%v", count, err)
			}
		})
	}
}
