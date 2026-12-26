package main

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

func TestIdleBotRenewsOnDelivery(t *testing.T) {
	h := newWorkerHost(t)
	ctx := t.Context()
	bot, err := h.m45.PA.CreateBot(ctx, pa.CreateBotRequest{Name: "Archivist", AgentID: "agent-claude", WorkspaceID: "ws-1", Instructions: "Verify every reference."})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pa.WriteMemory(filepath.Join(h.root, "data"), bot.ID, "MEMORY.md", "The release color is gold."); err != nil {
		t.Fatal(err)
	}
	native := func() string { return h.str("SELECT native_session_id FROM sessions WHERE id=?", bot.SessionID) }
	send := func(req pa.BotMessageRequest) string {
		t.Helper()
		d, err := h.m45.PA.SendBotMessage(ctx, bot.ID, req)
		if err != nil || d.SessionID != bot.SessionID || d.State != "started" {
			t.Fatalf("delivery: %+v, %v", d, err)
		}
		h.eventually("completed turn", func() bool { return h.str("SELECT status FROM turns WHERE id=?", d.TurnID) == "completed" })
		h.reconnect(bot)
		return d.TurnID
	}
	send(pa.BotMessageRequest{Text: "STUB-CONTEXT Remember the earlier exchange."})
	before := native()
	if before == "" {
		t.Fatal("missing native id")
	}
	send(pa.BotMessageRequest{Text: "Nightly review", TriggerKind: "schedule", QuietCompletion: true})
	if native() != before {
		t.Fatal("automation rotated the session")
	}
	turn := send(pa.BotMessageRequest{Text: "Check this thread.", TurnSource: "thread", ChannelID: "channel-1", RootID: "root-1", Epoch: "1", MembershipGeneration: 1})
	after := native()
	if after == "" || after == before {
		t.Fatal("delivery did not open a fresh native session")
	}
	if reason := h.str(`SELECT json_extract(data,'$.reason') FROM events WHERE session_id=? AND type='activity.notice' AND json_extract(data,'$.code')='session_renewed'`, bot.SessionID); reason != "context" {
		t.Fatalf("reason=%q", reason)
	}
	cfg := h.str("SELECT config_json FROM turns WHERE id=?", turn)
	if !strings.Contains(cfg, "channel-1") || !strings.Contains(cfg, "root-1") {
		t.Fatalf("lost thread origin: %s", cfg)
	}
	msgs := h.messages("claude", bot.SessionID)
	if len(msgs) != 3 {
		t.Fatalf("got %d messages", len(msgs))
	}
	for _, part := range []string{"Archivist", "Verify every reference.", "The release color is gold.", "Remember the earlier exchange.", "Done.", "Nightly review"} {
		if !strings.Contains(msgs[2].Text, part) {
			t.Errorf("missing %q in new native context", part)
		}
	}
	if strings.Contains(h.str("SELECT input_json FROM turns WHERE id=?", turn), "release color") {
		t.Fatal("private memory leaked into transcript")
	}
	send(pa.BotMessageRequest{Text: "Next delivery."})
	if native() != after {
		t.Fatal("usage from a prior native session leaked into the new one")
	}

	h.exec("UPDATE pa_native_seed_receipts SET seeded_at='2000-01-01T00:00:00Z' WHERE session_id=?", bot.SessionID)
	active, err := h.m45.PA.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{Text: "STUB-HOLD", TriggerKind: "schedule"})
	if err != nil || active.State != "started" {
		t.Fatalf("holding automation: %+v, %v", active, err)
	}
	queued, err := h.m45.PA.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{Text: "Wait behind this turn.", Busy: "queue"})
	if err != nil || queued.State != "queued" || native() != after || h.str("SELECT status FROM turns WHERE id=?", active.TurnID) != "running" {
		t.Fatalf("turn interrupted or message lost: %+v, %v", queued, err)
	}
	if _, err := h.m45.PA.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{Text: "STUB-RELEASE", Busy: "steer"}); err != nil {
		t.Fatal(err)
	}
	h.eventually("queued delivery", func() bool {
		return h.str("SELECT status FROM turns WHERE session_id=? AND turn_number=?", bot.SessionID, active.TurnNumber+1) == "completed"
	})
	if native() != after {
		t.Fatal("queue drain rotated the native session")
	}
}
