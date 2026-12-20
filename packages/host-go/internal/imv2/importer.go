package imv2

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"

	_ "github.com/mattn/go-sqlite3"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-IM/pkg/sdk"
)

// ImportOptions controls the one-time idempotent V1 -> V2 import.
type ImportOptions struct {
	CompanyID     string
	OwnerMemberID string
	LocalHostID   string
}

// ImportReport summarizes entities processed during ImportFromV1.
type ImportReport struct {
	Conversations           int
	ImportedConversationIDs []string
	Members                 int
	Messages                int
	Reactions               int
	ReadCursors             int
}

type v1Member struct {
	ID      string
	Kind    contract.ActorKind
	IsLocal bool
}

// ImportFromV1 opens the V1 SQLite database strictly read-only (mode=ro) and
// copies conversations, members, messages (with client_msg_id = "v1:" + msg.ID),
// reactions, and read cursors into client using deterministic operation keys.
// It never writes to, alters, or deletes anything in the V1 database, and
// running it repeatedly is strictly idempotent.
func ImportFromV1(ctx context.Context, v1DBPath string, client sdk.Client, opts ImportOptions) (ImportReport, error) {
	var report ImportReport
	if strings.TrimSpace(v1DBPath) == "" {
		return report, errors.New("imv2 import: v1 database path required")
	}
	if client == nil {
		return report, errors.New("imv2 import: sdk client required")
	}
	absPath, err := filepath.Abs(v1DBPath)
	if err != nil {
		return report, fmt.Errorf("imv2 import: resolve path: %w", err)
	}
	dsn := "file:" + filepath.ToSlash(absPath) + "?mode=ro&_query_only=1"
	db, err := sql.Open("sqlite3", dsn)
	if err != nil {
		return report, fmt.Errorf("imv2 import: open v1 db read-only: %w", err)
	}
	defer func() { _ = db.Close() }()
	db.SetMaxOpenConns(1)
	if _, err := db.ExecContext(ctx, `PRAGMA query_only = ON;`); err != nil {
		return report, fmt.Errorf("imv2 import: enforce query_only: %w", err)
	}

	companyID := strings.TrimSpace(opts.CompanyID)
	if companyID == "" {
		companyID = DefaultLocalCompanyID
	}
	localHostID := strings.TrimSpace(opts.LocalHostID)
	if localHostID == "" {
		localHostID = DefaultLocalHostID
	}
	ownerID := strings.TrimSpace(opts.OwnerMemberID)
	if ownerID == "" {
		ownerID = DefaultLocalOwnerID
	}
	ownerActor := contract.Actor{Kind: contract.Human, ID: ownerID, HostID: localHostID}

	// Load V1 members catalog.
	members := make(map[string]v1Member)
	if hasTable(ctx, db, "im_members") {
		rows, err := db.QueryContext(ctx, `SELECT id, kind, is_local FROM im_members`)
		if err != nil {
			return report, fmt.Errorf("imv2 import: query im_members: %w", err)
		}
		for rows.Next() {
			var id, kind string
			var isLocal int
			if err := rows.Scan(&id, &kind, &isLocal); err != nil {
				_ = rows.Close()
				return report, err
			}
			ak := contract.Human
			if kind == "bot" {
				ak = contract.Bot
			} else if kind == "system" {
				ak = contract.System
			}
			members[id] = v1Member{ID: id, Kind: ak, IsLocal: isLocal != 0}
		}
		_ = rows.Close()
		if err := rows.Err(); err != nil {
			return report, err
		}
	}

	actorFor := func(memberID string) contract.Actor {
		if memberID == ownerID || memberID == "local_owner" || memberID == DefaultLocalOwnerID {
			return ownerActor
		}
		if m, ok := members[memberID]; ok {
			hostID := ""
			if m.IsLocal {
				hostID = localHostID
			}
			return contract.Actor{Kind: m.Kind, ID: m.ID, HostID: hostID}
		}
		kind := contract.Human
		if strings.HasPrefix(memberID, "bot_") {
			kind = contract.Bot
		}
		return contract.Actor{Kind: kind, ID: memberID}
	}

	if !hasTable(ctx, db, "im_conversations") {
		return report, nil
	}

	// 1. Conversations.
	hasConvMeta := hasTable(ctx, db, "im_conversation_meta")
	convQuery := `SELECT c.id, c.kind, c.name, c.topic, '' FROM im_conversations c ORDER BY c.created_at ASC, c.rowid ASC`
	if hasConvMeta {
		convQuery = `SELECT c.id, c.kind, c.name, c.topic, COALESCE(m.archived_at, '')
			FROM im_conversations c
			LEFT JOIN im_conversation_meta m ON m.conversation_id = c.id
			ORDER BY c.created_at ASC, c.rowid ASC`
	}
	type v1Conv struct {
		id, kind, name, topic string
		archived              bool
	}
	var convs []v1Conv
	cRows, err := db.QueryContext(ctx, convQuery)
	if err != nil {
		return report, fmt.Errorf("imv2 import: query im_conversations: %w", err)
	}
	for cRows.Next() {
		var c v1Conv
		var archivedAt string
		if err := cRows.Scan(&c.id, &c.kind, &c.name, &c.topic, &archivedAt); err != nil {
			_ = cRows.Close()
			return report, err
		}
		c.archived = strings.TrimSpace(archivedAt) != ""
		convs = append(convs, c)
	}
	_ = cRows.Close()
	if err := cRows.Err(); err != nil {
		return report, err
	}

	convIDMap := make(map[string]string, len(convs))
	convMembers := make(map[string]map[string]bool, len(convs))
	for _, c := range convs {
		kind := contract.Channel
		if c.kind == "dm" {
			kind = contract.DM
		}
		created, err := client.CreateConversation(ctx, contract.CreateConversationCmd{
			OpID:      "v1:conv:" + c.id,
			Actor:     ownerActor,
			CompanyID: companyID,
			Kind:      kind,
			Name:      c.name,
			Topic:     c.topic,
		})
		if err != nil {
			return report, fmt.Errorf("imv2 import: create conversation %s: %w", c.id, err)
		}
		convIDMap[c.id] = created.ID
		convMembers[c.id] = map[string]bool{ownerActor.ID: true}
		report.Conversations++
		report.ImportedConversationIDs = append(report.ImportedConversationIDs, created.ID)
	}

	// 2. Members.
	if hasTable(ctx, db, "im_conversation_members") {
		mRows, err := db.QueryContext(ctx, `SELECT conversation_id, member_id, role FROM im_conversation_members ORDER BY conversation_id, member_id`)
		if err != nil {
			return report, fmt.Errorf("imv2 import: query im_conversation_members: %w", err)
		}
		type v1CM struct{ convID, memberID, role string }
		var cms []v1CM
		for mRows.Next() {
			var cm v1CM
			if err := mRows.Scan(&cm.convID, &cm.memberID, &cm.role); err != nil {
				_ = mRows.Close()
				return report, err
			}
			cms = append(cms, cm)
		}
		_ = mRows.Close()
		if err := mRows.Err(); err != nil {
			return report, err
		}
		for _, cm := range cms {
			v2ConvID, ok := convIDMap[cm.convID]
			if !ok {
				continue
			}
			actor := actorFor(cm.memberID)
			if actor.ID == ownerActor.ID {
				continue
			}
			role := contract.Participant
			if cm.role == "admin" {
				role = contract.Admin
			}
			if err := client.UpsertMember(ctx, contract.UpsertMemberCmd{
				OpID:           "v1:mem:" + cm.convID + ":" + actor.ID,
				Actor:          ownerActor,
				ConversationID: v2ConvID,
				Member: contract.Member{
					Actor:  actor,
					Role:   role,
					HostID: actor.HostID,
				},
			}); err != nil {
				return report, fmt.Errorf("imv2 import: upsert member %s in %s: %w", actor.ID, cm.convID, err)
			}
			convMembers[cm.convID][actor.ID] = true
			report.Members++
		}
	}

	// 3. Messages (roots before replies).
	msgMap := make(map[string]contract.Message)
	if hasTable(ctx, db, "im_messages") {
		hasBroadcast := hasColumn(ctx, db, "im_messages", "broadcast_reply_id")
		alsoSendReplies := make(map[string]bool)
		if hasBroadcast {
			bRows, err := db.QueryContext(ctx, `SELECT broadcast_reply_id FROM im_messages WHERE broadcast_reply_id IS NOT NULL AND broadcast_reply_id <> ''`)
			if err == nil {
				for bRows.Next() {
					var rid string
					if bRows.Scan(&rid) == nil && rid != "" {
						alsoSendReplies[rid] = true
					}
				}
				_ = bRows.Close()
			}
		}

		msgQuery := `SELECT id, conversation_id, sender_member_id, root_id, body, mentions_json, reactions_json, ''
			FROM im_messages
			ORDER BY CASE WHEN root_id IS NULL OR root_id = '' THEN 0 ELSE 1 END, created_at ASC, rowid ASC`
		if hasBroadcast {
			msgQuery = `SELECT id, conversation_id, sender_member_id, root_id, body, mentions_json, reactions_json, COALESCE(broadcast_reply_id, '')
				FROM im_messages
				ORDER BY CASE WHEN root_id IS NULL OR root_id = '' THEN 0 ELSE 1 END, created_at ASC, rowid ASC`
		}
		type v1Msg struct {
			id, convID, senderID, body, mentionsJSON, reactionsJSON, broadcastReplyID string
			rootID                                                                    sql.NullString
		}
		var msgs []v1Msg
		rows, err := db.QueryContext(ctx, msgQuery)
		if err != nil {
			return report, fmt.Errorf("imv2 import: query im_messages: %w", err)
		}
		for rows.Next() {
			var m v1Msg
			if err := rows.Scan(&m.id, &m.convID, &m.senderID, &m.rootID, &m.body, &m.mentionsJSON, &m.reactionsJSON, &m.broadcastReplyID); err != nil {
				_ = rows.Close()
				return report, err
			}
			msgs = append(msgs, m)
		}
		_ = rows.Close()
		if err := rows.Err(); err != nil {
			return report, err
		}

		for _, m := range msgs {
			if m.broadcastReplyID != "" {
				// Skip V1 duplicate also_send mirror rows; the original reply gets AlsoSend=true.
				continue
			}
			v2ConvID, ok := convIDMap[m.convID]
			if !ok {
				continue
			}
			sender := actorFor(m.senderID)
			if !convMembers[m.convID][sender.ID] {
				if err := client.UpsertMember(ctx, contract.UpsertMemberCmd{
					OpID:           "v1:mem-sender:" + m.convID + ":" + sender.ID,
					Actor:          ownerActor,
					ConversationID: v2ConvID,
					Member:         contract.Member{Actor: sender, Role: contract.Participant, HostID: sender.HostID},
				}); err != nil {
					return report, fmt.Errorf("imv2 import: ensure sender member %s: %w", sender.ID, err)
				}
				convMembers[m.convID][sender.ID] = true
			}
			var v2RootID string
			if m.rootID.Valid && strings.TrimSpace(m.rootID.String) != "" {
				if rootMsg, found := msgMap[m.rootID.String]; found {
					v2RootID = rootMsg.ID
				}
			}
			var mentionIDs []string
			_ = json.Unmarshal([]byte(m.mentionsJSON), &mentionIDs)
			var mentions []contract.Actor
			for _, mid := range mentionIDs {
				if strings.TrimSpace(mid) != "" {
					mentions = append(mentions, actorFor(mid))
				}
			}
			body := m.body
			if strings.TrimSpace(body) == "" {
				continue
			}
			sent, err := client.SendMessage(ctx, contract.SendMessageCmd{
				ClientMsgID:    "v1:" + m.id,
				Actor:          sender,
				ConversationID: v2ConvID,
				Body:           body,
				RootID:         v2RootID,
				AlsoSend:       alsoSendReplies[m.id] && v2RootID != "",
				Mentions:       mentions,
			})
			if err != nil {
				return report, fmt.Errorf("imv2 import: send message %s: %w", m.id, err)
			}
			msgMap[m.id] = sent
			report.Messages++

			// 4. Reactions on this message.
			var reactions []struct {
				Emoji     string   `json:"emoji"`
				MemberIDs []string `json:"member_ids"`
			}
			if json.Unmarshal([]byte(m.reactionsJSON), &reactions) == nil {
				for _, rx := range reactions {
					if strings.TrimSpace(rx.Emoji) == "" {
						continue
					}
					for _, reactorID := range rx.MemberIDs {
						reactor := actorFor(reactorID)
						if !convMembers[m.convID][reactor.ID] {
							continue
						}
						if err := client.ToggleReaction(ctx, contract.ToggleReactionCmd{
							OpID:           "v1:react:" + m.id + ":" + reactor.ID + ":" + rx.Emoji,
							Actor:          reactor,
							ConversationID: v2ConvID,
							MessageID:      sent.ID,
							Emoji:          rx.Emoji,
						}); err != nil {
							return report, fmt.Errorf("imv2 import: toggle reaction on %s: %w", m.id, err)
						}
						report.Reactions++
					}
				}
			}
		}
	}

	// 5. Read cursors.
	if hasTable(ctx, db, "im_read_cursors") {
		rRows, err := db.QueryContext(ctx, `SELECT conversation_id, member_id, last_read_message_id FROM im_read_cursors`)
		if err != nil {
			return report, fmt.Errorf("imv2 import: query im_read_cursors: %w", err)
		}
		type v1Cur struct{ convID, memberID, lastMsgID string }
		var cursors []v1Cur
		for rRows.Next() {
			var c v1Cur
			if err := rRows.Scan(&c.convID, &c.memberID, &c.lastMsgID); err != nil {
				_ = rRows.Close()
				return report, err
			}
			cursors = append(cursors, c)
		}
		_ = rRows.Close()
		if err := rRows.Err(); err != nil {
			return report, err
		}
		for _, cur := range cursors {
			v2ConvID, ok := convIDMap[cur.convID]
			if !ok {
				continue
			}
			v2Msg, ok := msgMap[cur.lastMsgID]
			if !ok {
				continue
			}
			actor := actorFor(cur.memberID)
			if !convMembers[cur.convID][actor.ID] {
				continue
			}
			if err := client.MarkRead(ctx, contract.MarkReadCmd{
				OpID:           "v1:read:" + cur.convID + ":" + actor.ID,
				Actor:          actor,
				ConversationID: v2ConvID,
				Seq:            v2Msg.Seq,
			}); err != nil {
				return report, fmt.Errorf("imv2 import: mark read %s/%s: %w", cur.convID, actor.ID, err)
			}
			report.ReadCursors++
		}
	}

	// Apply archived status after importing messages so archived conversations
	// accept their historical messages before being sealed.
	for _, c := range convs {
		if !c.archived {
			continue
		}
		v2ConvID := convIDMap[c.id]
		if err := client.UpdateConversation(ctx, contract.UpdateConversationCmd{
			OpID:           "v1:conv-arch:" + c.id,
			Actor:          ownerActor,
			ConversationID: v2ConvID,
			Name:           c.name,
			Topic:          c.topic,
			Archived:       true,
		}); err != nil {
			return report, fmt.Errorf("imv2 import: archive conversation %s: %w", c.id, err)
		}
	}

	return report, nil
}

func hasTable(ctx context.Context, db *sql.DB, name string) bool {
	var found string
	err := db.QueryRowContext(ctx, `SELECT name FROM sqlite_master WHERE type='table' AND name=?`, name).Scan(&found)
	return err == nil && found == name
}

func hasColumn(ctx context.Context, db *sql.DB, table, column string) bool {
	rows, err := db.QueryContext(ctx, `PRAGMA table_info(`+table+`)`)
	if err != nil {
		return false
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var cid, notnull, pk int
		var name, ctype string
		var dflt sql.NullString
		if rows.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk) == nil && strings.EqualFold(name, column) {
			return true
		}
	}
	return false
}
