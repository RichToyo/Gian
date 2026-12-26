package im

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
)

// FormatMinuteTimestamp formats t as an immutable minute-level absolute timestamp
// (e.g. "2026-12-14 08:50 +08:00"). Using minute-level absolute timestamps on newly
// appended messages (rather than dynamic clocks in system prompts or relative
// timestamps on historical messages) preserves LLM prompt prefix cache hit rates.
func FormatMinuteTimestamp(t time.Time) string {
	return t.Truncate(time.Minute).Format(MinuteTimestampLayout)
}

// FormatWakeEnvelope formats a prompt-cache-friendly IM delivery envelope for an agent turn
// or steer input. It attaches immutable minute-level absolute timestamps for both delivery
// time and each message's send time, coalesces backlogged messages cleanly, and explicitly
// includes stable message/thread IDs and points the agent to unified history reads so the agent
// can decide for itself whether to reply or stay silent.
func FormatWakeEnvelope(conv Conversation, msgs []Message, totalCount, truncatedCount int, deliveredAt time.Time) string {
	if deliveredAt.IsZero() {
		deliveredAt = time.Now()
	}
	if totalCount < len(msgs) {
		totalCount = len(msgs)
	}
	var b strings.Builder

	convLabel := conv.ID
	if conv.Kind == ConversationKindChannel && conv.Name != nil && strings.TrimSpace(*conv.Name) != "" {
		convLabel = "#" + strings.TrimSpace(*conv.Name) + " (" + conv.ID + ")"
	} else if conv.Kind == ConversationKindDM {
		convLabel = "DM (" + conv.ID + ")"
	}

	b.WriteString(fmt.Sprintf("[IM %s | epoch 1 | delivered %s", convLabel, FormatMinuteTimestamp(deliveredAt)))
	if totalCount > 1 {
		b.WriteString(fmt.Sprintf(" | %d coalesced messages", totalCount))
		if truncatedCount > 0 {
			b.WriteString(fmt.Sprintf(" (showing latest %d; %d earlier omitted)", len(msgs), truncatedCount))
		}
	}
	b.WriteString("]\n")

	for _, m := range msgs {
		tsStr := m.CreatedAt
		if parsed, err := ParseTimestamp(m.CreatedAt); err == nil {
			tsStr = FormatMinuteTimestamp(parsed.In(deliveredAt.Location()))
		}
		meta := fmt.Sprintf("%s | msg:%s", tsStr, m.ID)
		if m.RootID != nil && strings.TrimSpace(*m.RootID) != "" {
			meta += " | root:" + strings.TrimSpace(*m.RootID)
		}
		b.WriteString(fmt.Sprintf("- [%s] %s: %s\n", meta, m.SenderMemberID, m.Body))
		if m.Forward != nil && len(m.Forward.Messages) > 0 {
			sourceTitle := strings.TrimSpace(m.Forward.SourceTitle)
			if sourceTitle == "" {
				sourceTitle = m.Forward.SourceConversationID
			}
			b.WriteString(fmt.Sprintf("  [Forwarded from %s]\n", sourceTitle))
			for _, forwarded := range m.Forward.Messages {
				body := forwarded.Body
				if strings.TrimSpace(body) == "" {
					body = "[Attachment]"
				}
				b.WriteString(fmt.Sprintf("  - [%s] %s: %s\n", forwarded.CreatedAt, forwarded.SenderMemberID, body))
			}
		}
	}

	fmt.Fprintf(&b, "Note: conversation_id=%q", conv.ID)
	if len(msgs) > 0 {
		last := msgs[len(msgs)-1]
		fmt.Fprintf(&b, " msg_id=%q", last.ID)
		if last.RootID != nil && strings.TrimSpace(*last.RootID) != "" {
			fmt.Fprintf(&b, " root_id=%q", strings.TrimSpace(*last.RootID))
		}
	}
	b.WriteString(". Use im.messages.read for older history.")
	return b.String()
}

// BotChannelWatermark tracks a bot's join-time high-water mark and wake cursor in a channel
// so pre-existing historical messages never auto-trigger agent wakes on channel join.
type BotChannelWatermark struct {
	ConversationID string
	BotMemberID    string
	JoinedAt       string
	HighWaterRowID int64
	HighWaterSeq   uint64
	LastWakeAt     string
	LastWakeSeq    uint64
	UpdatedAt      string
}

