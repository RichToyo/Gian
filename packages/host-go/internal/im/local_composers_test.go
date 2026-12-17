package im_test

import (
	"context"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

func TestStoreGetLocalComposersAndMirrorPersistence(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("new store: %v", err)
	}

	owner := im.Member{
		ID:          "owner-local",
		Kind:        im.MemberKindHuman,
		Handle:      "owner",
		DisplayName: "Owner",
		IsLocal:     true,
		Locality:    "local",
		Status:      im.MemberStatusActive,
	}
	if err := store.UpsertMember(ctx, owner); err != nil {
		t.Fatalf("upsert owner: %v", err)
	}
	convName := "Attachments"
	conv := im.Conversation{
		ID:        "conv-composer-test",
		Kind:      im.ConversationKindChannel,
		Name:      &convName,
		MemberIDs: []string{owner.ID},
		SyncState: im.SyncStateLocalOnly,
	}
	if err := store.UpsertConversation(ctx, conv, owner.ID); err != nil {
		t.Fatalf("upsert conversation: %v", err)
	}

	rootPayload := []byte(`{"items":[{"type":"localImage","path":"/tmp/a.png","name":"a.png"}]}`)
	rootRes, err := store.CommitMessageBatch(ctx, im.MessageBatchCommit{
		LocalComposer: rootPayload,
		Primary: im.Message{
			ID:             "msg-root-1",
			ConversationID: conv.ID,
			SenderMemberID: owner.ID,
			ClientMsgID:    "cmsg-root-1",
			Body:           "a.png",
			CreatedAt:      "2026-12-16T09:00:00Z",
			SyncState:      im.SyncStateLocalOnly,
		},
		IsHumanSender: true,
	})
	if err != nil {
		t.Fatalf("commit root: %v", err)
	}

	rootID := rootRes.Primary.ID
	replyPayload := []byte(`{"items":[{"type":"localImage","path":"/tmp/b.png","name":"b.png"}]}`)
	mirror := &im.Message{
		ID:             "msg-mirror-1",
		ConversationID: conv.ID,
		SenderMemberID: owner.ID,
		ClientMsgID:    "cmsg-mirror-1",
		Body:           "b.png",
		CreatedAt:      "2026-12-16T09:00:01Z",
		SyncState:      im.SyncStateLocalOnly,
	}
	if _, err := store.CommitMessageBatch(ctx, im.MessageBatchCommit{
		LocalComposer: replyPayload,
		Primary: im.Message{
			ID:             "msg-reply-1",
			ConversationID: conv.ID,
			SenderMemberID: owner.ID,
			RootID:         &rootID,
			ClientMsgID:    "cmsg-reply-1",
			Body:           "b.png",
			CreatedAt:      "2026-12-16T09:00:01Z",
			SyncState:      im.SyncStateLocalOnly,
		},
		Mirror:        mirror,
		IsHumanSender: true,
	}); err != nil {
		t.Fatalf("commit reply+mirror: %v", err)
	}

	// Empty lookup returns empty map without error.
	empty, err := store.GetLocalComposers(ctx, nil)
	if err != nil || len(empty) != 0 {
		t.Fatalf("empty lookup: map=%v err=%v", empty, err)
	}

	got, err := store.GetLocalComposers(ctx, []string{"msg-root-1", "msg-reply-1", "msg-mirror-1", "msg-missing", "msg-root-1", ""})
	if err != nil {
		t.Fatalf("get local composers: %v", err)
	}
	if len(got) != 3 {
		t.Fatalf("expected 3 composers, got %d: %v", len(got), got)
	}
	if string(got["msg-root-1"]) != string(rootPayload) {
		t.Fatalf("root composer mismatch: %s", string(got["msg-root-1"]))
	}
	if string(got["msg-reply-1"]) != string(replyPayload) {
		t.Fatalf("reply composer mismatch: %s", string(got["msg-reply-1"]))
	}
	if string(got["msg-mirror-1"]) != string(replyPayload) {
		t.Fatalf("mirror composer mismatch: %s", string(got["msg-mirror-1"]))
	}
}
