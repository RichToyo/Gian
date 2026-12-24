package mcp_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func expansionActor(bot pa.Bot, scope pa.SearchScope) mcp.Actor {
	return mcp.Actor{
		CallerID:    "internal-session:" + bot.SessionID,
		Kind:        mcp.ActorInternalSession,
		SessionID:   bot.SessionID,
		BotID:       bot.ID,
		Role:        mcp.RolePABot,
		SearchScope: scope,
		Grants:      mcp.PABotToolGrants(true),
	}
}

func expansionData(t *testing.T, result mcp.ToolResult) map[string]any {
	t.Helper()
	raw, err := json.Marshal(result.Data)
	if err != nil {
		t.Fatal(err)
	}
	var data map[string]any
	if err := json.Unmarshal(raw, &data); err != nil {
		t.Fatal(err)
	}
	return data
}

func requireExpansionOK(t *testing.T, result mcp.ToolResult) map[string]any {
	t.Helper()
	if !result.OK {
		raw, _ := json.Marshal(result)
		t.Fatalf("tool call failed: %s", raw)
	}
	return expansionData(t, result)
}

func requireExpansionDenied(t *testing.T, result mcp.ToolResult) {
	t.Helper()
	if result.OK || result.Error == nil || result.Error.Code != mcp.ErrCodePermissionDenied {
		raw, _ := json.Marshal(result)
		t.Fatalf("expected PERMISSION_DENIED, got %s", raw)
	}
}

func setupExpansionBot(t *testing.T, st *testStack) (pa.Bot, mcp.Actor) {
	t.Helper()
	ctx := context.Background()
	if err := im.EnsureSchema(ctx, st.db.Writer()); err != nil {
		t.Fatalf("ensure IM schema: %v", err)
	}
	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID: "expansion-bot", Name: "Expansion Bot", AgentID: "agent-claude", WorkspaceID: "ws-main",
	})
	if err != nil {
		t.Fatalf("create bot: %v", err)
	}
	if err := st.paEng.SetActiveTurnOrigin(ctx, bot.ID, pa.TurnOrigin{Scope: pa.SearchScopeDM, TurnID: "dm-turn"}); err != nil {
		t.Fatalf("set DM origin: %v", err)
	}
	return bot, expansionActor(bot, pa.SearchScopeDM)
}

