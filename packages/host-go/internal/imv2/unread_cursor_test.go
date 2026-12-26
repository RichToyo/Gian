package imv2

import (
	"context"
	"errors"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-IM/pkg/sdk"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

func findDirItem(t *testing.T, items []map[string]any, channelID string) map[string]any {
	t.Helper()
	for _, it := range items {
		if id, _ := it["channelId"].(string); id == channelID {
			return it
		}
	}
	t.Fatalf("channel %q not found in directory items (%d items)", channelID, len(items))
	return nil
}

func findHistoryPost(t *testing.T, history map[string]any, entryID string) map[string]any {
	t.Helper()
	items, _ := history["items"].([]map[string]any)
	for _, it := range items {
		if id, _ := it["id"].(string); id == entryID {
			return it
		}
	}
	t.Fatalf("post %q not found in history (%d items)", entryID, len(items))
	return nil
}

func findFollowedThread(t *testing.T, page map[string]any, rootID string) map[string]any {
	t.Helper()
	items, _ := page["items"].([]map[string]any)
	for _, it := range items {
		root, _ := it["root"].(map[string]any)
		if id, _ := root["id"].(string); id == rootID {
			return it
		}
	}
	t.Fatalf("followed thread %q not found (%d items)", rootID, len(items))
	return nil
}

func waitForChangedScope(t *testing.T, ch <-chan bus.Event, wantScope, wantConvID string) im.WSChangedEvent {
	t.Helper()
	deadline := time.After(3 * time.Second)
	for {
		select {
		case ev := <-ch:
			if changed, ok := ev.Payload.(im.WSChangedEvent); ok {
				if changed.Scope == wantScope && (wantConvID == "" || changed.ConversationID == wantConvID) {
					return changed
				}
			}
		case <-deadline:
			t.Fatalf("timed out waiting for im:changed scope=%q convID=%q", wantScope, wantConvID)
		}
	}
}

func drainBusEvents(ch <-chan bus.Event) {
	for {
		select {
		case <-ch:
		default:
			return
		}
	}
}

type blockedMembers struct {
	sdk.Client
	entered chan struct{}
	resume  chan struct{}
	once    sync.Once
}

func (c *blockedMembers) ListMembers(ctx context.Context, id string) ([]contract.Member, error) {
	c.once.Do(func() {
		close(c.entered)
		select {
		case <-c.resume:
		case <-ctx.Done():
		}
	})
	return c.Client.ListMembers(ctx, id)
}

// Release the overlapping members-only request when the directory caller starts
// waiting for its singleflight result, not after an arbitrary sleep.
type directoryWait struct {
	context.Context
	release func()
}

func (c directoryWait) Done() <-chan struct{} {
	c.release()
	return c.Context.Done()
}

func TestFirstDirectoryUnreadAfterRestart(t *testing.T) {
	f := newHistoryFixture(t)
	conv := f.channel("build", "ada")
	read := f.say(conv, "ada", "", "already read", time.Time{})
	if _, err := f.bridge.AckRead(f.ctx, conv, "1", nil, int(read.Seq)); err != nil {
		t.Fatal(err)
	}
	f.say(conv, "ada", "", "one", time.Time{})
	f.say(conv, "ada", read.ID, "thread only", time.Time{})
	f.say(conv, "", "", "mine", time.Time{})
	f.say(conv, "ada", "", "two", time.Time{})
	if err := f.rt.Close(f.ctx); err != nil {
		t.Fatal(err)
	}

	rt := newSearchFixture(t, f.dir).rt
	client := &blockedMembers{Client: rt.LocalClient(), entered: make(chan struct{}), resume: make(chan struct{})}
	rt.client, rt.localClient = client, client
	rt.Start(f.ctx)
	if _, err := rt.ensureConversationsLoaded(f.ctx); err != nil {
		t.Fatal(err)
	}
	release := sync.OnceFunc(func() { close(client.resume) })
	defer release()
	membersDone := make(chan error, 1)
	go func() {
		_, err := rt.warmDirectoryData(f.ctx, false, 0)
		membersDone <- err
	}()
	select {
	case <-client.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("members request did not start")
	}
	bridge := rt.NewPABridge()
	items, err := bridge.ListDirectoryItems(directoryWait{f.ctx, release}, 100)
	if err != nil {
		t.Fatal(err)
	}
	if err := <-membersDone; err != nil {
		t.Fatal(err)
	}
	first := findDirItem(t, items, conv)["unread"]
	items, err = bridge.ListDirectoryItems(f.ctx, 100)
	if err != nil {
		t.Fatal(err)
	}
	if next := findDirItem(t, items, conv)["unread"]; first != 2 || next != 2 {
		t.Fatalf("unread after restart: first %v, next %v; want 2 both times", first, next)
	}
}

func TestUnreadBadgeThreadRepliesAndAckReadImmediateClear(t *testing.T) {
	ctx := context.Background()
	evBus := bus.New()
	changedCh, unsub := evBus.Subscribe("im:changed", 128)
	defer unsub()

	rt, err := NewRuntime(ctx, Options{
		DataDir:     t.TempDir(),
		LocalHostID: "mac-unread-test",
		Bus:         evBus,
	})
	if err != nil {
		t.Fatalf("NewRuntime: %v", err)
	}
	rt.Start(ctx)
	defer func() { _ = rt.Close(ctx) }()

	rt.RegisterLocalBot(LocalBot{
		ID:          "helper",
		MemberID:    "bot_helper",
		Handle:      "helper",
		DisplayName: "Helper Bot",
	})
	botActor := contract.Actor{Kind: contract.Bot, ID: "bot_helper", HostID: "mac-unread-test"}
	ownerActor := rt.Owner()
	bridge := rt.NewPABridge()

	conv, err := rt.Client().CreateConversation(ctx, contract.CreateConversationCmd{
		OpID:      uuid.NewString(),
		Actor:     ownerActor,
		CompanyID: rt.CompanyID(),
		Kind:      contract.Channel,
		Name:      "ops-unread-test",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	if err := rt.Client().UpsertMember(ctx, contract.UpsertMemberCmd{
		OpID:           uuid.NewString(),
		Actor:          ownerActor,
		ConversationID: conv.ID,
		Member: contract.Member{
			Actor:  botActor,
			Role:   contract.Participant,
			HostID: "mac-unread-test",
		},
	}); err != nil {
		t.Fatalf("UpsertMember bot: %v", err)
	}
	rt.markHostJoined(ctx, conv.ID)

	// 1. Bot posts initial top-level root message.
	rootMsg, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          botActor,
		ConversationID: conv.ID,
		Body:           "top-level alert",
	})
	if err != nil {
		t.Fatalf("SendMessage root: %v", err)
	}

	dir, err := bridge.ListDirectoryItems(ctx, 50)
	if err != nil {
		t.Fatalf("ListDirectoryItems initial: %v", err)
	}
	if got := findDirItem(t, dir, conv.ID)["unread"]; got != 1 {
		t.Fatalf("initial unread = %v, want 1", got)
	}

	// Owner reads the main timeline through rootMsg.Seq -> im:changed(scope="read") fires
	// and unread drops to 0 immediately.
	drainBusEvents(changedCh)
	revBefore := rt.Revision()
	if _, err := bridge.AckRead(ctx, conv.ID, "1", nil, int(rootMsg.Seq)); err != nil {
		t.Fatalf("AckRead main timeline: %v", err)
	}
	readEv := waitForChangedScope(t, changedCh, "read", conv.ID)
	if readEv.Revision <= revBefore {
		t.Fatalf("expected revision to advance on AckRead: got %d <= %d", readEv.Revision, revBefore)
	}
	dir, err = bridge.ListDirectoryItems(ctx, 50)
	if err != nil {
		t.Fatalf("ListDirectoryItems after main AckRead: %v", err)
	}
	if got := findDirItem(t, dir, conv.ID)["unread"]; got != 0 {
		t.Fatalf("unread after main AckRead = %v, want 0", got)
	}

	// Follow the thread so ListFollowedThreads tracks it too.
	if err := rt.Client().SetThreadFollow(ctx, contract.SetThreadFollowCmd{
		OpID:           uuid.NewString(),
		Actor:          ownerActor,
		ConversationID: conv.ID,
		RootID:         rootMsg.ID,
		Following:      true,
	}); err != nil {
		t.Fatalf("SetThreadFollow: %v", err)
	}

	// 2. Bot posts two thread-only replies (seq > main cursor, AlsoSend=false).
	rep1, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          botActor,
		ConversationID: conv.ID,
		RootID:         rootMsg.ID,
		Body:           "thread reply 1",
	})
	if err != nil {
		t.Fatalf("SendMessage rep1: %v", err)
	}
	rep2, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          botActor,
		ConversationID: conv.ID,
		RootID:         rootMsg.ID,
		Body:           "thread reply 2",
	})
	if err != nil {
		t.Fatalf("SendMessage rep2: %v", err)
	}
	// Also explicitly simulate WS MessageCreated upsert into cache.
	rt.upsertCachedMessage(rep1)
	rt.upsertCachedMessage(rep2)

	// Main sidebar unread MUST remain 0 (thread replies never count against main timeline cursor).
	dir, err = bridge.ListDirectoryItems(ctx, 50)
	if err != nil {
		t.Fatalf("ListDirectoryItems after thread replies: %v", err)
	}
	if got := findDirItem(t, dir, conv.ID)["unread"]; got != 0 {
		t.Fatalf("unread after thread-only replies = %v, want 0 (sticky badge regression!)", got)
	}

	// Thread itself MUST report hasUnreadReplies == true even though owner has never opened it (NotFound cursor).
	hist, err := bridge.GetHistory(ctx, conv.ID, "", 50)
	if err != nil {
		t.Fatalf("GetHistory with unread thread replies: %v", err)
	}
	postSummary, _ := findHistoryPost(t, hist, rootMsg.ID)["summary"].(map[string]any)
	if hasUnread, _ := postSummary["hasUnreadReplies"].(bool); !hasUnread {
		t.Fatalf("GetHistory post summary hasUnreadReplies = %v, want true", postSummary)
	}
	followed, err := bridge.ListFollowedThreads(ctx)
	if err != nil {
		t.Fatalf("ListFollowedThreads before thread AckRead: %v", err)
	}
	fRoot, _ := findFollowedThread(t, followed, rootMsg.ID)["root"].(map[string]any)
	fSummary, _ := fRoot["summary"].(map[string]any)
	if fSummary["hasUnreadReplies"] != true || fSummary["unreadReplyCount"] != 2 {
		t.Fatalf("followed thread summary before read = %+v, want hasUnreadReplies=true unreadReplyCount=2", fSummary)
	}

	// Owner reads the thread through rep2.Seq -> broadcasts im:changed(scope="message") and clears thread unread immediately.
	drainBusEvents(changedCh)
	rootID := rootMsg.ID
	if _, err := bridge.AckRead(ctx, conv.ID, "1", &rootID, int(rep2.Seq)); err != nil {
		t.Fatalf("AckRead thread: %v", err)
	}
	waitForChangedScope(t, changedCh, "message", conv.ID)

	dir, err = bridge.ListDirectoryItems(ctx, 50)
	if err != nil {
		t.Fatalf("ListDirectoryItems after thread AckRead: %v", err)
	}
	if got := findDirItem(t, dir, conv.ID)["unread"]; got != 0 {
		t.Fatalf("unread after thread AckRead = %v, want 0", got)
	}
	hist, err = bridge.GetHistory(ctx, conv.ID, "", 50)
	if err != nil {
		t.Fatalf("GetHistory after thread AckRead: %v", err)
	}
	postSummary, _ = findHistoryPost(t, hist, rootMsg.ID)["summary"].(map[string]any)
	if hasUnread, _ := postSummary["hasUnreadReplies"].(bool); hasUnread {
		t.Fatalf("GetHistory hasUnreadReplies after thread AckRead = true, want false")
	}
	threadPage, err := bridge.GetThread(ctx, conv.ID, rootMsg.ID, "", 50)
	if err != nil {
		t.Fatalf("GetThread after thread AckRead: %v", err)
	}
	tRoot, _ := threadPage["root"].(map[string]any)
	tSummary, _ := tRoot["summary"].(map[string]any)
	if hasUnread, _ := tSummary["hasUnreadReplies"].(bool); hasUnread {
		t.Fatalf("GetThread hasUnreadReplies after thread AckRead = true, want false")
	}
	followed, err = bridge.ListFollowedThreads(ctx)
	if err != nil {
		t.Fatalf("ListFollowedThreads after thread AckRead: %v", err)
	}
	fRoot, _ = findFollowedThread(t, followed, rootMsg.ID)["root"].(map[string]any)
	fSummary, _ = fRoot["summary"].(map[string]any)
	if fSummary["hasUnreadReplies"] != false || fSummary["unreadReplyCount"] != 0 {
		t.Fatalf("followed thread summary after read = %+v, want hasUnreadReplies=false unreadReplyCount=0", fSummary)
	}

	// 3. New top-level Bot message -> unread == 1; AckRead(nil, seq) broadcasts im:changed(scope="read") and clears to 0 immediately.
	top2, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          botActor,
		ConversationID: conv.ID,
		Body:           "second top-level bot post",
	})
	if err != nil {
		t.Fatalf("SendMessage top2: %v", err)
	}
	rt.upsertCachedMessage(top2)

	dir, err = bridge.ListDirectoryItems(ctx, 50)
	if err != nil {
		t.Fatalf("ListDirectoryItems after top2: %v", err)
	}
	if got := findDirItem(t, dir, conv.ID)["unread"]; got != 1 {
		t.Fatalf("unread after top2 = %v, want 1", got)
	}
	drainBusEvents(changedCh)
	if _, err := bridge.AckRead(ctx, conv.ID, "1", nil, int(top2.Seq)); err != nil {
		t.Fatalf("AckRead top2: %v", err)
	}
	waitForChangedScope(t, changedCh, "read", conv.ID)
	dir, err = bridge.ListDirectoryItems(ctx, 50)
	if err != nil {
		t.Fatalf("ListDirectoryItems after AckRead top2: %v", err)
	}
	if got := findDirItem(t, dir, conv.ID)["unread"]; got != 0 {
		t.Fatalf("unread after AckRead top2 = %v, want 0", got)
	}

	// 4. also_send: true thread reply MUST count in main timeline unread until AckRead(nil, seq).
	alsoSendRep, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          botActor,
		ConversationID: conv.ID,
		RootID:         rootMsg.ID,
		AlsoSend:       true,
		Body:           "important thread update also sent to channel",
	})
	if err != nil {
		t.Fatalf("SendMessage also_send: %v", err)
	}
	rt.upsertCachedMessage(alsoSendRep)

	dir, err = bridge.ListDirectoryItems(ctx, 50)
	if err != nil {
		t.Fatalf("ListDirectoryItems after also_send: %v", err)
	}
	if got := findDirItem(t, dir, conv.ID)["unread"]; got != 1 {
		t.Fatalf("unread after also_send reply = %v, want 1", got)
	}
	if _, err := bridge.AckRead(ctx, conv.ID, "1", nil, int(alsoSendRep.Seq)); err != nil {
		t.Fatalf("AckRead main for also_send: %v", err)
	}
	dir, err = bridge.ListDirectoryItems(ctx, 50)
	if err != nil {
		t.Fatalf("ListDirectoryItems after main AckRead for also_send: %v", err)
	}
	if got := findDirItem(t, dir, conv.ID)["unread"]; got != 0 {
		t.Fatalf("unread after main AckRead for also_send = %v, want 0", got)
	}
	// Clear thread cursor through alsoSendRep too before next step.
	if _, err := bridge.AckRead(ctx, conv.ID, "1", &rootID, int(alsoSendRep.Seq)); err != nil {
		t.Fatalf("AckRead thread for also_send: %v", err)
	}

	// 5. Unread thread reply sets hasUnreadReplies on root & followed threads and clears after AckRead(rootID, seq).
	rep3, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          botActor,
		ConversationID: conv.ID,
		RootID:         rootMsg.ID,
		Body:           "unread follow-up reply",
	})
	if err != nil {
		t.Fatalf("SendMessage rep3: %v", err)
	}
	rt.upsertCachedMessage(rep3)

	dir, err = bridge.ListDirectoryItems(ctx, 50)
	if err != nil {
		t.Fatalf("ListDirectoryItems after rep3: %v", err)
	}
	if got := findDirItem(t, dir, conv.ID)["unread"]; got != 0 {
		t.Fatalf("unread after rep3 = %v, want 0", got)
	}
	hist, err = bridge.GetHistory(ctx, conv.ID, "", 50)
	if err != nil {
		t.Fatalf("GetHistory after rep3: %v", err)
	}
	postSummary, _ = findHistoryPost(t, hist, rootMsg.ID)["summary"].(map[string]any)
	if postSummary["hasUnreadReplies"] != true {
		t.Fatalf("GetHistory hasUnreadReplies after rep3 = %v, want true", postSummary["hasUnreadReplies"])
	}
	followed, err = bridge.ListFollowedThreads(ctx)
	if err != nil {
		t.Fatalf("ListFollowedThreads after rep3: %v", err)
	}
	fRoot, _ = findFollowedThread(t, followed, rootMsg.ID)["root"].(map[string]any)
	fSummary, _ = fRoot["summary"].(map[string]any)
	if fSummary["hasUnreadReplies"] != true || fSummary["unreadReplyCount"] != 1 {
		t.Fatalf("followed thread summary after rep3 = %+v, want hasUnreadReplies=true unreadReplyCount=1", fSummary)
	}
	if _, err := bridge.AckRead(ctx, conv.ID, "1", &rootID, int(rep3.Seq)); err != nil {
		t.Fatalf("AckRead thread rep3: %v", err)
	}
	hist, err = bridge.GetHistory(ctx, conv.ID, "", 50)
	if err != nil {
		t.Fatalf("GetHistory after AckRead rep3: %v", err)
	}
	postSummary, _ = findHistoryPost(t, hist, rootMsg.ID)["summary"].(map[string]any)
	if postSummary["hasUnreadReplies"] != false {
		t.Fatalf("GetHistory hasUnreadReplies after AckRead rep3 = %v, want false", postSummary["hasUnreadReplies"])
	}
	followed, err = bridge.ListFollowedThreads(ctx)
	if err != nil {
		t.Fatalf("ListFollowedThreads after AckRead rep3: %v", err)
	}
	fRoot, _ = findFollowedThread(t, followed, rootMsg.ID)["root"].(map[string]any)
	fSummary, _ = fRoot["summary"].(map[string]any)
	if fSummary["hasUnreadReplies"] != false || fSummary["unreadReplyCount"] != 0 {
		t.Fatalf("followed thread summary after AckRead rep3 = %+v, want hasUnreadReplies=false unreadReplyCount=0", fSummary)
	}

	// 6. Owner's own messages and deleted Bot messages NEVER increment unread or hasUnreadReplies.
	ownerPost, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          ownerActor,
		ConversationID: conv.ID,
		Body:           "owner own top-level post",
	})
	if err != nil {
		t.Fatalf("SendMessage ownerPost: %v", err)
	}
	rt.upsertCachedMessage(ownerPost)
	if _, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          ownerActor,
		ConversationID: conv.ID,
		RootID:         rootMsg.ID,
		Body:           "owner own thread reply",
	}); err != nil {
		t.Fatalf("SendMessage ownerReply: %v", err)
	}

	botDeletedTop, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          botActor,
		ConversationID: conv.ID,
		Body:           "bot ephemeral top-level post",
	})
	if err != nil {
		t.Fatalf("SendMessage botDeletedTop: %v", err)
	}
	rt.upsertCachedMessage(botDeletedTop)
	if err := rt.Client().DeleteMessage(ctx, contract.DeleteMessageCmd{
		OpID:           uuid.NewString(),
		Actor:          botActor,
		ConversationID: conv.ID,
		MessageID:      botDeletedTop.ID,
	}); err != nil {
		t.Fatalf("DeleteMessage botDeletedTop: %v", err)
	}
	deletedTopFetched, err := rt.Client().GetMessage(ctx, conv.ID, botDeletedTop.ID)
	if err != nil {
		t.Fatalf("GetMessage botDeletedTop: %v", err)
	}
	rt.upsertCachedMessage(deletedTopFetched)

	botDeletedRep, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          botActor,
		ConversationID: conv.ID,
		RootID:         rootMsg.ID,
		Body:           "bot ephemeral thread reply",
	})
	if err != nil {
		t.Fatalf("SendMessage botDeletedRep: %v", err)
	}
	if err := rt.Client().DeleteMessage(ctx, contract.DeleteMessageCmd{
		OpID:           uuid.NewString(),
		Actor:          botActor,
		ConversationID: conv.ID,
		MessageID:      botDeletedRep.ID,
	}); err != nil {
		t.Fatalf("DeleteMessage botDeletedRep: %v", err)
	}

	dir, err = bridge.ListDirectoryItems(ctx, 50)
	if err != nil {
		t.Fatalf("ListDirectoryItems after owner & deleted messages: %v", err)
	}
	if got := findDirItem(t, dir, conv.ID)["unread"]; got != 0 {
		t.Fatalf("unread after owner & deleted messages = %v, want 0", got)
	}
	hist, err = bridge.GetHistory(ctx, conv.ID, "", 50)
	if err != nil {
		t.Fatalf("GetHistory after owner & deleted thread replies: %v", err)
	}
	postSummary, _ = findHistoryPost(t, hist, rootMsg.ID)["summary"].(map[string]any)
	if postSummary["hasUnreadReplies"] != false {
		t.Fatalf("GetHistory hasUnreadReplies after owner & deleted thread replies = %v, want false", postSummary["hasUnreadReplies"])
	}
	followed, err = bridge.ListFollowedThreads(ctx)
	if err != nil {
		t.Fatalf("ListFollowedThreads after owner & deleted thread replies: %v", err)
	}
	fRoot, _ = findFollowedThread(t, followed, rootMsg.ID)["root"].(map[string]any)
	fSummary, _ = fRoot["summary"].(map[string]any)
	if fSummary["hasUnreadReplies"] != false || fSummary["unreadReplyCount"] != 0 {
		t.Fatalf("followed thread summary after owner & deleted replies = %+v, want 0", fSummary)
	}
}

