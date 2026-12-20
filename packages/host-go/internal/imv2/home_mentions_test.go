package imv2

import (
	"context"
	"net/http"
	"testing"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-IM/pkg/contract"
)

func TestHasPlainTextMention(t *testing.T) {
	positives := []string{
		"@toyo please check",
		"Hey @toyo, can you review this?",
		"Ping (@TOYO) right now",
		"Line 1\n@toyo: done",
		"Email test@toyo.dev and also ping @toyo please",
		"Check `code` then @toyo",
		"```go\n// @toyo\n```\nNow ping @toyo",
	}
	for _, body := range positives {
		if !hasPlainTextMention(body, "toyo") {
			t.Errorf("expected hasPlainTextMention(%q, %q) == true", body, "toyo")
		}
	}

	negatives := []string{
		"",
		"Owner (`@toyo`)",
		"Inline ``@toyo`` code",
		"```\n@toyo\n```",
		"```md\nOwner @toyo\n```",
		"~~~\n@toyo\n~~~",
		"test@toyo.dev",
		"foo@toyo",
		"@toyo_bot please check",
		"@toyo-dev please check",
		"@toyo2 please check",
		"just normal text without handle",
	}
	for _, body := range negatives {
		if hasPlainTextMention(body, "toyo") {
			t.Errorf("expected hasPlainTextMention(%q, %q) == false", body, "toyo")
		}
	}
}

func findMentionItem(items []im.HomeItem, msgID string) (im.HomeItem, bool) {
	wantID := "mention-" + msgID
	for _, it := range items {
		if it.Kind == im.HomeKindMention && it.ID == wantID {
			return it, true
		}
	}
	return im.HomeItem{}, false
}

