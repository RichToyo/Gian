package im_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

func TestUnreadAndThreadCursorsAcrossEnrollAndUnenroll(t *testing.T) {
	ctx := context.Background()
	var enrollSeq atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			n := enrollSeq.Add(1)
			mid := "mem_self_u1"
			if n == 2 {
				mid = "mem_self_u2"
			}
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_u",
				MemberID: mid,
				Member:   im.WireMember{ID: mid, Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "owner", DisplayName: "Owner"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/bots":
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"bot": im.WireMember{ID: "mem_bot_remote_u", Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "ubot", DisplayName: "U Bot"},
			})
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/v1/bots/"):
			writeTestJSON(w, http.StatusOK, map[string]any{"status": "offboarded"})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations/dm":
			now := im.NowTimestamp()
			writeTestJSON(w, http.StatusCreated, im.WireDMResponse{
				Conversation: im.WireConversation{
					ID:                "conv_remote_dm_u",
					Kind:              im.ConversationKindDM,
					CreatedByMemberID: "mem_self_u1",
					MemberIDs:         []string{"mem_self_u1", "mem_bot_remote_u"},
					CreatedAt:         now,
					UpdatedAt:         now,
				},
				Created: true,
			})
		default:
			writeTestJSON(w, http.StatusOK, map[string]any{
				"events":        []any{},
				"members":       []any{},
				"conversations": []any{},
				"has_more":      false,
				"next_seq":      0,
				"latest_seq":    0,
			})
		}
	}))
	defer srv.Close()

	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	svc, err := im.NewService(ctx, im.ServiceOptions{Store: store, KeyStore: im.NewMemoryKeyStore()})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	bot, err := svc.RegisterLocalBot(ctx, "u-bot", "ubot", "U Bot")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	dm, err := svc.OpenDM(ctx, bot.ID)
	if err != nil {
		t.Fatalf("OpenDM: %v", err)
	}

	// 1. Local phase: owner sends root, bot replies top-level twice and replies in thread once.
	ownerRoot, err := svc.SendMessage(ctx, dm.ID, im.SendInput{Body: "owner root"})
	if err != nil {
		t.Fatalf("owner root: %v", err)
	}
	botMsg1, err := svc.SendMessage(ctx, dm.ID, im.SendInput{Body: "bot one", AsBotID: &bot.ID})
	if err != nil {
		t.Fatalf("botMsg1: %v", err)
	}
	botMsg2, err := svc.SendMessage(ctx, dm.ID, im.SendInput{Body: "bot two", AsBotID: &bot.ID})
	if err != nil {
		t.Fatalf("botMsg2: %v", err)
	}
	rootID := ownerRoot.Message.ID
	if _, err := svc.SendMessage(ctx, dm.ID, im.SendInput{Body: "bot thread reply 1", AsBotID: &bot.ID, RootID: &rootID}); err != nil {
		t.Fatalf("bot thread reply 1: %v", err)
	}

	// Mark read through botMsg1 (leaving botMsg2 unread = 1) and ack the thread (root + 1 reply = seq 2).
	if _, err := svc.MarkRead(ctx, dm.ID, botMsg1.Message.ID); err != nil {
		t.Fatalf("MarkRead local: %v", err)
	}
	if err := svc.AckChannel(ctx, dm.ID, rootID, 2); err != nil {
		t.Fatalf("AckChannel local: %v", err)
	}

	att, err := svc.ChannelAttention(ctx, dm.ID, "")
	if err != nil {
		t.Fatalf("ChannelAttention local: %v", err)
	}
	if att.Unread != 1 || att.UnreadThreads[rootID] {
		t.Fatalf("local attention = %+v, want Unread=1 and thread read", att)
	}

	// 2. Enroll as mem_self_u1: existing mem_local_owner cursors must be respected immediately.
	if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "code1", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll 1: %v", err)
	}
	att, err = svc.ChannelAttention(ctx, dm.ID, "")
	if err != nil {
		t.Fatalf("ChannelAttention post-enroll: %v", err)
	}
	if att.Unread != 1 || att.UnreadThreads[rootID] || att.LastID != botMsg1.Message.ID {
		t.Fatalf("post-enroll attention = %+v, want Unread=1 LastID=%s thread read", att, botMsg1.Message.ID)
	}
	threadAtt, err := svc.ChannelAttention(ctx, dm.ID, rootID)
	if err != nil {
		t.Fatalf("ChannelAttention thread post-enroll: %v", err)
	}
	if threadAtt.LastID == "" {
		t.Fatalf("expected post-enroll thread LastID preserved from mem_local_owner, got empty")
	}

	// A delayed ack for an older message (ownerRoot) must not regress mem_local_owner's cursor.
	rcOlder, err := svc.MarkRead(ctx, dm.ID, ownerRoot.Message.ID)
	if err != nil {
		t.Fatalf("MarkRead older: %v", err)
	}
	if rcOlder.ReadCursor.LastReadMessageID == nil || *rcOlder.ReadCursor.LastReadMessageID != botMsg1.Message.ID {
		t.Fatalf("delayed MarkRead regressed cursor: got %+v want %s", rcOlder.ReadCursor.LastReadMessageID, botMsg1.Message.ID)
	}

	// Even if a stale selfMemberID cursor is inserted manually (simulating stale remote sync),
	// ChannelAttention and ListConversationsForMembers must pick the newer mem_local_owner cursor.
	if _, err := db.Writer().ExecContext(ctx,
		`INSERT OR REPLACE INTO im_read_cursors (conversation_id, member_id, last_read_message_id, last_read_at, updated_at) VALUES (?, 'mem_self_u1', ?, '2026-12-17T12:00:00Z', '2026-12-17T12:00:00Z')`,
		dm.ID, ownerRoot.Message.ID,
	); err != nil {
		t.Fatalf("insert stale cursor: %v", err)
	}
	att, err = svc.ChannelAttention(ctx, dm.ID, "")
	if err != nil || att.Unread != 1 || att.LastID != botMsg1.Message.ID {
		t.Fatalf("stale self cursor leaked: att=%+v err=%v", att, err)
	}
	listRes, err := store.ListConversationsForMembers(ctx, []string{"mem_self_u1", "mem_local_owner"}, "mem_self_u1", "", im.Page{})
	if err != nil || len(listRes.Conversations) != 1 || listRes.Conversations[0].ReadCursor == nil || *listRes.Conversations[0].ReadCursor.LastReadMessageID != botMsg1.Message.ID {
		t.Fatalf("ListConversationsForMembers did not pick newest cursor: %+v err=%v", listRes.Conversations, err)
	}

	// Upgrade DM to synced (preserve_on_unenroll = 1), receive a new bot reply in thread,
	// mark both DM and thread read while enrolled, and send owner messages as mem_self_u1.
	if _, err := svc.PublishBots(ctx, []string{"u-bot"}, true); err != nil {
		t.Fatalf("PublishBots: %v", err)
	}
	if _, err := svc.EnableBotDMSync(ctx, "u-bot", true); err != nil {
		t.Fatalf("EnableBotDMSync: %v", err)
	}
	if _, err := svc.SendMessage(ctx, dm.ID, im.SendInput{Body: "bot thread reply 2", AsBotID: &bot.ID, RootID: &rootID}); err != nil {
		t.Fatalf("bot thread reply 2: %v", err)
	}
	att, err = svc.ChannelAttention(ctx, dm.ID, "")
	if err != nil || !att.UnreadThreads[rootID] {
		t.Fatalf("expected thread unread after bot thread reply 2: att=%+v err=%v", att, err)
	}
	if _, err := svc.MarkRead(ctx, dm.ID, botMsg2.Message.ID); err != nil {
		t.Fatalf("MarkRead enrolled: %v", err)
	}
	if err := svc.AckChannel(ctx, dm.ID, rootID, 3); err != nil {
		t.Fatalf("AckChannel enrolled: %v", err)
	}
	// Owner sends top-level message and thread reply while enrolled (sender_member_id = mem_self_u1).
	if _, err := svc.SendMessage(ctx, dm.ID, im.SendInput{Body: "owner enrolled msg"}); err != nil {
		t.Fatalf("owner enrolled msg: %v", err)
	}
	// The list of followed threads below puts the latest activity first and counts in
	// milliseconds, so the reply has to come at least one later than the message above.
	time.Sleep(2 * time.Millisecond)
	if _, err := svc.SendMessage(ctx, dm.ID, im.SendInput{Body: "owner enrolled reply", RootID: &rootID}); err != nil {
		t.Fatalf("owner enrolled reply: %v", err)
	}
	att, err = svc.ChannelAttention(ctx, dm.ID, "")
	if err != nil || att.Unread != 0 || att.UnreadThreads[rootID] {
		t.Fatalf("enrolled attention after read + owner msgs = %+v err=%v, want Unread=0 and thread read", att, err)
	}

	// Simulate an im_read_cursors row that only exists on mem_self_u1 (e.g. without mirror)
	// before unenroll so PurgeCompanyData must migrate it into mem_local_owner before cascade.
	if _, err := db.Writer().ExecContext(ctx, `DELETE FROM im_read_cursors WHERE conversation_id = ? AND member_id = 'mem_local_owner'`, dm.ID); err != nil {
		t.Fatalf("delete local cursor: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `DELETE FROM im_thread_reads WHERE root_id = ? AND member_id = 'mem_local_owner'`, rootID); err != nil {
		t.Fatalf("delete local thread read: %v", err)
	}

	// 3. Unenroll: cursors and owner-authored messages must survive with 0 unread.
	if _, err := svc.Unenroll(ctx, true); err != nil {
		t.Fatalf("Unenroll: %v", err)
	}
	att, err = svc.ChannelAttention(ctx, dm.ID, "")
	if err != nil {
		t.Fatalf("ChannelAttention post-unenroll: %v", err)
	}
	if att.Unread != 0 || att.UnreadThreads[rootID] || att.LastID != botMsg2.Message.ID {
		t.Fatalf("post-unenroll attention = %+v, want Unread=0 LastID=%s thread read", att, botMsg2.Message.ID)
	}

	// 4. Re-enroll as a new member ID (mem_self_u2): still 0 unread and thread read.
	if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "code2", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll 2: %v", err)
	}
	att, err = svc.ChannelAttention(ctx, dm.ID, "")
	if err != nil {
		t.Fatalf("ChannelAttention post-reenroll: %v", err)
	}
	if att.Unread != 0 || att.UnreadThreads[rootID] || att.LastID != botMsg2.Message.ID {
		t.Fatalf("post-reenroll attention = %+v, want Unread=0 LastID=%s thread read", att, botMsg2.Message.ID)
	}

	// Followed threads must include both owner-started roots with none marked unread,
	// the one with the later reply first.
	threads, err := svc.ListFollowedThreads(ctx)
	if err != nil || len(threads) != 2 || threads[0].Root.ID != rootID {
		t.Fatalf("ListFollowedThreads post-reenroll = %+v err=%v", threads, err)
	}
	for _, tr := range threads {
		if att.UnreadThreads[tr.Root.ID] {
			t.Fatalf("expected followed thread %s to remain read after re-enroll", tr.Root.ID)
		}
	}
}
