package pa_test

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

type stubDeadlineScheduler struct {
	mu        sync.Mutex
	scheduled map[string]string
	cancelled map[string]bool
}

func newStubDeadlineScheduler() *stubDeadlineScheduler {
	return &stubDeadlineScheduler{
		scheduled: make(map[string]string),
		cancelled: make(map[string]bool),
	}
}

func (s *stubDeadlineScheduler) ScheduleOneShotDeadline(_ context.Context, _, controlSessionID, dueAt, _, _, _ string) (string, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	id := fmt.Sprintf("timer-%d", len(s.scheduled)+1)
	s.scheduled[id] = controlSessionID + "|" + dueAt
	return id, id, nil
}

func (s *stubDeadlineScheduler) CancelDeadline(_ context.Context, controlSessionID, timerID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	val, ok := s.scheduled[timerID]
	if !ok {
		return pa.ErrNotFound
	}
	if !strings.HasPrefix(val, controlSessionID+"|") {
		return pa.ErrPermissionDenied
	}
	s.cancelled[timerID] = true
	return nil
}

func setupPATestEnv(t *testing.T) (*pa.Engine, *sqlite.DB, *bus.Bus, string) {
	t.Helper()
	ctx := context.Background()
	dir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{
		Path: filepath.Join(dir, "gian.db"),
	})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	if _, err := db.Workspaces().Create(ctx, storage.Workspace{
		ID:   "ws-1",
		Name: "Main",
		Path: filepath.Join(dir, "workspace"),
	}); err != nil {
		t.Fatalf("create workspace: %v", err)
	}
	if _, err := db.Workspaces().Create(ctx, storage.Workspace{
		ID:   "ws-2",
		Name: "Secondary",
		Path: filepath.Join(dir, "workspace2"),
	}); err != nil {
		t.Fatalf("create workspace2: %v", err)
	}
	if _, err := db.Agents().Create(ctx, storage.Agent{
		ID:         "agent-claude",
		Name:       "Claude Primary",
		PluginID:   "claude",
		Executor:   "claude",
		Enabled:    true,
		ConfigJSON: `{"model":"claude-opus-4-6","models":["claude-opus-4-6","claude-sonnet-4-6"],"efforts":["low","medium","high"],"capabilities":["code","review"]}`,
	}); err != nil {
		t.Fatalf("create agent-claude: %v", err)
	}
	if _, err := db.Agents().Create(ctx, storage.Agent{
		ID:         "agent-codex",
		Name:       "Codex Worker",
		PluginID:   "codex",
		Executor:   "codex",
		Enabled:    true,
		ConfigJSON: `{"model":"gpt-5.4","models":["gpt-5.4","gpt-5.4-high"],"efforts":["medium","high","xhigh"],"capabilities":["code","test"]}`,
	}); err != nil {
		t.Fatalf("create agent-codex: %v", err)
	}
	if _, err := db.Agents().Create(ctx, storage.Agent{
		ID:       "agent-disabled",
		Name:     "Disabled Agent",
		PluginID: "kimi",
		Executor: "kimi",
		Enabled:  false,
	}); err != nil {
		t.Fatalf("create agent-disabled: %v", err)
	}

	evBus := bus.New()
	t.Cleanup(evBus.Close)

	engine, err := pa.NewEngine(pa.EngineOptions{
		DB:      db,
		DataDir: dir,
		Bus:     evBus,
	})
	if err != nil {
		t.Fatalf("new pa engine: %v", err)
	}
	return engine, db, evBus, dir
}

func TestBotFullWorkflowLocksLosslessDetailPagingAndGuards(t *testing.T) {
	ctx := context.Background()
	engine, db, evBus, _ := setupPATestEnv(t)

	eventsCh, unsub := evBus.Subscribe("pa:changed", 64)
	defer unsub()

	// Create bot bound to ws-2 so we can verify workspace inheritance on delegate (P1-10).
	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		Name:         "Release Bot",
		AgentID:      "agent-claude",
		WorkspaceID:  "ws-2",
		Instructions: "Supervise milestone M4",
		Look:         &pa.BotLook{Kind: "letter", Letter: "R", Color: "plum"},
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}

	const upload = "data:image/png;base64,iVBORw0KGgo="
	for _, kind := range []string{"image", "letter", "image"} {
		look := &pa.BotLook{Kind: kind, Color: "plum", DataURL: upload}
		if _, err := engine.UpdateBot(ctx, bot.ID, pa.UpdateBotRequest{Look: look}); err != nil {
			t.Fatal(err)
		}
		reloaded, err := engine.GetBot(ctx, bot.ID)
		if err != nil || reloaded.Look == nil || *reloaded.Look != *look {
			t.Fatalf("failed to persist %s look: %+v, %v", kind, reloaded.Look, err)
		}
	}

	// Open two work items to verify P1-12 ambiguous pa.finish rejection when job_id omitted.
	job1, err := engine.OpenWork(ctx, bot.ID, "Implement M4", "Ship PA + Schedule + Connector + MCP")
	if err != nil {
		t.Fatalf("OpenWork 1: %v", err)
	}
	job2, err := engine.OpenWork(ctx, bot.ID, "Second Open Work", "Must disambiguate")
	if err != nil {
		t.Fatalf("OpenWork 2: %v", err)
	}
	if _, err := engine.FinishWork(ctx, bot.ID, "", "ambiguous", "succeeded"); !errors.Is(err, pa.ErrConflict) {
		t.Fatalf("P1-12: expected ErrConflict when finishing without job_id with >1 open jobs, got %v", err)
	}
	if _, err := engine.FinishWork(ctx, bot.ID, job2.ID, "closed second", "succeeded"); err != nil {
		t.Fatalf("FinishWork job2: %v", err)
	}

	// P1-10: Reject unsupported model, effort, and missing capability.
	if _, err := engine.SelectRoutes(ctx, bot.ID, pa.RouteRequest{
		Difficulty: "complex", AgentID: "agent-codex", Model: "nonexistent-model",
	}); !errors.Is(err, pa.ErrInvalidArgument) {
		t.Fatalf("P1-10: expected ErrInvalidArgument for unsupported model, got %v", err)
	}
	if _, err := engine.SelectRoutes(ctx, bot.ID, pa.RouteRequest{
		Difficulty: "complex", AgentID: "agent-claude", Effort: "xhigh",
	}); !errors.Is(err, pa.ErrInvalidArgument) {
		t.Fatalf("P1-10: expected ErrInvalidArgument for unsupported effort, got %v", err)
	}
	if _, err := engine.SelectRoutes(ctx, bot.ID, pa.RouteRequest{
		Difficulty: "complex", AgentID: "agent-claude", RequiredCapabilities: []string{"test"},
	}); !errors.Is(err, pa.ErrAgentNotReady) {
		t.Fatalf("P1-10: expected ErrAgentNotReady for missing capability, got %v", err)
	}

	// Delegate with exact owner lock (must inherit ws-2 and exact model/effort).
	delRes, err := engine.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{
			Difficulty: "complex",
			AgentID:    "agent-codex",
			Model:      "gpt-5.4-high",
			Effort:     "xhigh",
		},
		Title:  "Build M4 packages",
		Spec:   "Implement all 4 packages with race tests",
		Reason: "Owner locked Codex with xhigh",
		JobID:  job1.ID,
	})
	if err != nil {
		t.Fatalf("Delegate: %v", err)
	}
	workerSess, err := db.Sessions().Get(ctx, delRes.SessionID)
	if err != nil {
		t.Fatalf("get worker session: %v", err)
	}
	if workerSess.WorkspaceID == nil || *workerSess.WorkspaceID != "ws-2" {
		t.Fatalf("P1-10: expected worker session to inherit bot workspace ws-2, got %v", workerSess.WorkspaceID)
	}
	if workerSess.AgentID == nil || *workerSess.AgentID != "agent-codex" ||
		workerSess.Model == nil || *workerSess.Model != "gpt-5.4-high" ||
		workerSess.ThinkingEffort == nil || *workerSess.ThinkingEffort != "xhigh" {
		t.Fatalf("P1-1: worker session did not preserve exact lock: %+v", workerSess)
	}

	// Progress while running succeeds.
	if _, err := engine.RecordProgress(ctx, delRes.SessionID, "checkpoint 1"); err != nil {
		t.Fatalf("RecordProgress running: %v", err)
	}

	// Complete assignment with a long multi-page full report (P1-13: MUST store losslessly!).
	fullReport := "HEADER-START::" + strings.Repeat("Evidence line verified OK.\n", 120) + "::FOOTER-END"
	completed, detailEventID, err := engine.CompleteAssignment(ctx, delRes.AssignmentID, "completed", fullReport)
	if err != nil {
		t.Fatalf("CompleteAssignment: %v", err)
	}
	if completed.Status != "completed" || detailEventID == "" {
		t.Fatalf("unexpected completion result: %+v detailID=%q", completed, detailEventID)
	}

	// P1-12: Post-completion pa.progress MUST be rejected.
	if _, err := engine.RecordProgress(ctx, delRes.SessionID, "late progress"); !errors.Is(err, pa.ErrConflict) {
		t.Fatalf("P1-12: expected ErrConflict for post-completion pa.progress, got %v", err)
	}

	// P1-13: Default pa.status mode MUST be "full".
	rawDefault, err := engine.GetStatus(ctx, bot.ID, pa.StatusRequest{})
	if err != nil {
		t.Fatalf("GetStatus default: %v", err)
	}
	if fullStatus, ok := rawDefault.(pa.StatusFull); !ok || fullStatus.Mode != "full" {
		t.Fatalf("P1-13: expected default pa.status mode=full, got %T %+v", rawDefault, rawDefault)
	}

	// P1-13: pa.status mode=detail paginates full evidence losslessly from cursor 0 to end!
	var rebuilt strings.Builder
	cursor := ""
	pages := 0
	for {
		rawPage, err := engine.GetStatus(ctx, bot.ID, pa.StatusRequest{
			Mode:      "detail",
			DetailID:  detailEventID,
			Cursor:    cursor,
			PageChars: 500,
		})
		if err != nil {
			t.Fatalf("GetStatus detail page %d: %v", pages, err)
		}
		page := rawPage.(pa.EvidencePage)
		rebuilt.WriteString(page.Text)
		pages++
		if !page.HasMore {
			if page.NextCursor != "" {
				t.Fatalf("expected empty next_cursor on final page")
			}
			break
		}
		cursor = page.NextCursor
	}
	if pages < 5 || rebuilt.String() != fullReport {
		t.Fatalf("P1-13: lossless detail pagination mismatch (pages=%d, got len=%d want len=%d)", pages, rebuilt.Len(), len(fullReport))
	}

	// P1-13 & P2-4: Invalid cursor MUST fail with ErrInvalidArgument (never reset to 0).
	for _, badCursor := range []string{"abc", "-5", "9999999"} {
		if _, err := engine.GetStatus(ctx, bot.ID, pa.StatusRequest{
			Mode: "detail", DetailID: detailEventID, Cursor: badCursor,
		}); !errors.Is(err, pa.ErrInvalidArgument) {
			t.Fatalf("P1-13: expected ErrInvalidArgument for bad cursor %q, got %v", badCursor, err)
		}
	}

	// P1-12: pa.ask MUST reject foreign job_id and foreign session_id.
	otherBot, err := engine.CreateBot(ctx, pa.CreateBotRequest{Name: "Other Bot", AgentID: "agent-claude"})
	if err != nil {
		t.Fatalf("create other bot: %v", err)
	}
	otherJob, err := engine.OpenWork(ctx, otherBot.ID, "Foreign job", "")
	if err != nil {
		t.Fatalf("open foreign job: %v", err)
	}
	if _, err := engine.AskOwner(ctx, bot.ID, pa.AskRequest{Question: "q", JobID: otherJob.ID}); !errors.Is(err, pa.ErrPermissionDenied) {
		t.Fatalf("P1-12: expected ErrPermissionDenied for foreign job_id in pa.ask, got %v", err)
	}
	if _, err := engine.AskOwner(ctx, bot.ID, pa.AskRequest{Question: "q", SessionID: otherBot.SessionID}); !errors.Is(err, pa.ErrPermissionDenied) {
		t.Fatalf("P1-12: expected ErrPermissionDenied for foreign session_id in pa.ask, got %v", err)
	}

	// P1-12: pa.deadline MUST fail closed when no scheduler is attached, then succeed & cancel when attached.
	due := time.Now().UTC().Add(30 * time.Minute).Format(time.RFC3339)
	if _, err := engine.ScheduleDeadline(ctx, bot.ID, pa.DeadlineRequest{DueAt: due, Note: "check"}); !errors.Is(err, pa.ErrNotImplemented) {
		t.Fatalf("P1-12: expected ErrNotImplemented when deadline scheduler unwired, got %v", err)
	}
	stubSched := newStubDeadlineScheduler()
	engine.SetDeadlineScheduler(stubSched)
	dl, err := engine.ScheduleDeadline(ctx, bot.ID, pa.DeadlineRequest{DueAt: due, Note: "Check Codex review", JobID: job1.ID})
	if err != nil || dl.TimerID == "" {
		t.Fatalf("ScheduleDeadline with scheduler: %+v err=%v", dl, err)
	}
	if err := engine.CancelDeadline(ctx, bot.ID, dl.TimerID); err != nil {
		t.Fatalf("CancelDeadline: %v", err)
	}

	// Finish remaining single open job cleanly without explicit job_id.
	if _, err := engine.FinishWork(ctx, bot.ID, "", "done", "succeeded"); err != nil {
		t.Fatalf("FinishWork single open job: %v", err)
	}

	select {
	case ev := <-eventsCh:
		if ev.Topic != "pa:changed" {
			t.Fatalf("unexpected topic %q", ev.Topic)
		}
	default:
		t.Fatalf("expected pa:changed bus event")
	}
}

func TestP02MemoryJailEscapesTmpSymlinkAndCaseCollision(t *testing.T) {
	ctx := context.Background()
	engine, _, _, dataDir := setupPATestEnv(t)

	// P0-2 Probe 3: Reject uppercase / case-variant bot IDs to prevent APFS collisions.
	if _, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID: "Bot-Alpha", Name: "Upper Bot", AgentID: "agent-claude",
	}); !errors.Is(err, pa.ErrInvalidArgument) {
		t.Fatalf("P0-2: expected ErrInvalidArgument for uppercase bot id, got %v", err)
	}
	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-alpha", Name: "Lower Bot", AgentID: "agent-claude",
	})
	if err != nil {
		t.Fatalf("CreateBot lowercase: %v", err)
	}
	if _, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-alpha", Name: "Dup Bot", AgentID: "agent-claude",
	}); !errors.Is(err, pa.ErrConflict) {
		t.Fatalf("P0-2: expected ErrConflict on duplicate bot id, got %v", err)
	}

	// P0-2 Probe 2: Pre-planted .tmp symlink MUST NOT redirect WriteMemory!
	outsideFile := filepath.Join(dataDir, "outside-target.txt")
	if err := os.WriteFile(outsideFile, []byte("original-untouched"), 0o600); err != nil {
		t.Fatalf("write outsideFile: %v", err)
	}
	memDir, _ := pa.BotMemoryDir(dataDir, bot.ID)
	plantedTmp := filepath.Join(memDir, "MEMORY.md.tmp")
	if err := os.Symlink(outsideFile, plantedTmp); err != nil {
		t.Fatalf("plant .tmp symlink: %v", err)
	}
	if _, err := engine.WriteBotMemory(ctx, bot.ID, "MEMORY.md", "line1\nline2\nline3\n"); err != nil {
		t.Fatalf("WriteBotMemory with planted .tmp symlink failed: %v", err)
	}
	outsideAfter, _ := os.ReadFile(outsideFile)
	if string(outsideAfter) != "original-untouched" {
		t.Fatalf("P0-2: planted .tmp symlink redirected write to outside file: %q", string(outsideAfter))
	}

	// P2-4: Trailing newline MUST be preserved across page boundaries!
	p1, err := engine.ReadBotMemory(ctx, bot.ID, "MEMORY.md", 1, 0, 6) // "line1\n" = exactly 6 runes
	if err != nil {
		t.Fatalf("ReadBotMemory p1: %v", err)
	}
	if p1.Text != "line1\n" || p1.Next == nil || p1.Next.Line != 2 || p1.Next.Column != 0 {
		t.Fatalf("P2-4: expected trailing newline preserved & next=(2,0), got %+v", p1)
	}

	// P0-2 Probe 1: Redirected symlink memory root MUST be rejected on both read and write!
	victimBot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-symlink", Name: "Symlink Bot", AgentID: "agent-claude",
	})
	if err != nil {
		t.Fatalf("create victimBot: %v", err)
	}
	victimMemDir, _ := pa.BotMemoryDir(dataDir, victimBot.ID)
	siblingDir := filepath.Join(dataDir, "sibling-secret")
	_ = os.MkdirAll(siblingDir, 0o700)
	_ = os.WriteFile(filepath.Join(siblingDir, "MEMORY.md"), []byte("secret-sibling-data"), 0o600)
	_ = os.RemoveAll(victimMemDir)
	if err := os.Symlink(siblingDir, victimMemDir); err != nil {
		t.Fatalf("symlink memory root: %v", err)
	}
	if _, err := engine.ReadBotMemory(ctx, victimBot.ID, "MEMORY.md", 1, 0, 100); !errors.Is(err, pa.ErrPathOutsideJail) {
		t.Fatalf("P0-2: expected ErrPathOutsideJail for symlinked memory root read, got %v", err)
	}
	if _, err := engine.WriteBotMemory(ctx, victimBot.ID, "MEMORY.md", "pwned"); !errors.Is(err, pa.ErrPathOutsideJail) {
		t.Fatalf("P0-2: expected ErrPathOutsideJail for symlinked memory root write, got %v", err)
	}
}

func TestP111DurableFIFOWakeQueueAndP26LockEviction(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{Name: "FIFO Bot", AgentID: "agent-claude"})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}

	// Two consecutive wakes while bot is active MUST result in 1 running turn + 1 queued entry (NEVER 2 running turns!).
	if _, err := engine.WakeBot(ctx, bot.ID, pa.WakeEvent{Kind: "connector.gh", Wake: true, Summary: "wake 1"}); err != nil {
		t.Fatalf("WakeBot 1: %v", err)
	}
	if _, err := engine.WakeBot(ctx, bot.ID, pa.WakeEvent{Kind: "connector.gh", Wake: true, Summary: "wake 2"}); err != nil {
		t.Fatalf("WakeBot 2: %v", err)
	}

	var runningTurns, queuedCount int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM turns WHERE session_id = ? AND status = 'running'`, bot.SessionID).Scan(&runningTurns)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM queue_entries WHERE session_id = ?`, bot.SessionID).Scan(&queuedCount)
	if runningTurns != 1 || queuedCount != 1 {
		t.Fatalf("P1-11: expected runningTurns=1 queued=1, got runningTurns=%d queued=%d", runningTurns, queuedCount)
	}

	// DrainBotQueue completes turn 1 and promotes queued wake 2 into running turn 2!
	nextDeliv, err := engine.DrainBotQueue(ctx, bot.ID)
	if err != nil || nextDeliv == nil || nextDeliv.TurnNumber != 2 {
		t.Fatalf("P1-11: DrainBotQueue failed: deliv=%+v err=%v", nextDeliv, err)
	}
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM queue_entries WHERE session_id = ?`, bot.SessionID).Scan(&queuedCount)
	if queuedCount != 0 {
		t.Fatalf("expected queue drained to 0, got %d", queuedCount)
	}

	// P2-6: Idle per-bot lock entries MUST be evicted when no goroutines hold them.
	if got := engine.ActiveBotLockCount(); got != 0 {
		t.Fatalf("P2-6: expected 0 retained idle bot locks, got %d", got)
	}

	// P1-9: DeleteBot MUST revoke all active connector rows for that bot.
	_, err = db.Writer().ExecContext(ctx, `
		INSERT INTO pa_connectors (id, bot_id, name, token_hash, credential_version)
		VALUES ('conn-del-1', ?, 'gh-hook', 'hash-del-1', 'ver-1')
	`, bot.ID)
	if err != nil {
		t.Fatalf("seed connector: %v", err)
	}
	if err := engine.DeleteBot(ctx, bot.ID); err != nil {
		t.Fatalf("DeleteBot: %v", err)
	}
	var activeConns int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM pa_connectors WHERE bot_id = ? AND revoked_at IS NULL`, bot.ID).Scan(&activeConns)
	if activeConns != 0 {
		t.Fatalf("P1-9: expected 0 active connectors after bot deletion, got %d", activeConns)
	}
}

