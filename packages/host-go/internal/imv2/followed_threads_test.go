package imv2

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/google/uuid"
)

func TestFollowedThreadsAutoDiscoveryFollowUnfollowAndRead(t *testing.T) {
	ctx := context.Background()
	rt, err := NewRuntime(ctx, Options{
		DataDir:     t.TempDir(),
		LocalHostID: "mac-followed-test",
	})
	if err != nil {
		t.Fatalf("NewRuntime: %v", err)
	}
	defer func() { _ = rt.Close(ctx) }()

	rt.RegisterLocalBot(LocalBot{ID: "bot-alpha", MemberID: "bot_alpha", Handle: "alpha", DisplayName: "Alpha Bot"})
	rt.RegisterLocalBot(LocalBot{ID: "bot-beta", MemberID: "bot_beta", Handle: "beta", DisplayName: "Beta Bot"})
	bridge := rt.NewPABridge()
	snap := rt.snapshot()
	ownerActor := snap.owner
	alphaActor := contract.Actor{Kind: contract.Bot, ID: "bot_alpha", HostID: snap.localHostID}
	betaActor := contract.Actor{Kind: contract.Bot, ID: "bot_beta", HostID: snap.localHostID}

	// Joined conversation.
	conv, err := rt.Client().CreateConversation(ctx, contract.CreateConversationCmd{
		OpID:      uuid.NewString(),
		Actor:     ownerActor,
		CompanyID: snap.companyID,
		Kind:      contract.Channel,
		Name:      "Engineering",
	})
	if err != nil {
		t.Fatalf("CreateConversation joined: %v", err)
	}
	for _, m := range []contract.Member{
		{Actor: alphaActor, Role: contract.Participant, HostID: snap.localHostID},
		{Actor: betaActor, Role: contract.Participant, HostID: snap.localHostID},
	} {
		if err := rt.Client().UpsertMember(ctx, contract.UpsertMemberCmd{
			OpID:           uuid.NewString(),
			Actor:          ownerActor,
			ConversationID: conv.ID,
			Member:         m,
		}); err != nil {
			t.Fatalf("UpsertMember: %v", err)
		}
	}
	rt.markHostJoined(ctx, conv.ID)

	// Unjoined conversation (NOT marked host-joined) must be excluded.
	unjoinedConv, err := rt.Client().CreateConversation(ctx, contract.CreateConversationCmd{
		OpID:      uuid.NewString(),
		Actor:     ownerActor,
		CompanyID: snap.companyID,
		Kind:      contract.Channel,
		Name:      "Remote Unjoined",
	})
	if err != nil {
		t.Fatalf("CreateConversation unjoined: %v", err)
	}
	if err := rt.Client().UpsertMember(ctx, contract.UpsertMemberCmd{
		OpID:           uuid.NewString(),
		Actor:          ownerActor,
		ConversationID: unjoinedConv.ID,
		Member:         contract.Member{Actor: alphaActor, Role: contract.Participant, HostID: snap.localHostID},
	}); err != nil {
		t.Fatalf("UpsertMember unjoined: %v", err)
	}
	unjoinedRoot, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          ownerActor,
		ConversationID: unjoinedConv.ID,
		Body:           "Unjoined root",
	})
	if err != nil {
		t.Fatalf("SendMessage unjoinedRoot: %v", err)
	}
	if _, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          alphaActor,
		ConversationID: unjoinedConv.ID,
		RootID:         unjoinedRoot.ID,
		Body:           "Reply in unjoined conv",
	}); err != nil {
		t.Fatalf("SendMessage unjoinedReply: %v", err)
	}

	// 1. Owner posts root with NO replies -> must NOT appear automatically.
	ownerAloneRoot, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          ownerActor,
		ConversationID: conv.ID,
		Body:           "Standalone owner message with no replies",
	})
	if err != nil {
		t.Fatalf("SendMessage ownerAloneRoot: %v", err)
	}

	// 2. Owner posts root + Bot replies -> appears with replyCount=1, hasUnreadReplies=true, reason=bot_replied_to_owner_post.
	ownerRoot, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          ownerActor,
		ConversationID: conv.ID,
		Body:           "Please review the rollout plan",
	})
	if err != nil {
		t.Fatalf("SendMessage ownerRoot: %v", err)
	}
	time.Sleep(5 * time.Millisecond)
	botReplyToOwner, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          alphaActor,
		ConversationID: conv.ID,
		RootID:         ownerRoot.ID,
		Body:           "Looks good to ship!",
	})
	if err != nil {
		t.Fatalf("SendMessage botReplyToOwner: %v", err)
	}

	// 3. Bot posts root + Owner replies -> appears with reason=replied, unreadReplyCount=0, hasUnreadReplies=false.
	time.Sleep(5 * time.Millisecond)
	botRootOwnerReplied, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          alphaActor,
		ConversationID: conv.ID,
		Body:           "CI pipeline finished",
	})
	if err != nil {
		t.Fatalf("SendMessage botRootOwnerReplied: %v", err)
	}
	time.Sleep(5 * time.Millisecond)
	if _, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          ownerActor,
		ConversationID: conv.ID,
		RootID:         botRootOwnerReplied.ID,
		Body:           "Thanks for the update!",
	}); err != nil {
		t.Fatalf("SendMessage ownerReply: %v", err)
	}

	// 4. Bot posts root + Beta replies mentioning owner -> appears with reason=mentioned, unreadReplyCount=1.
	time.Sleep(5 * time.Millisecond)
	mentionedRoot, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          alphaActor,
		ConversationID: conv.ID,
		Body:           "Need approval on hotfix",
	})
	if err != nil {
		t.Fatalf("SendMessage mentionedRoot: %v", err)
	}
	time.Sleep(5 * time.Millisecond)
	if _, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          betaActor,
		ConversationID: conv.ID,
		RootID:         mentionedRoot.ID,
		Body:           "Looping in owner",
		Mentions:       []contract.Actor{ownerActor},
	}); err != nil {
		t.Fatalf("SendMessage mentionReply: %v", err)
	}

	// 5. Bot posts root + Beta replies WITHOUT owner involvement -> must NOT appear.
	unrelatedRoot, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          alphaActor,
		ConversationID: conv.ID,
		Body:           "Internal bot chatter",
	})
	if err != nil {
		t.Fatalf("SendMessage unrelatedRoot: %v", err)
	}
	if _, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          betaActor,
		ConversationID: conv.ID,
		RootID:         unrelatedRoot.ID,
		Body:           "Acknowledged",
	}); err != nil {
		t.Fatalf("SendMessage unrelatedReply: %v", err)
	}

	// 6. Owner posts root + Bot replies + Bot deletes its only reply -> must NOT appear.
	deletedReplyRoot, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          ownerActor,
		ConversationID: conv.ID,
		Body:           "Root with deleted reply",
	})
	if err != nil {
		t.Fatalf("SendMessage deletedReplyRoot: %v", err)
	}
	ephemeralReply, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          alphaActor,
		ConversationID: conv.ID,
		RootID:         deletedReplyRoot.ID,
		Body:           "Oops wrong thread",
	})
	if err != nil {
		t.Fatalf("SendMessage ephemeralReply: %v", err)
	}
	if err := rt.Client().DeleteMessage(ctx, contract.DeleteMessageCmd{
		OpID:           uuid.NewString(),
		Actor:          alphaActor,
		ConversationID: conv.ID,
		MessageID:      ephemeralReply.ID,
	}); err != nil {
		t.Fatalf("DeleteMessage ephemeralReply: %v", err)
	}

	// Verify ListFollowedThreads returns exactly the 3 participated threads in lastActivityAt descending order.
	page, err := bridge.ListFollowedThreads(ctx)
	if err != nil {
		t.Fatalf("ListFollowedThreads: %v", err)
	}
	items, _ := page["items"].([]map[string]any)
	if len(items) != 3 {
		t.Fatalf("expected 3 followed threads, got %d: %+v", len(items), items)
	}

	gotIDs := make([]string, len(items))
	byID := make(map[string]map[string]any, len(items))
	for i, it := range items {
		rootMap, _ := it["root"].(map[string]any)
		id, _ := rootMap["id"].(string)
		gotIDs[i] = id
		byID[id] = it
	}
	// Newest activity first: mentionedRoot -> botRootOwnerReplied -> ownerRoot.
	if gotIDs[0] != mentionedRoot.ID || gotIDs[1] != botRootOwnerReplied.ID || gotIDs[2] != ownerRoot.ID {
		t.Fatalf("unexpected thread order: got %v, want [%s %s %s]", gotIDs, mentionedRoot.ID, botRootOwnerReplied.ID, ownerRoot.ID)
	}
	for _, excluded := range []string{ownerAloneRoot.ID, unrelatedRoot.ID, unjoinedRoot.ID, deletedReplyRoot.ID} {
		if _, present := byID[excluded]; present {
			t.Fatalf("thread %s must NOT appear in ListFollowedThreads", excluded)
		}
	}

	// Verify GetFollowedThread excludes unjoined conversation.
	if _, err := bridge.GetFollowedThread(ctx, unjoinedRoot.ID); err == nil {
		t.Fatalf("GetFollowedThread must reject root from unjoined conversation")
	}

	// Check ownerRoot projection.
	ownerRow := byID[ownerRoot.ID]
	if ownerRow["followedReason"] != "bot_replied_to_owner_post" {
		t.Fatalf("ownerRoot followedReason = %v, want bot_replied_to_owner_post", ownerRow["followedReason"])
	}
	ownerSummary := ownerRow["root"].(map[string]any)["summary"].(map[string]any)
	if ownerSummary["replyCount"] != 1 || ownerSummary["unreadReplyCount"] != 1 || ownerSummary["hasUnreadReplies"] != true {
		t.Fatalf("ownerRoot summary = %+v, want replyCount=1 unreadReplyCount=1 hasUnreadReplies=true", ownerSummary)
	}

	// Check botRootOwnerReplied projection.
	repliedRow := byID[botRootOwnerReplied.ID]
	if repliedRow["followedReason"] != "replied" {
		t.Fatalf("botRootOwnerReplied followedReason = %v, want replied", repliedRow["followedReason"])
	}
	repliedSummary := repliedRow["root"].(map[string]any)["summary"].(map[string]any)
	if repliedSummary["replyCount"] != 1 || repliedSummary["unreadReplyCount"] != 0 || repliedSummary["hasUnreadReplies"] != false {
		t.Fatalf("botRootOwnerReplied summary = %+v, want replyCount=1 unreadReplyCount=0 hasUnreadReplies=false", repliedSummary)
	}

	// Check mentionedRoot projection.
	mentionedRow := byID[mentionedRoot.ID]
	if mentionedRow["followedReason"] != "mentioned" {
		t.Fatalf("mentionedRoot followedReason = %v, want mentioned", mentionedRow["followedReason"])
	}
	mentionedSummary := mentionedRow["root"].(map[string]any)["summary"].(map[string]any)
	if mentionedSummary["replyCount"] != 1 || mentionedSummary["unreadReplyCount"] != 1 || mentionedSummary["hasUnreadReplies"] != true {
		t.Fatalf("mentionedRoot summary = %+v, want replyCount=1 unreadReplyCount=1 hasUnreadReplies=true", mentionedSummary)
	}

	// 7. AckRead with rootID clears unreadReplyCount and hasUnreadReplies for ownerRoot.
	rootID := ownerRoot.ID
	if _, err := bridge.AckRead(ctx, conv.ID, "1", &rootID, int(botReplyToOwner.Seq)); err != nil {
		t.Fatalf("AckRead ownerRoot: %v", err)
	}
	page, err = bridge.ListFollowedThreads(ctx)
	if err != nil {
		t.Fatalf("ListFollowedThreads after AckRead: %v", err)
	}
	ownerRowAfterRead := findFollowedThread(t, page, ownerRoot.ID)
	ownerSummaryAfterRead := ownerRowAfterRead["root"].(map[string]any)["summary"].(map[string]any)
	if ownerSummaryAfterRead["unreadReplyCount"] != 0 || ownerSummaryAfterRead["hasUnreadReplies"] != false {
		t.Fatalf("ownerRoot summary after AckRead = %+v, want unreadReplyCount=0 hasUnreadReplies=false", ownerSummaryAfterRead)
	}

	// 8. Owner explicitly unfollows ownerRoot via HandleSetFollowedThread(false) -> disappears!
	setFollow := func(rID string, following bool) {
		t.Helper()
		raw, _ := json.Marshal(map[string]any{
			"params": map[string]any{
				"channelId": conv.ID,
				"epoch":     "1",
				"rootId":    rID,
				"following": following,
			},
		})
		req := httptest.NewRequest(http.MethodPut, "/api/pa/followed-threads", bytes.NewReader(raw))
		rec := httptest.NewRecorder()
		bridge.HandleSetFollowedThread(rec, req, nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("HandleSetFollowedThread(%s, %v): %d %s", rID, following, rec.Code, rec.Body.String())
		}
	}

	setFollow(ownerRoot.ID, false)
	page, err = bridge.ListFollowedThreads(ctx)
	if err != nil {
		t.Fatalf("ListFollowedThreads after unfollow: %v", err)
	}
	items, _ = page["items"].([]map[string]any)
	if len(items) != 2 {
		t.Fatalf("expected 2 followed threads after unfollow, got %d", len(items))
	}
	for _, it := range items {
		if it["root"].(map[string]any)["id"] == ownerRoot.ID {
			t.Fatalf("unfollowed thread %s must be hidden", ownerRoot.ID)
		}
	}

	// 9. Calling SetThreadFollow(true) brings ownerRoot back (and also allows explicitly following a 0-reply root).
	setFollow(ownerRoot.ID, true)
	page, err = bridge.ListFollowedThreads(ctx)
	if err != nil {
		t.Fatalf("ListFollowedThreads after re-follow: %v", err)
	}
	refollowed := findFollowedThread(t, page, ownerRoot.ID)
	if refollowed["followedReason"] != "manual" {
		t.Fatalf("re-followed thread followedReason = %v, want manual", refollowed["followedReason"])
	}

	// A private question can target a bot post without any prior owner action.
	roots := map[string]map[string]bool{
		conv.ID:         {unrelatedRoot.ID: true},
		unjoinedConv.ID: {unjoinedRoot.ID: true},
	}
	page, err = bridge.ListFollowedThreadsWithQuestions(ctx, roots)
	if err != nil {
		t.Fatal(err)
	}
	question := findFollowedThread(t, page, unrelatedRoot.ID)
	if question["followedReason"] != "mentioned" || len(page["items"].([]map[string]any)) != 4 {
		t.Fatalf("expected only the joined question thread to be added: %v", page)
	}
	setFollow(unrelatedRoot.ID, false)
	page, err = bridge.ListFollowedThreadsWithQuestions(ctx, roots)
	if err != nil || len(page["items"].([]map[string]any)) != 3 {
		t.Fatalf("explicit unfollow must override auto-follow: %v %v", page, err)
	}
}
