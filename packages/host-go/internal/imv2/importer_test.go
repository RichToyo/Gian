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
	"github.com/RichToyo/Gian-IM/pkg/core"
	"github.com/RichToyo/Gian-IM/pkg/sdk"
	v2sqlite "github.com/RichToyo/Gian-IM/pkg/store/sqlite"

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

func TestImportFromV1LocalDMsDMKeyAndDeletedBots(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	v1Path := filepath.Join(dir, "gian-v1.db")

	db, err := sql.Open("sqlite3", v1Path)
	if err != nil {
		t.Fatalf("open v1 db: %v", err)
	}
	schema := `
		CREATE TABLE pa_bots (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			deleted_at TEXT
		);
		CREATE TABLE im_members (
			id TEXT PRIMARY KEY,
			kind TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'active',
			is_local INTEGER NOT NULL DEFAULT 1,
			local_bot_id TEXT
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
	`
	if _, err := db.Exec(schema); err != nil {
		t.Fatalf("init v1 schema: %v", err)
	}
	seed := `
		INSERT INTO pa_bots(id, name, deleted_at) VALUES
			('alpha', 'Alpha Bot', NULL),
			('ghost_soft', 'Deleted Soft Bot', '2026-01-05T00:00:00.000Z');
		INSERT INTO im_members(id, kind, status, is_local, local_bot_id) VALUES
			('mem_local_owner', 'human', 'active', 1, NULL),
			('bot_alpha', 'bot', 'active', 1, 'alpha'),
			('bot_ghost_soft', 'bot', 'active', 1, 'ghost_soft'),
			('bot_ghost_hard', 'bot', 'active', 1, NULL),
			('bot_ghost_disabled', 'bot', 'offboarded', 1, 'alpha');

		INSERT INTO im_conversations(id, kind, name, topic, created_at) VALUES
			('dm_alpha', 'dm', '', '', '2026-01-01T00:00:00.000Z'),
			('dm_ghost_empty', 'dm', '', '', '2026-01-02T00:00:00.000Z'),
			('dm_ghost_with_msg', 'dm', '', '', '2026-01-03T00:00:00.000Z'),
			('ch_team', 'channel', 'team', 'ops', '2026-01-04T00:00:00.000Z');

		INSERT INTO im_conversation_members(conversation_id, member_id, role) VALUES
			('dm_alpha', 'mem_local_owner', 'owner'),
			('dm_alpha', 'bot_alpha', 'member'),
			('dm_ghost_empty', 'mem_local_owner', 'owner'),
			('dm_ghost_empty', 'bot_ghost_soft', 'member'),
			('dm_ghost_with_msg', 'mem_local_owner', 'owner'),
			('dm_ghost_with_msg', 'bot_ghost_hard', 'member'),
			('ch_team', 'mem_local_owner', 'owner'),
			('ch_team', 'bot_alpha', 'member'),
			('ch_team', 'bot_ghost_soft', 'member'),
			('ch_team', 'bot_ghost_disabled', 'member');

		INSERT INTO im_messages(id, conversation_id, sender_member_id, root_id, body, mentions_json, reactions_json, broadcast_reply_id, created_at) VALUES
			('dm1', 'dm_alpha', 'mem_local_owner', NULL, 'hi alpha', '[]', '[]', NULL, '2026-01-01T00:01:00.000Z'),
			('dm2', 'dm_alpha', 'bot_alpha', NULL, 'hello owner', '[]', '[]', NULL, '2026-01-01T00:02:00.000Z'),
			('g1', 'dm_ghost_with_msg', 'bot_ghost_hard', NULL, 'old ghost note', '[]', '[]', NULL, '2026-01-03T00:01:00.000Z'),
			('c1', 'ch_team', 'bot_alpha', NULL, 'alpha update', '[]', '[]', NULL, '2026-01-04T00:01:00.000Z'),
			('c2', 'ch_team', 'bot_ghost_disabled', NULL, 'legacy bot note', '[]', '[]', NULL, '2026-01-04T00:02:00.000Z');
	`
	if _, err := db.Exec(seed); err != nil {
		t.Fatalf("seed v1: %v", err)
	}
	if err := db.Close(); err != nil {
		t.Fatalf("close v1: %v", err)
	}
	hashBefore := sha256File(t, v1Path)

	rt, err := imv2.NewRuntime(ctx, imv2.Options{
		DataDir:          filepath.Join(dir, "v2"),
		LocalHostID:      "host-import-dm",
		StandaloneHostID: "host-import-dm",
	})
	if err != nil {
		t.Fatalf("NewRuntime: %v", err)
	}
	defer func() { _ = rt.Close(ctx) }()
	rt.RegisterLocalBot(imv2.LocalBot{ID: "alpha", MemberID: "bot_alpha", Handle: "alpha", DisplayName: "Alpha Bot"})

	opts := imv2.ImportOptions{
		CompanyID:     imv2.DefaultLocalCompanyID,
		OwnerMemberID: imv2.DefaultLocalOwnerID,
		LocalHostID:   "host-import-dm",
	}

	// Run 1: fresh import.
	rep1, err := imv2.ImportFromV1(ctx, v1Path, rt.Client(), opts)
	if err != nil {
		t.Fatalf("ImportFromV1 run 1: %v", err)
	}
	if rep1.SkippedConversations != 1 {
		t.Fatalf("expected 1 skipped empty deleted-bot DM, got %+v", rep1)
	}
	if rep1.HiddenConversations != 1 {
		t.Fatalf("expected 1 hidden non-empty deleted-bot DM, got %+v", rep1)
	}
	if len(rep1.ImportedConversationIDs) != 2 {
		t.Fatalf("expected only active DM and channel in ImportedConversationIDs, got %+v", rep1.ImportedConversationIDs)
	}

	// Run 2: idempotent re-run must succeed cleanly and not create duplicates or re-add ghosts.
	if _, err := imv2.ImportFromV1(ctx, v1Path, rt.Client(), opts); err != nil {
		t.Fatalf("ImportFromV1 run 2: %v", err)
	}
	if sha256File(t, v1Path) != hashBefore {
		t.Fatalf("V1 database modified by ImportFromV1")
	}

	convs, err := rt.Client().ListConversations(ctx, imv2.DefaultLocalCompanyID)
	if err != nil {
		t.Fatalf("ListConversations: %v", err)
	}
	if len(convs) != 3 {
		t.Fatalf("expected 3 conversations (active DM + archived ghost DM + channel), got %d: %+v", len(convs), convs)
	}

	expectedAlphaKey := contract.DMKey(imv2.DefaultLocalOwnerID, "bot_alpha")
	var alphaDM, ghostDM, teamCh *contract.Conversation
	for i := range convs {
		c := &convs[i]
		switch {
		case c.Kind == contract.DM && c.DMKey == expectedAlphaKey:
			alphaDM = c
		case c.Kind == contract.DM && c.DMKey == contract.DMKey(imv2.DefaultLocalOwnerID, "bot_ghost_hard"):
			ghostDM = c
		case c.Kind == contract.Channel && c.Name == "team":
			teamCh = c
		}
	}
	if alphaDM == nil || alphaDM.Archived {
		t.Fatalf("expected active alpha DM with dm_key=%q, got convs=%+v", expectedAlphaKey, convs)
	}
	if ghostDM == nil || !ghostDM.Archived {
		t.Fatalf("expected non-empty deleted-bot DM archived/hidden, got %+v", ghostDM)
	}
	if ghostMsgs, err := rt.Client().ListMessages(ctx, ghostDM.ID, ""); err != nil || len(ghostMsgs) != 1 || ghostMsgs[0].Body != "old ghost note" {
		t.Fatalf("expected deleted-bot DM historical message preserved, got %+v err=%v", ghostMsgs, err)
	}

	// Opening local DM for alpha must reuse the imported DM instead of creating a 0-message duplicate.
	opened, _, err := rt.OpenLocalDM(ctx, "alpha")
	if err != nil {
		t.Fatalf("OpenLocalDM(alpha): %v", err)
	}
	if opened.ID != alphaDM.ID {
		t.Fatalf("OpenLocalDM(alpha) created duplicate %q instead of reusing imported DM %q", opened.ID, alphaDM.ID)
	}
	convsAfterOpen, _ := rt.Client().ListConversations(ctx, imv2.DefaultLocalCompanyID)
	if len(convsAfterOpen) != 3 {
		t.Fatalf("expected no duplicate DM after OpenLocalDM, got %d convs", len(convsAfterOpen))
	}

	// Channel roster must have no ghost bot_<uuid> members, while preserving all historical messages.
	if teamCh == nil {
		t.Fatalf("expected team channel in %+v", convs)
	}
	chMembers, err := rt.Client().ListMembers(ctx, teamCh.ID)
	if err != nil {
		t.Fatalf("ListMembers(team): %v", err)
	}
	if len(chMembers) != 2 {
		t.Fatalf("expected only [owner, bot_alpha] in team channel, got %+v", chMembers)
	}
	for _, m := range chMembers {
		if m.Actor.ID == "bot_ghost_soft" || m.Actor.ID == "bot_ghost_disabled" {
			t.Fatalf("deleted ghost bot %q remained in channel roster: %+v", m.Actor.ID, chMembers)
		}
	}
	chMsgs, err := rt.Client().ListMessages(ctx, teamCh.ID, "")
	if err != nil || len(chMsgs) != 2 {
		t.Fatalf("expected both historical channel messages preserved, got %+v err=%v", chMsgs, err)
	}
}