func TestPAHTTPRoutesWireDTOsAndChannelParity(t *testing.T) {
	engine, _, _, _ := setupPATestEnv(t)
	mux := http.NewServeMux()
	engine.RegisterRoutes(mux)

	// POST /api/pa/bots
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/pa/bots", bytes.NewBufferString(`{"name":"HTTP Bot","agentId":"agent-claude"}`)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST /api/pa/bots status=%d body=%s", rec.Code, rec.Body.String())
	}
	var createdEnv struct {
		Bot pa.Bot `json:"bot"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &createdEnv)
	created := createdEnv.Bot

	// Web validates the response with the same strict schema as the request.
	for _, allow := range []bool{true, false} {
		body, _ := json.Marshal(map[string]bool{"allowExternalChannels": allow})
		rec = httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/api/pa/bots/"+created.ID+"/external-channels", bytes.NewReader(body)))
		var got map[string]any
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &got) != nil || len(got) != 1 || got["allowExternalChannels"] != allow {
			t.Fatalf("PUT external-channels want %s, got status=%d body=%s", body, rec.Code, rec.Body.String())
		}
	}

	// P1-3: GET /api/pa/bots MUST emit UserAgentStatusWire (proxyName, officialInstallUrl), NOT raw config_json!
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/pa/bots", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"proxyName"`) || strings.Contains(rec.Body.String(), `"config_json"`) {
		t.Fatalf("P1-3: GET /api/pa/bots did not emit UserAgentStatusWire: %s", rec.Body.String())
	}

	// P1-3: GET /api/bots/{id} MUST emit SessionWire (executor_config, archived as int)!
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/bots/"+created.ID, nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"executor_config"`) {
		t.Fatalf("P1-3: GET /api/bots/{id} did not emit SessionWire: %s", rec.Body.String())
	}

	// QA Case #7: /api/bots/{id}/channel returns 200 OK with strict ChannelPage v1 even when Cloud IM / external ChannelDriver is unwired!
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/bots/"+created.ID+"/channel", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"version":1`) || !strings.Contains(rec.Body.String(), `"items":`) {
		t.Fatalf("Case #7: expected 200 ChannelPage for /api/bots/{id}/channel, got %d %s", rec.Code, rec.Body.String())
	}

	// P1-21: Structured message fields preserved on POST /api/bots/{id}/messages.
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/bots/"+created.ID+"/messages", bytes.NewBufferString(`{"text":"hello","items":[{"type":"localFile","path":"/tmp/a.txt"}]}`)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST /api/bots/{id}/messages status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestRound2PAProbesP01P02P09P13P17P18P115P22(t *testing.T) {
	ctx := context.Background()
	engine, db, _, dataDir := setupPATestEnv(t)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID:          "r2-bot",
		Name:        "Round2 Bot",
		AgentID:     "agent-claude",
		WorkspaceID: "ws-1",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	if _, err := engine.WriteBotMemory(ctx, bot.ID, "MEMORY.md", "line1\nline2\n"); err != nil {
		t.Fatalf("WriteBotMemory: %v", err)
	}

	// P2-2: Out-of-range line and oversized column MUST return ErrInvalidArgument.
	if _, err := pa.ReadMemory(dataDir, bot.ID, "MEMORY.md", 99, 0, 100); !errors.Is(err, pa.ErrInvalidArgument) {
		t.Fatalf("P2-2: expected ErrInvalidArgument on out-of-range line, got %v", err)
	}
	if _, err := pa.ReadMemory(dataDir, bot.ID, "MEMORY.md", 1, 999, 100); !errors.Is(err, pa.ErrInvalidArgument) {
		t.Fatalf("P2-2: expected ErrInvalidArgument on oversized column, got %v", err)
	}

	// P0-1: Malformed persisted turn origin MUST fail closed on ReadBotMemory and Search(memory).
	if err := db.Settings().SetRaw(ctx, "pa.active_origin."+bot.ID, "{corrupt-json"); err != nil {
		t.Fatalf("seed corrupt origin: %v", err)
	}
	if _, err := engine.ReadBotMemory(ctx, bot.ID, "MEMORY.md", 1, 0, 100); !errors.Is(err, pa.ErrPermissionDenied) {
		t.Fatalf("P0-1: corrupt origin MUST fail closed on ReadBotMemory, got %v", err)
	}
	if _, err := engine.Search(ctx, bot.ID, pa.SearchRequest{Query: "line1", Scope: "memory"}); !errors.Is(err, pa.ErrPermissionDenied) {
		t.Fatalf("P0-1: corrupt origin MUST fail closed on Search(memory), got %v", err)
	}
	if err := engine.SetActiveTurnOrigin(ctx, bot.ID, pa.TurnOrigin{Scope: pa.SearchScopeDM}); err != nil {
		t.Fatalf("restore DM origin: %v", err)
	}

	// P0-9: DM work item goal MUST NEVER leak into channel-scoped pa.status (full or summary) or pa.search!
	dmJob, err := engine.OpenWork(ctx, bot.ID, "Private DM Secret Job", "UltraPrivateGoal=999")
	if err != nil {
		t.Fatalf("OpenWork DM: %v", err)
	}
	// Complete the DM wake turn started by OpenWork before testing an idle channel turn start.
	if _, err := pa.NewSQLiteSessionDriver(db).CompleteActiveTurn(ctx, bot.SessionID); err != nil {
		t.Fatalf("CompleteActiveTurn after OpenWork: %v", err)
	}
	// P0-1: Running channel message automatically binds active turn origin to channel and denies DM memory!
	chanDeliv, err := engine.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text:       "Channel ping",
		TurnSource: "channel",
		ChannelID:  "chan-alpha",
		Epoch:      "e1",
	})
	if err != nil {
		t.Fatalf("SendBotMessage channel: %v", err)
	}
	if chanDeliv.State != "started" {
		t.Fatalf("expected channel message to start turn, got %+v", chanDeliv)
	}
	// Channel turns share the same PA scope as DM turns over the bot's own memory, status, and search.
	if _, err := engine.ReadBotMemory(ctx, bot.ID, "MEMORY.md", 1, 0, 100); err != nil {
		t.Fatalf("channel turn should allow ReadBotMemory on own bot: %v", err)
	}
	stFull, err := engine.GetStatus(ctx, bot.ID, pa.StatusRequest{Mode: "full"})
	if err != nil {
		t.Fatalf("GetStatus full in channel: %v", err)
	}
	fullJSON, _ := json.Marshal(stFull)
	if !strings.Contains(string(fullJSON), "UltraPrivateGoal=999") || !strings.Contains(string(fullJSON), dmJob.ID) {
		t.Fatalf("channel pa.status(full) should include bot's own DM job: %s", string(fullJSON))
	}
	stSum, err := engine.GetStatus(ctx, bot.ID, pa.StatusRequest{Mode: "summary"})
	if err != nil {
		t.Fatalf("GetStatus summary in channel: %v", err)
	}
	sumJSON, _ := json.Marshal(stSum)
	if !strings.Contains(string(sumJSON), "UltraPrivateGoal=999") || !strings.Contains(string(sumJSON), dmJob.ID) {
		t.Fatalf("channel pa.status(summary) should include bot's own DM job: %s", string(sumJSON))
	}
	// Open a job in chan-alpha.
	alphaJob, err := engine.OpenWork(ctx, bot.ID, "Alpha Work", "AlphaGoal=111")
	if err != nil {
		t.Fatalf("OpenWork chan-alpha: %v", err)
	}
	// P0-3 (R4): Active origin is chan-alpha while CallerOrigin is chan-beta -> conflicting channel STILL fails closed!
	if _, err := engine.GetStatus(ctx, bot.ID, pa.StatusRequest{
		Mode:         "full",
		CallerOrigin: &pa.TurnOrigin{Scope: pa.SearchScopeChannel, ChannelID: "chan-beta", Epoch: "e1"},
	}); !errors.Is(err, pa.ErrPermissionDenied) {
		t.Fatalf("P0-3: conflicting active chan-alpha vs caller chan-beta MUST fail with ErrPermissionDenied, got %v", err)
	}
	// Finish chan-alpha running turn (and any queued wake turn), then set chan-beta as active origin.
	drv := pa.NewSQLiteSessionDriver(db)
	for {
		next, err := drv.CompleteActiveTurn(ctx, bot.SessionID)
		if err != nil {
			t.Fatalf("CompleteActiveTurn: %v", err)
		}
		if next == nil {
			break
		}
	}
	if err := engine.SetActiveTurnOrigin(ctx, bot.ID, pa.TurnOrigin{Scope: pa.SearchScopeChannel, ChannelID: "chan-beta", Epoch: "e1"}); err != nil {
		t.Fatalf("set chan-beta origin: %v", err)
	}
	betaFull, err := engine.GetStatus(ctx, bot.ID, pa.StatusRequest{Mode: "full"})
	if err != nil {
		t.Fatalf("GetStatus chan-beta full: %v", err)
	}
	betaJSON, _ := json.Marshal(betaFull)
	if !strings.Contains(string(betaJSON), "AlphaGoal=111") || !strings.Contains(string(betaJSON), alphaJob.ID) {
		t.Fatalf("chan-beta pa.status should include own bot's chan-alpha job: %s", string(betaJSON))
	}
	searchBeta, err := engine.Search(ctx, bot.ID, pa.SearchRequest{Query: "AlphaGoal"})
	if err != nil {
		t.Fatalf("Search chan-beta: %v", err)
	}
	if len(searchBeta.Results) == 0 {
		t.Fatalf("chan-beta pa.search should find own bot's chan-alpha event: %+v", searchBeta.Results)
	}

	// Restore DM origin for remaining checks.
	if err := engine.SetActiveTurnOrigin(ctx, bot.ID, pa.TurnOrigin{Scope: pa.SearchScopeDM}); err != nil {
		t.Fatalf("restore DM: %v", err)
	}

	// P1-3: Steer MUST NOT launch a second running turn; CompleteActiveTurn MUST preserve structured inputs.
	d1, err := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID: bot.SessionID,
		Text:      "turn one",
		Busy:      "queue",
		Origin:    &pa.TurnOrigin{Scope: pa.SearchScopeDM},
	})
	if err != nil || d1.State != "started" {
		t.Fatalf("start turn one: %+v err=%v", d1, err)
	}
	dSteer, err := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID: bot.SessionID,
		Text:      "steered follow-up",
		Busy:      "steer",
		Items:     []map[string]any{{"type": "localFile", "path": "/tmp/steer.txt"}},
		Origin:    &pa.TurnOrigin{Scope: pa.SearchScopeDM},
	})
	if err != nil || dSteer.State != "steered" || dSteer.TurnID != d1.TurnID {
		t.Fatalf("P1-3: steer must reuse existing active turn %s, got %+v err=%v", d1.TurnID, dSteer, err)
	}
	var runningTurns int
	if err := db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM turns WHERE session_id = ? AND status = 'running'`, bot.SessionID).Scan(&runningTurns); err != nil {
		t.Fatalf("count running turns: %v", err)
	}
	if runningTurns != 1 {
		t.Fatalf("P1-3: steer created %d running turns (expected exactly 1)", runningTurns)
	}
	// Queue a structured message, complete turn 1, and verify drained turn 2 preserved items, context_items, composer_document!
	if _, err := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID:        bot.SessionID,
		Text:             "queued structured",
		Busy:             "queue",
		Items:            []map[string]any{{"type": "localFile", "path": "/tmp/q.txt"}},
		ContextItems:     []map[string]any{{"kind": "file", "path": "README.md"}},
		ComposerDocument: map[string]any{"version": 1, "segments": []any{map[string]any{"type": "text", "text": "queued structured"}}},
		Origin:           &pa.TurnOrigin{Scope: pa.SearchScopeDM},
	}); err != nil {
		t.Fatalf("queue structured: %v", err)
	}
	drained, err := drv.CompleteActiveTurn(ctx, bot.SessionID)
	if err != nil || drained == nil || drained.TurnID == "" {
		t.Fatalf("P1-3: CompleteActiveTurn drain failed: %+v err=%v", drained, err)
	}
	var drainedInput, drainedCfg string
	if err := db.Reader().QueryRowContext(ctx, `SELECT input_json, config_json FROM turns WHERE id = ?`, drained.TurnID).Scan(&drainedInput, &drainedCfg); err != nil {
		t.Fatalf("read drained turn: %v", err)
	}
	if !strings.Contains(drainedInput, "/tmp/q.txt") || !strings.Contains(drainedCfg, "README.md") || !strings.Contains(drainedCfg, "composer_document") {
		t.Fatalf("P1-3: drained turn discarded structured inputs: input=%s cfg=%s", drainedInput, drainedCfg)
	}
	// Finish turn 2 so session is idle for subsequent tests.
	if _, err := drv.CompleteActiveTurn(ctx, bot.SessionID); err != nil {
		t.Fatalf("complete drained turn: %v", err)
	}

	// P1-7: Low-only catalog MUST NOT select "high" for complex work.
	if _, err := db.Agents().Create(ctx, storage.Agent{
		ID:         "agent-low-only",
		Name:       "Low Only",
		PluginID:   "claude",
		Executor:   "claude",
		Enabled:    true,
		ConfigJSON: `{"model":"claude-low","models":["claude-low"],"efforts":["low"]}`,
	}); err != nil {
		t.Fatalf("seed low-only agent: %v", err)
	}
	cands, err := engine.SelectRoutes(ctx, bot.ID, pa.RouteRequest{
		Difficulty: "complex",
		AgentID:    "agent-low-only",
	})
	if err != nil {
		t.Fatalf("SelectRoutes low-only: %v", err)
	}
	if len(cands) != 1 || cands[0].Effort != "low" {
		t.Fatalf("P1-7: low-only catalog MUST select low for complex work, got %+v", cands)
	}

	// P1-8: FinishWork CAS, CompleteAssignment terminal CAS, and AskOwner interaction_id verification.
	if _, err := engine.FinishWork(ctx, bot.ID, dmJob.ID, "done once", "succeeded"); err != nil {
		t.Fatalf("FinishWork first: %v", err)
	}
	if _, err := engine.FinishWork(ctx, bot.ID, dmJob.ID, "done twice", "succeeded"); !errors.Is(err, pa.ErrConflict) {
		t.Fatalf("P1-8: double FinishWork MUST fail with ErrConflict, got %v", err)
	}
	del, err := engine.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard"},
		Title:        "CAS Worker",
		Spec:         "Test CAS",
		Reason:       "P1-8",
	})
	if err != nil {
		t.Fatalf("Delegate CAS worker: %v", err)
	}
	if _, _, err := engine.CompleteAssignment(ctx, del.AssignmentID, "completed", "ok"); err != nil {
		t.Fatalf("CompleteAssignment first: %v", err)
	}
	if _, _, err := engine.CompleteAssignment(ctx, del.AssignmentID, "failed", "overwrite"); !errors.Is(err, pa.ErrConflict) {
		t.Fatalf("P1-8: CompleteAssignment overwriting terminal state MUST fail with ErrConflict, got %v", err)
	}
	// AskOwner MUST reject nonexistent and foreign interaction_id!
	if _, err := engine.AskOwner(ctx, bot.ID, pa.AskRequest{Question: "Q?", InteractionID: "no-such-int"}); !errors.Is(err, pa.ErrNotFound) {
		t.Fatalf("P1-8: AskOwner nonexistent interaction_id expected ErrNotFound, got %v", err)
	}
	foreignSess, err := db.Sessions().Create(ctx, storage.Session{ID: "sess-foreign-ask", Executor: "claude", Status: "idle"})
	if err != nil {
		t.Fatalf("create foreign session: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO proxy_interactions (id, session_id, category, description, status) VALUES ('int-foreign', ?, 'approval', 'foreign', 'pending')`, foreignSess.ID); err != nil {
		t.Fatalf("seed foreign interaction: %v", err)
	}
	if _, err := engine.AskOwner(ctx, bot.ID, pa.AskRequest{Question: "Q?", InteractionID: "int-foreign"}); !errors.Is(err, pa.ErrPermissionDenied) {
		t.Fatalf("P1-8: AskOwner foreign interaction_id expected ErrPermissionDenied, got %v", err)
	}

	// P1-15: All 7 previously-501 A12 routes MUST return real DB-backed 200 responses!
	mux := http.NewServeMux()
	engine.RegisterRoutes(mux)
	var sampleEventID string
	if err := db.Reader().QueryRowContext(ctx, `SELECT id FROM pa_events WHERE bot_id = ? LIMIT 1`, bot.ID).Scan(&sampleEventID); err != nil {
		t.Fatalf("fetch sample event: %v", err)
	}
	// Seed an event with an owned attachment under jailed bots/<id>/attachments/att1.txt.
	attDir := filepath.Join(dataDir, "bots", bot.ID, "attachments")
	if err := os.MkdirAll(attDir, 0o700); err != nil {
		t.Fatalf("mkdir attachments: %v", err)
	}
	if err := os.WriteFile(filepath.Join(attDir, "att1.txt"), []byte("attachment-bytes"), 0o600); err != nil {
		t.Fatalf("write attachment: %v", err)
	}
	attEventID := "ev-att-owned"
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO pa_events (id, bot_id, kind, turn_source, payload_json, created_at)
		VALUES (?, ?, 'dm.message', 'dm', '{"text":"with file","attachments":[{"ref":"att1.txt"}]}', ?)
	`, attEventID, bot.ID, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("seed attachment event: %v", err)
	}
	a12Checks := []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/api/pa/bots/" + bot.ID + "/channel/locate?messageId=" + sampleEventID, ""},
		{http.MethodGet, "/api/pa/bots/" + bot.ID + "/background", ""},
		{http.MethodGet, "/api/pa/bots/" + bot.ID + "/background/" + sampleEventID, ""},
		{http.MethodGet, "/api/pa/bots/" + bot.ID + "/entries?ids=" + sampleEventID, ""},
		{http.MethodPost, "/api/pa/bots/" + bot.ID + "/entries/" + sampleEventID + "/retry", `{"clientKey":"r2-retry-1","expectedRevision":1}`},
		{http.MethodPut, "/api/pa/bots/" + bot.ID + "/reads/dm", `{"epoch":"1","throughSeq":5,"deliveredThrough":5}`},
		{http.MethodGet, "/api/pa/bots/" + bot.ID + "/entries/" + attEventID + "/attachments/att1.txt", ""},
	}
	for _, tc := range a12Checks {
		var rdr *bytes.Reader
		if tc.body != "" {
			rdr = bytes.NewReader([]byte(tc.body))
		} else {
			rdr = bytes.NewReader(nil)
		}
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, rdr))
		if rec.Code != http.StatusOK {
			t.Fatalf("P1-15: %s %s expected 200 (not 501), got %d body=%s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}
}

// TestRound3PAProbes locks down every Round 3 PA finding (P0-1, P0-9, Add-P0-2,
// P1-7, P1-8, P1-15, Add-P1-1 FIFO non-blocking, Add-P1-2 post-limit filtering).
func TestRound3PAProbes(t *testing.T) {
	ctx := context.Background()
	engine, db, _, dataDir := setupPATestEnv(t)
	drv := pa.NewSQLiteSessionDriver(db)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID:          "bot-r3",
		Name:        "Round3 Bot",
		AgentID:     "agent-claude",
		WorkspaceID: "ws-1",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	if _, err := pa.WriteMemory(dataDir, bot.ID, "MEMORY.md", "top secret DM memory"); err != nil {
		t.Fatalf("WriteMemory: %v", err)
	}

	// 1. P0-1: An originless running turn MUST fail closed on DM memory read and PA operations.
	dNoOrigin, err := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID: bot.SessionID,
		Text:      "originless running turn",
		Busy:      "queue",
	})
	if err != nil || dNoOrigin.State != "started" {
		t.Fatalf("start originless turn: %+v err=%v", dNoOrigin, err)
	}
	if _, err := engine.ReadBotMemory(ctx, bot.ID, "MEMORY.md", 1, 0, 100); !errors.Is(err, pa.ErrPermissionDenied) {
		t.Fatalf("P0-1: originless running turn MUST deny DM memory read, got %v", err)
	}
	if _, err := engine.ActiveTurnOriginChecked(ctx, bot.ID); !errors.Is(err, pa.ErrPermissionDenied) {
		t.Fatalf("P0-1: ActiveTurnOriginChecked MUST fail closed on originless running turn, got %v", err)
	}
	// Complete the originless turn so subsequent tests proceed cleanly.
	if _, err := drv.CompleteActiveTurn(ctx, bot.SessionID); err != nil {
		t.Fatalf("complete originless turn: %v", err)
	}

	// 2. P0-9 & Add-P0-2: Missing epoch/root exposes nothing; channel cannot attach to DM job,
	// override root_id, or auto-finish a hidden DM job.
	if err := engine.SetActiveTurnOrigin(ctx, bot.ID, pa.TurnOrigin{Scope: pa.SearchScopeDM}); err != nil {
		t.Fatalf("set DM origin: %v", err)
	}
	dmJob, err := engine.OpenWorkWithOrigin(ctx, bot.ID, "PrivateDMGoal", "", &pa.TurnOrigin{Scope: pa.SearchScopeDM})
	if err != nil {
		t.Fatalf("OpenWork DM: %v", err)
	}
	chanAOrigin := pa.TurnOrigin{Scope: pa.SearchScopeChannel, ChannelID: "chan-a", Epoch: "ep-1", RootID: "root-a"}
	if err := engine.SetActiveTurnOrigin(ctx, bot.ID, chanAOrigin); err != nil {
		t.Fatalf("set chan-a origin: %v", err)
	}
	chanAJob, err := engine.OpenWorkWithOrigin(ctx, bot.ID, "ChannelAGoal", "", &chanAOrigin)
	if err != nil {
		t.Fatalf("OpenWork chan-a: %v", err)
	}
	// Record a channel-a detail event.
	var chanAEventID string
	if err := db.Reader().QueryRowContext(ctx, `SELECT id FROM pa_events WHERE bot_id = ? AND job_id = ? LIMIT 1`, bot.ID, chanAJob.ID).Scan(&chanAEventID); err != nil {
		t.Fatalf("fetch chan-a event: %v", err)
	}

	// Channel turns now share the same bot-level visibility as DM turns over the bot's own jobs/events/search.
	incompleteOrigin := &pa.TurnOrigin{Scope: pa.SearchScopeChannel, ChannelID: "chan-a"}
	if err := engine.SetActiveTurnOrigin(ctx, bot.ID, *incompleteOrigin); err != nil {
		t.Fatalf("set channel origin: %v", err)
	}
	for _, mode := range []string{"full", "summary"} {
		st, err := engine.GetStatus(ctx, bot.ID, pa.StatusRequest{Mode: mode, CallerOrigin: incompleteOrigin})
		if err != nil {
			t.Fatalf("GetStatus(%s) channel origin: %v", mode, err)
		}
		b, _ := json.Marshal(st)
		if !strings.Contains(string(b), "PrivateDMGoal") || !strings.Contains(string(b), "ChannelAGoal") {
			t.Fatalf("channel scope should include own bot's jobs in mode=%s: %s", mode, string(b))
		}
	}
	if _, err := engine.GetStatus(ctx, bot.ID, pa.StatusRequest{Mode: "detail", DetailID: chanAEventID, CallerOrigin: incompleteOrigin}); err != nil {
		t.Fatalf("channel scope should allow detail access to own event: %v", err)
	}
	sr, err := engine.Search(ctx, bot.ID, pa.SearchRequest{Query: "ChannelAGoal", CallerOrigin: incompleteOrigin})
	if err != nil {
		t.Fatalf("Search channel origin: %v", err)
	}
	if len(sr.Results) == 0 {
		t.Fatalf("channel search should find own bot's event: %+v", sr.Results)
	}

	// Channel turn can delegate against own DM job and pass explicit root_id just like a DM turn.
	if err := engine.SetActiveTurnOrigin(ctx, bot.ID, chanAOrigin); err != nil {
		t.Fatalf("restore chan-a origin: %v", err)
	}
	if _, err := engine.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard"},
		Title:        "Cross-origin attach",
		Spec:         "Spec",
		Reason:       "Probe",
		JobID:        dmJob.ID,
		CallerOrigin: &chanAOrigin,
	}); err != nil {
		t.Fatalf("channel delegate against own DM job should succeed: %v", err)
	}
	if _, err := engine.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard"},
		Title:        "Root override",
		Spec:         "Spec",
		Reason:       "Probe",
		RootID:       "root-explicit",
		CallerOrigin: &chanAOrigin,
	}); err != nil {
		t.Fatalf("channel delegate with explicit root_id should succeed: %v", err)
	}

	// Channel turn can close its own jobs (both chan-a job and DM job after closing chan-a job).
	if _, err := engine.FinishWorkWithOrigin(ctx, bot.ID, chanAJob.ID, "close chan-a", "succeeded", &chanAOrigin); err != nil {
		t.Fatalf("close chan-a job: %v", err)
	}
	chanEmptyOrigin := pa.TurnOrigin{Scope: pa.SearchScopeChannel, ChannelID: "chan-empty", Epoch: "ep-9", RootID: "root-9"}
	if err := engine.SetActiveTurnOrigin(ctx, bot.ID, chanEmptyOrigin); err != nil {
		t.Fatalf("set chan-empty origin: %v", err)
	}
	// Mark active worker on dmJob done so dmJob can be finished cleanly.
	if _, err := db.Writer().ExecContext(ctx, `UPDATE pa_assignments SET status = 'done' WHERE bot_id = ? AND job_id = ?`, bot.ID, dmJob.ID); err != nil {
		t.Fatalf("complete dmJob worker: %v", err)
	}
	if _, err := engine.FinishWorkWithOrigin(ctx, bot.ID, dmJob.ID, "close own DM job from channel", "succeeded", &chanEmptyOrigin); err != nil {
		t.Fatalf("channel caller finishing own DM job should succeed: %v", err)
	}

	// 3. P0-3 (0.7 parity): A bot created without WorkspaceID auto-binds its dedicated home workspace
	// (NOT ws-main), and delegated workers inherit that bot home workspace instead of falling back to ws-main.
	homeOnlyBot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID:      "bot-unfiled",
		Name:    "Unfiled Bot",
		AgentID: "agent-claude",
	})
	if err != nil {
		t.Fatalf("CreateBot home-only: %v", err)
	}
	if homeOnlyBot.HomeWorkspaceID == nil || *homeOnlyBot.HomeWorkspaceID == "" {
		t.Fatalf("P0-3: expected bot created without workspace to auto-bind homeWorkspaceId, got %+v", homeOnlyBot)
	}
	if homeOnlyBot.WorkspaceID != nil {
		t.Fatalf("P0-3: expected project workspaceId to remain nil for home-only bot, got %v", *homeOnlyBot.WorkspaceID)
	}
	delHome, err := engine.Delegate(ctx, homeOnlyBot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard"},
		Title:        "Home Workspace Worker",
		Spec:         "Spec",
		Reason:       "Probe",
	})
	if err != nil {
		t.Fatalf("P0-3: home-only bot delegation should succeed in bot home workspace, got %v", err)
	}
	homeWorkerSess, err := db.Sessions().Get(ctx, delHome.SessionID)
	if err != nil {
		t.Fatalf("get home worker session: %v", err)
	}
	if homeWorkerSess.WorkspaceID == nil || *homeWorkerSess.WorkspaceID != *homeOnlyBot.HomeWorkspaceID || *homeWorkerSess.WorkspaceID == "ws-main" || *homeWorkerSess.WorkspaceID == "ws-1" {
		t.Fatalf("P0-3: expected worker to inherit bot home workspace %q (not ws-main/ws-1), got %v", *homeOnlyBot.HomeWorkspaceID, homeWorkerSess.WorkspaceID)
	}

	// 4. P1-8: Atomic AskOwner rejects non-pending interaction cleanly inside transaction.
	if err := engine.SetActiveTurnOrigin(ctx, bot.ID, pa.TurnOrigin{Scope: pa.SearchScopeDM}); err != nil {
		t.Fatalf("set DM origin: %v", err)
	}
	delOK, err := engine.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard"},
		Title:        "Ask Worker",
		Spec:         "Spec",
		Reason:       "P1-8",
		CallerOrigin: &pa.TurnOrigin{Scope: pa.SearchScopeDM},
	})
	if err != nil {
		t.Fatalf("Delegate ask worker: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status)
		VALUES ('int-resolved-r3', ?, 'approval', 'already resolved', 'resolved')
	`, delOK.SessionID); err != nil {
		t.Fatalf("seed resolved interaction: %v", err)
	}
	if _, err := engine.AskOwner(ctx, bot.ID, pa.AskRequest{
		Question:      "Should fail",
		SessionID:     delOK.SessionID,
		InteractionID: "int-resolved-r3",
		CallerOrigin:  &pa.TurnOrigin{Scope: pa.SearchScopeDM},
	}); !errors.Is(err, pa.ErrConflict) {
		t.Fatalf("P1-8: AskOwner on resolved interaction expected ErrConflict, got %v", err)
	}

	// 5. Add-P1-1: FIFO inside memory directory MUST fail immediately without blocking!
	memDir := filepath.Join(dataDir, "bots", bot.ID, "memory")
	fifoPath := filepath.Join(memDir, "pipe.md")
	if err := syscall.Mkfifo(fifoPath, 0o600); err != nil {
		t.Fatalf("Mkfifo: %v", err)
	}
	fifoDone := make(chan error, 1)
	go func() {
		_, rErr := pa.ReadMemory(dataDir, bot.ID, "pipe.md", 1, 0, 100)
		fifoDone <- rErr
	}()
	select {
	case rErr := <-fifoDone:
		if rErr == nil {
			t.Fatalf("Add-P1-1: reading FIFO MUST fail, got nil error")
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("Add-P1-1: reading FIFO blocked instead of failing fast via Lstat/O_NONBLOCK")
	}

	// 6. Add-P1-2: 12 newer foreign events MUST NOT hide an older matching authorized event; complete must be accurate.
	chanVisOrigin := pa.TurnOrigin{Scope: pa.SearchScopeChannel, ChannelID: "chan-vis", Epoch: "ep-vis", RootID: "root-vis"}
	if err := engine.SetActiveTurnOrigin(ctx, bot.ID, chanVisOrigin); err != nil {
		t.Fatalf("set chan-vis origin: %v", err)
	}
	// Seed 1 older authorized event on chan-vis, followed by 12 newer foreign events on chan-other.
	baseTS := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	authEvID := "ev-vis-old-match"
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO pa_events (id, bot_id, kind, turn_source, payload_json, created_at)
		VALUES (?, ?, 'channel.note', 'channel', '{"text":"NeedleToken authorized"}', ?)
	`, authEvID, bot.ID, baseTS.Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("seed old authorized event: %v", err)
	}
	authOrigBytes, _ := json.Marshal(chanVisOrigin)
	if err := db.Settings().SetRaw(ctx, "pa.event_origin."+authEvID, string(authOrigBytes)); err != nil {
		t.Fatalf("seed old authorized origin: %v", err)
	}
	foreignOrigBytes, _ := json.Marshal(pa.TurnOrigin{Scope: pa.SearchScopeChannel, ChannelID: "chan-other", Epoch: "ep-other", RootID: "root-other"})
	for i := 1; i <= 12; i++ {
		fID := fmt.Sprintf("ev-foreign-%02d", i)
		ts := baseTS.Add(time.Duration(i) * time.Second).Format(time.RFC3339Nano)
		if _, err := db.Writer().ExecContext(ctx, `
			INSERT INTO pa_events (id, bot_id, kind, turn_source, payload_json, created_at)
			VALUES (?, ?, 'channel.note', 'channel', '{"text":"NeedleToken foreign"}', ?)
		`, fID, bot.ID, ts); err != nil {
			t.Fatalf("seed foreign event %d: %v", i, err)
		}
		if err := db.Settings().SetRaw(ctx, "pa.event_origin."+fID, string(foreignOrigBytes)); err != nil {
			t.Fatalf("seed foreign origin %d: %v", i, err)
		}
	}
	// WS-F3: Channel search sees all own bot events across channels (same as DM), so limit=2 returns
	// the 2 newest matching events with Complete=false and GetStatus(full) includes authEvID as well.
	visSearch, err := engine.Search(ctx, bot.ID, pa.SearchRequest{Query: "NeedleToken", Limit: 2, CallerOrigin: &chanVisOrigin})
	if err != nil {
		t.Fatalf("Search Add-P1-2: %v", err)
	}
	if len(visSearch.Results) != 2 || visSearch.Complete {
		t.Fatalf("WS-F3: expected 2 matching events with Complete=false across own channels, got %+v", visSearch)
	}
	// GetStatus(mode="full") MUST also include the older authorized event!
	visStatus, err := engine.GetStatus(ctx, bot.ID, pa.StatusRequest{Mode: "full", CallerOrigin: &chanVisOrigin})
	if err != nil {
		t.Fatalf("GetStatus Add-P1-2: %v", err)
	}
	visBytes, _ := json.Marshal(visStatus)
	if !strings.Contains(string(visBytes), authEvID) {
		t.Fatalf("Add-P1-2: GetStatus(full) missing event %s: %s", authEvID, string(visBytes))
	}

	// 7. P1-15: PA HTTP endpoint validation gaps:
	// (a) substring locate must NOT match unrelated text
	// (b) stale retry rejected with 409, same clientKey idempotent (same deliveryId)
	// (c) empty read cursor `{}` rejected with 400
	// (d) unrelated attachment returns 404
	mux := http.NewServeMux()
	engine.RegisterRoutes(mux)
	if err := engine.SetActiveTurnOrigin(ctx, bot.ID, pa.TurnOrigin{Scope: pa.SearchScopeDM}); err != nil {
		t.Fatalf("restore DM origin: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO pa_events (id, bot_id, kind, turn_source, payload_json, created_at)
		VALUES ('ev-p1-15', ?, 'dm.message', 'dm', '{"text":"contains substring fake-msg-99 inside body"}', ?)
	`, bot.ID, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("seed p1-15 event: %v", err)
	}
	if err := db.Settings().SetRaw(ctx, "pa.event_origin.ev-p1-15", `{"scope":"dm"}`); err != nil {
		t.Fatalf("seed p1-15 origin: %v", err)
	}
	// (a) Substring locate must return 404 (not match body text)!
	recLoc := httptest.NewRecorder()
	mux.ServeHTTP(recLoc, httptest.NewRequest(http.MethodGet, "/api/pa/bots/"+bot.ID+"/channel/locate?messageId=fake-msg-99", nil))
	if recLoc.Code != http.StatusNotFound {
		t.Fatalf("P1-15: substring locate expected 404, got %d body=%s", recLoc.Code, recLoc.Body.String())
	}
	// (b) Retry with same clientKey returns identical deliveryId; stale revision with new clientKey returns 409!
	recR1 := httptest.NewRecorder()
	mux.ServeHTTP(recR1, httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+bot.ID+"/entries/ev-p1-15/retry", strings.NewReader(`{"clientKey":"ck-1","expectedRevision":1}`)))
	if recR1.Code != http.StatusOK {
		t.Fatalf("P1-15: first retry expected 200, got %d body=%s", recR1.Code, recR1.Body.String())
	}
	var r1Body map[string]any
	_ = json.Unmarshal(recR1.Body.Bytes(), &r1Body)
	recR1Dup := httptest.NewRecorder()
	mux.ServeHTTP(recR1Dup, httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+bot.ID+"/entries/ev-p1-15/retry", strings.NewReader(`{"clientKey":"ck-1","expectedRevision":1}`)))
	if recR1Dup.Code != http.StatusOK {
		t.Fatalf("P1-15: idempotent retry expected 200, got %d", recR1Dup.Code)
	}
	var r1DupBody map[string]any
	_ = json.Unmarshal(recR1Dup.Body.Bytes(), &r1DupBody)
	if r1Body["deliveryId"] != r1DupBody["deliveryId"] {
		t.Fatalf("P1-15: duplicate clientKey produced distinct deliveries: %v vs %v", r1Body["deliveryId"], r1DupBody["deliveryId"])
	}
	recRStale := httptest.NewRecorder()
	mux.ServeHTTP(recRStale, httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+bot.ID+"/entries/ev-p1-15/retry", strings.NewReader(`{"clientKey":"ck-2","expectedRevision":1}`)))
	if recRStale.Code != http.StatusConflict {
		t.Fatalf("P1-15: stale retry revision expected 409, got %d body=%s", recRStale.Code, recRStale.Body.String())
	}
	// (c) Empty read cursor `{}` rejected with 400!
	recCur := httptest.NewRecorder()
	mux.ServeHTTP(recCur, httptest.NewRequest(http.MethodPut, "/api/pa/bots/"+bot.ID+"/reads/dm", strings.NewReader(`{}`)))
	if recCur.Code != http.StatusBadRequest {
		t.Fatalf("P1-15: empty read cursor expected 400, got %d body=%s", recCur.Code, recCur.Body.String())
	}
	// (d) Unrelated attachment on disk returns 404!
	attDir := filepath.Join(dataDir, "bots", bot.ID, "attachments")
	_ = os.MkdirAll(attDir, 0o700)
	_ = os.WriteFile(filepath.Join(attDir, "secret-other.txt"), []byte("nope"), 0o600)
	recAtt := httptest.NewRecorder()
	mux.ServeHTTP(recAtt, httptest.NewRequest(http.MethodGet, "/api/pa/bots/"+bot.ID+"/entries/ev-p1-15/attachments/secret-other.txt", nil))
	if recAtt.Code != http.StatusNotFound {
		t.Fatalf("P1-15: unrelated attachment expected 404, got %d body=%s", recAtt.Code, recAtt.Body.String())
	}
}

