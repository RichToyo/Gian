// Package imv2 integrates the Gian-IM V2 Go SDK as the default IM runtime
// (with GIAN_IM_V2_ENABLED=0 fallback) without modifying the legacy V1 internal/im store.
package imv2

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	_ "github.com/mattn/go-sqlite3"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

// syncStateStore persists the remote catch-up cursor (after_seq), bound
// account scope, local home-inbox done flags, owner profile fallback, and
// local composer payloads in a dedicated SQLite file (<dataDir>/im-v2-state.db)
// so Gian's main gian-v2.db and the SDK's im-v2.db remain untouched.
type syncStateStore struct {
	db *sql.DB
}

func openSyncStateStore(path string) (*syncStateStore, error) {
	if strings.TrimSpace(path) == "" {
		return nil, errors.New("imv2: sync state path required")
	}
	db, err := sql.Open("sqlite3", path+"?_txlock=immediate&_busy_timeout=5000")
	if err != nil {
		return nil, fmt.Errorf("imv2: open sync state db: %w", err)
	}
	db.SetMaxOpenConns(1)
	const ddl = `CREATE TABLE IF NOT EXISTS im_v2_sync_state (
		key   TEXT PRIMARY KEY,
		value TEXT NOT NULL
	);
	CREATE TABLE IF NOT EXISTS host_joined_conversations (
		conversation_id TEXT PRIMARY KEY,
		joined_at       INTEGER NOT NULL
	);`
	if _, err := db.Exec(ddl); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("imv2: init sync state schema: %w", err)
	}
	return &syncStateStore{db: db}, nil
}

func (s *syncStateStore) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.Close()
}

func (s *syncStateStore) get(ctx context.Context, key string) (string, bool, error) {
	if s == nil || s.db == nil {
		return "", false, nil
	}
	var val string
	err := s.db.QueryRowContext(ctx, `SELECT value FROM im_v2_sync_state WHERE key = ?`, key).Scan(&val)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return val, true, nil
}

func (s *syncStateStore) set(ctx context.Context, key, value string) error {
	if s == nil || s.db == nil {
		return nil
	}
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO im_v2_sync_state(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
		key, value,
	)
	return err
}

