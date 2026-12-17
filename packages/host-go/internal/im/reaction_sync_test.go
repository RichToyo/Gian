package im_test

import (
	"context"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

func TestCompanyOwnerReactionSyncsAddAndRemove(t *testing.T) {
	ctx := context.Background()
	srv := newMockGianIMServer(t, "ENR-REACTION-SYNC")
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store: store, KeyStore: im.NewMemoryKeyStore(),
		OutboxBaseDelay: 10 * time.Millisecond, OutboxMaxDelay: 40 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	svc.Start(ctx)
	defer svc.Close()
	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL: srv.server.URL, EnrollmentCode: "ENR-REACTION-SYNC", DeviceLabel: "Mac",
	}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	conversation, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "reaction-sync"})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	sent, err := svc.SendMessage(ctx, conversation.ID, im.SendInput{Body: "react remotely", ClientMsgID: "reaction-sync-message"})
	if err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	if _, err := svc.ToggleReaction(ctx, conversation.ID, sent.Message.ID, "🎉", true); err != nil {
		t.Fatalf("ToggleReaction on: %v", err)
	}
	waitUntil(t, 3*time.Second, func() bool {
		srv.mu.Lock()
		defer srv.mu.Unlock()
		for _, reactions := range srv.reactions {
			for _, reaction := range reactions {
				if reaction.Emoji == "🎉" && len(reaction.MemberIDs) == 1 && reaction.MemberIDs[0] == srv.memberID {
					return true
				}
			}
		}
		return false
	})
	local, err := svc.GetReactions(ctx, conversation.ID, sent.Message.ID)
	if err != nil || len(local) != 1 || local[0].Emoji != "🎉" {
		t.Fatalf("local reaction not persisted: reactions=%+v err=%v", local, err)
	}
	if _, err := svc.ToggleReaction(ctx, conversation.ID, sent.Message.ID, "🎉", false); err != nil {
		t.Fatalf("ToggleReaction off: %v", err)
	}
	waitUntil(t, 3*time.Second, func() bool {
		srv.mu.Lock()
		defer srv.mu.Unlock()
		for _, reactions := range srv.reactions {
			for _, reaction := range reactions {
				if reaction.Emoji == "🎉" {
					return false
				}
			}
		}
		return true
	})
	local, err = svc.GetReactions(ctx, conversation.ID, sent.Message.ID)
	if err != nil || len(local) != 0 {
		t.Fatalf("local reaction not removed: reactions=%+v err=%v", local, err)
	}
}