func TestRepairLocalDMsPreBugFixture(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	dataDir := filepath.Join(dir, "data")
	v1Path := filepath.Join(dataDir, "gian-v2.db")
	v2Path := filepath.Join(dataDir, "im-v2.db")
	statePath := filepath.Join(dataDir, "im-v2-state.db")

	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		t.Fatalf("mkdir dataDir: %v", err)
	}

	// Seed V1 DB with active bots (alpha, beta, gamma) and a deleted bot (ghost).
	v1db, err := sql.Open("sqlite3", v1Path)
	if err != nil {
		t.Fatalf("open v1 db: %v", err)
	}
	if _, err := v1db.Exec(`
		CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT NOT NULL, deleted_at TEXT);
		INSERT INTO pa_bots(id, name, deleted_at) VALUES
			('alpha', 'Alpha', NULL),
			('beta', 'Beta', NULL),
			('gamma', 'Gamma', NULL),
			('ghost', 'Ghost', '2026-01-10T00:00:00.000Z');
	`); err != nil {
		t.Fatalf("seed v1 pa_bots: %v", err)
	}
	_ = v1db.Close()

	// Seed pre-bug im-v2.db simulating an already-imported database before our fix:
	// - dmAlphaOld: dm_key="", 2 messages; dmAlphaDupEmpty: dm_key set, 0 messages (duplicate)
	// - dmBetaOld: dm_key="", 2 messages; dmBetaSecond: dm_key set, 1 message (both non-empty -> NEVER delete/hide)
	// - dmGammaOld: dm_key="", 1 message (single DM missing dm_key)
	// - dmGhostOld: dm_key="", 1 message with deleted bot_ghost
	// - chOps: channel with ghost member bot_ghost who sent 1 historical message
	st, err := v2sqlite.Open(v2Path)
	if err != nil {
		t.Fatalf("open pre-bug v2 db: %v", err)
	}
	svc := core.New(st, nil, nil)
	localClient := sdk.NewLocal(svc, sdk.LocalOptions{
		CompanyID:   imv2.DefaultLocalCompanyID,
		LocalHostID: "host-repair",
	})
	owner := contract.Actor{Kind: contract.Human, ID: imv2.DefaultLocalOwnerID, HostID: "host-repair"}
	createBuggyDM := func(opID, botID string) contract.Conversation {
		conv, err := localClient.CreateConversation(ctx, contract.CreateConversationCmd{
			OpID:      opID,
			Actor:     owner,
			CompanyID: imv2.DefaultLocalCompanyID,
			Kind:      contract.DM,
		})
		if err != nil {
			t.Fatalf("create buggy dm %s: %v", opID, err)
		}
		if err := localClient.UpsertMember(ctx, contract.UpsertMemberCmd{
			OpID:           opID + ":mem",
			Actor:          owner,
			ConversationID: conv.ID,
			Member: contract.Member{
				Actor:  contract.Actor{Kind: contract.Bot, ID: "bot_" + botID, HostID: "host-repair"},
				Role:   contract.Participant,
				HostID: "host-repair",
			},
		}); err != nil {
			t.Fatalf("upsert buggy dm member %s: %v", opID, err)
		}
		return conv
	}
	sendMsg := func(convID, id string, sender contract.Actor, body string) {
		if _, err := localClient.SendMessage(ctx, contract.SendMessageCmd{
			ClientMsgID:    id,
			Actor:          sender,
			ConversationID: convID,
			Body:           body,
		}); err != nil {
			t.Fatalf("send %s: %v", id, err)
		}
	}

	dmAlphaOld := createBuggyDM("prebug:dm:alpha", "alpha")
	sendMsg(dmAlphaOld.ID, "a1", owner, "alpha msg 1")
	sendMsg(dmAlphaOld.ID, "a2", contract.Actor{Kind: contract.Bot, ID: "bot_alpha", HostID: "host-repair"}, "alpha msg 2")
	dmAlphaDupEmpty, err := localClient.GetOrCreateDM(ctx, contract.GetOrCreateDMCmd{
		OpID:         "dup:dm:alpha",
		Actor:        owner,
		CompanyID:    imv2.DefaultLocalCompanyID,
		PeerMemberID: "bot_alpha",
		PeerKind:     contract.Bot,
		PeerHostID:   "host-repair",
	})
	if err != nil {
		t.Fatalf("create empty dup dm alpha: %v", err)
	}

	dmBetaOld := createBuggyDM("prebug:dm:beta", "beta")
	sendMsg(dmBetaOld.ID, "b1", owner, "beta old 1")
	sendMsg(dmBetaOld.ID, "b2", owner, "beta old 2")
	dmBetaSecond, err := localClient.GetOrCreateDM(ctx, contract.GetOrCreateDMCmd{
		OpID:         "dup:dm:beta",
		Actor:        owner,
		CompanyID:    imv2.DefaultLocalCompanyID,
		PeerMemberID: "bot_beta",
		PeerKind:     contract.Bot,
		PeerHostID:   "host-repair",
	})
	if err != nil {
		t.Fatalf("create second dm beta: %v", err)
	}
	sendMsg(dmBetaSecond.ID, "b3", owner, "beta newer msg")

	dmGammaOld := createBuggyDM("prebug:dm:gamma", "gamma")
	sendMsg(dmGammaOld.ID, "g1", owner, "gamma msg")

	dmGhostOld := createBuggyDM("prebug:dm:ghost", "ghost")
	sendMsg(dmGhostOld.ID, "gh1", contract.Actor{Kind: contract.Bot, ID: "bot_ghost", HostID: "host-repair"}, "ghost history")

	chOps, err := localClient.CreateConversation(ctx, contract.CreateConversationCmd{
		OpID:      "prebug:ch:ops",
		Actor:     owner,
		CompanyID: imv2.DefaultLocalCompanyID,
		Kind:      contract.Channel,
		Name:      "ops",
	})
	if err != nil {
		t.Fatalf("create ch ops: %v", err)
	}
	for _, botID := range []string{"alpha", "ghost"} {
		if err := localClient.UpsertMember(ctx, contract.UpsertMemberCmd{
			OpID:           "prebug:ch:ops:" + botID,
			Actor:          owner,
			ConversationID: chOps.ID,
			Member: contract.Member{
				Actor:  contract.Actor{Kind: contract.Bot, ID: "bot_" + botID, HostID: "host-repair"},
				Role:   contract.Participant,
				HostID: "host-repair",
			},
		}); err != nil {
			t.Fatalf("upsert ops member %s: %v", botID, err)
		}
	}
	sendMsg(chOps.ID, "ops1", contract.Actor{Kind: contract.Bot, ID: "bot_ghost", HostID: "host-repair"}, "ops ghost message")
	_ = st.Close()

	// Mark v1_imported=1 and join all pre-bug conversations in im-v2-state.db.
	stateDB, err := sql.Open("sqlite3", statePath)
	if err != nil {
		t.Fatalf("open state db: %v", err)
	}
	if _, err := stateDB.Exec(`
		CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
		CREATE TABLE IF NOT EXISTS host_joined_conversations (conversation_id TEXT PRIMARY KEY, joined_at INTEGER NOT NULL);
		INSERT INTO sync_state(key, value) VALUES ('v1_imported', '1');
	`); err != nil {
		t.Fatalf("init state db: %v", err)
	}
	for _, cid := range []string{dmAlphaOld.ID, dmAlphaDupEmpty.ID, dmBetaOld.ID, dmBetaSecond.ID, dmGammaOld.ID, dmGhostOld.ID, chOps.ID} {
		if _, err := stateDB.Exec(`INSERT INTO host_joined_conversations(conversation_id, joined_at) VALUES (?, 1)`, cid); err != nil {
			t.Fatalf("seed host_joined %s: %v", cid, err)
		}
	}
	_ = stateDB.Close()

	// Boot Runtime against the already-imported DB: startup automatically runs RepairLocalDMs.
	rt, err := imv2.NewRuntime(ctx, imv2.Options{
		DataDir:          dataDir,
		V1DBPath:         v1Path,
		LocalHostID:      "host-repair",
		StandaloneHostID: "host-repair",
	})
	if err != nil {
		t.Fatalf("NewRuntime on pre-bug fixture: %v", err)
	}
	defer func() { _ = rt.Close(ctx) }()
	rt.RegisterLocalBot(imv2.LocalBot{ID: "alpha", MemberID: "bot_alpha", Handle: "alpha", DisplayName: "Alpha"})
	rt.RegisterLocalBot(imv2.LocalBot{ID: "beta", MemberID: "bot_beta", Handle: "beta", DisplayName: "Beta"})
	rt.RegisterLocalBot(imv2.LocalBot{ID: "gamma", MemberID: "bot_gamma", Handle: "gamma", DisplayName: "Gamma"})

	// 1. Alpha: dmAlphaOld owns dm_key with 2 messages intact; dmAlphaDupEmpty is hidden (archived + unjoined).
	gotAlphaOld, err := rt.Client().GetConversation(ctx, dmAlphaOld.ID)
	if err != nil || gotAlphaOld.Archived || gotAlphaOld.DMKey != contract.DMKey(imv2.DefaultLocalOwnerID, "bot_alpha") {
		t.Fatalf("expected dmAlphaOld repaired with dm_key, got %+v err=%v", gotAlphaOld, err)
	}
	if msgs, err := rt.Client().ListMessages(ctx, dmAlphaOld.ID, ""); err != nil || len(msgs) != 2 {
		t.Fatalf("expected 2 messages preserved in dmAlphaOld, got %+v err=%v", msgs, err)
	}
	gotAlphaDup, err := rt.Client().GetConversation(ctx, dmAlphaDupEmpty.ID)
	if err != nil || !gotAlphaDup.Archived || gotAlphaDup.DMKey != "" {
		t.Fatalf("expected empty duplicate dmAlphaDupEmpty archived with cleared dm_key, got %+v err=%v", gotAlphaDup, err)
	}
	if rt.IsHostJoined(dmAlphaDupEmpty.ID) {
		t.Fatalf("expected empty duplicate dmAlphaDupEmpty unmarked from hostJoined")
	}
	if opened, _, err := rt.OpenLocalDM(ctx, "alpha"); err != nil || opened.ID != dmAlphaOld.ID {
		t.Fatalf("OpenLocalDM(alpha) after repair: got %q err=%v, want %q", opened.ID, err, dmAlphaOld.ID)
	}

	// 2. Beta: BOTH non-empty DMs and ALL their messages must be preserved (never deleted or hidden).
	gotBetaOld, err := rt.Client().GetConversation(ctx, dmBetaOld.ID)
	if err != nil || gotBetaOld.Archived || gotBetaOld.DMKey != contract.DMKey(imv2.DefaultLocalOwnerID, "bot_beta") {
		t.Fatalf("expected dmBetaOld to own dm_key and remain active, got %+v err=%v", gotBetaOld, err)
	}
	gotBetaSecond, err := rt.Client().GetConversation(ctx, dmBetaSecond.ID)
	if err != nil || gotBetaSecond.Archived || gotBetaSecond.DMKey != "" {
		t.Fatalf("expected non-empty dmBetaSecond preserved unarchived with cleared dm_key, got %+v err=%v", gotBetaSecond, err)
	}
	if msgs, err := rt.Client().ListMessages(ctx, dmBetaOld.ID, ""); err != nil || len(msgs) != 2 {
		t.Fatalf("expected 2 messages preserved in dmBetaOld, got %+v err=%v", msgs, err)
	}
	if msgs, err := rt.Client().ListMessages(ctx, dmBetaSecond.ID, ""); err != nil || len(msgs) != 1 || msgs[0].Body != "beta newer msg" {
		t.Fatalf("expected 1 message preserved in dmBetaSecond, got %+v err=%v", msgs, err)
	}

	// 3. Gamma: single DM dm_key backfilled.
	gotGamma, err := rt.Client().GetConversation(ctx, dmGammaOld.ID)
	if err != nil || gotGamma.DMKey != contract.DMKey(imv2.DefaultLocalOwnerID, "bot_gamma") {
		t.Fatalf("expected dmGammaOld dm_key backfilled, got %+v err=%v", gotGamma, err)
	}
	if opened, _, err := rt.OpenLocalDM(ctx, "gamma"); err != nil || opened.ID != dmGammaOld.ID {
		t.Fatalf("OpenLocalDM(gamma) after repair: got %q err=%v, want %q", opened.ID, err, dmGammaOld.ID)
	}

	// 4. Ghost DM: hidden (archived + unjoined) while preserving its historical message.
	gotGhost, err := rt.Client().GetConversation(ctx, dmGhostOld.ID)
	if err != nil || !gotGhost.Archived {
		t.Fatalf("expected deleted-bot DM archived/hidden, got %+v err=%v", gotGhost, err)
	}
	if rt.IsHostJoined(dmGhostOld.ID) {
		t.Fatalf("expected deleted-bot DM unmarked from hostJoined")
	}
	if msgs, err := rt.Client().ListMessages(ctx, dmGhostOld.ID, ""); err != nil || len(msgs) != 1 || msgs[0].Body != "ghost history" {
		t.Fatalf("expected deleted-bot DM message preserved, got %+v err=%v", msgs, err)
	}

	// 5. Ops channel: ghost member removed while preserving its historical message.
	opsMembers, err := rt.Client().ListMembers(ctx, chOps.ID)
	if err != nil || len(opsMembers) != 2 {
		t.Fatalf("expected ghost member removed from ops channel (leaving owner + alpha), got %+v err=%v", opsMembers, err)
	}
	for _, m := range opsMembers {
		if m.Actor.ID == "bot_ghost" {
			t.Fatalf("bot_ghost still in ops channel members: %+v", opsMembers)
		}
	}
	if msgs, err := rt.Client().ListMessages(ctx, chOps.ID, ""); err != nil || len(msgs) != 1 || msgs[0].Body != "ops ghost message" {
		t.Fatalf("expected ops channel message preserved, got %+v err=%v", msgs, err)
	}

	// 6. Re-running RepairLocalDMs must be a strict no-op (idempotent).
	rep2, err := rt.RepairLocalDMs(ctx)
	if err != nil {
		t.Fatalf("RepairLocalDMs re-run: %v", err)
	}
	if rep2.DMKeysBackfilled != 0 || rep2.DuplicatesHidden != 0 || rep2.DeletedBotDMsHidden != 0 || rep2.GhostMembersRemoved != 0 {
		t.Fatalf("expected idempotent 0-change re-run, got %+v", rep2)
	}
}

