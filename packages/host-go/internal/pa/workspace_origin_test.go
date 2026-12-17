package pa_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func TestBotHomeWorkspaceAutoBindOnCreate(t *testing.T) {
	ctx := context.Background()
	engine, db, _, dataDir := setupPATestEnv(t)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID:      "bot-home-auto",
		Name:    "Home Bot",
		AgentID: "agent-claude",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	if bot.WorkspaceID != nil {
		t.Fatalf("expected project workspaceId to be nil for default home bot, got %q", *bot.WorkspaceID)
	}
	if bot.HomeWorkspaceID == nil || *bot.HomeWorkspaceID == "" {
		t.Fatalf("expected homeWorkspaceId to be populated, got %+v", bot)
	}

	homeDir := pa.BotHomeDir(dataDir, bot.ID)
	info, err := os.Stat(homeDir)
	if err != nil || !info.IsDir() {
		t.Fatalf("expected bot home directory %q to exist on disk: err=%v", homeDir, err)
	}

	homeWS, err := db.Workspaces().Get(ctx, *bot.HomeWorkspaceID)
	if err != nil {
		t.Fatalf("get home workspace: %v", err)
	}
	if filepath.Clean(homeWS.Path) != filepath.Clean(homeDir) {
		t.Fatalf("home workspace path mismatch: got %q want %q", homeWS.Path, homeDir)
	}
	if !homeWS.Hidden {
		t.Fatalf("expected bot home workspace to be hidden=true so it does not clutter user Repos sidebar")
	}
	if homeWS.Name != "Home Bot (bot home)" {
		t.Fatalf("unexpected bot home workspace name: %q", homeWS.Name)
	}

	sess, err := db.Sessions().Get(ctx, bot.SessionID)
	if err != nil {
		t.Fatalf("get bot primary session: %v", err)
	}
	if sess.WorkspaceID == nil || *sess.WorkspaceID != homeWS.ID {
		t.Fatalf("expected primary session workspace_id=%q, got %v", homeWS.ID, sess.WorkspaceID)
	}
}

func TestLegacyUnfiledBotAutoBindsHomeOnDelegateAndEnsureConversation(t *testing.T) {
	ctx := context.Background()
	engine, db, _, dataDir := setupPATestEnv(t)

	// Simulate an existing pre-0.8.1 unfiled bot (like a live bot created in 0.8.0) with NULL workspace_id.
	legacySess, err := db.Sessions().Create(ctx, storage.Session{
		ID:                 "sess-legacy-unfiled",
		AgentID:            ptrStr("agent-claude"),
		Executor:           "claude",
		Name:               ptrStr("GianDev Developer"),
		Status:             "done",
		SessionType:        "manager",
		CreatedByActorKind: ptrStr("internal_session"),
		CreatedByActorID:   ptrStr("bot:bot-legacy-unfiled"),
	})
	if err != nil {
		t.Fatalf("seed legacy session: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO pa_bots (id, name, agent_id, session_id, instructions, paused, allow_external_channels, mcp_opt_outs_json)
		VALUES ('bot-legacy-unfiled', 'GianDev Developer', 'agent-claude', ?, 'Ship code', 0, 0, '[]')
	`, legacySess.ID); err != nil {
		t.Fatalf("seed legacy bot: %v", err)
	}

	// EnsureConversation should bind the home workspace onto the unfiled session.
	ensuredSess, err := engine.EnsureConversation(ctx, "bot-legacy-unfiled")
	if err != nil {
		t.Fatalf("EnsureConversation legacy bot: %v", err)
	}
	if ensuredSess.WorkspaceID == nil || *ensuredSess.WorkspaceID == "" {
		t.Fatalf("expected EnsureConversation to bind home workspace on legacy unfiled session")
	}
	homeWSID := *ensuredSess.WorkspaceID

	// Now simulate a second unfiled legacy bot that calls pa.delegate directly without EnsureConversation first.
	legacySess2, err := db.Sessions().Create(ctx, storage.Session{
		ID:                 "sess-legacy-delegate",
		AgentID:            ptrStr("agent-claude"),
		Executor:           "claude",
		Name:               ptrStr("Legacy Delegate Bot"),
		Status:             "running",
		SessionType:        "manager",
		CreatedByActorKind: ptrStr("internal_session"),
		CreatedByActorID:   ptrStr("bot:bot-legacy-delegate"),
	})
	if err != nil {
		t.Fatalf("seed legacy session 2: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO pa_bots (id, name, agent_id, session_id, instructions, paused, allow_external_channels, mcp_opt_outs_json)
		VALUES ('bot-legacy-delegate', 'Legacy Delegate Bot', 'agent-claude', ?, 'Delegate tasks', 0, 0, '[]')
	`, legacySess2.ID); err != nil {
		t.Fatalf("seed legacy bot 2: %v", err)
	}

	delRes, err := engine.Delegate(ctx, "bot-legacy-delegate", pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard"},
		Title:        "Fix build",
		Spec:         "Run go test",
		Reason:       "Verify legacy unfiled bot delegation",
	})
	if err != nil {
		t.Fatalf("Delegate on legacy unfiled bot should succeed via home workspace fallback, got: %v", err)
	}
	workerSess, err := db.Sessions().Get(ctx, delRes.SessionID)
	if err != nil {
		t.Fatalf("get worker session: %v", err)
	}
	expectedHomePath := filepath.Clean(pa.BotHomeDir(dataDir, "bot-legacy-delegate"))
	if workerSess.WorkspaceID == nil || *workerSess.WorkspaceID == "" || *workerSess.WorkspaceID == "ws-1" || *workerSess.WorkspaceID == homeWSID {
		t.Fatalf("unexpected worker workspace_id: %v", workerSess.WorkspaceID)
	}
	workerWS, err := db.Workspaces().Get(ctx, *workerSess.WorkspaceID)
	if err != nil {
		t.Fatalf("get worker workspace: %v", err)
	}
	if filepath.Clean(workerWS.Path) != expectedHomePath {
		t.Fatalf("expected worker to inherit bot home %q, got %q", expectedHomePath, workerWS.Path)
	}
}

