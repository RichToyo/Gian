package im

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"
)

const DefaultLocalMachineID = "local_machine"

// LocalMachineID returns the stable machine/device identifier used for evaluating
// private bot DM access control on this host.
func (s *Service) LocalMachineID() string {
	s.mu.RLock()
	dev := s.selfDevice
	local := s.localMachineID
	s.mu.RUnlock()
	if strings.TrimSpace(dev) != "" {
		return strings.TrimSpace(dev)
	}
	if strings.TrimSpace(local) != "" {
		return strings.TrimSpace(local)
	}
	return DefaultLocalMachineID
}

// localMachineIDSet returns all machine/device identifiers that represent this local host
// (both the configured LocalMachineID and any enrolled company device_id).
func (s *Service) localMachineIDSet() map[string]bool {
	s.mu.RLock()
	dev := strings.TrimSpace(s.selfDevice)
	local := strings.TrimSpace(s.localMachineID)
	s.mu.RUnlock()
	out := map[string]bool{}
	if local != "" {
		out[local] = true
	} else {
		out[DefaultLocalMachineID] = true
	}
	if dev != "" {
		out[dev] = true
	}
	return out
}

// SyncMode reports the current unified IM data synchronization mode:
//   - cloud_authoritative: enrolled and connected/syncing to the Gian-IM cloud server
//   - offline_fallback: enrolled but cloud server is disconnected/unreachable (local SQLite fallback + outbox backfill)
//   - local_only: not enrolled or company IM disabled
func (s *Service) SyncMode(ctx context.Context) SyncMode {
	_ = ctx
	enrolled, held, _, _, _, connState := s.identitySnapshot()
	if !enrolled {
		return SyncModeLocalOnly
	}
	if !held && (connState == ConnConnected || connState == ConnSyncing) {
		return SyncModeCloudAuthoritative
	}
	return SyncModeOfflineFallback
}

// --- Store persistence for Pillar 2 (im_bot_dm_policy) ---

func upsertBotDMPolicyTx(ctx context.Context, tx *sql.Tx, policy BotDMPolicy, now string) error {
	vis := policy.Visibility
	if vis == "" {
		vis = BotDMVisibilityPrivate
	}
	allowed := DedupStrings(policy.AllowedMachineIDs)
	allowedJSON, err := json.Marshal(allowed)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `
		INSERT INTO im_bot_dm_policy (bot_member_id, dm_visibility, allowed_machines_json, host_machine_id, updated_at)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(bot_member_id) DO UPDATE SET
			dm_visibility = excluded.dm_visibility,
			allowed_machines_json = excluded.allowed_machines_json,
			host_machine_id = CASE WHEN excluded.host_machine_id <> '' THEN excluded.host_machine_id ELSE im_bot_dm_policy.host_machine_id END,
			updated_at = excluded.updated_at
	`, policy.BotMemberID, string(vis), string(allowedJSON), strings.TrimSpace(policy.HostMachineID), now)
	return err
}

func ensureDefaultBotDMPolicyTx(ctx context.Context, tx *sql.Tx, botMemberID, hostMachineID, now string) error {
	_, err := tx.ExecContext(ctx, `
		INSERT INTO im_bot_dm_policy (bot_member_id, dm_visibility, allowed_machines_json, host_machine_id, updated_at)
		VALUES (?, 'private', '[]', ?, ?)
		ON CONFLICT(bot_member_id) DO NOTHING
	`, botMemberID, strings.TrimSpace(hostMachineID), now)
	return err
}

func (s *Store) UpsertBotDMPolicy(ctx context.Context, policy BotDMPolicy) (BotDMPolicy, error) {
	now := FormatTimestamp(time.Now())
	if policy.Visibility == "" {
		policy.Visibility = BotDMVisibilityPrivate
	}
	policy.AllowedMachineIDs = DedupStrings(policy.AllowedMachineIDs)
	policy.HostMachineID = strings.TrimSpace(policy.HostMachineID)
	policy.UpdatedAt = now
	if err := s.withWriteTx(ctx, func(tx *sql.Tx) error {
		return upsertBotDMPolicyTx(ctx, tx, policy, now)
	}); err != nil {
		return BotDMPolicy{}, err
	}
	return s.GetBotDMPolicy(ctx, policy.BotMemberID)
}

func (s *Store) GetBotDMPolicy(ctx context.Context, botMemberID string) (BotDMPolicy, error) {
	var p BotDMPolicy
	var visStr, allowedJSON string
	err := s.reader.QueryRowContext(ctx, `
		SELECT bot_member_id, dm_visibility, allowed_machines_json, host_machine_id, updated_at
		FROM im_bot_dm_policy
		WHERE bot_member_id = ?
	`, botMemberID).Scan(&p.BotMemberID, &visStr, &allowedJSON, &p.HostMachineID, &p.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return BotDMPolicy{
			BotMemberID:       botMemberID,
			Visibility:        BotDMVisibilityPrivate,
			AllowedMachineIDs: []string{},
		}, nil
	}
	if err != nil {
		return BotDMPolicy{}, err
	}
	p.Visibility = BotDMVisibility(visStr)
	if p.Visibility == "" {
		p.Visibility = BotDMVisibilityPrivate
	}
	var allowed []string
	if allowedJSON != "" {
		_ = json.Unmarshal([]byte(allowedJSON), &allowed)
	}
	p.AllowedMachineIDs = DedupStrings(allowed)
	return p, nil
}

func (s *Store) EnsureDefaultBotDMPolicy(ctx context.Context, botMemberID, hostMachineID string) error {
	now := FormatTimestamp(time.Now())
	return s.withWriteTx(ctx, func(tx *sql.Tx) error {
		return ensureDefaultBotDMPolicyTx(ctx, tx, botMemberID, hostMachineID, now)
	})
}