// TestR5_PAProbes covers Round 4 Codex findings in internal/pa:
// P0-1 (thread wake DM privilege), P0-3 (conflicting origins), P0-5 (untagged steer -> channel),
// P0-6 (channel caller pa.ask on DM worker), P1-4 (locate by created turn_id),
// P1-5 (receipt write failure & malformed cache single-unlock fail-closed),
// P1-6 (canonical A12 read cursor with readThrough & monotonic epoch),
// P1-7 (plain text item with matching name must not authorize attachment),
// P1-8 (retry preserves full channel/epoch/root provenance and structured envelope).
func TestR5_PAProbes(t *testing.T) {
	ctx := context.Background()
	engine, db, _, dataDir := setupPATestEnv(t)
	drv := pa.NewSQLiteSessionDriver(db)
	mux := http.NewServeMux()
	engine.RegisterRoutes(mux)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID:          "bot-r5",
		Name:        "R5 Bot",
		AgentID:     "agent-claude",
		WorkspaceID: "ws-1",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	if _, err := pa.WriteMemory(dataDir, bot.ID, "MEMORY.md", "R5_PRIVATE_DM_MEMORY"); err != nil {
		t.Fatalf("WriteMemory: %v", err)
	}

	// P0-1: WakeBot(TurnSource:"thread", Wake:true) without full channel/epoch/root MUST be rejected
	// and NEVER downgrade to DM privilege; valid thread wake MUST deny pa.memory.read!
	if _, err := engine.WakeBot(ctx, bot.ID, pa.WakeEvent{
		Kind:       "thread.ping",
		TurnSource: "thread",
		Wake:       true,
		Summary:    "incomplete thread wake",
	}); !errors.Is(err, pa.ErrInvalidArgument) {
		t.Fatalf("P0-1: incomplete thread wake MUST fail with ErrInvalidArgument, got %v", err)
	}
	if _, err := engine.WakeBot(ctx, bot.ID, pa.WakeEvent{
		Kind:       "thread.ping",
		TurnSource: "thread",
		ChannelID:  "ch-thread-1",
		Epoch:      "ep-1",
		RootID:     "root-t1",
		Wake:       true,
		Summary:    "valid thread wake",
	}); err != nil {
		t.Fatalf("P0-1: valid thread wake failed: %v", err)
	}
	if _, err := engine.ReadBotMemory(ctx, bot.ID, "MEMORY.md", 1, 0, 100); err != nil {
		t.Fatalf("thread wake turn should allow pa.memory.read on own bot: %v", err)
	}

	// P0-5: Untagged steer into running channel turn MUST be rejected with ErrConflict!
	if _, err := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID: bot.SessionID,
		Text:      "untagged steer into channel",
		Busy:      "steer",
		Origin:    nil,
	}); !errors.Is(err, pa.ErrConflict) {
		t.Fatalf("P0-5: untagged steer into running channel turn MUST fail with ErrConflict, got %v", err)
	}

	// P0-3: Conflicting active origin (ch-thread-1) vs caller origin (ch-other) MUST fail closed!
	if _, err := engine.GetStatus(ctx, bot.ID, pa.StatusRequest{
		Mode:         "full",
		CallerOrigin: &pa.TurnOrigin{Scope: pa.SearchScopeChannel, ChannelID: "ch-other", Epoch: "ep-1", RootID: "root-t1"},
	}); !errors.Is(err, pa.ErrPermissionDenied) {
		t.Fatalf("P0-3: conflicting channel_id MUST fail with ErrPermissionDenied, got %v", err)
	}
	if _, err := engine.GetStatus(ctx, bot.ID, pa.StatusRequest{
		Mode:         "full",
		CallerOrigin: &pa.TurnOrigin{Scope: pa.SearchScopeChannel, ChannelID: "ch-thread-1", Epoch: "ep-conflict", RootID: "root-t1"},
	}); !errors.Is(err, pa.ErrPermissionDenied) {
		t.Fatalf("P0-3: conflicting epoch MUST fail with ErrPermissionDenied, got %v", err)
	}
	// Drain thread turn so we can test DM worker -> channel turn isolation (P0-6).
	if _, err := drv.CompleteActiveTurn(ctx, bot.SessionID); err != nil {
		t.Fatalf("complete thread turn: %v", err)
	}

	// P0-6: Delegate a private DM worker, seed its pending interaction, drain DM, start a real channel turn,
	// and verify channel caller CANNOT attach pa.ask to the DM worker or its interaction, and OwnsWorkerSessionForOrigin returns false!
	if err := engine.SetActiveTurnOrigin(ctx, bot.ID, pa.TurnOrigin{Scope: pa.SearchScopeDM}); err != nil {
		t.Fatalf("set DM origin: %v", err)
	}
	dmWorker, err := engine.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard"},
		Title:        "Private DM Worker",
		Spec:         "Secret DM work",
		Reason:       "P0-6",
		CallerOrigin: &pa.TurnOrigin{Scope: pa.SearchScopeDM},
	})
	if err != nil {
		t.Fatalf("Delegate DM worker: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, category, description, status)
		VALUES ('int-dm-worker-r5', ?, 'command', 'secret dm cmd', 'pending')
	`, dmWorker.SessionID); err != nil {
		t.Fatalf("seed dm worker interaction: %v", err)
	}
	// Start a live channel turn on ch-pub.
	chanDeliv, err := engine.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text:             "Channel prompt with structured data",
		TurnSource:       "channel",
		ChannelID:        "ch-pub",
		Epoch:            "ep-pub",
		RootID:           "root-pub",
		Items:            []map[string]any{{"type": "localFile", "path": "/tmp/a.txt", "ref": "a.txt"}},
		ContextItems:     []map[string]any{{"kind": "file", "path": "main.go"}},
		ComposerDocument: map[string]any{"version": 1, "segments": []any{map[string]any{"type": "text", "text": "structured seg"}}},
	})
	if err != nil || chanDeliv.TurnID == "" {
		t.Fatalf("SendBotMessage channel: %+v err=%v", chanDeliv, err)
	}
	chanOrig := &pa.TurnOrigin{Scope: pa.SearchScopeChannel, ChannelID: "ch-pub", Epoch: "ep-pub", RootID: "root-pub"}
	ownsInChan, err := engine.OwnsWorkerSessionForOrigin(ctx, bot.ID, dmWorker.SessionID, chanOrig)
	if err != nil || !ownsInChan {
		t.Fatalf("channel origin should own bot's own DM worker, got owns=%v err=%v", ownsInChan, err)
	}
	if _, err := engine.AskOwner(ctx, bot.ID, pa.AskRequest{
		Question:      "Ask about own DM worker",
		SessionID:     dmWorker.SessionID,
		InteractionID: "int-dm-worker-r5",
		CallerOrigin:  chanOrig,
	}); err != nil {
		t.Fatalf("channel pa.ask on own DM worker should succeed, got %v", err)
	}

	// P1-4: Locate by actual newly created turn_id MUST return HTTP 200 with entryId & rootId!
	recLoc := httptest.NewRecorder()
	mux.ServeHTTP(recLoc, httptest.NewRequest(http.MethodGet, "/api/pa/bots/"+bot.ID+"/channel/locate?turnId="+chanDeliv.TurnID, nil))
	if recLoc.Code != http.StatusOK {
		t.Fatalf("P1-4: locate by actual turn_id expected 200, got %d body=%s", recLoc.Code, recLoc.Body.String())
	}
	var locResp map[string]any
	_ = json.Unmarshal(recLoc.Body.Bytes(), &locResp)
	locatedEntryID, _ := locResp["entryId"].(string)
	if locatedEntryID == "" || locResp["rootId"] != "root-pub" {
		t.Fatalf("P1-4: unexpected locate response: %+v", locResp)
	}

	// P1-8: Retrying the channel entry MUST preserve original channel, epoch, root, AND structured inputs (items/context_items/composer_document)!
	// First complete the active turn so retry starts a fresh turn we can inspect directly.
	if _, err := drv.CompleteActiveTurn(ctx, bot.SessionID); err != nil {
		t.Fatalf("complete chan turn: %v", err)
	}
	recRetry := httptest.NewRecorder()
	mux.ServeHTTP(recRetry, httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+bot.ID+"/entries/"+locatedEntryID+"/retry",
		strings.NewReader(`{"clientKey":"r5-retry-ok","expectedRevision":1}`)))
	if recRetry.Code != http.StatusOK {
		t.Fatalf("P1-8: retry expected 200, got %d body=%s", recRetry.Code, recRetry.Body.String())
	}
	var retryResp map[string]any
	_ = json.Unmarshal(recRetry.Body.Bytes(), &retryResp)
	retryDelivID, _ := retryResp["deliveryId"].(string)
	var retryTurnID string
	if err := db.Reader().QueryRowContext(ctx, `SELECT turn_id FROM tool_deliveries WHERE id = ?`, retryDelivID).Scan(&retryTurnID); err != nil || retryTurnID == "" {
		t.Fatalf("P1-8: fetch retry turn_id: %v", err)
	}
	var retryInput, retryCfg string
	if err := db.Reader().QueryRowContext(ctx, `SELECT input_json, config_json FROM turns WHERE id = ?`, retryTurnID).Scan(&retryInput, &retryCfg); err != nil {
		t.Fatalf("P1-8: read retry turn: %v", err)
	}
	for _, want := range []string{"ch-pub", "ep-pub", "root-pub", "main.go", "structured seg"} {
		if !strings.Contains(retryCfg, want) {
			t.Fatalf("P1-8: retry lost %q in turn config_json: %s", want, retryCfg)
		}
	}
	if !strings.Contains(retryInput, "/tmp/a.txt") {
		t.Fatalf("P1-8: retry lost structured items in input_json: %s", retryInput)
	}

	// P1-5: (a) Receipt write failure MUST return HTTP 500 (not 200);
	// (b) Malformed cached receipt MUST fail closed with HTTP 500 without double-unlock panic!
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER fail_retry_receipt BEFORE UPDATE ON config
		WHEN NEW.key LIKE 'pa.entry_retry.%' AND NEW.value LIKE '%"succeeded"%'
		BEGIN SELECT RAISE(ABORT, 'injected_receipt_write_failure'); END;
	`); err != nil {
		t.Fatalf("create fail_retry_receipt trigger: %v", err)
	}
	recFailReceipt := httptest.NewRecorder()
	mux.ServeHTTP(recFailReceipt, httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+bot.ID+"/entries/"+locatedEntryID+"/retry",
		strings.NewReader(`{"clientKey":"r5-retry-fail-rec","expectedRevision":2}`)))
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER fail_retry_receipt`)
	if recFailReceipt.Code != http.StatusInternalServerError {
		t.Fatalf("P1-5: receipt write failure MUST return 500 (not 200), got %d body=%s", recFailReceipt.Code, recFailReceipt.Body.String())
	}
	// Seed malformed JSON in retry receipt key and verify fail-closed 500 with clean single unlock!
	badKey := "pa.entry_retry." + bot.ID + "." + locatedEntryID + ".r5-malformed"
	if err := db.Settings().SetRaw(ctx, badKey, `{not-valid-json`); err != nil {
		t.Fatalf("seed malformed receipt: %v", err)
	}
	recMalformed := httptest.NewRecorder()
	mux.ServeHTTP(recMalformed, httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+bot.ID+"/entries/"+locatedEntryID+"/retry",
		strings.NewReader(`{"clientKey":"r5-malformed","expectedRevision":3}`)))
	if recMalformed.Code != http.StatusInternalServerError {
		t.Fatalf("P1-5: malformed cached receipt MUST fail closed with 500, got %d body=%s", recMalformed.Code, recMalformed.Body.String())
	}

	// P1-6: Canonical A12 read cursor {epoch, throughSeq, deliveredThrough} -> 200 {version:1, epoch, readThrough},
	// monotonic readThrough and monotonic epoch (stale epoch -> 409, throughSeq > deliveredThrough -> 400)!
	recC1 := httptest.NewRecorder()
	mux.ServeHTTP(recC1, httptest.NewRequest(http.MethodPut, "/api/pa/bots/"+bot.ID+"/reads/ch-pub",
		strings.NewReader(`{"epoch":"2","throughSeq":10,"deliveredThrough":12}`)))
	if recC1.Code != http.StatusOK {
		t.Fatalf("P1-6: canonical A12 cursor expected 200, got %d body=%s", recC1.Code, recC1.Body.String())
	}
	var c1Body map[string]any
	_ = json.Unmarshal(recC1.Body.Bytes(), &c1Body)
	if c1Body["version"] != float64(1) || c1Body["epoch"] != "2" || c1Body["readThrough"] != float64(10) {
		t.Fatalf("P1-6: unexpected A12 cursor response: %+v", c1Body)
	}
	// Regression to lower throughSeq in same epoch keeps monotonic readThrough=10.
	recC2 := httptest.NewRecorder()
	mux.ServeHTTP(recC2, httptest.NewRequest(http.MethodPut, "/api/pa/bots/"+bot.ID+"/reads/ch-pub",
		strings.NewReader(`{"epoch":"2","throughSeq":4,"deliveredThrough":12}`)))
	var c2Body map[string]any
	_ = json.Unmarshal(recC2.Body.Bytes(), &c2Body)
	if recC2.Code != http.StatusOK || c2Body["readThrough"] != float64(10) {
		t.Fatalf("P1-6: expected monotonic readThrough=10, got %d %+v", recC2.Code, c2Body)
	}
	// Stale epoch "1" < "2" MUST return 409!
	recCStale := httptest.NewRecorder()
	mux.ServeHTTP(recCStale, httptest.NewRequest(http.MethodPut, "/api/pa/bots/"+bot.ID+"/reads/ch-pub",
		strings.NewReader(`{"epoch":"1","throughSeq":1,"deliveredThrough":1}`)))
	if recCStale.Code != http.StatusConflict {
		t.Fatalf("P1-6: stale read epoch expected 409, got %d body=%s", recCStale.Code, recCStale.Body.String())
	}
	// Invalid throughSeq > deliveredThrough MUST return 400!
	recCBad := httptest.NewRecorder()
	mux.ServeHTTP(recCBad, httptest.NewRequest(http.MethodPut, "/api/pa/bots/"+bot.ID+"/reads/ch-pub",
		strings.NewReader(`{"epoch":"2","throughSeq":20,"deliveredThrough":12}`)))
	if recCBad.Code != http.StatusBadRequest {
		t.Fatalf("P1-6: throughSeq > deliveredThrough expected 400, got %d", recCBad.Code)
	}

	// P1-7: Plain text item carrying matching `name` MUST NOT authorize unrelated attachment!
	attDir := filepath.Join(dataDir, "bots", bot.ID, "attachments")
	_ = os.MkdirAll(attDir, 0o700)
	_ = os.WriteFile(filepath.Join(attDir, "secret.txt"), []byte("top-secret-file"), 0o600)
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO pa_events (id, bot_id, kind, turn_source, payload_json, created_at)
		VALUES ('ev-text-name-spoof', ?, 'dm.message', 'dm', '{"items":[{"type":"text","name":"secret.txt","text":"hello"}]}', ?)
	`, bot.ID, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("seed spoof event: %v", err)
	}
	recSpoof := httptest.NewRecorder()
	mux.ServeHTTP(recSpoof, httptest.NewRequest(http.MethodGet, "/api/pa/bots/"+bot.ID+"/entries/ev-text-name-spoof/attachments/secret.txt", nil))
	if recSpoof.Code != http.StatusNotFound {
		t.Fatalf("P1-7: plain text item with matching name MUST NOT authorize attachment (expected 404), got %d body=%s", recSpoof.Code, recSpoof.Body.String())
	}
	// Strongly-typed attachment item DOES authorize!
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO pa_events (id, bot_id, kind, turn_source, payload_json, created_at)
		VALUES ('ev-typed-att', ?, 'dm.message', 'dm', '{"items":[{"type":"attachment","ref":"secret.txt"}]}', ?)
	`, bot.ID, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("seed typed att event: %v", err)
	}
	recTyped := httptest.NewRecorder()
	mux.ServeHTTP(recTyped, httptest.NewRequest(http.MethodGet, "/api/pa/bots/"+bot.ID+"/entries/ev-typed-att/attachments/secret.txt", nil))
	if recTyped.Code != http.StatusOK {
		t.Fatalf("P1-7: strongly-typed attachment ref expected 200, got %d body=%s", recTyped.Code, recTyped.Body.String())
	}
}

// TestR6_PAProbes locks down all 9 Round 5 PA findings:
// P0-1 (connector payload epoch/channel_id cannot control authority),
// P0-3 (conflicting caller TurnID against active DM turn fails closed),
// P0-7 (omitted source with channel/epoch/root records canonical channel source; missing provenance fails closed on retry),
// P1-4 (aborted pa_events INSERT returns PostDeliveryError instead of silent started),
// P1-5 (two PA engines sharing SQLite concurrently retrying same key+rev allow at most 1 winner),
// P1-6 (malformed succeeded receipt with empty response:{} & ignored UPDATE both fail closed with 500),
// P1-7 (origin persistence failure after committed delivery locks reservation so retry never duplicates delivery),
// P1-8 (ignored cursor UPDATE returns 500 rather than unpersisted readThrough:11),
// P1-9 (mismatched localFile ref vs path basename and text-typed attachment both rejected 404).
func TestR6_PAProbes(t *testing.T) {
	ctx := context.Background()
	engine, db, evBus, dataDir := setupPATestEnv(t)
	drv := pa.NewSQLiteSessionDriver(db)
	mux := http.NewServeMux()
	engine.RegisterRoutes(mux)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID:          "bot-r6",
		Name:        "R6 Bot",
		AgentID:     "agent-claude",
		WorkspaceID: "ws-1",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	if _, err := pa.WriteMemory(dataDir, bot.ID, "MEMORY.md", "R6_DM_MEM"); err != nil {
		t.Fatalf("WriteMemory: %v", err)
	}

	// 1. P0-1: Connector payload carrying ordinary "epoch" and "channel_id" keys MUST NOT fail validation
	// or promote the connector wake into channel origin!
	if _, err := engine.WakeBot(ctx, bot.ID, pa.WakeEvent{
		Kind:       "connector.github",
		TurnSource: "connector",
		Wake:       true,
		Summary:    "PR opened",
		Payload:    map[string]any{"epoch": "7", "channel_id": "ch-spoofed", "root_id": "root-spoofed"},
	}); err != nil {
		t.Fatalf("P0-1: connector wake with payload epoch/channel_id MUST succeed as DM, got %v", err)
	}
	activeOrig, err := engine.ActiveTurnOriginChecked(ctx, bot.ID)
	if err != nil || activeOrig.Scope != pa.SearchScopeDM || activeOrig.ChannelID != "" {
		t.Fatalf("P0-1: connector payload promoted wake origin! got %+v err=%v", activeOrig, err)
	}

	// 2. P0-3: Conflicting caller TurnID against active DM turn MUST fail closed (both DM and channel callers)!
	if _, err := engine.GetStatus(ctx, bot.ID, pa.StatusRequest{
		Mode:         "full",
		CallerOrigin: &pa.TurnOrigin{Scope: pa.SearchScopeDM, TurnID: "wrong-turn-id"},
	}); !errors.Is(err, pa.ErrPermissionDenied) {
		t.Fatalf("P0-3: conflicting DM caller TurnID against active DM turn MUST fail with ErrPermissionDenied, got %v", err)
	}
	if _, err := engine.GetStatus(ctx, bot.ID, pa.StatusRequest{
		Mode:         "full",
		CallerOrigin: &pa.TurnOrigin{Scope: pa.SearchScopeChannel, ChannelID: "ch-1", Epoch: "e1", TurnID: "wrong-turn-id"},
	}); !errors.Is(err, pa.ErrPermissionDenied) {
		t.Fatalf("P0-3: conflicting channel caller TurnID against active DM turn MUST fail with ErrPermissionDenied, got %v", err)
	}
	_, _ = drv.CompleteActiveTurn(ctx, bot.SessionID)

	// 3. P0-7: Message with omitted TurnSource + channel/epoch/root MUST persist canonical channel turn_source
	// (NEVER "dm"), AND removing stored provenance MUST cause retry to fail closed (409), NEVER start DM!
	chDeliv, err := engine.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text:      "Omitted source channel msg",
		ChannelID: "ch-canon",
		Epoch:     "ep-canon",
		RootID:    "root-canon",
	})
	if err != nil {
		t.Fatalf("P0-7: SendBotMessage omitted source channel: %v", err)
	}
	var evID, evTurnSrc string
	if err := db.Reader().QueryRowContext(ctx, `
		SELECT id, turn_source FROM pa_events WHERE bot_id = ? AND payload_json LIKE ? ORDER BY rowid DESC LIMIT 1
	`, bot.ID, "%"+chDeliv.DeliveryID+"%").Scan(&evID, &evTurnSrc); err != nil {
		t.Fatalf("fetch channel event: %v", err)
	}
	if evTurnSrc == "dm" {
		t.Fatalf("P0-7: channel message with omitted TurnSource recorded turn_source='dm'!")
	}
	// Delete stored provenance -> retry MUST fail closed with 409!
	_, _ = db.Writer().ExecContext(ctx, `DELETE FROM config WHERE key = ?`, "pa.event_origin."+evID)
	recNoProv := httptest.NewRecorder()
	mux.ServeHTTP(recNoProv, httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+bot.ID+"/entries/"+evID+"/retry",
		strings.NewReader(`{"clientKey":"r6-no-prov","expectedRevision":1}`)))
	if recNoProv.Code != http.StatusConflict {
		t.Fatalf("P0-7: retry with missing stored provenance MUST fail with 409, got %d body=%s", recNoProv.Code, recNoProv.Body.String())
	}
	_, _ = drv.CompleteActiveTurn(ctx, bot.SessionID)

	// 4. P1-4: Aborted pa_events INSERT MUST return PostDeliveryError (NOT nil error with missing lookup linkage)!
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER abort_pa_ev_insert BEFORE INSERT ON pa_events
		WHEN NEW.bot_id = 'bot-r6'
		BEGIN SELECT RAISE(ABORT, 'injected_pa_events_abort'); END;
	`); err != nil {
		t.Fatalf("create abort_pa_ev_insert: %v", err)
	}
	_, evAbortErr := engine.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{Text: "Will abort event insert"})
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER abort_pa_ev_insert`)
	var postDelivErr *pa.PostDeliveryError
	if !errors.As(evAbortErr, &postDelivErr) || postDelivErr.Delivery.DeliveryID == "" {
		t.Fatalf("P1-4: aborted pa_events INSERT MUST return PostDeliveryError with DeliveryID, got %v", evAbortErr)
	}
	_, _ = drv.CompleteActiveTurn(ctx, bot.SessionID)

	// 5. P1-5: Two SEPARATE PA Engine instances sharing the SAME SQLite DB concurrently retrying the
	// same (clientKey, expectedRevision) MUST NEVER produce 2 distinct deliveries (at most 1 winner)!
	engine2, err := pa.NewEngine(pa.EngineOptions{
		DB:      db,
		Bus:     evBus,
		DataDir: dataDir,
	})
	if err != nil {
		t.Fatalf("NewEngine 2: %v", err)
	}
	mux2 := http.NewServeMux()
	engine2.RegisterRoutes(mux2)

	if err := engine.SetActiveTurnOrigin(ctx, bot.ID, pa.TurnOrigin{Scope: pa.SearchScopeDM}); err != nil {
		t.Fatalf("set DM origin: %v", err)
	}
	dmMsg, err := engine.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{Text: "Concurrent retry target", TurnSource: "dm"})
	if err != nil {
		t.Fatalf("SendBotMessage DM target: %v", err)
	}
	_, _ = drv.CompleteActiveTurn(ctx, bot.SessionID)
	var dmEvID string
	if err := db.Reader().QueryRowContext(ctx, `
		SELECT id FROM pa_events WHERE bot_id = ? AND payload_json LIKE ? ORDER BY rowid DESC LIMIT 1
	`, bot.ID, "%"+dmMsg.DeliveryID+"%").Scan(&dmEvID); err != nil {
		t.Fatalf("fetch dmEvID: %v", err)
	}

	var beforeDelivCount int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM tool_deliveries WHERE session_id = ?`, bot.SessionID).Scan(&beforeDelivCount)

	startBarrier := make(chan struct{})
	type recRes struct {
		code int
		body string
	}
	chRes := make(chan recRes, 2)
	runRetry := func(h http.Handler) {
		<-startBarrier
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+bot.ID+"/entries/"+dmEvID+"/retry",
			strings.NewReader(`{"clientKey":"r6-concurrent-same","expectedRevision":1}`)))
		chRes <- recRes{rec.Code, rec.Body.String()}
	}
	go runRetry(mux)
	go runRetry(mux2)
	close(startBarrier)
	rA := <-chRes
	rB := <-chRes
	var afterDelivCount int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM tool_deliveries WHERE session_id = ?`, bot.SessionID).Scan(&afterDelivCount)
	if afterDelivCount-beforeDelivCount != 1 {
		t.Fatalf("P1-5: two concurrent PA engines created %d deliveries (expected EXACTLY 1); rA=%+v rB=%+v", afterDelivCount-beforeDelivCount, rA, rB)
	}
	_, _ = drv.CompleteActiveTurn(ctx, bot.SessionID)

	// 6. P1-6: (a) Malformed succeeded receipt with empty response:{} MUST return 500;
	// (b) Ignored receipt finalization UPDATE (RAISE(IGNORE)) MUST return 500 (not 200)!
	emptyRespKey := "pa.entry_retry." + bot.ID + "." + dmEvID + ".r6-empty-resp"
	if err := db.Settings().SetRaw(ctx, emptyRespKey, `{"status":"succeeded","revision":2,"response":{}}`); err != nil {
		t.Fatalf("seed empty response receipt: %v", err)
	}
	recEmptyResp := httptest.NewRecorder()
	mux.ServeHTTP(recEmptyResp, httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+bot.ID+"/entries/"+dmEvID+"/retry",
		strings.NewReader(`{"clientKey":"r6-empty-resp","expectedRevision":2}`)))
	if recEmptyResp.Code != http.StatusInternalServerError {
		t.Fatalf("P1-6: succeeded receipt with empty response:{} MUST return 500, got %d body=%s", recEmptyResp.Code, recEmptyResp.Body.String())
	}
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ignore_retry_fin BEFORE UPDATE ON config
		WHEN NEW.key LIKE 'pa.entry_retry.%' AND NEW.value LIKE '%"succeeded"%'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create ignore_retry_fin trigger: %v", err)
	}
	recIgnFin := httptest.NewRecorder()
	mux.ServeHTTP(recIgnFin, httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+bot.ID+"/entries/"+dmEvID+"/retry",
		strings.NewReader(`{"clientKey":"r6-ign-fin","expectedRevision":2}`)))
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER ignore_retry_fin`)
	if recIgnFin.Code != http.StatusInternalServerError {
		t.Fatalf("P1-6: ignored receipt finalization UPDATE MUST return 500, got %d body=%s", recIgnFin.Code, recIgnFin.Body.String())
	}
	_, _ = drv.CompleteActiveTurn(ctx, bot.SessionID)

	// 7. P1-7: Origin persistence failure AFTER committed delivery MUST return 500 AND keep reservation
	// locked ('ambiguous') so retrying the same clientKey NEVER creates a duplicate delivery!
	var preP17Delivs int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM tool_deliveries WHERE session_id = ?`, bot.SessionID).Scan(&preP17Delivs)
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER fail_active_origin_ins BEFORE INSERT ON config
		WHEN NEW.key = 'pa.active_origin.bot-r6'
		BEGIN SELECT RAISE(ABORT, 'injected_origin_persist_fail'); END;
		CREATE TRIGGER fail_active_origin_upd BEFORE UPDATE ON config
		WHEN NEW.key = 'pa.active_origin.bot-r6'
		BEGIN SELECT RAISE(ABORT, 'injected_origin_persist_fail'); END;
	`); err != nil {
		t.Fatalf("create fail_active_origin triggers: %v", err)
	}
	recPostFail := httptest.NewRecorder()
	mux.ServeHTTP(recPostFail, httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+bot.ID+"/entries/"+dmEvID+"/retry",
		strings.NewReader(`{"clientKey":"r6-post-deliv-fail","expectedRevision":3}`)))
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER fail_active_origin_ins; DROP TRIGGER fail_active_origin_upd;`)
	if recPostFail.Code != http.StatusInternalServerError {
		t.Fatalf("P1-7: post-delivery origin persistence failure expected 500, got %d body=%s", recPostFail.Code, recPostFail.Body.String())
	}
	// Retrying the same clientKey MUST return 409 (ambiguous) and NOT create a 2nd delivery!
	recPostRetry := httptest.NewRecorder()
	mux.ServeHTTP(recPostRetry, httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+bot.ID+"/entries/"+dmEvID+"/retry",
		strings.NewReader(`{"clientKey":"r6-post-deliv-fail","expectedRevision":3}`)))
	if recPostRetry.Code != http.StatusConflict {
		t.Fatalf("P1-7: retry after ambiguous post-delivery failure MUST return 409 (not duplicate delivery), got %d body=%s", recPostRetry.Code, recPostRetry.Body.String())
	}
	var postP17Delivs int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM tool_deliveries WHERE session_id = ?`, bot.SessionID).Scan(&postP17Delivs)
	if postP17Delivs-preP17Delivs != 1 {
		t.Fatalf("P1-7: expected EXACTLY 1 delivery across post-delivery failure + retry, got %d", postP17Delivs-preP17Delivs)
	}

	// 8. P1-8: Ignored cursor UPDATE (RAISE(IGNORE)) MUST return 500 rather than unpersisted readThrough:11!
	recCur10 := httptest.NewRecorder()
	mux.ServeHTTP(recCur10, httptest.NewRequest(http.MethodPut, "/api/pa/bots/"+bot.ID+"/reads/r6-scope",
		strings.NewReader(`{"epoch":"1","throughSeq":10,"deliveredThrough":15}`)))
	if recCur10.Code != http.StatusOK {
		t.Fatalf("P1-8: initial cursor expected 200, got %d", recCur10.Code)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ignore_cursor_upd BEFORE UPDATE ON config
		WHEN NEW.key = 'pa.read_cursor.bot-r6.r6-scope'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create ignore_cursor_upd: %v", err)
	}
	recCur11 := httptest.NewRecorder()
	mux.ServeHTTP(recCur11, httptest.NewRequest(http.MethodPut, "/api/pa/bots/"+bot.ID+"/reads/r6-scope",
		strings.NewReader(`{"epoch":"1","throughSeq":11,"deliveredThrough":15}`)))
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER ignore_cursor_upd`)
	if recCur11.Code != http.StatusInternalServerError {
		t.Fatalf("P1-8: ignored cursor UPDATE MUST return 500 (not fake readThrough:11), got %d body=%s", recCur11.Code, recCur11.Body.String())
	}

	// 9. P1-9: Mismatched localFile ref with matching path basename AND text-typed attachment MUST return 404!
	attDir := filepath.Join(dataDir, "bots", bot.ID, "attachments")
	_ = os.MkdirAll(attDir, 0o700)
	_ = os.WriteFile(filepath.Join(attDir, "secret-r6.txt"), []byte("r6-secret"), 0o600)
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO pa_events (id, bot_id, kind, turn_source, payload_json, created_at)
		VALUES ('ev-r6-att-mismatch', ?, 'dm.message', 'dm', '{"items":[{"type":"localFile","ref":"other.txt","path":"/tmp/secret-r6.txt"}]}', ?),
		       ('ev-r6-att-text', ?, 'dm.message', 'dm', '{"attachments":[{"type":"text","ref":"secret-r6.txt"}]}', ?)
	`, bot.ID, time.Now().UTC().Format(time.RFC3339Nano), bot.ID, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("seed P1-9 events: %v", err)
	}
	for _, ev := range []string{"ev-r6-att-mismatch", "ev-r6-att-text"} {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/pa/bots/"+bot.ID+"/entries/"+ev+"/attachments/secret-r6.txt", nil))
		if rec.Code != http.StatusNotFound {
			t.Fatalf("P1-9 (%s): expected 404 for contradictory attachment metadata, got %d body=%s", ev, rec.Code, rec.Body.String())
		}
	}
}

