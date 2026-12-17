package im

import (
	"context"
	"database/sql"
	"strings"
)

func validReadID(id string) bool {
	return ValidateEntityID(strings.TrimPrefix(id, "pa-entry:"))
}

type ChannelAttention struct {
	Unread        int
	Busy          bool
	UnreadThreads map[string]bool
	LastID        string
}

func (s *Service) attentionOwnerIDs() []string {
	return DedupStrings(append(s.ownerMemberIDs(), defaultLocalOwnerID, "local_owner"))
}

func sqlPlaceholders(n int) string {
	if n <= 0 {
		return ""
	}
	return strings.Repeat("?,", n-1) + "?"
}

// Use the same (created_at,rowid) ordering as ListMessages, including timestamp ties.
func (s *Service) ChannelAttention(ctx context.Context, cid, root string) (ChannelAttention, error) {
	a := ChannelAttention{UnreadThreads: map[string]bool{}}
	owners := s.attentionOwnerIDs()
	ownerIn := sqlPlaceholders(len(owners))
	ownerArgs := make([]any, len(owners))
	for i, id := range owners {
		ownerArgs[i] = id
	}

	headArgs := make([]any, 0, len(ownerArgs)+2)
	headArgs = append(headArgs, cid)
	headArgs = append(headArgs, ownerArgs...)
	headArgs = append(headArgs, cid)
	err := s.store.reader.QueryRowContext(ctx, `
 SELECT COALESCE((
   SELECT rc.last_read_message_id
   FROM im_read_cursors rc
   JOIN im_messages rm ON rm.id=rc.last_read_message_id AND rm.conversation_id=rc.conversation_id
   WHERE rc.conversation_id=? AND rc.member_id IN (`+ownerIn+`)
   ORDER BY rm.created_at DESC, rm.rowid DESC
   LIMIT 1
 ), ''),
 EXISTS(SELECT 1 FROM im_receipts r JOIN im_messages m ON r.message_id=m.id
 WHERE m.conversation_id=? AND r.phase IN ('picked_up','thinking','working','delegating') AND r.dispatch IS NULL)`, headArgs...).Scan(&a.LastID, &a.Busy)
	if err != nil {
		return a, err
	}

	countArgs := make([]any, 0, len(ownerArgs)*2+3)
	countArgs = append(countArgs, cid)
	countArgs = append(countArgs, ownerArgs...)
	countArgs = append(countArgs, a.LastID, cid)
	countArgs = append(countArgs, ownerArgs...)
	rows, err := s.store.reader.QueryContext(ctx, `
 WITH owner_tr AS (
   SELECT root_id, last_id FROM (
     SELECT t.root_id, t.last_id,
            ROW_NUMBER() OVER (
              PARTITION BY t.root_id
              ORDER BY CASE WHEN t.last_id=t.root_id THEN 0 ELSE 1 END DESC, tm.created_at DESC, tm.rowid DESC
            ) AS rn
     FROM im_thread_reads t
     JOIN im_messages tm ON tm.id=t.last_id AND tm.conversation_id=?
     WHERE t.member_id IN (`+ownerIn+`)
   ) WHERE rn=1
 )
 SELECT COALESCE(m.root_id,''),count(*) FROM im_messages m
 LEFT JOIN owner_tr t ON t.root_id=m.root_id
 LEFT JOIN im_messages c ON c.id=CASE WHEN m.root_id IS NULL THEN ? ELSE t.last_id END AND c.conversation_id=m.conversation_id
 WHERE m.conversation_id=? AND m.sender_member_id NOT IN (`+ownerIn+`)
 AND (c.id IS NULL OR (m.root_id IS NOT NULL AND c.id=m.root_id) OR (m.created_at,m.rowid)>(c.created_at,c.rowid))
 GROUP BY m.root_id`, countArgs...)
	if err != nil {
		return a, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var n int
		if err := rows.Scan(&id, &n); err != nil {
			return a, err
		}
		if id == "" {
			a.Unread = n
		} else {
			a.UnreadThreads[id] = true
		}
	}
	if err := rows.Err(); err != nil {
		return a, err
	}
	if root != "" {
		threadArgs := make([]any, 0, len(ownerArgs)+1)
		threadArgs = append(threadArgs, root)
		threadArgs = append(threadArgs, ownerArgs...)
		err = s.store.reader.QueryRowContext(ctx, `
 SELECT COALESCE((
   SELECT t.last_id
   FROM im_thread_reads t
   JOIN im_messages tm ON tm.id=t.last_id
   WHERE t.root_id=? AND t.member_id IN (`+ownerIn+`)
   ORDER BY CASE WHEN t.last_id=t.root_id THEN 0 ELSE 1 END DESC, tm.created_at DESC, tm.rowid DESC
   LIMIT 1
 ), '')`, threadArgs...).Scan(&a.LastID)
	}
	return a, err
}

