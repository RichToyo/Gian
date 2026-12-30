package main

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/desktop"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/schedule"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

func TestP06_ScheduleTriggerAdapterDispatchesOrdinaryCodingSession(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	store, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "gian.db"), LogWriter: io.Discard})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer store.Close()

	evBus := bus.New()
	defer evBus.Close()
	paEng, err := pa.NewEngine(pa.EngineOptions{
		DB:      store,
		DataDir: dataDir,
		Bus:     evBus,
	})
	if err != nil {
		t.Fatalf("new pa engine: %v", err)
	}

	adapter := &scheduleTriggerAdapter{pa: paEng, store: store}
	schedEng, err := schedule.NewEngine(schedule.EngineOptions{
		DB:         store,
		Bus:        evBus,
		Dispatcher: adapter,
	})
	if err != nil {
		t.Fatalf("new schedule engine: %v", err)
	}

	// Create an ordinary (non-bot) coding session.
	codingSess, err := store.Sessions().Create(ctx, storage.Session{
		ID:          "sess-ordinary-coding",
		Executor:    "codex",
		Status:      "new",
		SessionType: "coding",
	})
	if err != nil {
		t.Fatalf("create coding session: %v", err)
	}

	sched, err := schedEng.Create(ctx, schedule.CreateScheduleRequest{
		ControlSessionID: codingSess.ID,
		Name:             "Nightly Lint",
		Prompt:           "Run go vet across the workspace",
		Trigger: schedule.ScheduleTrigger{
			Kind:       schedule.TriggerKindCron,
			Expression: "0 2 * * *",
		},
		Timezone: "UTC",
	})
	if err != nil {
		t.Fatalf("create schedule: %v", err)
	}

	run, err := schedEng.RunNow(ctx, sched.ID)
	if err != nil {
		t.Fatalf("RunNow ordinary session schedule: %v", err)
	}
	if run.Status != "succeeded" {
		t.Fatalf("P0-6: expected ordinary session schedule run to succeed, got status=%q error=%q", run.Status, run.Error)
	}
	if run.TargetSessionID == nil || *run.TargetSessionID != codingSess.ID {
		t.Fatalf("P0-6: expected target_session_id=%q, got %v", codingSess.ID, run.TargetSessionID)
	}
	if run.TurnID == nil || *run.TurnID == "" {
		t.Fatalf("P0-6: expected turn_id bound to ordinary session turn, got %v", run.TurnID)
	}

	var turnInput string
	if err := store.Reader().QueryRowContext(ctx, `SELECT input_json FROM turns WHERE session_id = ? ORDER BY turn_number DESC LIMIT 1`, codingSess.ID).Scan(&turnInput); err != nil {
		t.Fatalf("read ordinary session turn: %v", err)
	}
	if !strings.Contains(turnInput, "Run go vet across the workspace") {
		t.Fatalf("expected scheduled prompt delivered to ordinary session, got %s", turnInput)
	}

	// Archived ordinary session must fail closed.
	if _, err := store.Writer().ExecContext(ctx, `UPDATE sessions SET archived = 1 WHERE id = ?`, codingSess.ID); err != nil {
		t.Fatalf("archive session: %v", err)
	}
	archivedRun, err := schedEng.RunNow(ctx, sched.ID)
	if err != nil {
		t.Fatalf("RunNow archived: %v", err)
	}
	if archivedRun.Status != "failed" || !strings.Contains(archivedRun.Error, "archived") {
		t.Fatalf("expected archived ordinary session schedule run to fail closed, got %+v", archivedRun)
	}
}

