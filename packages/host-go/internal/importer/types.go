package importer

import (
	"errors"
	"time"
)

const (
	// MaxRetainDays caps RetainDays safely below time.Duration's ~106,751-day int64 nanosecond limit (P1-06).
	MaxRetainDays = 36500
)

var (
	// ErrSourceNotFound is returned when the legacy 0.7.x database file does not exist.
	ErrSourceNotFound = errors.New("importer: legacy database not found")
	// ErrInvalidOptions is returned when required importer arguments are missing.
	ErrInvalidOptions = errors.New("importer: invalid options")
	// ErrSourceMutated is returned when the legacy DB or WAL changed while staging a read-only snapshot (P0-01).
	ErrSourceMutated = errors.New("importer: legacy database was modified concurrently during snapshot staging")
	// ErrIncompleteLegacyMigration is returned when legacy event_storage_meta indicates an active/failed migration (P1-11).
	ErrIncompleteLegacyMigration = errors.New("importer: legacy database has incomplete event_storage_v3 migration")
	// ErrReconciliationFailed is returned when target row/byte counts do not reconcile with source (P1-11).
	ErrReconciliationFailed = errors.New("importer: post-import reconciliation mismatch")
	// ErrFileConflict is returned when a target memory/connector file exists with differing content (P1-09).
	ErrFileConflict = errors.New("importer: target file exists with conflicting content")
	// ErrSymlinkEscape is returned when a source or destination path traverses a symlink (R2-02).
	ErrSymlinkEscape = errors.New("importer: symlink path escape refused")
	// ErrMissingConnectorCredential is returned when an active managed connector's credential file is missing (R2-03).
	ErrMissingConnectorCredential = errors.New("importer: active managed connector credential file missing")
	// ErrInvalidPermissions is returned when an existing connector credential/dir has unsafe permissions (R2-03).
	ErrInvalidPermissions = errors.New("importer: unsafe file or directory permissions")
	// ErrInvalidLegacyData is returned when mandatory legacy fields (such as timestamps) are malformed (R2-13).
	ErrInvalidLegacyData = errors.New("importer: malformed legacy database value")
)

// Options configures a one-shot strictly read-only 0.7.x -> 0.8.0 data import.
type Options struct {
	// LegacyDBPath is the path to the legacy 0.7.x gian.db file (never opened directly by SQLite).
	LegacyDBPath string
	// LegacyDataDir is the optional legacy data directory containing agents.json,
	// settings.json, and bots/<botId>/{memory,connectors}/. Defaults to filepath.Dir(LegacyDBPath).
	LegacyDataDir string
	// TargetDataDir is the optional 0.8.0 data directory where non-destructive bot memory
	// and managed connector credential copies are placed.
	TargetDataDir string
	// CopyBotMemory copies legacy <LegacyDataDir>/bots/<botId>/memory/ files into
	// <TargetDataDir>/bots/<botId>/memory/ without modifying legacy files.
	CopyBotMemory bool
	// CopyConnectorCredentials copies active managed connector credential files with 0600 perms.
	CopyConnectorCredentials bool
	// DryRun stages an isolated snapshot and executes all mappings inside a rolled-back
	// transaction without persisting any DB changes or copying files.
	DryRun bool
	// Force bypasses the full-snapshot completion marker while keeping all writes idempotent.
	Force bool
	// ForceReverify forces full committed-target DB re-verification even when a matching
	// completion marker is already present (P2-1).
	ForceReverify bool
	// RetainDays limits imported sessions (and their session-scoped child rows) to sessions
	// updated within the last RetainDays days (plus PA Bot primary sessions and FK-required
	// sessions). Zero disables age filtering and imports all sessions (P0-2b).
	RetainDays int
	// Now is an optional clock used to compute the RetainDays cutoff deterministically in tests.
	Now func() time.Time
	// Progress is an optional callback invoked at material migration stages.
	Progress func(stage, detail string)

	// testAfterDBCommitHook is an internal test seam used to inject post-commit file copy failures (P0-02).
	testAfterDBCommitHook func() error
}

// PrunedCounts tracks legacy rows intentionally pruned by retention policy or skipped
// debug/replay tables (P0-2a, P0-2b).
type PrunedCounts struct {
	Sessions            int `json:"sessions"`
	Turns               int `json:"turns"`
	Events              int `json:"events"`
	EventArtifacts      int `json:"event_artifacts"`
	EventArtifactChunks int `json:"event_artifact_chunks"`
	EventArtifactLinks  int `json:"event_artifact_links"`
	QueueEntries        int `json:"queue_entries"`
	ProxyInteractions   int `json:"proxy_interactions"`
	BotAssignments      int `json:"bot_assignments"`
	Translations        int `json:"translations"`
	TraceEventsSkipped  int `json:"trace_events_skipped"`
	ProxyReplayDropped  int `json:"proxy_replay_dropped"`
}