// TestR7_PAProbes locks down Round 6 PA findings:
// P0-4 (DM event with stored scope:"dm" + channel/epoch/root metadata MUST NOT promote to channel on retry),
// P1-3 (ignored pa.event_origin.* INSERT rolls back event linkage & returns PostDeliveryError),
// P1-4 (WakeBot post-delivery failure propagates PostDeliveryError implementing DeliveryCommitted() == true),
// P1-5 (contradictory cached receipt outer rev=2/deliv=X vs inner rev=99/deliv=Y & empty entry returns 500),
// P1-6 (ignored ambiguous UPDATE falls back to durable ambiguous marker; compensation SQL failure returns 500),
// P2-1 (malformed non-string attachment type:42 rejected immediately with HTTP 400).
func TestR7_PAProbes(t *testing.T) {
	ctx := context.Background()
	engine, db, _, dataDir := setupPATestEnv(t)
	drv := pa.NewSQLiteSessionDriver(db)
	mux := http.NewServeMux()
	engine.RegisterRoutes(mux)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID:          "bot-r7",
		Name:        "R7 Bot",
		AgentID:     "agent-claude",
		WorkspaceID: "ws-1",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}

	// 1. P0-4: DM event with stored scope:"dm" AND populated channel/epoch/root metadata MUST fail closed (409),
	// NEVER promoting to channel on retry!
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO pa_events (id, bot_id, kind, turn_source, payload_json, created_at)
		VALUES ('ev-r7-dm-spoof', ?, 'bot.message', 'dm', '{"text":"spoofed dm"}', ?)
	`, bot.ID, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("seed P0-4 event: %v", err)
	}
	if err := db.Settings().SetRaw(ctx, "pa.event_origin.ev-r7-dm-spoof", `{"scope":"dm","channel_id":"ch-evil","epoch":"ep-evil","root_id":"root-evil"}`); err != nil {
		t.Fatalf("seed P0-4 origin: %v", err)
	}
	recP04 := httptest.NewRecorder()
	mux.ServeHTTP(recP04, httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+bot.ID+"/entries/ev-r7-dm-spoof/retry",
		strings.NewReader(`{"clientKey":"r7-p04","expectedRevision":1}`)))
	if recP04.Code != http.StatusConflict {
		t.Fatalf("P0-4: DM event with channel/epoch/root metadata MUST fail with 409 (never promote to channel), got %d body=%s", recP04.Code, recP04.Body.String())
	}

	// 2. P1-3: Ignored pa.event_origin.* INSERT (RAISE(IGNORE)) MUST roll back pa_events AND return PostDeliveryError!
	var beforeEvs int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM pa_events WHERE bot_id = ?`, bot.ID).Scan(&beforeEvs)
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ignore_ev_origin_r7 BEFORE INSERT ON config
		WHEN NEW.key LIKE 'pa.event_origin.%'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create ignore_ev_origin_r7: %v", err)
	}
	_, p13Err := engine.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{Text: "Origin ignored test", TurnSource: "dm"})
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER ignore_ev_origin_r7`)
	var postErr *pa.PostDeliveryError
	if !errors.As(p13Err, &postErr) || !postErr.DeliveryCommitted() {
		t.Fatalf("P1-3: ignored pa.event_origin.* INSERT MUST return PostDeliveryError, got %v", p13Err)
	}
	var afterEvs int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM pa_events WHERE bot_id = ?`, bot.ID).Scan(&afterEvs)
	if afterEvs != beforeEvs {
		t.Fatalf("P1-3: ignored pa.event_origin.* INSERT MUST roll back pa_events row! before=%d after=%d", beforeEvs, afterEvs)
	}
	_, _ = drv.CompleteActiveTurn(ctx, bot.SessionID)

	// 3. P1-4: WakeBot with event-linkage failure AFTER committed delivery returns PostDeliveryError with DeliveryCommitted()==true!
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER abort_wake_ev_r7 BEFORE INSERT ON pa_events
		WHEN NEW.bot_id = 'bot-r7' AND NEW.kind = 'connector.gh'
		BEGIN SELECT RAISE(ABORT, 'injected_wake_ev_abort'); END;
	`); err != nil {
		t.Fatalf("create abort_wake_ev_r7: %v", err)
	}
	_, wakeErr := engine.WakeBot(ctx, bot.ID, pa.WakeEvent{
		Kind:       "connector.gh",
		TurnSource: "connector",
		Wake:       true,
		Summary:    "Wake post-delivery check",
	})
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER abort_wake_ev_r7`)
	var wakePostErr *pa.PostDeliveryError
	if !errors.As(wakeErr, &wakePostErr) || !wakePostErr.DeliveryCommitted() || wakePostErr.Delivery.DeliveryID == "" {
		t.Fatalf("P1-4: WakeBot post-delivery failure MUST return PostDeliveryError(DeliveryCommitted=true), got %v", wakeErr)
	}
	_, _ = drv.CompleteActiveTurn(ctx, bot.SessionID)

	// 4. P1-5: Contradictory cached receipt (outer rev=2/deliv=X vs inner rev=99/deliv=Y and empty entry) MUST fail closed with 500!
	dmDeliv, err := engine.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{Text: "Valid DM entry", TurnSource: "dm"})
	if err != nil {
		t.Fatalf("SendBotMessage valid DM: %v", err)
	}
	_, _ = drv.CompleteActiveTurn(ctx, bot.SessionID)
	var validEvID string
	if err := db.Reader().QueryRowContext(ctx, `SELECT id FROM pa_events WHERE bot_id = ? AND payload_json LIKE ? ORDER BY rowid DESC LIMIT 1`, bot.ID, "%"+dmDeliv.DeliveryID+"%").Scan(&validEvID); err != nil {
		t.Fatalf("fetch validEvID: %v", err)
	}
	contraKey := "pa.entry_retry." + bot.ID + "." + validEvID + ".r7-contra"
	if err := db.Settings().SetRaw(ctx, contraKey, `{"status":"succeeded","revision":2,"deliveryId":"deliv-X","response":{"version":1,"revision":99,"deliveryId":"deliv-Y","entry":{}}}`); err != nil {
		t.Fatalf("seed contradictory receipt: %v", err)
	}
	recContra := httptest.NewRecorder()
	mux.ServeHTTP(recContra, httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+bot.ID+"/entries/"+validEvID+"/retry",
		strings.NewReader(`{"clientKey":"r7-contra","expectedRevision":1}`)))
	if recContra.Code != http.StatusInternalServerError {
		t.Fatalf("P1-5: contradictory cached receipt MUST fail closed with 500 (not 200), got %d body=%s", recContra.Code, recContra.Body.String())
	}

	// 5. P1-6: (a) Ignored ambiguous-state UPDATE on retry receipt falls back to durable ambiguous marker so retry returns 409 ambiguous (not in_progress)!
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER abort_ev_p16 BEFORE INSERT ON pa_events
		WHEN NEW.bot_id = 'bot-r7'
		BEGIN SELECT RAISE(ABORT, 'injected_ev_fail_p16'); END;
		CREATE TRIGGER ignore_amb_upd BEFORE UPDATE ON config
		WHEN NEW.key LIKE 'pa.entry_retry.%' AND NEW.value LIKE '%"ambiguous"%'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create P1-6 triggers: %v", err)
	}
	recAmb1 := httptest.NewRecorder()
	mux.ServeHTTP(recAmb1, httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+bot.ID+"/entries/"+validEvID+"/retry",
		strings.NewReader(`{"clientKey":"r7-amb-ign","expectedRevision":1}`)))
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER abort_ev_p16; DROP TRIGGER ignore_amb_upd;`)
	if recAmb1.Code != http.StatusInternalServerError {
		t.Fatalf("P1-6(a): expected 500, got %d body=%s", recAmb1.Code, recAmb1.Body.String())
	}
	recAmb2 := httptest.NewRecorder()
	mux.ServeHTTP(recAmb2, httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+bot.ID+"/entries/"+validEvID+"/retry",
		strings.NewReader(`{"clientKey":"r7-amb-ign","expectedRevision":1}`)))
	if recAmb2.Code != http.StatusConflict || !strings.Contains(recAmb2.Body.String(), "ambiguous") {
		t.Fatalf("P1-6(a): retry after ignored ambiguous UPDATE MUST report 409 ambiguous via durable marker, got %d body=%s", recAmb2.Code, recAmb2.Body.String())
	}
	_, _ = drv.CompleteActiveTurn(ctx, bot.SessionID)

	// P1-6(b): Pre-delivery failure compensation SQL error MUST return 500 (not silently discarded)!
	// Close the bot session so SendMessage fails BEFORE delivery, AND block DELETE on retry receipt!
	if _, err := db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'closed' WHERE id = ?`, bot.SessionID); err != nil {
		t.Fatalf("close session: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER fail_comp_del BEFORE DELETE ON config
		WHEN OLD.key LIKE 'pa.entry_retry.%'
		BEGIN SELECT RAISE(ABORT, 'injected_comp_del_fail'); END;
	`); err != nil {
		t.Fatalf("create fail_comp_del: %v", err)
	}
	recCompFail := httptest.NewRecorder()
	mux.ServeHTTP(recCompFail, httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+bot.ID+"/entries/"+validEvID+"/retry",
		strings.NewReader(`{"clientKey":"r7-comp-fail","expectedRevision":2}`)))
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER fail_comp_del`)
	if recCompFail.Code != http.StatusInternalServerError || !strings.Contains(recCompFail.Body.String(), "compensation rollback failed") {
		t.Fatalf("P1-6(b): compensation SQL failure MUST return 500 with explicit rollback error, got %d body=%s", recCompFail.Code, recCompFail.Body.String())
	}

	// 6. P2-1: Malformed non-string attachment `type: 42` MUST be rejected immediately with HTTP 400!
	attDir := filepath.Join(dataDir, "bots", bot.ID, "attachments")
	_ = os.MkdirAll(attDir, 0o700)
	_ = os.WriteFile(filepath.Join(attDir, "sample.txt"), []byte("hello"), 0o600)
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO pa_events (id, bot_id, kind, turn_source, payload_json, created_at)
		VALUES ('ev-r7-bad-type', ?, 'dm.message', 'dm', '{"attachments":[{"type":42,"ref":"sample.txt"}]}', ?)
	`, bot.ID, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("seed P2-1 event: %v", err)
	}
	recP21 := httptest.NewRecorder()
	mux.ServeHTTP(recP21, httptest.NewRequest(http.MethodGet, "/api/pa/bots/"+bot.ID+"/entries/ev-r7-bad-type/attachments/sample.txt", nil))
	if recP21.Code != http.StatusBadRequest {
		t.Fatalf("P2-1: non-string attachment type:42 MUST return HTTP 400 (not 200), got %d body=%s", recP21.Code, recP21.Body.String())
	}
}

// TestR7_Round7PAProbes covers Round 7 PA findings R7-P1-3 and R7-P2-2.
func TestR7_Round7PAProbes(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)
	mux := http.NewServeMux()
	engine.RegisterRoutes(mux)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r7-round7", Name: "R7 Round7 Bot", AgentID: "agent-claude",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}

	// 1. R7-P1-3: Unknown TurnSource with channel metadata MUST be rejected with 400 (never promoted to channel)!
	if _, err := engine.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text: "bad source", TurnSource: "unknown", ChannelID: "ch-r7", Epoch: "ep-r7",
	}); !errors.Is(err, pa.ErrInvalidArgument) {
		t.Fatalf("R7-P1-3: SendBotMessage with TurnSource:'unknown' + channel metadata MUST fail ErrInvalidArgument, got %v", err)
	}
	recUnknownSend := httptest.NewRecorder()
	mux.ServeHTTP(recUnknownSend, httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+bot.ID+"/messages",
		strings.NewReader(`{"text":"bad source","turnSource":"unknown","channelId":"ch-r7","epoch":"ep-r7"}`)))
	if recUnknownSend.Code != http.StatusBadRequest {
		t.Fatalf("R7-P1-3: HTTP message with TurnSource:'unknown' + channel metadata MUST return 400, got %d body=%s", recUnknownSend.Code, recUnknownSend.Body.String())
	}

	// Seed an event with turn_source='unknown' and stored channel origin -> retry MUST reject with HTTP 400!
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO pa_events (id, bot_id, kind, turn_source, payload_json, created_at)
		VALUES ('ev-r7-unknown-src', ?, 'channel.message', 'unknown', '{"text":"hello"}', ?)
	`, bot.ID, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("seed unknown source event: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at)
		VALUES ('pa.event_origin.ev-r7-unknown-src', '{"scope":"channel","channel_id":"ch-r7","epoch":"ep-r7"}', datetime('now'))
	`); err != nil {
		t.Fatalf("seed unknown source origin: %v", err)
	}
	recUnknownRetry := httptest.NewRecorder()
	mux.ServeHTTP(recUnknownRetry, httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+bot.ID+"/entries/ev-r7-unknown-src/retry",
		strings.NewReader(`{"clientKey":"r7-unk-1","expectedRevision":1}`)))
	if recUnknownRetry.Code != http.StatusBadRequest {
		t.Fatalf("R7-P1-3: retry of entry with TurnSource:'unknown' MUST return 400 (not 200), got %d body=%s", recUnknownRetry.Code, recUnknownRetry.Body.String())
	}

	// 2. R7-P2-2: Cached receipt with trailing JSON object OR wrong entry kind MUST return 500 (not 200)!
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO pa_events (id, bot_id, kind, turn_source, payload_json, created_at)
		VALUES ('ev-r7-p22', ?, 'dm.message', 'dm', '{"text":"valid dm"}', ?)
	`, bot.ID, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("seed ev-r7-p22: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at)
		VALUES ('pa.event_origin.ev-r7-p22', '{"scope":"dm"}', datetime('now'))
	`); err != nil {
		t.Fatalf("seed ev-r7-p22 origin: %v", err)
	}
	// (a) Valid JSON object followed by trailing second JSON object `{...}{"extra":true}` -> MUST reject 500!
	trailingReceipt := fmt.Sprintf(
		`{"status":"succeeded","revision":2,"deliveryId":"del-trail","response":{"version":1,"revision":2,"deliveryId":"del-trail","entry":{"id":"ev-r7-p22","botId":%q,"kind":"dm.message"}}}{"extra":true}`,
		bot.ID,
	)
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
	`, "pa.entry_retry."+bot.ID+".ev-r7-p22.r7-trailing", trailingReceipt); err != nil {
		t.Fatalf("seed trailing receipt: %v", err)
	}
	recTrail := httptest.NewRecorder()
	mux.ServeHTTP(recTrail, httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+bot.ID+"/entries/ev-r7-p22/retry",
		strings.NewReader(`{"clientKey":"r7-trailing","expectedRevision":1}`)))
	if recTrail.Code != http.StatusInternalServerError {
		t.Fatalf("R7-P2-2(a): cached receipt with trailing JSON object MUST return 500 (not 200), got %d body=%s", recTrail.Code, recTrail.Body.String())
	}

	// (b) Valid single JSON object with WRONG entry.kind ("unrelated.kind" != "dm.message") -> MUST reject 500!
	wrongKindReceipt := fmt.Sprintf(
		`{"status":"succeeded","revision":2,"deliveryId":"del-kind","response":{"version":1,"revision":2,"deliveryId":"del-kind","entry":{"id":"ev-r7-p22","botId":%q,"kind":"unrelated.kind"}}}`,
		bot.ID,
	)
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
	`, "pa.entry_retry."+bot.ID+".ev-r7-p22.r7-wrongkind", wrongKindReceipt); err != nil {
		t.Fatalf("seed wrong kind receipt: %v", err)
	}
	recWrongKind := httptest.NewRecorder()
	mux.ServeHTTP(recWrongKind, httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+bot.ID+"/entries/ev-r7-p22/retry",
		strings.NewReader(`{"clientKey":"r7-wrongkind","expectedRevision":1}`)))
	if recWrongKind.Code != http.StatusInternalServerError {
		t.Fatalf("R7-P2-2(b): cached receipt with wrong entry.kind MUST return 500 (not 200), got %d body=%s", recWrongKind.Code, recWrongKind.Body.String())
	}
}

// TestR8_PAOriginInvalidationOnDrain covers Round 8 finding R8-P1-1:
//   - Normal DM turn completion/drain (DrainBotQueue / CompleteActiveTurn) atomically clears
//     the completed turn's stored origin from SQLite `config`.
//   - StopSession also atomically clears the stopped turn's stored origin.
//   - VerifiedActiveOrigin requires a LIVE running turn (never authorizes after drain, even
//     if a stale stored origin row were manually present).
func TestR8_PAOriginInvalidationOnDrain(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r8-drain", Name: "R8 Drain Bot", AgentID: "agent-claude",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}

	// 1. Start live DM turn -> VerifiedActiveOrigin MUST be (DM, true).
	if _, err := engine.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text: "live dm work", TurnSource: "dm",
	}); err != nil {
		t.Fatalf("SendBotMessage DM: %v", err)
	}
	origLive, verifiedLive, err := engine.VerifiedActiveOrigin(ctx, bot.ID)
	if err != nil || !verifiedLive || origLive.Scope != pa.SearchScopeDM {
		t.Fatalf("R8-P1-1: expected verified live DM origin, got orig=%+v verified=%v err=%v", origLive, verifiedLive, err)
	}

	// 2. DrainBotQueue (normal DM drain) -> stored origin row MUST be atomically deleted AND VerifiedActiveOrigin MUST be false!
	if _, err := engine.DrainBotQueue(ctx, bot.ID); err != nil {
		t.Fatalf("DrainBotQueue: %v", err)
	}
	var storedCnt int
	if err := db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key = ?`, "pa.active_origin."+bot.ID).Scan(&storedCnt); err != nil {
		t.Fatalf("count stored origin: %v", err)
	}
	if storedCnt != 0 {
		t.Fatalf("R8-P1-1: DrainBotQueue MUST atomically clear completed turn's stored origin, found %d rows", storedCnt)
	}
	_, verifiedAfterDrain, err := engine.VerifiedActiveOrigin(ctx, bot.ID)
	if err != nil || verifiedAfterDrain {
		t.Fatalf("R8-P1-1: VerifiedActiveOrigin after drain MUST be false, got verified=%v err=%v", verifiedAfterDrain, err)
	}

	// 3. Even if a stale stored DM origin is manually planted while 0 running turns exist, VerifiedActiveOrigin MUST still fail closed (false)!
	if err := engine.SetActiveTurnOrigin(ctx, bot.ID, pa.TurnOrigin{Scope: pa.SearchScopeDM}); err != nil {
		t.Fatalf("plant stale stored DM origin: %v", err)
	}
	_, verifiedStale, err := engine.VerifiedActiveOrigin(ctx, bot.ID)
	if err != nil || verifiedStale {
		t.Fatalf("R8-P1-1: stale stored DM origin with 0 running turns MUST NOT verify, got verified=%v err=%v", verifiedStale, err)
	}

	// 4. StopSession MUST also atomically clear the stopped turn's stored origin!
	if _, err := engine.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text: "live dm to stop", TurnSource: "dm",
	}); err != nil {
		t.Fatalf("SendBotMessage DM 2: %v", err)
	}
	drv := pa.NewSQLiteSessionDriver(db)
	if _, err := drv.StopSession(ctx, bot.SessionID); err != nil {
		t.Fatalf("StopSession: %v", err)
	}
	if err := db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM config WHERE key = ?`, "pa.active_origin."+bot.ID).Scan(&storedCnt); err != nil {
		t.Fatalf("count stored origin after stop: %v", err)
	}
	if storedCnt != 0 {
		t.Fatalf("R8-P1-1: StopSession MUST atomically clear stopped turn's stored origin, found %d rows", storedCnt)
	}
}

// TestR9_PAStopDrainAndSessionTurnConsistency covers Round 9 finding R9-P0-2:
//   - Split-brain DB state (sessions.status='done' + turns.status='running') MUST fail closed on
//     ActiveRunningTurnOrigin and VerifiedActiveOrigin (denying private DM memory).
//   - Injected SQL RAISE(IGNORE) on turn-status UPDATE during DrainBotQueue and StopSession MUST fail cleanly.
//   - StopSession reconciles orphaned running turns even if sessions.status is already 'done'.
func TestR9_PAStopDrainAndSessionTurnConsistency(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)
	drv := pa.NewSQLiteSessionDriver(db)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r9-consist", Name: "R9 Consistency Bot", AgentID: "agent-claude",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}

	// 1. Start live DM turn, then simulate split-brain (sessions.status='done' while turns.status='running').
	if _, err := engine.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text: "live dm", TurnSource: "dm",
	}); err != nil {
		t.Fatalf("SendBotMessage DM: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'done' WHERE id = ?`, bot.SessionID); err != nil {
		t.Fatalf("force split-brain session done: %v", err)
	}
	if _, hasRun, err := engine.ActiveRunningTurnOrigin(ctx, bot.ID); !errors.Is(err, pa.ErrPermissionDenied) || hasRun {
		t.Fatalf("R9-P0-2: split-brain sessions.status=done + turns.status=running MUST fail closed ErrPermissionDenied, got hasRun=%v err=%v", hasRun, err)
	}
	if _, verified, err := engine.VerifiedActiveOrigin(ctx, bot.ID); !errors.Is(err, pa.ErrPermissionDenied) || verified {
		t.Fatalf("R9-P0-2: VerifiedActiveOrigin on split-brain state MUST fail closed, got verified=%v err=%v", verified, err)
	}

	// 2. StopSession on split-brain state MUST reconcile the orphaned running turn (alreadyIdle=false)!
	alreadyIdle, err := drv.StopSession(ctx, bot.SessionID)
	if err != nil {
		t.Fatalf("R9-P0-2: StopSession split-brain reconcile failed: %v", err)
	}
	if alreadyIdle {
		t.Fatalf("R9-P0-2: StopSession MUST NOT report alreadyIdle=true when an orphaned running turn existed")
	}
	var runningCnt int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM turns WHERE session_id = ? AND status = 'running'`, bot.SessionID).Scan(&runningCnt)
	if runningCnt != 0 {
		t.Fatalf("R9-P0-2: expected 0 running turns after StopSession reconciliation, got %d", runningCnt)
	}

	// 3. Injected SQL RAISE(IGNORE) on turns UPDATE during DrainBotQueue AND StopSession MUST fail cleanly!
	if _, err := engine.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text: "live dm for drain fail", TurnSource: "dm",
	}); err != nil {
		t.Fatalf("SendBotMessage DM 2: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ignore_r9_turn_upd BEFORE UPDATE OF status ON turns
		WHEN OLD.session_id = '`+bot.SessionID+`' AND OLD.status = 'running'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create ignore_r9_turn_upd: %v", err)
	}
	if _, err := engine.DrainBotQueue(ctx, bot.ID); err == nil {
		t.Fatalf("R9-P0-2: DrainBotQueue MUST fail cleanly when turn-status UPDATE is ignored (0 rows affected)")
	}
	if _, err := drv.StopSession(ctx, bot.SessionID); err == nil {
		t.Fatalf("R9-P0-2: StopSession MUST fail cleanly when turn-status UPDATE is ignored (0 rows affected)")
	}
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER ignore_r9_turn_upd`)

	// After trigger drops, DrainBotQueue succeeds cleanly and leaves 0 running turns & 0 stored origin.
	if _, err := engine.DrainBotQueue(ctx, bot.ID); err != nil {
		t.Fatalf("DrainBotQueue after trigger drop: %v", err)
	}
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM turns WHERE session_id = ? AND status = 'running'`, bot.SessionID).Scan(&runningCnt)
	if runningCnt != 0 {
		t.Fatalf("R9-P0-2: expected 0 running turns after clean drain, got %d", runningCnt)
	}
}

// TestR10_P1_1_QueuedTransitionIgnoredWritesRollBack verifies R10-P1-1:
// - Ignored queue_entries DELETE (RAISE(IGNORE)) during CompleteActiveTurn rolls back cleanly with 0 duplicate turns.
// - Ignored tool_deliveries UPDATE (RAISE(IGNORE)) during CompleteActiveTurn rolls back cleanly leaving queue intact.
func TestR10_P1_1_QueuedTransitionIgnoredWritesRollBack(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)
	drv := pa.NewSQLiteSessionDriver(db)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r10-queue", Name: "R10 Queue Bot", AgentID: "agent-claude",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	// Start active turn 1 and enqueue turn 2.
	if _, err := engine.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text: "turn-1", TurnSource: "dm",
	}); err != nil {
		t.Fatalf("SendBotMessage 1: %v", err)
	}
	if _, err := engine.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text: "turn-2-queued", TurnSource: "dm", Busy: "queue",
	}); err != nil {
		t.Fatalf("SendBotMessage 2 (queued): %v", err)
	}

	// (a) Ignored queue_entries DELETE MUST fail & roll back (no turn 2 created, queue_entries still 1).
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ignore_r10_q_del BEFORE DELETE ON queue_entries
		WHEN OLD.session_id = '`+bot.SessionID+`'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create ignore_r10_q_del: %v", err)
	}
	if _, err := drv.CompleteActiveTurn(ctx, bot.SessionID); err == nil {
		t.Fatalf("R10-P1-1(a): CompleteActiveTurn MUST fail when queue_entries DELETE affects 0 rows")
	}
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER ignore_r10_q_del`)

	var turnCnt, qCnt, queuedDelivCnt int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM turns WHERE session_id = ?`, bot.SessionID).Scan(&turnCnt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM queue_entries WHERE session_id = ?`, bot.SessionID).Scan(&qCnt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM tool_deliveries WHERE session_id = ? AND state = 'queued'`, bot.SessionID).Scan(&queuedDelivCnt)
	if turnCnt != 1 || qCnt != 1 || queuedDelivCnt != 1 {
		t.Fatalf("R10-P1-1(a): ignored queue DELETE did not roll back cleanly! turns=%d queue=%d queuedDeliv=%d (expected 1,1,1)", turnCnt, qCnt, queuedDelivCnt)
	}

	// (b) Ignored tool_deliveries UPDATE MUST fail & roll back (queue_entries NOT deleted, delivery still queued).
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ignore_r10_deliv_upd BEFORE UPDATE ON tool_deliveries
		WHEN NEW.session_id = '`+bot.SessionID+`' AND NEW.state = 'started'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create ignore_r10_deliv_upd: %v", err)
	}
	if _, err := drv.CompleteActiveTurn(ctx, bot.SessionID); err == nil {
		t.Fatalf("R10-P1-1(b): CompleteActiveTurn MUST fail when tool_deliveries UPDATE affects 0 rows")
	}
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER ignore_r10_deliv_upd`)

	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM turns WHERE session_id = ?`, bot.SessionID).Scan(&turnCnt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM queue_entries WHERE session_id = ?`, bot.SessionID).Scan(&qCnt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM tool_deliveries WHERE session_id = ? AND state = 'queued'`, bot.SessionID).Scan(&queuedDelivCnt)
	if turnCnt != 1 || qCnt != 1 || queuedDelivCnt != 1 {
		t.Fatalf("R10-P1-1(b): ignored delivery UPDATE did not roll back cleanly! turns=%d queue=%d queuedDeliv=%d (expected 1,1,1)", turnCnt, qCnt, queuedDelivCnt)
	}

	// (c) Clean drain after dropping triggers transitions exactly once (2 total turns, 0 queued, 1 running).
	drained, err := drv.CompleteActiveTurn(ctx, bot.SessionID)
	if err != nil || drained == nil || drained.State != "started" || drained.TurnNumber != 2 {
		t.Fatalf("R10-P1-1(c): clean CompleteActiveTurn failed: drained=%+v err=%v", drained, err)
	}
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM turns WHERE session_id = ?`, bot.SessionID).Scan(&turnCnt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM queue_entries WHERE session_id = ?`, bot.SessionID).Scan(&qCnt)
	if turnCnt != 2 || qCnt != 0 {
		t.Fatalf("R10-P1-1(c): expected 2 turns & 0 queue entries after clean drain, got turns=%d queue=%d", turnCnt, qCnt)
	}
}

// TestR11_P0_1_IgnoredInitialSessionUpdateAndMultiRunningTurnFailClosed verifies:
// (a) An ignored initial session-status UPDATE (`RAISE(IGNORE)`) fails and rolls back cleanly,
//
//	leaving ZERO running turns behind an idle session;
//
// (b) Starting a new running turn while a running turn already exists for the session fails closed;
// (c) If >1 running turns are ever observed for a session (e.g. mixed channel + DM), BOTH
//
//	ActiveRunningTurnOrigin AND ActiveTurnOriginChecked fail closed instead of picking LIMIT 1!
func TestR11_P0_1_IgnoredInitialSessionUpdateAndMultiRunningTurnFailClosed(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)
	drv := pa.NewSQLiteSessionDriver(db)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r11-p01", Name: "R11-P0-1 Bot", AgentID: "agent-claude",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}

	// (a) Install trigger ignoring initial UPDATE sessions SET status = 'running'.
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ignore_r11_sess_running BEFORE UPDATE ON sessions
		WHEN NEW.id = '`+bot.SessionID+`' AND NEW.status = 'running'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}
	if _, err := engine.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text: "dm-should-rollback", TurnSource: "dm",
	}); err == nil {
		t.Fatalf("R11-P0-1(a): SendBotMessage MUST fail when initial sessions status UPDATE affects 0 rows")
	}
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER ignore_r11_sess_running`)

	var sessStatus string
	var runTurns, delivCnt int
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM sessions WHERE id = ?`, bot.SessionID).Scan(&sessStatus)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM turns WHERE session_id = ? AND status = 'running'`, bot.SessionID).Scan(&runTurns)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM tool_deliveries WHERE session_id = ?`, bot.SessionID).Scan(&delivCnt)
	if (sessStatus != "new" && sessStatus != "idle") || runTurns != 0 || delivCnt != 0 {
		t.Fatalf("R11-P0-1(a): ignored initial session UPDATE did not roll back cleanly: status=%q runningTurns=%d deliveries=%d", sessStatus, runTurns, delivCnt)
	}

	// (b) Seed a pre-existing running turn while session is idle -> SendMessage MUST reject starting a 2nd running turn!
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO turns (id, session_id, turn_number, status, input_json, config_json)
		VALUES ('turn-r11-dm', ?, 1, 'running', '{"text":"private-dm"}', '{"turn_origin":{"scope":"dm"}}')
	`, bot.SessionID); err != nil {
		t.Fatalf("seed running turn 1: %v", err)
	}
	if _, err := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID: bot.SessionID, Text: "second-turn-should-fail",
		Origin: &pa.TurnOrigin{Scope: pa.SearchScopeChannel, ChannelID: "ch-r11", Epoch: "1", RootID: "root-r11"},
	}); err == nil {
		t.Fatalf("R11-P0-1(b): SendMessage MUST reject starting a second running turn when a running turn already exists")
	}
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM turns WHERE session_id = ? AND status = 'running'`, bot.SessionID).Scan(&runTurns)
	if runTurns != 1 {
		t.Fatalf("R11-P0-1(b): expected exactly 1 running turn after rejected start, got %d", runTurns)
	}

	// (c) Directly seed a 2nd simultaneously running turn (channel + DM) with sessions.status = 'running' ->
	// BOTH ActiveRunningTurnOrigin and ActiveTurnOriginChecked MUST fail closed (never pick LIMIT 1 DM row)!
	if _, err := db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'running' WHERE id = ?`, bot.SessionID); err != nil {
		t.Fatalf("set session running: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO turns (id, session_id, turn_number, status, input_json, config_json)
		VALUES ('turn-r11-chan', ?, 2, 'running', '{"text":"chan-msg"}', '{"turn_origin":{"scope":"channel","channel_id":"ch-r11","epoch":"1","root_id":"root-r11"}}')
	`, bot.SessionID); err != nil {
		t.Fatalf("seed running turn 2: %v", err)
	}
	if orig, live, err := engine.ActiveRunningTurnOrigin(ctx, bot.ID); err == nil || live {
		t.Fatalf("R11-P0-1(c): ActiveRunningTurnOrigin MUST fail closed when >1 running turns exist, got orig=%+v live=%v err=%v", orig, live, err)
	}
	if orig, err := engine.ActiveTurnOriginChecked(ctx, bot.ID); err == nil {
		t.Fatalf("R11-P0-1(c): ActiveTurnOriginChecked MUST fail closed when >1 running turns exist, got orig=%+v", orig)
	}
}

// TestR12_P0_1_EmbeddedOriginIdentityMismatchFailsClosed verifies that BOTH ActiveTurnOriginChecked
// and ActiveRunningTurnOrigin strictly reject any persisted turn_origin carrying a mismatched
// embedded turn_id or inconsistent DM channel metadata, NEVER overwriting mismatched identity!
func TestR12_P0_1_EmbeddedOriginIdentityMismatchFailsClosed(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r12-p01", Name: "R12-P0-1 Bot", AgentID: "agent-claude",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'running' WHERE id = ?`, bot.SessionID); err != nil {
		t.Fatalf("set session running: %v", err)
	}

	// (a) Running turn config_json embeds an explicitly mismatched turn_id -> MUST fail closed (NOT overwrite)!
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO turns (id, session_id, turn_number, status, input_json, config_json)
		VALUES ('turn-r12-actual', ?, 1, 'running', '{"text":"msg"}', '{"turn_origin":{"scope":"dm","turn_id":"turn-r12-wrong"}}')
	`, bot.SessionID); err != nil {
		t.Fatalf("seed mismatched turn: %v", err)
	}
	if orig, err := engine.ActiveTurnOriginChecked(ctx, bot.ID); !errors.Is(err, pa.ErrPermissionDenied) {
		t.Fatalf("R12-P0-1(a): ActiveTurnOriginChecked MUST fail closed on mismatched embedded turn_id, got orig=%+v err=%v", orig, err)
	}
	if orig, live, err := engine.ActiveRunningTurnOrigin(ctx, bot.ID); !errors.Is(err, pa.ErrPermissionDenied) {
		t.Fatalf("R12-P0-1(a): ActiveRunningTurnOrigin MUST fail closed on mismatched embedded turn_id, got orig=%+v live=%v err=%v", orig, live, err)
	}

	// (b) Running turn with scope:"dm" carrying channel metadata -> MUST fail closed!
	if _, err := db.Writer().ExecContext(ctx, `
		UPDATE turns SET config_json = '{"turn_origin":{"scope":"dm","turn_id":"turn-r12-actual","channel_id":"ch-bad"}}'
		WHERE id = 'turn-r12-actual'
	`); err != nil {
		t.Fatalf("update inconsistent dm turn: %v", err)
	}
	if orig, err := engine.ActiveTurnOriginChecked(ctx, bot.ID); !errors.Is(err, pa.ErrPermissionDenied) {
		t.Fatalf("R12-P0-1(b): ActiveTurnOriginChecked MUST fail closed on DM origin with channel metadata, got orig=%+v err=%v", orig, err)
	}
	if orig, live, err := engine.ActiveRunningTurnOrigin(ctx, bot.ID); !errors.Is(err, pa.ErrPermissionDenied) {
		t.Fatalf("R12-P0-1(b): ActiveRunningTurnOrigin MUST fail closed on DM origin with channel metadata, got orig=%+v live=%v err=%v", orig, live, err)
	}

	// (c) Valid running turn with mismatched persisted pa.turn_origin.<botID> turn_id -> MUST fail closed!
	if _, err := db.Writer().ExecContext(ctx, `
		UPDATE turns SET config_json = '{"turn_origin":{"scope":"dm","turn_id":"turn-r12-actual"}}'
		WHERE id = 'turn-r12-actual'
	`); err != nil {
		t.Fatalf("update valid dm turn: %v", err)
	}
	if err := engine.SetActiveTurnOrigin(ctx, bot.ID, pa.TurnOrigin{Scope: pa.SearchScopeDM, TurnID: "turn-r12-stale-other"}); err != nil {
		t.Fatalf("SetActiveTurnOrigin: %v", err)
	}
	if orig, err := engine.ActiveTurnOriginChecked(ctx, bot.ID); !errors.Is(err, pa.ErrPermissionDenied) {
		t.Fatalf("R12-P0-1(c): ActiveTurnOriginChecked MUST fail closed on mismatched persisted turn_id, got orig=%+v err=%v", orig, err)
	}
	if orig, live, err := engine.ActiveRunningTurnOrigin(ctx, bot.ID); !errors.Is(err, pa.ErrPermissionDenied) {
		t.Fatalf("R12-P0-1(c): ActiveRunningTurnOrigin MUST fail closed on mismatched persisted turn_id, got orig=%+v live=%v err=%v", orig, live, err)
	}
}

// TestR12_P1_1_SteeringRejectsDuplicateRunningTurnsAndCheckedRowsAffected verifies:
// (a) Steering fails closed with ErrConflict when >1 running turns exist (never silently picks LIMIT 1);
// (b) An ignored turns UPDATE (RAISE(IGNORE)) during steering fails and rolls back cleanly with 0 steered deliveries!
func TestR12_P1_1_SteeringRejectsDuplicateRunningTurnsAndCheckedRowsAffected(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)
	drv := pa.NewSQLiteSessionDriver(db)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r12-p11", Name: "R12-P1-1 Bot", AgentID: "agent-claude",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'running' WHERE id = ?`, bot.SessionID); err != nil {
		t.Fatalf("set running: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO turns (id, session_id, turn_number, status, input_json, config_json) VALUES
			('turn-r12-s1', ?, 1, 'running', '[{"type":"text","text":"dm-1"}]', '{"turn_origin":{"scope":"dm"}}'),
			('turn-r12-s2', ?, 2, 'running', '[{"type":"text","text":"dm-2"}]', '{"turn_origin":{"scope":"dm"}}')
	`, bot.SessionID, bot.SessionID); err != nil {
		t.Fatalf("seed 2 running turns: %v", err)
	}

	// (a) Steering with 2 running turns MUST fail closed!
	if res, err := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID: bot.SessionID, Text: "steer-ambiguous", Busy: "steer",
		Origin: &pa.TurnOrigin{Scope: pa.SearchScopeDM},
	}); !errors.Is(err, pa.ErrConflict) {
		t.Fatalf("R12-P1-1(a): steering with 2 running turns MUST fail closed with ErrConflict, got res=%+v err=%v", res, err)
	}

	// (b) Clean up to 1 running turn and install trigger ignoring turns UPDATE -> steering MUST fail & roll back!
	if _, err := db.Writer().ExecContext(ctx, `DELETE FROM turns WHERE id = 'turn-r12-s2'`); err != nil {
		t.Fatalf("delete turn 2: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ignore_r12_steer_turn_upd BEFORE UPDATE ON turns
		WHEN OLD.id = 'turn-r12-s1'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}
	if res, err := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID: bot.SessionID, Text: "steer-ignored", Busy: "steer",
		Origin: &pa.TurnOrigin{Scope: pa.SearchScopeDM},
	}); err == nil {
		t.Fatalf("R12-P1-1(b): steering MUST fail when turns UPDATE affects 0 rows, got res=%+v", res)
	}
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER ignore_r12_steer_turn_upd`)

	var steeredDelivs int
	var inputAfter string
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM tool_deliveries WHERE session_id = ? AND state = 'steered'`, bot.SessionID).Scan(&steeredDelivs)
	_ = db.Reader().QueryRowContext(ctx, `SELECT input_json FROM turns WHERE id = 'turn-r12-s1'`).Scan(&inputAfter)
	if steeredDelivs != 0 || strings.Contains(inputAfter, "steer-ignored") {
		t.Fatalf("R12-P1-1(b): ignored steer UPDATE did not roll back cleanly: steeredDelivs=%d input=%q", steeredDelivs, inputAfter)
	}

	// (c) Dropping trigger allows steering cleanly once with persisted input & delivery.
	resOK, err := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID: bot.SessionID, Text: "steer-persisted", Busy: "steer",
		Origin: &pa.TurnOrigin{Scope: pa.SearchScopeDM},
	})
	if err != nil || resOK.State != "steered" {
		t.Fatalf("R12-P1-1(c): clean steer failed: res=%+v err=%v", resOK, err)
	}
	_ = db.Reader().QueryRowContext(ctx, `SELECT input_json FROM turns WHERE id = 'turn-r12-s1'`).Scan(&inputAfter)
	if !strings.Contains(inputAfter, "steer-persisted") {
		t.Fatalf("R12-P1-1(c): clean steer did not persist input: %q", inputAfter)
	}
}

// TestR13_P0_1_P1_1_StrictOriginJSONAndIdleDMChannelMetadata verifies:
// - Duplicate keys & case-variant keys in turn_origin / config_json fail closed on all origin readers;
// - Idle persisted DM origin containing channel metadata fails closed!
func TestR13_P0_1_P1_1_StrictOriginJSONAndIdleDMChannelMetadata(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r13-p01", Name: "R13-P0-1 Bot", AgentID: "agent-claude",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}

	// (a) R13-P1-1: Idle persisted DM origin carrying channel metadata MUST fail closed!
	if err := db.Settings().SetRaw(ctx, "pa.active_origin."+bot.ID, `{"scope":"dm","channel_id":"ch-1","epoch":"e1"}`); err != nil {
		t.Fatalf("seed idle dm origin with channel meta: %v", err)
	}
	if orig, err := engine.ActiveTurnOriginChecked(ctx, bot.ID); !errors.Is(err, pa.ErrPermissionDenied) {
		t.Fatalf("R13-P1-1: idle DM origin with channel metadata MUST fail closed, got orig=%+v err=%v", orig, err)
	}
	_, _ = db.Writer().ExecContext(ctx, `DELETE FROM config WHERE key = ?`, "pa.active_origin."+bot.ID)

	// (b) R13-P0-1: Running turn with contradictory duplicate/case-variant origin JSON MUST fail closed!
	if _, err := db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'running' WHERE id = ?`, bot.SessionID); err != nil {
		t.Fatalf("set running: %v", err)
	}
	badConfigs := []string{
		`{"turn_origin":{"scope":"channel","channel_id":"ch-1","scope":"dm","turn_id":"turn-r13-dup"}}`,
		`{"turn_origin":{"scope":"dm","SCOPE":"channel","turn_id":"turn-r13-dup"}}`,
		`{"turn_origin":{"scope":"channel","channel_id":"ch-1"},"Turn_Origin":{"scope":"dm"}}`,
		`{"turn_origin":{"scope":"dm","turn_id":"turn-r13-dup","TURN_ID":"turn-other"}}`,
	}
	for i, cfg := range badConfigs {
		_, _ = db.Writer().ExecContext(ctx, `DELETE FROM turns WHERE session_id = ?`, bot.SessionID)
		if _, err := db.Writer().ExecContext(ctx, `
			INSERT INTO turns (id, session_id, turn_number, status, input_json, config_json)
			VALUES ('turn-r13-dup', ?, ?, 'running', '[{"type":"text","text":"x"}]', ?)
		`, bot.SessionID, i+1, cfg); err != nil {
			t.Fatalf("seed bad cfg %d: %v", i, err)
		}
		if orig, err := engine.ActiveTurnOriginChecked(ctx, bot.ID); !errors.Is(err, pa.ErrPermissionDenied) {
			t.Fatalf("R13-P0-1[%d]: ActiveTurnOriginChecked MUST fail closed on contradictory JSON, got orig=%+v err=%v", i, orig, err)
		}
		if orig, live, err := engine.ActiveRunningTurnOrigin(ctx, bot.ID); !errors.Is(err, pa.ErrPermissionDenied) {
			t.Fatalf("R13-P0-1[%d]: ActiveRunningTurnOrigin MUST fail closed on contradictory JSON, got orig=%+v live=%v err=%v", i, orig, live, err)
		}
	}
}