func TestPatchBotWorkspaceUpdatesSessionAndResetsNativeSession(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)

	ws2, err := db.Workspaces().Create(ctx, storage.Workspace{
		ID:   "ws-target-2",
		Name: "Target Repo",
		Path: filepath.Join(t.TempDir(), "target-repo"),
	})
	if err != nil {
		t.Fatalf("create ws-target-2: %v", err)
	}

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID:      "bot-ws-patch",
		Name:    "Patchable Bot",
		AgentID: "agent-claude",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	if bot.HomeWorkspaceID == nil || *bot.HomeWorkspaceID == "" {
		t.Fatalf("expected initial homeWorkspaceId")
	}
	initialHomeID := *bot.HomeWorkspaceID

	// Seed a native_session_id so we can verify workspace move clears it.
	if _, err := db.Writer().ExecContext(ctx,
		`UPDATE sessions SET native_session_id = 'native-old-1' WHERE id = ?`,
		bot.SessionID,
	); err != nil {
		t.Fatalf("seed native_session_id: %v", err)
	}

	mux := http.NewServeMux()
	engine.RegisterRoutes(mux)

	patchBot := func(body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPatch, "/api/pa/bots/"+bot.ID, bytes.NewBufferString(body))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		return rec
	}

	// 1. Move to project workspace ws-target-2.
	rec := patchBot(`{"workspaceId":"` + ws2.ID + `"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("PATCH workspaceId status=%d body=%s", rec.Code, rec.Body.String())
	}
	var resp1 struct {
		Bot pa.Bot `json:"bot"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp1); err != nil {
		t.Fatalf("decode PATCH response: %v", err)
	}
	if resp1.Bot.WorkspaceID == nil || *resp1.Bot.WorkspaceID != ws2.ID {
		t.Fatalf("expected returned bot.workspaceId=%q, got %v", ws2.ID, resp1.Bot.WorkspaceID)
	}
	sessAfter1, err := db.Sessions().Get(ctx, bot.SessionID)
	if err != nil {
		t.Fatalf("get session after PATCH: %v", err)
	}
	if sessAfter1.WorkspaceID == nil || *sessAfter1.WorkspaceID != ws2.ID {
		t.Fatalf("expected session workspace_id=%q, got %v", ws2.ID, sessAfter1.WorkspaceID)
	}
	if sessAfter1.NativeSessionID != nil && *sessAfter1.NativeSessionID != "" {
		t.Fatalf("expected native_session_id cleared after workspace move, got %q", *sessAfter1.NativeSessionID)
	}

	// 2. Patching unrelated field (instructions) preserves workspaceId.
	recInstr := patchBot(`{"instructions":"Updated charter"}`)
	if recInstr.Code != http.StatusOK {
		t.Fatalf("PATCH instructions status=%d body=%s", recInstr.Code, recInstr.Body.String())
	}
	var respInstr struct {
		Bot pa.Bot `json:"bot"`
	}
	_ = json.Unmarshal(recInstr.Body.Bytes(), &respInstr)
	if respInstr.Bot.WorkspaceID == nil || *respInstr.Bot.WorkspaceID != ws2.ID {
		t.Fatalf("expected workspaceId preserved on instructions patch, got %v", respInstr.Bot.WorkspaceID)
	}

	// 3. Reject nonexistent workspace with 404.
	recBad := patchBot(`{"workspaceId":"ws-does-not-exist"}`)
	if recBad.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown workspaceId, got %d body=%s", recBad.Code, recBad.Body.String())
	}

	// 4. Clear workspace back to Bot Home using workspaceId: null.
	if _, err := db.Writer().ExecContext(ctx,
		`UPDATE sessions SET native_session_id = 'native-old-2' WHERE id = ?`,
		bot.SessionID,
	); err != nil {
		t.Fatalf("seed native_session_id 2: %v", err)
	}
	recHome := patchBot(`{"workspaceId":null}`)
	if recHome.Code != http.StatusOK {
		t.Fatalf("PATCH workspaceId=null status=%d body=%s", recHome.Code, recHome.Body.String())
	}
	var respHome struct {
		Bot pa.Bot `json:"bot"`
	}
	_ = json.Unmarshal(recHome.Body.Bytes(), &respHome)
	if respHome.Bot.WorkspaceID != nil {
		t.Fatalf("expected workspaceId=nil after reset to home, got %q", *respHome.Bot.WorkspaceID)
	}
	if respHome.Bot.HomeWorkspaceID == nil || *respHome.Bot.HomeWorkspaceID != initialHomeID {
		t.Fatalf("expected homeWorkspaceId=%q, got %v", initialHomeID, respHome.Bot.HomeWorkspaceID)
	}
	sessAfterHome, err := db.Sessions().Get(ctx, bot.SessionID)
	if err != nil {
		t.Fatalf("get session after reset to home: %v", err)
	}
	if sessAfterHome.WorkspaceID == nil || *sessAfterHome.WorkspaceID != initialHomeID {
		t.Fatalf("expected session workspace_id reset to home %q, got %v", initialHomeID, sessAfterHome.WorkspaceID)
	}
	if sessAfterHome.NativeSessionID != nil && *sessAfterHome.NativeSessionID != "" {
		t.Fatalf("expected native_session_id cleared after reset to home, got %q", *sessAfterHome.NativeSessionID)
	}
}