func (s *syncStateStore) del(ctx context.Context, key string) error {
	if s == nil || s.db == nil {
		return nil
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM im_v2_sync_state WHERE key = ?`, key)
	return err
}

// BindAccount verifies the persisted cursor belongs to scope. If the account
// or server changed, it resets after_seq to 0 and records the new scope.
func (s *syncStateStore) BindAccount(ctx context.Context, scope string) error {
	prev, ok, err := s.get(ctx, "account_scope")
	if err != nil {
		return err
	}
	if ok && prev == scope {
		return nil
	}
	if err := s.set(ctx, "after_seq", "0"); err != nil {
		return err
	}
	return s.set(ctx, "account_scope", scope)
}

func (s *syncStateStore) AfterSeq(ctx context.Context) (int64, error) {
	raw, ok, err := s.get(ctx, "after_seq")
	if err != nil || !ok {
		return 0, err
	}
	n, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || n < 0 {
		return 0, nil
	}
	return n, nil
}

func (s *syncStateStore) AdvanceAfterSeq(ctx context.Context, seq int64) error {
	if seq <= 0 {
		return nil
	}
	cur, err := s.AfterSeq(ctx)
	if err != nil {
		return err
	}
	if seq <= cur {
		return nil
	}
	return s.set(ctx, "after_seq", strconv.FormatInt(seq, 10))
}

func (s *syncStateStore) SetHomeDone(ctx context.Context, itemID string, done bool) error {
	key := "home_done:" + itemID
	if done {
		return s.set(ctx, key, "1")
	}
	return s.del(ctx, key)
}

func (s *syncStateStore) ListHomeDone(ctx context.Context) (map[string]bool, error) {
	out := make(map[string]bool)
	if s == nil || s.db == nil {
		return out, nil
	}
	rows, err := s.db.QueryContext(ctx, `SELECT key FROM im_v2_sync_state WHERE key LIKE 'home_done:%' AND value = '1'`)
	if err != nil {
		return out, err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var k string
		if rows.Scan(&k) == nil {
			out[strings.TrimPrefix(k, "home_done:")] = true
		}
	}
	return out, rows.Err()
}

func (s *syncStateStore) GetComposer(ctx context.Context, msgID string) ([]byte, error) {
	raw, ok, err := s.get(ctx, "composer:"+msgID)
	if err != nil || !ok {
		return nil, err
	}
	return []byte(raw), nil
}

func (s *syncStateStore) SaveComposer(ctx context.Context, msgID string, payload []byte) error {
	if strings.TrimSpace(msgID) == "" || len(payload) == 0 {
		return nil
	}
	return s.set(ctx, "composer:"+msgID, string(payload))
}

func (s *syncStateStore) GetOwnerProfileJSON(ctx context.Context) ([]byte, bool, error) {
	raw, ok, err := s.get(ctx, "owner_profile")
	if err != nil || !ok {
		return nil, false, err
	}
	return []byte(raw), true, nil
}

func (s *syncStateStore) SaveOwnerProfileJSON(ctx context.Context, payload []byte) error {
	return s.set(ctx, "owner_profile", string(payload))
}

type botRemoteMapping struct {
	LocalBotID     string `json:"local_bot_id"`
	RemoteMemberID string `json:"remote_member_id"`
	Handle         string `json:"handle,omitempty"`
	DisplayName    string `json:"display_name,omitempty"`
}

func botRemoteMappingKey(deviceID, localBotID string) string {
	return "bot_remote:" + strings.TrimSpace(deviceID) + ":" + strings.TrimSpace(localBotID)
}

func (s *syncStateStore) GetBotRemoteMapping(ctx context.Context, deviceID, localBotID string) (botRemoteMapping, bool, error) {
	if strings.TrimSpace(deviceID) == "" || strings.TrimSpace(localBotID) == "" {
		return botRemoteMapping{}, false, nil
	}
	raw, ok, err := s.get(ctx, botRemoteMappingKey(deviceID, localBotID))
	if err != nil || !ok {
		return botRemoteMapping{}, false, err
	}
	var m botRemoteMapping
	if err := json.Unmarshal([]byte(raw), &m); err != nil || strings.TrimSpace(m.RemoteMemberID) == "" {
		return botRemoteMapping{}, false, nil
	}
	if m.LocalBotID == "" {
		m.LocalBotID = strings.TrimSpace(localBotID)
	}
	return m, true, nil
}

func (s *syncStateStore) SetBotRemoteMapping(ctx context.Context, deviceID string, m botRemoteMapping) error {
	if strings.TrimSpace(deviceID) == "" || strings.TrimSpace(m.LocalBotID) == "" || strings.TrimSpace(m.RemoteMemberID) == "" {
		return nil
	}
	raw, err := json.Marshal(m)
	if err != nil {
		return err
	}
	return s.set(ctx, botRemoteMappingKey(deviceID, m.LocalBotID), string(raw))
}

func (s *syncStateStore) DeleteBotRemoteMapping(ctx context.Context, deviceID, localBotID string) error {
	if strings.TrimSpace(deviceID) == "" || strings.TrimSpace(localBotID) == "" {
		return nil
	}
	return s.del(ctx, botRemoteMappingKey(deviceID, localBotID))
}

func (s *syncStateStore) ListBotRemoteMappings(ctx context.Context, deviceID string) (map[string]botRemoteMapping, error) {
	out := make(map[string]botRemoteMapping)
	if s == nil || s.db == nil || strings.TrimSpace(deviceID) == "" {
		return out, nil
	}
	prefix := "bot_remote:" + strings.TrimSpace(deviceID) + ":"
	rows, err := s.db.QueryContext(ctx, `SELECT key, value FROM im_v2_sync_state WHERE key LIKE ?`, prefix+"%")
	if err != nil {
		return out, err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var k, v string
		if rows.Scan(&k, &v) != nil {
			continue
		}
		var m botRemoteMapping
		if json.Unmarshal([]byte(v), &m) != nil || strings.TrimSpace(m.RemoteMemberID) == "" {
			continue
		}
		localID := strings.TrimPrefix(k, prefix)
		if m.LocalBotID == "" {
			m.LocalBotID = localID
		}
		out[m.LocalBotID] = m
	}
	return out, rows.Err()
}

func (s *syncStateStore) GetCachedRemoteMembers(ctx context.Context, scope string) ([]RemoteMemberInfo, error) {
	if s == nil || s.db == nil || strings.TrimSpace(scope) == "" {
		return nil, nil
	}
	raw, ok, err := s.get(ctx, "remote_members:"+strings.TrimSpace(scope))
	if err != nil || !ok {
		return nil, err
	}
	var list []RemoteMemberInfo
	if err := json.Unmarshal([]byte(raw), &list); err != nil {
		return nil, nil
	}
	return list, nil
}

func (s *syncStateStore) SaveCachedRemoteMembers(ctx context.Context, scope string, members []RemoteMemberInfo) error {
	if s == nil || s.db == nil || strings.TrimSpace(scope) == "" {
		return nil
	}
	compact := make([]RemoteMemberInfo, 0, len(members))
	for _, m := range members {
		m.Metadata = stripOversizedMetadataBlobs(m.Metadata)
		compact = append(compact, m)
	}
	raw, err := json.Marshal(compact)
	if err != nil {
		return err
	}
	return s.set(ctx, "remote_members:"+strings.TrimSpace(scope), string(raw))
}

func (s *syncStateStore) V1ImportDone(ctx context.Context) (bool, error) {
	val, ok, err := s.get(ctx, "v1_imported")
	if err != nil || !ok {
		return false, err
	}
	return val == "1", nil
}

func (s *syncStateStore) MarkV1ImportDone(ctx context.Context) error {
	return s.set(ctx, "v1_imported", "1")
}

// SlackBackfillTimestampsRepaired reports whether the one-time pre-#91 Slack
// backfill created_at repair has already completed for this local store.
func (s *syncStateStore) SlackBackfillTimestampsRepaired(ctx context.Context) (bool, error) {
	val, ok, err := s.get(ctx, "slack_backfill_ts_repaired_v1")
	if err != nil || !ok {
		return false, err
	}
	return val == "1", nil
}

// MarkSlackBackfillTimestampsRepaired records that the one-time pre-#91 Slack
// backfill created_at repair completed so subsequent startups skip it.
func (s *syncStateStore) MarkSlackBackfillTimestampsRepaired(ctx context.Context) error {
	return s.set(ctx, "slack_backfill_ts_repaired_v1", "1")
}

// MarkHostJoined persists an explicit opt-in join of conversationID on this host.
func (s *syncStateStore) MarkHostJoined(ctx context.Context, conversationID string) error {
	cid := strings.TrimSpace(conversationID)
	if s == nil || s.db == nil || cid == "" {
		return nil
	}
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO host_joined_conversations(conversation_id, joined_at) VALUES(?, ?) ON CONFLICT(conversation_id) DO NOTHING`,
		cid, time.Now().UnixMilli(),
	)
	return err
}