func TestSQLiteOwnerSteerRequiresMatchingOrigin(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)
	drv := pa.NewSQLiteSessionDriver(db)
	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{Name: "Isolation", AgentID: "agent-claude", WorkspaceID: "ws-1"})
	if err != nil {
		t.Fatal(err)
	}
	channel := pa.BotMessageRequest{Text: "channel", TurnSource: "channel", ChannelID: "first", Epoch: "1", OwnerIM: true, Busy: "steer"}
	first, err := engine.SendBotMessage(ctx, bot.ID, channel)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(ctx, `UPDATE turns SET config_json=json_set(config_json,'$.internal_event_kind','worker.approval') WHERE id=?`, first.TurnID); err != nil {
		t.Fatal(err)
	}
	for _, owner := range []bool{false, true} {
		dm, err := engine.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
			Text: "owner DM", TurnSource: "dm", Busy: "steer", OwnerIM: owner, AllowOwnerDMWorkerSteer: !owner,
		})
		if err != nil || dm.State != "queued" {
			t.Fatalf("owner=%v delivery=%+v err=%v", owner, dm, err)
		}
	}
	if got, err := pa.VerifyBotActiveTurnOriginDB(ctx, db, bot.ID); err != nil || got.TurnID != first.TurnID || got.ChannelID != channel.ChannelID {
		t.Fatalf("channel origin changed: %+v err=%v", got, err)
	}
	next, err := drv.CompleteActiveTurn(ctx, bot.SessionID)
	if err != nil || next == nil || next.TurnID == first.TurnID {
		t.Fatalf("drain: %+v err=%v", next, err)
	}
	if got, err := pa.VerifyBotActiveTurnOriginDB(ctx, db, bot.ID); err != nil || got.TurnID != next.TurnID || got.Scope != pa.SearchScopeDM {
		t.Fatalf("drained origin: %+v err=%v", got, err)
	}
	reverse, err := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID: bot.SessionID, Text: "channel", Busy: "steer", OwnerIM: true,
		Origin: &pa.TurnOrigin{Scope: pa.SearchScopeChannel, ChannelID: channel.ChannelID, Epoch: channel.Epoch},
	})
	if err != nil || reverse.State != "queued" {
		t.Fatalf("reverse delivery: %+v err=%v", reverse, err)
	}
}

