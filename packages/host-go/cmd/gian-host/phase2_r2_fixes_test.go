package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/httpapi"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

// buildSteerableGatedProxyDir builds a mock proxy binary that advertises turn.steer
// capability and holds each turn open until a corresponding release file appears in gateDir.
// It records started turns and steered inputs as files in gateDir so tests can synchronize
// deterministically without flaky sleeps.
func buildSteerableGatedProxyDir(t *testing.T, gateDir string) string {
	t.Helper()
	return buildGatedProxyDir(t, gateDir, true)
}

func buildGatedProxyDir(t *testing.T, gateDir string, steerable bool) string {
	t.Helper()
	steerCapability := ""
	if steerable {
		steerCapability = `"turn.steer": 1,`
	}
	bundledDir := filepath.Join(t.TempDir(), "proxies")
	if err := os.MkdirAll(bundledDir, 0o755); err != nil {
		t.Fatalf("mkdir bundledDir: %v", err)
	}
	proxyScript := filepath.Join(bundledDir, "antigravity-proxy")
	scriptBody := fmt.Sprintf(`#!/usr/bin/env python3
import json, os, sys, threading, time

GATE_DIR = %q
write_lock = threading.Lock()
state_lock = threading.Lock()
stream_seq = {}
turn_counter = 0
turn_prompts = {}
turn_index_by_id = {}

def emit(obj):
    with write_lock:
        print(json.dumps(obj), flush=True)

def emit_notif(sid, tid, meth, data):
    stid = "st-" + sid
    with state_lock:
        seq = stream_seq.get(stid, 0) + 1
        stream_seq[stid] = seq
    emit({
        "jsonrpc": "2.0",
        "method": meth,
        "params": {
            "eventId": f"ev-{tid}-{seq}",
            "sessionId": sid,
            "streamId": stid,
            "turnId": tid,
            "sourceTurnId": tid,
            "sequence": seq,
            "emittedAt": "2026-12-14T00:00:00Z",
            "data": data,
        },
    })

def run_turn(sid, tid, idx):
    emit_notif(sid, tid, "turn.started", {})
    started_path = os.path.join(GATE_DIR, f"turn-{idx}.started")
    with open(started_path, "w") as f:
        f.write(tid)
    release_path = os.path.join(GATE_DIR, f"turn-{idx}.release")
    deadline = time.time() + 15.0
    while time.time() < deadline:
        if os.path.exists(release_path):
            break
        time.sleep(0.01)
    with state_lock:
        prompts = list(turn_prompts.get(tid, []))
    reply = f"TURN_{idx}_REPLY:" + " || ".join(prompts)
    emit_notif(sid, tid, "content.delta", {"contentId": f"c-{tid}", "kind": "text", "delta": reply})
    emit_notif(sid, tid, "content.completed", {"contentId": f"c-{tid}", "kind": "text", "content": reply})
    emit_notif(sid, tid, "turn.completed", {"stopReason": "completed"})

for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    req = json.loads(line)
    rid = req.get("id")
    m = req.get("method")
    p = req.get("params") or {}
    if m == "initialize":
        emit({"jsonrpc": "2.0", "id": rid, "result": {
            "protocol": {"name": "gian.proxy", "version": "2.3"},
            "plugin": {"id": "io.gian.antigravity", "name": "Antigravity", "version": "0.8.0"},
            "process": {"scope": "shared"},
            "capabilities": {
                "event.usage": 1,
                "integration.mcp.streamableHttp": 1,
                %s
            },
        }})
    elif m == "catalog.list":
        emit({"jsonrpc": "2.0", "id": rid, "result": {"catalogRevision": "r1", "configOptions": [], "slashCommands": []}})
    elif m == "session.create":
        sid = p.get("sessionId")
        emit({"jsonrpc": "2.0", "id": rid, "result": {
            "session": {
                "id": sid, "streamId": "st-" + sid, "nativeSessionId": "nat-" + sid, "state": "idle",
                "configState": {},
                "turnConfigOptions": [
                    {"id": "model", "displayName": "Model", "binding": "turn", "control": "select", "required": False, "defaultValue": "gemini-3-pro"}
                ],
                "turnConfigRevision": "rev1",
            }
        }})
    elif m == "turn.start":
        sid = p.get("sessionId")
        tid = p.get("turnId")
        inputs = p.get("input") or []
        prompt = ""
        if inputs and isinstance(inputs[0], dict):
            prompt = inputs[0].get("text") or ""
        with state_lock:
            turn_counter += 1
            idx = turn_counter
            turn_index_by_id[tid] = idx
            turn_prompts[tid] = [prompt]
        emit({"jsonrpc": "2.0", "id": rid, "result": {"accepted": True, "turnId": tid}})
        threading.Thread(target=run_turn, args=(sid, tid, idx), daemon=True).start()
    elif m == "turn.steer":
        tid = p.get("turnId")
        inputs = p.get("input") or []
        prompt = ""
        if inputs and isinstance(inputs[0], dict):
            prompt = inputs[0].get("text") or ""
        with state_lock:
            turn_prompts.setdefault(tid, []).append(prompt)
            idx = turn_index_by_id.get(tid, 0)
            count = len(turn_prompts[tid])
        steer_path = os.path.join(GATE_DIR, f"turn-{idx}.steered-{count}")
        with open(steer_path, "w") as f:
            f.write(prompt)
        emit({"jsonrpc": "2.0", "id": rid, "result": {"accepted": True, "turnId": tid}})
    elif m in ("session.close", "shutdown"):
        emit({"jsonrpc": "2.0", "id": rid, "result": {"ok": True}})
        if m == "shutdown":
            break
    else:
        emit({"jsonrpc": "2.0", "id": rid, "result": {"ok": True}})
`, gateDir, steerCapability)
	if err := os.WriteFile(proxyScript, []byte(scriptBody), 0o755); err != nil {
		t.Fatalf("write gated mock proxy: %v", err)
	}
	return bundledDir
}

func bootGatedPhase2Runtime(t *testing.T, gateDir string) (*sqlite.DB, *m2Runtime, *m4m5Runtime) {
	t.Helper()
	return bootGatedPhase2RuntimeWithSteer(t, gateDir, true)
}

