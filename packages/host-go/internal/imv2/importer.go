package imv2

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	_ "github.com/mattn/go-sqlite3"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-IM/pkg/sdk"
	"github.com/RichToyo/Gian-IM/pkg/store"
)

// ImportOptions controls the one-time idempotent V1 -> V2 import.
type ImportOptions struct {
	CompanyID     string
	OwnerMemberID string
	LocalHostID   string
	// ActiveLocalBotIDs, when non-nil, lists currently active local PA bot IDs
	// (without the "bot_" prefix) so deleted/orphaned local bots are skipped or
	// hidden cleanly even if the V1 database does not contain a pa_bots table.
	ActiveLocalBotIDs map[string]bool
}

// ImportReport summarizes entities processed during ImportFromV1.
type ImportReport struct {
	Conversations           int
	ImportedConversationIDs []string
	SkippedConversations    int
	HiddenConversations     int
	Members                 int
	SkippedMembers          int
	Messages                int
	Reactions               int
	ReadCursors             int
}

// RepairLocalDMsOptions configures the safe idempotent repair pass over an
// already-imported local V2 SQLite store.
type RepairLocalDMsOptions struct {
	CompanyID         string
	OwnerMemberID     string
	V1DBPath          string
	ActiveLocalBotIDs map[string]bool
}

// RepairReport summarizes changes applied by RepairLocalDMs.
type RepairReport struct {
	DMKeysBackfilled    int
	DuplicatesHidden    int
	DeletedBotDMsHidden int
	GhostMembersRemoved int
	HiddenConvIDs       []string
}

type v1Member struct {
	ID         string
	Kind       contract.ActorKind
	IsLocal    bool
	Status     string
	LocalBotID string
}

type v1BotCatalog struct {
	members       map[string]v1Member
	hasPABots     bool
	activePABots  map[string]bool
	deletedPABots map[string]bool
}

func openV1ReadOnly(ctx context.Context, v1DBPath string) (*sql.DB, error) {
	absPath, err := filepath.Abs(v1DBPath)
	if err != nil {
		return nil, fmt.Errorf("resolve path: %w", err)
	}
	dsn := "file:" + filepath.ToSlash(absPath) + "?mode=ro&_query_only=1"
	db, err := sql.Open("sqlite3", dsn)
	if err != nil {
		return nil, fmt.Errorf("open v1 db read-only: %w", err)
	}
	db.SetMaxOpenConns(1)
	if _, err := db.ExecContext(ctx, `PRAGMA query_only = ON;`); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("enforce query_only: %w", err)
	}
	return db, nil
}

func loadV1BotCatalog(ctx context.Context, db *sql.DB) (*v1BotCatalog, error) {
	cat := &v1BotCatalog{
		members:       make(map[string]v1Member),
		activePABots:  make(map[string]bool),
		deletedPABots: make(map[string]bool),
	}
	if db == nil {
		return cat, nil
	}
	if hasTable(ctx, db, "im_members") {
		statusExpr := "''"
		if hasColumn(ctx, db, "im_members", "status") {
			statusExpr = "COALESCE(status, '')"
		}
		localBotExpr := "''"
		if hasColumn(ctx, db, "im_members", "local_bot_id") {
			localBotExpr = "COALESCE(local_bot_id, '')"
		}
		q := fmt.Sprintf(`SELECT id, kind, is_local, %s, %s FROM im_members`, statusExpr, localBotExpr)
		rows, err := db.QueryContext(ctx, q)
		if err != nil {
			return nil, fmt.Errorf("query im_members: %w", err)
		}
		for rows.Next() {
			var id, kind, status, localBotID string
			var isLocal int
			if err := rows.Scan(&id, &kind, &isLocal, &status, &localBotID); err != nil {
				_ = rows.Close()
				return nil, err
			}
			ak := contract.Human
			if kind == "bot" {
				ak = contract.Bot
			} else if kind == "system" {
				ak = contract.System
			}
			cat.members[id] = v1Member{
				ID:         id,
				Kind:       ak,
				IsLocal:    isLocal != 0,
				Status:     strings.TrimSpace(status),
				LocalBotID: strings.TrimSpace(localBotID),
			}
		}
		_ = rows.Close()
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}

	if hasTable(ctx, db, "pa_bots") {
		cat.hasPABots = true
		deletedExpr := "''"
		if hasColumn(ctx, db, "pa_bots", "deleted_at") {
			deletedExpr = "COALESCE(deleted_at, '')"
		}
		rows, err := db.QueryContext(ctx, fmt.Sprintf(`SELECT id, %s FROM pa_bots`, deletedExpr))
		if err != nil {
			return nil, fmt.Errorf("query pa_bots: %w", err)
		}
		for rows.Next() {
			var id, deletedAt string
			if err := rows.Scan(&id, &deletedAt); err != nil {
				_ = rows.Close()
				return nil, err
			}
			id = strings.TrimSpace(id)
			if id == "" {
				continue
			}
			if strings.TrimSpace(deletedAt) != "" {
				cat.deletedPABots[id] = true
			} else {
				cat.activePABots[id] = true
			}
		}
		_ = rows.Close()
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}
	return cat, nil
}

