package pa_test

import (
	"context"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

func TestDeleteBotLargeHistory(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnvWithSpy(t)
	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{ID: "history", Name: "History", AgentID: "agent-claude"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
        WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<1050)
        INSERT INTO sessions(id,workspace_id,executor,status,session_type,created_by_actor_id)
        SELECT 'work-'||i,'ws-1','codex','done','subtask',? FROM seq
        UNION ALL SELECT 'child','ws-1','codex','done','subtask','remote:env:work-1050'
        UNION ALL SELECT 'other','ws-1','codex','done','subtask','remote:env:work-10500'`, bot.ID); err != nil {
		t.Fatal(err)
	}
	if err := engine.DeleteBot(ctx, bot.ID); err != nil {
		t.Fatal(err)
	}
	var archived, child, other int
	if err := db.Reader().QueryRowContext(ctx, `SELECT SUM(archived) FILTER(WHERE id LIKE 'work-%'),
        MAX(archived) FILTER(WHERE id='child'),MAX(archived) FILTER(WHERE id='other') FROM sessions`).Scan(&archived, &child, &other); err != nil {
		t.Fatal(err)
	}
	if archived != 1050 || child != 1 || other != 0 {
		t.Fatalf("history=%d child=%d unrelated=%d", archived, child, other)
	}
}