func bootGatedPhase2RuntimeWithSteer(t *testing.T, gateDir string, steerable bool) (*sqlite.DB, *m2Runtime, *m4m5Runtime) {
	t.Helper()
	ctx := context.Background()
	dataDir := t.TempDir()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	db, err := sqlite.Open(ctx, sqlite.Options{
		Path:      filepath.Join(dataDir, "gian-v2.db"),
		LogWriter: io.Discard,
	})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}

	evBus := bus.New()
	wsHub := ws.NewHub(ws.HubOptions{
		ValidateToken: func(string, ws.ClientMode) (string, bool) { return "dev", true },
		Logger:        logger,
	})

	cfg := config.Config{
		Host:              "127.0.0.1",
		Port:              48192,
		DataDir:           dataDir,
		ReleaseVersion:    "0.8.0",
		InstanceID:        "phase2-r2-fixes-test",
		BundledProxiesDir: buildGatedProxyDir(t, gateDir, steerable),
	}
	m2, err := newM2Runtime(ctx, cfg, db, evBus, wsHub, nil, logger)
	if err != nil {
		_ = wsHub.Close(context.Background())
		evBus.Close()
		_ = db.Close()
		t.Fatalf("newM2Runtime: %v", err)
	}
	rt, err := newM4M5Runtime(ctx, cfg, "http://127.0.0.1:48192", db, evBus, wsHub, m2.Sessions, nil, logger)
	if err != nil {
		_ = m2.Close(context.Background())
		_ = wsHub.Close(context.Background())
		evBus.Close()
		_ = db.Close()
		t.Fatalf("newM4M5Runtime: %v", err)
	}
	srv := httpapi.NewHandler(httpapi.ServerDeps{
		Config:                cfg,
		Store:                 db,
		Bus:                   evBus,
		WSHub:                 wsHub,
		RegisterSessionRoutes: m2.Sessions.RegisterRoutes,
		RegisterExtraRoutes:   rt.RegisterExtraRoutes,
		RegisterIMRoutes:      rt.RegisterIMRoutes,
	})
	t.Cleanup(func() {
		_ = srv.Close()
		_ = rt.Close(context.Background())
		_ = m2.Close(context.Background())
		_ = wsHub.Close(context.Background())
		evBus.Close()
		_ = db.Close()
	})
	return db, m2, rt
}