func (s *Store) IsBotMemberOfAnyChannel(ctx context.Context, botMemberID, activeEnrollmentID string) (bool, error) {
	var (
		count int
		err   error
	)
	if activeEnrollmentID != "" {
		err = s.reader.QueryRowContext(ctx, `
			SELECT COUNT(1)
			FROM im_conversation_members cm
			JOIN im_conversations c ON c.id = cm.conversation_id
			LEFT JOIN im_entity_scope es ON es.entity_kind = 'conversation' AND es.entity_id = c.id
			WHERE cm.member_id = ?
			  AND c.kind = 'channel'
			  AND (COALESCE(es.scope, 'local') = 'local' OR (es.scope = 'company' AND es.enrollment_id = ?))
		`, botMemberID, activeEnrollmentID).Scan(&count)
	} else {
		err = s.reader.QueryRowContext(ctx, `
			SELECT COUNT(1)
			FROM im_conversation_members cm
			JOIN im_conversations c ON c.id = cm.conversation_id
			LEFT JOIN im_entity_scope es ON es.entity_kind = 'conversation' AND es.entity_id = c.id
			WHERE cm.member_id = ?
			  AND c.kind = 'channel'
			  AND COALESCE(es.scope, 'local') = 'local'
		`, botMemberID).Scan(&count)
	}
	return count > 0, err
}

