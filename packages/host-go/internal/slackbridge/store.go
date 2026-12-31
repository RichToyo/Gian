package slackbridge

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	_ "github.com/mattn/go-sqlite3"
)

const bridgeSchema = `
CREATE TABLE IF NOT EXISTS bridge_config (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	enabled INTEGER NOT NULL DEFAULT 0,
	owner_slack_user_id TEXT NOT NULL DEFAULT '',
	thinking_emoji TEXT NOT NULL DEFAULT 'eyes',
	done_emoji TEXT NOT NULL DEFAULT 'white_check_mark',
	auto_channels INTEGER NOT NULL DEFAULT 0,
	channel_map_json TEXT NOT NULL DEFAULT '{}',
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bot_bindings (
	bot_id TEXT PRIMARY KEY,
	gian_member_id TEXT NOT NULL,
	display_name TEXT NOT NULL DEFAULT '',
	slack_app_id TEXT NOT NULL DEFAULT '',
	slack_bot_user_id TEXT NOT NULL DEFAULT '',
	slack_bot_id TEXT NOT NULL DEFAULT '',
	slack_dm_channel_id TEXT NOT NULL DEFAULT '',
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS channel_map (
	gian_conv_id TEXT PRIMARY KEY,
	slack_channel_id TEXT NOT NULL UNIQUE,
	created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS uploaded_files (
	slack_channel_id TEXT NOT NULL,
	file_id TEXT NOT NULL,
	PRIMARY KEY(slack_channel_id,file_id)
);

CREATE TABLE IF NOT EXISTS paused_channels (slack_channel_id TEXT PRIMARY KEY, gian_conv_id TEXT NOT NULL);

CREATE TRIGGER IF NOT EXISTS pause_channel AFTER DELETE ON channel_map
WHEN OLD.slack_channel_id NOT LIKE 'D%'
BEGIN
	INSERT OR IGNORE INTO paused_channels VALUES(OLD.slack_channel_id,OLD.gian_conv_id);
END;

CREATE TRIGGER IF NOT EXISTS resume_channel AFTER INSERT ON channel_map
BEGIN
	DELETE FROM paused_channels WHERE slack_channel_id=NEW.slack_channel_id;
END;

CREATE TRIGGER IF NOT EXISTS remap_channel AFTER UPDATE OF slack_channel_id ON channel_map
WHEN OLD.slack_channel_id != NEW.slack_channel_id
BEGIN
	INSERT OR IGNORE INTO paused_channels VALUES(OLD.slack_channel_id,OLD.gian_conv_id);
	DELETE FROM paused_channels WHERE slack_channel_id=NEW.slack_channel_id;
END;

CREATE TABLE IF NOT EXISTS message_map (
	gian_msg_id TEXT PRIMARY KEY,
	gian_conv_id TEXT NOT NULL,
	gian_root_id TEXT NOT NULL DEFAULT '',
	slack_channel_id TEXT NOT NULL,
	slack_ts TEXT NOT NULL,
	slack_thread_ts TEXT NOT NULL DEFAULT '',
	origin TEXT NOT NULL,
	slack_token_kind TEXT NOT NULL DEFAULT 'bot',
	last_body TEXT NOT NULL DEFAULT '',
	deleted INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS message_channel_timestamp
	ON message_map(slack_channel_id, slack_ts);

CREATE INDEX IF NOT EXISTS idx_message_map_gian_conv
	ON message_map(gian_conv_id);

CREATE TABLE IF NOT EXISTS message_reactions (
	gian_msg_id TEXT NOT NULL,
	emoji TEXT NOT NULL,
	token_kind TEXT NOT NULL DEFAULT 'bot',
	PRIMARY KEY (gian_msg_id, emoji)
);

CREATE TABLE IF NOT EXISTS sync_state (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
` + outboundSchema + inboundSchema

const (
	OriginGian  = "gian"
	OriginSlack = "slack"

	TokenKindBot          = "bot"
	TokenKindUser         = "user"
	TokenKindBotAppPrefix = "bot:"

	SyncKeyLastEventSeq = "last_event_seq"
)

// ChannelMapping maps a local Gian-IM conversation to a Slack channel or native DM.
type ChannelMapping struct {
	GianConvID     string
	SlackChannelID string
	CreatedAt      string
}