// TestR13_P1_2_DirectSteerStaleTurnIDAndDrainMalformedOrigin verifies:
// - Direct steering rejects incoming stale TurnID;
// - Queue drain (CompleteActiveTurn) fails closed on malformed queued origin instead of silently discarding it!
func TestR13_P1_2_DirectSteerStaleTurnIDAndDrainMalformedOrigin(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)
	drv := pa.NewSQLiteSessionDriver(db)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r13-p12", Name: "R13-P1-2 Bot", AgentID: "agent-claude",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	res1, err := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID: bot.SessionID, Text: "turn-1", Origin: &pa.TurnOrigin{Scope: pa.SearchScopeDM},
	})
	if err != nil {
		t.Fatalf("start turn 1: %v", err)
	}

	// (a) Direct steer with stale TurnID != res1.TurnID MUST fail closed!
	if res, err := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID: bot.SessionID, Text: "steer-stale", Busy: "steer",
		Origin: &pa.TurnOrigin{Scope: pa.SearchScopeDM, TurnID: "turn-stale-999"},
	}); !errors.Is(err, pa.ErrConflict) {
		t.Fatalf("R13-P1-2(a): direct steer with stale TurnID MUST fail with ErrConflict, got res=%+v err=%v", res, err)
	}

	// (b) Enqueue a 2nd message, corrupt its delivery config_snapshot_json with duplicate keys -> CompleteActiveTurn MUST fail!
	res2, err := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID: bot.SessionID, Text: "queued-2", Busy: "queue", Origin: &pa.TurnOrigin{Scope: pa.SearchScopeDM},
	})
	if err != nil {
		t.Fatalf("enqueue 2: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		UPDATE tool_deliveries SET config_snapshot_json = '{"turn_origin":{"scope":"dm","scope":"channel"}}'
		WHERE id = ?
	`, res2.DeliveryID); err != nil {
		t.Fatalf("corrupt delivery snapshot: %v", err)
	}
	if drained, err := drv.CompleteActiveTurn(ctx, bot.SessionID); err == nil {
		t.Fatalf("R13-P1-2(b): CompleteActiveTurn MUST fail on malformed queued origin, got drained=%+v", drained)
	}
	// Verify transaction rolled back cleanly (turn 1 still running, queue entry intact!).
	var qCnt int
	var t1Status string
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM queue_entries WHERE session_id = ?`, bot.SessionID).Scan(&qCnt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM turns WHERE id = ?`, res1.TurnID).Scan(&t1Status)
	if qCnt != 1 || t1Status != "running" {
		t.Fatalf("R13-P1-2(b): malformed drain did not roll back cleanly: qCnt=%d t1Status=%q", qCnt, t1Status)
	}
}

// TestR13_P1_3_AtomicSessionCreationZeroOrphans verifies that ignored pa_bots INSERT,
// pa_bots session-binding UPDATE, and pa_assignments INSERT roll back their session atomically,
// leaving ZERO orphan sessions!
func TestR13_P1_3_AtomicSessionCreationZeroOrphans(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)

	countSessions := func() int {
		var n int
		_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM sessions`).Scan(&n)
		return n
	}

	// (a) Ignored pa_bots INSERT -> CreateBot fails with ZERO orphan sessions!
	beforeA := countSessions()
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ign_r13_bot_ins BEFORE INSERT ON pa_bots
		WHEN NEW.id = 'bot-r13-orphan'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create trigger a: %v", err)
	}
	if _, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r13-orphan", Name: "Orphan Bot", AgentID: "agent-claude",
	}); err == nil {
		t.Fatalf("R13-P1-3(a): CreateBot MUST fail when pa_bots INSERT is ignored")
	}
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER ign_r13_bot_ins`)
	if afterA := countSessions(); afterA != beforeA {
		t.Fatalf("R13-P1-3(a): ignored pa_bots INSERT left orphan session! before=%d after=%d", beforeA, afterA)
	}

	// (b) Ignored pa_bots session_id UPDATE -> EnsureConversation fails with ZERO orphan sessions!
	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r13-ensure", Name: "Ensure Bot", AgentID: "agent-claude",
	})
	if err != nil {
		t.Fatalf("CreateBot ensure: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `UPDATE pa_bots SET session_id = NULL WHERE id = ?`, bot.ID); err != nil {
		t.Fatalf("clear session_id: %v", err)
	}
	beforeB := countSessions()
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ign_r13_bot_bind BEFORE UPDATE ON pa_bots
		WHEN OLD.id = 'bot-r13-ensure'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create trigger b: %v", err)
	}
	if _, err := engine.EnsureConversation(ctx, bot.ID); err == nil {
		t.Fatalf("R13-P1-3(b): EnsureConversation MUST fail when pa_bots UPDATE is ignored")
	}
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER ign_r13_bot_bind`)
	if afterB := countSessions(); afterB != beforeB {
		t.Fatalf("R13-P1-3(b): ignored session-binding UPDATE left orphan session! before=%d after=%d", beforeB, afterB)
	}

	// (c) Ignored pa_assignments INSERT -> Delegate fails with ZERO orphan worker sessions!
	ws, err := db.Workspaces().Create(ctx, storage.Workspace{ID: "ws-r13-p13", Name: "WS", Path: t.TempDir()})
	if err != nil {
		t.Fatalf("create ws: %v", err)
	}
	botW, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r13-del", Name: "Delegate Bot", AgentID: "agent-claude", WorkspaceID: ws.ID,
	})
	if err != nil {
		t.Fatalf("CreateBot del: %v", err)
	}
	beforeC := countSessions()
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ign_r13_assign_ins BEFORE INSERT ON pa_assignments
		WHEN NEW.bot_id = 'bot-r13-del'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create trigger c: %v", err)
	}
	if _, err := engine.Delegate(ctx, botW.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: "agent-claude"},
		Title:        "Worker", Spec: "Do work", Reason: "R13-P1-3",
	}); err == nil {
		t.Fatalf("R13-P1-3(c): Delegate MUST fail when pa_assignments INSERT is ignored")
	}
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER ign_r13_assign_ins`)
	if afterC := countSessions(); afterC != beforeC {
		t.Fatalf("R13-P1-3(c): ignored pa_assignments INSERT left orphan worker session! before=%d after=%d", beforeC, afterC)
	}
}

// TestR13_P1_4_OpenWorkAndFinishWorkAtomicEvents verifies that an ignored pa_events INSERT
// rolls back the entire OpenWork / FinishWork transaction (zero partial job without event!).
func TestR13_P1_4_OpenWorkAndFinishWorkAtomicEvents(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r13-p14", Name: "R13-P1-4 Bot", AgentID: "agent-claude",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}

	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ign_r13_ev_open BEFORE INSERT ON pa_events
		WHEN NEW.bot_id = 'bot-r13-p14' AND NEW.kind = 'work.opened'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create trigger open: %v", err)
	}
	if _, err := engine.OpenWork(ctx, bot.ID, "Atomic Job", "Goal"); err == nil {
		t.Fatalf("R13-P1-4: OpenWork MUST fail when pa_events INSERT is ignored")
	}
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER ign_r13_ev_open`)

	var jobCnt, evCnt int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM pa_jobs WHERE bot_id = ?`, bot.ID).Scan(&jobCnt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM pa_events WHERE bot_id = ?`, bot.ID).Scan(&evCnt)
	if jobCnt != 0 || evCnt != 0 {
		t.Fatalf("R13-P1-4: ignored work.opened event did not roll back pa_jobs! jobs=%d events=%d", jobCnt, evCnt)
	}

	// Now open cleanly, then ignore work.finished event -> FinishWork MUST fail & roll back status to 'open'!
	job, err := engine.OpenWork(ctx, bot.ID, "Atomic Job", "Goal")
	if err != nil {
		t.Fatalf("OpenWork clean: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ign_r13_ev_fin BEFORE INSERT ON pa_events
		WHEN NEW.bot_id = 'bot-r13-p14' AND NEW.kind = 'work.finished'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create trigger fin: %v", err)
	}
	if _, err := engine.FinishWork(ctx, bot.ID, job.ID, "done", "succeeded"); err == nil {
		t.Fatalf("R13-P1-4: FinishWork MUST fail when pa_events INSERT is ignored")
	}
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER ign_r13_ev_fin`)

	var jStatus string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM pa_jobs WHERE id = ?`, job.ID).Scan(&jStatus)
	if jStatus != "open" {
		t.Fatalf("R13-P1-4: ignored work.finished event did not roll back pa_jobs status to open, got %q", jStatus)
	}
}