func (s *Store) ListAllScopedChannels(ctx context.Context, activeEnrollmentID string) ([]Conversation, error) {
	var (
		rows *sql.Rows
		err  error
	)
	if activeEnrollmentID != "" {
		rows, err = s.reader.QueryContext(ctx, `
			SELECT c.id
			FROM im_conversations c
			LEFT JOIN im_entity_scope es ON es.entity_kind = 'conversation' AND es.entity_id = c.id
			WHERE c.kind = 'channel'
			  AND (COALESCE(es.scope, 'local') = 'local' OR (es.scope = 'company' AND es.enrollment_id = ?))
			ORDER BY c.name ASC, c.id ASC
		`, activeEnrollmentID)
	} else {
		rows, err = s.reader.QueryContext(ctx, `
			SELECT c.id
			FROM im_conversations c
			LEFT JOIN im_entity_scope es ON es.entity_kind = 'conversation' AND es.entity_id = c.id
			WHERE c.kind = 'channel'
			  AND COALESCE(es.scope, 'local') = 'local'
			ORDER BY c.name ASC, c.id ASC
		`)
	}
	if err != nil {
		return nil, err
	}
	var cids []string
	for rows.Next() {
		var cid string
		if err := rows.Scan(&cid); err != nil {
			_ = rows.Close()
			return nil, err
		}
		cids = append(cids, cid)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	out := make([]Conversation, 0, len(cids))
	for _, cid := range cids {
		if conv, gerr := s.GetConversation(ctx, cid); gerr == nil && conv != nil {
			out = append(out, *conv)
		}
	}
	return out, nil
}

// parseBotDMPolicyFromMetadata extracts optional DM policy metadata from a remote WireMember.
func parseBotDMPolicyFromMetadata(wm WireMember, canonicalMemberID string) *BotDMPolicy {
	if wm.Kind != MemberKindBot {
		return nil
	}
	policy := BotDMPolicy{
		BotMemberID:       canonicalMemberID,
		Visibility:        BotDMVisibilityPrivate,
		AllowedMachineIDs: []string{},
	}
	if wm.HostDeviceID != nil && strings.TrimSpace(*wm.HostDeviceID) != "" {
		policy.HostMachineID = strings.TrimSpace(*wm.HostDeviceID)
	}
	if len(wm.Metadata) > 0 {
		var meta struct {
			DMVisibility      string   `json:"dm_visibility"`
			AllowedMachineIDs []string `json:"allowed_machine_ids"`
			HostMachineID     string   `json:"host_machine_id"`
		}
		if json.Unmarshal(wm.Metadata, &meta) == nil {
			switch BotDMVisibility(strings.ToLower(strings.TrimSpace(meta.DMVisibility))) {
			case BotDMVisibilityPublic:
				policy.Visibility = BotDMVisibilityPublic
			case BotDMVisibilityPrivate:
				policy.Visibility = BotDMVisibilityPrivate
			}
			if len(meta.AllowedMachineIDs) > 0 {
				policy.AllowedMachineIDs = DedupStrings(meta.AllowedMachineIDs)
			}
			if strings.TrimSpace(meta.HostMachineID) != "" {
				policy.HostMachineID = strings.TrimSpace(meta.HostMachineID)
			}
		}
	}
	return &policy
}

// --- Service Pillar 2: Private Bot DM Machine ACL + Full Channel Visibility ---

// resolveBotMember resolves a bot member by canonical member ID (`bot_<uuid>` or remote ID)
// or by bare local PA bot UUID (`<uuid>`), lazily registering active local PA bots if needed.
func (s *Service) resolveBotMember(ctx context.Context, rawID string) (*Member, error) {
	id := strings.TrimSpace(rawID)
	if !ValidateEntityID(id) {
		return nil, NewHostError(HostErrInvalidArgument, errors.New("invalid bot_member_id"))
	}
	m, err := s.store.GetMember(ctx, id)
	if err != nil {
		return nil, NewHostError(HostErrUnavailable, err)
	}
	if m == nil && !strings.HasPrefix(id, "bot_") {
		m, err = s.store.GetMember(ctx, "bot_"+id)
		if err != nil {
			return nil, NewHostError(HostErrUnavailable, err)
		}
	}
	if m == nil {
		bareID := strings.TrimPrefix(id, "bot_")
		m, err = s.store.GetMemberByLocalBotID(ctx, bareID)
		if err != nil {
			return nil, NewHostError(HostErrUnavailable, err)
		}
		if m == nil {
			if name, ok := s.store.LookupActiveLocalPABot(ctx, bareID); ok {
				display := name
				if display == "" {
					display = bareID
				}
				handle := SanitizeBotHandle(display, bareID)
				if reg, rerr := s.RegisterLocalBot(ctx, bareID, handle, display); rerr == nil {
					m = &reg
				}
			}
		}
	}
	if m == nil || m.Kind != MemberKindBot {
		return nil, NewHostError(HostErrNotFound, errors.New("bot member not found"))
	}
	return m, nil
}

// SetBotDMPolicy configures machine/device-level DM access control for a bot.
// Note: This policy ONLY governs DM access; once a bot joins any channel, it is
// unconditionally visible inside that channel.
func (s *Service) SetBotDMPolicy(ctx context.Context, botMemberID string, policy BotDMPolicy) (BotDMPolicy, error) {
	if s.isClosing() {
		return BotDMPolicy{}, NewHostError(HostErrBusy, errors.New("service is closing"))
	}
	if policy.Visibility != BotDMVisibilityPrivate && policy.Visibility != BotDMVisibilityPublic {
		return BotDMPolicy{}, NewHostError(HostErrInvalidArgument, errors.New("dm_visibility must be private or public"))
	}
	m, err := s.resolveBotMember(ctx, botMemberID)
	if err != nil {
		return BotDMPolicy{}, err
	}
	policy.BotMemberID = m.ID
	if strings.TrimSpace(policy.HostMachineID) == "" && m.IsLocal {
		policy.HostMachineID = s.LocalMachineID()
	}
	saved, err := s.store.UpsertBotDMPolicy(withCompanyWriteGuard(ctx, s.closingWriteGuard()), policy)
	if err != nil {
		return BotDMPolicy{}, preserveHostError(err, HostErrUnavailable)
	}
	return saved, nil
}

// GetBotDMPolicy returns the DM machine/device access policy for a bot.
func (s *Service) GetBotDMPolicy(ctx context.Context, botMemberID string) (BotDMPolicy, error) {
	m, err := s.resolveBotMember(ctx, botMemberID)
	if err != nil {
		return BotDMPolicy{}, err
	}
	p, err := s.store.GetBotDMPolicy(ctx, m.ID)
	if err != nil {
		return BotDMPolicy{}, NewHostError(HostErrUnavailable, err)
	}
	if p.HostMachineID == "" && m.IsLocal {
		p.HostMachineID = s.LocalMachineID()
	}
	return p, nil
}

// CanMachineDMBot reports whether requesterMachineID is allowed to discover/open a DM
// with member. Non-bot members are always allowed. Private bots allow their host machine
// (including local host IDs for local bots) and any explicitly allowlisted machine IDs.
func (s *Service) CanMachineDMBot(ctx context.Context, member Member, requesterMachineID string) (bool, error) {
	if member.Kind != MemberKindBot {
		return true, nil
	}
	p, err := s.store.GetBotDMPolicy(ctx, member.ID)
	if err != nil {
		return false, err
	}
	if p.Visibility == BotDMVisibilityPublic {
		return true, nil
	}
	reqID := strings.TrimSpace(requesterMachineID)
	localSet := s.localMachineIDSet()
	if reqID == "" {
		reqID = s.LocalMachineID()
	}
	if p.HostMachineID != "" && reqID == p.HostMachineID {
		return true, nil
	}
	if member.IsLocal && localSet[reqID] {
		return true, nil
	}
	for _, allowed := range p.AllowedMachineIDs {
		if strings.TrimSpace(allowed) == reqID {
			return true, nil
		}
	}
	return false, nil
}

// canMachineDMBotTx evaluates Private Bot DM machine ACL inside an active SQLite transaction
// (used for incoming remote DM wake filtering).
func canMachineDMBotTx(ctx context.Context, tx *sql.Tx, botMemberID, senderDeviceID string, isLocalBot, isOwnerSelf bool, localMachines map[string]bool) bool {
	var visStr, allowedJSON, hostMachine string
	err := tx.QueryRowContext(ctx, `
		SELECT dm_visibility, allowed_machines_json, host_machine_id
		FROM im_bot_dm_policy WHERE bot_member_id = ?
	`, botMemberID).Scan(&visStr, &allowedJSON, &hostMachine)
	if errors.Is(err, sql.ErrNoRows) {
		// No explicit policy row -> default allow for local/own device or empty local sender.
		if senderDeviceID == "" || localMachines[senderDeviceID] {
			return true
		}
		// Backward-compatible default when remote bot has no explicit policy row yet unless host_machine_id set.
		return true
	}
	if err != nil {
		return false
	}
	if BotDMVisibility(visStr) == BotDMVisibilityPublic {
		return true
	}
	reqID := strings.TrimSpace(senderDeviceID)
	if reqID == "" {
		return true
	}
	if isOwnerSelf && strings.HasPrefix(reqID, "webdev_") {
		return true
	}
	if hostMachine != "" && reqID == hostMachine {
		return true
	}
	if isLocalBot && localMachines[reqID] {
		return true
	}
	var allowed []string
	if allowedJSON != "" {
		_ = json.Unmarshal([]byte(allowedJSON), &allowed)
	}
	for _, a := range allowed {
		if strings.TrimSpace(a) == reqID {
			return true
		}
	}
	return false
}

// ListChannelMembers exposes EVERY member joined to conversationID — including private bots —
// because joining any channel makes a bot visible to all channel members regardless of DM privacy.
func (s *Service) ListChannelMembers(ctx context.Context, conversationID string) ([]Member, error) {
	if !ValidateEntityID(conversationID) {
		return nil, NewHostError(HostErrInvalidArgument, errors.New("invalid conversation id"))
	}
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return nil, err
	}
	if err := s.checkConversationAccess(ctx, conversationID); err != nil {
		return nil, err
	}
	members, err := s.store.ListConversationMembers(ctx, conversationID)
	if err != nil {
		return nil, NewHostError(HostErrUnavailable, err)
	}
	return members, nil
}

// ListMembersForMachine returns directory members visible to requesterMachineID:
// all humans, all bots that allow DM from requesterMachineID, AND every private bot
// that has joined any channel (since channel membership makes the bot visible).
func (s *Service) ListMembersForMachine(ctx context.Context, requesterMachineID string) (MembersResponse, error) {
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return MembersResponse{}, err
	}
	enrID := s.activeEnrollmentForReads()
	list, err := s.store.ListMembersScoped(ctx, enrID)
	if err != nil {
		return MembersResponse{}, NewHostError(HostErrUnavailable, err)
	}
	reqID := strings.TrimSpace(requesterMachineID)
	if reqID == "" {
		reqID = s.LocalMachineID()
	}
	visible := make([]Member, 0, len(list))
	for _, m := range list {
		if m.Kind != MemberKindBot {
			visible = append(visible, m)
			continue
		}
		if canDM, cerr := s.CanMachineDMBot(ctx, m, reqID); cerr == nil && canDM {
			visible = append(visible, m)
			continue
		}
		// Pillar 2: If the bot joined ANY channel, it is NEVER hidden in channel/directory queries!
		if inCh, ierr := s.store.IsBotMemberOfAnyChannel(ctx, m.ID, enrID); ierr == nil && inCh {
			visible = append(visible, m)
		}
	}
	return MembersResponse{Members: visible}, nil
}

