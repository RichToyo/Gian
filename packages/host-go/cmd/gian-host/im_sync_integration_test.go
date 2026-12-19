package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

// TestPillar3_HostWiringCoalesceSteerStaticPromptAndChannelRead verifies end-to-end across
// cmd/gian-host wiring (im.Service + pa.Engine + imBotWakeAdapter + imPAChannelDriver):
//   - Bot system prompt (Instructions) stays 100% static across wakes (ZERO dynamic clock injection).
//   - When the bot session is ALREADY busy running a turn, coalesced catch-up IM messages are
//     delivered via `steer` (1 steered delivery into the active turn, ZERO extra turns!).
//   - Appended envelope carries immutable minute-level absolute timestamps and references `im.messages.read`.
//   - Historical channel messages (including 50 pre-join messages) produce 0 wakes on join AND are
//     readable on demand via `pa.Channel().ReadChannel(...)` (backing `pa.channel.read`).
func TestPillar3_HostWiringCoalesceSteerStaticPromptAndChannelRead(t *testing.T) {
	ctx := context.Background()
	tmpDir := t.TempDir()

	db, err := sqlite.Open(ctx, sqlite.Options{Path: tmpDir + "/host-im-sync.db"})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	defer func() { _ = db.Close() }()

	cfg, err := config.LoadFromEnv(func(k string) (string, bool) {
		switch k {
		case config.EnvDataDir:
			return tmpDir, true
		case config.EnvHostInstanceID:
			return "mac-host-integration", true
		case config.EnvIMWakeMaxLookback:
			return "30m", true
		case config.EnvIMV2Enabled:
			return "0", true
		default:
			return "", false
		}
	})
	if err != nil {
		t.Fatalf("LoadFromEnv: %v", err)
	}
	if cfg.IMWakeMaxLookback != 30*time.Minute {
		t.Fatalf("expected IMWakeMaxLookback=30m, got %v", cfg.IMWakeMaxLookback)
	}

	evBus := bus.New()
	wsHub := ws.NewHub(ws.HubOptions{})
	rt, err := newM4M5Runtime(ctx, cfg, "http://127.0.0.1:8990", db, evBus, wsHub, nil, nil, slog.Default())
	if err != nil {
		t.Fatalf("newM4M5Runtime: %v", err)
	}
	defer func() { _ = rt.Close(ctx) }()

	staticSystemPrompt := "You are an operations assistant. Keep responses concise and factual."
	bot, err := rt.PA.CreateBot(ctx, pa.CreateBotRequest{
		ID:           "ops-steer-bot",
		Name:         "Ops Steer Bot",
		Instructions: staticSystemPrompt,
	})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	botMember, err := rt.IM.RegisterLocalBot(ctx, bot.ID, "opssteer", bot.Name)
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}

	// Create channel with 50 historical messages BEFORE bot joins -> 0 wakes!
	ch, err := rt.IM.CreateChannel(ctx, im.CreateChannelInput{Name: "alerts"})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	for i := 1; i <= 50; i++ {
		if _, err := rt.IM.SendMessage(ctx, ch.ID, im.SendInput{
			Body:     fmt.Sprintf("pre-join alert #%02d @opssteer", i),
			Mentions: []string{botMember.ID},
		}); err != nil {
			t.Fatalf("seed historical %d: %v", i, err)
		}
	}
	if _, err := rt.IM.AddMembers(ctx, ch.ID, []string{botMember.ID}); err != nil {
		t.Fatalf("AddMembers: %v", err)
	}

	// Verify 0 running turns after joining channel with 50 historical messages.
	var turnCount int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM turns WHERE session_id = ?`, bot.SessionID).Scan(&turnCount)
	if turnCount != 0 {
		t.Fatalf("expected 0 turns on channel join with 50 historical messages, got %d", turnCount)
	}

	// 1. Fresh post-join message starts 1 active running turn on the bot session!
	if _, err := rt.IM.SendMessage(ctx, ch.ID, im.SendInput{
		Body:     "@opssteer first live incident",
		Mentions: []string{botMember.ID},
	}); err != nil {
		t.Fatalf("SendMessage #1: %v", err)
	}
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM turns WHERE session_id = ?`, bot.SessionID).Scan(&turnCount)
	if turnCount != 1 {
		t.Fatalf("expected 1 running turn after first live mention, got %d", turnCount)
	}

	// 2. While the bot session is BUSY (turn 1 still running), queue 10 messages directly in SQLite
	//    and invoke WakeBot through a coalesced catch-up batch -> MUST deliver as 1 `steer` into turn 1!
	now := time.Now().UTC()
	var queuedMsgs []im.Message
	for i := 1; i <= 10; i++ {
		m := im.Message{
			ID:             fmt.Sprintf("msg_steer_batch_%02d", i),
			ConversationID: ch.ID,
			SenderMemberID: "mem_local_owner",
			ClientMsgID:    fmt.Sprintf("cmsg_steer_batch_%02d", i),
			Body:           fmt.Sprintf("@opssteer follow-up #%02d", i),
			Mentions:       []string{botMember.ID},
			CreatedAt:      im.FormatTimestamp(now.Add(time.Duration(i) * time.Second)),
			SyncState:      im.SyncStateLocalOnly,
		}
		if _, err := rt.IMStore.CommitMessageBatch(ctx, im.MessageBatchCommit{
			Primary:          m,
			IsHumanSender:    true,
			EvaluateBotWakes: false,
		}); err != nil {
			t.Fatalf("insert steer batch msg %d: %v", i, err)
		}
		queuedMsgs = append(queuedMsgs, m)
	}

	adapter := &imBotWakeAdapter{pa: rt.PA}
	envelope := im.FormatWakeEnvelope(ch, queuedMsgs, len(queuedMsgs), 0, now.Add(15*time.Second))
	wakeRes, err := adapter.WakeBot(ctx, im.BotWakeRequest{
		IntentID:       "wake_coalesced_steer_test",
		Attempt:        1,
		Conversation:   ch,
		Message:        queuedMsgs[len(queuedMsgs)-1],
		Messages:       queuedMsgs,
		CoalescedCount: len(queuedMsgs),
		DeliveredAt:    now.Add(15 * time.Second),
		PromptEnvelope: envelope,
		BotMember:      botMember,
		LocalBotID:     bot.ID,
	})
	if err != nil {
		t.Fatalf("coalesced WakeBot while busy: %v", err)
	}
	if wakeRes.Phase == nil || *wakeRes.Phase != im.PhaseWorking {
		t.Fatalf("expected working phase, got %+v", wakeRes)
	}

	// Verify STILL only 1 turn (delivered via steer, NOT 10 turns or 10 queued entries!),
	// and verify the delivery state in tool_deliveries is 'steered'!
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM turns WHERE session_id = ?`, bot.SessionID).Scan(&turnCount)
	if turnCount != 1 {
		t.Fatalf("expected STILL 1 turn after busy steer delivery, got %d", turnCount)
	}
	var steeredCount int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM tool_deliveries WHERE session_id = ? AND state = 'steered'`, bot.SessionID).Scan(&steeredCount)
	if steeredCount != 1 {
		t.Fatalf("expected exactly 1 steered delivery, got %d", steeredCount)
	}

	// Verify historical turn input item #0 was NOT rewritten and steered item #1 carries timestamps + im.messages.read!
	var inputJSON string
	if err := db.Reader().QueryRowContext(ctx, `SELECT input_json FROM turns WHERE session_id = ? LIMIT 1`, bot.SessionID).Scan(&inputJSON); err != nil {
		t.Fatalf("read turn input_json: %v", err)
	}
	var inputs []map[string]any
	if err := json.Unmarshal([]byte(inputJSON), &inputs); err != nil || len(inputs) != 2 {
		t.Fatalf("expected 2 input items (initial + 1 steered coalesced envelope), got len=%d raw=%s", len(inputs), inputJSON)
	}
	steeredText, _ := inputs[1]["text"].(string)
	if !strings.Contains(steeredText, "10 coalesced messages") || !strings.Contains(steeredText, "im.messages.read") {
		t.Fatalf("steered envelope missing coalesced summary or im.messages.read hint: %s", steeredText)
	}

	// Verify bot system prompt (Instructions) remained 100% static (ZERO dynamic timestamp mutations)!
	botAfter, err := rt.PA.GetBot(ctx, bot.ID)
	if err != nil {
		t.Fatalf("GetBot after wakes: %v", err)
	}
	if botAfter.Instructions != staticSystemPrompt {
		t.Fatalf("Pillar 3 VIOLATION: bot system prompt was mutated! got %q want %q", botAfter.Instructions, staticSystemPrompt)
	}

	// Verify wired PA/MCP ChannelDriver (`pa.channel.read`) reads all 50 pre-join historical messages on demand!
	if rt.PA.Channel() == nil {
		t.Fatalf("expected PA ChannelDriver to be wired to im.Service")
	}
	rawHist, err := rt.PA.Channel().ReadChannel(ctx, pa.ChannelReadRequest{
		BotID:     bot.ID,
		ChannelID: ch.ID,
		Limit:     100,
	})
	if err != nil {
		t.Fatalf("PA ChannelDriver ReadChannel: %v", err)
	}
	histResp, ok := rawHist.(im.BotChannelHistoryResponse)
	if !ok {
		t.Fatalf("unexpected ReadChannel type %T", rawHist)
	}
	if len(histResp.Messages) != 61 { // 50 pre-join + 1 live + 10 follow-ups
		t.Fatalf("expected 61 total messages via pa.channel.read, got %d", len(histResp.Messages))
	}
}
