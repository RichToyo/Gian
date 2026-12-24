package imv2

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-IM/pkg/core"
	"github.com/RichToyo/Gian-IM/pkg/sdk"
	v2sqlite "github.com/RichToyo/Gian-IM/pkg/store/sqlite"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestRepairSlackBackfillTimestampsRunsOnceAndPreservesNonSlack(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	localDBPath := filepath.Join(dir, "im-v2.db")

	// Seed a pre-#91 im-v2.db directly so slk-history-* rows have import-time created_at.
	st, err := v2sqlite.Open(localDBPath)
	if err != nil {
		t.Fatalf("v2sqlite.Open: %v", err)
	}
	coreSvc := core.New(st, nil, nil)
	client := sdk.NewLocal(coreSvc, sdk.LocalOptions{
		CompanyID:     DefaultLocalCompanyID,
		LocalHostID:   "host-ts-repair",
		AttachmentDir: filepath.Join(dir, "attachments"),
	})
	owner := contract.Actor{Kind: contract.Human, ID: DefaultLocalOwnerID, HostID: "host-ts-repair"}
	conv, err := client.CreateConversation(ctx, contract.CreateConversationCmd{
		OpID:      "create-chan",
		Actor:     owner,
		CompanyID: DefaultLocalCompanyID,
		Kind:      contract.Channel,
		Name:      "legacy-slack",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}

	root1, err := client.SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    "slk-history-C_LEGACY-1700000100.123456",
		Actor:          owner,
		ConversationID: conv.ID,
		Body:           "pre-91 root 1",
	})
	if err != nil {
		t.Fatalf("SendMessage root1: %v", err)
	}
	reply1, err := client.SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    "slk-history-C_LEGACY-1700000150.250000",
		Actor:          owner,
		ConversationID: conv.ID,
		RootID:         root1.ID,
		Body:           "pre-91 thread reply",
	})
	if err != nil {
		t.Fatalf("SendMessage reply1: %v", err)
	}
	root2, err := client.SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    "slk-history-C_LEGACY-1700000200.000500",
		Actor:          owner,
		ConversationID: conv.ID,
		Body:           "pre-91 root 2",
	})
	if err != nil {
		t.Fatalf("SendMessage root2: %v", err)
	}
	liveSlack, err := client.SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    "slk-C_LEGACY-1700000900.000001",
		Actor:          owner,
		ConversationID: conv.ID,
		Body:           "live slack msg",
	})
	if err != nil {
		t.Fatalf("SendMessage liveSlack: %v", err)
	}
	localMsg, err := client.SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    "desktop-local-1",
		Actor:          owner,
		ConversationID: conv.ID,
		Body:           "non-slack local msg",
	})
	if err != nil {
		t.Fatalf("SendMessage localMsg: %v", err)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("st.Close: %v", err)
	}

	// Sanity-check: before repair, root1 has current wall-clock time, not 1700000100.
	wantRoot1TS := time.Unix(1700000100, 123456000).UTC()
	wantReply1TS := time.Unix(1700000150, 250000000).UTC()
	wantRoot2TS := time.Unix(1700000200, 500000).UTC()
	if root1.CreatedAt.Equal(wantRoot1TS) {
		t.Fatalf("expected pre-repair timestamp to differ from Slack ts")
	}

	// Opening Runtime runs the one-time repair automatically on startup.
	rt, err := NewRuntime(ctx, Options{
		DataDir:          dir,
		StandaloneHostID: "host-ts-repair",
	})
	if err != nil {
		t.Fatalf("NewRuntime: %v", err)
	}

	mainMsgs, err := rt.LocalClient().ListMessages(ctx, conv.ID, "")
	if err != nil || len(mainMsgs) != 4 {
		t.Fatalf("expected 4 main messages (no deletions), got %d err=%v", len(mainMsgs), err)
	}
	// Verify exact Seq preservation and updated vs untouched timestamps.
	if mainMsgs[0].ID != root1.ID || mainMsgs[0].Seq != root1.Seq || !mainMsgs[0].CreatedAt.Equal(wantRoot1TS) {
		t.Fatalf("root1 mismatch: got id=%s seq=%d ts=%s, want id=%s seq=%d ts=%s",
			mainMsgs[0].ID, mainMsgs[0].Seq, mainMsgs[0].CreatedAt, root1.ID, root1.Seq, wantRoot1TS)
	}
	if mainMsgs[1].ID != root2.ID || mainMsgs[1].Seq != root2.Seq || !mainMsgs[1].CreatedAt.Equal(wantRoot2TS) {
		t.Fatalf("root2 mismatch: got id=%s seq=%d ts=%s, want id=%s seq=%d ts=%s",
			mainMsgs[1].ID, mainMsgs[1].Seq, mainMsgs[1].CreatedAt, root2.ID, root2.Seq, wantRoot2TS)
	}
	if mainMsgs[2].ID != liveSlack.ID || mainMsgs[2].Seq != liveSlack.Seq || !mainMsgs[2].CreatedAt.Equal(liveSlack.CreatedAt) {
		t.Fatalf("live slack message should be untouched: got %s, want %s", mainMsgs[2].CreatedAt, liveSlack.CreatedAt)
	}
	if mainMsgs[3].ID != localMsg.ID || mainMsgs[3].Seq != localMsg.Seq || !mainMsgs[3].CreatedAt.Equal(localMsg.CreatedAt) {
		t.Fatalf("non-slack local message should be untouched: got %s, want %s", mainMsgs[3].CreatedAt, localMsg.CreatedAt)
	}
	for i := 1; i < len(mainMsgs); i++ {
		if mainMsgs[i].Seq <= mainMsgs[i-1].Seq {
			t.Fatalf("sequence order broken at %d: %d <= %d", i, mainMsgs[i].Seq, mainMsgs[i-1].Seq)
		}
	}

	threadMsgs, err := rt.LocalClient().ListMessages(ctx, conv.ID, root1.ID)
	if err != nil || len(threadMsgs) != 2 {
		t.Fatalf("expected root + 1 thread reply, got %d err=%v", len(threadMsgs), err)
	}
	if threadMsgs[1].ID != reply1.ID || threadMsgs[1].Seq != reply1.Seq || !threadMsgs[1].CreatedAt.Equal(wantReply1TS) {
		t.Fatalf("thread reply mismatch: got seq=%d ts=%s, want seq=%d ts=%s",
			threadMsgs[1].Seq, threadMsgs[1].CreatedAt, reply1.Seq, wantReply1TS)
	}

	// Second call on same runtime is a recorded no-op.
	rep2, err := rt.RepairSlackBackfillTimestamps(ctx)
	if err != nil || !rep2.Skipped || rep2.MessagesUpdated != 0 {
		t.Fatalf("expected second repair run to be skipped no-op, got rep=%+v err=%v", rep2, err)
	}

	// Insert another synthetic slk-history-* row with current time, close and reopen Runtime:
	// because the one-time marker is persisted in im-v2-state.db, restart must be a no-op!
	laterMsg, err := rt.LocalClient().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    "slk-history-C_LEGACY-1700000050.000000",
		Actor:          owner,
		ConversationID: conv.ID,
		Body:           "inserted after one-time repair",
	})
	if err != nil {
		t.Fatalf("SendMessage laterMsg: %v", err)
	}
	if err := rt.Close(ctx); err != nil {
		t.Fatalf("rt.Close: %v", err)
	}

	rt2, err := NewRuntime(ctx, Options{
		DataDir:          dir,
		StandaloneHostID: "host-ts-repair",
	})
	if err != nil {
		t.Fatalf("NewRuntime reopen: %v", err)
	}
	defer rt2.Close(ctx)

	repReopen, err := rt2.RepairSlackBackfillTimestamps(ctx)
	if err != nil || !repReopen.Skipped || repReopen.MessagesUpdated != 0 {
		t.Fatalf("expected reopened runtime repair to be skipped no-op, got rep=%+v err=%v", repReopen, err)
	}
	gotLater, err := rt2.LocalClient().GetMessage(ctx, conv.ID, laterMsg.ID)
	if err != nil {
		t.Fatalf("GetMessage laterMsg: %v", err)
	}
	if !gotLater.CreatedAt.Equal(laterMsg.CreatedAt) {
		t.Fatalf("marker failed to stop second run on restart: got %s, want %s", gotLater.CreatedAt, laterMsg.CreatedAt)
	}
}