// MaxRemoteBotsList matches @gian/shared MAX_REMOTE_BOTS_LIST so Host never emits
// a remote-bot directory payload exceeding the client schema bound.
const MaxRemoteBotsList = 1000

// RemoteBotDirectoryEntry represents an active remote Company IM bot hosted on
// another device/machine, enriched with its host device ID and live connection state.
type RemoteBotDirectoryEntry struct {
	Member       Member
	HostDeviceID string
	Connected    bool
}

// ListRemoteBots returns all active remote bots hosted on other devices within
// the active Company IM enrollment. When Company IM is not enrolled (or disabled),
// it returns an empty slice without error. Unlike DM discovery, channel invitation
// exposes all active company bots regardless of DM privacy settings.
func (s *Service) ListRemoteBots(ctx context.Context) ([]RemoteBotDirectoryEntry, error) {
	enrolled, held, enrID, _, _, connState := s.identitySnapshot()
	if !enrolled || enrID == "" {
		return []RemoteBotDirectoryEntry{}, nil
	}
	list, err := s.store.ListMembersScoped(ctx, enrID)
	if err != nil {
		return nil, NewHostError(HostErrUnavailable, err)
	}
	connected := !held && (connState == ConnConnected || connState == ConnSyncing)
	localMachines := s.localMachineIDSet()
	seenID := make(map[string]bool, len(list))
	seenRemote := make(map[string]bool, len(list))
	out := make([]RemoteBotDirectoryEntry, 0, len(list))
	for _, m := range list {
		if m.Kind != MemberKindBot || m.Status != MemberStatusActive {
			continue
		}
		if m.IsLocal || strings.TrimSpace(m.LocalBotID) != "" {
			continue
		}
		if seenID[m.ID] {
			continue
		}
		remoteKey := strings.TrimSpace(m.RemoteID)
		if remoteKey != "" && seenRemote[remoteKey] {
			continue
		}
		policy, _ := s.store.GetBotDMPolicy(ctx, m.ID)
		hostDeviceID := strings.TrimSpace(policy.HostMachineID)
		if hostDeviceID != "" && localMachines[hostDeviceID] {
			continue
		}
		seenID[m.ID] = true
		if remoteKey != "" {
			seenRemote[remoteKey] = true
		}
		out = append(out, RemoteBotDirectoryEntry{
			Member:       m,
			HostDeviceID: hostDeviceID,
			Connected:    connected,
		})
	}
	sort.SliceStable(out, func(i, j int) bool {
		li := strings.ToLower(strings.TrimSpace(out[i].Member.DisplayName))
		lj := strings.ToLower(strings.TrimSpace(out[j].Member.DisplayName))
		if li != lj {
			return li < lj
		}
		return out[i].Member.ID < out[j].Member.ID
	})
	if len(out) > MaxRemoteBotsList {
		out = out[:MaxRemoteBotsList]
	}
	return out, nil
}

// IsMemberInActiveScope reports whether memberID belongs to local scope or the
// currently active Company IM enrollment.
func (s *Service) IsMemberInActiveScope(ctx context.Context, memberID string) (bool, error) {
	scope, enrID, err := s.store.GetEntityScope(ctx, "member", memberID)
	if err != nil {
		return false, err
	}
	if scope != ScopeCompany {
		return true, nil
	}
	enrolled, _, activeEnr, _, _, _ := s.identitySnapshot()
	if !enrolled || activeEnr == "" {
		return false, nil
	}
	return enrID == "" || enrID == activeEnr, nil
}

// IsCompanyConnected reports whether Company IM is currently enrolled and connected/syncing.
func (s *Service) IsCompanyConnected() (enrolled bool, connected bool) {
	enr, held, _, _, _, connState := s.identitySnapshot()
	if !enr {
		return false, false
	}
	return true, !held && (connState == ConnConnected || connState == ConnSyncing)
}

// HasCompanyMemberID reports whether memberID has an active, verified Company IM
// remote member mapping (either synced from the server or published via PublishBots)
// and is not unpublished/pending-offboard.
func (s *Service) HasCompanyMemberID(ctx context.Context, memberID string) (bool, error) {
	m, err := s.store.GetMember(ctx, memberID)
	if err != nil {
		return false, err
	}
	if m == nil || m.Status != MemberStatusActive {
		return false, nil
	}
	if m.IsLocal && strings.TrimSpace(m.LocalBotID) != "" {
		if rec, berr := s.store.GetBotSync(ctx, strings.TrimSpace(m.LocalBotID)); berr == nil && rec != nil {
			if rec.SyncState == BotSyncActive && strings.TrimSpace(rec.RemoteMemberID) != "" {
				return true, nil
			}
			if rec.SyncState != "" && rec.SyncState != BotSyncActive {
				return false, nil
			}
		}
	}
	if strings.TrimSpace(m.RemoteID) != "" {
		return true, nil
	}
	mapped, err := s.store.LookupMappedRemoteID(ctx, "member", m.ID)
	if err != nil {
		return false, err
	}
	return strings.TrimSpace(mapped) != "", nil
}