// initBotChannelWatermarkTx initializes a join-time watermark for botMemberID in a channel
// inside an active SQLite write transaction. Existing rows are preserved (DO NOTHING) unless
// the bot was previously removed and re-joined.
func initBotChannelWatermarkTx(ctx context.Context, tx *sql.Tx, conversationID, botMemberID, joinedAt string) error {
	var convKind string
	if err := tx.QueryRowContext(ctx, `SELECT kind FROM im_conversations WHERE id = ?`, conversationID).Scan(&convKind); err != nil {
		return nil // Conversation not yet present or non-channel.
	}
	if ConversationKind(convKind) != ConversationKindChannel {
		return nil
	}
	var memberKind string
	if err := tx.QueryRowContext(ctx, `SELECT kind FROM im_members WHERE id = ?`, botMemberID).Scan(&memberKind); err != nil {
		return nil
	}
	if MemberKind(memberKind) != MemberKindBot {
		return nil
	}

	var maxRowID int64
	var maxSeq int64
	_ = tx.QueryRowContext(ctx, `
		SELECT COALESCE(MAX(m.rowid), 0), COALESCE(MAX(COALESCE(meta.server_seq, 0)), 0)
		FROM im_messages m
		LEFT JOIN im_message_meta meta ON meta.message_id = m.id
		WHERE m.conversation_id = ?
	`, conversationID).Scan(&maxRowID, &maxSeq)

	if joinedAt == "" {
		joinedAt = FormatTimestamp(time.Now())
	}
	_, err := tx.ExecContext(ctx, `
		INSERT INTO im_bot_channel_watermarks (
			conversation_id, bot_member_id, joined_at, high_water_rowid, high_water_seq, last_wake_at, last_wake_seq, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(conversation_id, bot_member_id) DO NOTHING
	`, conversationID, botMemberID, joinedAt, maxRowID, maxSeq, joinedAt, maxSeq, joinedAt)
	return err
}

func deleteBotChannelWatermarkTx(ctx context.Context, tx *sql.Tx, conversationID, botMemberID string) error {
	_, err := tx.ExecContext(ctx, `
		DELETE FROM im_bot_channel_watermarks WHERE conversation_id = ? AND bot_member_id = ?
	`, conversationID, botMemberID)
	return err
}

func advanceBotChannelWatermarkTx(ctx context.Context, tx *sql.Tx, conversationID, botMemberID, wakeAt string, wakeSeq uint64) error {
	now := FormatTimestamp(time.Now())
	_, err := tx.ExecContext(ctx, `
		UPDATE im_bot_channel_watermarks
		SET last_wake_at = CASE WHEN last_wake_at IS NULL OR ? > last_wake_at THEN ? ELSE last_wake_at END,
		    last_wake_seq = CASE WHEN ? > last_wake_seq THEN ? ELSE last_wake_seq END,
		    updated_at = ?
		WHERE conversation_id = ? AND bot_member_id = ?
	`, wakeAt, wakeAt, wakeSeq, wakeSeq, now, conversationID, botMemberID)
	return err
}

// isMessageBeforeJoinWatermarkTx reports whether msg (identified by its rowid, server_seq, and created_at)
// predates botMemberID's join-time watermark for channel convID.
func isMessageBeforeJoinWatermarkTx(ctx context.Context, tx *sql.Tx, convID, botMemberID string, msgRowID int64, msgSeq uint64, msgCreatedAt string) (bool, error) {
	var joinedAt string
	var hwRowID int64
	var hwSeq int64
	err := tx.QueryRowContext(ctx, `
		SELECT joined_at, high_water_rowid, high_water_seq
		FROM im_bot_channel_watermarks
		WHERE conversation_id = ? AND bot_member_id = ?
	`, convID, botMemberID).Scan(&joinedAt, &hwRowID, &hwSeq)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if hwSeq > 0 && msgSeq > 0 && int64(msgSeq) <= hwSeq {
		return true, nil
	}
	if hwRowID > 0 && msgRowID > 0 && msgRowID <= hwRowID {
		return true, nil
	}
	if joinedAt != "" && msgCreatedAt != "" {
		joinT, err1 := ParseTimestamp(joinedAt)
		msgT, err2 := ParseTimestamp(msgCreatedAt)
		if err1 == nil && err2 == nil {
			if (hwRowID > 0 || hwSeq > 0) && msgT.Before(joinT) {
				return true, nil
			}
			// When joining a channel with no local messages yet, allow up to 1s of
			// server/client clock skew for fresh messages created right as the channel forms,
			// while still blocking pre-existing historical messages from before join time.
			if msgT.Before(joinT.Add(-time.Second)) {
				return true, nil
			}
		}
	}
	return false, nil
}