// ImportCounts tracks imported row counts per clean 0.8.0 entity type.
type ImportCounts struct {
	Settings                int `json:"settings"`
	Workspaces              int `json:"workspaces"`
	Agents                  int `json:"agents"`
	MCPServers              int `json:"mcp_servers"`
	Tasks                   int `json:"tasks"`
	Sessions                int `json:"sessions"`
	Turns                   int `json:"turns"`
	Events                  int `json:"events"`
	EventArtifacts          int `json:"event_artifacts"`
	EventArtifactChunks     int `json:"event_artifact_chunks"`
	EventArtifactLinks      int `json:"event_artifact_links"`
	QueueEntries            int `json:"queue_entries"`
	TraceEvents             int `json:"trace_events"`
	ProxyInteractions       int `json:"proxy_interactions"`
	Schedules               int `json:"schedules"`
	ScheduleRuns            int `json:"schedule_runs"`
	ScheduleConfirmations   int `json:"schedule_confirmations"`
	Bots                    int `json:"bots"`
	BotJobs                 int `json:"bot_jobs"`
	BotAssignments          int `json:"bot_assignments"`
	BotAsks                 int `json:"bot_asks"`
	BotEvents               int `json:"bot_events"`
	BotConnectors           int `json:"bot_connectors"`
	BotConnectorAudits      int `json:"bot_connector_audits"`
	BotMemoryFiles          int `json:"bot_memory_files"`
	ConnectorCredentialFile int `json:"connector_credential_files"`
	IMMembers               int `json:"im_members"`
	IMConversations         int `json:"im_conversations"`
	IMConversationMembers   int `json:"im_conversation_members"`
	IMMessages              int `json:"im_messages"`
	IMAttachments           int `json:"im_attachments"`
	IMAttachmentFiles       int `json:"im_attachment_files"`
	IMReadCursors           int `json:"im_read_cursors"`
	Translations            int `json:"translations"`
	InboxItems              int `json:"inbox_items"`
	OfficialQuotas          int `json:"official_quotas"`
	ProxyReplayRecords      int `json:"proxy_replay_records"`
}

// ReconciliationSummary records verified source vs. target counts and artifact byte totals (P1-11).
type ReconciliationSummary struct {
	SourceEvents             int   `json:"source_events"`
	TargetEvents             int   `json:"target_events"`
	SourceTraces             int   `json:"source_traces"`
	TargetTraces             int   `json:"target_traces"`
	SourceInteractions       int   `json:"source_interactions"`
	TargetInteractions       int   `json:"target_interactions"`
	SourceArtifactChunkBytes int64 `json:"source_artifact_chunk_bytes"`
	TargetArtifactChunkBytes int64 `json:"target_artifact_chunk_bytes"`
	CachedMarkerHit          bool  `json:"cached_marker_hit,omitempty"`
	DBVerified               bool  `json:"db_verified"`
	Verified                 bool  `json:"verified"`
}

// ImportReport provides full visibility into an import run.
type ImportReport struct {
	DryRun          bool                  `json:"dry_run"`
	AlreadyImported bool                  `json:"already_imported"`
	DBImported      bool                  `json:"db_imported"`
	FilesCopied     bool                  `json:"files_copied"`
	RetainDays      int                   `json:"retain_days"`
	RetentionCutoff string                `json:"retention_cutoff,omitempty"`
	SourceDBPath    string                `json:"source_db_path"`
	SourceSHA256    string                `json:"source_sha256"`
	StartedAt       time.Time             `json:"started_at"`
	DurationMs      int64                 `json:"duration_ms"`
	Counts          ImportCounts          `json:"counts"`
	Pruned          PrunedCounts          `json:"pruned"`
	Reconciliation  ReconciliationSummary `json:"reconciliation"`
	Skipped         int                   `json:"skipped"`
	TablesInspected []string              `json:"tables_inspected"`
	Warnings        []string              `json:"warnings,omitempty"`

	// VerifySourceUnchanged revalidates that the live legacy DB and -wal files still match
	// the exact snapshot state imported by this run (used before atomic target promotion, P0-B).
	VerifySourceUnchanged func() error `json:"-"`

	fatalDataErr error
}

func (r *ImportReport) addWarning(msg string) {
	r.Warnings = append(r.Warnings, msg)
}

func (r *ImportReport) recordFatalDataErr(err error) {
	if r != nil && r.fatalDataErr == nil {
		r.fatalDataErr = err
	}
}