func TestRepairSlackBackfillTimestampsDirectIdempotency(t *testing.T) {
	ctx := context.Background()
	st, err := v2sqlite.Open(filepath.Join(t.TempDir(), "direct.db"))
	if err != nil {
		t.Fatalf("v2sqlite.Open: %v", err)
	}
	defer st.Close()

	coreSvc := core.New(st, nil, nil)
	client := sdk.NewLocal(coreSvc, sdk.LocalOptions{CompanyID: DefaultLocalCompanyID, LocalHostID: "h1"})
	owner := contract.Actor{Kind: contract.Human, ID: DefaultLocalOwnerID, HostID: "h1"}
	conv, err := client.CreateConversation(ctx, contract.CreateConversationCmd{
		OpID: "c1", Actor: owner, CompanyID: DefaultLocalCompanyID, Kind: contract.Channel, Name: "ch",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	if _, err := client.SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID: "slk-history-C1-1700000100.500000", Actor: owner, ConversationID: conv.ID, Body: "old",
	}); err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	if _, err := client.SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID: "not-slack", Actor: owner, ConversationID: conv.ID, Body: "local",
	}); err != nil {
		t.Fatalf("SendMessage non-slack: %v", err)
	}

	rep1, err := RepairSlackBackfillTimestamps(ctx, st, DefaultLocalCompanyID)
	if err != nil || rep1.MessagesUpdated != 1 || rep1.MessagesScanned != 2 {
		t.Fatalf("first direct repair: rep=%+v err=%v", rep1, err)
	}
	rep2, err := RepairSlackBackfillTimestamps(ctx, st, DefaultLocalCompanyID)
	if err != nil || rep2.MessagesUpdated != 0 || rep2.MessagesScanned != 2 {
		t.Fatalf("second direct repair should be no-op: rep=%+v err=%v", rep2, err)
	}
}