func TestPABotUpdateSettingsAvatarAndChannelDenial(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)
	bot, actor := setupExpansionBot(t, st)

	events, unsubscribe := st.evBus.Subscribe("pa:changed", 16)
	defer unsubscribe()
	for {
		select {
		case <-events:
			continue
		default:
		}
		break
	}

	avatarPath := filepath.Join(t.TempDir(), "avatar.png")
	var imageBytes bytes.Buffer
	img := image.NewRGBA(image.Rect(0, 0, 2, 2))
	img.Set(0, 0, color.RGBA{R: 255, A: 255})
	if err := png.Encode(&imageBytes, img); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(avatarPath, imageBytes.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}

	result := st.dispatcher.Dispatch(ctx, actor, "bot-update-1", "pa.bot.update", map[string]any{
		"name": "Renamed Bot", "instructions": "Coordinate workers", "workspace_id": "",
		"dm_visibility": "public", "allow_external_channels": true, "paused": true,
		"avatar_path": avatarPath,
	}, "bot-update-idem-1")
	requireExpansionOK(t, result)
	updated, err := st.paEng.GetBot(ctx, bot.ID)
	if err != nil {
		t.Fatal(err)
	}
	if updated.Name != "Renamed Bot" || updated.Instructions != "Coordinate workers" || updated.WorkspaceID != nil || !updated.Paused || !updated.AllowExternalChannels {
		t.Fatalf("settings not updated: %+v", updated)
	}
	if updated.Look == nil || updated.Look.Kind != "image" || !strings.HasPrefix(updated.Look.DataURL, "data:image/png;base64,") {
		t.Fatalf("PNG look not stored: %+v", updated.Look)
	}
	encoded := strings.TrimPrefix(updated.Look.DataURL, "data:image/png;base64,")
	decoded, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil || !bytes.Equal(decoded, imageBytes.Bytes()) {
		t.Fatalf("avatar data URL mismatch: err=%v", err)
	}
	var lookJSON string
	if err := st.db.Reader().QueryRowContext(ctx, `SELECT look_json FROM pa_bots WHERE id = ?`, bot.ID).Scan(&lookJSON); err != nil || !strings.Contains(lookJSON, "data:image/png;base64,") {
		t.Fatalf("look_json not persisted: %q err=%v", lookJSON, err)
	}
	var visibility string
	if err := st.db.Reader().QueryRowContext(ctx, `SELECT dm_visibility FROM im_bot_dm_policy WHERE bot_member_id = ?`, "bot_"+bot.ID).Scan(&visibility); err != nil || visibility != "public" {
		t.Fatalf("dm visibility not updated: %q err=%v", visibility, err)
	}
	select {
	case <-events:
	case <-time.After(time.Second):
		t.Fatal("pa.bot.update did not broadcast pa:changed")
	}

	nonImage := filepath.Join(t.TempDir(), "avatar.txt")
	if err := os.WriteFile(nonImage, []byte("not an image"), 0o600); err != nil {
		t.Fatal(err)
	}
	result = st.dispatcher.Dispatch(ctx, actor, "bot-update-text", "pa.bot.update", map[string]any{"avatar_path": nonImage}, "bot-update-idem-text")
	if result.OK || result.Error.Code != mcp.ErrCodeInvalidArgument {
		t.Fatalf("non-image avatar accepted: %+v", result)
	}
	oversized := filepath.Join(t.TempDir(), "oversized.png")
	if err := os.WriteFile(oversized, make([]byte, 5*1024*1024+1), 0o600); err != nil {
		t.Fatal(err)
	}
	result = st.dispatcher.Dispatch(ctx, actor, "bot-update-large", "pa.bot.update", map[string]any{"avatar_path": oversized}, "bot-update-idem-large")
	if result.OK || result.Error.Code != mcp.ErrCodeInvalidArgument {
		t.Fatalf("oversized avatar accepted: %+v", result)
	}

	channelActor := expansionActor(bot, pa.SearchScopeChannel)
	result = st.dispatcher.Dispatch(ctx, channelActor, "bot-update-channel", "pa.bot.update", map[string]any{"name": "Channel Renamed"}, "bot-update-idem-channel")
	requireExpansionOK(t, result)
	// Cross-bot isolation: cannot update another bot's settings even with explicit bot_id.
	otherBot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID: "other-expansion-bot", Name: "Other Bot", AgentID: "agent-claude", WorkspaceID: "ws-main",
	})
	if err != nil {
		t.Fatalf("create other bot: %v", err)
	}
	crossBotResult := st.dispatcher.Dispatch(ctx, channelActor, "bot-update-cross", "pa.bot.update", map[string]any{
		"bot_id": otherBot.ID, "name": "Hijacked",
	}, "bot-update-idem-cross")
	requireExpansionDenied(t, crossBotResult)

	result = st.dispatcher.Dispatch(ctx, actor, "bot-update-look", "pa.bot.update", map[string]any{
		"look": map[string]any{"kind": "letter", "letter": "R", "color": "#123456"},
	}, "bot-update-idem-look")
	requireExpansionOK(t, result)
	updated, _ = st.paEng.GetBot(ctx, bot.ID)
	if updated.Look == nil || updated.Look.Letter != "R" || updated.Look.Color != "#123456" {
		t.Fatalf("structured look not stored: %+v", updated.Look)
	}
}