func TestHTTPMarkReadAndThreadReadEmitChangedAndUpdateCache(t *testing.T) {
	ctx := context.Background()
	evBus := bus.New()
	changedCh, unsub := evBus.Subscribe("im:changed", 128)
	defer unsub()

	rt, err := NewRuntime(ctx, Options{
		DataDir:     t.TempDir(),
		LocalHostID: "mac-http-read-test",
		Bus:         evBus,
	})
	if err != nil {
		t.Fatalf("NewRuntime: %v", err)
	}
	defer func() { _ = rt.Close(ctx) }()

	rt.RegisterLocalBot(LocalBot{
		ID:          "helper",
		MemberID:    "bot_helper",
		Handle:      "helper",
		DisplayName: "Helper Bot",
	})
	botActor := contract.Actor{Kind: contract.Bot, ID: "bot_helper", HostID: "mac-http-read-test"}
	ownerActor := rt.Owner()
	conv, err := rt.Client().CreateConversation(ctx, contract.CreateConversationCmd{
		OpID:      uuid.NewString(),
		Actor:     ownerActor,
		CompanyID: rt.CompanyID(),
		Kind:      contract.Channel,
		Name:      "http-read-test",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	if err := rt.Client().UpsertMember(ctx, contract.UpsertMemberCmd{
		OpID:           uuid.NewString(),
		Actor:          ownerActor,
		ConversationID: conv.ID,
		Member: contract.Member{
			Actor:  botActor,
			Role:   contract.Participant,
			HostID: "mac-http-read-test",
		},
	}); err != nil {
		t.Fatalf("UpsertMember bot: %v", err)
	}
	rt.markHostJoined(ctx, conv.ID)

	rootMsg, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          botActor,
		ConversationID: conv.ID,
		Body:           "root post",
	})
	if err != nil {
		t.Fatalf("SendMessage root: %v", err)
	}
	repMsg, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          botActor,
		ConversationID: conv.ID,
		RootID:         rootMsg.ID,
		Body:           "thread reply",
	})
	if err != nil {
		t.Fatalf("SendMessage reply: %v", err)
	}

	mux := http.NewServeMux()
	rt.RegisterRoutesWithOptions(mux, im.HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: "http://127.0.0.1:8990",
	})

	// POST /api/im/conversations/{id}/read
	drainBusEvents(changedCh)
	rec := doAuthTestJSON(t, mux, http.MethodPost, "/api/im/conversations/"+conv.ID+"/read", map[string]any{
		"seq": rootMsg.Seq,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /read status=%d body=%s", rec.Code, rec.Body.String())
	}
	waitForChangedScope(t, changedCh, "read", conv.ID)
	cur, ok := rt.cachedReadCursor(conv.ID)
	if !ok || cur.Seq != rootMsg.Seq {
		t.Fatalf("cachedReadCursor = (%+v, %v), want seq=%d", cur, ok, rootMsg.Seq)
	}

	// POST /api/im/conversations/{id}/threads/{rootId}/read
	drainBusEvents(changedCh)
	rec = doAuthTestJSON(t, mux, http.MethodPost, "/api/im/conversations/"+conv.ID+"/threads/"+rootMsg.ID+"/read", map[string]any{
		"seq": repMsg.Seq,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /threads/read status=%d body=%s", rec.Code, rec.Body.String())
	}
	waitForChangedScope(t, changedCh, "message", conv.ID)
	tCur, ok := rt.cachedThreadReadCursor(conv.ID, rootMsg.ID)
	if !ok || tCur.Seq != repMsg.Seq {
		t.Fatalf("cachedThreadReadCursor = (%+v, %v), want seq=%d", tCur, ok, repMsg.Seq)
	}
}

func TestReadCursorCacheMonotonicAndMainTimelineFilter(t *testing.T) {
	ctx := context.Background()
	rt, err := NewRuntime(ctx, Options{
		DataDir:     t.TempDir(),
		LocalHostID: "mac-cache-unit",
	})
	if err != nil {
		t.Fatalf("NewRuntime: %v", err)
	}
	defer func() { _ = rt.Close(ctx) }()

	// Monotonic main read cursor: older non-zero seq must never regress a newer cached cursor.
	rt.cacheReadCursor("conv_1", contract.ReadCursor{ConversationID: "conv_1", MemberID: rt.Owner().ID, Seq: 200})
	rt.cacheReadCursor("conv_1", contract.ReadCursor{ConversationID: "conv_1", MemberID: rt.Owner().ID, Seq: 150})
	rt.cacheReadCursor("conv_1", contract.ReadCursor{ConversationID: "conv_1", MemberID: rt.Owner().ID, Seq: 0})
	cur, ok := rt.cachedReadCursor("conv_1")
	if !ok || cur.Seq != 200 {
		t.Fatalf("main cursor regressed: got (%+v, %v), want Seq=200", cur, ok)
	}

	// Monotonic thread read cursor.
	rt.cacheThreadReadCursor("conv_1", "root_1", contract.ThreadReadCursor{ConversationID: "conv_1", MemberID: rt.Owner().ID, RootID: "root_1", Seq: 217})
	rt.cacheThreadReadCursor("conv_1", "root_1", contract.ThreadReadCursor{ConversationID: "conv_1", MemberID: rt.Owner().ID, RootID: "root_1", Seq: 180})
	tCur, ok := rt.cachedThreadReadCursor("conv_1", "root_1")
	if !ok || tCur.Seq != 217 {
		t.Fatalf("thread cursor regressed: got (%+v, %v), want Seq=217", tCur, ok)
	}

	// cacheMessages and upsertCachedMessage must exclude thread-only replies (RootID != "" && !AlsoSend).
	bot := contract.Actor{Kind: contract.Bot, ID: "bot_1"}
	rt.cacheMessages("conv_1", []contract.Message{
		{ID: "m1", ConversationID: "conv_1", Sender: bot, Seq: 166},
		{ID: "m2", ConversationID: "conv_1", Sender: bot, Seq: 206, RootID: "m1", AlsoSend: false},
		{ID: "m3", ConversationID: "conv_1", Sender: bot, Seq: 211, RootID: "m1", AlsoSend: true},
	})
	rt.upsertCachedMessage(contract.Message{ID: "m4", ConversationID: "conv_1", Sender: bot, Seq: 217, RootID: "m1", AlsoSend: false})
	cached, ok := rt.cachedMessagesIfLoaded("conv_1")
	if !ok {
		t.Fatalf("expected msgCache to be loaded")
	}
	if len(cached) != 2 || cached[0].ID != "m1" || cached[1].ID != "m3" {
		t.Fatalf("unexpected cached main-timeline messages: %+v (want [m1, m3])", cached)
	}
}

type historyProbe struct {
	sdk.Client
	fullEventPage                       bool
	lookupErr                           error
	lookupCtx                           context.Context
	catalog                             []contract.Conversation
	lookups, timelines, threads, events atomic.Int32
}

func (p *historyProbe) GetConversation(ctx context.Context, id string) (contract.Conversation, error) {
	p.lookups.Add(1)
	p.lookupCtx = ctx
	return contract.Conversation{ID: id}, p.lookupErr
}

func (p *historyProbe) ListConversations(context.Context, string) ([]contract.Conversation, error) {
	return p.catalog, nil
}

func (p *historyProbe) ListMessages(ctx context.Context, id, root string) ([]contract.Message, error) {
	if root == "" {
		p.timelines.Add(1)
	} else {
		p.threads.Add(1)
	}
	if p.Client == nil {
		return nil, nil
	}
	return p.Client.ListMessages(ctx, id, root)
}

func (p *historyProbe) ListEvents(ctx context.Context, company string, after int64, limit int) ([]contract.Event, error) {
	p.events.Add(1)
	events, err := p.Client.ListEvents(ctx, company, after, limit)
	if p.fullEventPage {
		// Simulate a page ending before the thread-only reply was sent.
		page := make([]contract.Event, limit)
		copy(page, events[:50])
		return page, nil
	}
	return events, err
}

func TestSplitRouteCache(t *testing.T) {
	ctx := t.Context()
	busy := errors.New("store busy")
	local := &historyProbe{lookupErr: busy}
	remote := &historyProbe{catalog: []contract.Conversation{{ID: "listed"}}}
	rt := &Runtime{mode: ModeRemote, localClient: local}
	client := newSplitClient(rt, local, remote)
	if _, err := client.ListMessages(ctx, "remote", ""); !errors.Is(err, busy) || remote.timelines.Load() != 0 {
		t.Fatalf("unverified route: %v", err)
	}
	local.lookupErr = &contract.Error{Code: contract.NotFound}
	for range 50 {
		if _, err := client.ListMessages(ctx, "remote", ""); err != nil {
			t.Fatal(err)
		}
	}
	if local.lookups.Load() != 2 || local.lookupCtx != ctx || remote.timelines.Load() != 50 {
		t.Fatalf("lookups=%d remote=%d", local.lookups.Load(), remote.timelines.Load())
	}
	if _, err := client.ListConversations(ctx, "company"); err != nil {
		t.Fatal(err)
	}
	if _, err := client.ListMessages(ctx, "listed", ""); err != nil || local.lookups.Load() != 2 {
		t.Fatal("catalog miss")
	}
	rt.markLocalConversation("listed")
	if _, err := client.ListMessages(ctx, "listed", ""); err != nil || local.timelines.Load() != 1 {
		t.Fatal("creation did not replace miss")
	}
	rt.unmarkLocalConversation("listed")
	if _, err := client.ListMessages(ctx, "listed", ""); err != nil || local.lookups.Load() != 3 {
		t.Fatal("delete did not evict route")
	}
	rt.resetRoutesLocked()
	local.lookupErr = nil
	for range 2 {
		if _, err := client.ListMessages(ctx, "remote", ""); err != nil {
			t.Fatal(err)
		}
	}
	if local.lookups.Load() != 4 || local.timelines.Load() != 3 {
		t.Fatal("stale route after reset")
	}
}

func TestHistoryThreadReadBudget(t *testing.T) {
	ctx := t.Context()
	rt, err := NewRuntime(ctx, Options{DataDir: t.TempDir(), LocalHostID: "test-host"})
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Close(ctx)
	probe := &historyProbe{Client: rt.Client()}
	rt.client = probe
	owner := rt.Owner()
	conv, err := probe.CreateConversation(ctx, contract.CreateConversationCmd{
		Actor: owner, OpID: uuid.NewString(), CompanyID: rt.CompanyID(), Kind: contract.Channel, Name: "history",
	})
	if err != nil {
		t.Fatal(err)
	}
	send := func(root string, also bool) string {
		msg, err := probe.SendMessage(ctx, contract.SendMessageCmd{
			Actor: owner, ConversationID: conv.ID, ClientMsgID: uuid.NewString(), Body: "test", RootID: root, AlsoSend: also,
		})
		if err != nil {
			t.Fatal(err)
		}
		return msg.ID
	}
	hidden, shared := send("", false), send("", false)
	for range 48 {
		send("", false)
	}
	bridge := rt.NewPABridge()
	read := func(want int32) map[string]any {
		page, err := bridge.GetHistory(ctx, conv.ID, "", 100)
		if err != nil {
			t.Fatal(err)
		}
		if probe.timelines.Swap(0) != 1 || probe.events.Swap(0) != 1 || probe.threads.Load() != want {
			t.Fatalf("expected one timeline, one event page and %d threads, got %d threads", want, probe.threads.Load())
		}
		probe.threads.Store(0)
		return page
	}
	read(0)
	latest := send(hidden, false)
	send(shared, false)
	reply := send(shared, true)
	page := read(2)
	summary := findHistoryPost(t, page, hidden)["summary"].(map[string]any)
	if summary["replyCount"] != 1 || summary["latestReply"].(map[string]any)["id"] != latest ||
		findHistoryPost(t, page, reply)["rootReplyCount"] != 2 {
		t.Fatalf("missing replies: %v", summary)
	}
	probe.fullEventPage = true
	page = read(50)
	if findHistoryPost(t, page, hidden)["summary"].(map[string]any)["replyCount"] != 1 {
		t.Fatal("a full event page cannot prove the absence of replies")
	}
}