// Resolve absolute positions rather than indexing the latest page: arrivals after
// rendering must never be marked read by an earlier visibility acknowledgement.
func (s *Service) AckChannel(ctx context.Context, cid, root string, seq int) error {
	if seq < 1 || !ValidateEntityID(cid) || (root != "" && !validReadID(root)) {
		return NewHostError(HostErrInvalidArgument, nil)
	}
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return err
	}
	if err := s.checkConversationAccess(ctx, cid); err != nil {
		return err
	}
	id := root
	offset := seq - 1
	if root != "" {
		offset--
	}
	if offset >= 0 {
		err := s.store.reader.QueryRowContext(ctx, `SELECT id FROM im_messages WHERE conversation_id=? AND root_id IS NULLIF(?,'') ORDER BY created_at,rowid LIMIT 1 OFFSET ?`, cid, root, offset).Scan(&id)
		if err == sql.ErrNoRows {
			return NewHostError(HostErrInvalidArgument, nil)
		}
		if err != nil {
			return err
		}
	}
	if root == "" {
		_, err := s.MarkRead(ctx, cid, id)
		return err
	}
	_, _, guard, post, err := s.guardCompanyMutation(ctx, cid)
	if err != nil {
		return err
	}
	owners := s.ownerMemberIDs()
	err = s.store.withWriteTx(guard, func(tx *sql.Tx) error {
		var exists bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM im_messages WHERE id=? AND conversation_id=? AND root_id IS NULL)`, root, cid).Scan(&exists); err != nil {
			return err
		}
		if !exists {
			return NewHostError(HostErrNotFound, nil)
		}
		for _, memberID := range owners {
			if _, err := tx.ExecContext(ctx, `INSERT INTO im_thread_reads(root_id,member_id,last_id) VALUES(?,?,?)
 ON CONFLICT(root_id,member_id) DO UPDATE SET last_id=excluded.last_id
 WHERE im_thread_reads.last_id=excluded.root_id OR (excluded.last_id<>excluded.root_id AND
 (SELECT created_at,rowid FROM im_messages WHERE id=excluded.last_id) >
 (SELECT created_at,rowid FROM im_messages WHERE id=im_thread_reads.last_id))`, root, memberID, id); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	if post != nil {
		done, err := post()
		if err != nil {
			return err
		}
		defer done()
	}
	s.broadcastChanged("read", cid)
	return nil
}

func (s *Store) DeletedPABot(ctx context.Context, id string) (bool, error) {
	var deleted bool
	err := s.reader.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM pa_bots WHERE id=? AND deleted_at IS NOT NULL)`, id).Scan(&deleted)
	if err != nil && strings.Contains(err.Error(), "no such table: pa_bots") {
		return false, nil
	}
	return deleted, err
}

type LocalPhase struct {
	EntryID string       `json:"entryId"`
	BotID   string       `json:"botId"`
	Phase   ReceiptPhase `json:"phase"`
}

func (s *Service) ReceiptBotID(ctx context.Context, member string) string {
	m, err := s.store.GetMemberLite(ctx, member)
	if err == nil && m != nil && m.IsLocal {
		if m.LocalBotID != "" {
			return m.LocalBotID
		}
		return strings.TrimPrefix(member, "bot_")
	}
	return member
}

// Discovery is read-only. Project unregistered PA bots before applying the
// same machine policy and search filters as registered members.
func (s *Service) dmMembers(ctx context.Context, members []Member) ([]Member, error) {
	rows, err := s.store.reader.QueryContext(ctx, `SELECT id,COALESCE(name,''),deleted_at IS NOT NULL FROM pa_bots`)
	if err != nil {
		if strings.Contains(err.Error(), "no such table: pa_bots") {
			return members, nil
		}
		return nil, err
	}
	defer rows.Close()
	known := map[string]bool{}
	deleted := map[string]bool{}
	for _, m := range members {
		known[m.ID] = true
	}
	for rows.Next() {
		var id, name string
		var gone bool
		if err := rows.Scan(&id, &name, &gone); err != nil {
			return nil, err
		}
		mid := "bot_" + id
		if gone {
			deleted[mid] = true
			continue
		}
		if known[mid] || !ValidateEntityID(mid) || !ValidateLocalBotID(id) {
			continue
		}
		if name == "" {
			name = id
		}
		host := "This Mac"
		handle := "bot-" + strings.ToLower(strings.ReplaceAll(id, "_", "-"))
		members = append(members, Member{ID: mid, LocalBotID: id, DisplayName: name, Handle: handle[:min(len(handle), 32)], IsLocal: true, HostLabel: &host, Kind: MemberKindBot, Status: MemberStatusActive})
	}
	out := members[:0]
	for _, m := range members {
		if !m.IsLocal || !deleted[m.ID] {
			out = append(out, m)
		}
	}
	return out, rows.Err()
}

func (s *Service) openDMTarget(ctx context.Context, member, bot, machine string) (Conversation, error) {
	if bot != "" {
		if !ValidateLocalBotID(bot) {
			return Conversation{}, NewHostError(HostErrInvalidArgument, nil)
		}
		member = "bot_" + bot
	}
	localID := strings.TrimPrefix(member, "bot_")
	_, active := s.store.LookupActiveLocalPABot(ctx, localID)
	if bot != "" && !active {
		return Conversation{}, NewHostError(HostErrNotFound, nil)
	}
	if active && member == "bot_"+localID {
		m, err := s.resolveBotMember(ctx, member)
		if err != nil {
			return Conversation{}, err
		}
		if !m.IsLocal || m.ID != member {
			return Conversation{}, NewHostError(HostErrNotFound, nil)
		}
		bot = localID
	} else if member != localID {
		deleted, err := s.store.DeletedPABot(ctx, localID)
		if err != nil {
			return Conversation{}, err
		}
		if deleted {
			return Conversation{}, NewHostError(HostErrNotFound, nil)
		}
	}
	conv, err := s.OpenDMForMachine(ctx, member, machine)
	if err != nil || bot == "" {
		return conv, err
	}
	err = s.store.withWriteTx(withCompanyWriteGuard(ctx, s.closingWriteGuard()), func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `UPDATE pa_bots SET im_member_id=? WHERE id=? AND deleted_at IS NULL AND COALESCE(im_member_id,'')=''`, member, bot)
		return err
	})
	return conv, err
}