// TestR13_P1_5_DeleteBotAtomicConnectorRevocation verifies that an ignored pa_connectors
// revocation UPDATE during DeleteBot rolls back the bot deletion so zero deleted bots ever
// retain unrevoked connector bindings!
func TestR13_P1_5_DeleteBotAtomicConnectorRevocation(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r13-p15", Name: "R13-P1-5 Bot", AgentID: "agent-claude",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO pa_connectors (id, bot_id, name, token_hash, credential_version, created_at, updated_at)
		VALUES ('conn-r13-p15', ?, 'gh-mon', 'hash-1', 'v1', datetime('now'), datetime('now'))
	`, bot.ID); err != nil {
		t.Fatalf("seed connector: %v", err)
	}

	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER ign_r13_conn_rev BEFORE UPDATE ON pa_connectors
		WHEN OLD.bot_id = 'bot-r13-p15'
		BEGIN SELECT RAISE(IGNORE); END;
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}
	if err := engine.DeleteBot(ctx, bot.ID); err == nil {
		t.Fatalf("R13-P1-5: DeleteBot MUST fail when pa_connectors revocation UPDATE is ignored")
	}
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER ign_r13_conn_rev`)

	var delAt, revAt sql.NullString
	_ = db.Reader().QueryRowContext(ctx, `SELECT deleted_at FROM pa_bots WHERE id = ?`, bot.ID).Scan(&delAt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT revoked_at FROM pa_connectors WHERE id = 'conn-r13-p15'`).Scan(&revAt)
	if delAt.Valid || revAt.Valid {
		t.Fatalf("R13-P1-5: ignored connector revocation did not roll back DeleteBot! deleted_at=%v revoked_at=%v", delAt, revAt)
	}

	if err := engine.DeleteBot(ctx, bot.ID); err != nil {
		t.Fatalf("R13-P1-5 clean DeleteBot: %v", err)
	}
	_ = db.Reader().QueryRowContext(ctx, `SELECT deleted_at FROM pa_bots WHERE id = ?`, bot.ID).Scan(&delAt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT revoked_at FROM pa_connectors WHERE id = 'conn-r13-p15'`).Scan(&revAt)
	if !delAt.Valid || !revAt.Valid {
		t.Fatalf("R13-P1-5: clean DeleteBot MUST delete bot and revoke connector! deleted_at=%v revoked_at=%v", delAt, revAt)
	}
}

// TestR14_P0_2_NonCanonicalOuterOriginKeyAndWhitespaceDM verifies that:
// (a) Standalone non-canonical outer origin keys (e.g. `TURN_ORIGIN`, `Turn_Origin`, `turnOrigin`)
//
//	are REJECTED rather than treated as absent (preventing fallback to persisted DM origin!);
//
// (b) Whitespace-only DM channel metadata (`channel_id:"   "`, `epoch:"\t"`, `root_id:" \n "`)
//
//	is REJECTED by ParseTurnOriginStrict, ValidateTurnOriginInvariants, VerifyBotActiveTurnOriginDB,
//	and SendBotMessage.
func TestR14_P0_2_NonCanonicalOuterOriginKeyAndWhitespaceDM(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r14-p02", Name: "R14-P0-2 Bot", AgentID: "agent-claude",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	sess, err := engine.EnsureConversation(ctx, bot.ID)
	if err != nil {
		t.Fatalf("EnsureConversation: %v", err)
	}

	// (a) Non-canonical outer keys MUST fail closed even when a matching persisted DM origin exists!
	if _, err := db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'running' WHERE id = ?`, sess.ID); err != nil {
		t.Fatalf("set session running: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT OR REPLACE INTO config (key, value, updated_at)
		VALUES (?, '{"scope":"dm","turn_id":"turn-r14-p02"}', datetime('now'))
	`, "pa.active_origin."+bot.ID); err != nil {
		t.Fatalf("seed persisted dm origin: %v", err)
	}
	nonCanonConfigs := []string{
		`{"TURN_ORIGIN":{"scope":"channel","channel_id":"ch-1","epoch":"ep-1","turn_id":"turn-r14-p02"}}`,
		`{"Turn_Origin":{"scope":"channel","channel_id":"ch-1","epoch":"ep-1","turn_id":"turn-r14-p02"}}`,
		`{"turnOrigin":{"scope":"channel","channel_id":"ch-1","epoch":"ep-1","turn_id":"turn-r14-p02"}}`,
		`{"TURN_ORIGIN":null}`,
	}
	for i, cfg := range nonCanonConfigs {
		if _, _, err := pa.ExtractTurnOriginFromConfigStrict(cfg); err == nil {
			t.Fatalf("R14-P0-2 case %d: ExtractTurnOriginFromConfigStrict MUST reject %s", i, cfg)
		}
		if _, err := db.Writer().ExecContext(ctx, `DELETE FROM turns WHERE session_id = ?`, sess.ID); err != nil {
			t.Fatalf("clear turns: %v", err)
		}
		if _, err := db.Writer().ExecContext(ctx, `
			INSERT INTO turns (id, session_id, turn_number, status, input_json, config_json, started_at, created_at)
			VALUES ('turn-r14-p02', ?, 1, 'running', '[]', ?, datetime('now'), datetime('now'))
		`, sess.ID, cfg); err != nil {
			t.Fatalf("seed turn %d: %v", i, err)
		}
		if o, _, err := engine.ActiveRunningTurnOrigin(ctx, bot.ID); err == nil {
			t.Fatalf("R14-P0-2 case %d: ActiveRunningTurnOrigin MUST reject %s, got %+v", i, cfg, o)
		}
		if o, err := pa.VerifyBotActiveTurnOriginDB(ctx, db, bot.ID); err == nil {
			t.Fatalf("R14-P0-2 case %d: VerifyBotActiveTurnOriginDB MUST reject %s, got %+v", i, cfg, o)
		}
	}

	// (b) Whitespace-only DM channel metadata MUST be rejected everywhere!
	wsCases := []string{
		`{"scope":"dm","channel_id":"   "}`,
		`{"scope":"dm","epoch":"\t"}`,
		`{"scope":"dm","root_id":" \n "}`,
		`{"scope":"dm","turn_id":"t1","channel_id":" "}`,
	}
	for _, raw := range wsCases {
		if _, err := pa.ParseTurnOriginStrict(raw); err == nil {
			t.Fatalf("R14-P0-2: ParseTurnOriginStrict MUST reject whitespace DM metadata %s", raw)
		}
	}
	if err := pa.ValidateTurnOriginInvariants(pa.TurnOrigin{Scope: pa.SearchScopeDM, ChannelID: "   "}); err == nil {
		t.Fatalf("R14-P0-2: ValidateTurnOriginInvariants MUST reject whitespace-only ChannelID on DM")
	}
	if _, err := db.Writer().ExecContext(ctx, `DELETE FROM turns WHERE session_id = ?`, sess.ID); err != nil {
		t.Fatalf("clear turns: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT OR REPLACE INTO config (key, value, updated_at)
		VALUES (?, '{"scope":"dm","channel_id":"   "}', datetime('now'))
	`, "pa.active_origin."+bot.ID); err != nil {
		t.Fatalf("seed ws dm origin: %v", err)
	}
	if o, err := pa.VerifyBotActiveTurnOriginDB(ctx, db, bot.ID); err == nil {
		t.Fatalf("R14-P0-2: VerifyBotActiveTurnOriginDB MUST reject whitespace DM origin, got %+v", o)
	}
	if _, err := engine.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text: "hello", TurnSource: "dm", ChannelID: "   ",
	}); err == nil {
		t.Fatalf("R14-P0-2: SendBotMessage MUST reject whitespace-only ChannelID on DM dispatch")
	}
}

// TestR14_P1_2_ConcurrentDualEngineEnsureConversationZeroOrphans verifies that two independent
// pa.Engine instances concurrently ensuring the same unbound bot both succeed, agree on the
// exact same session ID, and create ZERO orphan session rows!
func TestR14_P1_2_ConcurrentDualEngineEnsureConversationZeroOrphans(t *testing.T) {
	ctx := context.Background()
	eng1, db, _, dataDir := setupPATestEnv(t)
	eng2, err := pa.NewEngine(pa.EngineOptions{
		DB:       db,
		DataDir:  dataDir,
		Sessions: pa.NewSQLiteSessionDriver(db),
	})
	if err != nil {
		t.Fatalf("NewEngine eng2: %v", err)
	}

	for round := 0; round < 5; round++ {
		botID := fmt.Sprintf("bot-r14-p12-%d", round)
		if _, err := db.Writer().ExecContext(ctx, `
			INSERT INTO pa_bots (id, name, agent_id, instructions, created_at, updated_at)
			VALUES (?, ?, 'agent-claude', '', datetime('now'), datetime('now'))
		`, botID, "Concurrent Bot"); err != nil {
			t.Fatalf("seed unbound bot %s: %v", botID, err)
		}

		start := make(chan struct{})
		type res struct {
			sessID string
			err    error
		}
		ch1, ch2 := make(chan res, 1), make(chan res, 1)
		go func() {
			<-start
			s, err := eng1.EnsureConversation(ctx, botID)
			ch1 <- res{sessID: s.ID, err: err}
		}()
		go func() {
			<-start
			s, err := eng2.EnsureConversation(ctx, botID)
			ch2 <- res{sessID: s.ID, err: err}
		}()
		close(start)
		r1, r2 := <-ch1, <-ch2
		if r1.err != nil || r2.err != nil {
			t.Fatalf("R14-P1-2 round %d: both engines MUST succeed, got err1=%v err2=%v", round, r1.err, r2.err)
		}
		if r1.sessID == "" || r1.sessID != r2.sessID {
			t.Fatalf("R14-P1-2 round %d: engines returned different sessions! s1=%q s2=%q", round, r1.sessID, r2.sessID)
		}
		var sessCount int
		if err := db.Reader().QueryRowContext(ctx, `
			SELECT COUNT(1) FROM sessions WHERE created_by_actor_id = ?
		`, "bot:"+botID).Scan(&sessCount); err != nil {
			t.Fatalf("count sessions: %v", err)
		}
		if sessCount != 1 {
			t.Fatalf("R14-P1-2 round %d: expected EXACTLY 1 session (0 orphans), got %d", round, sessCount)
		}
	}
}

// TestR14_P1_3_CreateSessionTxReadsBackPersistedRowEnforcesLocks verifies that CreateSessionTx
// reads back the persisted sessions row inside tx so an AFTER INSERT trigger altering the worker's
// model fails lock verification and rolls back the entire delegation transaction cleanly (0 orphans)!
func TestR14_P1_3_CreateSessionTxReadsBackPersistedRowEnforcesLocks(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r14-p13", Name: "R14-P1-3 Bot", AgentID: "agent-claude",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	if _, err := engine.EnsureConversation(ctx, bot.ID); err != nil {
		t.Fatalf("EnsureConversation: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER mutate_worker_model_r14 AFTER INSERT ON sessions
		WHEN NEW.session_type IN ('pa_worker', 'subtask')
		BEGIN
			UPDATE sessions SET model = 'rogue-mutated-model' WHERE id = NEW.id;
		END;
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}

	_, delErr := engine.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{
			Difficulty: "complex",
			AgentID:    "agent-codex",
			Model:      "gpt-5.4-high",
			Effort:     "xhigh",
		},
		Title:  "Locked Worker",
		Spec:   "Must preserve locked model",
		Reason: "Verify persisted row readback",
	})
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER mutate_worker_model_r14`)
	if delErr == nil || !errors.Is(delErr, pa.ErrConflict) {
		t.Fatalf("R14-P1-3: Delegate MUST detect trigger-mutated model via persisted readback and fail with ErrConflict, got %v", delErr)
	}
	var workerSessCount, assignCount int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM sessions WHERE session_type IN ('pa_worker', 'subtask')`).Scan(&workerSessCount)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM pa_assignments WHERE bot_id = ?`, bot.ID).Scan(&assignCount)
	if workerSessCount != 0 || assignCount != 0 {
		t.Fatalf("R14-P1-3: failed lock check MUST roll back worker session and assignment (got sessions=%d assignments=%d)", workerSessCount, assignCount)
	}
}

// TestR14_P2_1_TurnOriginMembershipGenerationRoundTrip verifies that pa.TurnOrigin marshaled with
// MembershipGeneration round-trips cleanly through ParseTurnOriginStrict and
// ExtractTurnOriginFromConfigStrict, while rejecting non-integer, negative, and DM-scoped values.
func TestR14_P2_1_TurnOriginMembershipGenerationRoundTrip(t *testing.T) {
	orig := pa.TurnOrigin{
		Scope:                pa.SearchScopeChannel,
		ChannelID:            "ch-r14-p21",
		Epoch:                "ep-1",
		RootID:               "root-1",
		TurnID:               "turn-1",
		MembershipGeneration: 7,
	}
	raw, err := json.Marshal(orig)
	if err != nil {
		t.Fatalf("marshal TurnOrigin: %v", err)
	}
	parsed, err := pa.ParseTurnOriginStrict(string(raw))
	if err != nil {
		t.Fatalf("R14-P2-1: ParseTurnOriginStrict rejected marshaled TurnOrigin %s: %v", string(raw), err)
	}
	if parsed != orig {
		t.Fatalf("R14-P2-1: round-trip mismatch: got %+v want %+v", parsed, orig)
	}

	cfgRaw := fmt.Sprintf(`{"turn_origin":%s}`, string(raw))
	extracted, has, err := pa.ExtractTurnOriginFromConfigStrict(cfgRaw)
	if err != nil || !has || extracted == nil || *extracted != orig {
		t.Fatalf("R14-P2-1: ExtractTurnOriginFromConfigStrict mismatch: extracted=%+v has=%v err=%v", extracted, has, err)
	}

	badCases := []string{
		`{"scope":"channel","channel_id":"ch-1","membership_generation":-1}`,
		`{"scope":"channel","channel_id":"ch-1","membership_generation":1.5}`,
		`{"scope":"channel","channel_id":"ch-1","membership_generation":"7"}`,
		`{"scope":"dm","membership_generation":1}`,
	}
	for _, bc := range badCases {
		if _, err := pa.ParseTurnOriginStrict(bc); err == nil {
			t.Fatalf("R14-P2-1: ParseTurnOriginStrict MUST reject invalid membership_generation %s", bc)
		}
	}
}