// GetBotChannelWatermark returns the persisted join-time watermark for a bot in a channel (if any).
func (s *Store) GetBotChannelWatermark(ctx context.Context, conversationID, botMemberID string) (*BotChannelWatermark, error) {
	var wm BotChannelWatermark
	var lastWakeAt sql.NullString
	err := s.reader.QueryRowContext(ctx, `
		SELECT conversation_id, bot_member_id, joined_at, high_water_rowid, high_water_seq, last_wake_at, last_wake_seq, updated_at
		FROM im_bot_channel_watermarks
		WHERE conversation_id = ? AND bot_member_id = ?
	`, conversationID, botMemberID).Scan(
		&wm.ConversationID, &wm.BotMemberID, &wm.JoinedAt,
		&wm.HighWaterRowID, &wm.HighWaterSeq, &lastWakeAt, &wm.LastWakeSeq, &wm.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if lastWakeAt.Valid {
		wm.LastWakeAt = lastWakeAt.String
	}
	return &wm, nil
}

// ClaimedWakeBatch represents one primary claimed wake intent plus any sibling pending intents
// for the same bot, conversation, root and sender coalesced into a single wake turn.
type ClaimedWakeBatch struct {
	Primary   WakeIntent
	Coalesced []WakeIntent // All intents in the batch in chronological order (including Primary)
}

// ClaimNextCoalescedWakeBatchFiltered atomically:
//  1. Expires pending intents whose expires_at <= now OR whose message created_at < cutoff (hard lookback cutoff)
//     and advances channel wake watermarks past expired messages without triggering wakes.
//  2. Claims the oldest eligible pending intent for botMemberID as Primary.
//  3. Coalesces other eligible intents with the same bot, conversation, root and sender
//     under the same claimLease, linking them in im_wake_intent_coalesce so finalizing/releasing
//     Primary atomically finalizes/releases the entire coalesced batch.
func (s *Store) ClaimNextCoalescedWakeBatchFiltered(
	ctx context.Context,
	botMemberID, leaseOwner string,
	skipCompany bool,
	now time.Time,
	cutoff time.Time,
) (*ClaimedWakeBatch, error) {
	nowStr := FormatTimestamp(now)
	var cutoffStr string
	if !cutoff.IsZero() {
		cutoffStr = FormatTimestamp(cutoff)
	}

	var batch *ClaimedWakeBatch
	err := s.withWriteTx(ctx, func(tx *sql.Tx) error {
		// 1. Mark expired pending intents (TTL expired OR message older than WakeMaxLookback cutoff)
		//    and advance channel watermarks only when rows actually expire.
		expRes, err := tx.ExecContext(ctx, `
			UPDATE im_wake_intents
			SET status = 'expired', updated_at = ?
			WHERE bot_member_id = ? AND status = 'pending'
			  AND (
				expires_at <= ?
				OR (? <> '' AND EXISTS (
					SELECT 1 FROM im_messages m
					WHERE m.id = im_wake_intents.message_id AND m.created_at < ?
				))
			  )
		`, nowStr, botMemberID, nowStr, cutoffStr, cutoffStr)
		if err != nil {
			return err
		}
		if expN, _ := expRes.RowsAffected(); expN > 0 {
			if expRows, qerr := tx.QueryContext(ctx, `
				SELECT w.conversation_id, m.created_at
				FROM im_wake_intents w
				LEFT JOIN im_messages m ON m.id = w.message_id
				WHERE w.bot_member_id = ? AND w.status = 'expired' AND w.updated_at = ?
			`, botMemberID, nowStr); qerr == nil {
				type expCursor struct {
					convID    string
					createdAt string
				}
				var expiredCursors []expCursor
				for expRows.Next() {
					var ec expCursor
					var ca sql.NullString
					if expRows.Scan(&ec.convID, &ca) == nil {
						if ca.Valid {
							ec.createdAt = ca.String
						}
						expiredCursors = append(expiredCursors, ec)
					}
				}
				_ = expRows.Close()
				for _, ec := range expiredCursors {
					_ = advanceBotChannelWatermarkTx(ctx, tx, ec.convID, botMemberID, ec.createdAt, 0)
				}
			}
		}

		// 2. Select oldest eligible pending intent as Primary.
		selectSQL := `
			SELECT w.id, w.enrollment_id, w.conversation_id, w.message_id, w.bot_member_id,
			       w.local_bot_id, w.is_remote, w.hop_count, w.status, w.expires_at, w.created_at, w.updated_at
			FROM im_wake_intents w
			WHERE w.bot_member_id = ? AND w.status = 'pending'
		`
		if skipCompany {
			selectSQL += `
			  AND w.enrollment_id = ''
			  AND NOT EXISTS (
				SELECT 1 FROM im_entity_scope es
				WHERE es.entity_kind = 'conversation' AND es.entity_id = w.conversation_id AND es.scope = 'company'
			  )
			`
		}
		selectSQL += ` ORDER BY w.created_at ASC, w.rowid ASC LIMIT 1`

		var primary WakeIntent
		var isRem int
		err = tx.QueryRowContext(ctx, selectSQL, botMemberID).Scan(
			&primary.ID, &primary.EnrollmentID, &primary.ConversationID, &primary.MessageID,
			&primary.BotMemberID, &primary.LocalBotID, &isRem, &primary.HopCount,
			&primary.Status, &primary.ExpiresAt, &primary.CreatedAt, &primary.UpdatedAt,
		)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		primary.IsRemote = isRem != 0
		primary.Status = "claimed"

		claimIntentTx := func(wi *WakeIntent) error {
			if _, err := tx.ExecContext(ctx, `
				UPDATE im_wake_intents SET status = 'claimed', updated_at = ? WHERE id = ?
			`, nowStr, wi.ID); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO im_wake_intent_state (intent_id, attempts, lease_owner, claimed_at, dispatched_at)
				VALUES (?, 1, ?, ?, NULL)
				ON CONFLICT(intent_id) DO UPDATE SET
					attempts = im_wake_intent_state.attempts + 1,
					lease_owner = excluded.lease_owner,
					claimed_at = excluded.claimed_at,
					dispatched_at = NULL
			`, wi.ID, leaseOwner, nowStr); err != nil {
				return err
			}
			return tx.QueryRowContext(ctx, `SELECT attempts FROM im_wake_intent_state WHERE intent_id = ?`, wi.ID).Scan(&wi.Attempts)
		}

		if err := claimIntentTx(&primary); err != nil {
			return err
		}

		allIntents := []WakeIntent{primary}

		// 3. Coalesce all sibling pending intents for the same bot, conversation, thread and sender.
		sibSQL := `
			SELECT w.id, w.enrollment_id, w.conversation_id, w.message_id, w.bot_member_id,
			       w.local_bot_id, w.is_remote, w.hop_count, w.status, w.expires_at, w.created_at, w.updated_at
			FROM im_wake_intents w
			WHERE w.bot_member_id = ? AND w.conversation_id = ? AND w.status = 'pending' AND w.id <> ?
			  AND EXISTS (SELECT 1 FROM im_messages a JOIN im_messages b ON b.id=w.message_id
				WHERE a.id=? AND a.sender_member_id=b.sender_member_id
				  AND COALESCE(a.root_id,'')=COALESCE(b.root_id,''))
		`
		if skipCompany {
			sibSQL += ` AND w.enrollment_id = ''`
		}
		sibSQL += ` ORDER BY w.created_at ASC, w.rowid ASC`

		sibRows, err := tx.QueryContext(ctx, sibSQL, botMemberID, primary.ConversationID, primary.ID, primary.MessageID)
		if err != nil {
			return err
		}
		var siblings []WakeIntent
		for sibRows.Next() {
			var sw WakeIntent
			var sRem int
			if err := sibRows.Scan(
				&sw.ID, &sw.EnrollmentID, &sw.ConversationID, &sw.MessageID,
				&sw.BotMemberID, &sw.LocalBotID, &sRem, &sw.HopCount,
				&sw.Status, &sw.ExpiresAt, &sw.CreatedAt, &sw.UpdatedAt,
			); err != nil {
				_ = sibRows.Close()
				return err
			}
			sw.IsRemote = sRem != 0
			sw.Status = "claimed"
			siblings = append(siblings, sw)
		}
		if err := sibRows.Err(); err != nil {
			_ = sibRows.Close()
			return err
		}
		_ = sibRows.Close()

		for i := range siblings {
			if err := claimIntentTx(&siblings[i]); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO im_wake_intent_coalesce (child_intent_id, primary_intent_id, lease_owner)
				VALUES (?, ?, ?)
				ON CONFLICT(child_intent_id) DO UPDATE SET
					primary_intent_id = excluded.primary_intent_id,
					lease_owner = excluded.lease_owner
			`, siblings[i].ID, primary.ID, leaseOwner); err != nil {
				return err
			}
			allIntents = append(allIntents, siblings[i])
		}

		batch = &ClaimedWakeBatch{
			Primary:   primary,
			Coalesced: allIntents,
		}
		return nil
	})
	return batch, err
}