func TestDeletedLocalBotHistoricalMessagesFriendlyLabel(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	defer db.Close()

	paEng, err := pa.NewEngine(pa.EngineOptions{DB: db, DataDir: dir})
	if err != nil {
		t.Fatalf("pa.NewEngine: %v", err)
	}
	namedDeletedBot, err := paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID:   "alpha-uuid-1234",
		Name: "Alpha Helper",
	})
	if err != nil {
		t.Fatalf("CreateBot alpha: %v", err)
	}
	activeBot, err := paEng.CreateBot(ctx, pa.CreateBotRequest{
		ID:   "active-uuid-5678",
		Name: "Active Bot",
	})
	if err != nil {
		t.Fatalf("CreateBot active: %v", err)
	}

	rt, err := NewRuntime(ctx, Options{
		DataDir:          dir,
		StandaloneHostID: "host-deleted-label",
		PAEngine:         paEng,
	})
	if err != nil {
		t.Fatalf("NewRuntime: %v", err)
	}
	rt.RegisterLocalBot(LocalBot{ID: namedDeletedBot.ID, MemberID: "bot_" + namedDeletedBot.ID, DisplayName: namedDeletedBot.Name})
	rt.RegisterLocalBot(LocalBot{ID: activeBot.ID, MemberID: "bot_" + activeBot.ID, DisplayName: activeBot.Name})
	rt.SetSlackDirectory(map[string]RemoteMemberInfo{
		"slack_U_REMOTE": {
			ID:           "slack_U_REMOTE",
			Kind:         im.MemberKindBot,
			Handle:       "remote-ci",
			DisplayName:  "Remote CI",
			HostDeviceID: "slack",
			HostLabel:    "Slack",
		},
	})

	lc := rt.LocalClient()
	owner := rt.LocalOwner()
	conv, err := lc.CreateConversation(ctx, contract.CreateConversationCmd{
		OpID:      "create-hist",
		Actor:     owner,
		CompanyID: rt.LocalCompanyID(),
		Kind:      contract.Channel,
		Name:      "team-room",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}

	deletedNamedActor := contract.Actor{Kind: contract.Bot, ID: "bot_" + namedDeletedBot.ID, HostID: owner.HostID}
	deletedOrphanActor := contract.Actor{Kind: contract.Bot, ID: "bot_orphan-uuid-9999", HostID: owner.HostID}
	activeActor := contract.Actor{Kind: contract.Bot, ID: "bot_" + activeBot.ID, HostID: owner.HostID}
	remoteSlackActor := contract.Actor{Kind: contract.Bot, ID: "slack_U_REMOTE", HostID: "slack"}

	for _, actor := range []contract.Actor{deletedNamedActor, deletedOrphanActor, activeActor, remoteSlackActor} {
		if err := lc.UpsertMember(ctx, contract.UpsertMemberCmd{
			OpID:           "join-" + actor.ID,
			Actor:          owner,
			ConversationID: conv.ID,
			Member:         contract.Member{Actor: actor, HostID: actor.HostID, Role: contract.Participant},
		}); err != nil {
			t.Fatalf("UpsertMember %s: %v", actor.ID, err)
		}
	}

	rootMsg, err := lc.SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID: "m1", Actor: deletedNamedActor, ConversationID: conv.ID, Body: "historic named bot post",
	})
	if err != nil {
		t.Fatalf("SendMessage m1: %v", err)
	}
	if _, err := lc.SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID: "m1-reply", Actor: deletedNamedActor, ConversationID: conv.ID, RootID: rootMsg.ID, Body: "historic thread reply",
	}); err != nil {
		t.Fatalf("SendMessage m1-reply: %v", err)
	}
	if _, err := lc.SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID: "m2", Actor: deletedOrphanActor, ConversationID: conv.ID, Body: "historic orphan bot post",
	}); err != nil {
		t.Fatalf("SendMessage m2: %v", err)
	}
	if _, err := lc.SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID: "m3", Actor: activeActor, ConversationID: conv.ID, Body: "active bot post",
	}); err != nil {
		t.Fatalf("SendMessage m3: %v", err)
	}
	if _, err := lc.SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID: "m4", Actor: remoteSlackActor, ConversationID: conv.ID, Body: "remote slack bot post",
	}); err != nil {
		t.Fatalf("SendMessage m4: %v", err)
	}

	// Delete the named local bot in PA and unregister it, then run RepairLocalDMs
	// so deleted local bot memberships are removed while all historical messages stay.
	if err := paEng.DeleteBot(ctx, namedDeletedBot.ID); err != nil {
		t.Fatalf("DeleteBot: %v", err)
	}
	rt.UnregisterLocalBot(namedDeletedBot.ID)
	if _, err := rt.RepairLocalDMs(ctx); err != nil {
		t.Fatalf("RepairLocalDMs: %v", err)
	}

	checkLabels := func(label string, targetRT *Runtime) {
		t.Helper()
		bridge := targetRT.NewPABridge()
		hist, err := bridge.GetHistory(ctx, conv.ID, "", 50)
		if err != nil {
			t.Fatalf("%s GetHistory: %v", label, err)
		}
		items := hist["items"].([]map[string]any)
		if len(items) != 4 {
			t.Fatalf("%s expected all 4 historical messages preserved, got %d", label, len(items))
		}
		// 1. Soft-deleted local bot shows "<name> (deleted)" and is NOT tagged remote.
		a0 := items[0]["author"].(map[string]any)
		if a0["name"] != "Alpha Helper (deleted)" || a0["remote"] != nil {
			t.Fatalf("%s named deleted bot author: got %+v", label, a0)
		}
		// 2. Orphaned deleted local bot shows "Deleted bot" (never raw bot_<uuid>) and is NOT tagged remote.
		a1 := items[1]["author"].(map[string]any)
		if a1["name"] != "Deleted bot" || a1["remote"] != nil {
			t.Fatalf("%s orphan deleted bot author: got %+v", label, a1)
		}
		// 3. Active local bot keeps its active display name.
		a2 := items[2]["author"].(map[string]any)
		if a2["name"] != "Active Bot" {
			t.Fatalf("%s active bot author: got %+v", label, a2)
		}
		// 4. Remote Slack bot stays remote with its Slack display name.
		a3 := items[3]["author"].(map[string]any)
		if a3["name"] != "Remote CI" || a3["remote"] == nil {
			t.Fatalf("%s remote slack bot author: got %+v", label, a3)
		}

		// Thread root and reply by deleted bot also show "<name> (deleted)".
		thread, err := bridge.GetThread(ctx, conv.ID, rootMsg.ID, "", 50)
		if err != nil {
			t.Fatalf("%s GetThread: %v", label, err)
		}
		rootAuthor := thread["root"].(map[string]any)["author"].(map[string]any)
		if rootAuthor["name"] != "Alpha Helper (deleted)" || rootAuthor["remote"] != nil {
			t.Fatalf("%s thread root deleted bot author: got %+v", label, rootAuthor)
		}
		replies := thread["items"].([]map[string]any)
		if len(replies) != 1 {
			t.Fatalf("%s expected 1 thread reply, got %d", label, len(replies))
		}
		repAuthor := replies[0]["author"].(map[string]any)
		if repAuthor["name"] != "Alpha Helper (deleted)" || repAuthor["remote"] != nil {
			t.Fatalf("%s thread reply deleted bot author: got %+v", label, repAuthor)
		}

		// Search displayNameForMember also returns friendly labels.
		if got := targetRT.displayNameForMember(deletedNamedActor.ID); got != "Alpha Helper (deleted)" {
			t.Fatalf("%s displayNameForMember named deleted: got %q", label, got)
		}
		if got := targetRT.displayNameForMember(deletedOrphanActor.ID); got != "Deleted bot" {
			t.Fatalf("%s displayNameForMember orphan deleted: got %q", label, got)
		}
		if got := targetRT.displayNameForMember(remoteSlackActor.ID); got != "Remote CI" {
			t.Fatalf("%s displayNameForMember remote slack: got %q", label, got)
		}
	}

	checkLabels("warm", rt)

	// Reopen a cold runtime (empty in-memory deletedBotNames cache) to verify
	// soft-deleted pa_bots lookup still resolves "<name> (deleted)" after restart.
	if err := rt.Close(ctx); err != nil {
		t.Fatalf("rt.Close: %v", err)
	}
	rtCold, err := NewRuntime(ctx, Options{
		DataDir:          dir,
		StandaloneHostID: "host-deleted-label",
		PAEngine:         paEng,
	})
	if err != nil {
		t.Fatalf("NewRuntime cold: %v", err)
	}
	defer rtCold.Close(ctx)
	rtCold.RegisterLocalBot(LocalBot{ID: activeBot.ID, MemberID: "bot_" + activeBot.ID, DisplayName: activeBot.Name})
	rtCold.SetSlackDirectory(map[string]RemoteMemberInfo{
		"slack_U_REMOTE": {
			ID:           "slack_U_REMOTE",
			Kind:         im.MemberKindBot,
			Handle:       "remote-ci",
			DisplayName:  "Remote CI",
			HostDeviceID: "slack",
			HostLabel:    "Slack",
		},
	})
	checkLabels("cold-restart", rtCold)
}