func waitForGateFile(t *testing.T, path string, timeout time.Duration) string {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		// The file exists a moment before its content does.
		if b, err := os.ReadFile(path); err == nil && len(bytes.TrimSpace(b)) > 0 {
			return strings.TrimSpace(string(b))
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for gate file %s", path)
	return ""
}

func releaseGateTurn(t *testing.T, gateDir string, idx int) {
	t.Helper()
	path := filepath.Join(gateDir, fmt.Sprintf("turn-%d.release", idx))
	if err := os.WriteFile(path, []byte("go"), 0o644); err != nil {
		t.Fatalf("write release file %s: %v", path, err)
	}
}

func createGatedTestBot(t *testing.T, ctx context.Context, db *sqlite.DB, rt *m4m5Runtime, name string) pa.Bot {
	t.Helper()
	ag, err := db.Agents().Create(ctx, storage.Agent{
		Name:     name + " Agent",
		PluginID: "io.gian.antigravity",
		Executor: "io.gian.antigravity",
		Enabled:  true,
		HomePath: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}
	bot, err := rt.PA.CreateBot(ctx, pa.CreateBotRequest{Name: name, AgentID: ag.ID})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	syncBotToLocalIM(ctx, rt.IM, rt.PA, bot, nil)
	return bot
}

func waitForReceiptPhase(t *testing.T, ctx context.Context, imSvc *im.Service, convID, msgID, botMemberID string, want im.ReceiptPhase) {
	t.Helper()
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		rcpts, _ := imSvc.ListReceipts(ctx, convID)
		for _, r := range rcpts {
			if r.MessageID == msgID && r.BotMemberID == botMemberID && r.Phase != nil && *r.Phase == want {
				return
			}
		}
		time.Sleep(25 * time.Millisecond)
	}
	rcpts, _ := imSvc.ListReceipts(ctx, convID)
	t.Fatalf("receipt for conv=%s msg=%s bot=%s did not reach phase=%q; got=%+v", convID, msgID, botMemberID, want, rcpts)
}

func TestP2BUG09_SameConversationSteeredMultiOriginDrainsAllReceipts(t *testing.T) {
	t.Run("shared_turn_dedup_writeback_and_all_done", func(t *testing.T) {
		ctx := context.Background()
		gateDir := t.TempDir()
		db, _, rt := bootGatedPhase2Runtime(t, gateDir)
		bot := createGatedTestBot(t, ctx, db, rt, "SteerSameBot")
		botMemberID := "bot_" + bot.ID

		ch, err := rt.IM.CreateChannel(ctx, im.CreateChannelInput{
			Name:      "p2bug09-same-chan",
			MemberIDs: []string{botMemberID},
		})
		if err != nil {
			t.Fatalf("CreateChannel: %v", err)
		}

		// Mention #1 starts Turn 1 (held open by gate).
		m1, err := rt.IM.SendMessage(ctx, ch.ID, im.SendInput{
			Body:     "@steersamebot MENTION_ONE",
			Mentions: []string{botMemberID},
		})
		if err != nil {
			t.Fatalf("SendMessage #1: %v", err)
		}
		turn1ID := waitForGateFile(t, filepath.Join(gateDir, "turn-1.started"), 8*time.Second)

		// Mention #2 in the SAME channel arrives while Turn 1 is still active -> MUST steer into Turn 1.
		m2, err := rt.IM.SendMessage(ctx, ch.ID, im.SendInput{
			Body:     "@steersamebot MENTION_TWO",
			Mentions: []string{botMemberID},
		})
		if err != nil {
			t.Fatalf("SendMessage #2: %v", err)
		}
		waitForGateFile(t, filepath.Join(gateDir, "turn-1.steered-2"), 8*time.Second)

		// Verify both deliveries share turn1ID (1 turn total, 1 steered delivery).
		var turnCount, steeredCount int
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM turns WHERE session_id = ?`, bot.SessionID).Scan(&turnCount)
			_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM tool_deliveries WHERE session_id = ? AND turn_id = ? AND state = 'steered'`, bot.SessionID, turn1ID).Scan(&steeredCount)
			if turnCount == 1 && steeredCount == 1 {
				break
			}
			time.Sleep(15 * time.Millisecond)
		}
		if turnCount != 1 || steeredCount != 1 {
			t.Fatalf("expected 1 shared turn and 1 steered delivery for same-conv overlap, got turns=%d steered=%d", turnCount, steeredCount)
		}

		// Release Turn 1 and verify BOTH receipts reach done with exactly ONE deduplicated bot reply.
		releaseGateTurn(t, gateDir, 1)
		waitForReceiptPhase(t, ctx, rt.IM, ch.ID, m1.Message.ID, botMemberID, im.PhaseDone)
		waitForReceiptPhase(t, ctx, rt.IM, ch.ID, m2.Message.ID, botMemberID, im.PhaseDone)

		msgs, err := rt.IM.ListMessages(ctx, ch.ID, im.Page{Limit: 50})
		if err != nil {
			t.Fatalf("ListMessages: %v", err)
		}
		botReplies := 0
		for _, msg := range msgs.Messages {
			if msg.SenderMemberID == botMemberID {
				botReplies++
				if !strings.Contains(msg.Body, "MENTION_ONE") || !strings.Contains(msg.Body, "MENTION_TWO") {
					t.Fatalf("expected combined steered reply to include both mentions, got %q", msg.Body)
				}
			}
		}
		if botReplies != 1 {
			t.Fatalf("expected exactly 1 deduplicated bot reply for same (conv, root), got %d", botReplies)
		}

		rt.imWakes.mu.Lock()
		remaining := len(rt.imWakes.entries)
		rt.imWakes.mu.Unlock()
		if remaining != 0 {
			t.Fatalf("expected imWakeTracker completely drained after Turn 1, got %d remaining entries", remaining)
		}
	})

	t.Run("explicit_post_then_steered_followup_writes_secondary_reply", func(t *testing.T) {
		ctx := context.Background()
		gateDir := t.TempDir()
		db, _, rt := bootGatedPhase2Runtime(t, gateDir)
		bot := createGatedTestBot(t, ctx, db, rt, "SteerExplicitBot")
		botMemberID := "bot_" + bot.ID

		ch, err := rt.IM.CreateChannel(ctx, im.CreateChannelInput{
			Name:      "p2bug09-explicit-chan",
			MemberIDs: []string{botMemberID},
		})
		if err != nil {
			t.Fatalf("CreateChannel: %v", err)
		}

		m1, err := rt.IM.SendMessage(ctx, ch.ID, im.SendInput{
			Body:     "@steerexplicitbot FIRST_ASK",
			Mentions: []string{botMemberID},
		})
		if err != nil {
			t.Fatalf("SendMessage #1: %v", err)
		}
		waitForGateFile(t, filepath.Join(gateDir, "turn-1.started"), 8*time.Second)

		// Bot explicitly replies to Mention #1 mid-turn via pa.channel.reply -> marks Origin #1 ExplicitPosted=true.
		if _, err := rt.PA.Channel().ReplyChannel(ctx, pa.ChannelReplyRequest{
			BotID:  bot.ID,
			RootID: m1.Message.ID,
			Text:   "EXPLICIT_THREAD_REPLY_1",
		}); err != nil {
			t.Fatalf("ReplyChannel explicit: %v", err)
		}

		// Mention #2 arrives AFTER the explicit reply and is steered into the SAME active turn.
		m2, err := rt.IM.SendMessage(ctx, ch.ID, im.SendInput{
			Body:     "@steerexplicitbot SECOND_ASK",
			Mentions: []string{botMemberID},
		})
		if err != nil {
			t.Fatalf("SendMessage #2: %v", err)
		}
		waitForGateFile(t, filepath.Join(gateDir, "turn-1.steered-2"), 8*time.Second)

		releaseGateTurn(t, gateDir, 1)
		waitForReceiptPhase(t, ctx, rt.IM, ch.ID, m1.Message.ID, botMemberID, im.PhaseDone)
		waitForReceiptPhase(t, ctx, rt.IM, ch.ID, m2.Message.ID, botMemberID, im.PhaseDone)

		// Final assistant text MUST be written back for the un-posted steered Origin #2.
		msgs, err := rt.IM.ListMessages(ctx, ch.ID, im.Page{Limit: 50})
		if err != nil {
			t.Fatalf("ListMessages: %v", err)
		}
		foundAutoWriteback := false
		for _, msg := range msgs.Messages {
			if msg.SenderMemberID == botMemberID && strings.Contains(msg.Body, "SECOND_ASK") {
				foundAutoWriteback = true
			}
		}
		if !foundAutoWriteback {
			t.Fatalf("P2-BUG-09 VIOLATION: steered Origin #2 after Origin #1 explicit post lost its writeback; msgs=%+v", msgs.Messages)
		}
	})

	t.Run("failed_steered_turn_marks_all_origins_failed", func(t *testing.T) {
		ctx := context.Background()
		_, db, _, rt := bootPhase2Runtime(t, false)
		bot, err := rt.PA.CreateBot(ctx, pa.CreateBotRequest{Name: "SteerFailBot"})
		if err != nil {
			t.Fatalf("CreateBot: %v", err)
		}
		syncBotToLocalIM(ctx, rt.IM, rt.PA, bot, nil)
		botMemberID := "bot_" + bot.ID

		ch, err := rt.IM.CreateChannel(ctx, im.CreateChannelInput{
			Name:      "p2bug09-fail-chan",
			MemberIDs: []string{botMemberID},
		})
		if err != nil {
			t.Fatalf("CreateChannel: %v", err)
		}
		m1, err := rt.IM.SendMessage(ctx, ch.ID, im.SendInput{Body: "fail-m1"})
		if err != nil {
			t.Fatalf("SendMessage m1: %v", err)
		}
		m2, err := rt.IM.SendMessage(ctx, ch.ID, im.SendInput{Body: "fail-m2"})
		if err != nil {
			t.Fatalf("SendMessage m2: %v", err)
		}
		picked := im.PhasePickedUp
		_, _ = rt.IM.UpdateReceipt(ctx, ch.ID, im.Receipt{MessageID: m1.Message.ID, BotMemberID: botMemberID, Phase: &picked}, "picked")
		_, _ = rt.IM.UpdateReceipt(ctx, ch.ID, im.Receipt{MessageID: m2.Message.ID, BotMemberID: botMemberID, Phase: &picked}, "picked")

		tracker := newIMWakeTracker()
		t1 := tracker.BeginWake(bot.ID, botMemberID, ch.ID, im.ConversationKindChannel, "", []string{m1.Message.ID})
		tracker.BindDelivery(t1, pa.DeliveryResult{TurnID: "turn-fail-shared", DeliveryID: "deliv-f1"})
		t2 := tracker.BeginWake(bot.ID, botMemberID, ch.ID, im.ConversationKindChannel, "", []string{m2.Message.ID})
		tracker.BindDelivery(t2, pa.DeliveryResult{TurnID: "turn-fail-shared", DeliveryID: "deliv-f2"})

		completeIMWakeOnTurnFinished(ctx, db, rt.PA, rt.IM, tracker, bot, "turn-fail-shared", "failed", "upstream boom", nil)

		waitForReceiptPhase(t, ctx, rt.IM, ch.ID, m1.Message.ID, botMemberID, im.PhaseFailed)
		waitForReceiptPhase(t, ctx, rt.IM, ch.ID, m2.Message.ID, botMemberID, im.PhaseFailed)
	})
}

