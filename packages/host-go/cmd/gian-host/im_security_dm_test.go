package main

import (
	"context"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

func TestIMSecurityDMProjection(t *testing.T) {
	ctx := context.Background()
	_, db, _, rt := bootPhase2Runtime(t, false)
	owner := rt.IM.ActiveSelfMemberID()

	// 1. Security DM with explicit security:<owner> dm_key.
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO im_conversations (id, remote_id, kind, name, topic, dm_key, sync_state, created_at, updated_at)
		VALUES ('conv_sec_key', 'conv_sec_key', 'dm', '', '', ?, 'synced', '2026-12-17T09:00:00.000Z', '2026-12-17T09:00:00.000Z')
	`, "security:"+owner); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO im_conversation_members (conversation_id, member_id, role, joined_at)
		VALUES ('conv_sec_key', ?, 'member', '2026-12-17T09:00:00.000Z')
	`, owner); err != nil {
		t.Fatal(err)
	}
	if _, err := rt.IM.Store().InsertMessage(ctx, im.Message{
		ID: "msg_sec_1", ClientMsgID: "cmsg_sec_1", ConversationID: "conv_sec_key",
		SenderMemberID: owner, Body: "New Web login", SyncState: im.SyncStateSynced,
	}); err != nil {
		t.Fatal(err)
	}

	// 2. Legacy synced security DM without dm_key (omitted by older Gian-IM /v1/conversations).
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO im_conversations (id, remote_id, kind, name, topic, dm_key, sync_state, created_at, updated_at)
		VALUES ('conv_sec_legacy', 'conv_sec_legacy', 'dm', '', '', NULL, 'synced', '2026-12-17T09:01:00.000Z', '2026-12-17T09:01:00.000Z')
	`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO im_conversation_members (conversation_id, member_id, role, joined_at)
		VALUES ('conv_sec_legacy', ?, 'member', '2026-12-17T09:01:00.000Z')
	`, owner); err != nil {
		t.Fatal(err)
	}
	if _, err := rt.IM.Store().InsertMessage(ctx, im.Message{
		ID: "msg_sec_2", ClientMsgID: "cmsg_sec_2", ConversationID: "conv_sec_legacy",
		SenderMemberID: owner, Body: "New Web login", SyncState: im.SyncStateSynced,
	}); err != nil {
		t.Fatal(err)
	}

	bridge := rt.PA.UnifiedIMBridge()
	dir, err := bridge.ListDirectoryItems(ctx, 50)
	if err != nil {
		t.Fatalf("ListDirectoryItems: %v", err)
	}
	byID := map[string]map[string]any{}
	for _, item := range dir {
		byID[item["channelId"].(string)] = item
	}

	for _, cid := range []string{"conv_sec_key", "conv_sec_legacy"} {
		entry, ok := byID[cid]
		if !ok {
			t.Fatalf("missing %s in directory", cid)
		}
		if entry["title"] != gianSecurityTitle {
			t.Fatalf("%s: expected title %q, got %v", cid, gianSecurityTitle, entry["title"])
		}
		if entry["kind"] != "dm" {
			t.Fatalf("%s: expected kind dm, got %v", cid, entry["kind"])
		}
		members := entry["members"].([]map[string]any)
		foundSecActor := false
		for _, m := range members {
			if m["id"] == gianSecurityActorID && m["name"] == gianSecurityTitle && m["kind"] != "owner" {
				foundSecActor = true
			}
		}
		if !foundSecActor {
			t.Fatalf("%s: expected %s actor in members, got %+v", cid, gianSecurityActorID, members)
		}

		hist, err := bridge.GetHistory(ctx, cid, "", 20)
		if err != nil {
			t.Fatalf("%s GetHistory: %v", cid, err)
		}
		items := hist["items"].([]map[string]any)
		if len(items) != 1 {
			t.Fatalf("%s: expected 1 message, got %d", cid, len(items))
		}
		author := items[0]["author"].(map[string]any)
		if author["name"] != gianSecurityTitle || author["id"] != gianSecurityActorID || author["kind"] == "owner" {
			t.Fatalf("%s: unexpected author %+v", cid, author)
		}
		if _, hasDeliveries := items[0]["deliveries"]; hasDeliveries {
			t.Fatalf("%s: expected no deliveries on security notice", cid)
		}
	}
}
