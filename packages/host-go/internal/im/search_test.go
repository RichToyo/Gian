package im_test

import (
	"context"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

func TestSearchMessagesReturnsConversationMatchesAndThreadRoot(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatal(err)
	}
	for _, member := range []im.Member{
		{ID: "owner-local", Kind: im.MemberKindHuman, DisplayName: "Owner", IsLocal: true, Locality: "local", Status: im.MemberStatusActive},
		{ID: "bot-search", Kind: im.MemberKindBot, DisplayName: "Searcher", IsLocal: true, Locality: "local", Status: im.MemberStatusActive},
	} {
		if err := store.UpsertMember(ctx, member); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO im_conversations (id, kind, name, topic, sync_state) VALUES ('conv-search', 'channel', 'Search', '', 'local_only');
		INSERT INTO im_conversation_members (conversation_id, member_id, role) VALUES
			('conv-search', 'owner-local', 'owner'), ('conv-search', 'bot-search', 'member');
		INSERT INTO im_messages (id, conversation_id, sender_member_id, root_id, client_msg_id, body)
		VALUES ('root-search', 'conv-search', 'owner-local', NULL, 'c1', 'Need the release checklist'),
		       ('reply-search', 'conv-search', 'bot-search', 'root-search', 'c2', 'Release checklist is ready'),
		       ('other-search', 'conv-search', 'bot-search', NULL, 'c3', 'Unrelated')
	`); err != nil {
		t.Fatal(err)
	}
	items, err := store.SearchMessages(ctx, "conv-search", "CHECKLIST")
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 2 || items[0].EntryID != "reply-search" || items[0].SenderID != "bot-search" || items[0].RootID == nil || *items[0].RootID != "root-search" || items[0].Sender != "Searcher" {
		t.Fatalf("unexpected results: %+v", items)
	}
}