func TestP2BUG09_CrossConversationOverlapQueuesAndIsolatesReplies(t *testing.T) {
	t.Run("channel_active_then_overlapping_dm", func(t *testing.T) {
		ctx := context.Background()
		gateDir := t.TempDir()
		db, _, rt := bootGatedPhase2Runtime(t, gateDir)
		bot := createGatedTestBot(t, ctx, db, rt, "CrossIsoBot")
		botMemberID := "bot_" + bot.ID

		ch, err := rt.IM.CreateChannel(ctx, im.CreateChannelInput{
			Name:      "p2bug09-cross-chan",
			MemberIDs: []string{botMemberID},
		})
		if err != nil {
			t.Fatalf("CreateChannel: %v", err)
		}
		dm, err := rt.IM.OpenDM(ctx, botMemberID)
		if err != nil {
			t.Fatalf("OpenDM: %v", err)
		}

		// 1. Channel @mention starts Turn 1 (held open by gate).
		chSent, err := rt.IM.SendMessage(ctx, ch.ID, im.SendInput{
			Body:     "@crossisobot R2_CHAN_A_TOKEN",
			Mentions: []string{botMemberID},
		})
		if err != nil {
			t.Fatalf("SendMessage channel: %v", err)
		}
		turn1ID := waitForGateFile(t, filepath.Join(gateDir, "turn-1.started"), 8*time.Second)

		// 2. While Turn 1 (#channel-A) is STILL running, send an overlapping DM -> MUST queue (NOT steer!).
		dmSent, err := rt.IM.SendMessage(ctx, dm.ID, im.SendInput{
			Body: "R2_CROSS_DM_OK",
		})
		if err != nil {
			t.Fatalf("SendMessage DM: %v", err)
		}

		// Wait until DM is durably queued in queue_entries.
		deadline := time.Now().Add(5 * time.Second)
		var qCount int
		for time.Now().Before(deadline) {
			_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM queue_entries WHERE session_id = ?`, bot.SessionID).Scan(&qCount)
			if qCount == 1 {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
		if qCount != 1 {
			t.Fatalf("P2-BUG-09 VIOLATION: expected cross-conversation DM to enqueue (1 queue_entries row), got %d", qCount)
		}
		var steeredCount int
		_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM tool_deliveries WHERE session_id = ? AND state = 'steered'`, bot.SessionID).Scan(&steeredCount)
		if steeredCount != 0 {
			t.Fatalf("P2-BUG-09 VIOLATION: cross-conversation DM must NEVER steer into active channel turn; steered=%d", steeredCount)
		}

		// 3. Release Turn 1 (#channel-A) -> Turn 1 completes and session.Manager drains DM into Turn 2!
		releaseGateTurn(t, gateDir, 1)
		waitForReceiptPhase(t, ctx, rt.IM, ch.ID, chSent.Message.ID, botMemberID, im.PhaseDone)

		turn2ID := waitForGateFile(t, filepath.Join(gateDir, "turn-2.started"), 8*time.Second)
		if turn2ID == "" || turn2ID == turn1ID {
			t.Fatalf("expected distinct Turn 2 for queued DM, got turn1=%q turn2=%q", turn1ID, turn2ID)
		}

		// Verify Turn 2's active PA turn origin was synchronously bound to DM with turn2ID.
		var originalState string
		if err := db.Reader().QueryRowContext(ctx, `SELECT state FROM tool_deliveries
			WHERE session_id=? AND turn_id=? AND config_snapshot_json IS NOT NULL AND queue_id IS NOT NULL`,
			bot.SessionID, turn2ID).Scan(&originalState); err != nil || originalState != "running" {
			t.Fatalf("original queued delivery not bound to running turn: %q %v", originalState, err)
		}
		activeOrig, origErr := rt.PA.ActiveTurnOriginChecked(ctx, bot.ID)
		if origErr != nil || activeOrig.Scope != pa.SearchScopeDM || activeOrig.TurnID != turn2ID {
			t.Fatalf("expected drained DM Turn 2 active origin scope=dm turn_id=%s, got orig=%+v err=%v", turn2ID, activeOrig, origErr)
		}

		// 4. Release Turn 2 (DM) -> DM completes and writes back ONLY to dm.ID!
		releaseGateTurn(t, gateDir, 2)
		waitForReceiptPhase(t, ctx, rt.IM, dm.ID, dmSent.Message.ID, botMemberID, im.PhaseDone)

		// Verify strict reply isolation across both conversations.
		chMsgs, err := rt.IM.ListMessages(ctx, ch.ID, im.Page{Limit: 50})
		if err != nil {
			t.Fatalf("ListMessages channel: %v", err)
		}
		chHasOwn, chLeakedDM := false, false
		for _, m := range chMsgs.Messages {
			if m.SenderMemberID != botMemberID {
				continue
			}
			if strings.Contains(m.Body, "TURN_1_REPLY:") && strings.Contains(m.Body, "R2_CHAN_A_TOKEN") {
				chHasOwn = true
			}
			if strings.Contains(m.Body, "R2_CROSS_DM_OK") {
				chLeakedDM = true
			}
		}
		if !chHasOwn || chLeakedDM {
			t.Fatalf("channel reply isolation failed: hasOwn=%v leakedDM=%v msgs=%+v", chHasOwn, chLeakedDM, chMsgs.Messages)
		}

		dmMsgs, err := rt.IM.ListMessages(ctx, dm.ID, im.Page{Limit: 50})
		if err != nil {
			t.Fatalf("ListMessages DM: %v", err)
		}
		dmHasOwn, dmLeakedChan := false, false
		for _, m := range dmMsgs.Messages {
			if m.SenderMemberID != botMemberID {
				continue
			}
			if strings.Contains(m.Body, "TURN_2_REPLY:") && strings.Contains(m.Body, "R2_CROSS_DM_OK") {
				dmHasOwn = true
			}
			if strings.Contains(m.Body, "R2_CHAN_A_TOKEN") {
				dmLeakedChan = true
			}
		}
		if !dmHasOwn || dmLeakedChan {
			t.Fatalf("DM reply isolation failed: hasOwn=%v leakedChan=%v msgs=%+v", dmHasOwn, dmLeakedChan, dmMsgs.Messages)
		}

		// Verify ZERO stranded picked_up receipts across entire DB.
		var stranded int
		_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_receipts WHERE phase = 'picked_up'`).Scan(&stranded)
		if stranded != 0 {
			t.Fatalf("P2-BUG-09 VIOLATION: %d receipt(s) left stranded at picked_up", stranded)
		}

		rt.imWakes.mu.Lock()
		remaining := len(rt.imWakes.entries)
		rt.imWakes.mu.Unlock()
		if remaining != 0 {
			t.Fatalf("expected imWakeTracker completely drained, got %d remaining entries", remaining)
		}
	})

	t.Run("dm_active_then_overlapping_channel_then_second_dm", func(t *testing.T) {
		ctx := context.Background()
		gateDir := t.TempDir()
		db, _, rt := bootGatedPhase2RuntimeWithSteer(t, gateDir, false)
		bot := createGatedTestBot(t, ctx, db, rt, "CrossChainBot")
		botMemberID := "bot_" + bot.ID

		dm, err := rt.IM.OpenDM(ctx, botMemberID)
		if err != nil {
			t.Fatalf("OpenDM: %v", err)
		}
		ch, err := rt.IM.CreateChannel(ctx, im.CreateChannelInput{
			Name:      "p2bug09-chain-chan",
			MemberIDs: []string{botMemberID},
		})
		if err != nil {
			t.Fatalf("CreateChannel: %v", err)
		}

		// Turn 1: DM #1 active.
		dm1, err := rt.IM.SendMessage(ctx, dm.ID, im.SendInput{Body: "CHAIN_DM_1"})
		if err != nil {
			t.Fatalf("SendMessage DM #1: %v", err)
		}
		waitForGateFile(t, filepath.Join(gateDir, "turn-1.started"), 8*time.Second)

		// Channel mention overlaps Turn 1 -> queued as Turn 2.
		ch1, err := rt.IM.SendMessage(ctx, ch.ID, im.SendInput{
			Body:     "@crosschainbot CHAIN_CHAN_2",
			Mentions: []string{botMemberID},
		})
		if err != nil {
			t.Fatalf("SendMessage chan: %v", err)
		}
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			var q int
			_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM queue_entries WHERE session_id = ?`, bot.SessionID).Scan(&q)
			if q == 1 {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}

		// Release Turn 1 -> Turn 2 (channel) starts!
		releaseGateTurn(t, gateDir, 1)
		waitForReceiptPhase(t, ctx, rt.IM, dm.ID, dm1.Message.ID, botMemberID, im.PhaseDone)
		turn2ID := waitForGateFile(t, filepath.Join(gateDir, "turn-2.started"), 8*time.Second)

		// Verify drained Channel Turn 2 bound active PA turn origin to ch.ID.
		activeOrig, origErr := rt.PA.ActiveTurnOriginChecked(ctx, bot.ID)
		if origErr != nil || activeOrig.Scope != pa.SearchScopeChannel || activeOrig.ChannelID != ch.ID || activeOrig.TurnID != turn2ID {
			t.Fatalf("expected drained channel Turn 2 origin channel=%s turn=%s, got orig=%+v err=%v", ch.ID, turn2ID, activeOrig, origErr)
		}

		// While drained Turn 2 (channel) is running, DM #2 arrives -> MUST queue as Turn 3 (NOT steer into channel Turn 2!).
		dm2, err := rt.IM.SendMessage(ctx, dm.ID, im.SendInput{Body: "CHAIN_DM_3"})
		if err != nil {
			t.Fatalf("SendMessage DM #2: %v", err)
		}
		deadline = time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			var q int
			_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM queue_entries WHERE session_id = ?`, bot.SessionID).Scan(&q)
			if q == 1 {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}

		releaseGateTurn(t, gateDir, 2)
		waitForReceiptPhase(t, ctx, rt.IM, ch.ID, ch1.Message.ID, botMemberID, im.PhaseDone)

		waitForGateFile(t, filepath.Join(gateDir, "turn-3.started"), 8*time.Second)
		releaseGateTurn(t, gateDir, 3)
		waitForReceiptPhase(t, ctx, rt.IM, dm.ID, dm2.Message.ID, botMemberID, im.PhaseDone)

		var stranded int
		_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_receipts WHERE phase = 'picked_up'`).Scan(&stranded)
		if stranded != 0 {
			t.Fatalf("expected 0 stranded picked_up receipts, got %d", stranded)
		}

		// Verify DM has both Turn 1 and Turn 3 replies, and channel has Turn 2 reply.
		dmMsgs, _ := rt.IM.ListMessages(ctx, dm.ID, im.Page{Limit: 50})
		dmRaw, _ := json.Marshal(dmMsgs.Messages)
		if !strings.Contains(string(dmRaw), "TURN_1_REPLY:") || !strings.Contains(string(dmRaw), "TURN_3_REPLY:") || strings.Contains(string(dmRaw), "CHAIN_CHAN_2") {
			t.Fatalf("unexpected DM messages after 3-turn chain: %s", string(dmRaw))
		}
		chMsgs, _ := rt.IM.ListMessages(ctx, ch.ID, im.Page{Limit: 50})
		chRaw, _ := json.Marshal(chMsgs.Messages)
		if !strings.Contains(string(chRaw), "TURN_2_REPLY:") || strings.Contains(string(chRaw), "CHAIN_DM_1") || strings.Contains(string(chRaw), "CHAIN_DM_3") {
			t.Fatalf("unexpected channel messages after 3-turn chain: %s", string(chRaw))
		}
	})
}