func TestPABotsListJobCancelAndPrivateMemory(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)
	bot, actor := setupExpansionBot(t, st)

	listed := requireExpansionOK(t, st.dispatcher.Dispatch(ctx, actor, "bots-list", "pa.bots.list", map[string]any{}, ""))
	bots := listed["bots"].([]any)
	if len(bots) != 1 || bots[0].(map[string]any)["id"] != bot.ID || bots[0].(map[string]any)["handle"] != bot.ID {
		t.Fatalf("unexpected bot list: %#v", bots)
	}

	origin := pa.TurnOrigin{Scope: pa.SearchScopeDM, TurnID: "dm-turn"}
	job, err := st.paEng.OpenWorkWithOrigin(ctx, bot.ID, "Job", "Goal", &origin)
	if err != nil {
		t.Fatal(err)
	}
	cancelled := requireExpansionOK(t, st.dispatcher.Dispatch(ctx, actor, "job-cancel", "pa.job.cancel", map[string]any{"job_id": job.ID}, "job-cancel-idem"))
	if cancelled["job"].(map[string]any)["status"] != "cancelled" {
		t.Fatalf("job not cancelled: %#v", cancelled)
	}

	if _, err := st.db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'running' WHERE id = ?`, bot.SessionID); err != nil {
		t.Fatal(err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO turns (id, session_id, turn_number, status) VALUES ('dm-turn', ?, 1, 'running')
	`, bot.SessionID); err != nil {
		t.Fatal(err)
	}
	requireExpansionOK(t, st.dispatcher.Dispatch(ctx, actor, "memory-write", "pa.memory.write", map[string]any{
		"path": "notes/worker.md", "content": "first\n",
	}, "memory-write-idem"))
	requireExpansionOK(t, st.dispatcher.Dispatch(ctx, actor, "memory-append", "pa.memory.write", map[string]any{
		"path": "notes/worker.md", "content": "second\n", "mode": "append",
	}, "memory-append-idem"))
	memory, err := st.paEng.ReadBotMemory(ctx, bot.ID, "notes/worker.md", 1, 0, 100)
	if err != nil || memory.Text != "first\nsecond\n" {
		t.Fatalf("append failed: %+v err=%v", memory, err)
	}
	files := requireExpansionOK(t, st.dispatcher.Dispatch(ctx, actor, "memory-list", "pa.memory.list", map[string]any{}, ""))
	if len(files["files"].([]any)) == 0 {
		t.Fatal("memory list is empty")
	}

	traversal := st.dispatcher.Dispatch(ctx, actor, "memory-traversal", "pa.memory.write", map[string]any{
		"path": "../outside.md", "content": "forbidden",
	}, "memory-traversal-idem")
	if traversal.OK || traversal.Error.Code != mcp.ErrCodeInvalidArgument {
		t.Fatalf("traversal was not rejected: %+v", traversal)
	}
	channelActor := expansionActor(bot, pa.SearchScopeChannel)
	chanFiles := requireExpansionOK(t, st.dispatcher.Dispatch(ctx, channelActor, "memory-list-channel", "pa.memory.list", map[string]any{}, ""))
	if len(chanFiles["files"].([]any)) == 0 {
		t.Fatal("channel memory list should include bot's own memory files")
	}
	requireExpansionOK(t, st.dispatcher.Dispatch(ctx, channelActor, "memory-write-channel", "pa.memory.write", map[string]any{
		"path": "notes/channel.md", "content": "channel note\n",
	}, "memory-channel-idem"))
}

type recordingForkRuntime struct {
	req mcp.SessionForkRequest
	res mcp.SessionForkResult
}

func (r *recordingForkRuntime) ForkSession(_ context.Context, req mcp.SessionForkRequest) (mcp.SessionForkResult, error) {
	r.req = req
	return r.res, nil
}

