package imv2_test

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"os"
	"path/filepath"
	"testing"

	_ "github.com/mattn/go-sqlite3"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imv2"
)

func sha256File(t *testing.T, path string) [32]byte {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return sha256.Sum256(data)
}

func TestImportFromV1IdempotentAndReadOnly(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	v1Path := filepath.Join(dir, "gian-v1.db")

	db, err := sql.Open("sqlite3", v1Path)
	if err != nil {
		t.Fatalf("open v1 db: %v", err)
	}
	schema := `
		CREATE TABLE im_members (
			id TEXT PRIMARY KEY,
			kind TEXT NOT NULL,
			is_local INTEGER NOT NULL DEFAULT 1
		);
		CREATE TABLE im_conversations (
			id TEXT PRIMARY KEY,
			kind TEXT NOT NULL,
			name TEXT NOT NULL DEFAULT '',
			topic TEXT NOT NULL DEFAULT '',
			created_at TEXT NOT NULL
		);
		CREATE TABLE im_conversation_members (
			conversation_id TEXT NOT NULL,
			member_id TEXT NOT NULL,
			role TEXT NOT NULL DEFAULT 'member',
			PRIMARY KEY (conversation_id, member_id)
		);
		CREATE TABLE im_messages (
			id TEXT PRIMARY KEY,
			conversation_id TEXT NOT NULL,
			sender_member_id TEXT NOT NULL,
			root_id TEXT,
			body TEXT NOT NULL,
			mentions_json TEXT NOT NULL DEFAULT '[]',
			reactions_json TEXT NOT NULL DEFAULT '[]',
			broadcast_reply_id TEXT,
			created_at TEXT NOT NULL
		);
		CREATE TABLE im_read_cursors (
			conversation_id TEXT NOT NULL,
			member_id TEXT NOT NULL,
			last_read_message_id TEXT NOT NULL,
			PRIMARY KEY (conversation_id, member_id)
		);
	`
	if _, err := db.Exec(schema); err != nil {
		t.Fatalf("init v1 schema: %v", err)
	}
	seed := `
		INSERT INTO im_members(id, kind, is_local) VALUES
			('mem_local_owner', 'human', 1),
			('bot_alpha', 'bot', 1);
		INSERT INTO im_conversations(id, kind, name, topic, created_at) VALUES
			('conv_1', 'channel', 'general', 'hello', '2026-01-01T00:00:00.000Z');
		INSERT INTO im_conversation_members(conversation_id, member_id, role) VALUES
			('conv_1', 'mem_local_owner', 'owner'),
			('conv_1', 'bot_alpha', 'member');
		INSERT INTO im_messages(id, conversation_id, sender_member_id, root_id, body, mentions_json, reactions_json, broadcast_reply_id, created_at) VALUES
			('m1', 'conv_1', 'mem_local_owner', NULL, 'first root', '["bot_alpha"]', '[{"emoji":"👍","member_ids":["bot_alpha"]}]', NULL, '2026-01-01T00:01:00.000Z'),
			('m2', 'conv_1', 'bot_alpha', 'm1', 'thread reply broadcast', '[]', '[]', NULL, '2026-01-01T00:02:00.000Z'),
			('m2_mirror', 'conv_1', 'bot_alpha', NULL, 'thread reply broadcast', '[]', '[]', 'm2', '2026-01-01T00:02:00.001Z');
		INSERT INTO im_read_cursors(conversation_id, member_id, last_read_message_id) VALUES
			('conv_1', 'mem_local_owner', 'm2');
	`
	if _, err := db.Exec(seed); err != nil {
		t.Fatalf("seed v1: %v", err)
	}
	if err := db.Close(); err != nil {
		t.Fatalf("close v1: %v", err)
	}

	hashBefore := sha256File(t, v1Path)

	rt, err := imv2.NewRuntime(ctx, imv2.Options{
		DataDir:     filepath.Join(dir, "v2"),
		LocalHostID: "mac-import",
	})
	if err != nil {
		t.Fatalf("NewRuntime: %v", err)
	}
	defer func() { _ = rt.Close(ctx) }()

	opts := imv2.ImportOptions{
		CompanyID:     imv2.DefaultLocalCompanyID,
		OwnerMemberID: imv2.DefaultLocalOwnerID,
		LocalHostID:   "mac-import",
	}

	// Run 1.
	rep1, err := imv2.ImportFromV1(ctx, v1Path, rt.Client(), opts)
	if err != nil {
		t.Fatalf("ImportFromV1 run 1: %v", err)
	}
	if rep1.Conversations != 1 || rep1.Messages != 2 || rep1.Reactions != 1 || rep1.ReadCursors != 1 {
		t.Fatalf("unexpected run 1 report: %+v", rep1)
	}

	// Run 2 (must be strictly idempotent, no duplicates, reaction not flipped off).
	if _, err := imv2.ImportFromV1(ctx, v1Path, rt.Client(), opts); err != nil {
		t.Fatalf("ImportFromV1 run 2: %v", err)
	}

	hashAfter := sha256File(t, v1Path)
	if hashBefore != hashAfter {
		t.Fatalf("V1 database was modified by ImportFromV1!")
	}

	convs, err := rt.Client().ListConversations(ctx, imv2.DefaultLocalCompanyID)
	if err != nil || len(convs) != 1 || convs[0].Name != "general" {
		t.Fatalf("unexpected conversations after 2 imports: %+v err=%v", convs, err)
	}
	members, err := rt.Client().ListMembers(ctx, convs[0].ID)
	if err != nil || len(members) != 2 {
		t.Fatalf("expected 2 members, got %+v err=%v", members, err)
	}
	// Local bot should be tagged with mac-import.
	if !contract.IsLocalFallbackEligible(members, "mac-import") {
		t.Fatalf("expected imported local-bot conversation to be fallback eligible, members=%+v", members)
	}

	mainMsgs, err := rt.Client().ListMessages(ctx, convs[0].ID, "")
	if err != nil || len(mainMsgs) != 2 {
		t.Fatalf("expected 2 main messages (root + also_send reply, mirror skipped), got %+v err=%v", mainMsgs, err)
	}
	if mainMsgs[0].ClientMsgID != "v1:m1" || mainMsgs[1].ClientMsgID != "v1:m2" || !mainMsgs[1].AlsoSend {
		t.Fatalf("unexpected imported messages: %+v", mainMsgs)
	}
	if len(mainMsgs[0].Reactions) != 1 || mainMsgs[0].Reactions[0].Emoji != "👍" || mainMsgs[0].Reactions[0].MemberIDs[0] != "bot_alpha" {
		t.Fatalf("expected reaction preserved after 2nd import, got %+v", mainMsgs[0].Reactions)
	}

	cur, err := rt.Client().GetReadCursor(ctx, convs[0].ID, imv2.DefaultLocalOwnerID)
	if err != nil || cur.Seq != mainMsgs[1].Seq {
		t.Fatalf("expected read cursor at seq %d, got %+v err=%v", mainMsgs[1].Seq, cur, err)
	}
}