func TestP2BUG10_RemoteHumanPeerActorProjection(t *testing.T) {
	ctx := context.Background()
	_, _, _, rt := bootPhase2Runtime(t, false)

	localBot, err := rt.PA.CreateBot(ctx, pa.CreateBotRequest{Name: "LocalHelperBot"})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	syncBotToLocalIM(ctx, rt.IM, rt.PA, localBot, nil)
	localBotMemberID := "bot_" + localBot.ID

	// Seed a remote human with DisplayName, a remote human with Handle only, and a remote bot with HostLabel.
	remoteAlice := im.Member{
		ID:          "mem_remote_alice_r2",
		Kind:        im.MemberKindHuman,
		Status:      im.MemberStatusActive,
		Handle:      "alice_r2",
		DisplayName: "Alice R2",
		IsLocal:     false,
	}
	remoteBobHandleOnly := im.Member{
		ID:          "mem_remote_bob_r2",
		Kind:        im.MemberKindHuman,
		Status:      im.MemberStatusActive,
		Handle:      "bob_r2",
		DisplayName: "",
		IsLocal:     false,
	}
	hostLabel := "Alice-Mac-R2"
	remoteBot := im.Member{
		ID:          "mem_remote_bot_r2",
		Kind:        im.MemberKindBot,
		Status:      im.MemberStatusActive,
		Handle:      "cloudpubbot0204",
		DisplayName: "CloudPubBot0204",
		HostLabel:   &hostLabel,
		IsLocal:     false,
	}
	for _, m := range []im.Member{remoteAlice, remoteBobHandleOnly, remoteBot} {
		if err := rt.IMStore.UpsertMember(ctx, m); err != nil {
			t.Fatalf("UpsertMember %s: %v", m.ID, err)
		}
	}

	ch, err := rt.IM.CreateChannel(ctx, im.CreateChannelInput{
		Name:      "p2bug10-peers",
		MemberIDs: []string{remoteAlice.ID, remoteBobHandleOnly.ID, remoteBot.ID, localBotMemberID},
	})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}

	// Post one message from local owner, one from Alice R2, one from handle-only Bob, and one from remote bot.
	selfMsg, err := rt.IM.SendMessage(ctx, ch.ID, im.SendInput{Body: "Message from local self"})
	if err != nil {
		t.Fatalf("SendMessage self: %v", err)
	}
	now := time.Now().UTC()
	for i, tc := range []struct {
		id     string
		sender string
		body   string
	}{
		{id: "msg_p2bug10_alice", sender: remoteAlice.ID, body: "Hello from Alice"},
		{id: "msg_p2bug10_bob", sender: remoteBobHandleOnly.ID, body: "Hello from Bob"},
		{id: "msg_p2bug10_rbot", sender: remoteBot.ID, body: "Hello from Remote Bot"},
	} {
		if _, err := rt.IMStore.CommitMessageBatch(ctx, im.MessageBatchCommit{
			Primary: im.Message{
				ID:             tc.id,
				ConversationID: ch.ID,
				SenderMemberID: tc.sender,
				ClientMsgID:    "c_" + tc.id,
				Body:           tc.body,
				CreatedAt:      im.FormatTimestamp(now.Add(time.Duration(i+1) * time.Second)),
				SyncState:      im.SyncStateSynced,
			},
			IsHumanSender:    tc.sender != remoteBot.ID,
			EvaluateBotWakes: false,
		}); err != nil {
			t.Fatalf("CommitMessageBatch %s: %v", tc.id, err)
		}
	}
	// Also add a thread reply from Alice R2 under selfMsg to verify GetThread projection.
	rootID := selfMsg.Message.ID
	if _, err := rt.IMStore.CommitMessageBatch(ctx, im.MessageBatchCommit{
		Primary: im.Message{
			ID:             "msg_p2bug10_alice_reply",
			ConversationID: ch.ID,
			SenderMemberID: remoteAlice.ID,
			RootID:         &rootID,
			ClientMsgID:    "c_msg_p2bug10_alice_reply",
			Body:           "Thread reply from Alice",
			CreatedAt:      im.FormatTimestamp(now.Add(10 * time.Second)),
			SyncState:      im.SyncStateSynced,
		},
		IsHumanSender:    true,
		EvaluateBotWakes: false,
	}); err != nil {
		t.Fatalf("CommitMessageBatch thread reply: %v", err)
	}

	bridge := &imUnifiedPABridge{imSvc: rt.IM, paEng: rt.PA}

	// 1. Verify GetHistory author projections.
	hist, err := bridge.GetHistory(ctx, ch.ID, "", 50)
	if err != nil {
		t.Fatalf("GetHistory: %v", err)
	}
	items, _ := hist["items"].([]map[string]any)
	byID := map[string]map[string]any{}
	for _, it := range items {
		id, _ := it["id"].(string)
		byID[id] = it
	}

	assertActor := func(label string, actor map[string]any, wantKind, wantID, wantName string, wantRemoteHost string) {
		t.Helper()
		if actor == nil {
			t.Fatalf("%s: nil actor", label)
		}
		if gotKind, _ := actor["kind"].(string); gotKind != wantKind {
			t.Fatalf("%s: kind=%q want %q (actor=%+v)", label, gotKind, wantKind, actor)
		}
		if gotID, _ := actor["id"].(string); gotID != wantID {
			t.Fatalf("%s: id=%q want %q (actor=%+v)", label, gotID, wantID, actor)
		}
		if gotName, _ := actor["name"].(string); gotName != wantName {
			t.Fatalf("%s: name=%q want %q (actor=%+v)", label, gotName, wantName, actor)
		}
		rem, hasRem := actor["remote"].(map[string]any)
		if wantRemoteHost == "" && hasRem {
			t.Fatalf("%s: unexpected remote metadata %+v", label, rem)
		}
		if wantRemoteHost != "" {
			if !hasRem {
				t.Fatalf("%s: expected remote metadata with environmentName=%q", label, wantRemoteHost)
			}
			if gotEnv, _ := rem["environmentName"].(string); gotEnv != wantRemoteHost {
				t.Fatalf("%s: remote.environmentName=%q want %q", label, gotEnv, wantRemoteHost)
			}
		}
	}

	selfAuthor, _ := byID[selfMsg.Message.ID]["author"].(map[string]any)
	assertActor("local_self", selfAuthor, "owner", "owner", "Owner", "")

	aliceAuthor, _ := byID["msg_p2bug10_alice"]["author"].(map[string]any)
	assertActor("remote_alice", aliceAuthor, "human", remoteAlice.ID, "Alice R2", "")

	bobAuthor, _ := byID["msg_p2bug10_bob"]["author"].(map[string]any)
	assertActor("remote_bob_handle", bobAuthor, "human", remoteBobHandleOnly.ID, "@bob_r2", "")

	rbotAuthor, _ := byID["msg_p2bug10_rbot"]["author"].(map[string]any)
	assertActor("remote_bot", rbotAuthor, "bot", remoteBot.ID, "CloudPubBot0204", "Alice-Mac-R2")

	// 2. Verify GetThread reply author projection for remote human peer.
	thr, err := bridge.GetThread(ctx, ch.ID, rootID, "", 50)
	if err != nil {
		t.Fatalf("GetThread: %v", err)
	}
	replies, _ := thr["items"].([]map[string]any)
	if len(replies) != 1 {
		t.Fatalf("expected 1 thread reply, got %d", len(replies))
	}
	repAuthor, _ := replies[0]["author"].(map[string]any)
	assertActor("thread_reply_alice", repAuthor, "human", remoteAlice.ID, "Alice R2", "")

	// 3. Verify memberToPAActor when enrolled (selfID != mem_local_owner):
	//    enrolled selfID maps to "owner", pre-enrollment mem_local_owner still maps to "owner",
	//    and remote human colleague still maps to "human".
	cache := map[string]*im.Member{}
	enrolledSelfID := "mem_enrolled_self_r2"
	_ = rt.IMStore.UpsertMember(ctx, im.Member{
		ID:          enrolledSelfID,
		Kind:        im.MemberKindHuman,
		Status:      im.MemberStatusActive,
		Handle:      "me_r2",
		DisplayName: "Me R2",
		IsLocal:     true,
	})
	assertActor("enrolled_self", bridge.memberToPAActor(ctx, enrolledSelfID, enrolledSelfID, cache), "owner", "owner", "Me R2", "")
	assertActor("legacy_local_owner", bridge.memberToPAActor(ctx, "mem_local_owner", enrolledSelfID, cache), "owner", "owner", "Owner", "")
	assertActor("remote_peer_when_enrolled", bridge.memberToPAActor(ctx, remoteAlice.ID, enrolledSelfID, cache), "human", remoteAlice.ID, "Alice R2", "")
	assertActor("local_bot_member", bridge.memberToPAActor(ctx, localBotMemberID, enrolledSelfID, cache), "bot", localBot.ID, "LocalHelperBot", "")
}