// cascadeCoalescedFinalizeTx finalizes any sibling intents coalesced under primaryIntentID
// in the same SQLite transaction as primary finalization.
func cascadeCoalescedFinalizeTx(ctx context.Context, tx *sql.Tx, primaryIntentID, status string, dispatched bool, dispStr, now string, r Receipt, statusDetail string, meta ReceiptMeta) error {
	rows, err := tx.QueryContext(ctx, `
		SELECT c.child_intent_id, w.message_id, w.bot_member_id, w.is_remote, w.hop_count
		FROM im_wake_intent_coalesce c
		JOIN im_wake_intents w ON w.id = c.child_intent_id
		WHERE c.primary_intent_id = ?
	`, primaryIntentID)
	if err != nil {
		return err
	}
	type childRow struct {
		intentID    string
		messageID   string
		botMemberID string
		isRemote    bool
		hopCount    int
	}
	var children []childRow
	for rows.Next() {
		var cr childRow
		var isRem int
		if err := rows.Scan(&cr.intentID, &cr.messageID, &cr.botMemberID, &isRem, &cr.hopCount); err != nil {
			_ = rows.Close()
			return err
		}
		cr.isRemote = isRem != 0
		children = append(children, cr)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return err
	}
	_ = rows.Close()

	if len(children) == 0 {
		return nil
	}

	var phase, dispatch any
	if r.Phase != nil {
		phase = string(*r.Phase)
	}
	if r.Dispatch != nil {
		dispatch = string(*r.Dispatch)
	}
	var qPos any
	if r.QueuePosition != nil {
		qPos = *r.QueuePosition
	}

	for _, cr := range children {
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO im_receipts (message_id, bot_member_id, phase, dispatch, queue_position, status_detail, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(message_id, bot_member_id) DO UPDATE SET
				phase = CASE
					WHEN im_receipts.phase = 'done' AND excluded.phase = 'picked_up' THEN im_receipts.phase
					ELSE excluded.phase
				END,
				dispatch = CASE
					WHEN im_receipts.phase = 'done' AND excluded.phase = 'picked_up' THEN im_receipts.dispatch
					ELSE excluded.dispatch
				END,
				queue_position = CASE
					WHEN im_receipts.phase = 'done' AND excluded.phase = 'picked_up' THEN im_receipts.queue_position
					ELSE excluded.queue_position
				END,
				status_detail = CASE
					WHEN im_receipts.phase = 'done' AND excluded.phase = 'picked_up' THEN im_receipts.status_detail
					ELSE excluded.status_detail
				END,
				updated_at = excluded.updated_at
		`, cr.messageID, cr.botMemberID, phase, dispatch, qPos, statusDetail, r.UpdatedAt); err != nil {
			return err
		}
		isRemInt := 0
		if cr.isRemote {
			isRemInt = 1
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO im_receipt_meta (message_id, bot_member_id, is_remote, hop_count)
			VALUES (?, ?, ?, ?)
			ON CONFLICT(message_id, bot_member_id) DO UPDATE SET
				is_remote = excluded.is_remote,
				hop_count = excluded.hop_count
		`, cr.messageID, cr.botMemberID, isRemInt, cr.hopCount); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE im_wake_intents SET status = ?, updated_at = ? WHERE id = ? AND status = 'claimed'
		`, status, now, cr.intentID); err != nil {
			return err
		}
		if dispatched {
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO im_wake_intent_state (intent_id, attempts, dispatched_at, completed_at)
				VALUES (?, 1, ?, ?)
				ON CONFLICT(intent_id) DO UPDATE SET
					dispatched_at = COALESCE(im_wake_intent_state.dispatched_at, excluded.dispatched_at),
					completed_at = excluded.completed_at
			`, cr.intentID, dispStr, now); err != nil {
				return err
			}
		} else {
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO im_wake_intent_state (intent_id, attempts, completed_at)
				VALUES (?, 1, ?)
				ON CONFLICT(intent_id) DO UPDATE SET completed_at = excluded.completed_at
			`, cr.intentID, now); err != nil {
				return err
			}
		}
	}
	_, err = tx.ExecContext(ctx, `DELETE FROM im_wake_intent_coalesce WHERE primary_intent_id = ?`, primaryIntentID)
	return err
}

// cascadeCoalescedReleaseTx releases sibling coalesced intents back to 'pending' when
// the primary intent's pre-dispatch claim is released.
func cascadeCoalescedReleaseTx(ctx context.Context, tx *sql.Tx, primaryIntentID, expectedLeaseOwner, nowStr string) error {
	rows, err := tx.QueryContext(ctx, `
		SELECT child_intent_id FROM im_wake_intent_coalesce WHERE primary_intent_id = ? AND lease_owner = ?
	`, primaryIntentID, expectedLeaseOwner)
	if err != nil {
		return err
	}
	var childIDs []string
	for rows.Next() {
		var cid string
		if err := rows.Scan(&cid); err != nil {
			_ = rows.Close()
			return err
		}
		childIDs = append(childIDs, cid)
	}
	_ = rows.Close()
	for _, cid := range childIDs {
		if _, err := tx.ExecContext(ctx, `
			UPDATE im_wake_intents SET status = 'pending', updated_at = ? WHERE id = ? AND status = 'claimed'
		`, nowStr, cid); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE im_wake_intent_state
			SET attempts = CASE WHEN attempts > 0 THEN attempts - 1 ELSE 0 END,
			    lease_owner = '',
			    claimed_at = NULL
			WHERE intent_id = ? AND lease_owner = ? AND dispatched_at IS NULL
		`, cid, expectedLeaseOwner); err != nil {
			return err
		}
	}
	_, err = tx.ExecContext(ctx, `DELETE FROM im_wake_intent_coalesce WHERE primary_intent_id = ? AND lease_owner = ?`, primaryIntentID, expectedLeaseOwner)
	return err
}