func isRemoteOrBridgedHost(hostID string) bool {
	h := strings.ToLower(strings.TrimSpace(hostID))
	return h == "slack" || h == "remote"
}

func localBotHostForRepair(m contract.Member) (string, bool) {
	mid := strings.TrimSpace(m.Actor.ID)
	if !strings.HasPrefix(mid, "bot_") {
		return "", false
	}
	if isRemoteOrBridgedHost(m.HostID) || isRemoteOrBridgedHost(m.Actor.HostID) {
		return "", false
	}
	host := strings.TrimSpace(m.HostID)
	if host == "" {
		host = strings.TrimSpace(m.Actor.HostID)
	}
	return host, true
}

// isDeletedLocalBot reports whether memberID refers to a deleted local PA bot.
// Removal from channels and DM archiving apply strictly to local "bot_*"
// members and NEVER to "slack_*" members or any remote/bridged actor (which
// stay owned by slackbridge.syncRemoteBots), even when a V1 im_members row
// records kind="bot" with a non-active status.
//
// Fail-closed behavior: when activeOverride is nil (e.g. PAEngine is nil or
// ListBots failed) and there is no pa_bots catalog in the V1 database (or no
// V1 database at all), this returns false so nothing is removed or archived.
func (c *v1BotCatalog) isDeletedLocalBot(memberID, hostID, ownerID string, activeOverride map[string]bool) bool {
	mid := strings.TrimSpace(memberID)
	if mid == "" || mid == ownerID || mid == "local_owner" || mid == DefaultLocalOwnerID {
		return false
	}
	if !strings.HasPrefix(mid, "bot_") || isRemoteOrBridgedHost(hostID) {
		return false
	}
	localBotID := strings.TrimPrefix(mid, "bot_")
	if localBotID == "" {
		return false
	}
	var m v1Member
	var inCatalog bool
	if c != nil {
		m, inCatalog = c.members[mid]
	}
	if inCatalog && !m.IsLocal {
		return false
	}
	if inCatalog && m.LocalBotID != "" {
		localBotID = m.LocalBotID
	}
	if inCatalog && m.Status != "" && !strings.EqualFold(m.Status, "active") {
		return true
	}
	if c != nil && c.deletedPABots[localBotID] {
		return true
	}
	if c != nil && c.hasPABots && !c.activePABots[localBotID] {
		return true
	}
	if activeOverride != nil && !activeOverride[localBotID] {
		return true
	}
	return false
}