// SearchMentionsForMachine searches mention candidates while enforcing Pillar 2:
//   - Any bot joined to conversationID (a channel) is ALWAYS visible and mentionable regardless of DM privacy.
//   - Outside the channel, private bots that do not allow requesterMachineID are hidden unless joined to a channel.
func (s *Service) SearchMentionsForMachine(ctx context.Context, query, conversationID, requesterMachineID string) ([]MentionCandidate, error) {
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return nil, err
	}
	enrID := s.activeEnrollmentForReads()
	allMembers, err := s.store.ListMembersScoped(ctx, enrID)
	if err != nil {
		return nil, NewHostError(HostErrUnavailable, err)
	}
	convMemberSet := map[string]bool{}
	var isChannel bool
	if conversationID != "" {
		if conv, err := s.store.GetConversation(ctx, conversationID); err == nil && conv != nil {
			isChannel = conv.Kind == ConversationKindChannel
			for _, mid := range conv.MemberIDs {
				convMemberSet[mid] = true
			}
		}
	}
	reqID := strings.TrimSpace(requesterMachineID)
	if reqID == "" {
		reqID = s.LocalMachineID()
	}

	q := strings.ToLower(strings.TrimSpace(query))
	out := []MentionCandidate{}
	for _, m := range allMembers {
		if m.Status != MemberStatusActive {
			continue
		}
		inThisConv := convMemberSet[m.ID]
		if m.Kind == MemberKindBot {
			// Inside a channel, EVERY joined bot is unconditionally visible!
			if !(isChannel && inThisConv) {
				canDM, _ := s.CanMachineDMBot(ctx, m, reqID)
				if !canDM {
					inAnyCh, _ := s.store.IsBotMemberOfAnyChannel(ctx, m.ID, enrID)
					if !inAnyCh {
						continue
					}
				}
			}
		}
		if q != "" && !strings.Contains(strings.ToLower(m.Handle), q) && !strings.Contains(strings.ToLower(m.DisplayName), q) {
			continue
		}
		out = append(out, MentionCandidate{
			Member:             m,
			ConversationMember: inThisConv,
		})
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].ConversationMember != out[j].ConversationMember {
			return out[i].ConversationMember
		}
		return strings.ToLower(out[i].Member.DisplayName) < strings.ToLower(out[j].Member.DisplayName)
	})
	return out, nil
}

// --- Service Pillar 1: Unified Create or Search-and-Join (Channels AND DMs) ---

// SearchChannels searches all channels in local + active company scope by name, topic, or ID,
// returning whether the current owner has already joined each channel.
func (s *Service) SearchChannels(ctx context.Context, query string) ([]ChannelSearchResult, error) {
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return nil, err
	}
	remote, remoteErr := s.syncRemotePublicChannels(ctx, query)
	if remoteErr != nil && !isRemoteEndpointUnsupported(remoteErr) {
		s.logger.Debug("remote channel search unavailable; using local cache", "error", remoteErr)
	}
	channels, err := s.store.ListAllScopedChannels(ctx, s.activeEnrollmentForReads())
	if err != nil {
		return nil, NewHostError(HostErrUnavailable, err)
	}
	owners := s.ownerMemberIDs()
	ownerSet := make(map[string]bool, len(owners))
	for _, oid := range owners {
		ownerSet[oid] = true
	}
	q := strings.ToLower(strings.TrimSpace(query))
	remoteCounts := make(map[string]int, len(remote))
	for _, item := range remote {
		remoteCounts[s.store.ResolveLocalID(ctx, "conversation", item.Conversation.ID)] = item.MemberCount
	}
	out := make([]ChannelSearchResult, 0, len(channels))
	for _, ch := range channels {
		name := ""
		if ch.Name != nil {
			name = *ch.Name
		}
		topic := ""
		if ch.Topic != nil {
			topic = *ch.Topic
		}
		if q != "" &&
			!strings.Contains(strings.ToLower(name), q) &&
			!strings.Contains(strings.ToLower(topic), q) &&
			!strings.Contains(strings.ToLower(ch.ID), q) {
			continue
		}
		joined := false
		for _, mid := range ch.MemberIDs {
			if ownerSet[mid] {
				joined = true
				break
			}
		}
		out = append(out, ChannelSearchResult{
			Conversation: ch,
			Joined:       joined,
			MemberCount:  remoteCounts[ch.ID],
		})
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Joined != out[j].Joined {
			return out[i].Joined
		}
		ni, nj := "", ""
		if out[i].Conversation.Name != nil {
			ni = strings.ToLower(*out[i].Conversation.Name)
		}
		if out[j].Conversation.Name != nil {
			nj = strings.ToLower(*out[j].Conversation.Name)
		}
		return ni < nj
	})
	return out, nil
}

// SearchDMs searches DM targets (existing DMs and DM-eligible members) for the local host.
func (s *Service) SearchDMs(ctx context.Context, query string) ([]DMSearchCandidate, error) {
	return s.SearchDMsForMachine(ctx, query, s.LocalMachineID())
}

// SearchDMsForMachine searches DM targets (existing DMs and DM-eligible humans/bots)
// matching query by handle, display name, member ID, or existing conversation ID.
// Strictly enforces Pillar 2 Private Bot DM machine ACL: private bots that do not allow
// requesterMachineID are excluded from DM discovery.
func (s *Service) SearchDMsForMachine(ctx context.Context, query, requesterMachineID string) ([]DMSearchCandidate, error) {
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return nil, err
	}
	if err := s.PullRemoteState(ctx); err != nil {
		s.logger.Debug("remote member directory unavailable; using local cache", "error", err)
	}
	enrID := s.activeEnrollmentForReads()
	members, err := s.store.ListMembersScoped(ctx, enrID)
	if err != nil {
		return nil, NewHostError(HostErrUnavailable, err)
	}
	members, err = s.dmMembers(ctx, members)
	if err != nil {
		return nil, NewHostError(HostErrUnavailable, err)
	}
	owners := s.ownerMemberIDs()
	ownerSet := make(map[string]bool, len(owners))
	for _, oid := range owners {
		ownerSet[oid] = true
	}

	q := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(query), "@")))
	out := make([]DMSearchCandidate, 0, len(members))
	for _, m := range members {
		if m.Status != MemberStatusActive || ownerSet[m.ID] {
			continue
		}
		canDM, cerr := s.CanMachineDMBot(ctx, m, requesterMachineID)
		if cerr != nil {
			return nil, NewHostError(HostErrUnavailable, cerr)
		}
		// Pillar 2: Unauthorized remote machines CANNOT discover/search-and-join a private bot for DM!
		if !canDM {
			continue
		}
		var existingConvID string
		for _, oid := range owners {
			if conv, derr := s.store.GetConversationByDMKey(ctx, CanonicalDMKey(oid, m.ID)); derr == nil && conv != nil {
				existingConvID = conv.ID
				break
			}
		}
		if q != "" &&
			!strings.Contains(strings.ToLower(m.Handle), q) &&
			!strings.Contains(strings.ToLower(m.DisplayName), q) &&
			!strings.Contains(strings.ToLower(m.ID), q) &&
			(existingConvID == "" || !strings.Contains(strings.ToLower(existingConvID), q)) {
			continue
		}
		_, connected := s.IsCompanyConnected()
		out = append(out, DMSearchCandidate{
			Member:         m,
			ConversationID: existingConvID,
			Joined:         existingConvID != "",
			CanDM:          true,
			Connected:      m.IsLocal || connected,
		})
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Joined != out[j].Joined {
			return out[i].Joined
		}
		return strings.ToLower(out[i].Member.DisplayName) < strings.ToLower(out[j].Member.DisplayName)
	})
	return out, nil
}