func TestRepairLocalDMsHardeningScenarios(t *testing.T) {
	ctx := context.Background()
	owner := contract.Actor{Kind: contract.Human, ID: imv2.DefaultLocalOwnerID, HostID: "host-hardening"}

	openStore := func(t *testing.T) (*v2sqlite.Store, sdk.Client) {
		t.Helper()
		st, err := v2sqlite.Open(filepath.Join(t.TempDir(), "im-v2.db"))
		if err != nil {
			t.Fatalf("open v2sqlite: %v", err)
		}
		t.Cleanup(func() { _ = st.Close() })
		svc := core.New(st, nil, nil)
		lc := sdk.NewLocal(svc, sdk.LocalOptions{
			CompanyID:   imv2.DefaultLocalCompanyID,
			LocalHostID: "host-hardening",
		})
		return st, lc
	}

	mustCreateChannel := func(t *testing.T, lc sdk.Client, opID, name string) contract.Conversation {
		t.Helper()
		conv, err := lc.CreateConversation(ctx, contract.CreateConversationCmd{
			OpID:      opID,
			Actor:     owner,
			CompanyID: imv2.DefaultLocalCompanyID,
			Kind:      contract.Channel,
			Name:      name,
		})
		if err != nil {
			t.Fatalf("create channel %s: %v", name, err)
		}
		return conv
	}

	mustCreateBuggyDM := func(t *testing.T, lc sdk.Client, opID string, peer contract.Actor) contract.Conversation {
		t.Helper()
		conv, err := lc.CreateConversation(ctx, contract.CreateConversationCmd{
			OpID:      opID,
			Actor:     owner,
			CompanyID: imv2.DefaultLocalCompanyID,
			Kind:      contract.DM,
		})
		if err != nil {
			t.Fatalf("create dm %s: %v", opID, err)
		}
		if err := lc.UpsertMember(ctx, contract.UpsertMemberCmd{
			OpID:           opID + ":peer",
			Actor:          owner,
			ConversationID: conv.ID,
			Member:         contract.Member{Actor: peer, Role: contract.Participant, HostID: peer.HostID},
		}); err != nil {
			t.Fatalf("add dm peer %s: %v", peer.ID, err)
		}
		return conv
	}

	mustAddMember := func(t *testing.T, lc sdk.Client, convID, opID string, actor contract.Actor) {
		t.Helper()
		if err := lc.UpsertMember(ctx, contract.UpsertMemberCmd{
			OpID:           opID,
			Actor:          owner,
			ConversationID: convID,
			Member:         contract.Member{Actor: actor, Role: contract.Participant, HostID: actor.HostID},
		}); err != nil {
			t.Fatalf("upsert member %s: %v", actor.ID, err)
		}
	}

	mustSend := func(t *testing.T, lc sdk.Client, convID, msgID string, sender contract.Actor, body string) {
		t.Helper()
		if _, err := lc.SendMessage(ctx, contract.SendMessageCmd{
			ClientMsgID:    msgID,
			Actor:          sender,
			ConversationID: convID,
			Body:           body,
		}); err != nil {
			t.Fatalf("send %s: %v", msgID, err)
		}
	}

	hasMember := func(members []contract.Member, id string) bool {
		for _, m := range members {
			if m.Actor.ID == id {
				return true
			}
		}
		return false
	}

	t.Run("a_remote_slack_bot_survives_even_when_v1_catalog_marks_inactive", func(t *testing.T) {
		st, lc := openStore(t)
		v1Path := filepath.Join(t.TempDir(), "gian-v1.db")
		v1db, err := sql.Open("sqlite3", v1Path)
		if err != nil {
			t.Fatalf("open v1 db: %v", err)
		}
		if _, err := v1db.Exec(`
			CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT NOT NULL, deleted_at TEXT);
			CREATE TABLE im_members (id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL, is_local INTEGER NOT NULL, local_bot_id TEXT);
			INSERT INTO pa_bots(id, name, deleted_at) VALUES ('alpha', 'Alpha', NULL);
			INSERT INTO im_members(id, kind, status, is_local, local_bot_id) VALUES
				('bot_alpha', 'bot', 'active', 1, 'alpha'),
				('slack_U_REMOTE', 'bot', 'offboarded', 0, NULL),
				('slack_U_DISABLED_FLAG', 'bot', 'disabled', 1, NULL),
				('mem_remote_bot', 'bot', 'offboarded', 0, NULL),
				('bot_slack_bridged', 'bot', 'offboarded', 1, NULL);
		`); err != nil {
			t.Fatalf("seed v1 db: %v", err)
		}
		_ = v1db.Close()

		localAlpha := contract.Actor{Kind: contract.Bot, ID: "bot_alpha", HostID: "host-hardening"}
		slackRemote := contract.Actor{Kind: contract.Bot, ID: "slack_U_REMOTE", HostID: "slack"}
		slackDisabled := contract.Actor{Kind: contract.Bot, ID: "slack_U_DISABLED_FLAG", HostID: "slack"}
		remoteBot := contract.Actor{Kind: contract.Bot, ID: "mem_remote_bot", HostID: "remote"}
		slackPrefixedBot := contract.Actor{Kind: contract.Bot, ID: "bot_slack_bridged", HostID: "slack"}

		ch := mustCreateChannel(t, lc, "a:ch", "bridged")
		for _, actor := range []contract.Actor{localAlpha, slackRemote, slackDisabled, remoteBot, slackPrefixedBot} {
			mustAddMember(t, lc, ch.ID, "a:mem:"+actor.ID, actor)
			mustSend(t, lc, ch.ID, "a:msg:"+actor.ID, actor, "hello from "+actor.ID)
		}
		dmSlack := mustCreateBuggyDM(t, lc, "a:dm:slack", slackRemote)
		mustSend(t, lc, dmSlack.ID, "a:dm:slack:m1", slackRemote, "slack dm message")
		dmRemote := mustCreateBuggyDM(t, lc, "a:dm:remote", remoteBot)
		mustSend(t, lc, dmRemote.ID, "a:dm:remote:m1", remoteBot, "remote dm message")

		rep, err := imv2.RepairLocalDMs(ctx, st, imv2.RepairLocalDMsOptions{
			CompanyID:         imv2.DefaultLocalCompanyID,
			OwnerMemberID:     imv2.DefaultLocalOwnerID,
			V1DBPath:          v1Path,
			ActiveLocalBotIDs: map[string]bool{"alpha": true},
		})
		if err != nil {
			t.Fatalf("RepairLocalDMs: %v", err)
		}
		if rep.GhostMembersRemoved != 0 || rep.DeletedBotDMsHidden != 0 {
			t.Fatalf("remote/slack bots must never be removed or archived: %+v", rep)
		}

		chMembers, err := lc.ListMembers(ctx, ch.ID)
		if err != nil {
			t.Fatalf("ListMembers: %v", err)
		}
		for _, id := range []string{"bot_alpha", "slack_U_REMOTE", "slack_U_DISABLED_FLAG", "mem_remote_bot", "bot_slack_bridged"} {
			if !hasMember(chMembers, id) {
				t.Fatalf("expected member %q to survive repair, got %+v", id, chMembers)
			}
		}
		if msgs, err := lc.ListMessages(ctx, ch.ID, ""); err != nil || len(msgs) != 5 {
			t.Fatalf("expected all 5 channel messages preserved, got %+v err=%v", msgs, err)
		}

		for _, dmID := range []string{dmSlack.ID, dmRemote.ID} {
			gotDM, err := lc.GetConversation(ctx, dmID)
			if err != nil || gotDM.Archived {
				t.Fatalf("expected remote/slack DM %q to stay unarchived, got %+v err=%v", dmID, gotDM, err)
			}
			if msgs, err := lc.ListMessages(ctx, dmID, ""); err != nil || len(msgs) != 1 {
				t.Fatalf("expected remote/slack DM %q message preserved, got %+v err=%v", dmID, msgs, err)
			}
		}
	})

	t.Run("b_active_local_bot_keeps_channel_membership_and_unarchived_dm", func(t *testing.T) {
		st, lc := openStore(t)
		v1Path := filepath.Join(t.TempDir(), "gian-v1.db")
		v1db, err := sql.Open("sqlite3", v1Path)
		if err != nil {
			t.Fatalf("open v1 db: %v", err)
		}
		if _, err := v1db.Exec(`
			CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT NOT NULL, deleted_at TEXT);
			INSERT INTO pa_bots(id, name, deleted_at) VALUES ('alpha', 'Alpha', NULL);
		`); err != nil {
			t.Fatalf("seed v1 db: %v", err)
		}
		_ = v1db.Close()

		alpha := contract.Actor{Kind: contract.Bot, ID: "bot_alpha", HostID: "host-hardening"}
		ch := mustCreateChannel(t, lc, "b:ch", "active-team")
		mustAddMember(t, lc, ch.ID, "b:mem:alpha", alpha)
		mustSend(t, lc, ch.ID, "b:ch:m1", alpha, "active channel msg")
		dm := mustCreateBuggyDM(t, lc, "b:dm:alpha", alpha)
		mustSend(t, lc, dm.ID, "b:dm:m1", owner, "ping alpha")
		mustSend(t, lc, dm.ID, "b:dm:m2", alpha, "pong owner")

		rep, err := imv2.RepairLocalDMs(ctx, st, imv2.RepairLocalDMsOptions{
			CompanyID:         imv2.DefaultLocalCompanyID,
			OwnerMemberID:     imv2.DefaultLocalOwnerID,
			V1DBPath:          v1Path,
			ActiveLocalBotIDs: map[string]bool{"alpha": true},
		})
		if err != nil {
			t.Fatalf("RepairLocalDMs: %v", err)
		}
		if rep.GhostMembersRemoved != 0 || rep.DeletedBotDMsHidden != 0 || rep.DMKeysBackfilled != 1 {
			t.Fatalf("unexpected repair report for active local bot: %+v", rep)
		}
		chMembers, err := lc.ListMembers(ctx, ch.ID)
		if err != nil || !hasMember(chMembers, "bot_alpha") {
			t.Fatalf("active local bot must remain in channel: members=%+v err=%v", chMembers, err)
		}
		gotDM, err := lc.GetConversation(ctx, dm.ID)
		if err != nil || gotDM.Archived || gotDM.DMKey != contract.DMKey(owner.ID, "bot_alpha") {
			t.Fatalf("active local bot DM must remain unarchived with backfilled dm_key, got %+v err=%v", gotDM, err)
		}
		if msgs, err := lc.ListMessages(ctx, ch.ID, ""); err != nil || len(msgs) != 1 {
			t.Fatalf("expected channel message preserved, got %+v err=%v", msgs, err)
		}
		if msgs, err := lc.ListMessages(ctx, dm.ID, ""); err != nil || len(msgs) != 2 {
			t.Fatalf("expected both DM messages preserved, got %+v err=%v", msgs, err)
		}
	})

	t.Run("c_deleted_local_bot_removed_from_channel_and_dm_archived_with_messages_kept", func(t *testing.T) {
		st, lc := openStore(t)
		v1Path := filepath.Join(t.TempDir(), "gian-v1.db")
		v1db, err := sql.Open("sqlite3", v1Path)
		if err != nil {
			t.Fatalf("open v1 db: %v", err)
		}
		if _, err := v1db.Exec(`
			CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT NOT NULL, deleted_at TEXT);
			INSERT INTO pa_bots(id, name, deleted_at) VALUES
				('alpha', 'Alpha', NULL),
				('deleted_local', 'Retired Bot', '2026-01-12T00:00:00.000Z');
		`); err != nil {
			t.Fatalf("seed v1 db: %v", err)
		}
		_ = v1db.Close()

		alpha := contract.Actor{Kind: contract.Bot, ID: "bot_alpha", HostID: "host-hardening"}
		deletedBot := contract.Actor{Kind: contract.Bot, ID: "bot_deleted_local", HostID: "host-hardening"}
		ch := mustCreateChannel(t, lc, "c:ch", "mixed-team")
		mustAddMember(t, lc, ch.ID, "c:mem:alpha", alpha)
		mustAddMember(t, lc, ch.ID, "c:mem:deleted", deletedBot)
		mustSend(t, lc, ch.ID, "c:ch:m1", alpha, "alpha msg")
		mustSend(t, lc, ch.ID, "c:ch:m2", deletedBot, "deleted bot channel history")
		dmDeleted := mustCreateBuggyDM(t, lc, "c:dm:deleted", deletedBot)
		mustSend(t, lc, dmDeleted.ID, "c:dm:m1", owner, "old dm question")
		mustSend(t, lc, dmDeleted.ID, "c:dm:m2", deletedBot, "old dm answer")

		rep, err := imv2.RepairLocalDMs(ctx, st, imv2.RepairLocalDMsOptions{
			CompanyID:         imv2.DefaultLocalCompanyID,
			OwnerMemberID:     imv2.DefaultLocalOwnerID,
			V1DBPath:          v1Path,
			ActiveLocalBotIDs: map[string]bool{"alpha": true},
		})
		if err != nil {
			t.Fatalf("RepairLocalDMs: %v", err)
		}
		if rep.GhostMembersRemoved != 1 || rep.DeletedBotDMsHidden != 1 {
			t.Fatalf("expected 1 ghost member removed and 1 deleted-bot DM archived, got %+v", rep)
		}
		chMembers, err := lc.ListMembers(ctx, ch.ID)
		if err != nil || !hasMember(chMembers, "bot_alpha") || hasMember(chMembers, "bot_deleted_local") {
			t.Fatalf("expected bot_deleted_local removed and bot_alpha kept, got %+v err=%v", chMembers, err)
		}
		if msgs, err := lc.ListMessages(ctx, ch.ID, ""); err != nil || len(msgs) != 2 {
			t.Fatalf("expected both channel messages preserved after member removal, got %+v err=%v", msgs, err)
		}
		gotDM, err := lc.GetConversation(ctx, dmDeleted.ID)
		if err != nil || !gotDM.Archived {
			t.Fatalf("expected deleted local bot DM archived, got %+v err=%v", gotDM, err)
		}
		if msgs, err := lc.ListMessages(ctx, dmDeleted.ID, ""); err != nil || len(msgs) != 2 {
			t.Fatalf("expected both DM messages preserved after archiving, got %+v err=%v", msgs, err)
		}
	})

	t.Run("d_nil_active_local_bots_and_no_v1_db_removes_nothing", func(t *testing.T) {
		st, lc := openStore(t)
		localBot := contract.Actor{Kind: contract.Bot, ID: "bot_unlisted", HostID: "host-hardening"}
		slackBot := contract.Actor{Kind: contract.Bot, ID: "slack_U_REMOTE", HostID: "slack"}

		ch := mustCreateChannel(t, lc, "d:ch", "fail-closed")
		mustAddMember(t, lc, ch.ID, "d:mem:local", localBot)
		mustAddMember(t, lc, ch.ID, "d:mem:slack", slackBot)
		mustSend(t, lc, ch.ID, "d:ch:m1", localBot, "local bot msg")
		mustSend(t, lc, ch.ID, "d:ch:m2", slackBot, "slack bot msg")

		dm, err := lc.GetOrCreateDM(ctx, contract.GetOrCreateDMCmd{
			OpID:         "d:dm:local",
			Actor:        owner,
			CompanyID:    imv2.DefaultLocalCompanyID,
			PeerMemberID: localBot.ID,
			PeerKind:     contract.Bot,
			PeerHostID:   localBot.HostID,
		})
		if err != nil {
			t.Fatalf("GetOrCreateDM: %v", err)
		}
		mustSend(t, lc, dm.ID, "d:dm:m1", localBot, "dm msg")

		rep, err := imv2.RepairLocalDMs(ctx, st, imv2.RepairLocalDMsOptions{
			CompanyID:         imv2.DefaultLocalCompanyID,
			OwnerMemberID:     imv2.DefaultLocalOwnerID,
			V1DBPath:          "",
			ActiveLocalBotIDs: nil,
		})
		if err != nil {
			t.Fatalf("RepairLocalDMs: %v", err)
		}
		if rep.GhostMembersRemoved != 0 || rep.DeletedBotDMsHidden != 0 || rep.DuplicatesHidden != 0 || rep.DMKeysBackfilled != 0 {
			t.Fatalf("expected fail-closed no-op with nil ActiveLocalBotIDs and no V1 DB, got %+v", rep)
		}
		chMembers, err := lc.ListMembers(ctx, ch.ID)
		if err != nil || !hasMember(chMembers, "bot_unlisted") || !hasMember(chMembers, "slack_U_REMOTE") {
			t.Fatalf("expected all members kept on fail-closed run, got %+v err=%v", chMembers, err)
		}
		gotDM, err := lc.GetConversation(ctx, dm.ID)
		if err != nil || gotDM.Archived {
			t.Fatalf("expected DM unarchived on fail-closed run, got %+v err=%v", gotDM, err)
		}
		if msgs, err := lc.ListMessages(ctx, ch.ID, ""); err != nil || len(msgs) != 2 {
			t.Fatalf("expected channel messages preserved, got %+v err=%v", msgs, err)
		}
		if msgs, err := lc.ListMessages(ctx, dm.ID, ""); err != nil || len(msgs) != 1 {
			t.Fatalf("expected DM message preserved, got %+v err=%v", msgs, err)
		}
	})

	t.Run("e_second_run_is_idempotent_with_zero_counts", func(t *testing.T) {
		st, lc := openStore(t)
		v1Path := filepath.Join(t.TempDir(), "gian-v1.db")
		v1db, err := sql.Open("sqlite3", v1Path)
		if err != nil {
			t.Fatalf("open v1 db: %v", err)
		}
		if _, err := v1db.Exec(`
			CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT NOT NULL, deleted_at TEXT);
			INSERT INTO pa_bots(id, name, deleted_at) VALUES
				('alpha', 'Alpha', NULL),
				('retired', 'Retired', '2026-01-12T00:00:00.000Z');
		`); err != nil {
			t.Fatalf("seed v1 db: %v", err)
		}
		_ = v1db.Close()

		alpha := contract.Actor{Kind: contract.Bot, ID: "bot_alpha", HostID: "host-hardening"}
		retired := contract.Actor{Kind: contract.Bot, ID: "bot_retired", HostID: "host-hardening"}
		slackBot := contract.Actor{Kind: contract.Bot, ID: "slack_U_KEEP", HostID: "slack"}

		ch := mustCreateChannel(t, lc, "e:ch", "idempotent-ch")
		mustAddMember(t, lc, ch.ID, "e:mem:alpha", alpha)
		mustAddMember(t, lc, ch.ID, "e:mem:retired", retired)
		mustAddMember(t, lc, ch.ID, "e:mem:slack", slackBot)
		mustSend(t, lc, ch.ID, "e:ch:m1", retired, "retired ch msg")
		mustSend(t, lc, ch.ID, "e:ch:m2", slackBot, "slack ch msg")

		dmAlphaOld := mustCreateBuggyDM(t, lc, "e:dm:alpha:old", alpha)
		mustSend(t, lc, dmAlphaOld.ID, "e:dm:alpha:m1", alpha, "alpha history")
		if _, err := lc.GetOrCreateDM(ctx, contract.GetOrCreateDMCmd{
			OpID:         "e:dm:alpha:dup",
			Actor:        owner,
			CompanyID:    imv2.DefaultLocalCompanyID,
			PeerMemberID: alpha.ID,
			PeerKind:     contract.Bot,
			PeerHostID:   alpha.HostID,
		}); err != nil {
			t.Fatalf("create empty dup dm: %v", err)
		}
		dmRetired := mustCreateBuggyDM(t, lc, "e:dm:retired", retired)
		mustSend(t, lc, dmRetired.ID, "e:dm:retired:m1", retired, "retired dm msg")

		opts := imv2.RepairLocalDMsOptions{
			CompanyID:         imv2.DefaultLocalCompanyID,
			OwnerMemberID:     imv2.DefaultLocalOwnerID,
			V1DBPath:          v1Path,
			ActiveLocalBotIDs: map[string]bool{"alpha": true},
		}
		rep1, err := imv2.RepairLocalDMs(ctx, st, opts)
		if err != nil {
			t.Fatalf("RepairLocalDMs run 1: %v", err)
		}
		if rep1.DMKeysBackfilled != 1 || rep1.DuplicatesHidden != 1 || rep1.DeletedBotDMsHidden != 1 || rep1.GhostMembersRemoved != 1 {
			t.Fatalf("unexpected run 1 report: %+v", rep1)
		}

		rep2, err := imv2.RepairLocalDMs(ctx, st, opts)
		if err != nil {
			t.Fatalf("RepairLocalDMs run 2: %v", err)
		}
		if rep2.DMKeysBackfilled != 0 || rep2.DuplicatesHidden != 0 || rep2.DeletedBotDMsHidden != 0 || rep2.GhostMembersRemoved != 0 || len(rep2.HiddenConvIDs) != 0 {
			t.Fatalf("expected second run to be strictly idempotent with zero counts, got %+v", rep2)
		}

		// Messages must never be deleted across either run.
		if msgs, err := lc.ListMessages(ctx, ch.ID, ""); err != nil || len(msgs) != 2 {
			t.Fatalf("expected 2 channel messages intact after 2 runs, got %+v err=%v", msgs, err)
		}
		if msgs, err := lc.ListMessages(ctx, dmAlphaOld.ID, ""); err != nil || len(msgs) != 1 {
			t.Fatalf("expected alpha DM message intact after 2 runs, got %+v err=%v", msgs, err)
		}
		if msgs, err := lc.ListMessages(ctx, dmRetired.ID, ""); err != nil || len(msgs) != 1 {
			t.Fatalf("expected retired DM message intact after 2 runs, got %+v err=%v", msgs, err)
		}
	})
}