// ImportFromV1 opens the V1 SQLite database strictly read-only (mode=ro) and
// copies conversations, members, messages (with client_msg_id = "v1:" + msg.ID),
// reactions, and read cursors into client using deterministic operation keys.
// Local DMs are created through GetOrCreateDM so dm_key is populated and no
// duplicate 0-message DMs are created later. Deleted bots are skipped (or
// archived/hidden when a DM has historical messages) so no raw bot_<uuid> ghost
// members or DMs appear. It never writes to, alters, or deletes anything in the
// V1 database, and running it repeatedly is strictly idempotent.
func ImportFromV1(ctx context.Context, v1DBPath string, client sdk.Client, opts ImportOptions) (ImportReport, error) {
	var report ImportReport
	if strings.TrimSpace(v1DBPath) == "" {
		return report, errors.New("imv2 import: v1 database path required")
	}
	if client == nil {
		return report, errors.New("imv2 import: sdk client required")
	}
	db, err := openV1ReadOnly(ctx, v1DBPath)
	if err != nil {
		return report, fmt.Errorf("imv2 import: %w", err)
	}
	defer func() { _ = db.Close() }()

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

	// Load V1 members and PA bot catalog (for deleted bot filtering).
	catalog, err := loadV1BotCatalog(ctx, db)
	if err != nil {
		return report, fmt.Errorf("imv2 import: %w", err)
	}

	isOwnerMember := func(memberID string) bool {
		return memberID == ownerID || memberID == "local_owner" || memberID == DefaultLocalOwnerID
	}

	actorFor := func(memberID string) contract.Actor {
		if isOwnerMember(memberID) {
			return ownerActor
		}
		if m, ok := catalog.members[memberID]; ok {
			hostID := ""
			if m.IsLocal {
				hostID = localHostID
			}
			return contract.Actor{Kind: m.Kind, ID: m.ID, HostID: hostID}
		}
		kind := contract.Human
		hostID := ""
		if strings.HasPrefix(memberID, "bot_") {
			kind = contract.Bot
			hostID = localHostID
		}
		return contract.Actor{Kind: kind, ID: memberID, HostID: hostID}
	}

	if !hasTable(ctx, db, "im_conversations") {
		return report, nil
	}

	// Load V1 conversations.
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

	// Pre-load V1 conversation members so DMs know their peer before creation.
	type v1CM struct{ convID, memberID, role string }
	var cms []v1CM
	v1MembersByConv := make(map[string][]v1CM, len(convs))
	if hasTable(ctx, db, "im_conversation_members") {
		mRows, err := db.QueryContext(ctx, `SELECT conversation_id, member_id, role FROM im_conversation_members ORDER BY conversation_id, member_id`)
		if err != nil {
			return report, fmt.Errorf("imv2 import: query im_conversation_members: %w", err)
		}
		for mRows.Next() {
			var cm v1CM
			if err := mRows.Scan(&cm.convID, &cm.memberID, &cm.role); err != nil {
				_ = mRows.Close()
				return report, err
			}
			cms = append(cms, cm)
			v1MembersByConv[cm.convID] = append(v1MembersByConv[cm.convID], cm)
		}
		_ = mRows.Close()
		if err := mRows.Err(); err != nil {
			return report, err
		}
	}

	// Pre-load V1 messages so we know non-empty message counts, DM fallback peers,
	// and deleted-bot historical senders upfront.
	type v1Msg struct {
		id, convID, senderID, body, mentionsJSON, reactionsJSON, broadcastReplyID string
		rootID                                                                    sql.NullString
	}
	var msgs []v1Msg
	alsoSendReplies := make(map[string]bool)
	v1MsgCounts := make(map[string]int, len(convs))
	v1FallbackPeer := make(map[string]string)
	convHasDeletedSender := make(map[string]bool)
	if hasTable(ctx, db, "im_messages") {
		hasBroadcast := hasColumn(ctx, db, "im_messages", "broadcast_reply_id")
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
			if m.broadcastReplyID != "" || strings.TrimSpace(m.body) == "" {
				continue
			}
			v1MsgCounts[m.convID]++
			if !isOwnerMember(m.senderID) && v1FallbackPeer[m.convID] == "" {
				v1FallbackPeer[m.convID] = m.senderID
			}
			if catalog.isDeletedLocalBot(m.senderID, "", ownerID, opts.ActiveLocalBotIDs) {
				convHasDeletedSender[m.convID] = true
			}
		}
		_ = rows.Close()
		if err := rows.Err(); err != nil {
			return report, err
		}
	}

	// 1. Conversations.
	convIDMap := make(map[string]string, len(convs))
	convKindMap := make(map[string]contract.ConversationKind, len(convs))
	convMembers := make(map[string]map[string]bool, len(convs))
	hideAfterImport := make(map[string]bool)
	for _, c := range convs {
		if c.kind == "dm" {
			peerID := ""
			for _, cm := range v1MembersByConv[c.id] {
				if !isOwnerMember(cm.memberID) {
					peerID = cm.memberID
					break
				}
			}
			if peerID == "" {
				peerID = v1FallbackPeer[c.id]
			}
			if peerID == "" {
				if v1MsgCounts[c.id] == 0 {
					report.SkippedConversations++
					continue
				}
				created, err := client.CreateConversation(ctx, contract.CreateConversationCmd{
					OpID:      "v1:conv:" + c.id,
					Actor:     ownerActor,
					CompanyID: companyID,
					Kind:      contract.DM,
					Name:      c.name,
					Topic:     c.topic,
				})
				if err != nil {
					return report, fmt.Errorf("imv2 import: create dm %s: %w", c.id, err)
				}
				convIDMap[c.id] = created.ID
				convKindMap[c.id] = contract.DM
				convMembers[c.id] = map[string]bool{ownerActor.ID: true}
				report.Conversations++
				if !c.archived {
					report.ImportedConversationIDs = append(report.ImportedConversationIDs, created.ID)
				}
				continue
			}
			if catalog.isDeletedLocalBot(peerID, "", ownerID, opts.ActiveLocalBotIDs) {
				if v1MsgCounts[c.id] == 0 {
					report.SkippedConversations++
					continue
				}
				hideAfterImport[c.id] = true
				report.HiddenConversations++
			}
			peer := actorFor(peerID)
			peerKind := peer.Kind
			if peerKind != contract.Human && peerKind != contract.Bot {
				peerKind = contract.Bot
			}
			created, err := client.GetOrCreateDM(ctx, contract.GetOrCreateDMCmd{
				OpID:         "v1:conv:" + c.id,
				Actor:        ownerActor,
				CompanyID:    companyID,
				PeerMemberID: peer.ID,
				PeerKind:     peerKind,
				PeerHostID:   peer.HostID,
			})
			if err != nil {
				return report, fmt.Errorf("imv2 import: create dm %s: %w", c.id, err)
			}
			convIDMap[c.id] = created.ID
			convKindMap[c.id] = contract.DM
			convMembers[c.id] = map[string]bool{ownerActor.ID: true, peer.ID: true}
			report.Conversations++
			if !c.archived && !hideAfterImport[c.id] {
				report.ImportedConversationIDs = append(report.ImportedConversationIDs, created.ID)
			}
			continue
		}

		created, err := client.CreateConversation(ctx, contract.CreateConversationCmd{
			OpID:      "v1:conv:" + c.id,
			Actor:     ownerActor,
			CompanyID: companyID,
			Kind:      contract.Channel,
			Name:      c.name,
			Topic:     c.topic,
		})
		if err != nil {
			return report, fmt.Errorf("imv2 import: create conversation %s: %w", c.id, err)
		}
		convIDMap[c.id] = created.ID
		convKindMap[c.id] = contract.Channel
		convMembers[c.id] = map[string]bool{ownerActor.ID: true}
		report.Conversations++
		if !c.archived {
			report.ImportedConversationIDs = append(report.ImportedConversationIDs, created.ID)
		}
	}

	// 2. Members.
	for _, cm := range cms {
		v2ConvID, ok := convIDMap[cm.convID]
		if !ok {
			continue
		}
		actor := actorFor(cm.memberID)
		if actor.ID == ownerActor.ID || convMembers[cm.convID][actor.ID] {
			continue
		}
		if catalog.isDeletedLocalBot(cm.memberID, actor.HostID, ownerID, opts.ActiveLocalBotIDs) {
			report.SkippedMembers++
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

	// For conversations with historical deleted-bot senders (whose membership is
	// cleaned up after import), load any already-imported messages by client_msg_id
	// so re-running ImportFromV1 stays strictly idempotent without re-adding ghosts.
	existingMsgsByConv := make(map[string]map[string]contract.Message)
	for v1ConvID, v2ConvID := range convIDMap {
		if !convHasDeletedSender[v1ConvID] && !hideAfterImport[v1ConvID] {
			continue
		}
		existing := make(map[string]contract.Message)
		if mainMsgs, err := client.ListMessages(ctx, v2ConvID, ""); err == nil {
			for _, em := range mainMsgs {
				if em.ClientMsgID != "" {
					existing[em.ClientMsgID] = em
				}
				if em.RootID == "" {
					if replies, rErr := client.ListMessages(ctx, v2ConvID, em.ID); rErr == nil {
						for _, rm := range replies {
							if rm.ClientMsgID != "" {
								existing[rm.ClientMsgID] = rm
							}
						}
					}
				}
			}
		}
		if len(existing) > 0 {
			existingMsgsByConv[v1ConvID] = existing
		}
	}

	// 3. Messages (roots before replies).
	msgMap := make(map[string]contract.Message)
	tempDeletedSenders := make(map[string]map[string]bool)
	for _, m := range msgs {
		if m.broadcastReplyID != "" {
			// Skip V1 duplicate also_send mirror rows; the original reply gets AlsoSend=true.
			continue
		}
		v2ConvID, ok := convIDMap[m.convID]
		if !ok {
			continue
		}
		body := m.body
		if strings.TrimSpace(body) == "" {
			continue
		}
		clientMsgID := "v1:" + m.id
		if existingMap := existingMsgsByConv[m.convID]; existingMap != nil {
			if existingMsg, already := existingMap[clientMsgID]; already {
				msgMap[m.id] = existingMsg
				report.Messages++
				continue
			}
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
			if convKindMap[m.convID] == contract.Channel && catalog.isDeletedLocalBot(m.senderID, sender.HostID, ownerID, opts.ActiveLocalBotIDs) {
				if tempDeletedSenders[m.convID] == nil {
					tempDeletedSenders[m.convID] = make(map[string]bool)
				}
				tempDeletedSenders[m.convID][sender.ID] = true
			}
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
		sent, err := client.SendMessage(ctx, contract.SendMessageCmd{
			ClientMsgID:    clientMsgID,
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
					if catalog.isDeletedLocalBot(reactorID, "", ownerID, opts.ActiveLocalBotIDs) {
						continue
					}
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
			if catalog.isDeletedLocalBot(cur.memberID, "", ownerID, opts.ActiveLocalBotIDs) {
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

	// Remove temporary deleted-bot sender memberships from channels so no raw
	// bot_<uuid> ghost members remain while preserving all historical messages.
	for v1ConvID, senders := range tempDeletedSenders {
		v2ConvID := convIDMap[v1ConvID]
		for senderID := range senders {
			if err := client.RemoveMember(ctx, contract.RemoveMemberCmd{
				OpID:           "v1:mem-cleanup:" + v1ConvID + ":" + senderID,
				Actor:          ownerActor,
				ConversationID: v2ConvID,
				MemberID:       senderID,
			}); err != nil {
				return report, fmt.Errorf("imv2 import: cleanup deleted bot member %s in %s: %w", senderID, v1ConvID, err)
			}
		}
	}

	// Apply archived status after importing messages so archived and hidden
	// deleted-bot conversations accept their historical messages before sealing.
	for _, c := range convs {
		if !c.archived && !hideAfterImport[c.id] {
			continue
		}
		v2ConvID, ok := convIDMap[c.id]
		if !ok {
			continue
		}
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

// RepairLocalDMs safely and idempotently repairs an already-imported local V2
// SQLite store:
//   - backfills missing dm_key on local 1:1 DMs;
//   - hides empty (0-message) duplicate DMs by clearing their dm_key and
//     marking them archived;
//   - hides DMs with deleted local bots ("bot_*" only) and removes deleted local
//     bot ghost members from local channels, while never touching "slack_*" or
//     other remote/bridged actors (owned by slackbridge.syncRemoteBots);
//   - fails closed when opts.ActiveLocalBotIDs is nil and no V1 pa_bots catalog
//     is available, removing and archiving nothing;
//   - NEVER deletes any conversation that has messages, and NEVER deletes messages.
func RepairLocalDMs(ctx context.Context, st store.Store, opts RepairLocalDMsOptions) (RepairReport, error) {
	var report RepairReport
	if st == nil {
		return report, nil
	}
	companyID := strings.TrimSpace(opts.CompanyID)
	if companyID == "" {
		companyID = DefaultLocalCompanyID
	}
	ownerID := strings.TrimSpace(opts.OwnerMemberID)
	if ownerID == "" {
		ownerID = DefaultLocalOwnerID
	}

	var catalog *v1BotCatalog
	if path := strings.TrimSpace(opts.V1DBPath); path != "" {
		if info, err := os.Stat(path); err == nil && !info.IsDir() {
			if db, err := openV1ReadOnly(ctx, path); err == nil {
				cat, catErr := loadV1BotCatalog(ctx, db)
				_ = db.Close()
				if catErr == nil {
					catalog = cat
				}
			}
		}
	}

	type dmEntry struct {
		conv         contract.Conversation
		canonicalKey string
		peerID       string
		msgCount     int
		lastSeq      int64
	}

	err := st.Update(ctx, func(tx store.Tx) error {
		convs, err := tx.ListConversations(ctx, companyID)
		if err != nil {
			return err
		}
		dmGroups := make(map[string][]dmEntry)
		for _, conv := range convs {
			members, err := tx.ListMembers(ctx, conv.ID)
			if err != nil {
				return err
			}
			if conv.Kind == contract.Channel {
				for _, m := range members {
					if m.Role == contract.Owner {
						continue
					}
					hostID, isLocalBot := localBotHostForRepair(m)
					if !isLocalBot {
						continue
					}
					if catalog.isDeletedLocalBot(m.Actor.ID, hostID, ownerID, opts.ActiveLocalBotIDs) {
						if err := tx.RemoveMember(conv.ID, m.Actor.ID); err != nil {
							return err
						}
						report.GhostMembersRemoved++
					}
				}
				continue
			}
			if conv.Kind != contract.DM {
				continue
			}
			msgs, err := tx.ListMessages(ctx, conv.ID, "")
			if err != nil {
				return err
			}
			var lastSeq int64
			if len(msgs) > 0 {
				lastSeq = msgs[len(msgs)-1].Seq
			}
			var canonicalKey, peerID string
			var peerMember *contract.Member
			if len(members) == 2 {
				canonicalKey = contract.DMKey(members[0].Actor.ID, members[1].Actor.ID)
				for i := range members {
					m := &members[i]
					if m.Actor.ID != ownerID && m.Actor.ID != DefaultLocalOwnerID {
						peerID = m.Actor.ID
						peerMember = m
						break
					}
				}
			}
			if peerMember != nil {
				if hostID, isLocalBot := localBotHostForRepair(*peerMember); isLocalBot && catalog.isDeletedLocalBot(peerMember.Actor.ID, hostID, ownerID, opts.ActiveLocalBotIDs) {
					if !conv.Archived {
						conv.Archived = true
						if err := tx.UpdateConversation(conv); err != nil {
							return err
						}
						report.DeletedBotDMsHidden++
						report.HiddenConvIDs = append(report.HiddenConvIDs, conv.ID)
					}
					continue
				}
			}
			if canonicalKey == "" {
				continue
			}
			dmGroups[canonicalKey] = append(dmGroups[canonicalKey], dmEntry{
				conv:         conv,
				canonicalKey: canonicalKey,
				peerID:       peerID,
				msgCount:     len(msgs),
				lastSeq:      lastSeq,
			})
		}

		keys := make([]string, 0, len(dmGroups))
		for k := range dmGroups {
			keys = append(keys, k)
		}
		sort.Strings(keys)

		rankOf := func(e dmEntry) int {
			switch {
			case !e.conv.Archived && e.msgCount > 0:
				return 0
			case !e.conv.Archived && e.msgCount == 0:
				return 1
			case e.conv.Archived && e.msgCount > 0:
				return 2
			default:
				return 3
			}
		}

		for _, key := range keys {
			group := dmGroups[key]
			sort.Slice(group, func(i, j int) bool {
				a, b := group[i], group[j]
				ra, rb := rankOf(a), rankOf(b)
				if ra != rb {
					return ra < rb
				}
				if a.msgCount != b.msgCount {
					return a.msgCount > b.msgCount
				}
				if a.lastSeq != b.lastSeq {
					return a.lastSeq > b.lastSeq
				}
				aHasKey := a.conv.DMKey == key
				bHasKey := b.conv.DMKey == key
				if aHasKey != bHasKey {
					return aHasKey
				}
				if !a.conv.CreatedAt.Equal(b.conv.CreatedAt) {
					return a.conv.CreatedAt.Before(b.conv.CreatedAt)
				}
				return a.conv.ID < b.conv.ID
			})

			// Pass 1: Clear dm_key on duplicates first so setting dm_key on the
			// canonical winner never collides with the UNIQUE company_dm_key index.
			// Hide 0-message duplicates; NEVER delete or hide duplicates with messages.
			for i := 1; i < len(group); i++ {
				dup := group[i]
				changed := false
				if dup.conv.DMKey != "" {
					dup.conv.DMKey = ""
					changed = true
				}
				if dup.msgCount == 0 && !dup.conv.Archived {
					dup.conv.Archived = true
					changed = true
					report.DuplicatesHidden++
					report.HiddenConvIDs = append(report.HiddenConvIDs, dup.conv.ID)
				}
				if changed {
					if err := tx.UpdateConversation(dup.conv); err != nil {
						return err
					}
				}
			}

			// Pass 2: Backfill dm_key on the canonical winner.
			winner := group[0]
			if winner.conv.DMKey != key {
				winner.conv.DMKey = key
				if err := tx.UpdateConversation(winner.conv); err != nil {
					return err
				}
				report.DMKeysBackfilled++
			}
		}
		return nil
	})
	return report, err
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