func TestBotTurnOriginsPropagatedToUserMessageAndPAEvents(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID:      "bot-origins",
		Name:    "Origin Bot",
		AgentID: "agent-claude",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	if err := engine.SetChannelEpochReady(ctx, bot.ID, true); err != nil {
		t.Fatalf("SetChannelEpochReady: %v", err)
	}

	// 1. DM message
	dmDeliv, err := engine.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text:       "hello from dm",
		TurnSource: "dm",
	})
	if err != nil {
		t.Fatalf("SendBotMessage dm: %v", err)
	}
	_, _ = engine.DrainBotQueue(ctx, bot.ID)

	// 2. Channel message with channel name
	chDeliv, err := engine.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text:        "hello from channel",
		TurnSource:  "channel",
		ChannelID:   "conv_release",
		ChannelName: "release",
		Epoch:       "1",
	})
	if err != nil {
		t.Fatalf("SendBotMessage channel: %v", err)
	}
	_, _ = engine.DrainBotQueue(ctx, bot.ID)

	// 3. Schedule message (via sched-deliv- prefix)
	schedDeliv, err := engine.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text:       "nightly check",
		TurnSource: "dm",
		DeliveryID: "sched-deliv-run-99",
	})
	if err != nil {
		t.Fatalf("SendBotMessage schedule: %v", err)
	}
	_, _ = engine.DrainBotQueue(ctx, bot.ID)

	// Verify stored user_message events carry origin and delivery_id.
	rows, err := db.Reader().QueryContext(ctx, `
		SELECT data FROM events WHERE session_id = ? AND type = 'user_message' ORDER BY rowid ASC
	`, bot.SessionID)
	if err != nil {
		t.Fatalf("query user_message events: %v", err)
	}
	defer rows.Close()

	var payloads []map[string]any
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err != nil {
			t.Fatalf("scan event data: %v", err)
		}
		var obj map[string]any
		if err := json.Unmarshal([]byte(raw), &obj); err != nil {
			t.Fatalf("unmarshal event data: %v", err)
		}
		payloads = append(payloads, obj)
	}
	if len(payloads) != 3 {
		t.Fatalf("expected 3 user_message events, got %d", len(payloads))
	}
	if payloads[0]["delivery_id"] != dmDeliv.DeliveryID {
		t.Fatalf("expected dm delivery_id %q, got %v", dmDeliv.DeliveryID, payloads[0]["delivery_id"])
	}
	if orig, _ := payloads[0]["origin"].(map[string]any); orig["kind"] != "dm" {
		t.Fatalf("expected dm origin, got %+v", payloads[0]["origin"])
	}
	if payloads[1]["delivery_id"] != chDeliv.DeliveryID {
		t.Fatalf("expected channel delivery_id %q, got %v", chDeliv.DeliveryID, payloads[1]["delivery_id"])
	}
	if orig, _ := payloads[1]["origin"].(map[string]any); orig["kind"] != "channel" || orig["channelName"] != "release" {
		t.Fatalf("expected channel origin with channelName=release, got %+v", payloads[1]["origin"])
	}
	if payloads[2]["delivery_id"] != schedDeliv.DeliveryID {
		t.Fatalf("expected schedule delivery_id %q, got %v", schedDeliv.DeliveryID, payloads[2]["delivery_id"])
	}
	if orig, _ := payloads[2]["origin"].(map[string]any); orig["kind"] != "automation" || orig["runId"] != "run-99" {
		t.Fatalf("expected automation origin with runId=run-99, got %+v", payloads[2]["origin"])
	}

	// Verify GET /api/pa/bots/{id}/events emits camelCase + snake_case payload keys.
	mux := http.NewServeMux()
	engine.RegisterRoutes(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/pa/bots/"+bot.ID+"/events", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET events status=%d body=%s", rec.Code, rec.Body.String())
	}
	var evResp struct {
		Events []struct {
			Source  string         `json:"source"`
			Payload map[string]any `json:"payload"`
		} `json:"events"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &evResp); err != nil {
		t.Fatalf("decode events response: %v", err)
	}
	foundDM, foundChan, foundSched := false, false, false
	for _, ev := range evResp.Events {
		if ev.Payload["deliveryId"] == dmDeliv.DeliveryID && ev.Payload["channelKind"] == "dm" {
			foundDM = true
		}
		if ev.Payload["deliveryId"] == chDeliv.DeliveryID && ev.Payload["channelName"] == "release" && ev.Payload["channel_name"] == "release" {
			foundChan = true
		}
		if ev.Payload["deliveryId"] == schedDeliv.DeliveryID && ev.Source == "schedule" {
			foundSched = true
		}
	}
	if !foundDM || !foundChan || !foundSched {
		t.Fatalf("expected DM/channel/schedule pa_events wire metadata, got foundDM=%v foundChan=%v foundSched=%v events=%+v",
			foundDM, foundChan, foundSched, evResp.Events)
	}
}

func ptrStr(s string) *string { return &s }