func TestP01P02P04_E2E_WorkerApprovalRoutingCompletionPushbackAndSilentWorker(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	wsDir := t.TempDir()

	// Deterministic proxy that emits an approval interaction on the first turn of a worker,
	// then completes the turn asking a question (triggering awaitingReply=true).
	proxyScript := filepath.Join(t.TempDir(), "fake-parity-proxy.py")
	scriptBody := `#!/usr/bin/env python3
import json, sys

for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    req = json.loads(line)
    rid = req.get("id")
    m = req.get("method")
    p = req.get("params") or {}
    if m == "initialize":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{
            "protocol":{"name":"gian.proxy","version":"2.3"},
            "plugin":{"id":"codex","name":"Codex","version":"0.4.5"},
            "process":{"scope":"shared"},
            "capabilities":{"event.usage":1,"interaction":1,"integration.mcp.streamableHttp":1}
        }}), flush=True)
    elif m == "catalog.list":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{
            "catalogRevision":"r1",
            "configOptions":[{
                "id":"approval_mode",
                "displayName":"Approval mode",
                "binding":"turn",
                "role":"approval_mode",
                "control":"select",
                "choices":[
                    {"value":"ask","displayName":"Ask"},
                    {"value":"full-access","displayName":"Full access"}
                ]
            }],
            "slashCommands":[]
        }}), flush=True)
    elif m == "session.create":
        sid = p.get("sessionId")
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{
            "session":{
                "id":sid,"streamId":"st-"+sid,"nativeSessionId":"nat-"+sid,"state":"idle",
                "configState":{},"turnConfigOptions":[],"turnConfigRevision":"rev1"
            }
        }}), flush=True)
    elif m == "turn.start":
        sid = p.get("sessionId")
        stid = "st-" + sid
        tid = p.get("turnId")
        inp = p.get("input") or []
        txt = " ".join(it.get("text", "") for it in inp if isinstance(it, dict))
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"accepted":True,"turnId":tid}}), flush=True)
        now = "2026-12-16T00:00:00Z"
        if "[Supervised Gian Worker]" in txt:
            events = [
                ("turn.started", {}),
                ("interaction.requested", {
                    "interactionId": "inter-worker-" + tid,
                    "title": "Run tests",
                    "description": "Execute go test ./...",
                    "presentation": {"kind": "approval"},
                    "actions": [{"id": "allow_once", "label": "Allow once"}, {"id": "deny", "label": "Deny"}]
                }),
                ("content.delta", {"contentId":"c1","kind":"text","delta":"Tests finished with 1 warning. Should I fix the warning too?"}),
                ("content.completed", {"contentId":"c1","kind":"text","content":"Tests finished with 1 warning. Should I fix the warning too?"}),
                ("turn.completed", {"stopReason":"completed"}),
            ]
        else:
            events = [
                ("turn.started", {}),
                ("content.delta", {"contentId":"c1","kind":"text","delta":"Bot acknowledged: " + txt[:60]}),
                ("content.completed", {"contentId":"c1","kind":"text","content":"Bot acknowledged"}),
                ("turn.completed", {"stopReason":"completed"}),
            ]
        for seq, (meth, data) in enumerate(events, start=1):
            print(json.dumps({"jsonrpc":"2.0","method":meth,"params":{
                "eventId":f"ev-{tid}-{seq}","sessionId":sid,"streamId":stid,
                "turnId":tid,"sourceTurnId":tid,"sequence":seq,"emittedAt":now,"data":data
            }}), flush=True)
    elif m in ("session.close", "shutdown"):
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"ok":True}}), flush=True)
        if m == "shutdown":
            break
    else:
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"ok":True}}), flush=True)
`
	if err := os.WriteFile(proxyScript, []byte(scriptBody), 0o700); err != nil {
		t.Fatalf("write fake proxy: %v", err)
	}

	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "gian-v2.db"), LogWriter: io.Discard})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	defer db.Close()

	evBus := bus.New()
	defer evBus.Close()
	attCh, unsubAtt := evBus.Subscribe("attention", 32)
	defer unsubAtt()

	wsHub := ws.NewHub(ws.HubOptions{
		ValidateToken: func(string, ws.ClientMode) (string, bool) { return "dev", true },
		Logger:        slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	defer func() { _ = wsHub.Close(ctx) }()

	entriesJSON, _ := json.Marshal(map[string]string{"codex": proxyScript})
	cfg := shippedIM(config.Config{
		Host:            "127.0.0.1",
		Port:            8991,
		DataDir:         dataDir,
		ReleaseVersion:  "0.8.1",
		DevProxyEntries: string(entriesJSON),
	})
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	m2, err := newM2Runtime(ctx, cfg, db, evBus, wsHub, desktop.NewGitHubBrokerClient(""), logger)
	if err != nil {
		t.Fatalf("newM2Runtime: %v", err)
	}
	defer func() { _ = m2.Close(ctx) }()

	m45, err := newM4M5Runtime(ctx, cfg, "http://127.0.0.1:8991", db, evBus, wsHub, m2.Sessions, desktop.NewBrowserBrokerClient(""), logger)
	if err != nil {
		t.Fatalf("newM4M5Runtime: %v", err)
	}
	defer func() { _ = m45.Close(ctx) }()

	wsRow, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "parity-ws", Path: wsDir})
	if err != nil {
		t.Fatalf("create workspace: %v", err)
	}
	ag, err := db.Agents().Create(ctx, storage.Agent{
		ID:       "ag-parity-codex",
		Name:     "Parity Codex",
		PluginID: "codex",
		Executor: "codex",
		HomePath: t.TempDir(),
		Enabled:  true,
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}

	bot, err := m45.PA.CreateBot(ctx, pa.CreateBotRequest{
		ID:          "bot-parity-e2e",
		Name:        "ParityLead",
		AgentID:     ag.ID,
		WorkspaceID: wsRow.ID,
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}

	delRes, err := m45.PA.Delegate(ctx, bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: ag.ID},
		Title:        "Parity Worker",
		Spec:         "Run checks and report back",
		Reason:       "E2E parity check",
	})
	if err != nil {
		t.Fatalf("Delegate: %v", err)
	}

	// Verify P0-2 (full-access) and P0-4 (quiet_for_owner=true) on delegated worker session.
	workerSess, err := m2.Sessions.GetSession(ctx, delRes.SessionID)
	if err != nil {
		t.Fatalf("get worker session: %v", err)
	}
	if !workerSess.QuietForOwner {
		t.Fatalf("P0-4: expected delegated worker quiet_for_owner=true")
	}
	if workerSess.ApprovalMode == nil || *workerSess.ApprovalMode != "full-access" {
		t.Fatalf("P0-2: expected delegated Codex worker approval_mode=full-access, got %v", workerSess.ApprovalMode)
	}

	// Wait for both worker.approval and worker.completed (with awaitingReply=true) to arrive AND wake the bot.
	deadline := time.Now().Add(3 * time.Second)
	var sawApproval, sawCompleted, sawBotPushback bool
	for time.Now().Before(deadline) {
		evs, _, _ := m45.PA.ListEvents(ctx, bot.ID, "", 50)
		for _, ev := range evs {
			if ev.Kind == "worker.approval" && ev.AssignmentID == delRes.AssignmentID {
				sawApproval = true
			}
			if ev.Kind == "worker.completed" && ev.AssignmentID == delRes.AssignmentID {
				var p map[string]any
				if json.Unmarshal(ev.Payload, &p) == nil {
					if ar, _ := p["awaitingReply"].(bool); ar {
						sawCompleted = true
					}
				}
			}
		}
		var turnTexts []string
		rows, qErr := db.Reader().QueryContext(ctx, `SELECT input_json FROM turns WHERE session_id = ?`, bot.SessionID)
		if qErr == nil {
			for rows.Next() {
				var txt string
				if rows.Scan(&txt) == nil {
					turnTexts = append(turnTexts, txt)
				}
			}
			_ = rows.Close()
		}
		joined := strings.Join(turnTexts, "\n")
		if strings.Contains(joined, "worker.completed") && strings.Contains(joined, "awaitingReply") {
			sawBotPushback = true
		}
		if sawApproval && sawCompleted && sawBotPushback {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !sawApproval || !sawCompleted || !sawBotPushback {
		evs, _, _ := m45.PA.ListEvents(ctx, bot.ID, "", 50)
		ws2, _ := m2.Sessions.GetSession(ctx, delRes.SessionID)
		bs2, _ := m2.Sessions.GetSession(ctx, bot.SessionID)
		inters, _ := m2.Sessions.ListInteractions(ctx, delRes.SessionID, false)
		t.Fatalf("expected E2E worker approval + completed(awaitingReply) + bot pushback (sawApproval=%v sawCompleted=%v sawBotPushback=%v)\nworkerSess=%+v\nbotSess=%+v\ninters=%+v\npaEvents=%+v",
			sawApproval, sawCompleted, sawBotPushback, ws2, bs2, inters, evs)
	}

	// Verify P0-1 owner inbox + attention suppression for the supervised worker interaction.
	var ownerInboxCnt int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM inbox_items WHERE id LIKE 'approval:inter-worker-%'`).Scan(&ownerInboxCnt)
	if ownerInboxCnt != 0 {
		t.Fatalf("P0-1: expected ZERO owner inbox_items for supervised worker approval, got %d", ownerInboxCnt)
	}
	select {
	case ev := <-attCh:
		t.Fatalf("P0-1: expected ZERO owner attention events for supervised worker approval, got %+v", ev)
	default:
	}

	// Verify P0-4: worker session stayed unread=false after turn completion!
	finalWorker, err := m2.Sessions.GetSession(ctx, delRes.SessionID)
	if err != nil {
		t.Fatalf("get final worker session: %v", err)
	}
	if finalWorker.Unread {
		t.Fatalf("P0-4: expected silent PA worker to remain unread=false after turn completion")
	}
}