func TestHomeMentionsRespectReadCursorsAndCodeSpans(t *testing.T) {
	ctx := context.Background()
	evBus := bus.New()
	changedCh, unsub := evBus.Subscribe("im:changed", 128)
	defer unsub()

	rt, err := NewRuntime(ctx, Options{
		DataDir:     t.TempDir(),
		LocalHostID: "mac-mentions-test",
		Bus:         evBus,
	})
	if err != nil {
		t.Fatalf("NewRuntime: %v", err)
	}
	rt.Start(ctx)
	defer func() { _ = rt.Close(ctx) }()

	rt.mu.Lock()
	rt.handle = "toyo"
	rt.mu.Unlock()

	rt.RegisterLocalBot(LocalBot{
		ID:          "helper",
		MemberID:    "bot_helper",
		Handle:      "helper",
		DisplayName: "Helper Bot",
	})
	botActor := contract.Actor{Kind: contract.Bot, ID: "bot_helper", HostID: "mac-mentions-test"}
	ownerActor := rt.Owner()
	bridge := rt.NewPABridge()

	conv, err := rt.Client().CreateConversation(ctx, contract.CreateConversationCmd{
		OpID:      uuid.NewString(),
		Actor:     ownerActor,
		CompanyID: rt.CompanyID(),
		Kind:      contract.Channel,
		Name:      "ops-mentions-test",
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
			HostID: "mac-mentions-test",
		},
	}); err != nil {
		t.Fatalf("UpsertMember bot: %v", err)
	}
	rt.markHostJoined(ctx, conv.ID)

	// False-positive candidates: inline code, fenced code block, and email.
	inlineCodeMsg, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          botActor,
		ConversationID: conv.ID,
		Body:           "Owner (`@toyo`) requested a check",
	})
	if err != nil {
		t.Fatalf("SendMessage inlineCodeMsg: %v", err)
	}
	fencedCodeMsg, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          botActor,
		ConversationID: conv.ID,
		Body:           "Example:\n```\n@toyo run build\n```\n",
	})
	if err != nil {
		t.Fatalf("SendMessage fencedCodeMsg: %v", err)
	}
	emailMsg, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          botActor,
		ConversationID: conv.ID,
		Body:           "Contact test@toyo.dev for details",
	})
	if err != nil {
		t.Fatalf("SendMessage emailMsg: %v", err)
	}

	// True positives: plain-text @toyo mention and explicit m.Mentions containing owner.
	plainMentionMsg, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          botActor,
		ConversationID: conv.ID,
		Body:           "@toyo please check the build logs",
	})
	if err != nil {
		t.Fatalf("SendMessage plainMentionMsg: %v", err)
	}
	explicitMentionMsg, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          botActor,
		ConversationID: conv.ID,
		Body:           "Needs your eyes on this PR",
		Mentions:       []contract.Actor{ownerActor},
	})
	if err != nil {
		t.Fatalf("SendMessage explicitMentionMsg: %v", err)
	}

	// Thread-only reply mentioning @toyo under plainMentionMsg.
	threadReplyMention, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          botActor,
		ConversationID: conv.ID,
		RootID:         plainMentionMsg.ID,
		Body:           "Thread update for @toyo",
	})
	if err != nil {
		t.Fatalf("SendMessage threadReplyMention: %v", err)
	}

	// Verify initial buildHomeItems results.
	items, err := rt.buildHomeItems(ctx)
	if err != nil {
		t.Fatalf("buildHomeItems initial: %v", err)
	}
	for _, nonMention := range []contract.Message{inlineCodeMsg, fencedCodeMsg, emailMsg} {
		if it, found := findMentionItem(items, nonMention.ID); found {
			t.Fatalf("expected non-mention %q NOT to produce HomeItem, got %+v", nonMention.Body, it)
		}
	}
	for _, wantUnread := range []contract.Message{plainMentionMsg, explicitMentionMsg, threadReplyMention} {
		it, found := findMentionItem(items, wantUnread.ID)
		if !found {
			t.Fatalf("expected mention %q (%s) in HomeItems", wantUnread.Body, wantUnread.ID)
		}
		if it.Done {
			t.Fatalf("expected unread mention %s to have Done=false, got true", wantUnread.ID)
		}
	}

	// Main timeline AckRead through explicitMentionMsg.Seq clears main timeline mentions
	// (plainMentionMsg and explicitMentionMsg), emits im:changed(scope="read"),
	// and leaves threadReplyMention unread.
	drainBusEvents(changedCh)
	if _, err := bridge.AckRead(ctx, conv.ID, "1", nil, int(explicitMentionMsg.Seq)); err != nil {
		t.Fatalf("AckRead main timeline: %v", err)
	}
	waitForChangedScope(t, changedCh, "read", conv.ID)

	items, err = rt.buildHomeItems(ctx)
	if err != nil {
		t.Fatalf("buildHomeItems after main AckRead: %v", err)
	}
	for _, wantRead := range []contract.Message{plainMentionMsg, explicitMentionMsg} {
		it, found := findMentionItem(items, wantRead.ID)
		if !found || !it.Done {
			t.Fatalf("expected main mention %s to have Done=true after main AckRead, got found=%v done=%v", wantRead.ID, found, it.Done)
		}
	}
	if it, found := findMentionItem(items, threadReplyMention.ID); !found || it.Done {
		t.Fatalf("expected thread-only mention %s to remain Done=false before thread AckRead, got found=%v done=%v", threadReplyMention.ID, found, it.Done)
	}

	// Thread AckRead through threadReplyMention.Seq clears the thread mention.
	rootID := plainMentionMsg.ID
	drainBusEvents(changedCh)
	if _, err := bridge.AckRead(ctx, conv.ID, "1", &rootID, int(threadReplyMention.Seq)); err != nil {
		t.Fatalf("AckRead thread: %v", err)
	}
	waitForChangedScope(t, changedCh, "message", conv.ID)

	items, err = rt.buildHomeItems(ctx)
	if err != nil {
		t.Fatalf("buildHomeItems after thread AckRead: %v", err)
	}
	if it, found := findMentionItem(items, threadReplyMention.ID); !found || !it.Done {
		t.Fatalf("expected thread mention %s to have Done=true after thread AckRead, got found=%v done=%v", threadReplyMention.ID, found, it.Done)
	}

	// New main timeline mention cleared via HTTP POST /api/im/conversations/{id}/read.
	httpMention, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          botActor,
		ConversationID: conv.ID,
		Body:           "@toyo please sign off",
	})
	if err != nil {
		t.Fatalf("SendMessage httpMention: %v", err)
	}
	rt.upsertCachedMessage(httpMention)
	items, err = rt.buildHomeItems(ctx)
	if err != nil {
		t.Fatalf("buildHomeItems before HTTP read: %v", err)
	}
	if it, found := findMentionItem(items, httpMention.ID); !found || it.Done {
		t.Fatalf("expected new mention %s Done=false before HTTP read, got found=%v done=%v", httpMention.ID, found, it.Done)
	}

	mux := http.NewServeMux()
	rt.RegisterRoutesWithOptions(mux, im.HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: "http://127.0.0.1:8990",
	})
	drainBusEvents(changedCh)
	rec := doAuthTestJSON(t, mux, http.MethodPost, "/api/im/conversations/"+conv.ID+"/read", map[string]any{
		"last_read_message_id": httpMention.ID,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /api/im/conversations/{id}/read status = %d body=%s", rec.Code, rec.Body.String())
	}
	waitForChangedScope(t, changedCh, "read", conv.ID)

	items, err = rt.buildHomeItems(ctx)
	if err != nil {
		t.Fatalf("buildHomeItems after HTTP read: %v", err)
	}
	if it, found := findMentionItem(items, httpMention.ID); !found || !it.Done {
		t.Fatalf("expected mention %s Done=true after HTTP read, got found=%v done=%v", httpMention.ID, found, it.Done)
	}
}