// MessageMapping links a Gian-IM message to its mirrored Slack message.
type MessageMapping struct {
	GianMsgID      string
	GianConvID     string
	GianRootID     string
	SlackChannelID string
	SlackTS        string
	SlackThreadTS  string
	Origin         string
	SlackTokenKind string
	LastBody       string
	Deleted        bool
	CreatedAt      string
}

// Store persists non-secret bridge configuration, per-bot bindings, channel/message/reaction
// mappings, and sync cursors in a dedicated 0600 SQLite database (<dataDir>/slack-bridge.db).
// Slack tokens are NEVER persisted in this database.
type Store struct {
	db *sql.DB
}

// OpenStore opens (or creates) the SQLite database at path (or ":memory:").
func OpenStore(path string) (*Store, error) {
	if strings.TrimSpace(path) == "" || strings.Contains(path, "?") {
		return nil, errors.New("slackbridge: expected a valid SQLite path or :memory:")
	}
	isFile := path != ":memory:"
	if isFile {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			return nil, fmt.Errorf("slackbridge: create store dir: %w", err)
		}
	}
	db, err := sql.Open("sqlite3", path+"?_foreign_keys=on&_txlock=immediate&_busy_timeout=5000")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(bridgeSchema); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("slackbridge: init schema: %w", err)
	}
	if err := migrateMessageMap(db); err != nil {
		_ = db.Close()
		return nil, err
	}
	if isFile {
		if err := os.Chmod(path, 0o600); err != nil {
			_ = db.Close()
			return nil, fmt.Errorf("slackbridge: chmod db 0600: %w", err)
		}
	}
	return &Store{db: db}, nil
}

// Earlier releases enforced unique timestamps across unrelated channels.
// Rebuild only that legacy table, preserving mapping and reaction IDs.
func migrateMessageMap(db *sql.DB) error {
	var legacy bool
	if err := db.QueryRow(`SELECT EXISTS(SELECT 1 FROM pragma_index_list('message_map') WHERE origin='u')`).Scan(&legacy); err != nil || !legacy {
		return err
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	_, err = tx.Exec(`ALTER TABLE message_map RENAME TO message_map_legacy;
DROP INDEX message_channel_timestamp;
DROP INDEX idx_message_map_gian_conv;` + bridgeSchema + `
INSERT INTO message_map SELECT * FROM message_map_legacy;
DROP TABLE message_map_legacy;`)
	if err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Store) pausedLocal(id string) (bool, error) {
	var paused bool
	err := s.db.QueryRow("SELECT EXISTS(SELECT 1 FROM paused_channels WHERE gian_conv_id=?)", id).Scan(&paused)
	return paused, err
}

func (s *Store) paused(channel string) (bool, error) {
	var paused bool
	err := s.db.QueryRow("SELECT EXISTS(SELECT 1 FROM paused_channels WHERE slack_channel_id=?)", channel).Scan(&paused)
	return paused, err
}

const pendingFilePrefix = "file:"

func (s *Store) resolveFileShare(ev SlackEvent) (bool, error) {
	for _, file := range ev.Files {
		result, err := s.db.Exec("UPDATE message_map SET slack_ts=? WHERE slack_channel_id=? AND slack_ts=?",
			ev.TS, ev.Channel, pendingFilePrefix+file.ID)
		if err != nil {
			return false, err
		}
		if n, err := result.RowsAffected(); n != 0 || err != nil {
			return n != 0, err
		}
	}
	return false, nil
}

func (s *Store) recordUpload(channel, file string) error {
	_, err := s.db.Exec("INSERT OR IGNORE INTO uploaded_files VALUES(?,?)", channel, file)
	return err
}

func (s *Store) uploaded(channel, file string) (bool, error) {
	var found bool
	err := s.db.QueryRow("SELECT EXISTS(SELECT 1 FROM uploaded_files WHERE slack_channel_id=? AND file_id=?)", channel, file).Scan(&found)
	return found, err
}

// Close closes the underlying SQLite connection.
func (s *Store) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.Close()
}