// SearchConversations provides unified search-and-join discovery across both Channels and DMs.
func (s *Service) SearchConversations(ctx context.Context, query string, kind ConversationKind) (ConversationSearchResponse, error) {
	return s.SearchConversationsForMachine(ctx, query, kind, s.LocalMachineID())
}

// SearchConversationsForMachine provides unified search-and-join discovery across Channels
// and/or DMs while respecting Private Bot DM machine ACL for DMs and full channel visibility.
func (s *Service) SearchConversationsForMachine(ctx context.Context, query string, kind ConversationKind, requesterMachineID string) (ConversationSearchResponse, error) {
	res := ConversationSearchResponse{
		Channels: []ChannelSearchResult{},
		DMs:      []DMSearchCandidate{},
	}
	if kind != "" && kind != ConversationKindChannel && kind != ConversationKindDM {
		return res, NewHostError(HostErrInvalidArgument, errors.New("kind must be channel or dm"))
	}
	if kind == "" || kind == ConversationKindChannel {
		chs, err := s.SearchChannels(ctx, query)
		if err != nil {
			return res, err
		}
		res.Channels = chs
	}
	if kind == "" || kind == ConversationKindDM {
		dms, err := s.SearchDMsForMachine(ctx, query, requesterMachineID)
		if err != nil {
			return res, err
		}
		res.DMs = dms
	}
	return res, nil
}

// JoinOrOpenDM finds/joins an existing DM or creates a new DM by conversation_id, member_id, or handle.
func (s *Service) JoinOrOpenDM(ctx context.Context, target string) (Conversation, error) {
	return s.JoinOrOpenDMForMachine(ctx, target, s.LocalMachineID())
}

// JoinOrOpenDMForMachine implements unified search-and-join OR create for DMs while enforcing
// Private Bot DM machine/device access control (Pillar 1 + Pillar 2).
func (s *Service) JoinOrOpenDMForMachine(ctx context.Context, target, requesterMachineID string) (Conversation, error) {
	trimmed := strings.TrimSpace(target)
	if trimmed == "" {
		return Conversation{}, NewHostError(HostErrInvalidArgument, errors.New("dm target is required"))
	}
	if err := s.requireEnrolledIfStrict(false); err != nil {
		return Conversation{}, err
	}

	// 1. Check if target is an existing DM conversation ID.
	if ValidateEntityID(trimmed) {
		if conv, err := s.store.GetConversation(ctx, trimmed); err == nil && conv != nil && conv.Kind == ConversationKindDM {
			// Verify scope and Private Bot DM access against the peer in this DM.
			owners := s.ownerMemberIDs()
			ownerSet := make(map[string]bool, len(owners))
			for _, oid := range owners {
				ownerSet[oid] = true
			}
			var peerID string
			for _, mid := range conv.MemberIDs {
				if !ownerSet[mid] {
					peerID = mid
					break
				}
			}
			if peerID != "" {
				return s.OpenDMForMachine(ctx, peerID, requesterMachineID)
			}
			if err := s.checkConversationAccess(ctx, conv.ID); err != nil {
				return Conversation{}, err
			}
			return *conv, nil
		}
		// 2. Check if target is a direct member ID.
		if m, err := s.store.GetMember(ctx, trimmed); err == nil && m != nil {
			return s.OpenDMForMachine(ctx, m.ID, requesterMachineID)
		}
	}

	// 3. Resolve by handle (with optional leading '@').
	handle := strings.ToLower(strings.TrimPrefix(trimmed, "@"))
	members, err := s.store.ListMembersScoped(ctx, s.activeEnrollmentForReads())
	if err != nil {
		return Conversation{}, NewHostError(HostErrUnavailable, err)
	}
	for _, m := range members {
		if strings.ToLower(m.Handle) == handle {
			return s.OpenDMForMachine(ctx, m.ID, requesterMachineID)
		}
	}
	return Conversation{}, NewHostError(HostErrNotFound, errors.New("dm target not found"))
}

// --- Offline-Created Local Conversation Cloud Backfill (Pillar 1) ---

// BackfillConversationToCloud promotes an offline-created local conversation (Channel or DM)
// and ALL of its local_only messages (preserving causal root-before-reply order and stable
// client_msg_ids) + read cursor into the active company enrollment's durable outbox so they
// are idempotently synced back to the Gian-IM cloud server.
func (s *Service) BackfillConversationToCloud(ctx context.Context, conversationID string) error {
	if !ValidateEntityID(conversationID) {
		return NewHostError(HostErrInvalidArgument, nil)
	}
	if err := s.requireEnrolledIfStrict(true); err != nil {
		return err
	}
	s.mu.RLock()
	teardown := s.unenrolling || s.clearingPending
	enrID := s.enrollmentID
	enrGen := s.companyGen
	selfID := s.selfMember
	s.mu.RUnlock()
	if teardown {
		return NewHostError(HostErrBusy, errors.New("company unenroll in progress"))
	}

	guardCtx := withCompanyWriteGuard(ctx, s.companyEnrollmentGenWriteGuard(enrID, enrGen))
	enqueued, err := s.store.PromoteLocalConversationToCloud(guardCtx, enrID, conversationID, selfID, s.localOwner.ID)
	if err != nil {
		return preserveHostError(err, HostErrUnavailable)
	}
	if enqueued > 0 {
		donePostTx, gerr := s.tryEnterCompanyPostTx(enrID, enrGen)
		if gerr != nil {
			return gerr
		}
		defer donePostTx()
		s.outbox.Trigger()
		s.broadcastChanged("conversation", conversationID)
	}
	return nil
}