func markGatedTurnAsWorker(t *testing.T, ctx context.Context, db *sqlite.DB, turnID, kind string) {
	t.Helper()
	var raw string
	if err := db.Reader().QueryRowContext(ctx, `SELECT config_json FROM turns WHERE id = ?`, turnID).Scan(&raw); err != nil {
		t.Fatal(err)
	}
	var cfg map[string]any
	if err := json.Unmarshal([]byte(raw), &cfg); err != nil {
		t.Fatal(err)
	}
	cfg["internal_event_kind"] = kind
	updated, _ := json.Marshal(cfg)
	if _, err := db.Writer().ExecContext(ctx, `UPDATE turns SET config_json = ? WHERE id = ?`, string(updated), turnID); err != nil {
		t.Fatal(err)
	}
}

func waitForGatedDeliveryState(t *testing.T, ctx context.Context, db *sqlite.DB, sessionID, state string) {
	t.Helper()
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		var count int
		if err := db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM tool_deliveries WHERE session_id = ? AND state = ?`, sessionID, state).Scan(&count); err == nil && count > 0 {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for delivery state %q", state)
}

func TestOwnerDMChannelTurnIsolation(t *testing.T) {
	for _, scenario := range []string{"channel_message_then_dm", "channel_approval_then_dm", "dm_then_channel_approval"} {
		t.Run(scenario, func(t *testing.T) {
			ctx := context.Background()
			gate := t.TempDir()
			db, host, rt := bootGatedPhase2Runtime(t, gate)
			bot := createGatedTestBot(t, ctx, db, rt, "IsolationBot")
			member := "bot_" + bot.ID
			dm, err := rt.IM.OpenDM(ctx, member)
			if err != nil {
				t.Fatal(err)
			}
			ch, err := rt.IM.CreateChannel(ctx, im.CreateChannelInput{Name: "isolation", MemberIDs: []string{member}})
			if err != nil {
				t.Fatal(err)
			}
			cred, err := rt.Creds.IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
				SessionID: bot.SessionID, BotID: bot.ID, Role: mcp.RolePABot,
				ChannelEpochReady: true, SearchScope: pa.SearchScopeDM,
			})
			if err != nil {
				t.Fatal(err)
			}
			wake := func(channel bool) {
				t.Helper()
				if !channel {
					_, err = rt.IM.SendMessage(ctx, dm.ID, im.SendInput{Body: "owner DM"})
				} else if scenario == "channel_message_then_dm" {
					_, err = rt.IM.SendMessage(ctx, ch.ID, im.SendInput{Body: "@isolationbot start", Mentions: []string{member}})
				} else {
					// Seed only the assignment; use the actual approval routing and delivery path.
					if _, err := db.Writer().ExecContext(ctx, `INSERT INTO sessions (id, executor, status, session_type)
						VALUES ('worker', 'claude', 'running', 'coding')`); err != nil {
						t.Fatal(err)
					}
					if _, err := db.Writer().ExecContext(ctx, `INSERT INTO pa_assignments (id, bot_id, session_id, title)
						VALUES ('assignment', ?, 'worker', 'Review')`, bot.ID); err != nil {
						t.Fatal(err)
					}
					raw, _ := json.Marshal(pa.TurnOrigin{Scope: pa.SearchScopeChannel, ChannelID: ch.ID, Epoch: "1"})
					if err := db.Settings().SetRaw(ctx, "pa.assignment_origin.assignment", string(raw)); err != nil {
						t.Fatal(err)
					}
					routed, err := rt.PA.RouteWorkerInteraction(ctx, pa.WorkerInteractionRequest{SessionID: "worker", InteractionID: "approval", Kind: "approval"})
					if err != nil || !routed {
						t.Fatalf("route approval: routed=%v err=%v", routed, err)
					}
					return
				}
				if err != nil {
					t.Fatal(err)
				}
			}
			check := func(id string, channel bool) {
				t.Helper()
				want := pa.TurnOrigin{TurnID: id, Scope: pa.SearchScopeDM}
				target := dm.ID
				if channel {
					want.Scope, want.ChannelID, want.Epoch = pa.SearchScopeChannel, ch.ID, "1"
					target = ch.ID
				}
				active, running, err := rt.PA.ActiveRunningTurnOrigin(ctx, bot.ID)
				if err != nil || !running || active != want {
					t.Fatalf("live origin=%+v running=%v want=%+v err=%v", active, running, want, err)
				}
				if verified, err := pa.VerifyBotActiveTurnOriginDB(ctx, db, bot.ID); err != nil || verified != want {
					t.Fatalf("verified origin=%+v want=%+v err=%v", verified, want, err)
				}
				// The verifiers can fall back to a single record for legacy turns.
				// New reservations must already have both records at provider start.
				var embedded, stored string
				if err := db.Reader().QueryRowContext(ctx, `
					SELECT json_extract(t.config_json, '$.turn_origin'), c.value
					FROM turns t JOIN config c ON c.key = ?
					WHERE t.id = ? AND t.status = 'running'`, "pa.active_origin."+bot.ID, id).Scan(&embedded, &stored); err != nil {
					t.Fatal(err)
				}
				if persisted, err := pa.ParseTurnOriginStrict(stored); err != nil || persisted != want {
					t.Fatalf("stored binding=%+v want=%+v err=%v", persisted, want, err)
				}
				config, err := pa.ParseTurnOriginStrict(embedded)
				if config.TurnID == "" {
					config.TurnID = id
				}
				if err != nil || config != want {
					t.Fatalf("embedded origin=%+v want=%+v err=%v", config, want, err)
				}
				actor, err := rt.Creds.AuthenticateBearer(ctx, "Bearer "+cred.Token)
				if err != nil {
					t.Fatal(err)
				}
				send := func(conv string) mcp.ToolResult {
					key := id + "-" + conv
					return rt.Dispatcher.Dispatch(ctx, actor, key, "im.messages.send", map[string]any{"conversation_id": conv, "text": "reply"}, key)
				}
				if channel {
					if dmSent := send(dm.ID); !dmSent.OK || dmSent.Data.(im.SendResult).Message.ConversationID != dm.ID {
						t.Fatalf("channel turn should allow cross-conversation DM send: %+v", dmSent)
					}
				}
				if sent := send(target); !sent.OK || sent.Data.(im.SendResult).Message.ConversationID != target {
					t.Fatalf("send to %s: %+v", target, sent)
				}
			}
			channelFirst := scenario != "dm_then_channel_approval"
			wake(channelFirst)
			first := waitForGateFile(t, filepath.Join(gate, "turn-1.started"), 8*time.Second)
			wake(!channelFirst)
			waitForGatedDeliveryState(t, ctx, db, bot.SessionID, "queued")
			if _, _, _, err := host.Sessions.SendQueueNow(ctx, bot.SessionID, nil); !errors.Is(err, session.ErrSessionBusy) {
				t.Fatalf("manual dispatch must leave the PA wake queued: %v", err)
			}
			check(first, channelFirst)
			releaseGateTurn(t, gate, 1)
			second := waitForGateFile(t, filepath.Join(gate, "turn-2.started"), 8*time.Second)
			if second == first {
				t.Fatal("queue drain reused the prior turn")
			}
			check(second, !channelFirst)
			releaseGateTurn(t, gate, 2)
		})
	}
}

func TestOwnerDMCanSteerWorkerEventTurn(t *testing.T) {
	for _, tc := range []struct {
		name      string
		origin    string
		steerable bool
		wantState string
	}{
		{name: "dm_worker_steers", origin: "dm", steerable: true, wantState: "steered"},
		{name: "channel_worker_queues", origin: "channel", steerable: true, wantState: "queued"},
		{name: "without_steer_capability_queues", origin: "dm", steerable: false, wantState: "queued"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			gateDir := t.TempDir()
			db, _, rt := bootGatedPhase2RuntimeWithSteer(t, gateDir, tc.steerable)
			bot := createGatedTestBot(t, ctx, db, rt, "WorkerSteerBot")
			botMemberID := "bot_" + bot.ID
			dm, err := rt.IM.OpenDM(ctx, botMemberID)
			if err != nil {
				t.Fatal(err)
			}

			startConv := dm
			if tc.origin == "channel" {
				startConv, err = rt.IM.CreateChannel(ctx, im.CreateChannelInput{Name: "worker-steer-origin", MemberIDs: []string{botMemberID}})
				if err != nil {
					t.Fatal(err)
				}
				_, err = rt.IM.SendMessage(ctx, startConv.ID, im.SendInput{Body: "@workersteerbot start", Mentions: []string{botMemberID}})
			} else {
				_, err = rt.IM.SendMessage(ctx, startConv.ID, im.SendInput{Body: "start"})
			}
			if err != nil {
				t.Fatal(err)
			}
			turnID := waitForGateFile(t, filepath.Join(gateDir, "turn-1.started"), 8*time.Second)
			markGatedTurnAsWorker(t, ctx, db, turnID, "worker.completed")

			if _, err := rt.IM.SendMessage(ctx, dm.ID, im.SendInput{Body: "OWNER_FORCE_STEER"}); err != nil {
				t.Fatal(err)
			}
			if tc.wantState == "steered" {
				waitForGateFile(t, filepath.Join(gateDir, "turn-1.steered-2"), 8*time.Second)
			}
			waitForGatedDeliveryState(t, ctx, db, bot.SessionID, tc.wantState)

			active, running, err := rt.PA.ActiveRunningTurnOrigin(ctx, bot.ID)
			if err != nil || !running || active.TurnID != turnID {
				t.Fatalf("active origin: %+v running=%v err=%v", active, running, err)
			}
			if tc.origin == "channel" && (active.Scope != pa.SearchScopeChannel || active.ChannelID != startConv.ID) {
				t.Fatalf("worker origin was rebound after owner DM delivery: %+v", active)
			}
			if tc.origin == "dm" && active.Scope != pa.SearchScopeDM {
				t.Fatalf("worker DM origin was rebound: %+v", active)
			}
			releaseGateTurn(t, gateDir, 1)
		})
	}
}

func TestWakeReceiptDispatch(t *testing.T) {
	for _, state := range []string{"pending", "queued", "started"} {
		r := wakeReceipt(pa.DeliveryResult{State: state})
		if r.Phase == nil || (state == "pending" && *r.Phase != im.PhasePickedUp) || (r.Dispatch != nil) != (state == "queued") {
			t.Fatalf("%s: %+v", state, r)
		}
	}
}

func TestWorkerEventTurnSteerIsolation(t *testing.T) {
	t.Run("owner_different_channel_queues", func(t *testing.T) {
		ctx := context.Background()
		gateDir := t.TempDir()
		db, _, rt := bootGatedPhase2Runtime(t, gateDir)
		bot := createGatedTestBot(t, ctx, db, rt, "WorkerIsolationBot")
		botMemberID := "bot_" + bot.ID
		first, err := rt.IM.CreateChannel(ctx, im.CreateChannelInput{Name: "worker-isolation-first", MemberIDs: []string{botMemberID}})
		if err != nil {
			t.Fatal(err)
		}
		second, err := rt.IM.CreateChannel(ctx, im.CreateChannelInput{Name: "worker-isolation-second", MemberIDs: []string{botMemberID}})
		if err != nil {
			t.Fatal(err)
		}
		start, err := rt.IM.SendMessage(ctx, first.ID, im.SendInput{Body: "@workerisolationbot start", Mentions: []string{botMemberID}})
		if err != nil {
			t.Fatal(err)
		}
		turnID := waitForGateFile(t, filepath.Join(gateDir, "turn-1.started"), 8*time.Second)
		markGatedTurnAsWorker(t, ctx, db, turnID, "worker.approval")
		follow, err := rt.IM.SendMessage(ctx, second.ID, im.SendInput{Body: "@workerisolationbot follow up", Mentions: []string{botMemberID}})
		if err != nil {
			t.Fatal(err)
		}
		waitForGatedDeliveryState(t, ctx, db, bot.SessionID, "queued")
		releaseGateTurn(t, gateDir, 1)
		secondTurn := waitForGateFile(t, filepath.Join(gateDir, "turn-2.started"), 8*time.Second)
		if got, err := pa.VerifyBotActiveTurnOriginDB(ctx, db, bot.ID); err != nil || got.TurnID != secondTurn || got.ChannelID != second.ID {
			t.Fatalf("second channel origin: %+v err=%v", got, err)
		}
		releaseGateTurn(t, gateDir, 2)
		waitForReceiptPhase(t, ctx, rt.IM, first.ID, start.Message.ID, botMemberID, im.PhaseDone)
		waitForReceiptPhase(t, ctx, rt.IM, second.ID, follow.Message.ID, botMemberID, im.PhaseDone)
		for i, id := range []string{first.ID, second.ID} {
			page, err := rt.IM.ListMessages(ctx, id, im.Page{Limit: 50})
			if err != nil {
				t.Fatal(err)
			}
			found := false
			for _, msg := range page.Messages {
				if msg.SenderMemberID == botMemberID {
					if !strings.Contains(msg.Body, fmt.Sprintf("TURN_%d_REPLY:", i+1)) {
						t.Fatal("reply crossed channels", id)
					}
					found = true
				}
			}
			if !found {
				t.Fatal("missing channel reply", id)
			}
		}
	})

	t.Run("remote_non_owner_dm_queues", func(t *testing.T) {
		ctx := context.Background()
		gateDir := t.TempDir()
		db, _, rt := bootGatedPhase2Runtime(t, gateDir)
		bot := createGatedTestBot(t, ctx, db, rt, "WorkerOwnerOnlyBot")
		botMemberID := "bot_" + bot.ID
		dm, err := rt.IM.OpenDM(ctx, botMemberID)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := rt.IM.SendMessage(ctx, dm.ID, im.SendInput{Body: "start"}); err != nil {
			t.Fatal(err)
		}
		turnID := waitForGateFile(t, filepath.Join(gateDir, "turn-1.started"), 8*time.Second)
		markGatedTurnAsWorker(t, ctx, db, turnID, "worker.failed")

		adapter := &imBotWakeAdapter{pa: rt.PA, store: db, tracker: rt.imWakes}
		owner, err := adapter.WakeBot(ctx, im.BotWakeRequest{SelfMemberID: "mem_cloud", IsRemote: true, LocalBotID: bot.ID, Conversation: dm, Message: im.Message{ID: "remote-owner", SenderMemberID: "mem_cloud", Body: "follow up"}})
		if err != nil || owner.Dispatch != nil {
			t.Fatalf("remote owner: %+v %v", owner, err)
		}
		waitForGatedDeliveryState(t, ctx, db, bot.SessionID, "steered")
		result, err := adapter.WakeBot(ctx, im.BotWakeRequest{
			IntentID:     "remote-non-owner-worker-steer",
			Conversation: dm,
			Message: im.Message{
				ID:             "remote-non-owner-message",
				ConversationID: dm.ID,
				SenderMemberID: "mem_teammate",
				Body:           "do not steer",
			},
			BotMember:  im.Member{ID: botMemberID, LocalBotID: bot.ID},
			LocalBotID: bot.ID,
			IsRemote:   true,
		})
		if err != nil {
			t.Fatal(err)
		}
		if result.Dispatch == nil || *result.Dispatch != im.DispatchQueued {
			t.Fatalf("remote non-owner DM was not queued: %+v", result)
		}
		releaseGateTurn(t, gateDir, 1)
	})
}