// LoadConfig loads non-secret bridge configuration (returning safe defaults if unset).
func (s *Store) LoadConfig() (BridgeConfig, error) {
	cfg := BridgeConfig{
		Enabled:       false,
		ThinkingEmoji: DefaultThinkingEmoji,
		DoneEmoji:     DefaultDoneEmoji,
		ChannelMap:    make(map[string]string),
	}
	var enabledInt, autoInt int
	var channelMapRaw string
	err := s.db.QueryRow(
		`SELECT enabled, owner_slack_user_id, thinking_emoji, done_emoji, auto_channels, channel_map_json
		 FROM bridge_config WHERE id = 1`,
	).Scan(&enabledInt, &cfg.OwnerSlackUserID, &cfg.ThinkingEmoji, &cfg.DoneEmoji, &autoInt, &channelMapRaw)
	if errors.Is(err, sql.ErrNoRows) {
		return cfg, nil
	}
	if err != nil {
		return BridgeConfig{}, err
	}
	cfg.Enabled = enabledInt != 0
	cfg.AutoChannels = autoInt != 0
	cfg.ThinkingEmoji = NormalizeThinkingEmoji(cfg.ThinkingEmoji)
	cfg.DoneEmoji = NormalizeDoneEmoji(cfg.DoneEmoji)
	if strings.TrimSpace(channelMapRaw) != "" {
		_ = json.Unmarshal([]byte(channelMapRaw), &cfg.ChannelMap)
	}
	if cfg.ChannelMap == nil {
		cfg.ChannelMap = make(map[string]string)
	}
	return cfg, nil
}