// PromoteLocalConversationToCloud atomically promotes a local conversation (Channel or DM) and
// its unsynced local_only messages + read cursor to ScopeCompany and enqueues idempotent outbox
// items in strict causal order (conversation creation -> top-level messages -> thread replies -> read cursor).
func (s *Store) PromoteLocalConversationToCloud(ctx context.Context, enrollmentID, conversationID, selfMemberID, localOwnerID string) (int, error) {
	enqueued := 0
	err := s.withWriteTx(ctx, func(tx *sql.Tx) error {
		if err := assertActiveEnrollmentTx(ctx, tx, enrollmentID); err != nil {
			return err
		}
		var kindStr, nameStr, topicStr, syncStr string
		var remoteID sql.NullString
		err := tx.QueryRowContext(ctx, `
			SELECT kind, name, topic, remote_id, sync_state
			FROM im_conversations WHERE id = ?
		`, conversationID).Scan(&kindStr, &nameStr, &topicStr, &remoteID, &syncStr)
		if errors.Is(err, sql.ErrNoRows) {
			return NewHostError(HostErrNotFound, errors.New("conversation not found"))
		}
		if err != nil {
			return err
		}

		// Collect members and replace localOwnerID with selfMemberID for company sync.
		mrows, err := tx.QueryContext(ctx, `SELECT member_id FROM im_conversation_members WHERE conversation_id = ?`, conversationID)
		if err != nil {
			return err
		}
		var rawMembers []string
		for mrows.Next() {
			var mid string
			if err := mrows.Scan(&mid); err != nil {
				_ = mrows.Close()
				return err
			}
			rawMembers = append(rawMembers, mid)
		}
		if err := mrows.Err(); err != nil {
			_ = mrows.Close()
			return err
		}
		_ = mrows.Close()

		now := FormatTimestamp(time.Now())
		if selfMemberID != "" && selfMemberID != localOwnerID {
			if _, err := tx.ExecContext(ctx, `
				INSERT INTO im_conversation_members (conversation_id, member_id, role, joined_at)
				VALUES (?, ?, 'member', ?)
				ON CONFLICT(conversation_id, member_id) DO NOTHING
			`, conversationID, selfMemberID, now); err != nil {
				return err
			}
		}

		syncMembers := make([]string, 0, len(rawMembers))
		var peerID string
		for _, mid := range rawMembers {
			if mid == localOwnerID {
				if selfMemberID != "" {
					syncMembers = append(syncMembers, selfMemberID)
				}
				continue
			}
			syncMembers = append(syncMembers, mid)
			if mid != selfMemberID {
				peerID = mid
			}
		}
		syncMembers = DedupStrings(syncMembers)

		// Enqueue conversation creation if not already mapped to a remote conversation.
		if !remoteID.Valid || remoteID.String == "" {
			if ConversationKind(kindStr) == ConversationKindChannel {
				var topicPtr *string
				if topicStr != "" {
					t := topicStr
					topicPtr = &t
				}
				payload, _ := json.Marshal(outboxCreateChannelPayload{
					LocalConversationID: conversationID,
					Name:                nameStr,
					Topic:               topicPtr,
					MemberIDs:           syncMembers,
				})
				if err := enqueueOutboxTx(ctx, tx, OutboxItem{
					ID:             newPrefixedID("obx"),
					EnrollmentID:   enrollmentID,
					IdempotencyKey: fmt.Sprintf("create-chan:%s:%s", enrollmentID, conversationID),
					Operation:      OutboxOpCreateChannel,
					ConversationID: conversationID,
					PayloadJSON:    string(payload),
					Status:         "pending",
				}); err != nil {
					return err
				}
				enqueued++
			} else if ConversationKind(kindStr) == ConversationKindDM {
				if peerID == "" {
					return NewHostError(HostErrInvalidArgument, errors.New("DM missing peer member"))
				}
				dmKey := CanonicalDMKey(selfMemberID, peerID)
				payload, _ := json.Marshal(outboxGetOrCreateDMPayload{
					LocalConversationID: conversationID,
					PeerMemberID:        peerID,
				})
				if err := enqueueOutboxTx(ctx, tx, OutboxItem{
					ID:             newPrefixedID("obx"),
					EnrollmentID:   enrollmentID,
					IdempotencyKey: fmt.Sprintf("dm:%s:%s", enrollmentID, dmKey),
					Operation:      OutboxOpGetOrCreateDM,
					ConversationID: conversationID,
					PayloadJSON:    string(payload),
					Status:         "pending",
				}); err != nil {
					return err
				}
				enqueued++
			}
			if _, err := tx.ExecContext(ctx, `
				UPDATE im_conversations SET sync_state = 'pending_sync', updated_at = ? WHERE id = ?
			`, now, conversationID); err != nil {
				return err
			}
		}

		if err := setEntityScopeTx(ctx, tx, "conversation", conversationID, ScopeCompany, enrollmentID); err != nil {
			return err
		}

		// Queue all local_only messages in strict causal order (top-level roots first, then replies,
		// ordered chronologically by created_at, rowid).
		type localMsgRow struct {
			id           string
			senderID     string
			rootID       sql.NullString
			clientMsgID  string
			body         string
			mentionsJSON string
		}
		rows, err := tx.QueryContext(ctx, `
			SELECT id, sender_member_id, root_id, client_msg_id, body, mentions_json
			FROM im_messages
			WHERE conversation_id = ? AND sync_state = 'local_only'
			ORDER BY CASE WHEN root_id IS NULL OR root_id = '' THEN 0 ELSE 1 END ASC, created_at ASC, rowid ASC
		`, conversationID)
		if err != nil {
			return err
		}
		var msgs []localMsgRow
		for rows.Next() {
			var r localMsgRow
			if err := rows.Scan(&r.id, &r.senderID, &r.rootID, &r.clientMsgID, &r.body, &r.mentionsJSON); err != nil {
				_ = rows.Close()
				return err
			}
			msgs = append(msgs, r)
		}
		if err := rows.Err(); err != nil {
			_ = rows.Close()
			return err
		}
		_ = rows.Close()

		for _, m := range msgs {
			var mentions []string
			_ = json.Unmarshal([]byte(m.mentionsJSON), &mentions)
			var rootPtr *string
			if m.rootID.Valid && m.rootID.String != "" {
				r := m.rootID.String
				rootPtr = &r
			}
			var asBotPtr *string
			effSender := m.senderID
			if effSender == localOwnerID {
				effSender = selfMemberID
			} else if effSender != selfMemberID {
				var kind string
				if tx.QueryRowContext(ctx, `SELECT kind FROM im_members WHERE id = ?`, effSender).Scan(&kind) == nil && kind == string(MemberKindBot) {
					b := effSender
					asBotPtr = &b
				}
			}
			payload, _ := json.Marshal(outboxSendMessagePayload{
				LocalMessageID: m.id,
				ConversationID: conversationID,
				ClientMsgID:    m.clientMsgID,
				Body:           m.body,
				RootID:         rootPtr,
				Mentions:       mentions,
				AsBotID:        asBotPtr,
			})
			if err := enqueueOutboxTx(ctx, tx, OutboxItem{
				ID:             newPrefixedID("obx"),
				EnrollmentID:   enrollmentID,
				IdempotencyKey: fmt.Sprintf("msg:%s:%s:%s:%s", enrollmentID, conversationID, effSender, m.clientMsgID),
				Operation:      OutboxOpSendMessage,
				ConversationID: conversationID,
				PayloadJSON:    string(payload),
				Status:         "pending",
			}); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `
				UPDATE im_messages SET sync_state = 'pending_sync' WHERE id = ?
			`, m.id); err != nil {
				return err
			}
			enqueued++
		}

		// Queue latest owner read cursor if present.
		var lastReadMsgID string
		if err := tx.QueryRowContext(ctx, `
			SELECT rc.last_read_message_id FROM im_read_cursors rc
			LEFT JOIN im_messages m ON m.id = rc.last_read_message_id AND m.conversation_id = rc.conversation_id
			WHERE rc.conversation_id = ? AND rc.member_id IN (?, ?)
			ORDER BY (m.id IS NOT NULL) DESC, COALESCE(m.created_at, '') DESC, COALESCE(m.rowid, 0) DESC, rc.updated_at DESC LIMIT 1
		`, conversationID, selfMemberID, localOwnerID).Scan(&lastReadMsgID); err == nil && lastReadMsgID != "" {
			payload, _ := json.Marshal(outboxMarkReadPayload{
				ConversationID:    conversationID,
				LastReadMessageID: lastReadMsgID,
			})
			if err := enqueueOutboxTx(ctx, tx, OutboxItem{
				ID:             newPrefixedID("obx"),
				EnrollmentID:   enrollmentID,
				IdempotencyKey: fmt.Sprintf("read:%s:%s:%s:%s", enrollmentID, conversationID, selfMemberID, lastReadMsgID),
				Operation:      OutboxOpMarkRead,
				ConversationID: conversationID,
				PayloadJSON:    string(payload),
				Status:         "pending",
			}); err != nil {
				return err
			}
			enqueued++
		}
		return nil
	})
	return enqueued, err
}

