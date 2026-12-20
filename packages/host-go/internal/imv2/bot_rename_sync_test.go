package imv2

import (
	"context"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
)

func TestSyncLocalBotRenameUpdatesDMTitleAndEmitsBotsChanged(t *testing.T) {
	ctx := context.Background()
	evBus := bus.New()
	changedCh, unsub := evBus.Subscribe("im:changed", 64)
	defer unsub()

	rt, err := NewRuntime(ctx, Options{
		DataDir:     t.TempDir(),
		LocalHostID: "mac-rename-local",
		Bus:         evBus,
	})
	if err != nil {
		t.Fatalf("NewRuntime: %v", err)
	}
	defer func() { _ = rt.Close(ctx) }()

	rt.RegisterLocalBot(LocalBot{
		ID:          "bot-ren",
		MemberID:    "bot_bot-ren",
		Handle:      "alpha",
		DisplayName: "Alpha Bot",
	})
	bridge := rt.NewPABridge()
	if err := bridge.EnsureBotDM(ctx, "bot-ren"); err != nil {
		t.Fatalf("EnsureBotDM: %v", err)
	}

	dirBefore, err := bridge.ListDirectoryItems(ctx, 50)
	if err != nil {
		t.Fatalf("ListDirectoryItems before rename: %v", err)
	}
	if len(dirBefore) != 1 || dirBefore[0]["title"] != "Alpha Bot" {
		t.Fatalf("DM title before rename = %+v, want Alpha Bot", dirBefore)
	}

	drainBusEvents(changedCh)
	rt.SyncLocalBot(ctx, LocalBot{
		ID:          "bot-ren",
		MemberID:    "bot_bot-ren",
		Handle:      "omega",
		DisplayName: "Omega Bot",
	})
	waitForChangedScope(t, changedCh, "bots", "")

	dirAfter, err := bridge.ListDirectoryItems(ctx, 50)
	if err != nil {
		t.Fatalf("ListDirectoryItems after rename: %v", err)
	}
	if len(dirAfter) != 1 || dirAfter[0]["title"] != "Omega Bot" {
		t.Fatalf("DM title after rename = %+v, want Omega Bot", dirAfter)
	}
}