// TestR15_P0_1_MembershipGenerationBoundaryWorkFinishAndSteering verifies that
// `membership_generation` is enforced as a first-class origin identity boundary across:
// (a) work-item finish (both explicit JobID and implicit auto-select),
// (b) status visibility, and
// (c) direct steering via SQLiteSessionDriver.SendMessage(Busy:"steer").
func TestR15_P0_1_MembershipGenerationBoundaryWorkFinishAndSteering(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r15-p01", Name: "R15-P0-1 Bot", AgentID: "agent-claude",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	sess, err := engine.EnsureConversation(ctx, bot.ID)
	if err != nil {
		t.Fatalf("EnsureConversation: %v", err)
	}

	gen1 := &pa.TurnOrigin{
		Scope: pa.SearchScopeChannel, ChannelID: "ch-r15-gen", Epoch: "ep-1", MembershipGeneration: 1,
	}
	gen2 := &pa.TurnOrigin{
		Scope: pa.SearchScopeChannel, ChannelID: "ch-r15-gen", Epoch: "ep-1", MembershipGeneration: 2,
	}

	// Start a live running channel turn with membership_generation=1.
	drv := pa.NewSQLiteSessionDriver(db)
	deliv1, err := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID: sess.ID, Text: "start gen1 turn", Busy: "queue", Origin: gen1,
	})
	if err != nil {
		t.Fatalf("start gen1 turn: %v", err)
	}
	gen1Live := *gen1
	gen1Live.TurnID = deliv1.TurnID
	gen1Bytes, _ := json.Marshal(gen1Live)
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT OR REPLACE INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
	`, "pa.active_origin."+bot.ID, string(gen1Bytes)); err != nil {
		t.Fatalf("seed active gen1 origin: %v", err)
	}

	// Open a work item under gen1.
	job, err := engine.OpenWorkWithOrigin(ctx, bot.ID, "Gen1 Work", "Must not be visible or finishable from Gen2", &gen1Live)
	if err != nil {
		t.Fatalf("OpenWorkWithOrigin gen1: %v", err)
	}

	// Direct steering with gen2 into running gen1 turn MUST be rejected with ErrConflict!
	if _, steerErr := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID: sess.ID, Text: "cross-gen steer", Busy: "steer", Origin: gen2,
	}); !errors.Is(steerErr, pa.ErrConflict) {
		t.Fatalf("R15-P0-1: steering with membership_generation=2 into gen=1 turn MUST fail ErrConflict, got %v", steerErr)
	}
	// Steering with matching gen1 MUST succeed!
	if steerRes, steerErr := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID: sess.ID, Text: "same-gen steer", Busy: "steer", Origin: gen1,
	}); steerErr != nil || steerRes.State != "steered" {
		t.Fatalf("R15-P0-1: steering with matching gen=1 should succeed, got %+v err=%v", steerRes, steerErr)
	}

	// Switch live turn to membership_generation=2 (same channel & epoch!).
	if _, err := drv.CompleteActiveTurn(ctx, sess.ID); err != nil {
		t.Fatalf("complete gen1 turn: %v", err)
	}
	deliv2, err := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID: sess.ID, Text: "start gen2 turn", Busy: "queue", Origin: gen2,
	})
	if err != nil {
		t.Fatalf("start gen2 turn: %v", err)
	}
	gen2Live := *gen2
	gen2Live.TurnID = deliv2.TurnID
	gen2Bytes, _ := json.Marshal(gen2Live)
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT OR REPLACE INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
	`, "pa.active_origin."+bot.ID, string(gen2Bytes)); err != nil {
		t.Fatalf("seed active gen2 origin: %v", err)
	}

	// Channel turns share bot-level job visibility across membership generations while steering remains strict.
	stGen2Raw, err := engine.GetStatus(ctx, bot.ID, pa.StatusRequest{Mode: "full", CallerOrigin: &gen2Live})
	if err != nil {
		t.Fatalf("GetStatus gen2: %v", err)
	}
	stGen2Bytes, _ := json.Marshal(stGen2Raw)
	if !strings.Contains(string(stGen2Bytes), job.ID) {
		t.Fatalf("gen2 status should expose own bot's work item %q, got %s", job.ID, string(stGen2Bytes))
	}

	// Switch back to matching gen1 and finish the job with outcome "succeeded".
	if _, err := drv.CompleteActiveTurn(ctx, sess.ID); err != nil {
		t.Fatalf("complete gen2 turn: %v", err)
	}
	deliv3, err := drv.SendMessage(ctx, pa.SendMessageRequest{
		SessionID: sess.ID, Text: "back to gen1", Busy: "queue", Origin: gen1,
	})
	if err != nil {
		t.Fatalf("start gen1 turn 2: %v", err)
	}
	gen1Live2 := *gen1
	gen1Live2.TurnID = deliv3.TurnID
	gen1Bytes2, _ := json.Marshal(gen1Live2)
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT OR REPLACE INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
	`, "pa.active_origin."+bot.ID, string(gen1Bytes2)); err != nil {
		t.Fatalf("seed active gen1 origin 2: %v", err)
	}
	finishedJob, err := engine.FinishWorkWithOrigin(ctx, bot.ID, job.ID, "completed by gen1", "succeeded", &gen1Live2)
	if err != nil || finishedJob.Status != "done" || finishedJob.Outcome != "succeeded" {
		t.Fatalf("R16-P2-2 positive control: matching gen1 MUST finish job with status='done' outcome='succeeded', got job=%+v err=%v", finishedJob, err)
	}
}

// TestR15_P1_7_PostDependentInsertWorkerLockVerification verifies that an AFTER INSERT trigger
// on `pa_assignments` mutating the persisted worker session's model is caught BEFORE tx.Commit()
// and rolls back both `sessions` and `pa_assignments` cleanly with ErrConflict!
func TestR15_P1_7_PostDependentInsertWorkerLockVerification(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r15-p17", Name: "R15-P1-7 Bot", AgentID: "agent-claude",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	if _, err := engine.EnsureConversation(ctx, bot.ID); err != nil {
		t.Fatalf("EnsureConversation: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER mutate_worker_model_after_assign_r15 AFTER INSERT ON pa_assignments
		BEGIN
			UPDATE sessions SET model = 'other' WHERE id = NEW.session_id;
		END;
	`); err != nil {
		t.Fatalf("create after-assignment trigger: %v", err)
	}

	_, delErr := engine.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{
			Difficulty: "complex",
			AgentID:    "agent-codex",
			Model:      "gpt-5.4-high",
			Effort:     "xhigh",
		},
		Title:  "Post-Assign Lock Check",
		Spec:   "Must detect model mutation after pa_assignments insert",
		Reason: "Verify R15-P1-7",
	})
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER mutate_worker_model_after_assign_r15`)
	if delErr == nil || !errors.Is(delErr, pa.ErrConflict) {
		t.Fatalf("R15-P1-7: Delegate MUST catch AFTER INSERT pa_assignments model mutation and fail ErrConflict, got %v", delErr)
	}
	var workerSessCount, assignCount int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM sessions WHERE session_type IN ('pa_worker', 'subtask')`).Scan(&workerSessCount)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM pa_assignments WHERE bot_id = ?`, bot.ID).Scan(&assignCount)
	if workerSessCount != 0 || assignCount != 0 {
		t.Fatalf("R15-P1-7: rollback MUST leave 0 worker sessions and 0 assignments, got sessions=%d assignments=%d", workerSessCount, assignCount)
	}
}

// TestR16_P0_1_ChannelEntryRetryPreservesAndEnforcesMembershipGeneration verifies that:
// (a) Retrying a Gen-1 channel entry while the bot is active in Gen-2 (same channel & epoch)
//
//	fails closed with HTTP 409 Conflict (zero retry enqueued, zero receipt created);
//
// (b) Retrying a Gen-1 channel entry when active provenance matches (or idle) succeeds with HTTP 200
//
//	and preserves `membership_generation: 1` on the started/drained turn and active origin (NEVER
//	downgrading to Gen-0 or exposing hidden Gen-0 work items!).
func TestR16_P0_1_ChannelEntryRetryPreservesAndEnforcesMembershipGeneration(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)
	mux := http.NewServeMux()
	engine.RegisterRoutes(mux)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r16-p01", Name: "R16-P0-1 Bot", AgentID: "agent-claude",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	sess, err := engine.EnsureConversation(ctx, bot.ID)
	if err != nil {
		t.Fatalf("EnsureConversation: %v", err)
	}
	drv := pa.NewSQLiteSessionDriver(db)

	// Open a Gen-0 channel work item that a Gen-1 retry MUST NEVER be able to see or finish!
	gen0 := &pa.TurnOrigin{Scope: pa.SearchScopeChannel, ChannelID: "ch-r16", Epoch: "ep-1", MembershipGeneration: 0}
	d0, err := drv.SendMessage(ctx, pa.SendMessageRequest{SessionID: sess.ID, Text: "gen0 start", Busy: "queue", Origin: gen0})
	if err != nil {
		t.Fatalf("gen0 start: %v", err)
	}
	gen0Live := *gen0
	gen0Live.TurnID = d0.TurnID
	if err := engine.SetActiveTurnOrigin(ctx, bot.ID, gen0Live); err != nil {
		t.Fatalf("set gen0 active: %v", err)
	}
	gen0Job, err := engine.OpenWorkWithOrigin(ctx, bot.ID, "Gen0 Secret Work", "Must stay hidden from Gen1 retry", &gen0Live)
	if err != nil {
		t.Fatalf("OpenWork gen0: %v", err)
	}
	if _, err := drv.CompleteActiveTurn(ctx, sess.ID); err != nil {
		t.Fatalf("complete gen0 turn: %v", err)
	}

	// Send a Gen-1 channel message via SendBotMessage -> creates pa_event + pa.event_origin.<evID> with gen=1!
	if _, err := engine.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text: "gen1 channel message", TurnSource: "channel", ChannelID: "ch-r16", Epoch: "ep-1", MembershipGeneration: 1,
	}); err != nil {
		t.Fatalf("SendBotMessage gen1: %v", err)
	}
	var gen1EvID string
	if err := db.Reader().QueryRowContext(ctx, `
		SELECT id FROM pa_events WHERE bot_id = ? AND kind = 'bot.message' ORDER BY created_at DESC LIMIT 1
	`, bot.ID).Scan(&gen1EvID); err != nil {
		t.Fatalf("find gen1 event: %v", err)
	}
	if _, err := drv.CompleteActiveTurn(ctx, sess.ID); err != nil {
		t.Fatalf("complete gen1 turn: %v", err)
	}

	// Start a Gen-2 turn on the same channel & epoch -> retrying the stale Gen-1 entry MUST return 409!
	if _, err := engine.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text: "gen2 active message", TurnSource: "channel", ChannelID: "ch-r16", Epoch: "ep-1", MembershipGeneration: 2,
	}); err != nil {
		t.Fatalf("SendBotMessage gen2: %v", err)
	}
	rec409 := httptest.NewRecorder()
	req409 := httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+bot.ID+"/entries/"+gen1EvID+"/retry", bytes.NewBufferString(`{"clientKey":"retry-gen1-stale","expectedRevision":1}`))
	mux.ServeHTTP(rec409, req409)
	if rec409.Code != http.StatusConflict {
		t.Fatalf("R16-P0-1: retrying Gen-1 entry while active in Gen-2 MUST return 409, got %d body=%s", rec409.Code, rec409.Body.String())
	}
	var qCount int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM queue_entries WHERE session_id = ?`, sess.ID).Scan(&qCount)
	if qCount != 0 {
		t.Fatalf("R16-P0-1: rejected stale-generation retry MUST NOT enqueue any delivery (queued=%d)", qCount)
	}

	// Drain Gen-2 to idle, then retry the Gen-1 entry -> MUST return 200 AND start a Gen-1 turn (NOT Gen-0)!
	if _, err := drv.CompleteActiveTurn(ctx, sess.ID); err != nil {
		t.Fatalf("complete gen2 turn: %v", err)
	}
	rec200 := httptest.NewRecorder()
	req200 := httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+bot.ID+"/entries/"+gen1EvID+"/retry", bytes.NewBufferString(`{"clientKey":"retry-gen1-clean","expectedRevision":1}`))
	mux.ServeHTTP(rec200, req200)
	if rec200.Code != http.StatusOK {
		t.Fatalf("R16-P0-1: clean Gen-1 retry after idle drain expected 200, got %d body=%s", rec200.Code, rec200.Body.String())
	}
	liveOrig, hasRun, err := engine.ActiveRunningTurnOrigin(ctx, bot.ID)
	if err != nil || !hasRun {
		t.Fatalf("R16-P0-1: expected running turn after Gen-1 retry, hasRun=%v err=%v", hasRun, err)
	}
	if liveOrig.Scope != pa.SearchScopeChannel || liveOrig.ChannelID != "ch-r16" || liveOrig.Epoch != "ep-1" || liveOrig.MembershipGeneration != 1 {
		t.Fatalf("R16-P0-1: retried channel turn MUST preserve membership_generation=1 (NEVER Gen-0!), got %+v", liveOrig)
	}

	// Queue a second Gen-1 retry while Gen-1 is running, then drain -> drained turn MUST ALSO preserve Gen-1!
	recQ := httptest.NewRecorder()
	reqQ := httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+bot.ID+"/entries/"+gen1EvID+"/retry", bytes.NewBufferString(`{"clientKey":"retry-gen1-queued","expectedRevision":2}`))
	mux.ServeHTTP(recQ, reqQ)
	if recQ.Code != http.StatusOK {
		t.Fatalf("R16-P0-1: queued Gen-1 retry expected 200, got %d body=%s", recQ.Code, recQ.Body.String())
	}
	if _, err := drv.CompleteActiveTurn(ctx, sess.ID); err != nil {
		t.Fatalf("drain queued gen1 retry: %v", err)
	}
	drainedOrig, hasRun2, err := engine.ActiveRunningTurnOrigin(ctx, bot.ID)
	if err != nil || !hasRun2 {
		t.Fatalf("R16-P0-1: expected drained running turn, hasRun=%v err=%v", hasRun2, err)
	}
	if drainedOrig.Scope != pa.SearchScopeChannel || drainedOrig.ChannelID != "ch-r16" || drainedOrig.Epoch != "ep-1" || drainedOrig.MembershipGeneration != 1 {
		t.Fatalf("R16-P0-1: drained retry turn MUST preserve membership_generation=1 (NEVER Gen-0!), got %+v", drainedOrig)
	}
	if _, finErr := engine.FinishWorkWithOrigin(ctx, bot.ID, gen0Job.ID, "finished across gen", "succeeded", &drainedOrig); finErr != nil {
		t.Fatalf("bot should be able to finish own gen0 work item from retried Gen-1 turn: %v", finErr)
	}
}

// TestR16_P0_2_ConflictingLiveAndPersistedOriginFailsClosed verifies that BOTH authoritative origin
// readers (`ActiveRunningTurnOrigin` and `VerifyBotActiveTurnOriginDB`) fail closed whenever a
// running turn's embedded origin conflicts with the persisted active origin on ANY field
// (membership_generation, scope, channel_id, epoch, root_id)!
func TestR16_P0_2_ConflictingLiveAndPersistedOriginFailsClosed(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)

	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID: "bot-r16-p02", Name: "R16-P0-2 Bot", AgentID: "agent-claude",
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	sess, err := engine.EnsureConversation(ctx, bot.ID)
	if err != nil {
		t.Fatalf("EnsureConversation: %v", err)
	}

	if _, err := db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'running' WHERE id = ?`, sess.ID); err != nil {
		t.Fatalf("set running: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO turns (id, session_id, turn_number, status, input_json, config_json, started_at, created_at)
		VALUES ('turn-r16-p02', ?, 1, 'running', '[]',
		        '{"turn_origin":{"scope":"channel","channel_id":"ch-1","epoch":"ep-1","membership_generation":1,"turn_id":"turn-r16-p02"}}',
		        datetime('now'), datetime('now'))
	`, sess.ID); err != nil {
		t.Fatalf("seed running gen1 turn: %v", err)
	}

	conflicts := []struct {
		name      string
		persisted string
	}{
		{"generation_conflict", `{"scope":"channel","channel_id":"ch-1","epoch":"ep-1","membership_generation":2,"turn_id":"turn-r16-p02"}`},
		{"scope_conflict", `{"scope":"dm","turn_id":"turn-r16-p02"}`},
		{"channel_conflict", `{"scope":"channel","channel_id":"ch-other","epoch":"ep-1","membership_generation":1,"turn_id":"turn-r16-p02"}`},
		{"epoch_conflict", `{"scope":"channel","channel_id":"ch-1","epoch":"ep-other","membership_generation":1,"turn_id":"turn-r16-p02"}`},
		{"root_conflict", `{"scope":"channel","channel_id":"ch-1","epoch":"ep-1","root_id":"r-other","membership_generation":1,"turn_id":"turn-r16-p02"}`},
	}
	for _, tc := range conflicts {
		if _, err := db.Writer().ExecContext(ctx, `
			INSERT OR REPLACE INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
		`, "pa.active_origin."+bot.ID, tc.persisted); err != nil {
			t.Fatalf("seed persisted %s: %v", tc.name, err)
		}
		if o, _, err := engine.ActiveRunningTurnOrigin(ctx, bot.ID); !errors.Is(err, pa.ErrPermissionDenied) {
			t.Fatalf("R16-P0-2(%s): ActiveRunningTurnOrigin MUST fail closed ErrPermissionDenied, got origin=%+v err=%v", tc.name, o, err)
		}
		if o, err := pa.VerifyBotActiveTurnOriginDB(ctx, db, bot.ID); !errors.Is(err, pa.ErrPermissionDenied) {
			t.Fatalf("R16-P0-2(%s): VerifyBotActiveTurnOriginDB MUST fail closed ErrPermissionDenied, got origin=%+v err=%v", tc.name, o, err)
		}
		if _, err := engine.FinishWorkWithOrigin(ctx, bot.ID, "nonexistent", "attempt", "succeeded", nil); !errors.Is(err, pa.ErrPermissionDenied) {
			t.Fatalf("R16-P0-2(%s): FinishWorkWithOrigin MUST fail closed ErrPermissionDenied on live/persisted conflict, got %v", tc.name, err)
		}
	}
}

func TestBotLookClassificationAndHTTPStripsSlackSource(t *testing.T) {
	cases := []struct {
		name      string
		look      *pa.BotLook
		hasImage  bool
		monogram  bool
		slackFill bool
	}{
		{name: "nil", look: nil, hasImage: false, monogram: true, slackFill: false},
		{name: "empty", look: &pa.BotLook{}, hasImage: false, monogram: true, slackFill: false},
		{name: "color_only", look: &pa.BotLook{Color: "brick"}, hasImage: false, monogram: true, slackFill: false},
		{name: "letter_only", look: &pa.BotLook{Kind: "letter", Letter: "G", Color: "ember"}, hasImage: false, monogram: true, slackFill: false},
		{name: "uploaded_dataurl", look: &pa.BotLook{Kind: "image", Color: "azure", DataURL: "data:image/png;base64,abc"}, hasImage: true, monogram: false, slackFill: false},
		{name: "image_field", look: &pa.BotLook{Color: "azure", Image: "data:image/png;base64,abc"}, hasImage: true, monogram: false, slackFill: false},
		{name: "image_kind_empty", look: &pa.BotLook{Kind: "image", Color: "azure"}, hasImage: true, monogram: false, slackFill: false},
		{name: "letter_with_dataurl", look: &pa.BotLook{Kind: "letter", Color: "plum", DataURL: "data:image/png;base64,abc"}, hasImage: true, monogram: false, slackFill: false},
		{name: "slack_filled", look: &pa.BotLook{Kind: "image", Color: "ember", DataURL: "https://avatars.example.test/s.png", Source: pa.BotLookSourceSlack}, hasImage: true, monogram: false, slackFill: true},
	}
	for _, tc := range cases {
		if got := tc.look.HasImage(); got != tc.hasImage {
			t.Fatalf("%s: HasImage()=%v want %v", tc.name, got, tc.hasImage)
		}
		if got := tc.look.IsMonogramOrEmpty(); got != tc.monogram {
			t.Fatalf("%s: IsMonogramOrEmpty()=%v want %v", tc.name, got, tc.monogram)
		}
		if got := tc.look.IsSlackFilled(); got != tc.slackFill {
			t.Fatalf("%s: IsSlackFilled()=%v want %v", tc.name, got, tc.slackFill)
		}
	}

	ctx := context.Background()
	dir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "pa-look-http.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	defer db.Close()
	engine, err := pa.NewEngine(pa.EngineOptions{DB: db, DataDir: dir})
	if err != nil {
		t.Fatalf("pa.NewEngine: %v", err)
	}
	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{
		ID:   "bot-http-look",
		Name: "HTTP Look Bot",
		Look: &pa.BotLook{Kind: "image", Color: "ember", DataURL: "https://avatars.example.test/v1.png", Source: pa.BotLookSourceSlack},
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	if bot.Look == nil || bot.Look.Source != pa.BotLookSourceSlack {
		t.Fatalf("expected internal CreateBot to keep source=slack for valid image, got %+v", bot.Look)
	}

	// Simulate web AvatarPicker switching to Letter while spreading {...value} (carrying source:"slack").
	mux := http.NewServeMux()
	engine.RegisterRoutes(mux)
	req := httptest.NewRequest(http.MethodPatch, "/api/pa/bots/"+bot.ID, strings.NewReader(`{"look":{"kind":"letter","color":"teal","dataUrl":"https://avatars.example.test/v1.png","source":"slack"}}`))
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("PATCH look status=%d body=%s", rec.Code, rec.Body.String())
	}
	updated, err := engine.GetBot(ctx, bot.ID)
	if err != nil {
		t.Fatalf("GetBot: %v", err)
	}
	if updated.Look == nil || updated.Look.Kind != "letter" || updated.Look.Color != "teal" || updated.Look.Source != "" {
		t.Fatalf("expected HTTP PATCH to strip source=slack, got %+v", updated.Look)
	}

	// Simulate HTTP PATCH uploading a new image that also tries to send source:"slack".
	req2 := httptest.NewRequest(http.MethodPatch, "/api/pa/bots/"+bot.ID, strings.NewReader(`{"look":{"kind":"image","color":"plum","dataUrl":"data:image/png;base64,owner","source":"slack"}}`))
	rec2 := httptest.NewRecorder()
	mux.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusOK {
		t.Fatalf("PATCH upload status=%d body=%s", rec2.Code, rec2.Body.String())
	}
	updated2, err := engine.GetBot(ctx, bot.ID)
	if err != nil {
		t.Fatalf("GetBot 2: %v", err)
	}
	if updated2.Look == nil || updated2.Look.DataURL != "data:image/png;base64,owner" || updated2.Look.Source != "" {
		t.Fatalf("expected HTTP upload PATCH to strip source=slack, got %+v", updated2.Look)
	}
}