// cascadeCoalescedCompleteTx marks sibling coalesced intents with terminal status when
// an early undispatched failure occurs on the primary intent.
func cascadeCoalescedCompleteTx(ctx context.Context, tx *sql.Tx, primaryIntentID, expectedLeaseOwner, status, nowStr string) error {
	rows, err := tx.QueryContext(ctx, `
		SELECT child_intent_id FROM im_wake_intent_coalesce WHERE primary_intent_id = ? AND lease_owner = ?
	`, primaryIntentID, expectedLeaseOwner)
	if err != nil {
		return err
	}
	var childIDs []string
	for rows.Next() {
		var cid string
		if err := rows.Scan(&cid); err != nil {
			_ = rows.Close()
			return err
		}
		childIDs = append(childIDs, cid)
	}
	_ = rows.Close()
	for _, cid := range childIDs {
		if _, err := tx.ExecContext(ctx, `
			UPDATE im_wake_intents SET status = ?, updated_at = ? WHERE id = ? AND status = 'claimed'
		`, status, nowStr, cid); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE im_wake_intent_state SET completed_at = ? WHERE intent_id = ? AND lease_owner = ?
		`, nowStr, cid, expectedLeaseOwner); err != nil {
			return err
		}
	}
	_, err = tx.ExecContext(ctx, `DELETE FROM im_wake_intent_coalesce WHERE primary_intent_id = ? AND lease_owner = ?`, primaryIntentID, expectedLeaseOwner)
	return err
}

// --- Bot On-Demand Channel/DM History Access (for pa.channel.read / post / reply / react) ---

// BotChannelHistoryResponse is the structured response returned to pa.channel.read.
// Messages is one page in time order, HasMore means that older ones exist, and
// NextCursor reads the page before this one. Root is the message that started a
// thread, when a read without a cursor does not have it in Messages.
type BotChannelHistoryResponse struct {
	ConversationID string    `json:"conversation_id"`
	Kind           string    `json:"kind"`
	Name           *string   `json:"name,omitempty"`
	Messages       []Message `json:"messages"`
	HasMore        bool      `json:"has_more"`
	NextCursor     string    `json:"next_cursor,omitempty"`
	Root           *Message  `json:"root,omitempty"`
}

// ReadChannelHistoryForBot allows a local bot member to read full conversation history
// (including historical messages prior to the bot's join-time watermark or WakeMaxLookback cutoff)
// on demand via `pa.channel.read`.
func (s *Service) ReadChannelHistoryForBot(ctx context.Context, localBotID, conversationID, rootID, cursor string, limit int) (BotChannelHistoryResponse, error) {
	if !ValidateLocalBotID(localBotID) {
		return BotChannelHistoryResponse{}, NewHostError(HostErrInvalidArgument, errors.New("invalid local_bot_id"))
	}
	botMemberID := "bot_" + localBotID
	bot, err := s.store.GetMember(ctx, botMemberID)
	if err != nil {
		return BotChannelHistoryResponse{}, NewHostError(HostErrUnavailable, err)
	}
	if bot == nil {
		return BotChannelHistoryResponse{}, NewHostError(HostErrNotFound, errors.New("bot member not found"))
	}
	if !ValidateEntityID(conversationID) {
		return BotChannelHistoryResponse{}, NewHostError(HostErrInvalidArgument, errors.New("invalid conversation_id"))
	}
	conv, err := s.store.GetConversation(ctx, conversationID)
	if err != nil || conv == nil {
		return BotChannelHistoryResponse{}, NewHostError(HostErrNotFound, err)
	}
	okMember, err := s.store.IsConversationMember(ctx, conv.ID, bot.ID)
	if err != nil {
		return BotChannelHistoryResponse{}, NewHostError(HostErrUnavailable, err)
	}
	if !okMember {
		return BotChannelHistoryResponse{}, NewHostError(HostErrNotFound, errors.New("bot is not a member of conversation"))
	}
	if limit <= 0 {
		limit = DefaultPageLimit
	}
	if limit > MaxPageLimit {
		limit = MaxPageLimit
	}
	page := Page{
		BeforeID: strings.TrimSpace(cursor),
		Limit:    limit,
	}
	rootID = strings.TrimSpace(rootID)
	res, err := s.store.ListMessages(ctx, conv.ID, rootID, page)
	if err != nil {
		return BotChannelHistoryResponse{}, err
	}
	out := BotChannelHistoryResponse{
		ConversationID: conv.ID,
		Kind:           string(conv.Kind),
		Name:           conv.Name,
		Messages:       res.Messages,
		HasMore:        res.HasMore,
	}
	if res.HasMore && len(res.Messages) > 0 {
		out.NextCursor = res.Messages[0].ID
	}
	// This store lists the replies of a thread without its root.
	if rootID != "" && page.BeforeID == "" {
		root, err := s.store.GetMessage(ctx, rootID)
		if err != nil {
			return BotChannelHistoryResponse{}, NewHostError(HostErrUnavailable, err)
		}
		if root != nil && root.ConversationID == conv.ID {
			out.Root = root
		}
	}
	return out, nil
}