// UnmarkHostJoined removes conversationID from this host's joined sidebar set.
func (s *syncStateStore) UnmarkHostJoined(ctx context.Context, conversationID string) error {
	cid := strings.TrimSpace(conversationID)
	if s == nil || s.db == nil || cid == "" {
		return nil
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM host_joined_conversations WHERE conversation_id = ?`, cid)
	return err
}

// IsHostJoined reports whether conversationID has been explicitly joined on this host.
func (s *syncStateStore) IsHostJoined(ctx context.Context, conversationID string) (bool, error) {
	cid := strings.TrimSpace(conversationID)
	if s == nil || s.db == nil || cid == "" {
		return false, nil
	}
	var one int
	err := s.db.QueryRowContext(ctx, `SELECT 1 FROM host_joined_conversations WHERE conversation_id = ?`, cid).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, nil
}

// ListHostJoined returns the set of all conversation IDs explicitly joined on this host.
func (s *syncStateStore) ListHostJoined(ctx context.Context) (map[string]bool, error) {
	out := make(map[string]bool)
	if s == nil || s.db == nil {
		return out, nil
	}
	rows, err := s.db.QueryContext(ctx, `SELECT conversation_id FROM host_joined_conversations`)
	if err != nil {
		return out, err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var cid string
		if rows.Scan(&cid) == nil && strings.TrimSpace(cid) != "" {
			out[cid] = true
		}
	}
	return out, rows.Err()
}

// GetBotDMVisibility returns the persisted per-bot DM visibility ("private" or "public"),
// if explicitly stored in im-v2-state.db.
func (s *syncStateStore) GetBotDMVisibility(ctx context.Context, localBotID string) (string, bool, error) {
	id := strings.TrimSpace(localBotID)
	if id == "" {
		return "", false, nil
	}
	raw, ok, err := s.get(ctx, "bot_dm_visibility:"+id)
	if err != nil || !ok {
		return "", false, err
	}
	vis := strings.ToLower(strings.TrimSpace(raw))
	if vis != "public" && vis != "private" {
		return "", false, nil
	}
	return vis, true, nil
}

// SetBotDMVisibility persists a local bot's DM visibility ("private" or "public").
func (s *syncStateStore) SetBotDMVisibility(ctx context.Context, localBotID, visibility string) error {
	id := strings.TrimSpace(localBotID)
	vis := strings.ToLower(strings.TrimSpace(visibility))
	if id == "" || (vis != "public" && vis != "private") {
		return nil
	}
	return s.set(ctx, "bot_dm_visibility:"+id, vis)
}

func threadUnfollowKey(convID, rootID string) string {
	return "thread_unfollow:" + strings.TrimSpace(convID) + "\x00" + strings.TrimSpace(rootID)
}

// SetThreadUnfollowed records an explicit owner unfollow tombstone for a thread root.
// Because Gian-IM's personal store deletes rows when Following=false, persisting
// explicit unfollows locally distinguishes "explicitly unfollowed" from "auto-followed".
func (s *syncStateStore) SetThreadUnfollowed(ctx context.Context, convID, rootID string, unfollowed bool) error {
	cid := strings.TrimSpace(convID)
	rid := strings.TrimSpace(rootID)
	if cid == "" || rid == "" {
		return nil
	}
	key := threadUnfollowKey(cid, rid)
	if unfollowed {
		return s.set(ctx, key, "1")
	}
	return s.del(ctx, key)
}

// ListThreadUnfollowed returns all root IDs explicitly unfollowed by the owner in convID.
func (s *syncStateStore) ListThreadUnfollowed(ctx context.Context, convID string) (map[string]bool, error) {
	out := make(map[string]bool)
	cid := strings.TrimSpace(convID)
	if s == nil || s.db == nil || cid == "" {
		return out, nil
	}
	prefix := "thread_unfollow:" + cid + "\x00"
	rows, err := s.db.QueryContext(ctx, `SELECT key FROM im_v2_sync_state WHERE key LIKE ? AND value = '1'`, prefix+"%")
	if err != nil {
		return out, err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var k string
		if rows.Scan(&k) == nil {
			if rid := strings.TrimPrefix(k, prefix); rid != "" {
				out[rid] = true
			}
		}
	}
	return out, rows.Err()
}

// SlackBotAvatarState tracks one-way Slack -> Gian avatar fill provenance for a
// local bot in im-v2-state.db: the last synced URL, whether the BotLook carries
// the explicit source:"slack" marker, whether the owner later overrode the look
// in Gian (so future Slack refreshes stop), and the previous monogram look so it
// remains recoverable.
type SlackBotAvatarState struct {
	URL          string      `json:"url,omitempty"`
	SourceMarked bool        `json:"source_marked,omitempty"`
	Overridden   bool        `json:"overridden,omitempty"`
	PreviousLook *pa.BotLook `json:"previous_look,omitempty"`
}

// GetSlackSyncedBotAvatarState returns the persisted Slack avatar sync state for
// a local bot. Legacy plain-URL values written before structured state are
// upgraded transparently in memory.
func (s *syncStateStore) GetSlackSyncedBotAvatarState(ctx context.Context, localBotID string) (SlackBotAvatarState, bool, error) {
	id := strings.TrimSpace(localBotID)
	if id == "" {
		return SlackBotAvatarState{}, false, nil
	}
	raw, ok, err := s.get(ctx, "slack_bot_avatar:"+id)
	if err != nil || !ok {
		return SlackBotAvatarState{}, false, err
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return SlackBotAvatarState{}, false, nil
	}
	if strings.HasPrefix(trimmed, "{") {
		var st SlackBotAvatarState
		if err := json.Unmarshal([]byte(trimmed), &st); err != nil {
			return SlackBotAvatarState{}, false, nil
		}
		st.URL = strings.TrimSpace(st.URL)
		return st, true, nil
	}
	return SlackBotAvatarState{URL: trimmed}, true, nil
}

// SetSlackSyncedBotAvatarState persists the Slack avatar sync state for a local bot.
func (s *syncStateStore) SetSlackSyncedBotAvatarState(ctx context.Context, localBotID string, state SlackBotAvatarState) error {
	id := strings.TrimSpace(localBotID)
	if id == "" {
		return nil
	}
	state.URL = strings.TrimSpace(state.URL)
	raw, err := json.Marshal(state)
	if err != nil {
		return err
	}
	return s.set(ctx, "slack_bot_avatar:"+id, string(raw))
}