func TestPABotSessionWorkspaceExpansionAndExternalCreate(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)
	bot, actor := setupExpansionBot(t, st)

	worker, err := st.db.Sessions().Create(ctx, storage.Session{
		ID: "worker-full-output", WorkspaceID: strPtr("ws-main"), AgentID: strPtr("agent-claude"),
		Executor: "claude", Name: strPtr("Worker"), Status: "done", SessionType: "coding",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO pa_assignments (id, bot_id, session_id, title, status) VALUES ('assignment-full', ?, ?, 'Worker', 'done')
	`, bot.ID, worker.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES ('pa.assignment_origin.assignment-full', '{"scope":"dm"}', datetime('now'))
	`); err != nil {
		t.Fatal(err)
	}
	fullOutput := "complete worker output with implementation details"
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO turns (id, session_id, turn_number, status, input_json, completed_at)
		VALUES ('worker-turn', ?, 1, 'completed', '[{"text":"finish task"}]', datetime('now'))
	`, worker.ID); err != nil {
		t.Fatal(err)
	}
	eventData, _ := json.Marshal(map[string]any{"role": "assistant", "text": fullOutput})
	if _, err := st.db.Writer().ExecContext(ctx, `
		INSERT INTO events (id, session_id, turn_id, call_id, type, data)
		VALUES ('worker-event', ?, 'worker-turn', 'call-1', 'message', ?)
	`, worker.ID, eventData); err != nil {
		t.Fatal(err)
	}

	sessions := requireExpansionOK(t, st.dispatcher.Dispatch(ctx, actor, "session-list", "session.list", map[string]any{}, ""))
	if !strings.Contains(mustJSON(t, sessions), worker.ID) {
		t.Fatalf("worker missing from session.list: %#v", sessions)
	}
	read := requireExpansionOK(t, st.dispatcher.Dispatch(ctx, actor, "session-read", "session.read", map[string]any{
		"session_id": worker.ID, "view": "events", "turns": 5,
	}, ""))
	if !strings.Contains(mustJSON(t, read), fullOutput) {
		t.Fatalf("full worker output missing: %#v", read)
	}
	updated := requireExpansionOK(t, st.dispatcher.Dispatch(ctx, actor, "session-update", "session.update", map[string]any{
		"session_id": worker.ID, "name": "Completed Worker",
	}, "session-update-idem"))
	if updated["session"].(map[string]any)["name"] != "Completed Worker" {
		t.Fatalf("session rename failed: %#v", updated)
	}

	workspaces := requireExpansionOK(t, st.dispatcher.Dispatch(ctx, actor, "workspace-list", "workspace.list", map[string]any{}, ""))
	workspaceJSON := mustJSON(t, workspaces)
	if !strings.Contains(workspaceJSON, "ws-main") || !strings.Contains(workspaceJSON, "is_bot_home") {
		t.Fatalf("workspace list incomplete: %s", workspaceJSON)
	}

	forkRuntime := &recordingForkRuntime{res: mcp.SessionForkResult{Session: worker, Origin: map[string]any{"session_id": "forked-worker"}}}
	forkDispatcher, err := mcp.NewDispatcher(mcp.DispatcherOptions{DB: st.db, PA: st.paEng, SessionFork: forkRuntime})
	if err != nil {
		t.Fatal(err)
	}
	defer forkDispatcher.Close()
	requireExpansionOK(t, forkDispatcher.Dispatch(ctx, actor, "session-fork", "session.fork", map[string]any{
		"session_id": worker.ID, "turn_id": "worker-turn", "name": "Worker Fork",
	}, "session-fork-idem"))
	if forkRuntime.req.SessionID != worker.ID || forkRuntime.req.TurnID != "worker-turn" {
		t.Fatalf("fork runtime request mismatch: %+v", forkRuntime.req)
	}

	requireExpansionOK(t, st.dispatcher.Dispatch(ctx, actor, "session-archive", "session.archive", map[string]any{
		"session_id": worker.ID, "archived": true,
	}, "session-archive-idem"))

	external := mcp.Actor{
		CallerID: "external:create-check", Kind: mcp.ActorExternalController, ActorID: "create-check",
		Role: mcp.RoleAdmin, Grants: mcp.DefaultExternalAdminGrants(),
	}
	requireExpansionOK(t, st.dispatcher.Dispatch(ctx, external, "external-create", "session.create", map[string]any{
		"workspace_id": "ws-main", "agent_id": "agent-claude", "name": "External Session",
	}, "external-create-idem"))
}

func mustJSON(t *testing.T, value any) string {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}
