package pa

import (
	"context"
	"errors"
	"path/filepath"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// TestM5B_M4_P0_2_GenerationOnlyCallerOriginCannotOverrideGenZero verifies that
// a generation-only caller origin ({Scope: "channel", MembershipGeneration: N}) is
// strictly rejected when active base origin has MembershipGeneration == 0.
func TestM5B_M4_P0_2_GenerationOnlyCallerOriginCannotOverrideGenZero(t *testing.T) {
	baseGen0 := TurnOrigin{
		Scope:                SearchScopeChannel,
		ChannelID:            "chan-1",
		Epoch:                "ep-1",
		MembershipGeneration: 0,
	}

	// Generation-only caller attempting to override gen 0 -> MUST fail closed with ErrPermissionDenied.
	genOnlyCaller := &TurnOrigin{
		Scope:                SearchScopeChannel,
		MembershipGeneration: 3,
	}
	if got, err := mergeEffectiveOrigin(baseGen0, genOnlyCaller); !errors.Is(err, ErrPermissionDenied) {
		t.Fatalf("M4 P0-2: expected ErrPermissionDenied for generation-only caller overriding gen 0, got origin=%+v err=%v", got, err)
	}

	// Bare channel-scope marker (all empty/zero) still inherits base Gen-0 cleanly.
	bareCaller := &TurnOrigin{Scope: SearchScopeChannel}
	gotBare, err := mergeEffectiveOrigin(baseGen0, bareCaller)
	if err != nil || gotBare.MembershipGeneration != 0 || gotBare.ChannelID != "chan-1" {
		t.Fatalf("M4 P0-2: expected bare channel marker to inherit base Gen-0, got origin=%+v err=%v", gotBare, err)
	}

	// Matching Gen-0 concrete caller succeeds.
	sameGenCaller := &TurnOrigin{Scope: SearchScopeChannel, ChannelID: "chan-1", Epoch: "ep-1", MembershipGeneration: 0}
	gotSame, err := mergeEffectiveOrigin(baseGen0, sameGenCaller)
	if err != nil || gotSame.MembershipGeneration != 0 {
		t.Fatalf("M4 P0-2: expected matching Gen-0 concrete caller to succeed, got origin=%+v err=%v", gotSame, err)
	}
}

// TestM5B_M4_P0_1_RetryRevalidatesGenerationInsideDeliveryClaimTx verifies that
// SendBotMessage with VerifyActiveChannelOrigin revalidates the bot's authoritative
// channel membership_generation INSIDE the SQLite delivery claim transaction and fails
// closed with ErrConflict if the active generation advanced before delivery commit.
func TestM5B_M4_P0_1_RetryRevalidatesGenerationInsideDeliveryClaimTx(t *testing.T) {
	ctx := context.Background()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "p0-1.db")})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	eng, err := NewEngine(EngineOptions{DB: db, DataDir: t.TempDir()})
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO agents (id, name, plugin_id, executor, enabled) VALUES ('ag-1', 'Codex', 'codex', 'codex', 1)
	`); err != nil {
		t.Fatalf("seed agent: %v", err)
	}
	bot, err := eng.CreateBot(ctx, CreateBotRequest{Name: "RetryBot", AgentID: "ag-1"})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}

	// Active channel origin is now at generation 2.
	if err := eng.SetActiveTurnOrigin(ctx, bot.ID, TurnOrigin{
		Scope:                SearchScopeChannel,
		ChannelID:            "chan-r",
		Epoch:                "ep-1",
		MembershipGeneration: 2,
	}); err != nil {
		t.Fatalf("SetActiveTurnOrigin: %v", err)
	}

	// Attempting a retry delivery carrying stale generation 1 with VerifyActiveChannelOrigin=true
	// MUST fail closed with ErrConflict inside the delivery claim transaction!
	_, err = eng.SendBotMessage(ctx, bot.ID, BotMessageRequest{
		Text:                      "stale retry",
		TurnSource:                "channel",
		ChannelID:                 "chan-r",
		Epoch:                     "ep-1",
		MembershipGeneration:      1,
		VerifyActiveChannelOrigin: true,
	})
	if !errors.Is(err, ErrConflict) {
		t.Fatalf("M4 P0-1: expected ErrConflict on stale generation inside delivery claim tx, got %v", err)
	}

	// Matching generation 2 succeeds cleanly.
	deliv, err := eng.SendBotMessage(ctx, bot.ID, BotMessageRequest{
		Text:                      "fresh retry",
		TurnSource:                "channel",
		ChannelID:                 "chan-r",
		Epoch:                     "ep-1",
		MembershipGeneration:      2,
		VerifyActiveChannelOrigin: true,
	})
	if err != nil || deliv.DeliveryID == "" {
		t.Fatalf("M4 P0-1: expected matching generation 2 retry delivery to succeed, got deliv=%+v err=%v", deliv, err)
	}
}