// UpdatePendingMessageBodyAndOutbox atomically edits an unsent (pending_sync) company message
// AND updates its pending send_message outbox payload so the edited text is transmitted on sync.
// Returns (msg, updated, err); if updated == false, the message was already synced or not pending in outbox.
func (s *Store) UpdatePendingMessageBodyAndOutbox(ctx context.Context, conversationID, messageID, body string) (Message, bool, error) {
	now := FormatTimestamp(time.Now())
	updated := false
	err := s.withWriteTx(ctx, func(tx *sql.Tx) error {
		var syncStr string
		err := tx.QueryRowContext(ctx, `
			SELECT sync_state FROM im_messages WHERE id = ? AND conversation_id = ?
		`, messageID, conversationID).Scan(&syncStr)
		if errors.Is(err, sql.ErrNoRows) {
			return NewHostError(HostErrNotFound, errors.New("message not found"))
		}
		if err != nil {
			return err
		}
		if SyncState(syncStr) != SyncStatePendingSync {
			return nil
		}
		// Find the pending send_message outbox item for this local message.
		rows, err := tx.QueryContext(ctx, `
			SELECT id, payload_json FROM im_outbox
			WHERE conversation_id = ? AND operation = ? AND status = 'pending'
		`, conversationID, OutboxOpSendMessage)
		if err != nil {
			return err
		}
		var targetOutboxID string
		var targetPayload outboxSendMessagePayload
		for rows.Next() {
			var oid, pjson string
			if err := rows.Scan(&oid, &pjson); err != nil {
				_ = rows.Close()
				return err
			}
			var p outboxSendMessagePayload
			if json.Unmarshal([]byte(pjson), &p) == nil && p.LocalMessageID == messageID {
				targetOutboxID = oid
				targetPayload = p
				break
			}
		}
		_ = rows.Close()
		if targetOutboxID == "" {
			return nil
		}

		targetPayload.Body = body
		newPayloadBytes, err := json.Marshal(targetPayload)
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE im_outbox SET payload_json = ?, updated_at = ? WHERE id = ? AND status = 'pending'
		`, string(newPayloadBytes), now, targetOutboxID); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `
			UPDATE im_messages SET body = ?, edited_at = ? WHERE id = ? AND conversation_id = ?
		`, body, now, messageID, conversationID); err != nil {
			return err
		}
		updated = true
		return nil
	})
	if err != nil || !updated {
		return Message{}, updated, err
	}
	msg, gerr := s.GetMessage(ctx, messageID)
	if gerr != nil || msg == nil {
		return Message{}, true, gerr
	}
	return *msg, true, nil
}