// SaveConfig persists non-secret bridge configuration.
func (s *Store) SaveConfig(cfg BridgeConfig) error {
	enabledInt := 0
	if cfg.Enabled {
		enabledInt = 1
	}
	autoInt := 0
	if cfg.AutoChannels {
		autoInt = 1
	}
	chMap := cfg.ChannelMap
	if chMap == nil {
		chMap = make(map[string]string)
	}
	rawMap, err := json.Marshal(chMap)
	if err != nil {
		return err
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err = s.db.Exec(
		`INSERT INTO bridge_config (
			id, enabled, owner_slack_user_id, thinking_emoji, done_emoji, auto_channels, channel_map_json, updated_at
		) VALUES (1, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			enabled = excluded.enabled,
			owner_slack_user_id = excluded.owner_slack_user_id,
			thinking_emoji = excluded.thinking_emoji,
			done_emoji = excluded.done_emoji,
			auto_channels = excluded.auto_channels,
			channel_map_json = excluded.channel_map_json,
			updated_at = excluded.updated_at`,
		enabledInt,
		strings.TrimSpace(cfg.OwnerSlackUserID),
		NormalizeThinkingEmoji(cfg.ThinkingEmoji),
		NormalizeDoneEmoji(cfg.DoneEmoji),
		autoInt,
		string(rawMap),
		now,
	)
	return err
}

// UpsertBotBinding inserts or updates non-secret metadata for a local bot's Slack App binding.
func (s *Store) UpsertBotBinding(b BotBinding) error {
	if strings.TrimSpace(b.BotID) == "" {
		return errors.New("slackbridge: bot_id is required")
	}
	if strings.TrimSpace(b.GianMemberID) == "" {
		b.GianMemberID = "bot_" + strings.TrimSpace(b.BotID)
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err := s.db.Exec(
		`INSERT INTO bot_bindings (
			bot_id, gian_member_id, display_name, slack_app_id, slack_bot_user_id, slack_bot_id, slack_dm_channel_id, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(bot_id) DO UPDATE SET
			gian_member_id = excluded.gian_member_id,
			display_name = excluded.display_name,
			slack_app_id = excluded.slack_app_id,
			slack_bot_user_id = excluded.slack_bot_user_id,
			slack_bot_id = excluded.slack_bot_id,
			slack_dm_channel_id = excluded.slack_dm_channel_id,
			updated_at = excluded.updated_at`,
		strings.TrimSpace(b.BotID),
		strings.TrimSpace(b.GianMemberID),
		strings.TrimSpace(b.DisplayName),
		strings.TrimSpace(b.SlackAppID),
		strings.TrimSpace(b.SlackBotUserID),
		strings.TrimSpace(b.SlackBotID),
		strings.TrimSpace(b.SlackDMChannelID),
		now,
	)
	return err
}

// GetBotBinding fetches a single bot binding by bot_id.
func (s *Store) GetBotBinding(botID string) (BotBinding, bool, error) {
	var b BotBinding
	err := s.db.QueryRow(
		`SELECT bot_id, gian_member_id, display_name, slack_app_id, slack_bot_user_id, slack_bot_id, slack_dm_channel_id, updated_at
		 FROM bot_bindings WHERE bot_id = ?`,
		strings.TrimSpace(botID),
	).Scan(&b.BotID, &b.GianMemberID, &b.DisplayName, &b.SlackAppID, &b.SlackBotUserID, &b.SlackBotID, &b.SlackDMChannelID, &b.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return BotBinding{}, false, nil
	}
	if err != nil {
		return BotBinding{}, false, err
	}
	return b, true, nil
}

// ListBotBindings returns all persisted bot bindings sorted by bot_id.
func (s *Store) ListBotBindings() ([]BotBinding, error) {
	rows, err := s.db.Query(
		`SELECT bot_id, gian_member_id, display_name, slack_app_id, slack_bot_user_id, slack_bot_id, slack_dm_channel_id, updated_at
		 FROM bot_bindings ORDER BY bot_id`,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []BotBinding
	for rows.Next() {
		var b BotBinding
		if err := rows.Scan(&b.BotID, &b.GianMemberID, &b.DisplayName, &b.SlackAppID, &b.SlackBotUserID, &b.SlackBotID, &b.SlackDMChannelID, &b.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, rows.Err()
}

// DeleteBotBinding removes a bot binding by bot_id.
func (s *Store) DeleteBotBinding(botID string) error {
	_, err := s.db.Exec(`DELETE FROM bot_bindings WHERE bot_id = ?`, strings.TrimSpace(botID))
	return err
}

// SetChannelMap inserts or updates the mapping between gianConvID and slackChannelID.
func (s *Store) SetChannelMap(gianConvID, slackChannelID string) error {
	now := time.Now().UTC().Format(time.RFC3339Nano)
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	// Clear any stale row holding slackChannelID for a different conversation before upserting.
	if _, err := tx.Exec(`DELETE FROM channel_map WHERE slack_channel_id = ? AND gian_conv_id != ?`, slackChannelID, gianConvID); err != nil {
		return err
	}
	if _, err := tx.Exec(
		`INSERT INTO channel_map (gian_conv_id, slack_channel_id, created_at)
		 VALUES (?, ?, ?)
		 ON CONFLICT(gian_conv_id) DO UPDATE SET slack_channel_id = excluded.slack_channel_id`,
		gianConvID, slackChannelID, now,
	); err != nil {
		return err
	}
	return tx.Commit()
}

// DeleteChannelMapBySlackChannel removes a channel mapping by Slack channel ID.
func (s *Store) DeleteChannelMapBySlackChannel(slackChannelID string) error {
	if strings.TrimSpace(slackChannelID) == "" {
		return nil
	}
	_, err := s.db.Exec(`DELETE FROM channel_map WHERE slack_channel_id = ?`, strings.TrimSpace(slackChannelID))
	return err
}

// DeleteChannelMapByGianConv removes a channel mapping by local Gian conversation ID.
func (s *Store) DeleteChannelMapByGianConv(gianConvID string) error {
	if strings.TrimSpace(gianConvID) == "" {
		return nil
	}
	_, err := s.db.Exec(`DELETE FROM channel_map WHERE gian_conv_id = ?`, strings.TrimSpace(gianConvID))
	return err
}

// SlackChannelForGian looks up the Slack channel ID for a Gian-IM conversation ID.
func (s *Store) SlackChannelForGian(gianConvID string) (string, bool, error) {
	var slackID string
	err := s.db.QueryRow(`SELECT slack_channel_id FROM channel_map WHERE gian_conv_id = ?`, gianConvID).Scan(&slackID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return slackID, true, nil
}

// MirroredSince tells whether a conversation is a channel mirrored from Slack, and since when.
func (s *Store) MirroredSince(gianConvID string) (time.Time, bool, error) {
	var at string
	err := s.db.QueryRow(`SELECT created_at FROM channel_map WHERE gian_conv_id = ?`, gianConvID).Scan(&at)
	if errors.Is(err, sql.ErrNoRows) {
		return time.Time{}, false, nil
	}
	if err != nil {
		return time.Time{}, false, err
	}
	since, err := time.Parse(time.RFC3339Nano, at)
	return since, err == nil, err
}

// GianConvForSlack looks up the Gian-IM conversation ID for a Slack channel ID.
func (s *Store) GianConvForSlack(slackChannelID string) (string, bool, error) {
	var gianID string
	err := s.db.QueryRow(`SELECT gian_conv_id FROM channel_map WHERE slack_channel_id = ?`, slackChannelID).Scan(&gianID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return gianID, true, nil
}

// ListChannelMaps returns all persisted channel mappings sorted by gian_conv_id.
func (s *Store) ListChannelMaps() ([]ChannelMapping, error) {
	rows, err := s.db.Query(`SELECT gian_conv_id, slack_channel_id, created_at FROM channel_map ORDER BY gian_conv_id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []ChannelMapping
	for rows.Next() {
		var m ChannelMapping
		if err := rows.Scan(&m.GianConvID, &m.SlackChannelID, &m.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// PutMessageMap inserts a message mapping if not already present, or updates it when
// the conversation has been remapped to a different Slack channel.
func (s *Store) PutMessageMap(m MessageMapping) error {
	if m.CreatedAt == "" {
		m.CreatedAt = time.Now().UTC().Format(time.RFC3339Nano)
	}
	if m.SlackTokenKind == "" {
		m.SlackTokenKind = TokenKindBot
	}
	deletedInt := 0
	if m.Deleted {
		deletedInt = 1
	}
	_, err := s.db.Exec(
		`INSERT INTO message_map (
			gian_msg_id, gian_conv_id, gian_root_id,
			slack_channel_id, slack_ts, slack_thread_ts,
			origin, slack_token_kind, last_body, deleted, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(gian_msg_id) DO UPDATE SET
			gian_conv_id = excluded.gian_conv_id,
			gian_root_id = excluded.gian_root_id,
			slack_channel_id = excluded.slack_channel_id,
			slack_ts = excluded.slack_ts,
			slack_thread_ts = excluded.slack_thread_ts,
			origin = excluded.origin,
			slack_token_kind = excluded.slack_token_kind,
			last_body = excluded.last_body,
			deleted = excluded.deleted,
			created_at = excluded.created_at
		WHERE message_map.slack_channel_id != excluded.slack_channel_id`,
		m.GianMsgID, m.GianConvID, m.GianRootID,
		m.SlackChannelID, m.SlackTS, m.SlackThreadTS,
		m.Origin, m.SlackTokenKind, m.LastBody, deletedInt, m.CreatedAt,
	)
	if err == nil && m.Origin == OriginSlack {
		_, err = s.db.Exec("DELETE FROM sync_state WHERE key=?", "inbound-id:"+m.SlackChannelID+":"+m.SlackTS)
	}
	return err
}

func scanMessageMapping(row *sql.Row) (MessageMapping, bool, error) {
	var m MessageMapping
	var deletedInt int
	err := row.Scan(
		&m.GianMsgID, &m.GianConvID, &m.GianRootID,
		&m.SlackChannelID, &m.SlackTS, &m.SlackThreadTS,
		&m.Origin, &m.SlackTokenKind, &m.LastBody, &deletedInt, &m.CreatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return MessageMapping{}, false, nil
	}
	if err != nil {
		return MessageMapping{}, false, err
	}
	m.Deleted = deletedInt != 0
	// A pending upload deduplicates replays but is not a Slack API timestamp.
	if strings.HasPrefix(m.SlackTS, pendingFilePrefix) {
		m.SlackTS = ""
	}
	return m, true, nil
}

// GetMessageByGianID looks up a message mapping by Gian-IM message ID.
func (s *Store) GetMessageByGianID(gianMsgID string) (MessageMapping, bool, error) {
	row := s.db.QueryRow(
		`SELECT gian_msg_id, gian_conv_id, gian_root_id,
		        slack_channel_id, slack_ts, slack_thread_ts,
		        origin, slack_token_kind, last_body, deleted, created_at
		 FROM message_map WHERE gian_msg_id = ?`,
		gianMsgID,
	)
	return scanMessageMapping(row)
}

// GetMessageByGianIDInChannel looks up a message mapping scoped to a specific Slack channel ID.
func (s *Store) GetMessageByGianIDInChannel(gianMsgID, slackChannelID string) (MessageMapping, bool, error) {
	row := s.db.QueryRow(
		`SELECT gian_msg_id, gian_conv_id, gian_root_id,
		        slack_channel_id, slack_ts, slack_thread_ts,
		        origin, slack_token_kind, last_body, deleted, created_at
		 FROM message_map WHERE gian_msg_id = ? AND slack_channel_id = ?`,
		gianMsgID, slackChannelID,
	)
	return scanMessageMapping(row)
}

// GetMessageBySlackTS looks up a message mapping by Slack channel and message timestamp.
func (s *Store) GetMessageBySlackTS(slackChannelID, slackTS string) (MessageMapping, bool, error) {
	row := s.db.QueryRow(
		`SELECT gian_msg_id, gian_conv_id, gian_root_id,
		        slack_channel_id, slack_ts, slack_thread_ts,
		        origin, slack_token_kind, last_body, deleted, created_at
		 FROM message_map WHERE slack_channel_id = ? AND slack_ts = ?`,
		slackChannelID, slackTS,
	)
	return scanMessageMapping(row)
}

// UpdateMessageBody records the latest synced text body for loop-free edit mirroring.
func (s *Store) UpdateMessageBody(gianMsgID, body string) error {
	_, err := s.db.Exec(`UPDATE message_map SET last_body = ? WHERE gian_msg_id = ?`, body, gianMsgID)
	return err
}

// MarkMessageDeleted marks a mapped message as deleted to suppress duplicate delete echoes.
func (s *Store) MarkMessageDeleted(gianMsgID string) error {
	_, err := s.db.Exec(`UPDATE message_map SET deleted = 1 WHERE gian_msg_id = ?`, gianMsgID)
	return err
}

// GetSyncedReactions returns the map of Unicode emoji -> Slack token kind currently synced for gianMsgID.
func (s *Store) GetSyncedReactions(gianMsgID string) (map[string]string, error) {
	rows, err := s.db.Query(`SELECT emoji, token_kind FROM message_reactions WHERE gian_msg_id = ?`, gianMsgID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make(map[string]string)
	for rows.Next() {
		var emoji, kind string
		if err := rows.Scan(&emoji, &kind); err != nil {
			return nil, err
		}
		out[emoji] = kind
	}
	return out, rows.Err()
}

// SetSyncedReaction records a synced reaction for gianMsgID.
func (s *Store) SetSyncedReaction(gianMsgID, emoji, tokenKind string) error {
	if tokenKind == "" {
		tokenKind = TokenKindBot
	}
	_, err := s.db.Exec(
		`INSERT INTO message_reactions (gian_msg_id, emoji, token_kind)
		 VALUES (?, ?, ?)
		 ON CONFLICT(gian_msg_id, emoji) DO UPDATE SET token_kind = excluded.token_kind`,
		gianMsgID, emoji, tokenKind,
	)
	return err
}

// DeleteSyncedReaction removes a synced reaction record for gianMsgID.
func (s *Store) DeleteSyncedReaction(gianMsgID, emoji string) error {
	_, err := s.db.Exec(`DELETE FROM message_reactions WHERE gian_msg_id = ? AND emoji = ?`, gianMsgID, emoji)
	return err
}

// GetSyncState fetches a key from sync_state.
func (s *Store) GetSyncState(key string) (string, bool, error) {
	var val string
	err := s.db.QueryRow(`SELECT value FROM sync_state WHERE key = ?`, key).Scan(&val)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return val, true, nil
}

// SetSyncState upserts a key in sync_state.
func (s *Store) SetSyncState(key, value string) error {
	_, err := s.db.Exec(
		`INSERT INTO sync_state (key, value) VALUES (?, ?)
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
		key, value,
	)
	return err
}

// GetLastEventSeq returns the last processed local Gian-IM event sequence number (0 if unset).
func (s *Store) GetLastEventSeq() (int64, error) {
	val, ok, err := s.GetSyncState(SyncKeyLastEventSeq)
	if err != nil || !ok {
		return 0, err
	}
	seq, err := strconv.ParseInt(strings.TrimSpace(val), 10, 64)
	if err != nil {
		return 0, fmt.Errorf("slackbridge: parse last_event_seq %q: %w", val, err)
	}
	return seq, nil
}

// SetLastEventSeq persists the last processed local Gian-IM event sequence number.
func (s *Store) SetLastEventSeq(seq int64) error {
	return s.SetSyncState(SyncKeyLastEventSeq, strconv.FormatInt(seq, 10))
}
