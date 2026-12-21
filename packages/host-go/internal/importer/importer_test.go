package importer

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	_ "github.com/mattn/go-sqlite3"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func buildRichLegacy079Fixture(t *testing.T) (legacyDir string, legacyDBPath string) {
	t.Helper()
	legacyDir = t.TempDir()
	legacyDBPath = filepath.Join(legacyDir, "gian.db")

	db, err := sql.Open("sqlite3", legacyDBPath)
	if err != nil {
		t.Fatalf("open synthetic legacy db: %v", err)
	}
	defer db.Close()

	// Exact legacy 0.7.9 schema subset matching packages/host/migrations/001..121 + event-storage-v3-schema.ts
	schema := `
	CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
	CREATE TABLE workspaces (
		id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE,
		sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT, updated_at TEXT,
		hidden INTEGER DEFAULT 0, pinned INTEGER DEFAULT 0
	);
	CREATE TABLE tasks (
		id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT, status TEXT,
		created_at TEXT, updated_at TEXT, pinned_at TEXT, sort_order INTEGER DEFAULT 0
	);
	CREATE TABLE sessions (
		id TEXT PRIMARY KEY, name TEXT, type TEXT, workspace_id TEXT, executor TEXT,
		model TEXT, approval_mode TEXT, executor_config_json TEXT, active_channel TEXT,
		status TEXT, archived INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT,
		worktree_path TEXT, branch TEXT, thinking_effort TEXT, native_session_id TEXT,
		unread INTEGER DEFAULT 0, task_id TEXT, service_tier TEXT, pinned_at TEXT,
		turn_config_json TEXT, origin_kind TEXT, origin_session_id TEXT,
		origin_turn_id TEXT, origin_source_turn_id TEXT, origin_anchor_type TEXT,
		agent_id TEXT, created_by_actor_kind TEXT, created_by_actor_id TEXT,
		runtime_profile_json TEXT, workspace_order INTEGER DEFAULT 0,
		proxy_binding_json TEXT, hidden INTEGER DEFAULT 0, resource_revision INTEGER DEFAULT 1,
		later_at TEXT, later_remind_at TEXT
	);
	CREATE TABLE turns (
		id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn_number INTEGER NOT NULL,
		status TEXT, summary TEXT, created_at TEXT, completed_at TEXT, config_json TEXT,
		input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL
	);
	CREATE TABLE events (
		id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn_id TEXT NOT NULL,
		call_id TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL,
		sequence INTEGER, created_at TEXT
	);
	CREATE TABLE event_artifacts (
		id TEXT PRIMARY KEY, mime_type TEXT NOT NULL, format TEXT NOT NULL,
		encoding TEXT NOT NULL, byte_length INTEGER NOT NULL, stored_size INTEGER NOT NULL,
		chunk_count INTEGER NOT NULL, created_at TEXT NOT NULL
	);
	CREATE TABLE event_artifact_chunks (
		artifact_id TEXT NOT NULL, chunk_index INTEGER NOT NULL, data BLOB NOT NULL,
		PRIMARY KEY (artifact_id, chunk_index)
	);
	CREATE TABLE event_artifact_links (
		event_id TEXT NOT NULL, artifact_id TEXT NOT NULL, path TEXT NOT NULL,
		PRIMARY KEY (event_id, path)
	);
	CREATE TABLE queue_entries (
		id TEXT PRIMARY KEY, session_id TEXT NOT NULL, text TEXT NOT NULL,
		sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT, items_json TEXT,
		tool_request_id TEXT
	);
	CREATE TABLE schedules (
		id TEXT PRIMARY KEY, name TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL,
		trigger_kind TEXT, trigger_json TEXT NOT NULL, timezone TEXT NOT NULL,
		misfire_policy TEXT NOT NULL, next_run_at TEXT, last_run_at TEXT,
		control_session_id TEXT, created_at TEXT, updated_at TEXT, revision INTEGER DEFAULT 1,
		failure_count INTEGER DEFAULT 0, execution_session_id TEXT
	);
	CREATE TABLE schedule_runs (
		id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL, scheduled_for TEXT NOT NULL,
		status TEXT NOT NULL, turn_id TEXT, error_message TEXT,
		created_at TEXT, started_at TEXT, finished_at TEXT, trigger_source TEXT, attempt INTEGER
	);
	CREATE TABLE schedule_confirmations (
		id TEXT PRIMARY KEY, control_session_id TEXT, status TEXT NOT NULL,
		payload_json TEXT NOT NULL, schedule_id TEXT, expires_at TEXT NOT NULL,
		created_at TEXT, resolved_at TEXT
	);
	CREATE TABLE pa_bots (
		id TEXT PRIMARY KEY, name TEXT NOT NULL, instructions TEXT, agent_id TEXT,
		created_at INTEGER, session_id TEXT, paused_at INTEGER, deleted_at INTEGER,
		icon TEXT, color TEXT, allow_external_channels INTEGER DEFAULT 0,
		model TEXT, thinking_effort TEXT
	);
	CREATE TABLE pa_jobs (
		id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, title TEXT NOT NULL, goal TEXT,
		status TEXT, outcome TEXT, created_at INTEGER, updated_at INTEGER, plan_json TEXT
	);
	CREATE TABLE pa_assignments (
		id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, job_id TEXT, session_id TEXT NOT NULL,
		title TEXT NOT NULL, reason TEXT, status TEXT, created_at INTEGER, updated_at INTEGER,
		delivery_id TEXT, worker_kind TEXT
	);
	CREATE TABLE pa_asks (
		id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, job_id TEXT, question TEXT NOT NULL,
		options TEXT, session_id TEXT, interaction_id TEXT, status TEXT, answer TEXT,
		created_at INTEGER, answered_at INTEGER, ask_key TEXT
	);
	CREATE TABLE pa_events (
		id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, job_id TEXT, source TEXT,
		kind TEXT NOT NULL, payload TEXT, created_at INTEGER, delivered_at INTEGER, delivery_status TEXT
	);
	CREATE TABLE pa_connectors (
		id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, name TEXT NOT NULL, token_hash TEXT NOT NULL,
		wake INTEGER DEFAULT 1, created_at INTEGER, revoked_at INTEGER,
		description TEXT, credential_version TEXT, created_by TEXT, last_used_at INTEGER
	);
	CREATE TABLE pa_connector_audit (
		id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, connector_id TEXT NOT NULL,
		action TEXT NOT NULL, status TEXT, detail_json TEXT, created_at INTEGER
	);
	CREATE TABLE pa_conversations (
		id TEXT PRIMARY KEY, kind TEXT NOT NULL, created_at INTEGER
	);
	CREATE TABLE pa_conversation_members (
		channel_id TEXT NOT NULL, actor_kind TEXT NOT NULL, actor_id TEXT NOT NULL, active INTEGER DEFAULT 1
	);
	CREATE TABLE pa_group_rooms (
		channel_id TEXT PRIMARY KEY, epoch TEXT, title TEXT NOT NULL, revision INTEGER DEFAULT 1
	);
	CREATE TABLE pa_group_messages (
		seq INTEGER PRIMARY KEY, id TEXT NOT NULL, channel_id TEXT NOT NULL, epoch TEXT,
		root_id TEXT, created_at INTEGER, author_kind TEXT, author_id TEXT,
		author_name TEXT, text TEXT, mentioned TEXT, reactions TEXT
	);
	CREATE TABLE pa_channel_epochs (
		bot_id TEXT NOT NULL, session_id TEXT NOT NULL, epoch TEXT NOT NULL, created_at INTEGER, PRIMARY KEY (bot_id, epoch)
	);
	CREATE TABLE pa_dm_lifetimes (
		channel_id TEXT NOT NULL, bot_id TEXT NOT NULL, session_id TEXT NOT NULL, created_at INTEGER,
		PRIMARY KEY (channel_id)
	);
	CREATE TABLE pa_channel_entries (
		seq INTEGER PRIMARY KEY, id TEXT NOT NULL, epoch TEXT, scope TEXT, root_id TEXT,
		kind TEXT, created_at INTEGER, body TEXT
	);
	CREATE TABLE pa_channel_reads (
		epoch TEXT NOT NULL, actor_id TEXT NOT NULL, scope_key TEXT NOT NULL,
		read_through INTEGER NOT NULL, delivered_through INTEGER NOT NULL DEFAULT 0, changed_revision INTEGER NOT NULL DEFAULT 1,
		PRIMARY KEY (epoch, actor_id, scope_key)
	);
	CREATE TABLE im_translation_results (
		id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, cache_key TEXT NOT NULL,
		record_json TEXT NOT NULL, created_at TEXT NOT NULL
	);
	CREATE TABLE im_translation_preferences (
		scope_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0,
		remote_after_sequence INTEGER DEFAULT 0
	);
	CREATE TABLE official_quota_snapshots (
		scope_key TEXT PRIMARY KEY, agent_id TEXT NOT NULL, plugin_id TEXT,
		status TEXT NOT NULL, fetched_at INTEGER, windows_json TEXT, balances_json TEXT,
		updated_at INTEGER, eligibility TEXT
	);
	CREATE TABLE inbox_items (
		id TEXT PRIMARY KEY, source_kind TEXT, status TEXT, generation INTEGER,
		revision INTEGER, read_at TEXT, title TEXT, summary TEXT, target_json TEXT,
		created_at TEXT, updated_at TEXT, read_generation INTEGER, source_key TEXT
	);
	`
	if _, err := db.Exec(schema); err != nil {
		t.Fatalf("create legacy schema: %v", err)
	}

	seed := `
	INSERT INTO config (key, value) VALUES
		('theme', 'dark'),
		('accent', 'teal'),
		('workspace_root', '/Users/dev/Coding');

	INSERT INTO workspaces (id, name, path, sort_order, pinned, created_at, updated_at) VALUES
		('ws-main', 'GianDev', '/Users/dev/Coding/Gian-Dev', 0, 1, '2026-10-01T10:00:00Z', '2026-10-02T10:00:00Z'),
		('ws-im', 'GianIM', '/Users/dev/Coding/Gian-IM', 1, 0, '2026-10-01T11:00:00Z', '2026-10-02T11:00:00Z');

	INSERT INTO tasks (id, name, description, status, pinned_at, sort_order, created_at, updated_at) VALUES
		('task-1', 'Migrate Host', 'Move host to Go 0.8', 'open', '2026-10-03T00:00:00Z', 0, '2026-10-01T00:00:00Z', '2026-10-03T00:00:00Z');

	INSERT INTO sessions (
		id, name, type, workspace_id, executor, model, approval_mode, executor_config_json,
		active_channel, status, archived, created_at, updated_at, worktree_path, branch,
		thinking_effort, native_session_id, unread, task_id, pinned_at,
		origin_kind, origin_session_id, origin_turn_id, origin_source_turn_id, agent_id, workspace_order,
		resource_revision, later_at, later_remind_at
	) VALUES
		('sess-1', 'Core Architecture', 'coding', 'ws-main', 'claude', 'claude-opus-4', 'ask', '{"fast":true}',
		 'web', 'idle', 0, '2026-10-05T10:00:00Z', '2026-10-05T12:00:00Z', '/tmp/wt-arch', 'feat/arch',
		 'high', 'native-123', 1, 'task-1', '2026-10-05T11:00:00Z',
		 'fork', 'sess-0', 'turn-0', 'src-turn-0', 'agent-claude-1', 2, 7, '2026-10-06T00:00:00Z', '2026-10-07T09:00:00Z'),
		('sess-bot', 'Bot Primary Session', 'pa', NULL, 'codex', 'gpt-5', 'auto', NULL,
		 'pa', 'idle', 0, '2026-10-05T13:00:00Z', '2026-10-05T13:00:00Z', '', '',
		 '', 'native-bot', 0, NULL, NULL,
		 NULL, NULL, NULL, NULL, 'agent-codex-1', 0, 1, NULL, NULL);

	INSERT INTO turns (id, session_id, turn_number, status, summary, created_at, completed_at, config_json, input_tokens, output_tokens, cost_usd) VALUES
		('turn-1', 'sess-1', 1, 'completed', 'Audit M3 requirements', '2026-10-05T10:01:00Z', '2026-10-05T10:02:00Z', '{"model":"claude-opus-4"}', 1200, 450, 0.042),
		('turn-2', 'sess-1', 2, 'completed', 'Implement importer', '2026-10-05T10:05:00Z', '2026-10-05T10:08:00Z', '{}', 900, 300, 0.025);

	INSERT INTO events (id, session_id, turn_id, call_id, type, data, sequence, created_at) VALUES
		('ev-2', 'sess-1', 'turn-1', 'call-1', 'assistant.message', '{"text":"Second ordered event","artifact":{"__gian_artifact":1,"id":"sha256:abcd"}}', 2, '2026-10-05T10:01:30Z'),
		('ev-1', 'sess-1', 'turn-1', 'call-1', 'user.message', '{"text":"First ordered event"}', 1, '2026-10-05T10:01:00Z'),
		('ev-3', 'sess-1', 'turn-2', 'call-2', 'assistant.message', '{"text":"Third ordered event"}', 3, '2026-10-05T10:06:00Z');

	INSERT INTO event_artifacts (id, mime_type, format, encoding, byte_length, stored_size, chunk_count, created_at) VALUES
		('sha256:abcd', 'text/plain', 'text', 'identity', 21, 21, 1, '2026-10-05T10:01:30Z');
	INSERT INTO event_artifact_chunks (artifact_id, chunk_index, data) VALUES
		('sha256:abcd', 0, X'61727469666163742d636f6e74656e742d6461746121');
	INSERT INTO event_artifact_links (event_id, artifact_id, path) VALUES
		('ev-2', 'sha256:abcd', '$.artifact');

	INSERT INTO queue_entries (id, session_id, text, sort_order, created_at, tool_request_id) VALUES
		('q-1', 'sess-1', 'Follow up with tests', 0, '2026-10-05T10:10:00Z', 'tool-req-99');

	INSERT INTO schedules (
		id, name, prompt, status, trigger_kind, trigger_json, timezone, misfire_policy,
		next_run_at, last_run_at, control_session_id, created_at, updated_at, revision,
		failure_count, execution_session_id
	) VALUES
		('sched-1', 'Nightly CI Check', 'Check nightly builds', 'active', 'cron',
		 '{"kind":"cron","expression":"0 2 * * *"}', 'America/Los_Angeles', 'run_once',
		 '2026-12-14T10:00:00Z', '2026-12-13T10:00:00Z', 'sess-1', '2026-10-01T00:00:00Z', '2026-12-13T10:00:00Z', 3,
		 2, 'sess-1');

	INSERT INTO schedule_runs (id, schedule_id, scheduled_for, status, turn_id, created_at, started_at, finished_at, trigger_source, attempt) VALUES
		('srun-1', 'sched-1', '2026-12-13T10:00:00Z', 'completed', 'turn-1', '2026-12-13T10:00:00Z', '2026-12-13T10:00:01Z', '2026-12-13T10:01:00Z', 'cron', 1);

	INSERT INTO schedule_confirmations (id, control_session_id, status, payload_json, schedule_id, expires_at, created_at) VALUES
		('sconf-1', 'sess-1', 'pending', '{"action":"create"}', 'sched-1', '2026-12-20T00:00:00Z', '2026-12-13T00:00:00Z');

	INSERT INTO pa_bots (id, name, instructions, agent_id, created_at, session_id, icon, color, allow_external_channels, model, thinking_effort) VALUES
		('bot-ops', 'OpsBot', 'Watch deployments and alert owner', 'agent-codex-1', 1730000000000, 'sess-bot', 'shield', 'teal', 1, 'gpt-5', 'high');

	INSERT INTO pa_jobs (id, bot_id, title, goal, status, outcome, created_at, updated_at, plan_json) VALUES
		('job-1', 'bot-ops', 'Verify release', 'Run smoke checks', 'completed', 'passed', 1730000010000, 1730000020000, '{"steps":["smoke","canary"]}');

	INSERT INTO pa_assignments (id, bot_id, job_id, session_id, title, reason, status, created_at, updated_at, delivery_id, worker_kind) VALUES
		('asg-1', 'bot-ops', 'job-1', 'sess-1', 'Smoke worker', 'Verify staging', 'completed', 1730000015000, 1730000020000, 'dlv-77', 'subagent');

	INSERT INTO pa_asks (id, bot_id, job_id, question, options, session_id, status, answer, created_at, answered_at, ask_key) VALUES
		('ask-1', 'bot-ops', 'job-1', 'Proceed with deploy?', '["yes","no"]', 'sess-1', 'answered', 'yes', 1730000016000, 1730000017000, 'ask-key-deploy');

	INSERT INTO pa_events (id, bot_id, job_id, source, kind, payload, created_at, delivered_at, delivery_status) VALUES
		('pev-1', 'bot-ops', 'job-1', 'dm', 'progress', '{"note":"all green"}', 1730000018000, 1730000019000, 'delivered');

	INSERT INTO pa_connectors (id, bot_id, name, token_hash, wake, created_at, description, credential_version, created_by, last_used_at) VALUES
		('conn-gh', 'bot-ops', 'github-monitor', 'sha256-hash-gh-token', 1, 1730000005000, 'GitHub PR monitor', 'ver-uuid-1', 'owner', 1730000025000);

	INSERT INTO pa_connector_audit (id, bot_id, connector_id, action, status, detail_json, created_at) VALUES
		('caud-1', 'bot-ops', 'conn-gh', 'send', 'ok', '{"bytes":42}', 1730000025000);

	INSERT INTO pa_conversations (id, kind, created_at) VALUES ('room-eng', 'group', 1730000000000);
	INSERT INTO pa_group_rooms (channel_id, epoch, title, revision) VALUES ('room-eng', 'ep-1', 'Engineering Group', 4);
	INSERT INTO pa_conversation_members (channel_id, actor_kind, actor_id, active) VALUES
		('room-eng', 'owner', 'owner', 1),
		('room-eng', 'bot', 'bot-ops', 1);
	INSERT INTO pa_group_messages (seq, id, channel_id, epoch, root_id, created_at, author_kind, author_id, author_name, text, mentioned, reactions) VALUES
		(1, 'gmsg-1', 'room-eng', 'ep-1', NULL, 1730000100000, 'owner', 'owner', 'Owner', 'Please check staging health', '["bot-ops"]', '[]'),
		(2, 'gmsg-2', 'room-eng', 'ep-1', 'gmsg-1', 1730000110000, 'bot', 'bot-ops', 'OpsBot', 'Staging is healthy and green', '[]', '[{"emoji":"thumbs_up","count":1}]');

	INSERT INTO pa_channel_epochs (bot_id, session_id, epoch, created_at) VALUES ('bot-ops', 'sess-bot', 'ep-bot', 1730000000000);
	INSERT INTO pa_dm_lifetimes (channel_id, bot_id, session_id, created_at) VALUES ('dm-ops', 'bot-ops', 'sess-bot', 1730000000000);
	INSERT INTO pa_channel_entries (seq, id, epoch, scope, root_id, kind, created_at, body) VALUES
		(1, 'centry-1', 'ep-bot', 'channel', NULL, 'bot_reply', 1730000200000, '{"botId":"bot-ops","text":"Nightly summary ready"}');
	INSERT INTO pa_channel_reads (epoch, actor_id, scope_key, read_through, delivered_through, changed_revision) VALUES
		('ep-bot', 'owner', 'channel', 1, 1, 1);

	INSERT INTO im_translation_results (id, scope_id, cache_key, record_json, created_at) VALUES
		('tr-im-1', 'room-eng', 'req-im-1',
		 '{"requestId":"req-im-1","purpose":"read","sourceId":"gmsg-2","sourceText":"Staging is healthy","text":"Staging est sain","targetLanguage":"fr","agentId":"gian:openai-translation","model":"gpt-6-astra"}',
		 '2026-10-06T00:00:00Z');
	INSERT INTO im_translation_preferences (scope_id, enabled, revision, remote_after_sequence) VALUES ('room-eng', 1, 2, 15);

	INSERT INTO official_quota_snapshots (scope_key, agent_id, plugin_id, status, fetched_at, windows_json, balances_json, updated_at, eligibility) VALUES
		('q:claude', 'agent-claude-1', 'claude', 'ready', 1730000300000, '[{"window":"5h","used":10}]', '[]', 1730000300000, 'eligible');

	INSERT INTO inbox_items (id, source_kind, status, generation, revision, title, summary, target_json, created_at, updated_at, read_generation, source_key) VALUES
		('inbox-1', 'approval', 'pending', 1, 2, 'Approval needed', 'Confirm command', '{"type":"session","session_id":"sess-1"}', '2026-10-06T01:00:00Z', '2026-10-06T01:00:00Z', 1, 'approval:sess-1');
	`
	if _, err := db.Exec(seed); err != nil {
		t.Fatalf("seed legacy db: %v", err)
	}
	if err := db.Close(); err != nil {
		t.Fatalf("close legacy db: %v", err)
	}

	// Write legacy data-dir JSON files: agents.json (schema v6) and settings.json.
	agentsJSON := `{
		"schemaVersion": 6,
		"agents": [
			{
				"id": "agent-claude-1",
				"name": "Claude Primary",
				"pluginId": "claude",
				"executor": "claude",
				"enabled": true,
				"home": {"kind": "custom", "path": "/Users/dev/custom-claude-home"},
				"defaults": {"model": "claude-opus-4"}
			},
			{
				"id": "agent-codex-1",
				"name": "Codex Worker",
				"pluginId": "codex",
				"executor": "codex",
				"enabled": true,
				"home": {"kind": "default"}
			}
		]
	}`
	if err := os.WriteFile(filepath.Join(legacyDir, "agents.json"), []byte(agentsJSON), 0o600); err != nil {
		t.Fatalf("write agents.json: %v", err)
	}

	settingsJSON := `{
		"schemaVersion": 1,
		"theme": "light",
		"frame_opacity": 92,
		"chat_font_family": "manrope"
	}`
	if err := os.WriteFile(filepath.Join(legacyDir, "settings.json"), []byte(settingsJSON), 0o600); err != nil {
		t.Fatalf("write settings.json: %v", err)
	}

	// Write legacy bot memory files.
	memDir := filepath.Join(legacyDir, "bots", "bot-ops", "memory", "notes")
	if err := os.MkdirAll(memDir, 0o700); err != nil {
		t.Fatalf("mkdir bot memory: %v", err)
	}
	if err := os.WriteFile(filepath.Join(legacyDir, "bots", "bot-ops", "memory", "MEMORY.md"), []byte("# OpsBot Memory\nAlways verify staging.\n"), 0o600); err != nil {
		t.Fatalf("write MEMORY.md: %v", err)
	}
	if err := os.WriteFile(filepath.Join(memDir, "runbook.md"), []byte("Step 1: check health.\n"), 0o600); err != nil {
		t.Fatalf("write runbook.md: %v", err)
	}

	// Write managed connector credential file (<credential_version> with 0600) and send script (0700).
	connDir := filepath.Join(legacyDir, "bots", "bot-ops", "connectors", "conn-gh")
	if err := os.MkdirAll(connDir, 0o700); err != nil {
		t.Fatalf("mkdir connector dir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(connDir, "ver-uuid-1"), []byte(`{"token":"secret-conn-token","version":"ver-uuid-1"}`), 0o600); err != nil {
		t.Fatalf("write credential file: %v", err)
	}
	if err := os.WriteFile(filepath.Join(connDir, "send"), []byte("#!/bin/sh\necho ok\n"), 0o700); err != nil {
		t.Fatalf("write send script: %v", err)
	}

	return legacyDir, legacyDBPath
}

func TestReadOnlyImportLosslessSHA256AndIdempotency(t *testing.T) {
	ctx := context.Background()
	legacyDir, legacyDBPath := buildRichLegacy079Fixture(t)

	// Make the legacy DB strictly chmod 0444 read-only!
	if err := os.Chmod(legacyDBPath, 0o444); err != nil {
		t.Fatalf("chmod 0444 legacy db: %v", err)
	}
	t.Cleanup(func() { _ = os.Chmod(legacyDBPath, 0o644) })

	shaBefore, err := FileSHA256(legacyDBPath)
	if err != nil {
		t.Fatalf("hash legacy db before: %v", err)
	}

	targetDataDir := t.TempDir()
	targetDB, err := sqlite.Open(ctx, sqlite.Options{
		Path: filepath.Join(targetDataDir, "gian-v2.db"),
	})
	if err != nil {
		t.Fatalf("open target 0.8.0 db: %v", err)
	}
	defer targetDB.Close()

	// 1. Dry-run first: counts must populate, target DB must remain completely empty!
	dryReport, err := Import(ctx, targetDB, Options{
		LegacyDBPath:             legacyDBPath,
		LegacyDataDir:            legacyDir,
		TargetDataDir:            targetDataDir,
		CopyBotMemory:            true,
		CopyConnectorCredentials: true,
		DryRun:                   true,
	})
	if err != nil {
		t.Fatalf("DryRun Import failed: %v", err)
	}
	if !dryReport.DryRun || !dryReport.Reconciliation.Verified ||
		dryReport.Counts.Workspaces != 2 || dryReport.Counts.Sessions != 2 || dryReport.Counts.Events != 3 {
		t.Fatalf("unexpected dry-run report: %+v", dryReport)
	}
	if wsList, err := targetDB.Workspaces().List(ctx); err != nil || len(wsList) != 0 {
		t.Fatalf("dry-run mutated target workspaces: %+v err=%v", wsList, err)
	}

	// 2. Real one-shot import!
	report, err := Import(ctx, targetDB, Options{
		LegacyDBPath:             legacyDBPath,
		LegacyDataDir:            legacyDir,
		TargetDataDir:            targetDataDir,
		CopyBotMemory:            true,
		CopyConnectorCredentials: true,
	})
	if err != nil {
		t.Fatalf("Import failed: %v", err)
	}
	if !report.DBImported || !report.FilesCopied || !report.Reconciliation.Verified {
		t.Fatalf("expected DBImported, FilesCopied, Reconciliation.Verified: %+v", report)
	}
	if report.Reconciliation.SourceArtifactChunkBytes != 22 || report.Reconciliation.TargetArtifactChunkBytes != 22 {
		t.Fatalf("unexpected artifact byte reconciliation: %+v", report.Reconciliation)
	}

	// Verify legacy DB SHA-256 is byte-for-byte identical AFTER import and no -wal/-shm sidecar created!
	shaAfter, err := FileSHA256(legacyDBPath)
	if err != nil {
		t.Fatalf("hash legacy db after: %v", err)
	}
	if shaBefore != shaAfter {
		t.Fatalf("CRITICAL: legacy DB was modified! before=%s after=%s", shaBefore, shaAfter)
	}
	for _, suffix := range []string{"-wal", "-shm", "-journal"} {
		if _, err := os.Stat(legacyDBPath + suffix); err == nil {
			t.Fatalf("CRITICAL: unexpected sidecar file created next to legacy DB: %s", legacyDBPath+suffix)
		}
	}

	// Verify counts in ImportReport.
	c := report.Counts
	if c.Workspaces != 2 || c.Agents != 2 || c.Tasks != 1 ||
		c.Sessions != 2 || c.Turns != 2 || c.Events != 3 ||
		c.EventArtifacts != 1 || c.EventArtifactChunks != 1 || c.EventArtifactLinks != 1 ||
		c.QueueEntries != 1 || c.Schedules != 1 || c.ScheduleRuns != 1 || c.ScheduleConfirmations != 1 ||
		c.Bots != 1 || c.BotJobs != 1 || c.BotAssignments != 1 || c.BotAsks != 1 ||
		c.BotEvents != 1 || c.BotConnectors != 1 || c.BotConnectorAudits != 1 ||
		c.BotMemoryFiles != 2 || c.ConnectorCredentialFile != 2 ||
		c.IMConversations != 2 || c.IMMessages != 3 || c.IMReadCursors != 1 ||
		c.Translations != 1 || c.InboxItems != 1 || c.OfficialQuotas != 1 {
		t.Fatalf("unexpected import counts: %+v warnings=%v", c, report.Warnings)
	}

	// Verify P0-07: settings.json ("light") overrode SQL config ("dark")!
	cfg, err := targetDB.Settings().Load(ctx)
	if err != nil {
		t.Fatalf("load target settings: %v", err)
	}
	if cfg.AppearanceMode != "light" || cfg.SkinLight != "harbor" || cfg.SkinDark != "tidewater" ||
		cfg.Theme != "light" || cfg.ChatFontFamily != "manrope" ||
		cfg.SidebarTranslucency == nil || *cfg.SidebarTranslucency != "on" ||
		cfg.FrameOpacity == nil || *cfg.FrameOpacity != 92 {
		t.Fatalf("settings mismatch: mode=%s light=%s dark=%s theme=%s accent=%s trans=%v opacity=%v font=%s",
			cfg.AppearanceMode, cfg.SkinLight, cfg.SkinDark, cfg.Theme, cfg.Accent, cfg.SidebarTranslucency, cfg.FrameOpacity, cfg.ChatFontFamily)
	}
	if rawOpacity, ok, _ := targetDB.Settings().GetRaw(ctx, "frame_opacity"); !ok || rawOpacity != "92" {
		t.Fatalf("expected raw imported frame_opacity=92, got ok=%v val=%q", ok, rawOpacity)
	}
	if rawAccent, ok, _ := targetDB.Settings().GetRaw(ctx, "accent"); !ok || rawAccent != "teal" {
		t.Fatalf("expected raw imported accent=teal, got ok=%v val=%q", ok, rawAccent)
	}

	// Verify P0-07 extended lossless metadata preserved for turns, queue, schedules, bots, jobs, assignments, asks, events, connectors, quotas, inbox.
	for _, metaKey := range []string{
		legacyMetaPrefix + "queue_entry.q-1",
		legacyMetaPrefix + "schedule.sched-1",
		legacyMetaPrefix + "schedule_run.srun-1",
		legacyMetaPrefix + "pa_bot.bot-ops",
		legacyMetaPrefix + "pa_job.job-1",
		legacyMetaPrefix + "pa_assignment.asg-1",
		legacyMetaPrefix + "pa_ask.ask-1",
		legacyMetaPrefix + "pa_connector.conn-gh",
		legacyMetaPrefix + "official_quota." + encodeCompositeKey("agent-claude-1", "q:claude"),
	} {
		if raw, found, err := targetDB.Settings().GetRaw(ctx, metaKey); err != nil || !found || strings.TrimSpace(raw) == "" {
			t.Fatalf("expected P0-07 lossless metadata key %q, found=%v raw=%q err=%v", metaKey, found, raw, err)
		}
	}
	var turnCfg string
	if err := targetDB.Reader().QueryRowContext(ctx, `SELECT config_json FROM turns WHERE id = 'turn-1'`).Scan(&turnCfg); err != nil {
		t.Fatalf("query turn-1 config_json: %v", err)
	}
	if !strings.Contains(turnCfg, "input_tokens") || !strings.Contains(turnCfg, "0.042") {
		t.Fatalf("missing P0-07 turn metrics in config_json: %s", turnCfg)
	}
	var paEvPayload string
	if err := targetDB.Reader().QueryRowContext(ctx, `SELECT payload_json FROM pa_events WHERE id = 'pev-1'`).Scan(&paEvPayload); err != nil {
		t.Fatalf("query pa_events pev-1: %v", err)
	}
	if !strings.Contains(paEvPayload, "_legacy_delivery") {
		t.Fatalf("missing P0-07 delivery state in pa_events payload_json: %s", paEvPayload)
	}
	var auditCount int
	if err := targetDB.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM pa_connector_audit WHERE connector_id = 'conn-gh'`).Scan(&auditCount); err != nil || auditCount != 1 {
		t.Fatalf("expected 1 pa_connector_audit row for conn-gh, got %d err=%v", auditCount, err)
	}
	var inboxPayload string
	if err := targetDB.Reader().QueryRowContext(ctx, `SELECT legacy_payload_json FROM inbox_items WHERE id = 'inbox-1'`).Scan(&inboxPayload); err != nil {
		t.Fatalf("query inbox_items: %v", err)
	}
	if !strings.Contains(inboxPayload, "read_generation") || !strings.Contains(inboxPayload, "approval:sess-1") {
		t.Fatalf("missing P0-07 inbox generation/source_key metadata: %s", inboxPayload)
	}

	// Verify P0-07: agents.json home.kind="custom" preserved!
	var homeMode, homePath string
	if err := targetDB.Reader().QueryRowContext(ctx, `SELECT home_mode, COALESCE(home_path, '') FROM agents WHERE id = 'agent-claude-1'`).Scan(&homeMode, &homePath); err != nil {
		t.Fatalf("query agent home_mode: %v", err)
	}
	if homeMode != "custom" || homePath != "/Users/dev/custom-claude-home" {
		t.Fatalf("expected custom home mode, got mode=%q path=%q", homeMode, homePath)
	}

	// Verify P0-03: sess-bot has NULL workspace_id and NO synthetic workspace was created!
	var botWS sql.NullString
	if err := targetDB.Reader().QueryRowContext(ctx, `SELECT workspace_id FROM sessions WHERE id = 'sess-bot'`).Scan(&botWS); err != nil {
		t.Fatalf("query sess-bot workspace_id: %v", err)
	}
	if botWS.Valid {
		t.Fatalf("expected NULL workspace_id for sess-bot, got %q", botWS.String)
	}
	var synthCount int
	_ = targetDB.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM workspaces WHERE id = 'ws-imported-default'`).Scan(&synthCount)
	if synthCount != 0 {
		t.Fatalf("synthetic ws-imported-default must never exist")
	}

	// Verify exact event ordering (ev-1 seq 1, ev-2 seq 2, ev-3 seq 3) and artifact chunk bytes.
	rows, err := targetDB.Reader().QueryContext(ctx, `SELECT id, sequence FROM events WHERE session_id = 'sess-1' ORDER BY sequence ASC`)
	if err != nil {
		t.Fatalf("query events: %v", err)
	}
	var evOrder []string
	for rows.Next() {
		var id string
		var seq int
		_ = rows.Scan(&id, &seq)
		evOrder = append(evOrder, id)
	}
	_ = rows.Close()
	if len(evOrder) != 3 || evOrder[0] != "ev-1" || evOrder[1] != "ev-2" || evOrder[2] != "ev-3" {
		t.Fatalf("event order mismatch: %v", evOrder)
	}

	var chunkData []byte
	if err := targetDB.Reader().QueryRowContext(ctx, `SELECT data FROM event_artifact_chunks WHERE artifact_id = 'sha256:abcd'`).Scan(&chunkData); err != nil {
		t.Fatalf("query artifact chunk: %v", err)
	}
	if !bytes.Equal(chunkData, []byte("artifact-content-data!")) {
		t.Fatalf("artifact chunk mismatch: %q", string(chunkData))
	}

	// Verify bot memory files and connector credentials (with 0600 perms) copied non-destructively.
	copiedMem, err := os.ReadFile(filepath.Join(targetDataDir, "bots", "bot-ops", "memory", "MEMORY.md"))
	if err != nil || string(copiedMem) != "# OpsBot Memory\nAlways verify staging.\n" {
		t.Fatalf("copied MEMORY.md mismatch: %q err=%v", string(copiedMem), err)
	}
	credPath := filepath.Join(targetDataDir, "bots", "bot-ops", "connectors", "conn-gh", "ver-uuid-1")
	credInfo, err := os.Stat(credPath)
	if err != nil {
		t.Fatalf("stat copied connector credential file: %v", err)
	}
	if credInfo.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 perms on copied credential file, got %#o", credInfo.Mode().Perm())
	}

	// Verify PA group messages landed in im_messages with thread root_id intact.
	var msgBody, rootID string
	if err := targetDB.Reader().QueryRowContext(ctx, `SELECT body, COALESCE(root_id, '') FROM im_messages WHERE id = 'gmsg-2'`).Scan(&msgBody, &rootID); err != nil {
		t.Fatalf("query im_message gmsg-2: %v", err)
	}
	if msgBody != "Staging is healthy and green" || rootID != "gmsg-1" {
		t.Fatalf("im_message mismatch: body=%q root=%q", msgBody, rootID)
	}

	// Verify P0-06: translated_text came from record_json.text ("Staging est sain")!
	var srcText, trText string
	if err := targetDB.Reader().QueryRowContext(ctx, `SELECT source_text, translated_text FROM translations WHERE id = 'tr-im-1'`).Scan(&srcText, &trText); err != nil {
		t.Fatalf("query translation tr-im-1: %v", err)
	}
	if srcText != "Staging is healthy" || trText != "Staging est sain" {
		t.Fatalf("translation mismatch: source=%q translated=%q", srcText, trText)
	}

	// 3. Re-running Import is idempotent (marker hits immediately).
	rerun1, err := Import(ctx, targetDB, Options{
		LegacyDBPath:             legacyDBPath,
		LegacyDataDir:            legacyDir,
		TargetDataDir:            targetDataDir,
		CopyBotMemory:            true,
		CopyConnectorCredentials: true,
	})
	if err != nil {
		t.Fatalf("idempotent re-run failed: %v", err)
	}
	if !rerun1.AlreadyImported {
		t.Fatalf("expected AlreadyImported=true on second run")
	}

	// 4. Forced re-run (Force: true) also creates ZERO duplicate rows!
	rerun2, err := Import(ctx, targetDB, Options{
		LegacyDBPath:             legacyDBPath,
		LegacyDataDir:            legacyDir,
		TargetDataDir:            targetDataDir,
		CopyBotMemory:            true,
		CopyConnectorCredentials: true,
		Force:                    true,
	})
	if err != nil {
		t.Fatalf("forced re-run failed: %v", err)
	}
	if rerun2.Counts.Workspaces != 0 || rerun2.Counts.Sessions != 0 || rerun2.Counts.Events != 0 ||
		rerun2.Counts.IMMessages != 0 || rerun2.Counts.Bots != 0 || rerun2.Counts.BotMemoryFiles != 0 {
		t.Fatalf("forced re-run inserted duplicate rows: %+v", rerun2.Counts)
	}

	// Final legacy SHA-256 verification after all runs.
	shaFinal, err := FileSHA256(legacyDBPath)
	if err != nil || shaFinal != shaBefore {
		t.Fatalf("legacy DB SHA-256 changed after re-runs: before=%s final=%s err=%v", shaBefore, shaFinal, err)
	}
}

// P0-01: WAL-bearing legacy DB with absent -shm MUST yield committed WAL-only rows
// while creating ZERO files (no -shm!) in the source dir and leaving DB + WAL byte-identical.
func TestP0_01_WALOnlyRowsReadWithoutCreatingSHMOrMutatingSource(t *testing.T) {
	ctx := context.Background()

	// Build a WAL DB and capture main + -wal while WAL contains uncheckpointed committed rows.
	buildDir := t.TempDir()
	buildDBPath := filepath.Join(buildDir, "build.db")
	db, err := sql.Open("sqlite3", buildDBPath)
	if err != nil {
		t.Fatalf("open build db: %v", err)
	}
	if _, err := db.Exec(`
		PRAGMA journal_mode = WAL;
		PRAGMA wal_autocheckpoint = 0;
		CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL);
		CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace_id TEXT, executor TEXT, name TEXT, status TEXT);
		INSERT INTO workspaces VALUES ('ws-base', 'Base', '/tmp/base');
		PRAGMA wal_checkpoint(TRUNCATE);
	`); err != nil {
		t.Fatalf("init WAL db: %v", err)
	}
	// Commit WAL-only rows (never checkpointed into main DB file!).
	if _, err := db.Exec(`
		INSERT INTO workspaces VALUES ('ws-wal-only', 'WALRepo', '/tmp/wal-repo');
		INSERT INTO sessions VALUES ('sess-wal-only', 'ws-wal-only', 'claude', 'WAL Session', 'idle');
	`); err != nil {
		t.Fatalf("insert WAL-only rows: %v", err)
	}

	// Copy ONLY main DB + -wal into an isolated frozen legacy directory (NO -shm file!).
	frozenDir := t.TempDir()
	frozenDBPath := filepath.Join(frozenDir, "gian.db")
	frozenWALPath := frozenDBPath + "-wal"

	copyRaw := func(src, dst string) {
		in, err := os.Open(src)
		if err != nil {
			t.Fatalf("open %s: %v", src, err)
		}
		defer in.Close()
		out, err := os.Create(dst)
		if err != nil {
			t.Fatalf("create %s: %v", dst, err)
		}
		if _, err := io.Copy(out, in); err != nil {
			t.Fatalf("copy %s -> %s: %v", src, dst, err)
		}
		_ = out.Close()
	}
	copyRaw(buildDBPath, frozenDBPath)
	copyRaw(buildDBPath+"-wal", frozenWALPath)
	_ = db.Close()

	walInfo, err := os.Stat(frozenWALPath)
	if err != nil || walInfo.Size() == 0 {
		t.Fatalf("expected non-empty frozen -wal file, stat=%v err=%v", walInfo, err)
	}
	if _, err := os.Stat(frozenDBPath + "-shm"); !os.IsNotExist(err) {
		t.Fatalf("expected absent -shm in frozen source dir")
	}

	// Lock the frozen directory itself read-only (0555) to make any sidecar creation impossible as well!
	if err := os.Chmod(frozenDBPath, 0o444); err != nil {
		t.Fatalf("chmod db: %v", err)
	}
	if err := os.Chmod(frozenWALPath, 0o444); err != nil {
		t.Fatalf("chmod wal: %v", err)
	}
	if err := os.Chmod(frozenDir, 0o555); err != nil {
		t.Fatalf("chmod dir: %v", err)
	}
	t.Cleanup(func() {
		_ = os.Chmod(frozenDir, 0o755)
		_ = os.Chmod(frozenDBPath, 0o644)
		_ = os.Chmod(frozenWALPath, 0o644)
	})

	dbSHABefore, err := FileSHA256(frozenDBPath)
	if err != nil {
		t.Fatalf("hash db before: %v", err)
	}
	walSHABefore, err := FileSHA256(frozenWALPath)
	if err != nil {
		t.Fatalf("hash wal before: %v", err)
	}
	entriesBefore, err := os.ReadDir(frozenDir)
	if err != nil {
		t.Fatalf("readdir before: %v", err)
	}

	targetDB, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer targetDB.Close()

	// Both DryRun and real Run must read the WAL-only rows without touching frozenDir!
	dryRep, err := Import(ctx, targetDB, Options{LegacyDBPath: frozenDBPath, LegacyDataDir: frozenDir, DryRun: true})
	if err != nil {
		t.Fatalf("DryRun on WAL-only DB failed: %v", err)
	}
	if dryRep.Counts.Workspaces != 2 || dryRep.Counts.Sessions != 1 {
		t.Fatalf("DryRun missed WAL-only rows: %+v", dryRep.Counts)
	}

	rep, err := Import(ctx, targetDB, Options{LegacyDBPath: frozenDBPath, LegacyDataDir: frozenDir})
	if err != nil {
		t.Fatalf("Import on WAL-only DB failed: %v", err)
	}
	if rep.Counts.Workspaces != 2 || rep.Counts.Sessions != 1 {
		t.Fatalf("Import missed WAL-only rows: %+v", rep.Counts)
	}

	// Verify WAL-only session actually landed in target DB.
	var sessName string
	if err := targetDB.Reader().QueryRowContext(ctx, `SELECT name FROM sessions WHERE id = 'sess-wal-only'`).Scan(&sessName); err != nil || sessName != "WAL Session" {
		t.Fatalf("WAL-only session missing in target: name=%q err=%v", sessName, err)
	}

	// Verify ZERO files added/modified in source dir and exact SHA-256 of DB + WAL unchanged.
	entriesAfter, _ := os.ReadDir(frozenDir)
	if len(entriesBefore) != len(entriesAfter) {
		t.Fatalf("source directory file count changed: before=%d after=%d", len(entriesBefore), len(entriesAfter))
	}
	if _, err := os.Stat(frozenDBPath + "-shm"); !os.IsNotExist(err) {
		t.Fatalf("CRITICAL: -shm sidecar was created in source directory")
	}
	dbSHAAfter, _ := FileSHA256(frozenDBPath)
	walSHAAfter, _ := FileSHA256(frozenWALPath)
	if dbSHABefore != dbSHAAfter || walSHABefore != walSHAAfter {
		t.Fatalf("source DB or WAL mutated: db(%s vs %s) wal(%s vs %s)", dbSHABefore, dbSHAAfter, walSHABefore, walSHAAfter)
	}
}

// P0-02: Snapshot fingerprint includes settings.json + memory files; failed post-commit file copy
// never marks AlreadyImported=true and retrying cleanly completes all remaining copies.
func TestP0_02_SnapshotFingerprintAndPostCommitFileCopyRetry(t *testing.T) {
	ctx := context.Background()
	legacyDir, legacyDBPath := buildRichLegacy079Fixture(t)
	targetDir := t.TempDir()
	targetDB, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer targetDB.Close()

	// 1. Inject failure immediately after DB commit, before memory/connector copies.
	injectedErr := errors.New("simulated disk full during memory copy")
	rep1, err := Import(ctx, targetDB, Options{
		LegacyDBPath:             legacyDBPath,
		LegacyDataDir:            legacyDir,
		TargetDataDir:            targetDir,
		CopyBotMemory:            true,
		CopyConnectorCredentials: true,
		testAfterDBCommitHook:    func() error { return injectedErr },
	})
	if !errors.Is(err, injectedErr) {
		t.Fatalf("expected injected post-commit error, got %v", err)
	}
	if rep1.AlreadyImported || !rep1.DBImported || rep1.FilesCopied {
		t.Fatalf("unexpected partial failure report: %+v", rep1)
	}
	if _, err := os.Stat(filepath.Join(targetDir, "bots", "bot-ops", "memory", "MEMORY.md")); !os.IsNotExist(err) {
		t.Fatalf("memory file should not exist yet after injected failure")
	}

	// 2. Retry WITHOUT failure hook: must NOT falsely return AlreadyImported=true; must copy all files!
	rep2, err := Import(ctx, targetDB, Options{
		LegacyDBPath:             legacyDBPath,
		LegacyDataDir:            legacyDir,
		TargetDataDir:            targetDir,
		CopyBotMemory:            true,
		CopyConnectorCredentials: true,
	})
	if err != nil {
		t.Fatalf("retry after partial failure failed: %v", err)
	}
	if rep2.AlreadyImported {
		t.Fatalf("retry must NOT report AlreadyImported=true when files were not copied yet")
	}
	if !rep2.DBImported || !rep2.FilesCopied || rep2.Counts.BotMemoryFiles != 2 || rep2.Counts.ConnectorCredentialFile != 2 {
		t.Fatalf("retry did not copy remaining files: %+v", rep2)
	}

	// 3. Third run now hits full completion marker cleanly.
	rep3, err := Import(ctx, targetDB, Options{
		LegacyDBPath:             legacyDBPath,
		LegacyDataDir:            legacyDir,
		TargetDataDir:            targetDir,
		CopyBotMemory:            true,
		CopyConnectorCredentials: true,
	})
	if err != nil || !rep3.AlreadyImported {
		t.Fatalf("expected AlreadyImported=true after full completion, got rep=%+v err=%v", rep3, err)
	}

	// 4. Modifying settings.json MUST change SourceSHA256 so updated config isn't skipped!
	if err := os.WriteFile(filepath.Join(legacyDir, "settings.json"), []byte(`{"schemaVersion":1,"theme":"warm"}`), 0o600); err != nil {
		t.Fatalf("update settings.json: %v", err)
	}
	rep4, err := Import(ctx, targetDB, Options{
		LegacyDBPath:             legacyDBPath,
		LegacyDataDir:            legacyDir,
		TargetDataDir:            targetDir,
		CopyBotMemory:            true,
		CopyConnectorCredentials: true,
	})
	if err != nil {
		t.Fatalf("re-import after settings.json change failed: %v", err)
	}
	if rep4.AlreadyImported || rep4.SourceSHA256 == rep3.SourceSHA256 {
		t.Fatalf("changing settings.json must produce a new snapshot fingerprint")
	}
	rawTheme, ok, _ := targetDB.Settings().GetRaw(ctx, "theme")
	if !ok || rawTheme != "warm" {
		t.Fatalf("expected updated settings.json raw theme='warm', got ok=%v val=%q", ok, rawTheme)
	}
	cfg, _ := targetDB.Settings().Load(ctx)
	if cfg.AppearanceMode != "light" || cfg.SkinLight != "harbor" {
		t.Fatalf("expected migrated appearance_mode='light' skin_light='harbor' (from teal accent), got mode=%q light=%q", cfg.AppearanceMode, cfg.SkinLight)
	}
}

// P0-04: Two sessions sharing identical event_id in trace_events and interaction_id in
// proxy_interactions MUST import as 2->2 traces and 2->2 interactions with 0 silent drops.
func TestP0_04_SessionScopedCompositeTraceAndInteractionIDs(t *testing.T) {
	ctx := context.Background()
	legacyDir := t.TempDir()
	legacyDBPath := filepath.Join(legacyDir, "gian.db")

	db, err := sql.Open("sqlite3", legacyDBPath)
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	_, err = db.Exec(`
		CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace_id TEXT, executor TEXT, name TEXT, status TEXT);
		CREATE TABLE trace_events (
			session_id TEXT NOT NULL, event_id TEXT NOT NULL, turn_id TEXT,
			kind TEXT NOT NULL, summary TEXT, payload_json TEXT, created_at TEXT,
			PRIMARY KEY (session_id, event_id)
		);
		CREATE TABLE proxy_interactions (
			session_id TEXT NOT NULL, interaction_id TEXT NOT NULL, turn_id TEXT,
			kind TEXT NOT NULL, status TEXT NOT NULL, request_json TEXT, response_json TEXT,
			created_at TEXT, resolved_at TEXT,
			PRIMARY KEY (session_id, interaction_id)
		);
		CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER);
		CREATE TABLE pa_asks (
			id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, question TEXT NOT NULL,
			session_id TEXT, interaction_id TEXT, status TEXT, created_at INTEGER
		);

		INSERT INTO sessions VALUES ('sess-a', NULL, 'claude', 'Session A', 'idle');
		INSERT INTO sessions VALUES ('sess-b', NULL, 'claude', 'Session B', 'idle');

		INSERT INTO trace_events VALUES
			('sess-a', 'te-shared', NULL, 'tool.call', 'A trace', '{"a":1}', '2026-10-05T10:00:00Z'),
			('sess-b', 'te-shared', NULL, 'tool.call', 'B trace', '{"b":2}', '2026-10-05T10:01:00Z');

		INSERT INTO proxy_interactions VALUES
			('sess-a', 'int-shared', NULL, 'approval', 'resolved', '{"cmd":"ls"}', '{"allow":true}', '2026-10-05T10:00:00Z', '2026-10-05T10:00:05Z'),
			('sess-b', 'int-shared', NULL, 'approval', 'pending', '{"cmd":"rm"}', NULL, '2026-10-05T10:01:00Z', NULL);

		INSERT INTO pa_bots VALUES ('bot-1', 'Bot1', 1730000000000);
		INSERT INTO pa_asks VALUES ('ask-b', 'bot-1', 'Approve?', 'sess-b', 'int-shared', 'pending', 1730000001000);
	`)
	if err != nil {
		t.Fatalf("seed composite db: %v", err)
	}
	_ = db.Close()

	targetDB, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer targetDB.Close()

	rep, err := Import(ctx, targetDB, Options{LegacyDBPath: legacyDBPath, LegacyDataDir: legacyDir})
	if err != nil {
		t.Fatalf("Import failed: %v", err)
	}
	// P0-2a: trace_events are intentionally skipped on legacy import (0.8.0 trace_events stays empty)
	// while proxy_interactions preserve session-scoped composite identity.
	if rep.Counts.TraceEvents != 0 || rep.Counts.ProxyInteractions != 2 || !rep.Reconciliation.Verified {
		t.Fatalf("expected 0 traces and 2->2 interactions with reconciliation verified: %+v", rep)
	}
	if rep.Reconciliation.SourceTraces != 0 || rep.Reconciliation.TargetTraces != 0 ||
		rep.Reconciliation.SourceInteractions != 2 || rep.Reconciliation.TargetInteractions != 2 {
		t.Fatalf("reconciliation mismatch: %+v", rep.Reconciliation)
	}
	var traceCount int
	if err := targetDB.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM trace_events`).Scan(&traceCount); err != nil || traceCount != 0 {
		t.Fatalf("expected trace_events table intact and empty (0 rows), got count=%d err=%v", traceCount, err)
	}

	var askInterID string
	if err := targetDB.Reader().QueryRowContext(ctx, `SELECT COALESCE(interaction_id, '') FROM pa_asks WHERE id = 'ask-b'`).Scan(&askInterID); err != nil {
		t.Fatalf("query pa_asks: %v", err)
	}
	wantCompositeInter := encodeCompositeKey("sess-b", "int-shared")
	if askInterID != wantCompositeInter {
		t.Fatalf("expected remapped composite interaction_id %q, got %q", wantCompositeInter, askInterID)
	}
}

// P0-05: Two distinct bot epochs sharing scope='channel' MUST NOT collide into one conversation;
// author, thread root, active+inactive membership, attachments, and read cursors must all survive.
func TestP0_05_CrossBotEpochIsolationAndFullChannelMetadata(t *testing.T) {
	ctx := context.Background()
	legacyDir := t.TempDir()
	legacyDBPath := filepath.Join(legacyDir, "gian.db")

	db, err := sql.Open("sqlite3", legacyDBPath)
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	_, err = db.Exec(`
		CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER);
		CREATE TABLE pa_channel_epochs (bot_id TEXT NOT NULL, session_id TEXT NOT NULL, epoch TEXT NOT NULL, created_at INTEGER);
		CREATE TABLE pa_dm_lifetimes (channel_id TEXT NOT NULL, bot_id TEXT NOT NULL, session_id TEXT NOT NULL, created_at INTEGER);
		CREATE TABLE pa_channel_entries (
			seq INTEGER PRIMARY KEY, id TEXT NOT NULL, epoch TEXT NOT NULL, scope TEXT NOT NULL,
			root_id TEXT, kind TEXT NOT NULL, created_at INTEGER, body TEXT NOT NULL
		);
		CREATE TABLE pa_conversations (id TEXT PRIMARY KEY, kind TEXT NOT NULL, created_at INTEGER);
		CREATE TABLE pa_conversation_members (
			channel_id TEXT NOT NULL, actor_kind TEXT NOT NULL, actor_id TEXT NOT NULL, active INTEGER DEFAULT 1, generation INTEGER DEFAULT 1
		);
		CREATE TABLE pa_channel_reads (
			epoch TEXT NOT NULL, actor_id TEXT NOT NULL, scope_key TEXT NOT NULL,
			read_through INTEGER NOT NULL, delivered_through INTEGER NOT NULL DEFAULT 0, changed_revision INTEGER NOT NULL DEFAULT 1
		);

		INSERT INTO pa_bots VALUES ('bot-alpha', 'AlphaBot', 1730000000000), ('bot-beta', 'BetaBot', 1730000000000);
		INSERT INTO pa_channel_epochs VALUES
			('bot-alpha', 'sess-alpha', 'ep-alpha', 1730000000000),
			('bot-beta', 'sess-beta', 'ep-beta', 1730000000000);
		INSERT INTO pa_dm_lifetimes VALUES
			('dm-alpha', 'bot-alpha', 'sess-alpha', 1730000000000),
			('dm-beta', 'bot-beta', 'sess-beta', 1730000000000);
		INSERT INTO pa_conversations VALUES ('dm-alpha', 'dm', 1730000000000), ('dm-beta', 'dm', 1730000000000);
		INSERT INTO pa_conversation_members VALUES
			('dm-alpha', 'owner', 'owner', 1, 1),
			('dm-alpha', 'bot', 'bot-alpha', 1, 1),
			('dm-alpha', 'bot', 'bot-beta', 0, 2);

		-- Both bots emit entries with identical scope='channel'!
		INSERT INTO pa_channel_entries VALUES
			(1, 'e-a1', 'ep-alpha', 'channel', NULL, 'owner_message', 1730000100000,
			 '{"authorKind":"owner","text":"Alpha question","attachments":[{"name":"spec.pdf","mime":"application/pdf"}]}'),
			(2, 'e-a2', 'ep-alpha', 'channel', 'e-a1', 'bot_reply', 1730000110000,
			 '{"botId":"bot-alpha","text":"Alpha answer"}'),
			(3, 'e-b1', 'ep-beta', 'channel', NULL, 'bot_reply', 1730000120000,
			 '{"botId":"bot-beta","text":"Beta isolated update"}');

		INSERT INTO pa_channel_reads VALUES ('ep-alpha', 'owner', 'channel', 2, 2, 1);
	`)
	if err != nil {
		t.Fatalf("seed epoch db: %v", err)
	}
	_ = db.Close()

	targetDB, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer targetDB.Close()

	rep, err := Import(ctx, targetDB, Options{LegacyDBPath: legacyDBPath, LegacyDataDir: legacyDir})
	if err != nil {
		t.Fatalf("Import failed: %v", err)
	}
	if rep.Counts.IMConversations != 2 || rep.Counts.IMMessages != 3 || rep.Counts.IMReadCursors != 1 {
		t.Fatalf("unexpected IM counts: %+v", rep.Counts)
	}

	// Verify messages landed in TWO distinct conversations (dm-alpha vs dm-beta), NOT merged into pa-channel:channel!
	var convA, convB, authorA1, authorA2, rootA2 string
	if err := targetDB.Reader().QueryRowContext(ctx, `SELECT conversation_id, sender_member_id FROM im_messages WHERE id = 'pa-entry:e-a1'`).Scan(&convA, &authorA1); err != nil {
		t.Fatalf("query e-a1: %v", err)
	}
	if err := targetDB.Reader().QueryRowContext(ctx, `SELECT sender_member_id, COALESCE(root_id, '') FROM im_messages WHERE id = 'pa-entry:e-a2'`).Scan(&authorA2, &rootA2); err != nil {
		t.Fatalf("query e-a2: %v", err)
	}
	if err := targetDB.Reader().QueryRowContext(ctx, `SELECT conversation_id FROM im_messages WHERE id = 'pa-entry:e-b1'`).Scan(&convB); err != nil {
		t.Fatalf("query e-b1: %v", err)
	}
	if convA == convB || convA != "dm-alpha" || convB != "dm-beta" {
		t.Fatalf("cross-bot conversation contamination! convA=%q convB=%q", convA, convB)
	}
	if authorA1 != localOwnerMemberID || authorA2 != "bot_bot-alpha" {
		t.Fatalf("author mapping lost: authorA1=%q authorA2=%q", authorA1, authorA2)
	}
	if rootA2 != "pa-entry:e-a1" {
		t.Fatalf("thread root_id lost: got %q", rootA2)
	}
	attachMeta, found, err := targetDB.Settings().GetRaw(ctx, legacyMetaPrefix+"im_message.pa-entry:e-a1")
	if err != nil || !found || !strings.Contains(attachMeta, "spec.pdf") {
		t.Fatalf("attachments lost: found=%v raw=%q err=%v", found, attachMeta, err)
	}

	// Verify inactive membership generation preserved as role='inactive:gen=2'.
	var role string
	if err := targetDB.Reader().QueryRowContext(ctx, `SELECT role FROM im_conversation_members WHERE conversation_id = 'dm-alpha' AND member_id = 'bot_bot-beta'`).Scan(&role); err != nil {
		t.Fatalf("query inactive member: %v", err)
	}
	if role != "inactive:gen=2" {
		t.Fatalf("expected inactive member role='inactive:gen=2', got %q", role)
	}

	// Verify read cursor preserved: top-level channel cursor MUST pick top-level e-a1, NEVER thread reply e-a2!
	var lastReadMsgID string
	if err := targetDB.Reader().QueryRowContext(ctx, `SELECT last_read_message_id FROM im_read_cursors WHERE conversation_id = 'dm-alpha' AND member_id = ?`, localOwnerMemberID).Scan(&lastReadMsgID); err != nil {
		t.Fatalf("query read cursor: %v", err)
	}
	if lastReadMsgID != "pa-entry:e-a1" {
		t.Fatalf("expected top-level channel cursor='pa-entry:e-a1' (not thread reply!), got %q", lastReadMsgID)
	}
}

// P0-06: Actual TS translation_results stores translated output in record_json.text;
// importer must preserve translated_text, source/translated documents, and remote_after_sequence.
func TestP0_06_TranslationRecordTextAndDocumentsPreserved(t *testing.T) {
	ctx := context.Background()
	legacyDir := t.TempDir()
	legacyDBPath := filepath.Join(legacyDir, "gian.db")

	db, err := sql.Open("sqlite3", legacyDBPath)
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	_, err = db.Exec(`
		CREATE TABLE translation_results (
			id TEXT PRIMARY KEY, session_id TEXT NOT NULL, cache_key TEXT NOT NULL,
			record_json TEXT NOT NULL, created_at TEXT NOT NULL
		);
		CREATE TABLE im_translation_preferences (
			scope_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL, revision INTEGER NOT NULL,
			remote_after_sequence INTEGER NOT NULL
		);
		INSERT INTO translation_results VALUES (
			'tr-sess-1', 'sess-1', 'ck-abc',
			'{"requestId":"req-1","purpose":"composer","sourceId":"msg-1","sourceText":"Deploy now","text":"Deploie maintenant","sourceDocument":{"blocks":[{"type":"text","text":"Deploy now"}]},"translatedDocument":{"blocks":[{"type":"text","text":"Deploie maintenant"}]},"targetLanguage":"fr","agentId":"gian:openai-translation","model":"gpt-6-astra"}',
			'2026-10-06T00:00:00Z'
		);
		INSERT INTO im_translation_preferences VALUES ('chan-1', 1, 5, 42);
	`)
	if err != nil {
		t.Fatalf("seed translation db: %v", err)
	}
	_ = db.Close()

	targetDB, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer targetDB.Close()

	rep, err := Import(ctx, targetDB, Options{LegacyDBPath: legacyDBPath, LegacyDataDir: legacyDir})
	if err != nil {
		t.Fatalf("Import failed: %v", err)
	}
	if rep.Counts.Translations != 1 {
		t.Fatalf("expected 1 translation, got %d", rep.Counts.Translations)
	}

	var src, tr string
	if err := targetDB.Reader().QueryRowContext(ctx, `SELECT source_text, translated_text FROM translations WHERE id = 'tr-sess-1'`).Scan(&src, &tr); err != nil {
		t.Fatalf("query translation: %v", err)
	}
	if src != "Deploy now" || tr != "Deploie maintenant" {
		t.Fatalf("translation text mismatch: src=%q tr=%q", src, tr)
	}
	metaJSON, found, err := targetDB.Settings().GetRaw(ctx, legacyMetaPrefix+"translation.tr-sess-1")
	if err != nil || !found {
		t.Fatalf("missing translation metadata: found=%v err=%v", found, err)
	}
	var meta map[string]any
	if err := json.Unmarshal([]byte(metaJSON), &meta); err != nil {
		t.Fatalf("decode translation metadata: %v", err)
	}
	if meta["cache_key"] != "ck-abc" || meta["sourceDocument"] == nil || meta["translatedDocument"] == nil {
		t.Fatalf("missing cache_key or documents in translation metadata: %s", metaJSON)
	}

	prefRaw, found, err := targetDB.Settings().GetRaw(ctx, "translation_state:im:chan-1")
	if err != nil || !found || !strings.Contains(prefRaw, `"remote_after_sequence":42`) {
		t.Fatalf("missing remote_after_sequence in translation preference: found=%v raw=%s err=%v", found, prefRaw, err)
	}
}

// P1-09: Conflicting existing target file fails closed with ErrFileConflict without clobbering,
// and legacy symlinks are never followed.
func TestP1_09_FileConflictAndSymlinkRefusal(t *testing.T) {
	ctx := context.Background()
	legacyDir, legacyDBPath := buildRichLegacy079Fixture(t)
	targetDir := t.TempDir()

	// Create a symlink inside legacy memory pointing outside.
	outsideSecret := filepath.Join(t.TempDir(), "secret.txt")
	if err := os.WriteFile(outsideSecret, []byte("TOP-SECRET"), 0o600); err != nil {
		t.Fatalf("write outside secret: %v", err)
	}
	if err := os.Symlink(outsideSecret, filepath.Join(legacyDir, "bots", "bot-ops", "memory", "escape.md")); err != nil {
		t.Fatalf("create symlink: %v", err)
	}

	// Pre-populate a DIFFERENT MEMORY.md in targetDir to trigger conflict detection.
	targetMemPath := filepath.Join(targetDir, "bots", "bot-ops", "memory", "MEMORY.md")
	if err := os.MkdirAll(filepath.Dir(targetMemPath), 0o700); err != nil {
		t.Fatalf("mkdir target mem: %v", err)
	}
	if err := os.WriteFile(targetMemPath, []byte("# Existing Local Content - DO NOT CLOBBER\n"), 0o600); err != nil {
		t.Fatalf("write target MEMORY.md: %v", err)
	}

	targetDB, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer targetDB.Close()

	// First verify source memory symlink fails closed strictly (R2-02)!
	_, err = Import(ctx, targetDB, Options{
		LegacyDBPath:  legacyDBPath,
		LegacyDataDir: legacyDir,
		TargetDataDir: targetDir,
		CopyBotMemory: true,
	})
	if !errors.Is(err, ErrSymlinkEscape) {
		t.Fatalf("expected ErrSymlinkEscape when legacy memory contains symlink, got %v", err)
	}
	if _, err := os.Stat(filepath.Join(targetDir, "bots", "bot-ops", "memory", "escape.md")); !os.IsNotExist(err) {
		t.Fatalf("symlink inside legacy memory must never be copied")
	}

	// Remove source symlink and verify pre-existing differing MEMORY.md fails with ErrFileConflict without clobbering!
	_ = os.Remove(filepath.Join(legacyDir, "bots", "bot-ops", "memory", "escape.md"))
	_, err = Import(ctx, targetDB, Options{
		LegacyDBPath:  legacyDBPath,
		LegacyDataDir: legacyDir,
		TargetDataDir: targetDir,
		CopyBotMemory: true,
	})
	if !errors.Is(err, ErrFileConflict) {
		t.Fatalf("expected ErrFileConflict when target file differs, got %v", err)
	}
	after, _ := os.ReadFile(targetMemPath)
	if string(after) != "# Existing Local Content - DO NOT CLOBBER\n" {
		t.Fatalf("target MEMORY.md was clobbered: %q", string(after))
	}
}

// P1-11: Incomplete legacy event_storage_meta migration fails closed, and non-contiguous
// event sequence numbers (1, 5, 10) are preserved verbatim without renumbering.
func TestP1_11_IncompleteMigrationRefusedAndSequenceGapsPreserved(t *testing.T) {
	ctx := context.Background()

	// Part A: Incomplete migration must fail closed (exact TS event_storage_meta schema).
	badDir := t.TempDir()
	badDBPath := filepath.Join(badDir, "migrating.db")
	badDB, _ := sql.Open("sqlite3", badDBPath)
	_, _ = badDB.Exec(`
		CREATE TABLE event_storage_meta (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), state TEXT NOT NULL);
		INSERT INTO event_storage_meta VALUES (1, 'migrating');
	`)
	_ = badDB.Close()

	targetDB, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer targetDB.Close()

	if _, err := Import(ctx, targetDB, Options{LegacyDBPath: badDBPath, LegacyDataDir: badDir}); !errors.Is(err, ErrIncompleteLegacyMigration) {
		t.Fatalf("expected ErrIncompleteLegacyMigration, got %v", err)
	}

	// Part B: Sequence gaps (1, 5, 10) preserved verbatim without renumbering.
	gapDir := t.TempDir()
	gapDBPath := filepath.Join(gapDir, "gaps.db")
	gapDB, _ := sql.Open("sqlite3", gapDBPath)
	_, err = gapDB.Exec(`
		CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace_id TEXT, executor TEXT, name TEXT, status TEXT);
		CREATE TABLE turns (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn_number INTEGER NOT NULL);
		CREATE TABLE events (
			id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn_id TEXT NOT NULL,
			call_id TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL,
			sequence INTEGER, created_at TEXT
		);
		INSERT INTO sessions VALUES ('s-gap', NULL, 'claude', 'Gap Session', 'idle');
		INSERT INTO turns VALUES ('t-gap', 's-gap', 1);
		INSERT INTO events VALUES
			('e-10', 's-gap', 't-gap', 'c1', 'assistant.message', '{"text":"ten"}', 10, '2026-10-05T10:10:00Z'),
			('e-1', 's-gap', 't-gap', 'c1', 'user.message', '{"text":"one"}', 1, '2026-10-05T10:01:00Z'),
			('e-5', 's-gap', 't-gap', 'c1', 'assistant.message', '{"text":"five"}', 5, '2026-10-05T10:05:00Z');
	`)
	if err != nil {
		t.Fatalf("seed gap db: %v", err)
	}
	_ = gapDB.Close()

	rep, err := Import(ctx, targetDB, Options{LegacyDBPath: gapDBPath, LegacyDataDir: gapDir})
	if err != nil {
		t.Fatalf("Import gap db failed: %v", err)
	}
	if !rep.Reconciliation.Verified || rep.Counts.Events != 3 {
		t.Fatalf("unexpected gap report: %+v", rep)
	}

	rows, err := targetDB.Reader().QueryContext(ctx, `SELECT sequence FROM events WHERE session_id = 's-gap' ORDER BY sequence ASC`)
	if err != nil {
		t.Fatalf("query sequences: %v", err)
	}
	var seqs []int
	for rows.Next() {
		var s int
		_ = rows.Scan(&s)
		seqs = append(seqs, s)
	}
	_ = rows.Close()
	sort.Ints(seqs)
	if len(seqs) != 3 || seqs[0] != 1 || seqs[1] != 5 || seqs[2] != 10 {
		t.Fatalf("expected preserved sequence gaps [1 5 10], got %v", seqs)
	}
}

// P0-13: Importer refuses to open the active 0.8.0 target DB as its own legacy source.
func TestP0_13_RefusesSameTargetDatabase(t *testing.T) {
	ctx := context.Background()
	targetPath := filepath.Join(t.TempDir(), "gian-v2.db")
	targetDB, err := sqlite.Open(ctx, sqlite.Options{Path: targetPath})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer targetDB.Close()

	_, err = Import(ctx, targetDB, Options{LegacyDBPath: targetPath})
	if !errors.Is(err, ErrInvalidOptions) {
		t.Fatalf("expected ErrInvalidOptions when LegacyDBPath == target DB, got %v", err)
	}
}

func TestImportGracefulOlder07xSchemaMissingTablesAndColumns(t *testing.T) {
	ctx := context.Background()
	legacyDir := t.TempDir()
	legacyDBPath := filepath.Join(legacyDir, "old070.db")

	// Minimal 0.7.0-era DB: only workspaces, sessions, turns, and pre-v3 events (NO sequence column, NO pa_*, NO schedules, NO artifacts).
	db, err := sql.Open("sqlite3", legacyDBPath)
	if err != nil {
		t.Fatalf("open old db: %v", err)
	}
	_, err = db.Exec(`
		CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL);
		CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace_id TEXT, executor TEXT, name TEXT, status TEXT);
		CREATE TABLE turns (id TEXT PRIMARY KEY, session_id TEXT, turn_number INTEGER, status TEXT, summary TEXT);
		CREATE TABLE events (id TEXT PRIMARY KEY, session_id TEXT, turn_id TEXT, call_id TEXT, type TEXT, data TEXT);

		INSERT INTO workspaces VALUES ('w1', 'OldRepo', '/tmp/old-repo');
		INSERT INTO sessions VALUES ('s1', 'w1', 'claude', 'Old Chat', 'idle');
		INSERT INTO turns VALUES ('t1', 's1', 1, 'completed', 'Hello from 0.7.0');
		INSERT INTO events VALUES
			('e1', 's1', 't1', 'c1', 'user.message', '{"text":"hi"}'),
			('e2', 's1', 't1', 'c1', 'assistant.message', '{"text":"hello back"}');
	`)
	if err != nil {
		t.Fatalf("seed old db: %v", err)
	}
	_ = db.Close()

	targetDB, err := sqlite.Open(ctx, sqlite.Options{
		Path: filepath.Join(t.TempDir(), "target080.db"),
	})
	if err != nil {
		t.Fatalf("open target db: %v", err)
	}
	defer targetDB.Close()

	report, err := Import(ctx, targetDB, Options{
		LegacyDBPath:  legacyDBPath,
		LegacyDataDir: legacyDir,
	})
	if err != nil {
		t.Fatalf("Import older 0.7.x schema failed: %v", err)
	}
	if report.Counts.Workspaces != 1 || report.Counts.Sessions != 1 || report.Counts.Turns != 1 || report.Counts.Events != 2 {
		t.Fatalf("unexpected counts for older 0.7.x DB: %+v", report.Counts)
	}

	// Verify monotonic sequence 1, 2 was synthesized cleanly on pre-v3 events.
	var seq1, seq2 int
	if err := targetDB.Reader().QueryRowContext(ctx, `SELECT sequence FROM events WHERE id = 'e1'`).Scan(&seq1); err != nil {
		t.Fatalf("query e1: %v", err)
	}
	if err := targetDB.Reader().QueryRowContext(ctx, `SELECT sequence FROM events WHERE id = 'e2'`).Scan(&seq2); err != nil {
		t.Fatalf("query e2: %v", err)
	}
	if seq1 != 1 || seq2 != 2 {
		t.Fatalf("expected sequences 1, 2 for pre-v3 events, got %d, %d", seq1, seq2)
	}
}

// R2-02: Pre-existing symlinked destination bot directory MUST be refused with ErrSymlinkEscape
// and ZERO files written outside targetDataDir!
func TestR2_02_SymlinkedDestinationBotDirRefusedNoEscape(t *testing.T) {
	ctx := context.Background()
	legacyDir, legacyDBPath := buildRichLegacy079Fixture(t)
	targetDir := t.TempDir()
	outsideDir := t.TempDir()

	// Create symlinked destination bots/bot-ops -> outsideDir.
	if err := os.MkdirAll(filepath.Join(targetDir, "bots"), 0o700); err != nil {
		t.Fatalf("mkdir target bots: %v", err)
	}
	if err := os.Symlink(outsideDir, filepath.Join(targetDir, "bots", "bot-ops")); err != nil {
		t.Fatalf("symlink bot-ops: %v", err)
	}

	targetDB, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer targetDB.Close()

	rep, err := Import(ctx, targetDB, Options{
		LegacyDBPath:  legacyDBPath,
		LegacyDataDir: legacyDir,
		TargetDataDir: targetDir,
		CopyBotMemory: true,
	})
	if !errors.Is(err, ErrSymlinkEscape) {
		t.Fatalf("expected ErrSymlinkEscape on symlinked destination bot dir, got %v", err)
	}
	if rep != nil && rep.FilesCopied {
		t.Fatalf("FilesCopied must remain false after symlink escape refusal")
	}
	// Verify ZERO files written inside outsideDir!
	outsideEntries, err := os.ReadDir(outsideDir)
	if err != nil {
		t.Fatalf("readdir outsideDir: %v", err)
	}
	if len(outsideEntries) != 0 {
		t.Fatalf("CRITICAL: symlink escape wrote files outside targetDataDir: %v", outsideEntries)
	}
}

// R2-03: Missing active connector credential fails loudly without setting FilesCopied/AlreadyImported;
// loose destination perms fail loudly; regenerated send script references DESTINATION paths only!
func TestR2_03_ConnectorCredentialMandatoryPermissionsAndRegeneratedSend(t *testing.T) {
	ctx := context.Background()
	legacyDir, legacyDBPath := buildRichLegacy079Fixture(t)

	// 1. Delete active credential file -> must fail with ErrMissingConnectorCredential & NOT mark imported!
	credSrc := filepath.Join(legacyDir, "bots", "bot-ops", "connectors", "conn-gh", "ver-uuid-1")
	origCredBytes, err := os.ReadFile(credSrc)
	if err != nil {
		t.Fatalf("read credSrc: %v", err)
	}
	if err := os.Remove(credSrc); err != nil {
		t.Fatalf("remove credSrc: %v", err)
	}

	targetDir := t.TempDir()
	targetDB, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer targetDB.Close()

	repMissing, err := Import(ctx, targetDB, Options{
		LegacyDBPath:             legacyDBPath,
		LegacyDataDir:            legacyDir,
		TargetDataDir:            targetDir,
		CopyConnectorCredentials: true,
	})
	if !errors.Is(err, ErrMissingConnectorCredential) {
		t.Fatalf("expected ErrMissingConnectorCredential when active credential missing, got %v", err)
	}
	if repMissing != nil && (repMissing.FilesCopied || repMissing.AlreadyImported) {
		t.Fatalf("missing credential must never set FilesCopied or AlreadyImported: %+v", repMissing)
	}

	// Retry while still missing MUST still fail (NOT falsely return AlreadyImported=true)!
	if _, err := Import(ctx, targetDB, Options{
		LegacyDBPath:             legacyDBPath,
		LegacyDataDir:            legacyDir,
		TargetDataDir:            targetDir,
		CopyConnectorCredentials: true,
	}); !errors.Is(err, ErrMissingConnectorCredential) {
		t.Fatalf("retry with missing credential must still fail, got %v", err)
	}

	// 2. Restore credential file, pre-create destination connector dir with loose 0755 perms -> must fail with ErrInvalidPermissions!
	if err := os.WriteFile(credSrc, origCredBytes, 0o600); err != nil {
		t.Fatalf("restore credSrc: %v", err)
	}
	dstConnDir := filepath.Join(targetDir, "bots", "bot-ops", "connectors", "conn-gh")
	if err := os.MkdirAll(dstConnDir, 0o700); err != nil {
		t.Fatalf("mkdir dstConnDir: %v", err)
	}
	if err := os.Chmod(dstConnDir, 0o755); err != nil {
		t.Fatalf("chmod 0755 dstConnDir: %v", err)
	}
	if _, err := Import(ctx, targetDB, Options{
		LegacyDBPath:             legacyDBPath,
		LegacyDataDir:            legacyDir,
		TargetDataDir:            targetDir,
		CopyConnectorCredentials: true,
	}); !errors.Is(err, ErrInvalidPermissions) {
		t.Fatalf("expected ErrInvalidPermissions on 0755 destination connector dir, got %v", err)
	}

	// 3. Fix permissions to 0700 -> import succeeds and regenerated `send` targets DESTINATION paths ONLY (no legacyDir)!
	if err := os.Chmod(dstConnDir, 0o700); err != nil {
		t.Fatalf("chmod 0700 dstConnDir: %v", err)
	}
	repOK, err := Import(ctx, targetDB, Options{
		LegacyDBPath:             legacyDBPath,
		LegacyDataDir:            legacyDir,
		TargetDataDir:            targetDir,
		CopyConnectorCredentials: true,
	})
	if err != nil || !repOK.FilesCopied {
		t.Fatalf("expected clean connector import after fixing perms, rep=%+v err=%v", repOK, err)
	}
	sendBytes, err := os.ReadFile(filepath.Join(dstConnDir, "send"))
	if err != nil {
		t.Fatalf("read regenerated send: %v", err)
	}
	sendText := string(sendBytes)
	if strings.Contains(sendText, legacyDir) {
		t.Fatalf("regenerated send script must NEVER embed legacy dataDir path! got:\n%s", sendText)
	}
	absTargetDir, _ := canonicalDBPath(targetDir)
	expectedSock := filepath.Join(absTargetDir, "run", "gian-tool-v1.sock")
	if !strings.Contains(sendText, expectedSock) || !strings.Contains(sendText, filepath.Join(absTargetDir, "bots", "bot-ops", "connectors", "conn-gh")) {
		t.Fatalf("regenerated send script missing destination socket/dir paths:\n%s", sendText)
	}
}

// R2-04: Multi-scope quotas per agent stay independent; forced reimport with stale target content
// fails reconciliation (Verified=false); session usage/config revisions/replay metadata survive.
func TestR2_04_MultiScopeQuotasStaleReimportRejectionAndSessionReplayMetadata(t *testing.T) {
	ctx := context.Background()
	legacyDir := t.TempDir()
	legacyDBPath := filepath.Join(legacyDir, "gian.db")

	db, err := sql.Open("sqlite3", legacyDBPath)
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	_, err = db.Exec(`
		CREATE TABLE agents (id TEXT PRIMARY KEY, name TEXT NOT NULL, plugin_id TEXT, executor TEXT);
		CREATE TABLE official_quota_snapshots (
			scope_key TEXT PRIMARY KEY, agent_id TEXT NOT NULL, plugin_id TEXT,
			status TEXT NOT NULL, fetched_at INTEGER, windows_json TEXT, balances_json TEXT,
			updated_at INTEGER, eligibility TEXT, label TEXT
		);
		CREATE TABLE sessions (
			id TEXT PRIMARY KEY, workspace_id TEXT, executor TEXT, name TEXT, status TEXT,
			context_tokens_used INTEGER, context_window_tokens INTEGER,
			conversation_input_tokens INTEGER, conversation_output_tokens INTEGER,
			conversation_total_tokens INTEGER, conversation_usage_complete INTEGER,
			turn_config_revision TEXT, queue_revision INTEGER, last_accessed_at TEXT,
			created_at TEXT, updated_at TEXT
		);
		CREATE TABLE turns (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn_number INTEGER NOT NULL, created_at TEXT);
		CREATE TABLE events (
			id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn_id TEXT NOT NULL,
			call_id TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL, sequence INTEGER, created_at TEXT
		);
		CREATE TABLE proxy_replay_streams (session_id TEXT PRIMARY KEY, replay_stream_id TEXT NOT NULL);
		CREATE TABLE proxy_replay_turns (session_id TEXT NOT NULL, turn_id TEXT NOT NULL, provider_turn_id TEXT NOT NULL, replay_owned INTEGER NOT NULL DEFAULT 1);

		INSERT INTO agents VALUES ('ag-1', 'Claude', 'claude', 'claude');
		INSERT INTO official_quota_snapshots VALUES
			('scope-personal', 'ag-1', 'claude', 'ready', 1730000100000, '[{"w":"5h"}]', '[]', 1730000100000, 'eligible', 'Personal'),
			('scope-org', 'ag-1', 'claude', 'rate_limited', 1730000200000, '[{"w":"7d"}]', '[]', 1730000200000, 'eligible', 'Org');

		INSERT INTO sessions VALUES (
			's-usage', NULL, 'claude', 'Usage Session', 'idle',
			12000, 200000, 8000, 4000, 12000, 1,
			'rev-42', 9, '2026-10-05T12:00:00Z', '2026-10-05T10:00:00Z', '2026-10-05T12:00:00Z'
		);
		INSERT INTO turns VALUES ('t-1', 's-usage', 1, '2026-10-05T10:01:00Z');
		INSERT INTO events VALUES ('ev-1', 's-usage', 't-1', 'c1', 'assistant.message', '{"text":"source-truth"}', 1, '2026-10-05T10:01:30Z');
		INSERT INTO proxy_replay_streams VALUES ('s-usage', 'rstream-99');
		INSERT INTO proxy_replay_turns VALUES ('s-usage', 't-1', 'pturn-99', 1);
	`)
	if err != nil {
		t.Fatalf("seed db: %v", err)
	}
	_ = db.Close()

	targetDB, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer targetDB.Close()

	rep, err := Import(ctx, targetDB, Options{LegacyDBPath: legacyDBPath, LegacyDataDir: legacyDir})
	if err != nil {
		t.Fatalf("Import failed: %v", err)
	}
	// P0-2a: proxy_replay_* tables are permanently dropped (0 config entries written).
	if rep.Counts.OfficialQuotas != 2 || rep.Counts.ProxyReplayRecords != 0 || !rep.Reconciliation.Verified {
		t.Fatalf("expected 2 quota scopes + 0 replay records + verified, got %+v", rep)
	}

	// Verify BOTH quota scopes for ag-1 are stored independently with their own status & label!
	q1, ok1, _ := targetDB.Settings().GetRaw(ctx, legacyMetaPrefix+"official_quota."+encodeCompositeKey("ag-1", "scope-personal"))
	q2, ok2, _ := targetDB.Settings().GetRaw(ctx, legacyMetaPrefix+"official_quota."+encodeCompositeKey("ag-1", "scope-org"))
	if !ok1 || !ok2 || !strings.Contains(q1, `"status":"ready"`) || !strings.Contains(q1, `"label":"Personal"`) ||
		!strings.Contains(q2, `"status":"rate_limited"`) || !strings.Contains(q2, `"label":"Org"`) {
		t.Fatalf("multi-scope quota collision or loss! q1=%s q2=%s", q1, q2)
	}

	// Verify session usage + config revisions preserved and zero proxy_replay_* entries written!
	sessMeta, okS, _ := targetDB.Settings().GetRaw(ctx, legacyMetaPrefix+"session.s-usage")
	if !okS || !strings.Contains(sessMeta, `"context_tokens_used":12000`) || !strings.Contains(sessMeta, `"turn_config_revision":"rev-42"`) || !strings.Contains(sessMeta, `"queue_revision":9`) {
		t.Fatalf("session usage/config revision metadata lost: %s", sessMeta)
	}
	var replayCfgCount int
	if err := targetDB.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM config WHERE key LIKE 'import.legacy_meta.proxy_replay.%'`).Scan(&replayCfgCount); err != nil || replayCfgCount != 0 {
		t.Fatalf("expected 0 import.legacy_meta.proxy_replay.* config entries, got %d err=%v", replayCfgCount, err)
	}

	// Mutate target event content to simulate stale target row, then run Force: true -> MUST fail ErrReconciliationFailed (Verified=false)!
	if _, err := targetDB.Writer().ExecContext(ctx, `UPDATE events SET data = '{"text":"stale-outdated"}' WHERE id = 'ev-1'`); err != nil {
		t.Fatalf("mutate target event: %v", err)
	}
	staleRep, err := Import(ctx, targetDB, Options{LegacyDBPath: legacyDBPath, LegacyDataDir: legacyDir, Force: true})
	if !errors.Is(err, ErrReconciliationFailed) {
		t.Fatalf("expected ErrReconciliationFailed on forced reimport with stale target event, got %v (rep=%+v)", err, staleRep)
	}
	if staleRep != nil && staleRep.Reconciliation.Verified {
		t.Fatalf("Verified MUST be false when target content diverges from source")
	}
}

// R2-05: Real reactions in pa_channel_entries, pa_group_attachments DB + files, and mixed
// top-level + thread-reply read cursors (channel cursor NEVER selects a thread reply!).
func TestR2_05_PAReactionsGroupAttachmentsAndScopeAccurateReadCursors(t *testing.T) {
	ctx := context.Background()
	legacyDir := t.TempDir()
	legacyDBPath := filepath.Join(legacyDir, "gian.db")

	// Create a real group attachment file inside legacyDir.
	attRel := filepath.Join("pa-attachments", "room-1", "att-1.txt")
	if err := os.MkdirAll(filepath.Dir(filepath.Join(legacyDir, attRel)), 0o700); err != nil {
		t.Fatalf("mkdir attachment dir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(legacyDir, attRel), []byte("attachment-payload-bytes"), 0o600); err != nil {
		t.Fatalf("write attachment file: %v", err)
	}

	db, err := sql.Open("sqlite3", legacyDBPath)
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	_, err = db.Exec(`
		CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER);
		CREATE TABLE pa_conversations (id TEXT PRIMARY KEY, kind TEXT NOT NULL, created_at INTEGER);
		CREATE TABLE pa_group_rooms (channel_id TEXT PRIMARY KEY, epoch TEXT NOT NULL, title TEXT NOT NULL);
		CREATE TABLE pa_group_messages (
			seq INTEGER PRIMARY KEY, id TEXT NOT NULL, channel_id TEXT NOT NULL, epoch TEXT NOT NULL,
			root_id TEXT, created_at INTEGER, author_kind TEXT, author_id TEXT, author_name TEXT,
			text TEXT, mentioned TEXT, reactions TEXT
		);
		CREATE TABLE pa_group_attachments (
			id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, epoch TEXT NOT NULL, message_id TEXT,
			storage_path TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, name TEXT NOT NULL,
			created_at INTEGER NOT NULL
		);
		CREATE TABLE pa_channel_epochs (bot_id TEXT NOT NULL, session_id TEXT NOT NULL, epoch TEXT NOT NULL, created_at INTEGER);
		CREATE TABLE pa_dm_lifetimes (channel_id TEXT NOT NULL, bot_id TEXT NOT NULL, session_id TEXT NOT NULL, created_at INTEGER);
		CREATE TABLE pa_channel_entries (
			seq INTEGER PRIMARY KEY, id TEXT NOT NULL, epoch TEXT NOT NULL, scope TEXT NOT NULL,
			root_id TEXT, kind TEXT NOT NULL, created_at INTEGER, body TEXT NOT NULL
		);
		CREATE TABLE pa_channel_reads (
			epoch TEXT NOT NULL, actor_id TEXT NOT NULL, scope_key TEXT NOT NULL,
			read_through INTEGER NOT NULL, delivered_through INTEGER NOT NULL DEFAULT 0, changed_revision INTEGER NOT NULL DEFAULT 1
		);

		INSERT INTO pa_bots VALUES ('bot-1', 'BotOne', 1730000000000);
		INSERT INTO pa_conversations VALUES ('room-1', 'group', 1730000000000), ('dm-1', 'dm', 1730000000000);
		INSERT INTO pa_group_rooms VALUES ('room-1', 'ep-g1', 'Design');
		INSERT INTO pa_group_messages VALUES (1, 'gm-1', 'room-1', 'ep-g1', NULL, 1730000100000, 'owner', 'owner', 'Owner', 'See attachment', '[]', '[{"emoji":"fire","actorId":"bot-1"}]');
		INSERT INTO pa_group_attachments VALUES ('att-1', 'room-1', 'ep-g1', 'gm-1', '` + attRel + `', 'text/plain', 24, 'att-1.txt', 1730000100000);

		INSERT INTO pa_channel_epochs VALUES ('bot-1', 'sess-1', 'ep-dm1', 1730000000000);
		INSERT INTO pa_dm_lifetimes VALUES ('dm-1', 'bot-1', 'sess-1', 1730000000000);
		INSERT INTO pa_channel_entries VALUES
			(1, 'top-1', 'ep-dm1', 'channel', NULL, 'bot_reply', 1730000100000, '{"botId":"bot-1","text":"Top level root","reactions":[{"emoji":"rocket","actorId":"owner"}]}'),
			(2, 'reply-2', 'ep-dm1', 'thread', 'top-1', 'bot_reply', 1730000110000, '{"botId":"bot-1","text":"Thread reply at seq 2"}'),
			(3, 'top-3', 'ep-dm1', 'channel', NULL, 'bot_reply', 1730000120000, '{"botId":"bot-1","text":"Later top level"}');

		-- Channel cursor read_through=2 MUST pick top-1 (NOT thread reply reply-2!),
		-- while thread cursor for scope_key='top-1' read_through=2 picks reply-2!
		INSERT INTO pa_channel_reads VALUES
			('ep-dm1', 'owner', 'channel', 2, 2, 1),
			('ep-dm1', 'owner', 'top-1', 2, 2, 1);
	`)
	if err != nil {
		t.Fatalf("seed db: %v", err)
	}
	_ = db.Close()

	targetDir := t.TempDir()
	targetDB, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer targetDB.Close()

	rep, err := Import(ctx, targetDB, Options{
		LegacyDBPath:  legacyDBPath,
		LegacyDataDir: legacyDir,
		TargetDataDir: targetDir,
	})
	if err != nil {
		t.Fatalf("Import failed: %v", err)
	}
	if rep.Counts.IMAttachments != 1 || rep.Counts.IMAttachmentFiles != 1 {
		t.Fatalf("expected 1 attachment record and 1 copied attachment file, got %+v", rep.Counts)
	}

	// Verify real reactions preserved on pa_channel_entries (NOT hardcoded '[]')!
	var rxJSON string
	if err := targetDB.Reader().QueryRowContext(ctx, `SELECT reactions_json FROM im_messages WHERE id = 'pa-entry:top-1'`).Scan(&rxJSON); err != nil {
		t.Fatalf("query reactions_json: %v", err)
	}
	if !strings.Contains(rxJSON, `"rocket"`) {
		t.Fatalf("expected preserved reaction 'rocket' in reactions_json, got %q", rxJSON)
	}

	// Verify group attachment file copied into targetDir!
	copiedAtt, err := os.ReadFile(filepath.Join(targetDir, attRel))
	if err != nil || string(copiedAtt) != "attachment-payload-bytes" {
		t.Fatalf("copied group attachment mismatch: %q err=%v", string(copiedAtt), err)
	}

	// Verify top-level channel cursor selected pa-entry:top-1 (NOT thread reply pa-entry:reply-2)!
	var chanCursor string
	if err := targetDB.Reader().QueryRowContext(ctx, `SELECT last_read_message_id FROM im_read_cursors WHERE conversation_id = 'dm-1' AND member_id = ?`, localOwnerMemberID).Scan(&chanCursor); err != nil {
		t.Fatalf("query im_read_cursors: %v", err)
	}
	if chanCursor != "pa-entry:top-1" {
		t.Fatalf("channel read cursor mistakenly selected thread reply! want 'pa-entry:top-1', got %q", chanCursor)
	}

	// Verify thread cursor for scope_key='top-1' selected pa-entry:reply-2!
	threadCur, okT, _ := targetDB.Settings().GetRaw(ctx, legacyMetaPrefix+"pa_thread_read."+encodeCompositeKey("dm-1", "top-1", localOwnerMemberID))
	if !okT || !strings.Contains(threadCur, `"last_read_message_id":"pa-entry:reply-2"`) {
		t.Fatalf("thread read cursor missing or wrong: ok=%v raw=%s", okT, threadCur)
	}
}

// R2-13: Empty event_storage_meta fails closed with ErrIncompleteLegacyMigration, AND
// invalid mandatory timestamps fail closed with ErrInvalidLegacyData before committing anything!
func TestR2_13_EmptyMigrationMetaAndInvalidTimestampRejectedBeforeCommit(t *testing.T) {
	ctx := context.Background()
	targetDB, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer targetDB.Close()

	// Part A: Empty event_storage_meta (0 rows) must fail closed!
	emptyMetaDir := t.TempDir()
	emptyMetaDBPath := filepath.Join(emptyMetaDir, "empty_meta.db")
	db1, _ := sql.Open("sqlite3", emptyMetaDBPath)
	_, _ = db1.Exec(`CREATE TABLE event_storage_meta (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), state TEXT NOT NULL);`)
	_ = db1.Close()

	if _, err := Import(ctx, targetDB, Options{LegacyDBPath: emptyMetaDBPath, LegacyDataDir: emptyMetaDir}); !errors.Is(err, ErrIncompleteLegacyMigration) {
		t.Fatalf("expected ErrIncompleteLegacyMigration on empty event_storage_meta, got %v", err)
	}

	// Part B: Invalid mandatory timestamp must fail closed with ErrInvalidLegacyData and commit 0 rows!
	badTSDir := t.TempDir()
	badTSDBPath := filepath.Join(badTSDir, "bad_ts.db")
	db2, _ := sql.Open("sqlite3", badTSDBPath)
	_, _ = db2.Exec(`
		CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL, created_at TEXT, updated_at TEXT);
		INSERT INTO workspaces VALUES ('ws-bad', 'BadTS', '/tmp/bad-ts', 'not-a-valid-timestamp', '2026-10-01T00:00:00Z');
	`)
	_ = db2.Close()

	if _, err := Import(ctx, targetDB, Options{LegacyDBPath: badTSDBPath, LegacyDataDir: badTSDir}); !errors.Is(err, ErrInvalidLegacyData) {
		t.Fatalf("expected ErrInvalidLegacyData on invalid timestamp, got %v", err)
	}
	// Verify transaction rolled back (0 workspaces committed!).
	if list, err := targetDB.Workspaces().List(ctx); err != nil || len(list) != 0 {
		t.Fatalf("invalid timestamp must rollback without committing rows; got %+v err=%v", list, err)
	}
}

// TestR3_02_SourceMemorySymlinkFailsClosedAndVerifiedFalse proves R2-02:
// symlinks inside required source bot memory subtrees fail closed with ErrSymlinkEscape
// and NEVER set Verified=true (neither in DryRun nor in real Import).
func TestR3_02_SourceMemorySymlinkFailsClosedAndVerifiedFalse(t *testing.T) {
	ctx := context.Background()
	legacyDir := t.TempDir()
	legacyDBPath := filepath.Join(legacyDir, "gian.db")
	db, err := sql.Open("sqlite3", legacyDBPath)
	if err != nil {
		t.Fatalf("open legacy: %v", err)
	}
	_, err = db.Exec(`
		CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT, created_at TEXT, updated_at TEXT);
		INSERT INTO pa_bots VALUES ('bot-sym', 'SymBot', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
	`)
	if err != nil {
		t.Fatalf("seed legacy: %v", err)
	}
	_ = db.Close()

	outsideSecret := filepath.Join(t.TempDir(), "secret.txt")
	_ = os.WriteFile(outsideSecret, []byte("top-secret"), 0o600)
	memDir := filepath.Join(legacyDir, "bots", "bot-sym", "memory")
	_ = os.MkdirAll(memDir, 0o700)
	if err := os.Symlink(outsideSecret, filepath.Join(memDir, "leak.md")); err != nil {
		t.Fatalf("symlink memory file: %v", err)
	}

	targetDir := t.TempDir()
	targetDB, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer targetDB.Close()

	dryRep, dryErr := Import(ctx, targetDB, Options{
		LegacyDBPath:  legacyDBPath,
		LegacyDataDir: legacyDir,
		TargetDataDir: targetDir,
		CopyBotMemory: true,
		DryRun:        true,
	})
	if !errors.Is(dryErr, ErrSymlinkEscape) {
		t.Fatalf("DryRun expected ErrSymlinkEscape on source memory symlink, got %v", dryErr)
	}
	if dryRep != nil && dryRep.Reconciliation.Verified {
		t.Fatalf("DryRun must NOT set Verified=true when source memory symlink fails")
	}

	rep, err := Import(ctx, targetDB, Options{
		LegacyDBPath:  legacyDBPath,
		LegacyDataDir: legacyDir,
		TargetDataDir: targetDir,
		CopyBotMemory: true,
	})
	if !errors.Is(err, ErrSymlinkEscape) {
		t.Fatalf("Import expected ErrSymlinkEscape on source memory symlink, got %v", err)
	}
	if rep == nil || rep.Reconciliation.Verified || rep.FilesCopied || rep.AlreadyImported {
		t.Fatalf("failed memory copy must keep Verified=false, FilesCopied=false, AlreadyImported=false; got %+v", rep)
	}
}

// TestR3_03_NonRegularCredentialExactModesAndPersistedPendingPlan proves R2-03:
// 1. Missing credential returns Verified=false & FilesCopied=false.
// 2. Directory-as-credential fails closed (FilesCopied=false, Verified=false) and retry is NOT AlreadyImported=true.
// 3. Loose/wrong destination mode fails closed with ErrInvalidPermissions & Verified=false.
// 4. Unmanaged connector stays unmanaged across a repaired-symlink retry via persisted pendingCopyPlan!
func TestR3_03_NonRegularCredentialExactModesAndPersistedPendingPlan(t *testing.T) {
	ctx := context.Background()

	// Case 1: Directory-as-credential MUST fail closed, never set FilesCopied/Verified, and retry must NOT be AlreadyImported!
	dirCaseLegacy := t.TempDir()
	dirCaseDBPath := filepath.Join(dirCaseLegacy, "gian.db")
	db1, _ := sql.Open("sqlite3", dirCaseDBPath)
	_, err := db1.Exec(`
		CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT, created_at TEXT, updated_at TEXT);
		CREATE TABLE pa_connectors (
			id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, name TEXT, description TEXT,
			wake INTEGER, token_hash TEXT NOT NULL, credential_version TEXT, revoked_at TEXT, created_at TEXT
		);
		INSERT INTO pa_bots VALUES ('bot-dir', 'DirBot', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
		INSERT INTO pa_connectors VALUES ('conn-dir', 'bot-dir', 'DirConn', '', 1, 'hash-d', 'v-dir', NULL, '2026-10-01T00:00:00Z');
	`)
	if err != nil {
		t.Fatalf("seed db1: %v", err)
	}
	_ = db1.Close()
	// Create credential path as a DIRECTORY instead of a regular file!
	_ = os.MkdirAll(filepath.Join(dirCaseLegacy, "bots", "bot-dir", "connectors", "conn-dir", "v-dir"), 0o700)

	dirCaseTarget := t.TempDir()
	tdb1, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dirCaseTarget, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open tdb1: %v", err)
	}
	defer tdb1.Close()

	rep1, err1 := Import(ctx, tdb1, Options{
		LegacyDBPath:             dirCaseDBPath,
		LegacyDataDir:            dirCaseLegacy,
		TargetDataDir:            dirCaseTarget,
		CopyConnectorCredentials: true,
	})
	if !errors.Is(err1, ErrInvalidLegacyData) {
		t.Fatalf("expected ErrInvalidLegacyData for directory-as-credential, got %v", err1)
	}
	if rep1 == nil || rep1.FilesCopied || rep1.Reconciliation.Verified || rep1.AlreadyImported {
		t.Fatalf("directory-as-credential must keep FilesCopied=false, Verified=false; got %+v", rep1)
	}
	// Subsequent run MUST still fail (NOT AlreadyImported=true!) and leave no destination credential!
	rep1b, err1b := Import(ctx, tdb1, Options{
		LegacyDBPath:             dirCaseDBPath,
		LegacyDataDir:            dirCaseLegacy,
		TargetDataDir:            dirCaseTarget,
		CopyConnectorCredentials: true,
	})
	if !errors.Is(err1b, ErrInvalidLegacyData) || (rep1b != nil && rep1b.AlreadyImported) {
		t.Fatalf("subsequent run after directory-as-credential must NOT return AlreadyImported=true; rep=%+v err=%v", rep1b, err1b)
	}

	// Case 2: Unmanaged connector + managed connector across repaired-symlink retry!
	retryLegacy := t.TempDir()
	retryDBPath := filepath.Join(retryLegacy, "gian.db")
	db2, _ := sql.Open("sqlite3", retryDBPath)
	_, err = db2.Exec(`
		CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT, created_at TEXT, updated_at TEXT);
		CREATE TABLE pa_connectors (
			id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, name TEXT, description TEXT,
			wake INTEGER, token_hash TEXT NOT NULL, credential_version TEXT, revoked_at TEXT, created_at TEXT
		);
		INSERT INTO pa_bots VALUES ('bot-mix', 'MixBot', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
		INSERT INTO pa_connectors VALUES
			('conn-managed', 'bot-mix', 'Managed', '', 1, 'hash-m', 'v-m1', NULL, '2026-10-01T00:00:00Z'),
			('conn-unmanaged', 'bot-mix', 'Unmanaged', '', 0, 'hash-u', '', NULL, '2026-10-01T00:00:00Z');
	`)
	if err != nil {
		t.Fatalf("seed db2: %v", err)
	}
	_ = db2.Close()

	// Only the managed connector has a credential file on disk; unmanaged connector has NONE!
	managedSrcDir := filepath.Join(retryLegacy, "bots", "bot-mix", "connectors", "conn-managed")
	_ = os.MkdirAll(managedSrcDir, 0o700)
	_ = os.WriteFile(filepath.Join(managedSrcDir, "v-m1"), []byte("Authorization: Bearer managed-secret\n"), 0o600)

	retryTarget := t.TempDir()
	// Plant a TOCTOU symlinked destination bot dir right after DB commit (via testAfterDBCommitHook)
	// so first run commits DB then fails file copy during the copy phase (while pre-existing
	// destination symlinks are now caught even earlier in pre-transaction preflight, R16-04)!
	outsideTrap := t.TempDir()

	tdb2, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(retryTarget, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open tdb2: %v", err)
	}
	defer tdb2.Close()

	repFail, errFail := Import(ctx, tdb2, Options{
		LegacyDBPath:             retryDBPath,
		LegacyDataDir:            retryLegacy,
		TargetDataDir:            retryTarget,
		CopyConnectorCredentials: true,
		testAfterDBCommitHook: func() error {
			if err := os.MkdirAll(filepath.Join(retryTarget, "bots"), 0o700); err != nil {
				return err
			}
			return os.Symlink(outsideTrap, filepath.Join(retryTarget, "bots", "bot-mix"))
		},
	})
	if !errors.Is(errFail, ErrSymlinkEscape) {
		t.Fatalf("expected ErrSymlinkEscape on symlinked target bot dir, got %v", errFail)
	}
	if repFail == nil || !repFail.DBImported || repFail.FilesCopied || repFail.Reconciliation.Verified {
		t.Fatalf("expected DBImported=true, FilesCopied=false, Verified=false on failed copy; got %+v", repFail)
	}

	// Repair the destination symlink and retry!
	_ = os.Remove(filepath.Join(retryTarget, "bots", "bot-mix"))
	repOK, errOK := Import(ctx, tdb2, Options{
		LegacyDBPath:             retryDBPath,
		LegacyDataDir:            retryLegacy,
		TargetDataDir:            retryTarget,
		CopyConnectorCredentials: true,
	})
	if errOK != nil {
		t.Fatalf("retry after repairing symlink MUST succeed without treating unmanaged connector as managed, got %v", errOK)
	}
	if !repOK.FilesCopied || !repOK.Reconciliation.Verified {
		t.Fatalf("expected FilesCopied=true & Verified=true after retry, got %+v", repOK)
	}
	// Verify exact modes on managed connector dir (0700), credential (0600), and send (0700).
	dstConnDir := filepath.Join(retryTarget, "bots", "bot-mix", "connectors", "conn-managed")
	if info, err := os.Stat(dstConnDir); err != nil || info.Mode().Perm() != 0o700 {
		t.Fatalf("managed connector dir mode want 0700, got %v err=%v", info.Mode().Perm(), err)
	}
	if info, err := os.Stat(filepath.Join(dstConnDir, "v-m1")); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("managed credential mode want 0600, got %v err=%v", info.Mode().Perm(), err)
	}
	if info, err := os.Stat(filepath.Join(dstConnDir, "send")); err != nil || info.Mode().Perm() != 0o700 {
		t.Fatalf("managed send mode want 0700, got %v err=%v", info.Mode().Perm(), err)
	}
	// Verify unmanaged connector was NOT created on disk!
	if _, err := os.Stat(filepath.Join(retryTarget, "bots", "bot-mix", "connectors", "conn-unmanaged")); !os.IsNotExist(err) {
		t.Fatalf("unmanaged connector must NOT have files created on retry!")
	}
}

// TestR3_04_CompleteCanonicalRecordReconciliation reproduces Codex Round 3 R2-04 probes:
// independently mutating sessions.model, sessions.hidden, or events.call_id in target DB MUST
// fail forced reimport with ErrReconciliationFailed and Verified=false!
func TestR3_04_CompleteCanonicalRecordReconciliation(t *testing.T) {
	ctx := context.Background()

	cases := []struct {
		name      string
		mutateSQL string
	}{
		{name: "sessions.model", mutateSQL: `UPDATE sessions SET model = 'tampered-model' WHERE id = 's-rec'`},
		{name: "sessions.hidden", mutateSQL: `UPDATE sessions SET hidden = 1 WHERE id = 's-rec'`},
		{name: "events.call_id", mutateSQL: `UPDATE events SET call_id = 'tampered-call' WHERE id = 'e-rec'`},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			legacyDir := t.TempDir()
			legacyDBPath := filepath.Join(legacyDir, "gian.db")
			ldb, _ := sql.Open("sqlite3", legacyDBPath)
			_, err := ldb.Exec(`
				CREATE TABLE sessions (
					id TEXT PRIMARY KEY, workspace_id TEXT, executor TEXT, name TEXT, status TEXT,
					model TEXT, hidden INTEGER, created_at TEXT, updated_at TEXT
				);
				CREATE TABLE turns (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn_number INTEGER NOT NULL, created_at TEXT);
				CREATE TABLE events (
					id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn_id TEXT NOT NULL,
					call_id TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL, sequence INTEGER, created_at TEXT
				);
				INSERT INTO sessions VALUES ('s-rec', NULL, 'claude', 'Original', 'idle', 'claude-sonnet-4', 0, '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
				INSERT INTO turns VALUES ('t-rec', 's-rec', 1, '2026-10-01T00:00:00Z');
				INSERT INTO events VALUES ('e-rec', 's-rec', 't-rec', 'call-orig', 'assistant.message', '{"text":"hello"}', 1, '2026-10-01T00:00:00Z');
			`)
			if err != nil {
				t.Fatalf("seed legacy: %v", err)
			}
			_ = ldb.Close()

			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			defer tdb.Close()

			if _, err := Import(ctx, tdb, Options{LegacyDBPath: legacyDBPath, LegacyDataDir: legacyDir}); err != nil {
				t.Fatalf("initial import: %v", err)
			}

			// Tamper a single non-digest column in target DB!
			if _, err := tdb.Writer().ExecContext(ctx, tc.mutateSQL); err != nil {
				t.Fatalf("mutate target (%s): %v", tc.name, err)
			}

			rep, err := Import(ctx, tdb, Options{LegacyDBPath: legacyDBPath, LegacyDataDir: legacyDir, Force: true})
			if !errors.Is(err, ErrReconciliationFailed) {
				t.Fatalf("forced reimport after mutating %s expected ErrReconciliationFailed, got %v (rep=%+v)", tc.name, err, rep)
			}
			if rep != nil && (rep.Reconciliation.DBVerified || rep.Reconciliation.Verified) {
				t.Fatalf("mutated %s must NOT report Verified/DBVerified=true; got %+v", tc.name, rep)
			}
		})
	}
}

// TestR3_05_RebasedAttachmentPathByteFingerprintAndRetryError proves R2-05:
// 1. pa_group_attachments.storage_path is rebased to TargetDataDir (never retaining legacy absolute path).
// 2. Modifying attachment bytes alone changes SourceSHA256 so re-import does NOT return AlreadyImported=true.
// 3. Corrupted pending copy plan propagates error on retry instead of swallowing errors.
func TestR3_05_RebasedAttachmentPathByteFingerprintAndRetryError(t *testing.T) {
	ctx := context.Background()
	legacyDir := t.TempDir()
	targetDir := t.TempDir()
	legacyDBPath := filepath.Join(legacyDir, "gian.db")

	attRel := filepath.Join("custom-uploads", "grp-1", "doc.bin")
	legacyAttAbs := filepath.Join(legacyDir, attRel)
	_ = os.MkdirAll(filepath.Dir(legacyAttAbs), 0o700)
	_ = os.WriteFile(legacyAttAbs, []byte("original-attachment-bytes"), 0o600)

	ldb, _ := sql.Open("sqlite3", legacyDBPath)
	_, err := ldb.Exec(`
		CREATE TABLE pa_group_rooms (channel_id TEXT PRIMARY KEY, title TEXT);
		CREATE TABLE pa_group_messages (
			seq INTEGER PRIMARY KEY, id TEXT NOT NULL, channel_id TEXT NOT NULL, epoch TEXT,
			created_at TEXT, author_kind TEXT, author_id TEXT, text TEXT
		);
		CREATE TABLE pa_group_attachments (
			id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, epoch TEXT, message_id TEXT,
			storage_path TEXT NOT NULL, mime TEXT, size INTEGER, name TEXT, created_at TEXT
		);
		INSERT INTO pa_group_rooms VALUES ('grp-1', 'Group 1');
		INSERT INTO pa_group_messages VALUES (1, 'msg-1', 'grp-1', '', '2026-10-01T00:00:00Z', 'owner', 'owner', 'hi');
		INSERT INTO pa_group_attachments VALUES ('att-rb', 'grp-1', '', 'msg-1', ?, 'application/octet-stream', 25, 'doc.bin', '2026-10-01T00:00:00Z');
	`, legacyAttAbs)
	if err != nil {
		t.Fatalf("seed legacy: %v", err)
	}
	_ = ldb.Close()

	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	rep1, err := Import(ctx, tdb, Options{
		LegacyDBPath:  legacyDBPath,
		LegacyDataDir: legacyDir,
		TargetDataDir: targetDir,
	})
	if err != nil {
		t.Fatalf("initial import: %v", err)
	}
	if !rep1.Reconciliation.Verified {
		t.Fatalf("expected Verified=true")
	}

	// 1. Verify storage_path was rebased to targetDir (NOT legacyDir)!
	rawMeta, ok, err := tdb.Settings().GetRaw(ctx, legacyMetaPrefix+"pa_group_attachment.att-rb")
	if err != nil || !ok {
		t.Fatalf("missing attachment metadata: ok=%v err=%v", ok, err)
	}
	var attMeta map[string]any
	if err := json.Unmarshal([]byte(rawMeta), &attMeta); err != nil {
		t.Fatalf("decode attMeta: %v", err)
	}
	canonTargetDir, _ := canonicalDBPath(targetDir)
	wantTargetAbs := filepath.Join(canonTargetDir, attRel)
	if gotPath, _ := attMeta["storage_path"].(string); gotPath != wantTargetAbs {
		t.Fatalf("storage_path not rebased! want %q, got %q (legacy was %q)", wantTargetAbs, gotPath, legacyAttAbs)
	}

	// 2. Modify attachment bytes ONLY -> re-import MUST NOT return AlreadyImported=true!
	if err := os.WriteFile(legacyAttAbs, []byte("MODIFIED-attachment-bytes"), 0o600); err != nil {
		t.Fatalf("modify attachment: %v", err)
	}
	rep2, err2 := Import(ctx, tdb, Options{
		LegacyDBPath:  legacyDBPath,
		LegacyDataDir: legacyDir,
		TargetDataDir: targetDir,
	})
	if !errors.Is(err2, ErrFileConflict) {
		t.Fatalf("modifying attachment bytes expected ErrFileConflict (not AlreadyImported), got rep=%+v err=%v", rep2, err2)
	}
	if rep2 != nil && (rep2.AlreadyImported || rep2.Reconciliation.Verified) {
		t.Fatalf("modified attachment must NOT report AlreadyImported or Verified; got %+v", rep2)
	}

	// 3. Corrupted pending copy plan on retry MUST propagate error!
	if err := tdb.Settings().SetRaw(ctx, pendingMarkerPrefix+rep2.SourceSHA256, "{broken-json"); err != nil {
		t.Fatalf("corrupt pending plan: %v", err)
	}
	if _, err := Import(ctx, tdb, Options{
		LegacyDBPath:  legacyDBPath,
		LegacyDataDir: legacyDir,
		TargetDataDir: targetDir,
	}); err == nil {
		t.Fatalf("expected retry error when persisted pending copy plan is corrupted")
	}
}

// TestR3_13_StrictTimestampValidationAllFields proves R2-13:
// malformed metadata timestamps (sessions.last_accessed_at='not-a-date') AND empty-string
// nullable timestamps (sessions.completed_at=”) fail closed with ErrInvalidLegacyData before commit!
func TestR3_13_StrictTimestampValidationAllFields(t *testing.T) {
	ctx := context.Background()

	cases := []struct {
		name      string
		insertSQL string
	}{
		{
			name:      "malformed_last_accessed_at",
			insertSQL: `INSERT INTO sessions VALUES ('s-bad-1', NULL, 'claude', 'BadLastAccessed', 'idle', 'not-a-date', NULL, '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z')`,
		},
		{
			name:      "empty_string_nullable_completed_at",
			insertSQL: `INSERT INTO sessions VALUES ('s-bad-2', NULL, 'claude', 'EmptyCompletedAt', 'idle', NULL, '', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z')`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			legacyDir := t.TempDir()
			legacyDBPath := filepath.Join(legacyDir, "gian.db")
			ldb, _ := sql.Open("sqlite3", legacyDBPath)
			_, err := ldb.Exec(`
				CREATE TABLE sessions (
					id TEXT PRIMARY KEY, workspace_id TEXT, executor TEXT, name TEXT, status TEXT,
					last_accessed_at TEXT, completed_at TEXT, created_at TEXT, updated_at TEXT
				);
			` + tc.insertSQL)
			if err != nil {
				t.Fatalf("seed legacy: %v", err)
			}
			_ = ldb.Close()

			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			defer tdb.Close()

			rep, err := Import(ctx, tdb, Options{LegacyDBPath: legacyDBPath, LegacyDataDir: legacyDir})
			if !errors.Is(err, ErrInvalidLegacyData) {
				t.Fatalf("%s: expected ErrInvalidLegacyData, got %v (rep=%+v)", tc.name, err, rep)
			}
			if rep != nil && rep.Reconciliation.Verified {
				t.Fatalf("%s: must NOT report Verified=true", tc.name)
			}
			var cnt int
			_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM sessions`).Scan(&cnt)
			if cnt != 0 {
				t.Fatalf("%s: expected rollback with 0 committed sessions, got %d", tc.name, cnt)
			}
		})
	}
}

// TestR4_02_PostSuccessSourceMemorySymlinkFailsClosedBeforeCompletion reproduces Codex Round 4 R2-02:
// adding a symlink inside source memory AFTER an initial successful import MUST fail closed with
// ErrSymlinkEscape during fingerprinting (strictly BEFORE completion lookup!).
func TestR4_02_PostSuccessSourceMemorySymlinkFailsClosedBeforeCompletion(t *testing.T) {
	ctx := context.Background()
	legacyDir := t.TempDir()
	targetDir := t.TempDir()
	legacyDBPath := filepath.Join(legacyDir, "gian.db")
	ldb, _ := sql.Open("sqlite3", legacyDBPath)
	_, _ = ldb.Exec(`
		CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT, created_at TEXT, updated_at TEXT);
		INSERT INTO pa_bots VALUES ('bot-r402', 'Bot402', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
	`)
	_ = ldb.Close()

	memDir := filepath.Join(legacyDir, "bots", "bot-r402", "memory")
	_ = os.MkdirAll(memDir, 0o700)
	_ = os.WriteFile(filepath.Join(memDir, "MEMORY.md"), []byte("hello"), 0o600)

	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	if rep, err := Import(ctx, tdb, Options{
		LegacyDBPath: legacyDBPath, LegacyDataDir: legacyDir, TargetDataDir: targetDir, CopyBotMemory: true,
	}); err != nil || !rep.Reconciliation.Verified {
		t.Fatalf("initial import failed: rep=%+v err=%v", rep, err)
	}

	// Now plant a symlink in source memory AFTER completion!
	secret := filepath.Join(t.TempDir(), "outside.txt")
	_ = os.WriteFile(secret, []byte("secret"), 0o600)
	_ = os.Symlink(secret, filepath.Join(memDir, "sneaky.md"))

	rep2, err2 := Import(ctx, tdb, Options{
		LegacyDBPath: legacyDBPath, LegacyDataDir: legacyDir, TargetDataDir: targetDir, CopyBotMemory: true,
	})
	if !errors.Is(err2, ErrSymlinkEscape) {
		t.Fatalf("R2-02 post-success memory symlink expected ErrSymlinkEscape, got rep=%+v err=%v", rep2, err2)
	}
	if rep2 != nil && (rep2.AlreadyImported || rep2.Reconciliation.Verified) {
		t.Fatalf("R2-02 must NOT return AlreadyImported or Verified; got %+v", rep2)
	}
}

// TestR4_03_CopyOptionsInCompletionIdentityAndFastPathOutputVerification reproduces Codex Round 4 R2-03:
// (a) Importing without CopyConnectorCredentials, then re-running WITH CopyConnectorCredentials when
//
//	a credential is absent MUST fail (NOT AlreadyImported=true!).
//
// (b) Tampering destination send helper mode to 0600 after success MUST fail normal retry!
func TestR4_03_CopyOptionsInCompletionIdentityAndFastPathOutputVerification(t *testing.T) {
	ctx := context.Background()

	// Part A: Import without --copy-connectors, then re-run WITH --copy-connectors while cred is absent!
	legA := t.TempDir()
	tgtA := t.TempDir()
	legADB := filepath.Join(legA, "gian.db")
	dbA, _ := sql.Open("sqlite3", legADB)
	_, _ = dbA.Exec(`
		CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT, created_at TEXT, updated_at TEXT);
		CREATE TABLE pa_connectors (
			id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, name TEXT, description TEXT,
			wake INTEGER, token_hash TEXT NOT NULL, credential_version TEXT, revoked_at TEXT, created_at TEXT
		);
		INSERT INTO pa_bots VALUES ('bot-a', 'BotA', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
		INSERT INTO pa_connectors VALUES ('conn-a', 'bot-a', 'ConnA', '', 1, 'h-a', 'v-missing', NULL, '2026-10-01T00:00:00Z');
	`)
	_ = dbA.Close()

	tdbA, _ := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(tgtA, "gian-v2.db")})
	defer tdbA.Close()

	if rep, err := Import(ctx, tdbA, Options{
		LegacyDBPath: legADB, LegacyDataDir: legA, TargetDataDir: tgtA, CopyConnectorCredentials: false,
	}); err != nil || !rep.Reconciliation.Verified {
		t.Fatalf("first import (no connectors) failed: rep=%+v err=%v", rep, err)
	}

	repA2, errA2 := Import(ctx, tdbA, Options{
		LegacyDBPath: legADB, LegacyDataDir: legA, TargetDataDir: tgtA, CopyConnectorCredentials: true,
	})
	if !errors.Is(errA2, ErrMissingConnectorCredential) {
		t.Fatalf("R2-03 enabling CopyConnectorCredentials with missing cred expected ErrMissingConnectorCredential, got rep=%+v err=%v", repA2, errA2)
	}
	if repA2 != nil && (repA2.AlreadyImported || repA2.Reconciliation.Verified) {
		t.Fatalf("R2-03 must NOT return AlreadyImported or Verified; got %+v", repA2)
	}

	// Part B: Tamper destination send helper mode to 0600 -> normal retry MUST fail with ErrInvalidPermissions!
	credDir := filepath.Join(legA, "bots", "bot-a", "connectors", "conn-a")
	_ = os.MkdirAll(credDir, 0o700)
	_ = os.WriteFile(filepath.Join(credDir, "v-missing"), []byte("Authorization: Bearer ok\n"), 0o600)

	if rep, err := Import(ctx, tdbA, Options{
		LegacyDBPath: legADB, LegacyDataDir: legA, TargetDataDir: tgtA, CopyConnectorCredentials: true,
	}); err != nil || !rep.Reconciliation.Verified {
		t.Fatalf("import with valid cred failed: rep=%+v err=%v", rep, err)
	}

	sendDst := filepath.Join(tgtA, "bots", "bot-a", "connectors", "conn-a", "send")
	if err := os.Chmod(sendDst, 0o600); err != nil {
		t.Fatalf("chmod send to 0600: %v", err)
	}
	repB, errB := Import(ctx, tdbA, Options{
		LegacyDBPath: legADB, LegacyDataDir: legA, TargetDataDir: tgtA, CopyConnectorCredentials: true,
	})
	if !errors.Is(errB, ErrInvalidPermissions) {
		t.Fatalf("R2-03 normal retry with send mode 0600 expected ErrInvalidPermissions, got rep=%+v err=%v", repB, errB)
	}
	if repB != nil && (repB.AlreadyImported || repB.Reconciliation.Verified) {
		t.Fatalf("R2-03 fast-path must NOT return AlreadyImported or Verified on mode tamper; got %+v", repB)
	}
}

// TestR4_04_CompleteCanonicalReconciliationMembersConfigAgentsAndConvTimestamps reproduces Codex Round 4 R2-04:
// independently mutating im_members.display_name, config.value, agents.created_at, or
// im_conversations.created_at MUST fail forced reimport with ErrReconciliationFailed!
func TestR4_04_CompleteCanonicalReconciliationMembersConfigAgentsAndConvTimestamps(t *testing.T) {
	ctx := context.Background()

	cases := []struct {
		name      string
		mutateSQL string
	}{
		{name: "im_members.display_name", mutateSQL: `UPDATE im_members SET display_name = 'TamperedBot' WHERE id = 'bot_bot-r4'`},
		{name: "config.value", mutateSQL: `UPDATE config SET value = 'tampered-theme' WHERE key = 'theme'`},
		{name: "agents.created_at", mutateSQL: `UPDATE agents SET created_at = '1999-01-01T00:00:00Z' WHERE id = 'ag-r4'`},
		{name: "im_conversations.created_at", mutateSQL: `UPDATE im_conversations SET created_at = '1999-01-01T00:00:00Z' WHERE id = 'conv-r4'`},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			legDir := t.TempDir()
			legDB := filepath.Join(legDir, "gian.db")
			_ = os.WriteFile(filepath.Join(legDir, "agents.json"), []byte(`{
				"schemaVersion": 6,
				"agents": [{"id":"ag-r4","name":"AgentR4","pluginId":"claude","createdAt":"2026-10-02T00:00:00Z","updatedAt":"2026-10-02T00:00:00Z"}]
			}`), 0o600)
			ldb, _ := sql.Open("sqlite3", legDB)
			_, err := ldb.Exec(`
				CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT);
				CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT, created_at TEXT, updated_at TEXT);
				CREATE TABLE pa_conversations (id TEXT PRIMARY KEY, kind TEXT, created_at TEXT);
				INSERT INTO config VALUES ('theme', 'dark');
				INSERT INTO pa_bots VALUES ('bot-r4', 'OriginalBot', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
				INSERT INTO pa_conversations VALUES ('conv-r4', 'channel', '2026-10-03T00:00:00Z');
			`)
			if err != nil {
				t.Fatalf("seed legacy: %v", err)
			}
			_ = ldb.Close()

			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			defer tdb.Close()

			if _, err := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: legDir}); err != nil {
				t.Fatalf("initial import: %v", err)
			}
			if _, err := tdb.Writer().ExecContext(ctx, tc.mutateSQL); err != nil {
				t.Fatalf("mutate %s: %v", tc.name, err)
			}
			rep, err := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: legDir, Force: true})
			if !errors.Is(err, ErrReconciliationFailed) {
				t.Fatalf("R2-04 mutating %s expected ErrReconciliationFailed, got err=%v rep=%+v", tc.name, err, rep)
			}
			if rep != nil && (rep.Reconciliation.DBVerified || rep.Reconciliation.Verified) {
				t.Fatalf("R2-04 mutating %s must NOT report Verified/DBVerified=true; got %+v", tc.name, rep)
			}
		})
	}
}

// TestR4_05_CanonicalTmpAttachmentRebasingAndStrictPendingPlanValidation reproduces Codex Round 4 R2-05:
// (a) /tmp vs /private/tmp attachment path succeeds even when LegacyDataDir is inferred from LegacyDBPath;
// (b) persisted "null" and "{}" pending copy plans fail closed with ErrReconciliationFailed!
func TestR4_05_CanonicalTmpAttachmentRebasingAndStrictPendingPlanValidation(t *testing.T) {
	ctx := context.Background()

	// Part A: Create legacy dir specifically under /tmp so macOS /tmp -> /private/tmp alias is exercised!
	tmpBase, err := os.MkdirTemp("/tmp", "gian-r405-*")
	if err != nil {
		t.Fatalf("mkdirtemp /tmp: %v", err)
	}
	defer os.RemoveAll(tmpBase)

	attRel := filepath.Join("uploads", "att.bin")
	storedViaTmp := filepath.Join(tmpBase, attRel) // starts with /tmp/... (NOT /private/tmp/...)
	_ = os.MkdirAll(filepath.Dir(storedViaTmp), 0o700)
	_ = os.WriteFile(storedViaTmp, []byte("tmp-alias-bytes"), 0o600)

	legDB := filepath.Join(tmpBase, "gian.db")
	ldb, _ := sql.Open("sqlite3", legDB)
	_, err = ldb.Exec(`
		CREATE TABLE pa_group_rooms (channel_id TEXT PRIMARY KEY, title TEXT, created_at TEXT);
		CREATE TABLE pa_group_messages (
			seq INTEGER PRIMARY KEY, id TEXT NOT NULL, channel_id TEXT NOT NULL, epoch TEXT,
			created_at TEXT, author_kind TEXT, author_id TEXT, text TEXT
		);
		CREATE TABLE pa_group_attachments (
			id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, epoch TEXT, message_id TEXT,
			storage_path TEXT NOT NULL, mime TEXT, size INTEGER, name TEXT, created_at TEXT
		);
		INSERT INTO pa_group_rooms VALUES ('g-tmp', 'TmpGroup', '2026-10-01T00:00:00Z');
		INSERT INTO pa_group_messages VALUES (1, 'm1', 'g-tmp', '', '2026-10-01T00:00:00Z', 'owner', 'owner', 'hi');
		INSERT INTO pa_group_attachments VALUES ('att-tmp', 'g-tmp', '', 'm1', ?, 'application/octet-stream', 15, 'att.bin', '2026-10-01T00:00:00Z');
	`, storedViaTmp)
	if err != nil {
		t.Fatalf("seed tmp db: %v", err)
	}
	_ = ldb.Close()

	targetDir := t.TempDir()
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	// Omit LegacyDataDir so it is inferred from canonicalized /private/tmp/...!
	rep, err := Import(ctx, tdb, Options{
		LegacyDBPath:  legDB,
		TargetDataDir: targetDir,
	})
	if err != nil || !rep.Reconciliation.Verified {
		t.Fatalf("R2-05 inferred /private/tmp vs stored /tmp attachment failed: rep=%+v err=%v", rep, err)
	}
	copied, err := os.ReadFile(filepath.Join(targetDir, attRel))
	if err != nil || string(copied) != "tmp-alias-bytes" {
		t.Fatalf("R2-05 attachment copy mismatch: %q err=%v", string(copied), err)
	}

	// Part B: Corrupt persisted pending plan to "null" and "{}" -> MUST fail closed with ErrReconciliationFailed!
	for _, badPlan := range []string{"null", "{}"} {
		if err := tdb.Settings().SetRaw(ctx, pendingMarkerPrefix+rep.SourceSHA256, badPlan); err != nil {
			t.Fatalf("set bad plan %s: %v", badPlan, err)
		}
		repBad, errBad := Import(ctx, tdb, Options{LegacyDBPath: legDB, TargetDataDir: targetDir})
		if !errors.Is(errBad, ErrReconciliationFailed) {
			t.Fatalf("R2-05 bad pending plan %s expected ErrReconciliationFailed, got err=%v rep=%+v", badPlan, errBad, repBad)
		}
		if repBad != nil && (repBad.AlreadyImported || repBad.Reconciliation.Verified) {
			t.Fatalf("R2-05 bad pending plan %s must NOT return AlreadyImported/Verified: %+v", badPlan, repBad)
		}
	}
}

// TestR4_13_ExhaustiveTimestampsAndFailClosedAgentsJSONDecoding reproduces Codex Round 4 R2-13:
// invalid pa_bots.native_started_at, schedule_confirmations.updated_at, empty agents.json.createdAt,
// and numeric agents.json.createdAt MUST ALL fail closed with ErrInvalidLegacyData before commit!
func TestR4_13_ExhaustiveTimestampsAndFailClosedAgentsJSONDecoding(t *testing.T) {
	ctx := context.Background()

	cases := []struct {
		name       string
		sqlSeed    string
		agentsJSON string
	}{
		{
			name: "pa_bots.native_started_at",
			sqlSeed: `
				CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT, native_started_at TEXT, created_at TEXT, updated_at TEXT);
				INSERT INTO pa_bots VALUES ('b1', 'Bot1', 'not-a-timestamp', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
			`,
		},
		{
			name: "schedule_confirmations.updated_at",
			sqlSeed: `
				CREATE TABLE schedule_confirmations (id TEXT PRIMARY KEY, payload_json TEXT, status TEXT, expires_at TEXT, created_at TEXT, updated_at TEXT);
				INSERT INTO schedule_confirmations VALUES ('sc1', '{}', 'pending', '2026-10-02T00:00:00Z', '2026-10-01T00:00:00Z', 'not-a-timestamp');
			`,
		},
		{
			name:       "agents.json_empty_createdAt",
			sqlSeed:    `CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT, path TEXT, created_at TEXT, updated_at TEXT);`,
			agentsJSON: `{"schemaVersion":6,"agents":[{"id":"a1","name":"A1","pluginId":"claude","createdAt":""}]}`,
		},
		{
			name:       "agents.json_numeric_createdAt",
			sqlSeed:    `CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT, path TEXT, created_at TEXT, updated_at TEXT);`,
			agentsJSON: `{"schemaVersion":6,"agents":[{"id":"a1","name":"A1","pluginId":"claude","createdAt":1700000000000}]}`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			legDir := t.TempDir()
			legDB := filepath.Join(legDir, "gian.db")
			ldb, _ := sql.Open("sqlite3", legDB)
			if _, err := ldb.Exec(tc.sqlSeed); err != nil {
				t.Fatalf("seed %s: %v", tc.name, err)
			}
			_ = ldb.Close()
			if tc.agentsJSON != "" {
				_ = os.WriteFile(filepath.Join(legDir, "agents.json"), []byte(tc.agentsJSON), 0o600)
			}

			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			defer tdb.Close()

			rep, err := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: legDir})
			if !errors.Is(err, ErrInvalidLegacyData) {
				t.Fatalf("R2-13 %s expected ErrInvalidLegacyData, got err=%v rep=%+v", tc.name, err, rep)
			}
			if rep != nil && rep.Reconciliation.Verified {
				t.Fatalf("R2-13 %s must NOT report Verified=true", tc.name)
			}
		})
	}
}

// TestR5_03_OmittedTargetDataDirConsistentAcrossDryRunAndImport reproduces Codex Round 5 R2-03:
// omitting TargetDataDir with CopyConnectorCredentials=true and a missing active managed
// connector credential MUST fail consistently on BOTH DryRun and real Import (never silently
// skipping migration or reporting Verified=true/FilesCopied=true/AlreadyImported=true).
func TestR5_03_OmittedTargetDataDirConsistentAcrossDryRunAndImport(t *testing.T) {
	ctx := context.Background()
	legDir := t.TempDir()
	legDB := filepath.Join(legDir, "gian.db")
	ldb, err := sql.Open("sqlite3", legDB)
	if err != nil {
		t.Fatalf("open legacy: %v", err)
	}
	_, err = ldb.Exec(`
		CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT, created_at TEXT, updated_at TEXT);
		CREATE TABLE pa_connectors (
			id TEXT PRIMARY KEY, bot_id TEXT, name TEXT, description TEXT, wake INTEGER,
			token_hash TEXT, credential_version TEXT, revoked_at TEXT, created_at TEXT
		);
		INSERT INTO pa_bots VALUES ('bot-r503', 'BotR503', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
		INSERT INTO pa_connectors VALUES ('conn-r503', 'bot-r503', 'Hook', '', 1, 'hash-1', 'v1', NULL, '2026-10-01T00:00:00Z');
	`)
	if err != nil {
		t.Fatalf("seed legacy: %v", err)
	}
	_ = ldb.Close()

	targetDir := t.TempDir()
	targetDBPath := filepath.Join(targetDir, "gian-v2.db")
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: targetDBPath})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	// 1. DryRun with omitted TargetDataDir MUST fail with ErrMissingConnectorCredential.
	repDry, errDry := Import(ctx, tdb, Options{
		LegacyDBPath:             legDB,
		LegacyDataDir:            legDir,
		CopyConnectorCredentials: true,
		DryRun:                   true,
	})
	if !errors.Is(errDry, ErrMissingConnectorCredential) {
		t.Fatalf("R2-03 DryRun with omitted TargetDataDir expected ErrMissingConnectorCredential, got err=%v rep=%+v", errDry, repDry)
	}
	if repDry != nil && repDry.Reconciliation.Verified {
		t.Fatalf("R2-03 DryRun failure must NOT set Verified=true")
	}

	// 2. Real Import with omitted TargetDataDir MUST ALSO fail with ErrMissingConnectorCredential
	//    (never silently skipping copy or reporting Verified=true/FilesCopied=true)!
	repReal, errReal := Import(ctx, tdb, Options{
		LegacyDBPath:             legDB,
		LegacyDataDir:            legDir,
		CopyConnectorCredentials: true,
	})
	if !errors.Is(errReal, ErrMissingConnectorCredential) {
		t.Fatalf("R2-03 real Import with omitted TargetDataDir expected ErrMissingConnectorCredential, got err=%v rep=%+v", errReal, repReal)
	}
	if repReal != nil && (repReal.FilesCopied || repReal.Reconciliation.Verified || repReal.AlreadyImported) {
		t.Fatalf("R2-03 failed real Import must NOT set FilesCopied/Verified/AlreadyImported; got %+v", repReal)
	}

	// 3. Retry while credential is still missing MUST NOT report AlreadyImported=true!
	repRetry, errRetry := Import(ctx, tdb, Options{
		LegacyDBPath:             legDB,
		LegacyDataDir:            legDir,
		CopyConnectorCredentials: true,
	})
	if !errors.Is(errRetry, ErrMissingConnectorCredential) {
		t.Fatalf("R2-03 retry with still-missing credential expected ErrMissingConnectorCredential, got err=%v rep=%+v", errRetry, repRetry)
	}
	if repRetry != nil && (repRetry.AlreadyImported || repRetry.Reconciliation.Verified) {
		t.Fatalf("R2-03 retry with missing credential must NOT report AlreadyImported/Verified; got %+v", repRetry)
	}

	// 4. Once credential exists in legacyDataDir, retry with omitted TargetDataDir copies into
	//    the derived target DB directory and completes cleanly!
	srcConnDir := filepath.Join(legDir, "bots", "bot-r503", "connectors", "conn-r503")
	if err := os.MkdirAll(srcConnDir, 0o700); err != nil {
		t.Fatalf("mkdir src conn: %v", err)
	}
	if err := os.WriteFile(filepath.Join(srcConnDir, "v1"), []byte("Authorization: Bearer secret-r503\n"), 0o600); err != nil {
		t.Fatalf("write cred: %v", err)
	}
	repOK, errOK := Import(ctx, tdb, Options{
		LegacyDBPath:             legDB,
		LegacyDataDir:            legDir,
		CopyConnectorCredentials: true,
	})
	if errOK != nil {
		t.Fatalf("R2-03 retry after adding credential failed: %v", errOK)
	}
	if !repOK.FilesCopied || !repOK.Reconciliation.Verified {
		t.Fatalf("R2-03 expected FilesCopied=true, Verified=true; got %+v", repOK)
	}
	dstCred := filepath.Join(targetDir, "bots", "bot-r503", "connectors", "conn-r503", "v1")
	if _, err := os.Stat(dstCred); err != nil {
		t.Fatalf("R2-03 expected credential copied into derived target dir %s: %v", dstCred, err)
	}
}

// TestR5_04_Real116117GroupChatTimestampPreservedAndFullIMReconciliation reproduces Codex Round 5 R2-04:
// (a) Real TS 116/117 group chat (pa_group_rooms without created_at + pa_conversations.created_at=1800000000123)
//
//	preserves the exact authoritative timestamp (never falling back to 1970-01-01T00:00:00Z);
//
// (b) Tampering im_members.created_at, im_members.updated_at, or im_conversations.topic fails forced reimport;
// (c) Conflicting room vs conversation timestamps fail explicitly instead of silently ignoring.
func TestR5_04_Real116117GroupChatTimestampPreservedAndFullIMReconciliation(t *testing.T) {
	ctx := context.Background()

	// (a) Real TS 116/117 schema group chat timestamp preservation.
	t.Run("ts_116_117_group_created_at_preserved", func(t *testing.T) {
		legDir := t.TempDir()
		legDB := filepath.Join(legDir, "gian.db")
		ldb, err := sql.Open("sqlite3", legDB)
		if err != nil {
			t.Fatalf("open legacy: %v", err)
		}
		_, err = ldb.Exec(`
			CREATE TABLE pa_conversations (
				id TEXT PRIMARY KEY NOT NULL,
				kind TEXT NOT NULL CHECK (kind IN ('dm','group')),
				creator_kind TEXT NOT NULL,
				creator_id TEXT NOT NULL,
				created_at INTEGER NOT NULL
			);
			CREATE TABLE pa_group_rooms (
				channel_id TEXT PRIMARY KEY NOT NULL REFERENCES pa_conversations(id) ON DELETE CASCADE,
				epoch TEXT NOT NULL UNIQUE,
				title TEXT NOT NULL,
				revision INTEGER NOT NULL DEFAULT 1,
				access_revision INTEGER NOT NULL DEFAULT 1
			);
			INSERT INTO pa_conversations (id, kind, creator_kind, creator_id, created_at)
			VALUES ('grp-116', 'group', 'owner', 'owner-local', 1800000000123);
			INSERT INTO pa_group_rooms (channel_id, epoch, title, revision, access_revision)
			VALUES ('grp-116', 'ep-116', 'Release Room', 1, 1);
		`)
		if err != nil {
			t.Fatalf("seed TS 116/117: %v", err)
		}
		_ = ldb.Close()

		tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "gian-v2.db")})
		if err != nil {
			t.Fatalf("open target: %v", err)
		}
		defer tdb.Close()

		rep, err := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: legDir})
		if err != nil || !rep.Reconciliation.Verified {
			t.Fatalf("import TS 116/117 failed: err=%v rep=%+v", err, rep)
		}

		var name, kind, topic, createdAt, updatedAt string
		if err := tdb.Reader().QueryRowContext(ctx, `
			SELECT name, kind, topic, created_at, updated_at FROM im_conversations WHERE id = 'grp-116'
		`).Scan(&name, &kind, &topic, &createdAt, &updatedAt); err != nil {
			t.Fatalf("query imported group: %v", err)
		}
		wantTS := "2027-01-15T08:00:00.123Z"
		if name != "Release Room" || kind != "channel" || topic != "" || createdAt != wantTS || updatedAt != wantTS {
			t.Fatalf("R2-04 TS 116/117 group mismatch: name=%q kind=%q topic=%q createdAt=%q updatedAt=%q (want createdAt=%q)",
				name, kind, topic, createdAt, updatedAt, wantTS)
		}
	})

	// (b) Tampered im_members.created_at, im_members.updated_at, and im_conversations.topic MUST fail forced reimport.
	tamperCases := []struct {
		name      string
		mutateSQL string
	}{
		{name: "im_members.created_at", mutateSQL: `UPDATE im_members SET created_at = '2030-01-01T00:00:00Z' WHERE id = 'bot_bot-r504'`},
		{name: "im_members.updated_at", mutateSQL: `UPDATE im_members SET updated_at = '2030-01-01T00:00:00Z' WHERE id = 'bot_bot-r504'`},
		{name: "im_conversations.topic", mutateSQL: `UPDATE im_conversations SET topic = 'tampered-topic' WHERE id = 'grp-r504'`},
	}
	for _, tc := range tamperCases {
		t.Run("tamper_"+tc.name, func(t *testing.T) {
			legDir := t.TempDir()
			legDB := filepath.Join(legDir, "gian.db")
			ldb, _ := sql.Open("sqlite3", legDB)
			_, err := ldb.Exec(`
				CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT, created_at TEXT, updated_at TEXT);
				CREATE TABLE pa_conversations (id TEXT PRIMARY KEY, kind TEXT, creator_kind TEXT, creator_id TEXT, created_at INTEGER);
				CREATE TABLE pa_group_rooms (channel_id TEXT PRIMARY KEY, epoch TEXT, title TEXT, revision INTEGER, access_revision INTEGER);
				INSERT INTO pa_bots VALUES ('bot-r504', 'BotR504', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
				INSERT INTO pa_conversations VALUES ('grp-r504', 'group', 'owner', 'owner-local', 1800000000123);
				INSERT INTO pa_group_rooms VALUES ('grp-r504', 'ep-r504', 'Room R504', 1, 1);
			`)
			if err != nil {
				t.Fatalf("seed legacy: %v", err)
			}
			_ = ldb.Close()

			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			defer tdb.Close()

			if _, err := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: legDir}); err != nil {
				t.Fatalf("initial import: %v", err)
			}
			if _, err := tdb.Writer().ExecContext(ctx, tc.mutateSQL); err != nil {
				t.Fatalf("tamper %s: %v", tc.name, err)
			}
			rep, err := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: legDir, Force: true})
			if !errors.Is(err, ErrReconciliationFailed) {
				t.Fatalf("R2-04 tampered %s expected ErrReconciliationFailed, got err=%v rep=%+v", tc.name, err, rep)
			}
			if rep != nil && (rep.Reconciliation.DBVerified || rep.Reconciliation.Verified) {
				t.Fatalf("R2-04 tampered %s must NOT report DBVerified/Verified=true; got %+v", tc.name, rep)
			}
		})
	}

	// (c) Conflicting explicit timestamps between pa_group_rooms and pa_conversations MUST fail explicitly.
	t.Run("conflicting_room_and_conversation_timestamps_rejected", func(t *testing.T) {
		legDir := t.TempDir()
		legDB := filepath.Join(legDir, "gian.db")
		ldb, _ := sql.Open("sqlite3", legDB)
		_, err := ldb.Exec(`
			CREATE TABLE pa_conversations (id TEXT PRIMARY KEY, kind TEXT, created_at TEXT);
			CREATE TABLE pa_group_rooms (channel_id TEXT PRIMARY KEY, title TEXT, created_at TEXT);
			INSERT INTO pa_conversations VALUES ('grp-conflict', 'group', '2026-10-01T00:00:00Z');
			INSERT INTO pa_group_rooms VALUES ('grp-conflict', 'Conflict Room', '2026-10-02T00:00:00Z');
		`)
		if err != nil {
			t.Fatalf("seed conflict: %v", err)
		}
		_ = ldb.Close()

		tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "gian-v2.db")})
		if err != nil {
			t.Fatalf("open target: %v", err)
		}
		defer tdb.Close()

		rep, err := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: legDir})
		if !errors.Is(err, ErrReconciliationFailed) {
			t.Fatalf("R2-04 conflicting timestamps expected ErrReconciliationFailed, got err=%v rep=%+v", err, rep)
		}
	})
}

// TestR5_02_AttachmentAncestorSymlinkRejectedOnFreshAndFastPath reproduces Codex Round 5 R2-02:
// (a) Fresh DryRun & Import with an absolute attachment path traversing a symlinked ancestor directory
//
//	inside legacyDataDir MUST fail closed with ErrSymlinkEscape;
//
// (b) After successful import, replacing an attachment's parent directory with an internal symlink
//
//	pointing to identical bytes MUST fail retry with ErrSymlinkEscape (NEVER AlreadyImported=true).
func TestR5_02_AttachmentAncestorSymlinkRejectedOnFreshAndFastPath(t *testing.T) {
	ctx := context.Background()

	// (a) Fresh DryRun & Import with absolute attachment path through a symlinked ancestor dir.
	t.Run("fresh_absolute_path_with_symlink_ancestor_rejected", func(t *testing.T) {
		legDir := t.TempDir()
		realParent := filepath.Join(legDir, "uploads", "real-room")
		if err := os.MkdirAll(realParent, 0o700); err != nil {
			t.Fatalf("mkdir real parent: %v", err)
		}
		if err := os.WriteFile(filepath.Join(realParent, "pic.bin"), []byte("identical-payload"), 0o600); err != nil {
			t.Fatalf("write pic: %v", err)
		}
		symParent := filepath.Join(legDir, "uploads", "sym-room")
		if err := os.Symlink(realParent, symParent); err != nil {
			t.Fatalf("symlink parent: %v", err)
		}
		absThroughSymlink := filepath.Join(symParent, "pic.bin")

		legDB := filepath.Join(legDir, "gian.db")
		ldb, _ := sql.Open("sqlite3", legDB)
		_, err := ldb.Exec(`
			CREATE TABLE pa_group_attachments (
				id TEXT PRIMARY KEY, channel_id TEXT, epoch TEXT, message_id TEXT,
				storage_path TEXT, mime TEXT, size INTEGER, name TEXT, created_at TEXT
			);
			INSERT INTO pa_group_attachments VALUES ('att-sym', 'grp-1', 'ep-1', 'm-1', ?, 'application/octet-stream', 17, 'pic.bin', '2026-10-01T00:00:00Z');
		`, absThroughSymlink)
		if err != nil {
			t.Fatalf("seed legacy: %v", err)
		}
		_ = ldb.Close()

		targetDir := t.TempDir()
		tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
		if err != nil {
			t.Fatalf("open target: %v", err)
		}
		defer tdb.Close()

		for _, dry := range []bool{true, false} {
			rep, err := Import(ctx, tdb, Options{
				LegacyDBPath:  legDB,
				LegacyDataDir: legDir,
				TargetDataDir: targetDir,
				DryRun:        dry,
			})
			if !errors.Is(err, ErrSymlinkEscape) {
				t.Fatalf("R2-02 fresh dry=%v symlink ancestor expected ErrSymlinkEscape, got err=%v rep=%+v", dry, err, rep)
			}
			if rep != nil && rep.Reconciliation.Verified {
				t.Fatalf("R2-02 fresh dry=%v must NOT set Verified=true", dry)
			}
		}
	})

	// (b) Post-success replacement of attachment parent dir with internal symlink pointing to identical bytes.
	t.Run("post_success_replaced_parent_dir_symlink_rejected", func(t *testing.T) {
		legDir := t.TempDir()
		origParent := filepath.Join(legDir, "custom-att", "room-a")
		if err := os.MkdirAll(origParent, 0o700); err != nil {
			t.Fatalf("mkdir orig parent: %v", err)
		}
		origFile := filepath.Join(origParent, "doc.bin")
		if err := os.WriteFile(origFile, []byte("same-bytes-payload"), 0o600); err != nil {
			t.Fatalf("write doc: %v", err)
		}

		legDB := filepath.Join(legDir, "gian.db")
		ldb, _ := sql.Open("sqlite3", legDB)
		_, err := ldb.Exec(`
			CREATE TABLE pa_group_messages (
				seq INTEGER PRIMARY KEY, id TEXT NOT NULL, channel_id TEXT NOT NULL, epoch TEXT,
				created_at TEXT, author_kind TEXT, author_id TEXT, text TEXT
			);
			CREATE TABLE pa_group_attachments (
				id TEXT PRIMARY KEY, channel_id TEXT, epoch TEXT, message_id TEXT,
				storage_path TEXT, mime TEXT, size INTEGER, name TEXT, created_at TEXT
			);
			INSERT INTO pa_group_messages VALUES (1, 'm-a', 'grp-a', 'ep-a', '2026-10-01T00:00:00Z', 'owner', 'owner', 'hi');
			INSERT INTO pa_group_attachments VALUES ('att-fast', 'grp-a', 'ep-a', 'm-a', ?, 'application/octet-stream', 18, 'doc.bin', '2026-10-01T00:00:00Z');
		`, origFile)
		if err != nil {
			t.Fatalf("seed legacy: %v", err)
		}
		_ = ldb.Close()

		targetDir := t.TempDir()
		tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
		if err != nil {
			t.Fatalf("open target: %v", err)
		}
		defer tdb.Close()

		rep1, err1 := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: legDir, TargetDataDir: targetDir})
		if err1 != nil || !rep1.Reconciliation.Verified {
			t.Fatalf("initial import failed: err=%v rep=%+v", err1, rep1)
		}

		// Replace room-a directory with an internal symlink pointing to a sibling dir with identical bytes!
		movedParent := filepath.Join(legDir, "custom-att", "room-a-real")
		if err := os.Rename(origParent, movedParent); err != nil {
			t.Fatalf("rename origParent: %v", err)
		}
		if err := os.Symlink(movedParent, origParent); err != nil {
			t.Fatalf("symlink origParent: %v", err)
		}

		rep2, err2 := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: legDir, TargetDataDir: targetDir})
		if !errors.Is(err2, ErrSymlinkEscape) {
			t.Fatalf("R2-02 post-success symlinked attachment parent expected ErrSymlinkEscape, got err=%v rep=%+v", err2, rep2)
		}
		if rep2 != nil && (rep2.AlreadyImported || rep2.Reconciliation.Verified) {
			t.Fatalf("R2-02 post-success symlinked attachment parent must NOT report AlreadyImported/Verified; got %+v", rep2)
		}
	})
}

// TestR5_13_JSONTimestampAliasesAllValidatedAndConflictsRejected reproduces Codex Round 5 R2-13:
// EVERY timestamp alias in agents.json and settings.json MUST be validated independently before
// precedence selection, rejecting malformed aliases (empty strings, numbers) and conflicting alias pairs!
func TestR5_13_JSONTimestampAliasesAllValidatedAndConflictsRejected(t *testing.T) {
	ctx := context.Background()

	cases := []struct {
		name         string
		agentsJSON   string
		settingsJSON string
	}{
		{
			name:       "agents_valid_createdAt_numeric_created_at",
			agentsJSON: `{"schemaVersion":6,"agents":[{"id":"a1","name":"A1","pluginId":"claude","createdAt":"2026-10-01T00:00:00Z","created_at":1700000000000}]}`,
		},
		{
			name:       "agents_valid_updatedAt_empty_updated_at",
			agentsJSON: `{"schemaVersion":6,"agents":[{"id":"a1","name":"A1","pluginId":"claude","updatedAt":"2026-10-01T00:00:00Z","updated_at":""}]}`,
		},
		{
			name:       "agents_conflicting_createdAt_and_created_at",
			agentsJSON: `{"schemaVersion":6,"agents":[{"id":"a1","name":"A1","pluginId":"claude","createdAt":"2026-10-01T00:00:00Z","created_at":"2026-10-02T00:00:00Z"}]}`,
		},
		{
			name:       "agents_conflicting_updatedAt_and_updated_at",
			agentsJSON: `{"schemaVersion":6,"agents":[{"id":"a1","name":"A1","pluginId":"claude","updatedAt":"2026-10-01T00:00:00Z","updated_at":"2026-10-02T00:00:00Z"}]}`,
		},
		{
			name:         "settings_empty_createdAt",
			settingsJSON: `{"theme":"dark","createdAt":""}`,
		},
		{
			name:         "settings_numeric_updated_at",
			settingsJSON: `{"theme":"dark","updated_at":1700000000000}`,
		},
		{
			name:         "settings_nested_empty_createdAt",
			settingsJSON: `{"schemaVersion":1,"settings":{"theme":"dark","createdAt":""}}`,
		},
		{
			name:         "settings_conflicting_createdAt_and_created_at",
			settingsJSON: `{"theme":"dark","createdAt":"2026-10-01T00:00:00Z","created_at":"2026-10-02T00:00:00Z"}`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			legDir := t.TempDir()
			legDB := filepath.Join(legDir, "gian.db")
			ldb, _ := sql.Open("sqlite3", legDB)
			_, err := ldb.Exec(`CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT, path TEXT, created_at TEXT, updated_at TEXT);`)
			if err != nil {
				t.Fatalf("seed: %v", err)
			}
			_ = ldb.Close()

			if tc.agentsJSON != "" {
				if err := os.WriteFile(filepath.Join(legDir, "agents.json"), []byte(tc.agentsJSON), 0o600); err != nil {
					t.Fatalf("write agents.json: %v", err)
				}
			}
			if tc.settingsJSON != "" {
				if err := os.WriteFile(filepath.Join(legDir, "settings.json"), []byte(tc.settingsJSON), 0o600); err != nil {
					t.Fatalf("write settings.json: %v", err)
				}
			}

			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			defer tdb.Close()

			rep, err := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: legDir})
			if !errors.Is(err, ErrInvalidLegacyData) {
				t.Fatalf("R2-13 %s expected ErrInvalidLegacyData, got err=%v rep=%+v", tc.name, err, rep)
			}
			if rep != nil && rep.Reconciliation.Verified {
				t.Fatalf("R2-13 %s must NOT report Verified=true", tc.name)
			}
		})
	}
}

// TestR6_01_MemorySentinelTargetNeverCreatesOrPersistsFilesInCwd reproduces Codex Round 6 R6-01:
//  1. sqlite.Open(Options{Path: ":memory:"}) rejects cleanly and creates zero files in cwd;
//  2. Even if a target DB handle points to a literal ":memory:" sentinel basename, Import
//     (both DryRun and real Import) with omitted TargetDataDir MUST NOT derive cwd or persist
//     connector credentials into cwd and MUST fail closed with ErrInvalidOptions.
func TestR6_01_MemorySentinelTargetNeverCreatesOrPersistsFilesInCwd(t *testing.T) {
	ctx := context.Background()
	origWD, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	tmpCwd := t.TempDir()
	if err := os.Chdir(tmpCwd); err != nil {
		t.Fatalf("chdir temp cwd: %v", err)
	}
	t.Cleanup(func() { _ = os.Chdir(origWD) })

	// 1. Direct sqlite.Open(":memory:") must fail and leave cwd completely untouched.
	if db, openErr := sqlite.Open(ctx, sqlite.Options{Path: ":memory:"}); openErr == nil {
		_ = db.Close()
		t.Fatalf("R6-01 sqlite.Open(:memory:) must fail")
	}
	if entries, err := os.ReadDir(tmpCwd); err != nil || len(entries) != 0 {
		t.Fatalf("R6-01 sqlite.Open(:memory:) left entries in cwd: entries=%d err=%v", len(entries), err)
	}

	// 2. Defensive importer guard: a target DB whose main file is named ":memory:" MUST NOT
	//    derive its directory as targetDataDir or copy connector credentials when TargetDataDir is omitted.
	legDir := t.TempDir()
	legDB := filepath.Join(legDir, "gian.db")
	ldb, err := sql.Open("sqlite3", legDB)
	if err != nil {
		t.Fatalf("open legacy: %v", err)
	}
	_, err = ldb.Exec(`
		CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT, created_at TEXT, updated_at TEXT);
		CREATE TABLE pa_connectors (
			id TEXT PRIMARY KEY, bot_id TEXT, name TEXT, description TEXT, wake INTEGER,
			token_hash TEXT, credential_version TEXT, revoked_at TEXT, created_at TEXT
		);
		INSERT INTO pa_bots VALUES ('bot-r601', 'BotR601', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
		INSERT INTO pa_connectors VALUES ('conn-r601', 'bot-r601', 'Hook', '', 1, 'hash-1', 'v1', NULL, '2026-10-01T00:00:00Z');
	`)
	if err != nil {
		t.Fatalf("seed legacy: %v", err)
	}
	_ = ldb.Close()
	srcConnDir := filepath.Join(legDir, "bots", "bot-r601", "connectors", "conn-r601")
	if err := os.MkdirAll(srcConnDir, 0o700); err != nil {
		t.Fatalf("mkdir src conn: %v", err)
	}
	if err := os.WriteFile(filepath.Join(srcConnDir, "v1"), []byte("Authorization: Bearer secret-r601\n"), 0o600); err != nil {
		t.Fatalf("write cred: %v", err)
	}

	sentinelDir := t.TempDir()
	tdb, cleanup := openRawV2DBAtPath(t, filepath.Join(sentinelDir, ":memory:"))
	defer cleanup()

	for _, dry := range []bool{true, false} {
		rep, impErr := Import(ctx, tdb, Options{
			LegacyDBPath:             legDB,
			LegacyDataDir:            legDir,
			CopyConnectorCredentials: true,
			DryRun:                   dry,
		})
		if !errors.Is(impErr, ErrInvalidOptions) {
			t.Fatalf("R6-01 dry=%v expected ErrInvalidOptions for :memory: target with omitted TargetDataDir, got err=%v rep=%+v", dry, impErr, rep)
		}
		if rep != nil && (rep.FilesCopied || rep.Reconciliation.Verified) {
			t.Fatalf("R6-01 dry=%v must NOT set FilesCopied/Verified=true; got %+v", dry, rep)
		}
	}
	if _, statErr := os.Stat(filepath.Join(sentinelDir, "bots")); !os.IsNotExist(statErr) {
		t.Fatalf("R6-01 importer must NOT persist any files next to :memory: target; stat=%v", statErr)
	}
	if entries, err := os.ReadDir(tmpCwd); err != nil || len(entries) != 0 {
		t.Fatalf("R6-01 importer must NOT persist any files in cwd; entries=%d err=%v", len(entries), err)
	}
}

// TestR6_02_EquivalentDestinationAliasesPreserveIdempotencyAndSendHelper reproduces Codex Round 6 R6-02:
// importing with an aliased destination path (e.g. /tmp/... or symlinked parent) and retrying with
// the canonical destination path (/private/tmp/... or real path) or omitted TargetDataDir MUST
// succeed idempotently with identical send helper bytes and Verified=true!
func TestR6_02_EquivalentDestinationAliasesPreserveIdempotencyAndSendHelper(t *testing.T) {
	ctx := context.Background()

	seedLegacyWithConnector := func(t *testing.T) (string, string) {
		t.Helper()
		legDir := t.TempDir()
		legDB := filepath.Join(legDir, "gian.db")
		ldb, err := sql.Open("sqlite3", legDB)
		if err != nil {
			t.Fatalf("open legacy: %v", err)
		}
		_, err = ldb.Exec(`
			CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT, created_at TEXT, updated_at TEXT);
			CREATE TABLE pa_connectors (
				id TEXT PRIMARY KEY, bot_id TEXT, name TEXT, description TEXT, wake INTEGER,
				token_hash TEXT, credential_version TEXT, revoked_at TEXT, created_at TEXT
			);
			INSERT INTO pa_bots VALUES ('bot-r602', 'BotR602', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
			INSERT INTO pa_connectors VALUES ('conn-r602', 'bot-r602', 'Hook', '', 1, 'hash-1', 'v1', NULL, '2026-10-01T00:00:00Z');
		`)
		if err != nil {
			t.Fatalf("seed legacy: %v", err)
		}
		_ = ldb.Close()
		srcConnDir := filepath.Join(legDir, "bots", "bot-r602", "connectors", "conn-r602")
		if err := os.MkdirAll(srcConnDir, 0o700); err != nil {
			t.Fatalf("mkdir src conn: %v", err)
		}
		if err := os.WriteFile(filepath.Join(srcConnDir, "v1"), []byte("Authorization: Bearer secret-r602\n"), 0o600); err != nil {
			t.Fatalf("write cred: %v", err)
		}
		return legDir, legDB
	}

	t.Run("symlink_parent_alias_and_omitted_target_dir", func(t *testing.T) {
		legDir, legDB := seedLegacyWithConnector(t)
		outer := t.TempDir()
		realDir := filepath.Join(outer, "real-dest")
		if err := os.MkdirAll(realDir, 0o700); err != nil {
			t.Fatalf("mkdir realDir: %v", err)
		}
		aliasDir := filepath.Join(outer, "alias-dest")
		if err := os.Symlink(realDir, aliasDir); err != nil {
			t.Fatalf("symlink aliasDir: %v", err)
		}

		tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(aliasDir, "gian-v2.db")})
		if err != nil {
			t.Fatalf("open target: %v", err)
		}
		defer tdb.Close()

		// 1. Initial import using aliased TargetDataDir.
		rep1, err := Import(ctx, tdb, Options{
			LegacyDBPath:             legDB,
			LegacyDataDir:            legDir,
			TargetDataDir:            aliasDir,
			CopyConnectorCredentials: true,
		})
		if err != nil || !rep1.FilesCopied || !rep1.Reconciliation.Verified {
			t.Fatalf("initial import via alias failed: err=%v rep=%+v", err, rep1)
		}
		sendPath := filepath.Join(realDir, "bots", "bot-r602", "connectors", "conn-r602", "send")
		send1, err := os.ReadFile(sendPath)
		if err != nil {
			t.Fatalf("read send helper: %v", err)
		}

		// 2. Retry using canonical realDir -> MUST succeed idempotently!
		canonReal, _ := canonicalDBPath(realDir)
		rep2, err := Import(ctx, tdb, Options{
			LegacyDBPath:             legDB,
			LegacyDataDir:            legDir,
			TargetDataDir:            canonReal,
			CopyConnectorCredentials: true,
		})
		if err != nil || !rep2.AlreadyImported || !rep2.Reconciliation.Verified {
			t.Fatalf("R6-02 retry via canonical path failed: err=%v rep=%+v", err, rep2)
		}

		// 3. Retry with omitted TargetDataDir -> MUST succeed idempotently!
		rep3, err := Import(ctx, tdb, Options{
			LegacyDBPath:             legDB,
			LegacyDataDir:            legDir,
			CopyConnectorCredentials: true,
		})
		if err != nil || !rep3.AlreadyImported || !rep3.Reconciliation.Verified {
			t.Fatalf("R6-02 retry with omitted TargetDataDir failed: err=%v rep=%+v", err, rep3)
		}
		send3, err := os.ReadFile(sendPath)
		if err != nil {
			t.Fatalf("re-read send helper: %v", err)
		}
		if string(send1) != string(send3) {
			t.Fatalf("R6-02 send helper changed across alias retries:\n---before---\n%s\n---after---\n%s", send1, send3)
		}
	})

	t.Run("nonexistent_leaf_under_tmp_alias", func(t *testing.T) {
		legDir, legDB := seedLegacyWithConnector(t)
		tmpBase, err := os.MkdirTemp("/tmp", "gian-r602-*")
		if err != nil {
			t.Fatalf("mkdirtemp /tmp: %v", err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(tmpBase) })

		aliasLeaf := filepath.Join(tmpBase, "fresh-leaf")
		canonBase, err := canonicalDBPath(tmpBase)
		if err != nil {
			t.Fatalf("canonicalize /tmp base: %v", err)
		}
		canonLeaf := filepath.Join(canonBase, "fresh-leaf")

		tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "gian-v2.db")})
		if err != nil {
			t.Fatalf("open target: %v", err)
		}
		defer tdb.Close()

		// Import using /tmp/.../fresh-leaf (not yet created), then retry with /private/tmp/.../fresh-leaf!
		rep1, err := Import(ctx, tdb, Options{
			LegacyDBPath:             legDB,
			LegacyDataDir:            legDir,
			TargetDataDir:            aliasLeaf,
			CopyConnectorCredentials: true,
		})
		if err != nil || !rep1.FilesCopied || !rep1.Reconciliation.Verified {
			t.Fatalf("R6-02 /tmp alias leaf import failed: err=%v rep=%+v", err, rep1)
		}
		rep2, err := Import(ctx, tdb, Options{
			LegacyDBPath:             legDB,
			LegacyDataDir:            legDir,
			TargetDataDir:            canonLeaf,
			CopyConnectorCredentials: true,
		})
		if err != nil || !rep2.AlreadyImported || !rep2.Reconciliation.Verified {
			t.Fatalf("R6-02 /private/tmp canonical leaf retry failed: err=%v rep=%+v", err, rep2)
		}
	})
}

// TestR6_03_EquivalentTimestampInstantsDoNotConflictInGroupMetadata reproduces Codex Round 6 R6-03:
// equivalent RFC3339 instants (e.g. 2026-10-01T00:00:00Z vs 2026-10-01T08:00:00+08:00) across
// pa_conversations and pa_group_rooms MUST NOT conflict and MUST retain the authoritative
// pa_conversations timestamp, while genuinely different instants (+1s) MUST still fail closed.
func TestR6_03_EquivalentTimestampInstantsDoNotConflictInGroupMetadata(t *testing.T) {
	ctx := context.Background()

	t.Run("equivalent_instants_succeed_and_retain_conversation_timestamp", func(t *testing.T) {
		legDir := t.TempDir()
		legDB := filepath.Join(legDir, "gian.db")
		ldb, err := sql.Open("sqlite3", legDB)
		if err != nil {
			t.Fatalf("open legacy: %v", err)
		}
		_, err = ldb.Exec(`
			CREATE TABLE pa_conversations (id TEXT PRIMARY KEY, kind TEXT, created_at TEXT, updated_at TEXT);
			CREATE TABLE pa_group_rooms (channel_id TEXT PRIMARY KEY, title TEXT, created_at TEXT, updated_at TEXT);
			INSERT INTO pa_conversations VALUES ('grp-tz', 'group', '2026-10-01T00:00:00Z', '2026-10-02T00:00:00Z');
			INSERT INTO pa_group_rooms VALUES ('grp-tz', 'TZ Room', '2026-10-01T08:00:00+08:00', '2026-10-02T08:00:00+08:00');
		`)
		if err != nil {
			t.Fatalf("seed legacy: %v", err)
		}
		_ = ldb.Close()

		tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "gian-v2.db")})
		if err != nil {
			t.Fatalf("open target: %v", err)
		}
		defer tdb.Close()

		rep, err := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: legDir})
		if err != nil || !rep.Reconciliation.Verified {
			t.Fatalf("R6-03 equivalent instants expected verified success, got err=%v rep=%+v", err, rep)
		}

		var name, createdAt, updatedAt string
		if err := tdb.Reader().QueryRowContext(ctx, `
			SELECT name, created_at, updated_at FROM im_conversations WHERE id = 'grp-tz'
		`).Scan(&name, &createdAt, &updatedAt); err != nil {
			t.Fatalf("query grp-tz: %v", err)
		}
		if name != "TZ Room" || createdAt != "2026-10-01T00:00:00Z" || updatedAt != "2026-10-02T00:00:00Z" {
			t.Fatalf("R6-03 unexpected imported metadata: name=%q createdAt=%q updatedAt=%q", name, createdAt, updatedAt)
		}

		// Forced reimport must also reconcile cleanly!
		repForce, err := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: legDir, Force: true})
		if err != nil || !repForce.Reconciliation.Verified {
			t.Fatalf("R6-03 forced reimport expected verified success, got err=%v rep=%+v", err, repForce)
		}
	})

	t.Run("distinct_instants_plus_1s_still_fail_closed", func(t *testing.T) {
		legDir := t.TempDir()
		legDB := filepath.Join(legDir, "gian.db")
		ldb, err := sql.Open("sqlite3", legDB)
		if err != nil {
			t.Fatalf("open legacy: %v", err)
		}
		_, err = ldb.Exec(`
			CREATE TABLE pa_conversations (id TEXT PRIMARY KEY, kind TEXT, created_at TEXT);
			CREATE TABLE pa_group_rooms (channel_id TEXT PRIMARY KEY, title TEXT, created_at TEXT);
			INSERT INTO pa_conversations VALUES ('grp-diff', 'group', '2026-10-01T00:00:00Z');
			INSERT INTO pa_group_rooms VALUES ('grp-diff', 'Diff Room', '2026-10-01T08:00:01+08:00');
		`)
		if err != nil {
			t.Fatalf("seed legacy: %v", err)
		}
		_ = ldb.Close()

		tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "gian-v2.db")})
		if err != nil {
			t.Fatalf("open target: %v", err)
		}
		defer tdb.Close()

		rep, err := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: legDir})
		if !errors.Is(err, ErrReconciliationFailed) {
			t.Fatalf("R6-03 genuinely different instants expected ErrReconciliationFailed, got err=%v rep=%+v", err, rep)
		}
		if rep != nil && (rep.Reconciliation.DBVerified || rep.Reconciliation.Verified) {
			t.Fatalf("R6-03 mismatch must NOT set DBVerified/Verified=true; got %+v", rep)
		}
	})
}

// openRawV2DBAtPath creates a real file-backed 0.8.0 v2 SQLite database at dbPath (even when
// filepath.Base(dbPath) == ":memory:") and wraps a raw database/sql handle into *sqlite.DB to
// test importer isolation independently of sqlite.Open's upfront path guard.
func openRawV2DBAtPath(t *testing.T, dbPath string) (*sqlite.DB, func()) {
	t.Helper()
	ctx := context.Background()
	seedDir := t.TempDir()
	seedPath := filepath.Join(seedDir, "seed-v2.db")
	seedDB, err := sqlite.Open(ctx, sqlite.Options{Path: seedPath})
	if err != nil {
		t.Fatalf("open seed v2 db: %v", err)
	}
	if err := seedDB.Checkpoint(ctx); err != nil {
		_ = seedDB.Close()
		t.Fatalf("checkpoint seed db: %v", err)
	}
	if err := seedDB.Close(); err != nil {
		t.Fatalf("close seed db: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o700); err != nil {
		t.Fatalf("mkdir dbPath parent: %v", err)
	}
	rawBytes, err := os.ReadFile(seedPath)
	if err != nil {
		t.Fatalf("read seed db: %v", err)
	}
	if err := os.WriteFile(dbPath, rawBytes, 0o600); err != nil {
		t.Fatalf("write raw v2 db %s: %v", dbPath, err)
	}
	rawHandle, err := sql.Open("sqlite3", dbPath)
	if err != nil {
		t.Fatalf("raw sql.Open(%s): %v", dbPath, err)
	}
	rawHandle.SetMaxOpenConns(1)
	rawHandle.SetMaxIdleConns(1)
	wrapped, err := sqlite.NewFromHandles(ctx, rawHandle, rawHandle, dbPath)
	if err != nil {
		_ = rawHandle.Close()
		t.Fatalf("NewFromHandles(%s): %v", dbPath, err)
	}
	return wrapped, func() { _ = rawHandle.Close() }
}

// openTrueInMemoryV2DB opens a genuine SQLite in-memory database (where PRAGMA database_list
// reports file == "") initialized with the full 0.8.0 v2 schema and ownership marker.
func openTrueInMemoryV2DB(t *testing.T) (*sqlite.DB, func()) {
	t.Helper()
	ctx := context.Background()
	seedPath := filepath.Join(t.TempDir(), "seed-schema.db")
	seedDB, err := sqlite.Open(ctx, sqlite.Options{Path: seedPath})
	if err != nil {
		t.Fatalf("open seed schema db: %v", err)
	}
	rows, err := seedDB.Reader().QueryContext(ctx, `
		SELECT sql FROM sqlite_master
		WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'search_fts_%'
		ORDER BY CASE type WHEN 'table' THEN 1 WHEN 'index' THEN 2 WHEN 'trigger' THEN 3 WHEN 'view' THEN 4 ELSE 5 END, rowid ASC
	`)
	if err != nil {
		_ = seedDB.Close()
		t.Fatalf("query seed ddl: %v", err)
	}
	var ddls []string
	for rows.Next() {
		var stmt string
		if err := rows.Scan(&stmt); err != nil {
			_ = rows.Close()
			_ = seedDB.Close()
			t.Fatalf("scan ddl: %v", err)
		}
		ddls = append(ddls, stmt)
	}
	_ = rows.Close()
	_ = seedDB.Close()

	memHandle, err := sql.Open("sqlite3", ":memory:")
	if err != nil {
		t.Fatalf("open true :memory: db: %v", err)
	}
	memHandle.SetMaxOpenConns(1)
	memHandle.SetMaxIdleConns(1)
	for _, stmt := range ddls {
		if _, err := memHandle.ExecContext(ctx, stmt); err != nil {
			_ = memHandle.Close()
			t.Fatalf("apply ddl to :memory: db (%s): %v", stmt, err)
		}
	}
	if _, err := memHandle.ExecContext(ctx, `INSERT OR REPLACE INTO host_schema_meta (key, value) VALUES ('schema_family', ?)`, sqlite.SchemaFamilyValue); err != nil {
		_ = memHandle.Close()
		t.Fatalf("seed schema_family in :memory: db: %v", err)
	}
	wrapped, err := sqlite.NewFromHandles(ctx, memHandle, memHandle, "")
	if err != nil {
		_ = memHandle.Close()
		t.Fatalf("NewFromHandles(:memory:): %v", err)
	}
	return wrapped, func() { _ = memHandle.Close() }
}

// TestR7_01_SameFileMemoryBasenameRejectedAndInMemoryRefusesOmittedTarget reproduces Codex Round 7 R7-01:
//  1. A real file-backed v2 DB whose physical basename is ":memory:" passed as its own LegacyDBPath
//     MUST fail closed with CheckDistinctDatabasePaths for BOTH DryRun=true and DryRun=false,
//     leaving zero rows mutated and main DB SHA-256 unchanged!
//  2. A genuine SQLite in-memory DB (PRAGMA database_list file == "") with omitted TargetDataDir
//     MUST fail closed for BOTH DryRun=true and DryRun=false with zero files written to cwd!
func TestR7_01_SameFileMemoryBasenameRejectedAndInMemoryRefusesOmittedTarget(t *testing.T) {
	ctx := context.Background()

	t.Run("same_file_memory_basename_rejected_zero_mutation", func(t *testing.T) {
		dir := t.TempDir()
		memNamedPath := filepath.Join(dir, ":memory:")
		tdb, cleanup := openRawV2DBAtPath(t, memNamedPath)
		defer cleanup()

		var beforeConfigCount int
		if err := tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM config`).Scan(&beforeConfigCount); err != nil {
			t.Fatalf("count config before: %v", err)
		}
		beforeSHA, err := FileSHA256(memNamedPath)
		if err != nil {
			t.Fatalf("sha before: %v", err)
		}

		for _, dry := range []bool{true, false} {
			rep, impErr := Import(ctx, tdb, Options{
				LegacyDBPath: memNamedPath,
				DryRun:       dry,
			})
			if !errors.Is(impErr, ErrInvalidOptions) || !strings.Contains(impErr.Error(), "must not point to the active 0.8.0 target database") {
				t.Fatalf("R7-01 dry=%v expected distinct-path ErrInvalidOptions, got err=%v rep=%+v", dry, impErr, rep)
			}
			if rep != nil && (rep.Reconciliation.Verified || rep.DBImported) {
				t.Fatalf("R7-01 dry=%v must NOT set Verified/DBImported; got %+v", dry, rep)
			}
		}

		var afterConfigCount int
		if err := tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM config`).Scan(&afterConfigCount); err != nil {
			t.Fatalf("count config after: %v", err)
		}
		if afterConfigCount != beforeConfigCount {
			t.Fatalf("R7-01 same-file import mutated source DB config rows: before=%d after=%d", beforeConfigCount, afterConfigCount)
		}
		afterSHA, err := FileSHA256(memNamedPath)
		if err != nil {
			t.Fatalf("sha after: %v", err)
		}
		if afterSHA != beforeSHA {
			t.Fatalf("R7-01 same-file import mutated source DB bytes: before=%s after=%s", beforeSHA, afterSHA)
		}
	})

	t.Run("genuine_in_memory_db_refuses_omitted_target_dir", func(t *testing.T) {
		origWD, err := os.Getwd()
		if err != nil {
			t.Fatalf("getwd: %v", err)
		}
		tmpCwd := t.TempDir()
		if err := os.Chdir(tmpCwd); err != nil {
			t.Fatalf("chdir temp cwd: %v", err)
		}
		t.Cleanup(func() { _ = os.Chdir(origWD) })

		legDir := t.TempDir()
		legDB := filepath.Join(legDir, "gian.db")
		ldb, err := sql.Open("sqlite3", legDB)
		if err != nil {
			t.Fatalf("open legacy: %v", err)
		}
		_, err = ldb.Exec(`
			CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT, created_at TEXT, updated_at TEXT);
			CREATE TABLE pa_connectors (
				id TEXT PRIMARY KEY, bot_id TEXT, name TEXT, description TEXT, wake INTEGER,
				token_hash TEXT, credential_version TEXT, revoked_at TEXT, created_at TEXT
			);
			INSERT INTO pa_bots VALUES ('bot-mem', 'BotMem', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
			INSERT INTO pa_connectors VALUES ('conn-mem', 'bot-mem', 'Hook', '', 1, 'hash-1', 'v1', NULL, '2026-10-01T00:00:00Z');
		`)
		if err != nil {
			t.Fatalf("seed legacy: %v", err)
		}
		_ = ldb.Close()
		srcConnDir := filepath.Join(legDir, "bots", "bot-mem", "connectors", "conn-mem")
		if err := os.MkdirAll(srcConnDir, 0o700); err != nil {
			t.Fatalf("mkdir src conn: %v", err)
		}
		if err := os.WriteFile(filepath.Join(srcConnDir, "v1"), []byte("Authorization: Bearer secret-mem\n"), 0o600); err != nil {
			t.Fatalf("write cred: %v", err)
		}

		memDB, cleanup := openTrueInMemoryV2DB(t)
		defer cleanup()

		// Confirm PRAGMA database_list genuinely reports file == "" for this in-memory handle.
		var seq int
		var name, file string
		if err := memDB.Reader().QueryRowContext(ctx, `PRAGMA database_list;`).Scan(&seq, &name, &file); err != nil {
			t.Fatalf("pragma database_list: %v", err)
		}
		if file != "" {
			t.Fatalf("expected empty main filename for true :memory: DB, got %q", file)
		}

		for _, dry := range []bool{true, false} {
			rep, impErr := Import(ctx, memDB, Options{
				LegacyDBPath:             legDB,
				LegacyDataDir:            legDir,
				CopyConnectorCredentials: true,
				DryRun:                   dry,
			})
			if !errors.Is(impErr, ErrInvalidOptions) {
				t.Fatalf("R7-01 true :memory: dry=%v expected ErrInvalidOptions, got err=%v rep=%+v", dry, impErr, rep)
			}
			if rep != nil && (rep.FilesCopied || rep.Reconciliation.Verified) {
				t.Fatalf("R7-01 true :memory: dry=%v must NOT set FilesCopied/Verified; got %+v", dry, rep)
			}
		}
		if entries, err := os.ReadDir(tmpCwd); err != nil || len(entries) != 0 {
			t.Fatalf("R7-01 true :memory: import must NOT create any files in cwd; entries=%d err=%v", len(entries), err)
		}
	})
}

// TestR7_02_ImporterRejectsCompleteMemoryURIAndPathMatrixBeforeFilesystemTouch reproduces Codex Round 7 R7-02:
// every memory URI (percent-encoded, repeated/mixed-case mode params) and :memory: basename path
// MUST be rejected by BOTH sqlite.Open and importer.Import with zero files or directories created!
func TestR7_02_ImporterRejectsCompleteMemoryURIAndPathMatrixBeforeFilesystemTouch(t *testing.T) {
	ctx := context.Background()
	origWD, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	tmpCwd := t.TempDir()
	if err := os.Chdir(tmpCwd); err != nil {
		t.Fatalf("chdir temp cwd: %v", err)
	}
	t.Cleanup(func() { _ = os.Chdir(origWD) })

	targetDir := t.TempDir()
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open valid target: %v", err)
	}
	defer tdb.Close()

	matrix := []string{
		"file:%3Amemory%3A?cache=shared",
		"file:%3amemory%3a",
		"file:foo?mode=rw&mode=memory",
		"file:foo?mode=memory&mode=rw",
		"file:foo?MODE=memory",
		"file:foo?MoDe=MEMORY",
		"./:memory:",
		"sub/:memory:",
		":memory:",
		"  :MEMORY:  ",
	}

	for _, raw := range matrix {
		if db, openErr := sqlite.Open(ctx, sqlite.Options{Path: raw}); openErr == nil {
			_ = db.Close()
			t.Fatalf("R7-02 sqlite.Open(%q) must fail", raw)
		}
		for _, dry := range []bool{true, false} {
			rep, impErr := Import(ctx, tdb, Options{
				LegacyDBPath:             raw,
				CopyConnectorCredentials: true,
				DryRun:                   dry,
			})
			if !errors.Is(impErr, ErrInvalidOptions) {
				t.Fatalf("R7-02 Import(LegacyDBPath=%q, dry=%v) expected ErrInvalidOptions, got err=%v rep=%+v", raw, dry, impErr, rep)
			}
			if rep != nil && (rep.Reconciliation.Verified || rep.FilesCopied) {
				t.Fatalf("R7-02 Import(%q, dry=%v) must NOT report Verified/FilesCopied; got %+v", raw, dry, rep)
			}
		}
	}

	entries, err := os.ReadDir(tmpCwd)
	if err != nil {
		t.Fatalf("readdir temp cwd: %v", err)
	}
	if len(entries) != 0 {
		names := make([]string, 0, len(entries))
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Fatalf("R7-02 matrix MUST NOT create any files or directories in cwd; found %v", names)
	}
}

// TestR8_01_TrailingSpacePhysicalDBMatchedAcrossSymlinkAndWhitespaceRejected reproduces Codex Round 8 R8-01:
//  1. An already-open physical v2 DB named "physical.db " (trailing space) MUST be matched when
//     a symlink pointing to that exact file is passed as LegacyDBPath (both DryRun and real Import
//     fail closed with distinct-path error, 0 rows mutated, SHA-256 unchanged).
//  2. Passing LegacyDBPath with trailing whitespace ("input.db ") when sibling "input.db" exists
//     MUST fail closed with ErrInvalidOptions instead of silently importing sibling "input.db"!
func TestR8_01_TrailingSpacePhysicalDBMatchedAcrossSymlinkAndWhitespaceRejected(t *testing.T) {
	ctx := context.Background()

	t.Run("trailing_space_physical_db_matched_via_symlink", func(t *testing.T) {
		dir := t.TempDir()
		physPath := filepath.Join(dir, "physical.db ")
		tdb, cleanup := openRawV2DBAtPath(t, physPath)
		defer cleanup()

		symPath := filepath.Join(dir, "link.db")
		if err := os.Symlink(physPath, symPath); err != nil {
			t.Fatalf("symlink to trailing-space db: %v", err)
		}

		var beforeCount int
		if err := tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.config`).Scan(&beforeCount); err != nil {
			t.Fatalf("count config before: %v", err)
		}
		beforeSHA, err := FileSHA256(physPath)
		if err != nil {
			t.Fatalf("sha before: %v", err)
		}

		for _, dry := range []bool{true, false} {
			rep, impErr := Import(ctx, tdb, Options{
				LegacyDBPath: symPath,
				DryRun:       dry,
			})
			if !errors.Is(impErr, ErrInvalidOptions) || !strings.Contains(impErr.Error(), "must not point to the active 0.8.0 target database") {
				t.Fatalf("R8-01 dry=%v expected distinct-path ErrInvalidOptions, got err=%v rep=%+v", dry, impErr, rep)
			}
			if rep != nil && (rep.Reconciliation.Verified || rep.DBImported) {
				t.Fatalf("R8-01 dry=%v must NOT report Verified/DBImported; got %+v", dry, rep)
			}
		}

		var afterCount int
		if err := tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.config`).Scan(&afterCount); err != nil {
			t.Fatalf("count config after: %v", err)
		}
		if afterCount != beforeCount {
			t.Fatalf("R8-01 mutated source DB config rows: before=%d after=%d", beforeCount, afterCount)
		}
		afterSHA, err := FileSHA256(physPath)
		if err != nil {
			t.Fatalf("sha after: %v", err)
		}
		if afterSHA != beforeSHA {
			t.Fatalf("R8-01 mutated source DB bytes: before=%s after=%s", beforeSHA, afterSHA)
		}
	})

	t.Run("trailing_space_legacy_arg_never_imports_sibling", func(t *testing.T) {
		legDir := t.TempDir()
		siblingPath := filepath.Join(legDir, "input.db")
		ldb, err := sql.Open("sqlite3", siblingPath)
		if err != nil {
			t.Fatalf("open sibling: %v", err)
		}
		_, err = ldb.Exec(`
			CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT);
			INSERT INTO config VALUES ('sibling_key', 'should_not_import');
		`)
		if err != nil {
			t.Fatalf("seed sibling: %v", err)
		}
		_ = ldb.Close()

		tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "gian-v2.db")})
		if err != nil {
			t.Fatalf("open target: %v", err)
		}
		defer tdb.Close()

		for _, dry := range []bool{true, false} {
			rep, impErr := Import(ctx, tdb, Options{
				LegacyDBPath: siblingPath + " ",
				DryRun:       dry,
			})
			if !errors.Is(impErr, ErrInvalidOptions) {
				t.Fatalf("R8-01 dry=%v trailing-space LegacyDBPath expected ErrInvalidOptions, got err=%v rep=%+v", dry, impErr, rep)
			}
			if rep != nil && (rep.Reconciliation.Verified || rep.DBImported) {
				t.Fatalf("R8-01 dry=%v must NOT report Verified/DBImported; got %+v", dry, rep)
			}
		}
		if _, found, _ := tdb.Settings().GetRaw(ctx, "sibling_key"); found {
			t.Fatalf("R8-01 trailing-space LegacyDBPath silently imported sibling input.db!")
		}
	})
}

// TestR8_02_MismatchedReaderWriterRejectedWithoutMutatingSource reproduces Codex Round 8 R8-02:
// mismatched writer (source DB A) and reader (owned DB B) handles MUST be rejected without mutating A.
func TestR8_02_MismatchedReaderWriterRejectedWithoutMutatingSource(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	pathA := filepath.Join(dir, "source-a.db")
	pathB := filepath.Join(dir, "owned-b.db")

	dbA, cleanupA := openRawV2DBAtPath(t, pathA)
	defer cleanupA()
	dbB, cleanupB := openRawV2DBAtPath(t, pathB)
	defer cleanupB()

	beforeSHA, err := FileSHA256(pathA)
	if err != nil {
		t.Fatalf("sha A before: %v", err)
	}
	if _, err := sqlite.NewFromHandles(ctx, dbA.Writer(), dbB.Reader(), pathB); err == nil {
		t.Fatalf("R8-02 expected sqlite.NewFromHandles(writer=A, reader=B) to fail")
	}
	afterSHA, err := FileSHA256(pathA)
	if err != nil {
		t.Fatalf("sha A after: %v", err)
	}
	if afterSHA != beforeSHA {
		t.Fatalf("R8-02 source DB A mutated: %s -> %s", beforeSHA, afterSHA)
	}
}

// TestR8_03_AttachedDatabaseAndMissingMainRejected reproduces Codex Round 8 R8-03:
//  1. An empty unowned main DB with the owned source DB attached as "aux" MUST NOT satisfy
//     ownership checks or allow writes to aux (both DryRun and real Import fail closed, 0 rows
//     mutated in source, SHA-256 unchanged).
//  2. Missing "main" entry in PRAGMA database_list fails closed with ErrInvalidOptions.
func TestR8_03_AttachedDatabaseAndMissingMainRejected(t *testing.T) {
	ctx := context.Background()

	t.Run("attached_aux_db_cannot_satisfy_ownership_or_receive_writes", func(t *testing.T) {
		dir := t.TempDir()
		srcPath := filepath.Join(dir, "source.db")
		// Seed a real owned v2 DB as source so attaching it as aux would satisfy an unqualified
		// host_schema_meta lookup if R8-03 were unfixed!
		seedSrc, cleanupSrc := openRawV2DBAtPath(t, srcPath)
		cleanupSrc()
		_ = seedSrc

		beforeSHA, err := FileSHA256(srcPath)
		if err != nil {
			t.Fatalf("sha source before: %v", err)
		}

		// Create an EMPTY UNOWNED main DB and wrap it via NewFromHandles, then ATTACH source as aux!
		emptyMainPath := filepath.Join(dir, "empty-main.db")
		rawMain, err := sql.Open("sqlite3", emptyMainPath)
		if err != nil {
			t.Fatalf("open empty main: %v", err)
		}
		defer rawMain.Close()
		rawMain.SetMaxOpenConns(1)
		rawMain.SetMaxIdleConns(1)

		wrapped, err := sqlite.NewFromHandles(ctx, rawMain, rawMain, emptyMainPath)
		if err != nil {
			t.Fatalf("NewFromHandles empty main: %v", err)
		}
		if _, err := wrapped.Writer().ExecContext(ctx, `ATTACH DATABASE ? AS aux`, srcPath); err != nil {
			t.Fatalf("attach source as aux: %v", err)
		}

		for _, dry := range []bool{true, false} {
			rep, impErr := Import(ctx, wrapped, Options{
				LegacyDBPath: srcPath,
				DryRun:       dry,
			})
			if !errors.Is(impErr, ErrInvalidOptions) {
				t.Fatalf("R8-03 dry=%v attached aux expected ErrInvalidOptions, got err=%v rep=%+v", dry, impErr, rep)
			}
			if rep != nil && (rep.Reconciliation.Verified || rep.DBImported) {
				t.Fatalf("R8-03 dry=%v must NOT report Verified/DBImported; got %+v", dry, rep)
			}
		}

		if _, err := wrapped.Writer().ExecContext(ctx, `DETACH DATABASE aux`); err != nil {
			t.Fatalf("detach aux: %v", err)
		}
		afterSHA, err := FileSHA256(srcPath)
		if err != nil {
			t.Fatalf("sha source after: %v", err)
		}
		if afterSHA != beforeSHA {
			t.Fatalf("R8-03 attached aux source DB was mutated! %s -> %s", beforeSHA, afterSHA)
		}
	})

	t.Run("missing_main_entry_fails_closed", func(t *testing.T) {
		// Execute inspectTargetDBList against a synthetic query returning 0 rows (no "main" entry).
		mem, err := sql.Open("sqlite3", ":memory:")
		if err != nil {
			t.Fatalf("open mem: %v", err)
		}
		defer mem.Close()
		emptyQ := &overrideDatabaseListQuerier{db: mem, queryOverride: `SELECT 0, 'temp', '' WHERE 0`}
		if _, err := inspectTargetDBList(ctx, emptyQ, "writer"); !errors.Is(err, ErrInvalidOptions) {
			t.Fatalf("R8-03 missing main entry expected ErrInvalidOptions, got %v", err)
		}
	})
}

type overrideDatabaseListQuerier struct {
	db            *sql.DB
	queryOverride string
}

func (o *overrideDatabaseListQuerier) QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	return o.db.QueryContext(ctx, o.queryOverride)
}

func (o *overrideDatabaseListQuerier) QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row {
	return o.db.QueryRowContext(ctx, query, args...)
}

// TestR8_04_RelativeFileURIsAndMalformedPercentParentRejectedNoCwdWrites reproduces Codex Round 8 R8-04:
// relative file: spellings (./file::memory:, ./file:%3Amemory%3A?cache=shared) and malformed percent
// escapes in ancestor dirs (/tmp/bad%ZZ/%3Amemory%3A) MUST be rejected by BOTH sqlite.Open and
// importer.Import with zero files/dirs created and zero connector credentials copied into cwd!
func TestR8_04_RelativeFileURIsAndMalformedPercentParentRejectedNoCwdWrites(t *testing.T) {
	ctx := context.Background()
	origWD, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	tmpCwd := t.TempDir()
	if err := os.Chdir(tmpCwd); err != nil {
		t.Fatalf("chdir temp cwd: %v", err)
	}
	t.Cleanup(func() { _ = os.Chdir(origWD) })

	targetDir := t.TempDir()
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	matrix := []string{
		"./file::memory:",
		"./file:%3Amemory%3A?cache=shared",
		"sub/./file::memory:",
		"bad%ZZ/%3Amemory%3A",
		"/tmp/bad%ZZ/%3Amemory%3A",
		"/tmp/bad%ZZ/:memory:",
		"/tmp/bad%ZZ/%3Amemory%3A?cache=shared",
	}

	for _, raw := range matrix {
		if db, openErr := sqlite.Open(ctx, sqlite.Options{Path: raw}); openErr == nil {
			_ = db.Close()
			t.Fatalf("R8-04 sqlite.Open(%q) must fail", raw)
		}
		for _, dry := range []bool{true, false} {
			rep, impErr := Import(ctx, tdb, Options{
				LegacyDBPath:             raw,
				CopyConnectorCredentials: true,
				DryRun:                   dry,
			})
			if !errors.Is(impErr, ErrInvalidOptions) {
				t.Fatalf("R8-04 Import(%q, dry=%v) expected ErrInvalidOptions, got err=%v rep=%+v", raw, dry, impErr, rep)
			}
			if rep != nil && (rep.Reconciliation.Verified || rep.FilesCopied) {
				t.Fatalf("R8-04 Import(%q, dry=%v) must NOT report Verified/FilesCopied; got %+v", raw, dry, rep)
			}
		}
	}

	entries, err := os.ReadDir(tmpCwd)
	if err != nil {
		t.Fatalf("readdir temp cwd: %v", err)
	}
	if len(entries) != 0 {
		names := make([]string, 0, len(entries))
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Fatalf("R8-04 matrix MUST NOT create any files/dirs in cwd; found %v", names)
	}
}

// TestR9_02_TempConfigCannotShadowOrForgeCompletionMarkers reproduces Codex Round 9 R9-02:
//  1. With temp.config present on the target connection, real import writes completion markers
//     strictly to main.config (zero rows in temp.config) and subsequent retry returns AlreadyImported=true!
//  2. Replaying forged/pre-populated markers via temp.config against an empty main DB MUST NOT
//     return AlreadyImported=true; real import must actually import the legacy bot into main.pa_bots!
func TestR9_02_TempConfigCannotShadowOrForgeCompletionMarkers(t *testing.T) {
	ctx := context.Background()

	seedLegacyBot := func(t *testing.T) (string, string) {
		t.Helper()
		legDir := t.TempDir()
		legDB := filepath.Join(legDir, "gian.db")
		ldb, err := sql.Open("sqlite3", legDB)
		if err != nil {
			t.Fatalf("open legacy: %v", err)
		}
		_, err = ldb.Exec(`
			CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT, created_at TEXT, updated_at TEXT);
			INSERT INTO pa_bots VALUES ('bot-r902', 'BotR902', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
		`)
		if err != nil {
			t.Fatalf("seed legacy: %v", err)
		}
		_ = ldb.Close()
		return legDir, legDB
	}

	t.Run("temp_config_does_not_capture_markers_and_retry_succeeds", func(t *testing.T) {
		legDir, legDB := seedLegacyBot(t)
		targetDir := t.TempDir()
		tdb, cleanup := openRawV2DBAtPath(t, filepath.Join(targetDir, "gian-v2.db"))
		defer cleanup()

		// Create shadowing temp.config on the exact single writer connection!
		if _, err := tdb.Writer().ExecContext(ctx, `
			CREATE TEMP TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')))
		`); err != nil {
			t.Fatalf("create temp.config: %v", err)
		}

		rep1, err := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: legDir, TargetDataDir: targetDir})
		if err != nil || !rep1.Reconciliation.Verified {
			t.Fatalf("R9-02 import with temp.config failed: err=%v rep=%+v", err, rep1)
		}

		var mainMarkers, tempMarkers int
		if err := tdb.Writer().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.config WHERE key LIKE 'import.legacy_07x.complete.%'`).Scan(&mainMarkers); err != nil {
			t.Fatalf("count main.config markers: %v", err)
		}
		if err := tdb.Writer().QueryRowContext(ctx, `SELECT COUNT(*) FROM temp.config`).Scan(&tempMarkers); err != nil {
			t.Fatalf("count temp.config rows: %v", err)
		}
		if mainMarkers != 1 || tempMarkers != 0 {
			t.Fatalf("R9-02 markers leaked to temp.config! mainMarkers=%d tempMarkers=%d", mainMarkers, tempMarkers)
		}

		// Retry MUST succeed cleanly using main.config!
		rep2, err := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: legDir, TargetDataDir: targetDir})
		if err != nil || !rep2.AlreadyImported || !rep2.Reconciliation.Verified {
			t.Fatalf("R9-02 retry with temp.config expected AlreadyImported=true Verified=true, got err=%v rep=%+v", err, rep2)
		}
	})

	t.Run("replayed_markers_in_temp_config_cannot_forge_already_imported", func(t *testing.T) {
		legDir, legDB := seedLegacyBot(t)

		// First run a clean import into refDB to obtain real, valid completion & pending markers.
		targetDir := t.TempDir()
		refDB, cleanupRef := openRawV2DBAtPath(t, filepath.Join(targetDir, "ref-v2.db"))
		defer cleanupRef()
		if _, err := Import(ctx, refDB, Options{LegacyDBPath: legDB, LegacyDataDir: legDir, TargetDataDir: targetDir}); err != nil {
			t.Fatalf("ref import: %v", err)
		}
		rows, err := refDB.Reader().QueryContext(ctx, `SELECT key, value FROM main.config WHERE key LIKE 'import.legacy_07x.%'`)
		if err != nil {
			t.Fatalf("read ref markers: %v", err)
		}
		type kv struct{ k, v string }
		var markers []kv
		for rows.Next() {
			var item kv
			if err := rows.Scan(&item.k, &item.v); err != nil {
				t.Fatalf("scan ref marker: %v", err)
			}
			markers = append(markers, item)
		}
		_ = rows.Close()

		// Now open a brand-new EMPTY main DB, inject all markers into temp.config ONLY!
		emptyDB, cleanupEmpty := openRawV2DBAtPath(t, filepath.Join(targetDir, "empty-v2.db"))
		defer cleanupEmpty()
		if _, err := emptyDB.Writer().ExecContext(ctx, `
			CREATE TEMP TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')))
		`); err != nil {
			t.Fatalf("create temp.config on emptyDB: %v", err)
		}
		for _, m := range markers {
			if _, err := emptyDB.Writer().ExecContext(ctx, `INSERT INTO temp.config (key, value) VALUES (?, ?)`, m.k, m.v); err != nil {
				t.Fatalf("seed temp.config marker %s: %v", m.k, err)
			}
		}

		rep, err := Import(ctx, emptyDB, Options{LegacyDBPath: legDB, LegacyDataDir: legDir, TargetDataDir: targetDir})
		if err != nil {
			t.Fatalf("R9-02 import against empty main with forged temp.config failed: %v", err)
		}
		if rep.AlreadyImported {
			t.Fatalf("R9-02 forged temp.config markers MUST NOT produce AlreadyImported=true! rep=%+v", rep)
		}
		var botCount int
		if err := emptyDB.Writer().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.pa_bots WHERE id = 'bot-r902'`).Scan(&botCount); err != nil {
			t.Fatalf("count main.pa_bots: %v", err)
		}
		if botCount != 1 {
			t.Fatalf("R9-02 expected bot-r902 imported into main.pa_bots, got count=%d", botCount)
		}
	})
}

// TestR9_03_PinnedWriterConnKeepsDataAndMarkersAtomicAndRejectsSplitPools reproduces Codex Round 9 R9-03:
//  1. A pinned writer *sql.Conn keeps verification, DB import, and completion markers on the exact same
//     connection for single-conn :memory: DBs;
//  2. Raising MaxOpenConns > 1 on an in-memory pool OR attaching an aux DB on a second idle pooled
//     connection after construction is rejected by Import!
func TestR9_03_PinnedWriterConnKeepsDataAndMarkersAtomicAndRejectsSplitPools(t *testing.T) {
	ctx := context.Background()

	seedLegacy := func(t *testing.T) (string, string) {
		t.Helper()
		legDir := t.TempDir()
		legDB := filepath.Join(legDir, "gian.db")
		ldb, _ := sql.Open("sqlite3", legDB)
		_, err := ldb.Exec(`
			CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT, created_at TEXT, updated_at TEXT);
			INSERT INTO pa_bots VALUES ('bot-r903', 'BotR903', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
		`)
		if err != nil {
			t.Fatalf("seed legacy: %v", err)
		}
		_ = ldb.Close()
		return legDir, legDB
	}

	t.Run("single_conn_in_memory_import_pins_data_and_markers_on_same_conn", func(t *testing.T) {
		legDir, legDB := seedLegacy(t)
		memDB, cleanup := openTrueInMemoryV2DB(t)
		defer cleanup()

		rep, err := Import(ctx, memDB, Options{LegacyDBPath: legDB, LegacyDataDir: legDir})
		if err != nil || !rep.Reconciliation.Verified {
			t.Fatalf("single-conn in-memory import failed: err=%v rep=%+v", err, rep)
		}
		var bots, markers int
		if err := memDB.Writer().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.pa_bots WHERE id = 'bot-r903'`).Scan(&bots); err != nil {
			t.Fatalf("count bots: %v", err)
		}
		if err := memDB.Writer().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.config WHERE key LIKE 'import.legacy_07x.complete.%'`).Scan(&markers); err != nil {
			t.Fatalf("count markers: %v", err)
		}
		if bots != 1 || markers != 1 {
			t.Fatalf("R9-03 expected bot=1 & marker=1 on same pinned conn; got bots=%d markers=%d", bots, markers)
		}
	})

	t.Run("multi_conn_in_memory_pool_rejected_by_importer", func(t *testing.T) {
		legDir, legDB := seedLegacy(t)
		memDB, cleanup := openTrueInMemoryV2DB(t)
		defer cleanup()
		// Raise MaxOpenConns to 2 after construction so a second private :memory: conn could spawn!
		memDB.Writer().SetMaxOpenConns(2)

		rep, err := Import(ctx, memDB, Options{LegacyDBPath: legDB, LegacyDataDir: legDir})
		if !errors.Is(err, ErrInvalidOptions) {
			t.Fatalf("R9-03 multi-conn :memory: pool expected ErrInvalidOptions, got err=%v rep=%+v", err, rep)
		}
	})

	t.Run("second_pooled_conn_attach_rejected_by_importer", func(t *testing.T) {
		legDir, legDB := seedLegacy(t)
		dir := t.TempDir()
		mainPath := filepath.Join(dir, "pool-main.db")
		tdb, cleanup := openRawV2DBAtPath(t, mainPath)
		defer cleanup()
		// Expand pool and attach an aux DB on a second idle pooled connection!
		tdb.Writer().SetMaxOpenConns(4)
		tdb.Writer().SetMaxIdleConns(4)
		c1, err := tdb.Writer().Conn(ctx)
		if err != nil {
			t.Fatalf("acquire c1: %v", err)
		}
		c2, err := tdb.Writer().Conn(ctx)
		if err != nil {
			_ = c1.Close()
			t.Fatalf("acquire c2: %v", err)
		}
		if _, err := c2.ExecContext(ctx, `ATTACH DATABASE ? AS aux`, legDB); err != nil {
			_ = c1.Close()
			_ = c2.Close()
			t.Fatalf("attach aux on c2: %v", err)
		}
		_ = c1.Close()
		_ = c2.Close()

		rep, err := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: legDir})
		if !errors.Is(err, ErrInvalidOptions) {
			t.Fatalf("R9-03 second-conn ATTACH expected ErrInvalidOptions, got err=%v rep=%+v", err, rep)
		}
	})
}

// TestR9_04_ImporterRejectsEncodedSeparatorsWithoutCwdWrites reproduces Codex Round 9 R9-04:
// abc%2F%3Amemory%3A, %2e%2ffile%3a%3amemory%3a?cache=shared, %2Ffile%3Afoo?mode=memory, and
// backslash/double-encoded variants MUST all be rejected by BOTH sqlite.Open and importer.Import
// with zero files/dirs created in cwd!
func TestR9_04_ImporterRejectsEncodedSeparatorsWithoutCwdWrites(t *testing.T) {
	ctx := context.Background()
	origWD, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	tmpCwd := t.TempDir()
	if err := os.Chdir(tmpCwd); err != nil {
		t.Fatalf("chdir temp cwd: %v", err)
	}
	t.Cleanup(func() { _ = os.Chdir(origWD) })

	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	matrix := []string{
		"abc%2F%3Amemory%3A",
		"%2e%2ffile%3a%3amemory%3a?cache=shared",
		"%2Ffile%3Afoo?mode=memory",
		"abc%5C%3Amemory%3A",
		"abc%252F%253Amemory%253A",
		"%2e%5cfile%3a%3amemory%3a",
	}
	for _, raw := range matrix {
		if db, openErr := sqlite.Open(ctx, sqlite.Options{Path: raw}); openErr == nil {
			_ = db.Close()
			t.Fatalf("R9-04 sqlite.Open(%q) must fail", raw)
		}
		for _, dry := range []bool{true, false} {
			rep, impErr := Import(ctx, tdb, Options{
				LegacyDBPath:             raw,
				CopyConnectorCredentials: true,
				DryRun:                   dry,
			})
			if !errors.Is(impErr, ErrInvalidOptions) {
				t.Fatalf("R9-04 Import(%q, dry=%v) expected ErrInvalidOptions, got err=%v rep=%+v", raw, dry, impErr, rep)
			}
			if rep != nil && (rep.Reconciliation.Verified || rep.FilesCopied) {
				t.Fatalf("R9-04 Import(%q, dry=%v) must NOT report Verified/FilesCopied; got %+v", raw, dry, rep)
			}
		}
	}

	entries, err := os.ReadDir(tmpCwd)
	if err != nil {
		t.Fatalf("readdir temp cwd: %v", err)
	}
	if len(entries) != 0 {
		names := make([]string, 0, len(entries))
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Fatalf("R9-04 encoded separator matrix MUST NOT create any files/dirs in cwd; found %v", names)
	}
}

// TestR10_01_SymlinkDotDotSelectsExactPOSIXSourceAndDetectsSameFileCollision reproduces Codex Round 10 R10-01:
// base/link -> base/real/child with distinct DBs at base/real/gian.db and base/gian.db:
//  1. Import(LegacyDBPath: "base/link/../gian.db") imports base/real/gian.db (NOT base/gian.db),
//     leaving both source DB SHA-256 hashes unchanged;
//  2. Same-file collision through symlink/.. is rejected with distinct-path ErrInvalidOptions!
func TestR10_01_SymlinkDotDotSelectsExactPOSIXSourceAndDetectsSameFileCollision(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	realDir := filepath.Join(base, "real")
	realChild := filepath.Join(realDir, "child")
	if err := os.MkdirAll(realChild, 0o700); err != nil {
		t.Fatalf("mkdir real/child: %v", err)
	}
	linkPath := filepath.Join(base, "link")
	if err := os.Symlink(realChild, linkPath); err != nil {
		t.Fatalf("symlink link -> real/child: %v", err)
	}

	seedSessionDB := func(path, sessID string) string {
		db, err := sql.Open("sqlite3", path)
		if err != nil {
			t.Fatalf("open %s: %v", path, err)
		}
		_, err = db.Exec(`
			CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace_id TEXT, executor TEXT, name TEXT, status TEXT, created_at TEXT, updated_at TEXT);
			INSERT INTO sessions VALUES (?, NULL, 'claude', ?, 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
		`, sessID, sessID)
		if err != nil {
			t.Fatalf("seed %s: %v", path, err)
		}
		_ = db.Close()
		sha, err := FileSHA256(path)
		if err != nil {
			t.Fatalf("sha %s: %v", path, err)
		}
		return sha
	}

	realSource := filepath.Join(realDir, "gian.db")
	siblingSource := filepath.Join(base, "gian.db")
	realSHABefore := seedSessionDB(realSource, "sess-from-real")
	siblingSHABefore := seedSessionDB(siblingSource, "sess-from-sibling")

	// Construct raw "base/link/../gian.db" WITHOUT filepath.Join so "link/.." stays intact!
	rawThroughLink := linkPath + string(filepath.Separator) + ".." + string(filepath.Separator) + "gian.db"

	targetDir := t.TempDir()
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	// DryRun and real Import MUST both select base/real/gian.db!
	repDry, err := Import(ctx, tdb, Options{LegacyDBPath: rawThroughLink, TargetDataDir: targetDir, DryRun: true})
	if err != nil || !repDry.Reconciliation.Verified {
		t.Fatalf("R10-01 dry-run via symlink/.. failed: err=%v rep=%+v", err, repDry)
	}
	repReal, err := Import(ctx, tdb, Options{LegacyDBPath: rawThroughLink, TargetDataDir: targetDir})
	if err != nil || !repReal.Reconciliation.Verified {
		t.Fatalf("R10-01 real import via symlink/.. failed: err=%v rep=%+v", err, repReal)
	}

	var realCount, siblingCount int
	_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM sessions WHERE id = 'sess-from-real'`).Scan(&realCount)
	_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM sessions WHERE id = 'sess-from-sibling'`).Scan(&siblingCount)
	if realCount != 1 || siblingCount != 0 {
		t.Fatalf("R10-01 imported wrong DB! realCount=%d siblingCount=%d (want 1, 0)", realCount, siblingCount)
	}

	realSHAAfter, _ := FileSHA256(realSource)
	siblingSHAAfter, _ := FileSHA256(siblingSource)
	if realSHAAfter != realSHABefore || siblingSHAAfter != siblingSHABefore {
		t.Fatalf("R10-01 source DB mutated! real %s->%s sibling %s->%s", realSHABefore, realSHAAfter, siblingSHABefore, siblingSHAAfter)
	}

	// Same-file collision through symlink/.. MUST be rejected!
	collideTargetPath := filepath.Join(realDir, "gian-v2.db")
	collideDB, err := sqlite.Open(ctx, sqlite.Options{Path: collideTargetPath})
	if err != nil {
		t.Fatalf("open collideTarget: %v", err)
	}
	defer collideDB.Close()

	rawCollideLegacy := linkPath + string(filepath.Separator) + ".." + string(filepath.Separator) + "gian-v2.db"
	for _, dry := range []bool{true, false} {
		if _, err := Import(ctx, collideDB, Options{LegacyDBPath: rawCollideLegacy, DryRun: dry}); !errors.Is(err, ErrInvalidOptions) {
			t.Fatalf("R10-01 collision through symlink/.. dry=%v expected ErrInvalidOptions, got %v", dry, err)
		}
	}
}

// TestR10_02_ConcurrentDryRunImportsNeverDeadlock reproduces Codex Round 10 R10-02:
// concurrent DryRun Import calls sharing a multi-connection target pool MUST complete
// without deadlocking under -race!
func TestR10_02_ConcurrentDryRunImportsNeverDeadlock(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	legDir := t.TempDir()
	legDB := filepath.Join(legDir, "gian.db")
	ldb, err := sql.Open("sqlite3", legDB)
	if err != nil {
		t.Fatalf("open legacy: %v", err)
	}
	_, err = ldb.Exec(`
		CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT, created_at TEXT, updated_at TEXT);
		INSERT INTO pa_bots VALUES ('bot-r1002', 'BotR1002', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
	`)
	if err != nil {
		t.Fatalf("seed legacy: %v", err)
	}
	_ = ldb.Close()

	// Exercise both a standard sqlite.Open handle (multi-conn reader pool) AND a multi-conn writer handle!
	t.Run("standard_sqlite_open_multi_reader_pool", func(t *testing.T) {
		targetDir := t.TempDir()
		tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
		if err != nil {
			t.Fatalf("open target: %v", err)
		}
		defer tdb.Close()

		// Warm 4 idle reader connections so concurrent inspectors contend heavily!
		warm := make([]*sql.Conn, 0, 4)
		for i := 0; i < 4; i++ {
			c, err := tdb.Reader().Conn(ctx)
			if err != nil {
				t.Fatalf("warm reader[%d]: %v", i, err)
			}
			warm = append(warm, c)
		}
		for _, c := range warm {
			_ = c.Close()
		}

		const workers = 6
		errCh := make(chan error, workers)
		var wg sync.WaitGroup
		start := make(chan struct{})
		for w := 0; w < workers; w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				rep, impErr := Import(ctx, tdb, Options{
					LegacyDBPath:  legDB,
					LegacyDataDir: legDir,
					TargetDataDir: targetDir,
					DryRun:        true,
				})
				if impErr != nil {
					errCh <- impErr
					return
				}
				if !rep.Reconciliation.Verified {
					errCh <- errors.New("expected Verified=true")
				}
			}()
		}
		close(start)
		wg.Wait()
		close(errCh)
		for err := range errCh {
			t.Fatalf("R10-02 concurrent dry-run import failed/deadlocked: %v", err)
		}
	})

	t.Run("multi_conn_writer_pool_via_new_from_handles", func(t *testing.T) {
		targetDir := t.TempDir()
		mainPath := filepath.Join(targetDir, "pool-v2.db")
		// Seed a valid v2 DB file first, then open a multi-conn WAL pool with busy_timeout=5000.
		seedDB, err := sqlite.Open(ctx, sqlite.Options{Path: mainPath})
		if err != nil {
			t.Fatalf("seed target: %v", err)
		}
		_ = seedDB.Close()

		rawPool, err := sql.Open("sqlite3", "file:"+mainPath+"?_busy_timeout=5000&_journal_mode=WAL&_txlock=immediate")
		if err != nil {
			t.Fatalf("open raw pool: %v", err)
		}
		defer rawPool.Close()
		rawPool.SetMaxOpenConns(4)
		rawPool.SetMaxIdleConns(4)

		// Warm 4 idle writer connections!
		warm := make([]*sql.Conn, 0, 4)
		for i := 0; i < 4; i++ {
			c, err := rawPool.Conn(ctx)
			if err != nil {
				t.Fatalf("warm writer[%d]: %v", i, err)
			}
			warm = append(warm, c)
		}
		for _, c := range warm {
			_ = c.Close()
		}

		tdb, err := sqlite.NewFromHandles(ctx, rawPool, rawPool, mainPath)
		if err != nil {
			t.Fatalf("NewFromHandles multi-writer pool: %v", err)
		}

		const workers = 6
		errCh := make(chan error, workers)
		var wg sync.WaitGroup
		start := make(chan struct{})
		for w := 0; w < workers; w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				rep, impErr := Import(ctx, tdb, Options{
					LegacyDBPath:  legDB,
					LegacyDataDir: legDir,
					TargetDataDir: targetDir,
					DryRun:        true,
				})
				if impErr != nil {
					errCh <- impErr
					return
				}
				if !rep.Reconciliation.Verified {
					errCh <- errors.New("expected Verified=true")
				}
			}()
		}
		close(start)
		wg.Wait()
		close(errCh)
		for err := range errCh {
			t.Fatalf("R10-02 concurrent multi-writer dry-run failed/deadlocked: %v", err)
		}
	})
}

// TestR11_01_DirectAPIRejectsNonDirectoryTraversalInAllPathFields reproduces Codex Round 11 R11-01:
// direct importer.Import calls with base/foo/.. (regular file or symlink-to-file) in LegacyDBPath,
// LegacyDataDir, or TargetDataDir MUST fail closed instead of collapsing lexically to base!
func TestR11_01_DirectAPIRejectsNonDirectoryTraversalInAllPathFields(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	legDB := filepath.Join(base, "gian.db")
	ldb, err := sql.Open("sqlite3", legDB)
	if err != nil {
		t.Fatalf("open legacy: %v", err)
	}
	_, err = ldb.Exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace_id TEXT, executor TEXT, name TEXT, status TEXT, created_at TEXT, updated_at TEXT);`)
	if err != nil {
		t.Fatalf("seed legacy: %v", err)
	}
	_ = ldb.Close()

	regFile := filepath.Join(base, "foo")
	if err := os.WriteFile(regFile, []byte("file"), 0o600); err != nil {
		t.Fatalf("write foo: %v", err)
	}
	symToFile := filepath.Join(base, "link_to_foo")
	if err := os.Symlink(regFile, symToFile); err != nil {
		t.Fatalf("symlink link_to_foo: %v", err)
	}

	targetDir := t.TempDir()
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	sep := string(filepath.Separator)
	cases := []struct {
		name string
		opts Options
	}{
		{name: "legacy_db_via_file_dotdot", opts: Options{LegacyDBPath: regFile + sep + ".." + sep + "gian.db", TargetDataDir: targetDir}},
		{name: "legacy_db_via_symfile_dotdot", opts: Options{LegacyDBPath: symToFile + sep + ".." + sep + "gian.db", TargetDataDir: targetDir}},
		{name: "legacy_dir_via_file_dotdot", opts: Options{LegacyDBPath: legDB, LegacyDataDir: regFile + sep + "..", TargetDataDir: targetDir}},
		{name: "legacy_dir_via_symfile_dotdot", opts: Options{LegacyDBPath: legDB, LegacyDataDir: symToFile + sep + "..", TargetDataDir: targetDir}},
		{name: "target_dir_via_file_dotdot", opts: Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: regFile + sep + ".."}},
	}

	for _, tc := range cases {
		for _, dry := range []bool{true, false} {
			o := tc.opts
			o.DryRun = dry
			rep, impErr := Import(ctx, tdb, o)
			if impErr == nil {
				t.Fatalf("R11-01 %s dry=%v expected non-directory traversal error, got nil (rep=%+v)", tc.name, dry, rep)
			}
			if rep != nil && rep.Reconciliation.Verified {
				t.Fatalf("R11-01 %s dry=%v must NOT report Verified=true", tc.name, dry)
			}
		}
	}
}

// TestR11_02_AttachmentSymlinkDotDotRejectedNeverCopiesSibling reproduces Codex Round 11 R11-02:
// pa_group_attachments.storage_path="base/link/../attachments/channels/g/a.txt" (where link -> real/child)
// MUST be rejected with ErrSymlinkEscape instead of lexically collapsing via filepath.Clean and
// copying same-sized sibling content "sibling" with Verified=true!
func TestR11_02_AttachmentSymlinkDotDotRejectedNeverCopiesSibling(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	realChild := filepath.Join(base, "real", "child")
	realAttDir := filepath.Join(base, "real", "attachments", "channels", "g")
	sibAttDir := filepath.Join(base, "attachments", "channels", "g")
	for _, d := range []string{realChild, realAttDir, sibAttDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}
	linkPath := filepath.Join(base, "link")
	if err := os.Symlink(realChild, linkPath); err != nil {
		t.Fatalf("symlink link -> real/child: %v", err)
	}
	// Same 7-byte size in both locations so byte-size checks alone could never distinguish them!
	if err := os.WriteFile(filepath.Join(realAttDir, "a.txt"), []byte("correct"), 0o600); err != nil {
		t.Fatalf("write real attachment: %v", err)
	}
	if err := os.WriteFile(filepath.Join(sibAttDir, "a.txt"), []byte("sibling"), 0o600); err != nil {
		t.Fatalf("write sibling attachment: %v", err)
	}

	sep := string(filepath.Separator)
	badStoragePaths := []struct {
		name string
		raw  string
	}{
		{name: "abs_symlink_dotdot", raw: linkPath + sep + ".." + sep + "attachments" + sep + "channels" + sep + "g" + sep + "a.txt"},
		{name: "rel_symlink_dotdot", raw: "link" + sep + ".." + sep + "attachments" + sep + "channels" + sep + "g" + sep + "a.txt"},
	}

	for _, tc := range badStoragePaths {
		t.Run(tc.name, func(t *testing.T) {
			legDB := filepath.Join(base, "gian-"+tc.name+".db")
			ldb, err := sql.Open("sqlite3", legDB)
			if err != nil {
				t.Fatalf("open legacy: %v", err)
			}
			_, err = ldb.Exec(`
				CREATE TABLE pa_group_attachments (
					id TEXT PRIMARY KEY, channel_id TEXT, epoch TEXT, message_id TEXT,
					storage_path TEXT, mime TEXT, size INTEGER, name TEXT, created_at TEXT
				);
				INSERT INTO pa_group_attachments VALUES ('att-1', 'g', 'ep-1', 'm-1', ?, 'text/plain', 7, 'a.txt', '2026-10-01T00:00:00Z');
			`, tc.raw)
			if err != nil {
				t.Fatalf("seed legacy: %v", err)
			}
			_ = ldb.Close()

			targetDir := t.TempDir()
			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			defer tdb.Close()

			for _, dry := range []bool{true, false} {
				rep, impErr := Import(ctx, tdb, Options{
					LegacyDBPath:  legDB,
					LegacyDataDir: base,
					TargetDataDir: targetDir,
					DryRun:        dry,
				})
				if !errors.Is(impErr, ErrSymlinkEscape) {
					t.Fatalf("R11-02 %s dry=%v expected ErrSymlinkEscape, got err=%v rep=%+v", tc.name, dry, impErr, rep)
				}
				if rep != nil && (rep.Reconciliation.Verified || rep.FilesCopied) {
					t.Fatalf("R11-02 %s dry=%v must NOT set Verified/FilesCopied; got %+v", tc.name, dry, rep)
				}
			}
			// Verify sibling content was NEVER copied into targetDir!
			if _, statErr := os.Stat(filepath.Join(targetDir, "attachments", "channels", "g", "a.txt")); !os.IsNotExist(statErr) {
				t.Fatalf("R11-02 %s copied sibling attachment into targetDir!", tc.name)
			}
		})
	}
}

// TestR11_03_CrossedOneConnPoolWrappersNeverDeadlock reproduces Codex Round 11 R11-03:
// two 1-connection pools A and B opening the same DB wrapped as (writer=A, reader=B) and
// (writer=B, reader=A) running concurrent dry-runs and real imports MUST complete without
// AB-BA deadlock and with zero leaked connections under -race!
func TestR11_03_CrossedOneConnPoolWrappersNeverDeadlock(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	legDir := t.TempDir()
	legDB := filepath.Join(legDir, "gian.db")
	ldb, err := sql.Open("sqlite3", legDB)
	if err != nil {
		t.Fatalf("open legacy: %v", err)
	}
	_, err = ldb.Exec(`
		CREATE TABLE pa_bots (id TEXT PRIMARY KEY, name TEXT, created_at TEXT, updated_at TEXT);
		INSERT INTO pa_bots VALUES ('bot-r1103', 'BotR1103', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
	`)
	if err != nil {
		t.Fatalf("seed legacy: %v", err)
	}
	_ = ldb.Close()

	targetDir := t.TempDir()
	targetDBPath := filepath.Join(targetDir, "gian-v2.db")
	seed, err := sqlite.Open(ctx, sqlite.Options{Path: targetDBPath})
	if err != nil {
		t.Fatalf("seed target: %v", err)
	}
	_ = seed.Close()

	dsn := "file:" + targetDBPath + "?_busy_timeout=5000&_journal_mode=WAL&_txlock=immediate"
	poolA, err := sql.Open("sqlite3", dsn)
	if err != nil {
		t.Fatalf("open poolA: %v", err)
	}
	defer poolA.Close()
	poolA.SetMaxOpenConns(1)
	poolA.SetMaxIdleConns(1)

	poolB, err := sql.Open("sqlite3", dsn)
	if err != nil {
		t.Fatalf("open poolB: %v", err)
	}
	defer poolB.Close()
	poolB.SetMaxOpenConns(1)
	poolB.SetMaxIdleConns(1)

	wAB, err := sqlite.NewFromHandles(ctx, poolA, poolB, targetDBPath)
	if err != nil {
		t.Fatalf("NewFromHandles(A, B): %v", err)
	}
	wBA, err := sqlite.NewFromHandles(ctx, poolB, poolA, targetDBPath)
	if err != nil {
		t.Fatalf("NewFromHandles(B, A): %v", err)
	}

	runConcurrent := func(dry bool) {
		const workers = 6
		errCh := make(chan error, workers)
		var wg sync.WaitGroup
		start := make(chan struct{})
		for i := 0; i < workers; i++ {
			wg.Add(1)
			handle := wAB
			if i%2 == 1 {
				handle = wBA
			}
			go func(h *sqlite.DB) {
				defer wg.Done()
				<-start
				rep, impErr := Import(ctx, h, Options{
					LegacyDBPath:  legDB,
					LegacyDataDir: legDir,
					TargetDataDir: targetDir,
					DryRun:        dry,
				})
				if impErr != nil {
					errCh <- impErr
					return
				}
				if !rep.Reconciliation.Verified {
					errCh <- errors.New("expected Verified=true")
				}
			}(handle)
		}
		close(start)
		wg.Wait()
		close(errCh)
		for err := range errCh {
			t.Fatalf("R11-03 crossed 1-conn pools dry=%v failed/deadlocked: %v", dry, err)
		}
		if poolA.Stats().InUse != 0 || poolB.Stats().InUse != 0 {
			t.Fatalf("R11-03 dry=%v leaked connections: poolA.InUse=%d poolB.InUse=%d", dry, poolA.Stats().InUse, poolB.Stats().InUse)
		}
	}

	runConcurrent(true)
	runConcurrent(false)
}

// TestR11_04_ExplicitInvalidLegacyDataDirFailsIdenticallyInDryRunAndRealImport reproduces Codex Round 11 R11-04:
// explicitly supplying a missing, dangling-symlink, or regular-file LegacyDataDir MUST fail closed
// with ErrInvalidOptions identically in BOTH DryRun and real Import (never silently succeeding with 0 settings)!
func TestR11_04_ExplicitInvalidLegacyDataDirFailsIdenticallyInDryRunAndRealImport(t *testing.T) {
	ctx := context.Background()
	srcDir := t.TempDir()
	legDB := filepath.Join(srcDir, "gian.db")
	ldb, err := sql.Open("sqlite3", legDB)
	if err != nil {
		t.Fatalf("open legacy: %v", err)
	}
	_, err = ldb.Exec(`CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT);`)
	if err != nil {
		t.Fatalf("seed legacy: %v", err)
	}
	_ = ldb.Close()
	if err := os.WriteFile(filepath.Join(srcDir, "settings.json"), []byte(`{"theme":"amber"}`), 0o600); err != nil {
		t.Fatalf("write settings.json: %v", err)
	}

	danglingDir := filepath.Join(srcDir, "dangling-dir")
	if err := os.Symlink(filepath.Join(srcDir, "no-such-dir"), danglingDir); err != nil {
		t.Fatalf("symlink danglingDir: %v", err)
	}
	regFile := filepath.Join(srcDir, "not-a-dir")
	if err := os.WriteFile(regFile, []byte("file"), 0o600); err != nil {
		t.Fatalf("write regFile: %v", err)
	}

	badDirs := []struct {
		name string
		dir  string
	}{
		{name: "missing_dir", dir: filepath.Join(srcDir, "missing-dir")},
		{name: "dangling_symlink_dir", dir: danglingDir},
		{name: "regular_file_as_dir", dir: regFile},
	}

	for _, tc := range badDirs {
		targetDir := t.TempDir()
		tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
		if err != nil {
			t.Fatalf("open target: %v", err)
		}
		for _, dry := range []bool{true, false} {
			rep, impErr := Import(ctx, tdb, Options{
				LegacyDBPath:  legDB,
				LegacyDataDir: tc.dir,
				TargetDataDir: targetDir,
				DryRun:        dry,
			})
			if !errors.Is(impErr, ErrInvalidOptions) {
				t.Fatalf("R11-04 %s dry=%v expected ErrInvalidOptions, got err=%v rep=%+v", tc.name, dry, impErr, rep)
			}
			if rep != nil && (rep.Reconciliation.Verified || rep.DBImported) {
				t.Fatalf("R11-04 %s dry=%v must NOT report Verified/DBImported; got %+v", tc.name, dry, rep)
			}
		}
		_ = tdb.Close()
	}
}

// TestR12_01_AttachmentPathsPreserveTrailingSpaceRejectDotAndEmpty reproduces Codex Round 12 R12-01:
//  1. Two same-sized files "a.txt" ("sibling") and "a.txt " ("spaced!"): stored path ending in a
//     space MUST copy "spaced!" to "a.txt ", NEVER trimming into sibling "a.txt"!
//  2. Stored path "a.txt/." or intermediate "./" MUST fail closed (ENOTDIR semantics).
//  3. Empty or NULL storage_path MUST fail closed with ErrInvalidLegacyData (never silently skipped).
func TestR12_01_AttachmentPathsPreserveTrailingSpaceRejectDotAndEmpty(t *testing.T) {
	ctx := context.Background()

	t.Run("trailing_space_exact_file_not_sibling", func(t *testing.T) {
		for _, useAbs := range []bool{false, true} {
			modeName := "relative"
			if useAbs {
				modeName = "absolute"
			}
			t.Run(modeName, func(t *testing.T) {
				base := t.TempDir()
				attDir := filepath.Join(base, "attachments", "channels", "g")
				if err := os.MkdirAll(attDir, 0o700); err != nil {
					t.Fatalf("mkdir attDir: %v", err)
				}
				// Both files are identical size (7 bytes): "sibling" vs "spaced!".
				if err := os.WriteFile(filepath.Join(attDir, "a.txt"), []byte("sibling"), 0o600); err != nil {
					t.Fatalf("write sibling a.txt: %v", err)
				}
				if err := os.WriteFile(filepath.Join(attDir, "a.txt "), []byte("spaced!"), 0o600); err != nil {
					t.Fatalf("write spaced a.txt : %v", err)
				}
				storedPath := "attachments/channels/g/a.txt "
				if useAbs {
					storedPath = filepath.Join(base, "attachments", "channels", "g", "a.txt ")
				}

				legDB := filepath.Join(base, "gian.db")
				ldb, err := sql.Open("sqlite3", legDB)
				if err != nil {
					t.Fatalf("open legacy: %v", err)
				}
				_, err = ldb.Exec(`
					CREATE TABLE pa_group_rooms (channel_id TEXT PRIMARY KEY, title TEXT, created_at TEXT);
					CREATE TABLE pa_group_messages (
						seq INTEGER PRIMARY KEY, id TEXT NOT NULL, channel_id TEXT NOT NULL, epoch TEXT,
						created_at TEXT, author_kind TEXT, author_id TEXT, text TEXT
					);
					CREATE TABLE pa_group_attachments (
						id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, epoch TEXT, message_id TEXT,
						storage_path TEXT, mime TEXT, size INTEGER, name TEXT, created_at TEXT
					);
					INSERT INTO pa_group_rooms VALUES ('g', 'Group', '2026-10-01T00:00:00Z');
					INSERT INTO pa_group_messages VALUES (1, 'm-1', 'g', 'ep-1', '2026-10-01T00:00:00Z', 'owner', 'owner', 'hi');
					INSERT INTO pa_group_attachments VALUES ('att-sp', 'g', 'ep-1', 'm-1', ?, 'text/plain', 7, 'a.txt ', '2026-10-01T00:00:00Z');
				`, storedPath)
				if err != nil {
					t.Fatalf("seed legacy: %v", err)
				}
				_ = ldb.Close()
				preSHA, err := FileSHA256(legDB)
				if err != nil {
					t.Fatalf("hash legacy: %v", err)
				}

				targetDir := t.TempDir()
				tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
				if err != nil {
					t.Fatalf("open target: %v", err)
				}
				defer tdb.Close()

				// Dry-run succeeds
				dryRep, err := Import(ctx, tdb, Options{
					LegacyDBPath:  legDB,
					LegacyDataDir: base,
					TargetDataDir: targetDir,
					DryRun:        true,
				})
				if err != nil || !dryRep.Reconciliation.Verified {
					t.Fatalf("R12-01 %s dry-run failed: rep=%+v err=%v", modeName, dryRep, err)
				}

				// Real import succeeds and copies EXACT "spaced!" to "a.txt " (never "sibling" or "a.txt")
				rep, err := Import(ctx, tdb, Options{
					LegacyDBPath:  legDB,
					LegacyDataDir: base,
					TargetDataDir: targetDir,
				})
				if err != nil || !rep.Reconciliation.Verified || !rep.FilesCopied {
					t.Fatalf("R12-01 %s import failed: rep=%+v err=%v", modeName, rep, err)
				}
				dstSpaced := filepath.Join(targetDir, "attachments", "channels", "g", "a.txt ")
				gotBytes, err := os.ReadFile(dstSpaced)
				if err != nil {
					t.Fatalf("R12-01 %s expected spaced destination %q: %v", modeName, dstSpaced, err)
				}
				if string(gotBytes) != "spaced!" {
					t.Fatalf("R12-01 %s destination bytes = %q, want %q", modeName, string(gotBytes), "spaced!")
				}
				dstSibling := filepath.Join(targetDir, "attachments", "channels", "g", "a.txt")
				if _, err := os.Lstat(dstSibling); !os.IsNotExist(err) {
					t.Fatalf("R12-01 %s must NOT create trimmed sibling file %q!", modeName, dstSibling)
				}

				// Retry returns AlreadyImported=true, Verified=true
				retryRep, err := Import(ctx, tdb, Options{
					LegacyDBPath:  legDB,
					LegacyDataDir: base,
					TargetDataDir: targetDir,
				})
				if err != nil || !retryRep.AlreadyImported || !retryRep.Reconciliation.Verified {
					t.Fatalf("R12-01 %s retry expected AlreadyImported=true Verified=true, got rep=%+v err=%v", modeName, retryRep, err)
				}
				postSHA, err := FileSHA256(legDB)
				if err != nil || postSHA != preSHA {
					t.Fatalf("R12-01 %s source DB SHA changed!", modeName)
				}
			})
		}
	})

	t.Run("terminal_and_intermediate_dot_rejected", func(t *testing.T) {
		base := t.TempDir()
		attDir := filepath.Join(base, "attachments", "channels", "g")
		if err := os.MkdirAll(attDir, 0o700); err != nil {
			t.Fatalf("mkdir attDir: %v", err)
		}
		if err := os.WriteFile(filepath.Join(attDir, "a.txt"), []byte("payload"), 0o600); err != nil {
			t.Fatalf("write a.txt: %v", err)
		}
		badPaths := []string{
			"attachments/channels/g/a.txt/.",
			filepath.Join(base, "attachments", "channels", "g", "a.txt") + "/.",
			"attachments/./channels/g/a.txt",
			"./attachments/channels/g/a.txt",
		}
		for idx, bad := range badPaths {
			legDB := filepath.Join(base, fmt.Sprintf("dot-%d.db", idx))
			ldb, err := sql.Open("sqlite3", legDB)
			if err != nil {
				t.Fatalf("open legacy: %v", err)
			}
			_, err = ldb.Exec(`
				CREATE TABLE pa_group_rooms (channel_id TEXT PRIMARY KEY, title TEXT, created_at TEXT);
				CREATE TABLE pa_group_attachments (
					id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, epoch TEXT, message_id TEXT,
					storage_path TEXT, mime TEXT, size INTEGER, name TEXT, created_at TEXT
				);
				INSERT INTO pa_group_rooms VALUES ('g', 'Group', '2026-10-01T00:00:00Z');
				INSERT INTO pa_group_attachments VALUES ('att-dot', 'g', 'ep-1', 'm-1', ?, 'text/plain', 7, 'a.txt', '2026-10-01T00:00:00Z');
			`, bad)
			if err != nil {
				t.Fatalf("seed legacy: %v", err)
			}
			_ = ldb.Close()
			preSHA, _ := FileSHA256(legDB)

			targetDir := t.TempDir()
			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			for _, dry := range []bool{true, false} {
				rep, impErr := Import(ctx, tdb, Options{
					LegacyDBPath:  legDB,
					LegacyDataDir: base,
					TargetDataDir: targetDir,
					DryRun:        dry,
				})
				if !errors.Is(impErr, ErrSymlinkEscape) {
					t.Fatalf("R12-01 dot path %q dry=%v expected ErrSymlinkEscape, got err=%v rep=%+v", bad, dry, impErr, rep)
				}
				if rep != nil && rep.Reconciliation.Verified {
					t.Fatalf("R12-01 dot path %q dry=%v must NOT report Verified=true", bad, dry)
				}
			}
			_ = tdb.Close()
			if postSHA, _ := FileSHA256(legDB); postSHA != preSHA {
				t.Fatalf("R12-01 dot path %q mutated source DB!", bad)
			}
		}
	})

	t.Run("empty_and_null_storage_path_rejected", func(t *testing.T) {
		for _, tc := range []struct {
			name string
			val  any
		}{
			{name: "empty_string", val: ""},
			{name: "null_value", val: nil},
		} {
			t.Run(tc.name, func(t *testing.T) {
				base := t.TempDir()
				legDB := filepath.Join(base, "gian.db")
				ldb, err := sql.Open("sqlite3", legDB)
				if err != nil {
					t.Fatalf("open legacy: %v", err)
				}
				_, err = ldb.Exec(`
					CREATE TABLE pa_group_rooms (channel_id TEXT PRIMARY KEY, title TEXT, created_at TEXT);
					CREATE TABLE pa_group_attachments (
						id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, epoch TEXT, message_id TEXT,
						storage_path TEXT, mime TEXT, size INTEGER, name TEXT, created_at TEXT
					);
					INSERT INTO pa_group_rooms VALUES ('g', 'Group', '2026-10-01T00:00:00Z');
					INSERT INTO pa_group_attachments VALUES ('att-empty', 'g', 'ep-1', 'm-1', ?, 'text/plain', 0, 'empty.txt', '2026-10-01T00:00:00Z');
				`, tc.val)
				if err != nil {
					t.Fatalf("seed legacy: %v", err)
				}
				_ = ldb.Close()
				preSHA, _ := FileSHA256(legDB)

				targetDir := t.TempDir()
				tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
				if err != nil {
					t.Fatalf("open target: %v", err)
				}
				defer tdb.Close()

				for _, dry := range []bool{true, false} {
					rep, impErr := Import(ctx, tdb, Options{
						LegacyDBPath:  legDB,
						LegacyDataDir: base,
						TargetDataDir: targetDir,
						DryRun:        dry,
					})
					if !errors.Is(impErr, ErrInvalidLegacyData) {
						t.Fatalf("R12-01 %s dry=%v expected ErrInvalidLegacyData, got err=%v rep=%+v", tc.name, dry, impErr, rep)
					}
					if rep != nil && rep.Reconciliation.Verified {
						t.Fatalf("R12-01 %s dry=%v must NOT report Verified=true", tc.name, dry)
					}
				}
				if postSHA, _ := FileSHA256(legDB); postSHA != preSHA {
					t.Fatalf("R12-01 %s mutated source DB!", tc.name)
				}
			})
		}
	})
}

// TestR12_02_DirectImporterRejectsDirectoryOnlySymlinkLegacyDB verifies that direct importer.Import
// rejects dangling symlinks with directory-only targets (alias -> missing/, alias2 -> alias -> missing/)
// in both DryRun and real Import without creating any file named "missing".
func TestR12_02_DirectImporterRejectsDirectoryOnlySymlinkLegacyDB(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	alias := filepath.Join(base, "alias")
	if err := os.Symlink("missing/", alias); err != nil {
		t.Fatalf("symlink alias -> missing/: %v", err)
	}
	alias2 := filepath.Join(base, "alias2")
	if err := os.Symlink("alias", alias2); err != nil {
		t.Fatalf("symlink alias2 -> alias: %v", err)
	}

	targetDir := t.TempDir()
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	for _, src := range []string{alias, alias2} {
		for _, dry := range []bool{true, false} {
			rep, impErr := Import(ctx, tdb, Options{
				LegacyDBPath:  src,
				TargetDataDir: targetDir,
				DryRun:        dry,
			})
			if !errors.Is(impErr, ErrInvalidOptions) || !errors.Is(impErr, syscall.ENOTDIR) {
				t.Fatalf("R12-02 Import(%q) dry=%v expected ErrInvalidOptions+ENOTDIR, got err=%v rep=%+v", src, dry, impErr, rep)
			}
			if _, stErr := os.Lstat(filepath.Join(base, "missing")); !os.IsNotExist(stErr) {
				t.Fatalf("R12-02 Import(%q) created missing file!", src)
			}
		}
	}
}

// TestR13_01_DistinctAttachmentIDsWithLeadingTrailingSpacesNeverCollide reproduces Codex Round 13 R13-01:
// using all 121 real TS migrations, distinct attachment IDs "a" (m1), "a " (m2), and " a" (m3) MUST
// preserve distinct metadata keys, never overwrite one another, keep exact message-to-attachment
// associations, fail reconciliation on tampered metadata, and leave source DB SHA-256 unchanged.
func TestR13_01_DistinctAttachmentIDsWithLeadingTrailingSpacesNeverCollide(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	legDB := filepath.Join(base, "gian.db")

	// Apply all 121 real TS migrations from packages/host/migrations/*.sql.
	migFiles, err := filepath.Glob(filepath.Join("..", "..", "..", "host", "migrations", "*.sql"))
	if err != nil {
		t.Fatalf("glob host migrations: %v", err)
	}
	if len(migFiles) < 121 {
		t.Fatalf("expected >=121 host migrations, found %d", len(migFiles))
	}
	sort.Strings(migFiles)

	ldb, err := sql.Open("sqlite3", legDB+"?_foreign_keys=on")
	if err != nil {
		t.Fatalf("open legacy db: %v", err)
	}
	if _, err := ldb.Exec(`CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL);`); err != nil {
		t.Fatalf("create _migrations: %v", err)
	}
	for _, mf := range migFiles {
		sqlBytes, rErr := os.ReadFile(mf)
		if rErr != nil {
			t.Fatalf("read migration %s: %v", mf, rErr)
		}
		if _, eErr := ldb.Exec(string(sqlBytes)); eErr != nil {
			t.Fatalf("apply migration %s: %v", filepath.Base(mf), eErr)
		}
		if _, eErr := ldb.Exec(`INSERT INTO _migrations (name, applied_at) VALUES (?, '2026-10-01T00:00:00Z')`, filepath.Base(mf)); eErr != nil {
			t.Fatalf("record migration %s: %v", filepath.Base(mf), eErr)
		}
	}

	attDir := filepath.Join(base, "attachments", "channels", "g")
	if err := os.MkdirAll(attDir, 0o700); err != nil {
		t.Fatalf("mkdir attDir: %v", err)
	}
	files := map[string][]byte{
		"f1.txt": []byte("payload-for-id-a"),
		"f2.txt": []byte("payload-for-id-a-trailing-space"),
		"f3.txt": []byte("payload-for-id-leading-space-a"),
	}
	for name, body := range files {
		if err := os.WriteFile(filepath.Join(attDir, name), body, 0o600); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}

	_, err = ldb.Exec(`
		INSERT INTO pa_conversations (id, kind, creator_kind, creator_id, created_at) VALUES ('g', 'group', 'owner', 'owner-local', 1730000000000);
		INSERT INTO pa_group_rooms (channel_id, epoch, title) VALUES ('g', 'ep-1', 'Design');
		INSERT INTO pa_group_messages (id, channel_id, epoch, root_id, created_at, author_kind, author_id, author_name, text, mentioned, attachments, also_send)
		VALUES
			('m1', 'g', 'ep-1', NULL, 1730000001000, 'owner', 'owner', 'Owner', 'msg 1', '[]', '[]', 0),
			('m2', 'g', 'ep-1', NULL, 1730000002000, 'owner', 'owner', 'Owner', 'msg 2', '[]', '[]', 0),
			('m3', 'g', 'ep-1', NULL, 1730000003000, 'owner', 'owner', 'Owner', 'msg 3', '[]', '[]', 0);
		INSERT INTO pa_group_attachments (id, channel_id, epoch, message_id, storage_path, mime, size, name, created_at)
		VALUES
			('a',  'g', 'ep-1', 'm1', 'attachments/channels/g/f1.txt', 'text/plain', 16, 'first.txt',  1730000001000),
			('a ', 'g', 'ep-1', 'm2', 'attachments/channels/g/f2.txt', 'text/plain', 31, 'second.txt', 1730000002000),
			(' a', 'g', 'ep-1', 'm3', 'attachments/channels/g/f3.txt', 'text/plain', 30, 'third.txt',  1730000003000);
	`)
	if err != nil {
		t.Fatalf("seed 121-migration group attachments: %v", err)
	}
	_ = ldb.Close()

	preSHA, err := FileSHA256(legDB)
	if err != nil {
		t.Fatalf("hash legacy db: %v", err)
	}

	targetDir := t.TempDir()
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	// Dry-run succeeds with 3 distinct attachments
	dryRep, err := Import(ctx, tdb, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: base,
		TargetDataDir: targetDir,
		DryRun:        true,
	})
	if err != nil || !dryRep.Reconciliation.Verified || dryRep.Counts.IMAttachments != 3 {
		t.Fatalf("R13-01 dry-run failed: rep=%+v err=%v", dryRep, err)
	}

	// Real import succeeds with 3 distinct attachments & Verified=true
	rep, err := Import(ctx, tdb, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: base,
		TargetDataDir: targetDir,
	})
	if err != nil || !rep.Reconciliation.Verified || !rep.FilesCopied || rep.Counts.IMAttachments != 3 {
		t.Fatalf("R13-01 real import failed: rep=%+v err=%v", rep, err)
	}

	// Verify EXACTLY 3 distinct pa_group_attachment metadata keys exist with uncorrupted per-ID fields!
	rows, err := tdb.Reader().QueryContext(ctx, `SELECT key, value FROM main.config WHERE key LIKE ? ORDER BY key`, legacyMetaPrefix+"pa_group_attachment.%")
	if err != nil {
		t.Fatalf("query attachment metadata: %v", err)
	}
	gotMeta := map[string]map[string]any{}
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			t.Fatalf("scan attachment meta: %v", err)
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(v), &m); err != nil {
			t.Fatalf("unmarshal %s: %v", k, err)
		}
		gotMeta[k] = m
	}
	_ = rows.Close()
	if len(gotMeta) != 3 {
		t.Fatalf("R13-01 expected 3 distinct attachment metadata rows, got %d: %v", len(gotMeta), gotMeta)
	}

	wantAttachments := []struct {
		id    string
		msgID string
		name  string
		file  string
	}{
		{id: "a", msgID: "m1", name: "first.txt", file: "f1.txt"},
		{id: "a ", msgID: "m2", name: "second.txt", file: "f2.txt"},
		{id: " a", msgID: "m3", name: "third.txt", file: "f3.txt"},
	}
	for _, w := range wantAttachments {
		key := legacyMetaPrefix + "pa_group_attachment." + w.id
		m, ok := gotMeta[key]
		if !ok {
			t.Fatalf("R13-01 missing attachment metadata key %q (got keys=%v)", key, gotMeta)
		}
		if m["id"] != w.id || m["message_id"] != w.msgID || m["name"] != w.name {
			t.Fatalf("R13-01 metadata mismatch for %q: got %+v", key, m)
		}
		// Verify exact message-to-attachment association key
		var msgMetaRaw string
		if err := tdb.Reader().QueryRowContext(ctx, `SELECT value FROM main.config WHERE key = ?`, legacyMetaPrefix+"im_message_attachments."+w.msgID).Scan(&msgMetaRaw); err != nil {
			t.Fatalf("R13-01 missing im_message_attachments for %s: %v", w.msgID, err)
		}
		var msgMeta struct {
			MessageID     string   `json:"message_id"`
			AttachmentIDs []string `json:"attachment_ids"`
		}
		if err := json.Unmarshal([]byte(msgMetaRaw), &msgMeta); err != nil {
			t.Fatalf("unmarshal im_message_attachments.%s: %v", w.msgID, err)
		}
		if msgMeta.MessageID != w.msgID || len(msgMeta.AttachmentIDs) != 1 || msgMeta.AttachmentIDs[0] != w.id {
			t.Fatalf("R13-01 message %s attachment association corrupted: got %+v, want [%q]", w.msgID, msgMeta, w.id)
		}
		// Verify copied file bytes
		gotBytes, rErr := os.ReadFile(filepath.Join(targetDir, "attachments", "channels", "g", w.file))
		if rErr != nil || !bytes.Equal(gotBytes, files[w.file]) {
			t.Fatalf("R13-01 target attachment %s mismatch: got %q err=%v", w.file, string(gotBytes), rErr)
		}
	}

	// Tamper with one persisted attachment metadata row and verify forced reimport FAILS reconciliation!
	if _, err := tdb.Writer().ExecContext(ctx, `UPDATE main.config SET value = '{"tampered":true}' WHERE key = ?`, legacyMetaPrefix+"pa_group_attachment.a "); err != nil {
		t.Fatalf("tamper attachment meta: %v", err)
	}
	tamperRep, tamperErr := Import(ctx, tdb, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: base,
		TargetDataDir: targetDir,
		Force:         true,
	})
	if !errors.Is(tamperErr, ErrReconciliationFailed) {
		t.Fatalf("R13-01 tampered attachment metadata expected ErrReconciliationFailed, got err=%v rep=%+v", tamperErr, tamperRep)
	}
	if tamperRep != nil && tamperRep.Reconciliation.Verified {
		t.Fatalf("R13-01 tampered attachment metadata must NOT report Verified=true")
	}

	// Verify source legacy DB SHA-256 is byte-for-byte unchanged
	postSHA, err := FileSHA256(legDB)
	if err != nil || postSHA != preSHA {
		t.Fatalf("R13-01 source legacy DB SHA changed! before=%s after=%s err=%v", preSHA, postSHA, err)
	}
}

func openSeeded121MigrationLegacyDB(t *testing.T, dbPath string) *sql.DB {
	t.Helper()
	migFiles, err := filepath.Glob(filepath.Join("..", "..", "..", "host", "migrations", "*.sql"))
	if err != nil {
		t.Fatalf("glob host migrations: %v", err)
	}
	if len(migFiles) < 121 {
		t.Fatalf("expected >=121 host migrations, found %d", len(migFiles))
	}
	sort.Strings(migFiles)

	ldb, err := sql.Open("sqlite3", dbPath+"?_foreign_keys=on")
	if err != nil {
		t.Fatalf("open legacy db: %v", err)
	}
	if _, err := ldb.Exec(`CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL);`); err != nil {
		_ = ldb.Close()
		t.Fatalf("create _migrations: %v", err)
	}
	for _, mf := range migFiles {
		sqlBytes, rErr := os.ReadFile(mf)
		if rErr != nil {
			_ = ldb.Close()
			t.Fatalf("read migration %s: %v", mf, rErr)
		}
		if _, eErr := ldb.Exec(string(sqlBytes)); eErr != nil {
			_ = ldb.Close()
			t.Fatalf("apply migration %s: %v", filepath.Base(mf), eErr)
		}
		if _, eErr := ldb.Exec(`INSERT INTO _migrations (name, applied_at) VALUES (?, '2026-10-01T00:00:00Z')`, filepath.Base(mf)); eErr != nil {
			_ = ldb.Close()
			t.Fatalf("record migration %s: %v", filepath.Base(mf), eErr)
		}
	}
	return ldb
}

// TestR14_01_GroupWithTrailingSpacePreservesSingleConversation reproduces Codex Round 14 R14-01:
// legacy room "g " with membership, message, and attachment MUST import into ONE conversation "g "
// (never splitting into "g" and "g ") with all records attached to "g " and Skipped=0.
func TestR14_01_GroupWithTrailingSpacePreservesSingleConversation(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	legDB := filepath.Join(base, "gian.db")
	ldb := openSeeded121MigrationLegacyDB(t, legDB)

	attDir := filepath.Join(base, "attachments", "channels", "g ")
	if err := os.MkdirAll(attDir, 0o700); err != nil {
		t.Fatalf("mkdir attDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(attDir, "spec.txt"), []byte("group-space-attachment"), 0o600); err != nil {
		t.Fatalf("write att: %v", err)
	}

	_, err := ldb.Exec(`
		INSERT INTO pa_conversations (id, kind, creator_kind, creator_id, created_at) VALUES ('g ', 'group', 'owner', 'owner-local', 1730000000000);
		INSERT INTO pa_group_rooms (channel_id, epoch, title) VALUES ('g ', 'ep-g', 'Spaced Group');
		INSERT INTO pa_conversation_members (channel_id, actor_kind, actor_id, generation, active) VALUES ('g ', 'owner', 'owner-local', 1, 1);
		INSERT INTO pa_group_messages (id, channel_id, epoch, root_id, created_at, author_kind, author_id, author_name, text, mentioned, attachments, also_send)
		VALUES ('m1', 'g ', 'ep-g', NULL, 1730000001000, 'owner', 'owner-local', 'Owner', 'hello spaced group', '[]', '[]', 0);
		INSERT INTO pa_group_attachments (id, channel_id, epoch, message_id, storage_path, mime, size, name, created_at)
		VALUES ('att-1', 'g ', 'ep-g', 'm1', 'attachments/channels/g /spec.txt', 'text/plain', 22, 'spec.txt', 1730000001000);
	`)
	if err != nil {
		t.Fatalf("seed R14-01: %v", err)
	}
	_ = ldb.Close()

	targetDir := t.TempDir()
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	rep, err := Import(ctx, tdb, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: base,
		TargetDataDir: targetDir,
	})
	if err != nil || !rep.Reconciliation.Verified || rep.Skipped != 0 {
		t.Fatalf("R14-01 import failed: rep=%+v err=%v", rep, err)
	}

	var convIDs []string
	rows, err := tdb.Reader().QueryContext(ctx, `SELECT id FROM main.im_conversations ORDER BY id`)
	if err != nil {
		t.Fatalf("query convs: %v", err)
	}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			t.Fatalf("scan conv: %v", err)
		}
		convIDs = append(convIDs, id)
	}
	_ = rows.Close()
	if len(convIDs) != 1 || convIDs[0] != "g " {
		t.Fatalf("R14-01 expected single conversation ['g '], got %q", convIDs)
	}

	var memConv, msgConv string
	if err := tdb.Reader().QueryRowContext(ctx, `SELECT conversation_id FROM main.im_conversation_members`).Scan(&memConv); err != nil {
		t.Fatalf("query member conv: %v", err)
	}
	if err := tdb.Reader().QueryRowContext(ctx, `SELECT conversation_id FROM main.im_messages WHERE id = 'm1'`).Scan(&msgConv); err != nil {
		t.Fatalf("query msg conv: %v", err)
	}
	if memConv != "g " || msgConv != "g " {
		t.Fatalf("R14-01 split conversation: memConv=%q msgConv=%q (want 'g ')", memConv, msgConv)
	}
}

// TestR14_02_CrossBotDistinctEpochsWithTrailingSpacesNeverCorrupt reproduces Codex Round 14 R14-02:
// two bots with distinct sessions and epochs "ep" and "ep " MUST produce 2 distinct conversations with
// exact per-bot attribution (bot_bot1 vs bot_bot2), and contradictory mappings MUST fail.
func TestR14_02_CrossBotDistinctEpochsWithTrailingSpacesNeverCorrupt(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	legDB := filepath.Join(base, "gian.db")
	ldb := openSeeded121MigrationLegacyDB(t, legDB)

	_, err := ldb.Exec(`
		INSERT INTO sessions (id, executor, native_session_id, status, created_at, updated_at) VALUES
			('s1', 'claude', 'ns1', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z'),
			('s2', 'claude', 'ns2', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
		INSERT INTO pa_bots (id, name, instructions, agent_id, session_id, created_at) VALUES
			('bot1', 'Bot One', 'help', 'ag1', 's1', '2026-10-01T00:00:00Z'),
			('bot2', 'Bot Two', 'help', 'ag1', 's2', '2026-10-01T00:00:00Z');
		INSERT INTO pa_channel_epochs (bot_id, session_id, epoch) VALUES
			('bot1', 's1', 'ep'),
			('bot2', 's2', 'ep ');
		INSERT INTO pa_channel_entries (id, epoch, source_key, seq, scope, kind, created_at, revision, attention, body) VALUES
			('e1', 'ep',  'sk1', 1, 'channel', 'message', 1730000001000, 1, 'none', '{"text":"from bot1"}'),
			('e2', 'ep ', 'sk2', 2, 'channel', 'message', 1730000002000, 1, 'none', '{"text":"from bot2"}');
	`)
	if err != nil {
		t.Fatalf("seed R14-02: %v", err)
	}
	var wantConv1, wantConv2 string
	_ = ldb.QueryRow(`SELECT channel_id FROM pa_dm_lifetimes WHERE bot_id = 'bot1' AND session_id = 's1'`).Scan(&wantConv1)
	_ = ldb.QueryRow(`SELECT channel_id FROM pa_dm_lifetimes WHERE bot_id = 'bot2' AND session_id = 's2'`).Scan(&wantConv2)
	if wantConv1 == "" {
		wantConv1 = "pa-epoch:ep"
	}
	if wantConv2 == "" {
		wantConv2 = "pa-epoch:ep "
	}
	_ = ldb.Close()

	targetDir := t.TempDir()
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	rep, err := Import(ctx, tdb, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: base,
		TargetDataDir: targetDir,
	})
	if err != nil || !rep.Reconciliation.Verified {
		t.Fatalf("R14-02 import failed: rep=%+v err=%v", rep, err)
	}

	var c1, s1, c2, s2 string
	if err := tdb.Reader().QueryRowContext(ctx, `SELECT conversation_id, sender_member_id FROM main.im_messages WHERE id = 'pa-entry:e1'`).Scan(&c1, &s1); err != nil {
		t.Fatalf("query e1: %v", err)
	}
	if err := tdb.Reader().QueryRowContext(ctx, `SELECT conversation_id, sender_member_id FROM main.im_messages WHERE id = 'pa-entry:e2'`).Scan(&c2, &s2); err != nil {
		t.Fatalf("query e2: %v", err)
	}
	if c1 != wantConv1 || s1 != "bot_bot1" {
		t.Fatalf("R14-02 e1 misattributed: conv=%q sender=%q (want %q, bot_bot1)", c1, s1, wantConv1)
	}
	if c2 != wantConv2 || s2 != "bot_bot2" {
		t.Fatalf("R14-02 e2 misattributed: conv=%q sender=%q (want %q, bot_bot2)", c2, s2, wantConv2)
	}
	if c1 == c2 {
		t.Fatalf("R14-02 distinct bot epochs collided into single conversation %q", c1)
	}

	// Also verify contradictory epoch -> bot ownership fails closed!
	badDir := t.TempDir()
	badDB := filepath.Join(badDir, "bad.db")
	bdb, err := sql.Open("sqlite3", badDB)
	if err != nil {
		t.Fatalf("open bad: %v", err)
	}
	_, err = bdb.Exec(`
		CREATE TABLE pa_dm_lifetimes (bot_id TEXT, session_id TEXT, channel_id TEXT);
		CREATE TABLE pa_channel_epochs (bot_id TEXT, session_id TEXT, epoch TEXT);
		INSERT INTO pa_dm_lifetimes VALUES ('bot1', 's1', 'shared-dm'), ('bot2', 's2', 'shared-dm');
	`)
	if err != nil {
		t.Fatalf("seed bad: %v", err)
	}
	_ = bdb.Close()
	badTarget := t.TempDir()
	btdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(badTarget, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open bad target: %v", err)
	}
	defer btdb.Close()
	if _, err := Import(ctx, btdb, Options{LegacyDBPath: badDB, LegacyDataDir: badDir, TargetDataDir: badTarget}); !errors.Is(err, ErrReconciliationFailed) {
		t.Fatalf("R14-02 conflicting bot ownership expected ErrReconciliationFailed, got %v", err)
	}
}

// TestR14_03_BotIDTrailingSpaceCopiesExactMemoryAndNeverCollapsesTwoBots reproduces Codex Round 14 R14-03:
//  1. Legacy bot "b " copies CORRECT from bots/b /memory, NEVER SIBLING from bots/b/memory.
//  2. Two bots "b" and "b " remain two distinct bots with distinct memory copies.
//  3. Unsafe bot ID "../escape" fails closed with ErrSymlinkEscape (never silently skipped).
func TestR14_03_BotIDTrailingSpaceCopiesExactMemoryAndNeverCollapsesTwoBots(t *testing.T) {
	ctx := context.Background()

	t.Run("exact_memory_for_spaced_bot", func(t *testing.T) {
		base := t.TempDir()
		legDB := filepath.Join(base, "gian.db")
		ldb := openSeeded121MigrationLegacyDB(t, legDB)
		if _, err := ldb.Exec(`INSERT INTO pa_bots (id, name, instructions, agent_id, created_at) VALUES ('b ', 'Spaced Bot', 'help', 'ag1', '2026-10-01T00:00:00Z')`); err != nil {
			t.Fatalf("seed bot 'b ': %v", err)
		}
		_ = ldb.Close()

		if err := os.MkdirAll(filepath.Join(base, "bots", "b ", "memory"), 0o700); err != nil {
			t.Fatalf("mkdir bots/b /memory: %v", err)
		}
		if err := os.WriteFile(filepath.Join(base, "bots", "b ", "memory", "notes.md"), []byte("CORRECT"), 0o600); err != nil {
			t.Fatalf("write CORRECT: %v", err)
		}
		if err := os.MkdirAll(filepath.Join(base, "bots", "b", "memory"), 0o700); err != nil {
			t.Fatalf("mkdir bots/b/memory: %v", err)
		}
		if err := os.WriteFile(filepath.Join(base, "bots", "b", "memory", "notes.md"), []byte("SIBLING"), 0o600); err != nil {
			t.Fatalf("write SIBLING: %v", err)
		}

		targetDir := t.TempDir()
		tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
		if err != nil {
			t.Fatalf("open target: %v", err)
		}
		defer tdb.Close()

		rep, err := Import(ctx, tdb, Options{
			LegacyDBPath:  legDB,
			LegacyDataDir: base,
			TargetDataDir: targetDir,
			CopyBotMemory: true,
		})
		if err != nil || !rep.Reconciliation.Verified || !rep.FilesCopied {
			t.Fatalf("R14-03 import failed: rep=%+v err=%v", rep, err)
		}
		var gotID string
		if err := tdb.Reader().QueryRowContext(ctx, `SELECT id FROM main.pa_bots`).Scan(&gotID); err != nil || gotID != "b " {
			t.Fatalf("R14-03 expected bot id 'b ', got %q err=%v", gotID, err)
		}
		gotMem, err := os.ReadFile(filepath.Join(targetDir, "bots", "b ", "memory", "notes.md"))
		if err != nil || string(gotMem) != "CORRECT" {
			t.Fatalf("R14-03 expected CORRECT in bots/b /memory/notes.md, got %q err=%v", string(gotMem), err)
		}
		if _, err := os.Lstat(filepath.Join(targetDir, "bots", "b")); !os.IsNotExist(err) {
			t.Fatalf("R14-03 must NOT copy sibling bots/b directory!")
		}
	})

	t.Run("two_bots_b_and_b_space_never_collapse", func(t *testing.T) {
		base := t.TempDir()
		legDB := filepath.Join(base, "gian.db")
		ldb := openSeeded121MigrationLegacyDB(t, legDB)
		if _, err := ldb.Exec(`
			INSERT INTO pa_bots (id, name, instructions, agent_id, created_at) VALUES
				('b',  'Bot Plain',  'help', 'ag1', '2026-10-01T00:00:00Z'),
				('b ', 'Bot Spaced', 'help', 'ag1', '2026-10-01T00:00:00Z');
		`); err != nil {
			t.Fatalf("seed 2 bots: %v", err)
		}
		_ = ldb.Close()
		for id, body := range map[string]string{"b": "MEM_B", "b ": "MEM_B_SPACE"} {
			d := filepath.Join(base, "bots", id, "memory")
			if err := os.MkdirAll(d, 0o700); err != nil {
				t.Fatalf("mkdir %q: %v", d, err)
			}
			if err := os.WriteFile(filepath.Join(d, "m.txt"), []byte(body), 0o600); err != nil {
				t.Fatalf("write %q: %v", id, err)
			}
		}

		targetDir := t.TempDir()
		tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
		if err != nil {
			t.Fatalf("open target: %v", err)
		}
		defer tdb.Close()

		rep, err := Import(ctx, tdb, Options{
			LegacyDBPath:  legDB,
			LegacyDataDir: base,
			TargetDataDir: targetDir,
			CopyBotMemory: true,
		})
		if err != nil || !rep.Reconciliation.Verified || rep.Counts.Bots != 2 {
			t.Fatalf("R14-03 2-bot import failed: rep=%+v err=%v", rep, err)
		}
		var n int
		if err := tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.pa_bots`).Scan(&n); err != nil || n != 2 {
			t.Fatalf("R14-03 expected 2 distinct bots, got %d err=%v", n, err)
		}
		for id, want := range map[string]string{"b": "MEM_B", "b ": "MEM_B_SPACE"} {
			got, err := os.ReadFile(filepath.Join(targetDir, "bots", id, "memory", "m.txt"))
			if err != nil || string(got) != want {
				t.Fatalf("R14-03 bot %q memory mismatch: got %q want %q err=%v", id, string(got), want, err)
			}
		}
	})

	t.Run("unsafe_bot_id_fails_closed", func(t *testing.T) {
		base := t.TempDir()
		legDB := filepath.Join(base, "gian.db")
		ldb := openSeeded121MigrationLegacyDB(t, legDB)
		if _, err := ldb.Exec(`INSERT INTO pa_bots (id, name, instructions, agent_id, created_at) VALUES ('../escape', 'Bad Bot', 'help', 'ag1', '2026-10-01T00:00:00Z')`); err != nil {
			t.Fatalf("seed bad bot: %v", err)
		}
		_ = ldb.Close()

		targetDir := t.TempDir()
		tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
		if err != nil {
			t.Fatalf("open target: %v", err)
		}
		defer tdb.Close()

		for _, dry := range []bool{true, false} {
			rep, err := Import(ctx, tdb, Options{
				LegacyDBPath:  legDB,
				LegacyDataDir: base,
				TargetDataDir: targetDir,
				CopyBotMemory: true,
				DryRun:        dry,
			})
			if !errors.Is(err, ErrSymlinkEscape) {
				t.Fatalf("R14-03 unsafe bot id dry=%v expected ErrSymlinkEscape, got err=%v rep=%+v", dry, err, rep)
			}
			if rep != nil && rep.Reconciliation.Verified {
				t.Fatalf("R14-03 unsafe bot id dry=%v must NOT report Verified=true", dry)
			}
		}
	})
}

// TestR14_04_VerbatimSessionTurnEventIDsAndWhitespaceIDNeverDropped reproduces Codex Round 14 R14-04:
// session "s ", turn "t ", event "e ", and valid-schema whitespace event ID " " MUST ALL be preserved
// verbatim without renaming or dropping, and source-before-filter errors MUST fail closed!
func TestR14_04_VerbatimSessionTurnEventIDsAndWhitespaceIDNeverDropped(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	legDB := filepath.Join(base, "gian.db")
	ldb := openSeeded121MigrationLegacyDB(t, legDB)

	_, err := ldb.Exec(`
		INSERT INTO sessions (id, executor, native_session_id, status, created_at, updated_at)
		VALUES ('s ', 'claude', 'ns1', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
		INSERT INTO turns (id, session_id, turn_number, status, created_at)
		VALUES ('t ', 's ', 1, 'completed', '2026-10-01T00:00:00Z');
		INSERT INTO events (id, session_id, turn_id, call_id, type, data, created_at) VALUES
			('e ', 's ', 't ', '', 'message', '{"text":"spaced"}', '2026-10-01T00:00:01Z'),
			(' ',  's ', 't ', '', 'message', '{"text":"space-only-id"}', '2026-10-01T00:00:02Z');
	`)
	if err != nil {
		t.Fatalf("seed R14-04: %v", err)
	}
	_ = ldb.Close()

	targetDir := t.TempDir()
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	rep, err := Import(ctx, tdb, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: base,
		TargetDataDir: targetDir,
	})
	if err != nil || !rep.Reconciliation.Verified || rep.Skipped != 0 {
		t.Fatalf("R14-04 import failed: rep=%+v err=%v", rep, err)
	}
	if rep.Reconciliation.SourceEvents != 2 || rep.Reconciliation.TargetEvents != 2 {
		t.Fatalf("R14-04 expected 2/2 events, got %+v", rep.Reconciliation)
	}

	var gotSess, gotTurn string
	if err := tdb.Reader().QueryRowContext(ctx, `SELECT id FROM main.sessions`).Scan(&gotSess); err != nil || gotSess != "s " {
		t.Fatalf("R14-04 session id = %q, want 's ' (err=%v)", gotSess, err)
	}
	if err := tdb.Reader().QueryRowContext(ctx, `SELECT id FROM main.turns`).Scan(&gotTurn); err != nil || gotTurn != "t " {
		t.Fatalf("R14-04 turn id = %q, want 't ' (err=%v)", gotTurn, err)
	}
	for _, wantEv := range []string{"e ", " "} {
		var sID, tID string
		if err := tdb.Reader().QueryRowContext(ctx, `SELECT session_id, turn_id FROM main.events WHERE id = ?`, wantEv).Scan(&sID, &tID); err != nil {
			t.Fatalf("R14-04 missing verbatim event %q: %v", wantEv, err)
		}
		if sID != "s " || tID != "t " {
			t.Fatalf("R14-04 event %q wrong FK (%q, %q)", wantEv, sID, tID)
		}
	}

	// Verify an invalid/empty-id event row fails closed (never silently skipped with Verified=true!)
	badDir := t.TempDir()
	badDB := filepath.Join(badDir, "bad.db")
	bdb, err := sql.Open("sqlite3", badDB)
	if err != nil {
		t.Fatalf("open bad: %v", err)
	}
	_, err = bdb.Exec(`
		CREATE TABLE sessions (id TEXT, executor TEXT, status TEXT, created_at TEXT, updated_at TEXT);
		CREATE TABLE turns (id TEXT, session_id TEXT, turn_number INTEGER, status TEXT, created_at TEXT, started_at TEXT);
		CREATE TABLE events (id TEXT, session_id TEXT, turn_id TEXT, type TEXT, data TEXT, sequence INTEGER, created_at TEXT);
		INSERT INTO sessions VALUES ('s1', 'claude', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
		INSERT INTO turns VALUES ('t1', 's1', 1, 'completed', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
		INSERT INTO events VALUES ('', 's1', 't1', 'message', '{}', 1, '2026-10-01T00:00:01Z');
	`)
	if err != nil {
		t.Fatalf("seed bad: %v", err)
	}
	_ = bdb.Close()
	btDir := t.TempDir()
	btdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(btDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open bad target: %v", err)
	}
	defer btdb.Close()
	if badRep, badErr := Import(ctx, btdb, Options{LegacyDBPath: badDB, LegacyDataDir: badDir, TargetDataDir: btDir}); !errors.Is(badErr, ErrInvalidLegacyData) || (badRep != nil && badRep.Reconciliation.Verified) {
		t.Fatalf("R14-04 empty event id expected ErrInvalidLegacyData + Verified=false, got err=%v rep=%+v", badErr, badRep)
	}
}

// TestR14_05_InjectiveCompositeKeysNeverCollideAcrossDotsSpacesColons reproduces Codex Round 14 R14-05:
// read cursors (ep, owner, owner.y) vs (ep.owner, owner, y), quota scopes (ag, a.b) vs (ag.a, b),
// and trace/interaction tuples (s, a:b) vs (s:a, b) MUST NEVER collide!
func TestR14_05_InjectiveCompositeKeysNeverCollideAcrossDotsSpacesColons(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	legDB := filepath.Join(base, "gian.db")
	ldb := openSeeded121MigrationLegacyDB(t, legDB)

	_, err := ldb.Exec(`
		INSERT INTO sessions (id, executor, native_session_id, status, created_at, updated_at) VALUES
			('s',   'claude', 'ns1', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z'),
			('s:a', 'claude', 'ns2', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
		INSERT INTO trace_events (session_id, event_id, stream_id, method, sequence, data, emitted_at) VALUES
			('s',   'a:b', 'st1', 'm1', 1, '{"v":1}', '2026-10-01T00:00:01Z'),
			('s:a', 'b',   'st2', 'm2', 1, '{"v":2}', '2026-10-01T00:00:02Z');
		INSERT INTO proxy_interactions (session_id, interaction_id, response_id, created_at) VALUES
			('s',   'a:b', 'resp1', '2026-10-01T00:00:01Z'),
			('s:a', 'b',   'resp2', '2026-10-01T00:00:02Z');
		INSERT INTO pa_bots (id, name, instructions, agent_id, session_id, created_at) VALUES
			('b1', 'Bot1', 'help', 'ag',   's',   '2026-10-01T00:00:00Z'),
			('b2', 'Bot2', 'help', 'ag.a', 's:a', '2026-10-01T00:00:00Z');
		INSERT INTO pa_channel_epochs (bot_id, session_id, epoch) VALUES
			('b1', 's',   'ep'),
			('b2', 's:a', 'ep.owner');
		INSERT INTO pa_channel_entries (id, epoch, source_key, seq, scope, kind, created_at, revision, attention, body) VALUES
			('owner.y', 'ep',       'sk1', 1, 'channel', 'message', 1730000001000, 1, 'none', '{"text":"root1"}'),
			('y',       'ep.owner', 'sk2', 2, 'channel', 'message', 1730000002000, 1, 'none', '{"text":"root2"}');
		INSERT INTO pa_channel_reads (epoch, actor_id, scope_key, read_through, delivered_through, changed_revision) VALUES
			('ep',       'owner', 'owner.y', 1, 1, 10),
			('ep.owner', 'owner', 'y',       2, 2, 20);
	`)
	if err != nil {
		t.Fatalf("seed R14-05: %v", err)
	}
	var convEP1, convEP2 string
	_ = ldb.QueryRow(`SELECT channel_id FROM pa_dm_lifetimes WHERE bot_id = 'b1' AND session_id = 's'`).Scan(&convEP1)
	_ = ldb.QueryRow(`SELECT channel_id FROM pa_dm_lifetimes WHERE bot_id = 'b2' AND session_id = 's:a'`).Scan(&convEP2)
	if convEP1 == "" {
		convEP1 = "pa-epoch:ep"
	}
	if convEP2 == "" {
		convEP2 = "pa-epoch:ep.owner"
	}
	_ = ldb.Close()

	// Seed colliding dot-separated agent IDs via agents.json + official_quota_snapshots
	if err := os.WriteFile(filepath.Join(base, "agents.json"), []byte(`{
		"agents": [
			{"id":"ag","name":"Ag","pluginId":"claude","executor":"claude"},
			{"id":"ag.a","name":"AgA","pluginId":"claude","executor":"claude"}
		]
	}`), 0o600); err != nil {
		t.Fatalf("write agents.json: %v", err)
	}
	ldb2, err := sql.Open("sqlite3", legDB)
	if err != nil {
		t.Fatalf("reopen legDB: %v", err)
	}
	_, err = ldb2.Exec(`
		INSERT INTO official_quota_snapshots (scope_key, agent_id, plugin_id, label, eligibility, status, fetched_at, windows_json, balances_json, updated_at) VALUES
			('a.b', 'ag',   'claude', 'First',  'eligible', 'ready',        1730000001000, '[]', '[]', 1730000001000),
			('b',   'ag.a', 'claude', 'Second', 'eligible', 'rate_limited', 1730000002000, '[]', '[]', 1730000002000);
	`)
	if err != nil {
		t.Fatalf("seed quotas R14-05: %v", err)
	}
	_ = ldb2.Close()

	targetDir := t.TempDir()
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	rep, err := Import(ctx, tdb, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: base,
		TargetDataDir: targetDir,
	})
	if err != nil || !rep.Reconciliation.Verified {
		t.Fatalf("R14-05 import failed: rep=%+v err=%v", rep, err)
	}

	// Verify BOTH colliding read cursors survived distinctly!
	rc1, ok1, _ := tdb.Settings().GetRaw(ctx, legacyMetaPrefix+"pa_channel_read."+encodeCompositeKey("ep", "owner", "owner.y"))
	rc2, ok2, _ := tdb.Settings().GetRaw(ctx, legacyMetaPrefix+"pa_channel_read."+encodeCompositeKey("ep.owner", "owner", "y"))
	if !ok1 || !ok2 || !strings.Contains(rc1, `"changed_revision":10`) || !strings.Contains(rc2, `"changed_revision":20`) {
		t.Fatalf("R14-05 read cursor composite key collision! rc1=(%v,%s) rc2=(%v,%s)", ok1, rc1, ok2, rc2)
	}
	tr1, okt1, _ := tdb.Settings().GetRaw(ctx, legacyMetaPrefix+"pa_thread_read."+encodeCompositeKey(convEP1, "owner.y", localOwnerMemberID))
	tr2, okt2, _ := tdb.Settings().GetRaw(ctx, legacyMetaPrefix+"pa_thread_read."+encodeCompositeKey(convEP2, "y", localOwnerMemberID))
	if !okt1 || !okt2 || !strings.Contains(tr1, `"pa-entry:owner.y"`) || !strings.Contains(tr2, `"pa-entry:y"`) {
		t.Fatalf("R14-05 thread cursor composite key collision! tr1=(%v,%s) tr2=(%v,%s)", okt1, tr1, okt2, tr2)
	}
	// Verify BOTH colliding quota scopes survived!
	q1, okq1, _ := tdb.Settings().GetRaw(ctx, legacyMetaPrefix+"official_quota."+encodeCompositeKey("ag", "a.b"))
	q2, okq2, _ := tdb.Settings().GetRaw(ctx, legacyMetaPrefix+"official_quota."+encodeCompositeKey("ag.a", "b"))
	if !okq1 || !okq2 || !strings.Contains(q1, `"status":"ready"`) || !strings.Contains(q2, `"status":"rate_limited"`) {
		t.Fatalf("R14-05 quota composite key collision! q1=(%v,%s) q2=(%v,%s)", okq1, q1, okq2, q2)
	}
	// Verify BOTH colliding proxy_interactions survived and trace_events were skipped (P0-2a)!
	if rep.Reconciliation.TargetTraces != 0 || rep.Reconciliation.TargetInteractions != 2 {
		t.Fatalf("R14-05 interaction composite key collision or unexpected traces: %+v", rep.Reconciliation)
	}
}

// TestR14_06_PreExistingLosslessMetadataNeverSilentlyOverwritten reproduces Codex Round 14 R14-06:
// pre-existing divergent import.legacy_meta.session.s or import.legacy_meta.im_message.m values in
// target DB MUST fail closed with ErrReconciliationFailed on BOTH ordinary import and --force
// without overwriting the pre-existing values!
func TestR14_06_PreExistingLosslessMetadataNeverSilentlyOverwritten(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	legDB := filepath.Join(base, "gian.db")
	ldb := openSeeded121MigrationLegacyDB(t, legDB)

	_, err := ldb.Exec(`
		INSERT INTO sessions (id, executor, native_session_id, status, queue_revision, created_at, updated_at)
		VALUES ('s', 'claude', 'ns1', 'idle', 7, '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
		INSERT INTO pa_conversations (id, kind, creator_kind, creator_id, created_at)
		VALUES ('g', 'group', 'owner', 'owner-local', 1730000000000);
		INSERT INTO pa_group_rooms (channel_id, epoch, title) VALUES ('g', 'ep-g', 'Group');
		INSERT INTO pa_group_messages (id, channel_id, epoch, root_id, created_at, author_kind, author_id, author_name, text, mentioned, attachments, also_send, context_items)
		VALUES ('m', 'g', 'ep-g', NULL, 1730000001000, 'owner', 'owner-local', 'Owner', 'hi', '[]', '[]', 0, '[{"type":"note"}]');
	`)
	if err != nil {
		t.Fatalf("seed R14-06: %v", err)
	}
	_ = ldb.Close()

	for _, metaKey := range []string{
		legacyMetaPrefix + "session.s",
		legacyMetaPrefix + "im_message.m",
	} {
		t.Run(metaKey, func(t *testing.T) {
			targetDir := t.TempDir()
			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			defer tdb.Close()

			const preVal = `{"preexisting":"do-not-clobber"}`
			if _, err := tdb.Writer().ExecContext(ctx, `INSERT INTO main.config (key, value, updated_at) VALUES (?, ?, datetime('now'))`, metaKey, preVal); err != nil {
				t.Fatalf("seed pre-existing meta: %v", err)
			}

			for _, force := range []bool{false, true} {
				rep, impErr := Import(ctx, tdb, Options{
					LegacyDBPath:  legDB,
					LegacyDataDir: base,
					TargetDataDir: targetDir,
					Force:         force,
				})
				if !errors.Is(impErr, ErrReconciliationFailed) {
					t.Fatalf("R14-06 %s force=%v expected ErrReconciliationFailed, got err=%v rep=%+v", metaKey, force, impErr, rep)
				}
				if rep != nil && rep.Reconciliation.Verified {
					t.Fatalf("R14-06 %s force=%v must NOT report Verified=true", metaKey, force)
				}
				var gotVal string
				if err := tdb.Reader().QueryRowContext(ctx, `SELECT value FROM main.config WHERE key = ?`, metaKey).Scan(&gotVal); err != nil || gotVal != preVal {
					t.Fatalf("R14-06 %s force=%v overwrote pre-existing value! got=%q want=%q err=%v", metaKey, force, gotVal, preVal, err)
				}
			}
		})
	}
}

// TestR14_07_OrdinaryRetryVerifiesFullCommittedTargetAndCatchesTampering reproduces Codex Round 14 R14-07:
// mutating im_message_attachments.m (or deleting/mutating any imported row or metadata) MUST cause
// an ORDINARY retry (Force=false, DryRun=false) to fail closed with ErrReconciliationFailed instead
// of blindly trusting completion markers and returning AlreadyImported=true, Verified=true!
func TestR14_07_OrdinaryRetryVerifiesFullCommittedTargetAndCatchesTampering(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	legDB := filepath.Join(base, "gian.db")
	ldb := openSeeded121MigrationLegacyDB(t, legDB)

	attDir := filepath.Join(base, "attachments", "channels", "g")
	if err := os.MkdirAll(attDir, 0o700); err != nil {
		t.Fatalf("mkdir attDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(attDir, "doc.txt"), []byte("attachment-body"), 0o600); err != nil {
		t.Fatalf("write att: %v", err)
	}

	_, err := ldb.Exec(`
		INSERT INTO sessions (id, executor, native_session_id, status, created_at, updated_at)
		VALUES ('s1', 'claude', 'ns1', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
		INSERT INTO turns (id, session_id, turn_number, status, created_at)
		VALUES ('t1', 's1', 1, 'completed', '2026-10-01T00:00:00Z');
		INSERT INTO events (id, session_id, turn_id, call_id, type, data, created_at)
		VALUES ('e1', 's1', 't1', '', 'message', '{"text":"hello"}', '2026-10-01T00:00:01Z');
		INSERT INTO pa_conversations (id, kind, creator_kind, creator_id, created_at)
		VALUES ('g', 'group', 'owner', 'owner-local', 1730000000000);
		INSERT INTO pa_group_rooms (channel_id, epoch, title) VALUES ('g', 'ep-g', 'Group');
		INSERT INTO pa_group_messages (id, channel_id, epoch, root_id, created_at, author_kind, author_id, author_name, text, mentioned, attachments, also_send)
		VALUES ('m', 'g', 'ep-g', NULL, 1730000001000, 'owner', 'owner-local', 'Owner', 'check doc', '[]', '[]', 0);
		INSERT INTO pa_group_attachments (id, channel_id, epoch, message_id, storage_path, mime, size, name, created_at)
		VALUES ('a', 'g', 'ep-g', 'm', 'attachments/channels/g/doc.txt', 'text/plain', 15, 'doc.txt', 1730000001000);
	`)
	if err != nil {
		t.Fatalf("seed R14-07: %v", err)
	}
	_ = ldb.Close()

	tamperCases := []struct {
		name      string
		tamperSQL string
		args      []any
	}{
		{
			name:      "tampered_im_message_attachments",
			tamperSQL: `UPDATE main.config SET value = '{"attachment_ids":["nonexistent"],"message_id":"m"}' WHERE key = ?`,
			args:      []any{legacyMetaPrefix + "im_message_attachments.m"},
		},
		{
			name:      "tampered_pa_group_attachment",
			tamperSQL: `UPDATE main.config SET value = '{"id":"a","name":"corrupted.txt"}' WHERE key = ?`,
			args:      []any{legacyMetaPrefix + "pa_group_attachment.a"},
		},
		{
			name:      "deleted_committed_event_row",
			tamperSQL: `DELETE FROM main.events WHERE id = 'e1'`,
		},
		{
			name:      "tampered_im_message_body",
			tamperSQL: `UPDATE main.im_messages SET body = 'tampered' WHERE id = 'm'`,
		},
	}

	for _, tc := range tamperCases {
		t.Run(tc.name, func(t *testing.T) {
			targetDir := t.TempDir()
			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			defer tdb.Close()

			// 1. Clean initial import succeeds
			rep1, err := Import(ctx, tdb, Options{
				LegacyDBPath:  legDB,
				LegacyDataDir: base,
				TargetDataDir: targetDir,
			})
			if err != nil || !rep1.Reconciliation.Verified {
				t.Fatalf("initial import failed: rep=%+v err=%v", rep1, err)
			}
			// 2. Clean ordinary retry returns AlreadyImported=true, Verified=true
			rep2, err := Import(ctx, tdb, Options{
				LegacyDBPath:  legDB,
				LegacyDataDir: base,
				TargetDataDir: targetDir,
			})
			if err != nil || !rep2.AlreadyImported || !rep2.Reconciliation.Verified {
				t.Fatalf("clean ordinary retry failed: rep=%+v err=%v", rep2, err)
			}
			// 3. Apply tampering directly to committed target DB
			if _, err := tdb.Writer().ExecContext(ctx, tc.tamperSQL, tc.args...); err != nil {
				t.Fatalf("apply tamper %s: %v", tc.name, err)
			}
			// 4. Retry with ForceReverify=true MUST FAIL CLOSED on committed target tampering (P2-1)!
			rep3, retryErr := Import(ctx, tdb, Options{
				LegacyDBPath:  legDB,
				LegacyDataDir: base,
				TargetDataDir: targetDir,
				ForceReverify: true,
			})
			if !errors.Is(retryErr, ErrReconciliationFailed) {
				t.Fatalf("R14-07 %s ForceReverify retry expected ErrReconciliationFailed, got err=%v rep=%+v", tc.name, retryErr, rep3)
			}
			if rep3 != nil && (rep3.AlreadyImported || rep3.Reconciliation.Verified) {
				t.Fatalf("R14-07 %s ForceReverify retry must NOT report AlreadyImported or Verified; got %+v", tc.name, rep3)
			}
		})
	}
}

// TestR15_01_DMNeverMergesIntoGroupChannel reproduces Codex Round 15 R15-01:
//  1. An epoch without a lifetime whose synthesized ID "pa-epoch:<ep>" collides with an existing group
//     channel MUST fail closed (never merge DM and group messages into one channel).
//  2. A DM lifetime referencing an existing group channel MUST fail closed.
//  3. A DM epoch colliding with a pre-existing target DB group channel MUST fail closed.
func TestR15_01_DMNeverMergesIntoGroupChannel(t *testing.T) {
	ctx := context.Background()

	t.Run("synthesized_epoch_collides_with_group", func(t *testing.T) {
		base := t.TempDir()
		legDB := filepath.Join(base, "gian.db")
		ldb := openSeeded121MigrationLegacyDB(t, legDB)
		_, err := ldb.Exec(`
			INSERT INTO sessions (id, executor, native_session_id, status, created_at, updated_at)
			VALUES ('s1', 'claude', 'ns1', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
			INSERT INTO pa_bots (id, name, instructions, agent_id, created_at) VALUES ('b1', 'Bot1', 'help', 'ag1', '2026-10-01T00:00:00Z');
			INSERT INTO pa_conversations (id, kind, creator_kind, creator_id, created_at)
			VALUES ('pa-epoch:ep', 'group', 'owner', 'owner-local', 1730000000000);
			INSERT INTO pa_group_rooms (channel_id, epoch, title) VALUES ('pa-epoch:ep', 'g-ep', 'Group');
			INSERT INTO pa_group_messages (id, channel_id, epoch, root_id, created_at, author_kind, author_id, author_name, text, mentioned, attachments, also_send)
			VALUES ('gm1', 'pa-epoch:ep', 'g-ep', NULL, 1730000001000, 'owner', 'owner-local', 'Owner', 'group msg', '[]', '[]', 0);
			INSERT INTO pa_channel_epochs (bot_id, session_id, epoch) VALUES ('b1', 's1', 'ep');
			INSERT INTO pa_channel_entries (id, epoch, source_key, seq, scope, kind, created_at, revision, attention, body)
			VALUES ('dm1', 'ep', 'sk1', 1, 'channel', 'message', 1730000002000, 1, 'none', '{"text":"private dm","author":"owner"}');
		`)
		if err != nil {
			t.Fatalf("seed legacy: %v", err)
		}
		_ = ldb.Close()

		for _, dry := range []bool{true, false} {
			targetDir := t.TempDir()
			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			rep, impErr := Import(ctx, tdb, Options{
				LegacyDBPath:  legDB,
				LegacyDataDir: base,
				TargetDataDir: targetDir,
				DryRun:        dry,
			})
			if !errors.Is(impErr, ErrReconciliationFailed) {
				t.Fatalf("R15-01 synthesized collision dry=%v expected ErrReconciliationFailed, got err=%v rep=%+v", dry, impErr, rep)
			}
			if rep != nil && rep.Reconciliation.Verified {
				t.Fatalf("R15-01 dry=%v must NOT report Verified=true: %+v", dry, rep)
			}
			var convCount int
			if err := tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.im_conversations`).Scan(&convCount); err != nil {
				t.Fatalf("count convs: %v", err)
			}
			if convCount != 0 {
				t.Fatalf("R15-01 dry=%v committed %d conversations on collision", dry, convCount)
			}
			_ = tdb.Close()
		}
	})

	t.Run("dm_lifetime_references_existing_group", func(t *testing.T) {
		base := t.TempDir()
		legDB := filepath.Join(base, "gian.db")
		ldb := openSeeded121MigrationLegacyDB(t, legDB)
		_, err := ldb.Exec(`
			INSERT INTO pa_bots (id, name, instructions, agent_id, created_at) VALUES ('b1', 'Bot1', 'help', 'ag1', '2026-10-01T00:00:00Z');
			INSERT INTO pa_conversations (id, kind, creator_kind, creator_id, created_at)
			VALUES ('grp-1', 'group', 'owner', 'owner-local', 1730000000000);
			INSERT INTO pa_group_rooms (channel_id, epoch, title) VALUES ('grp-1', 'g-ep', 'Group One');
			INSERT INTO pa_dm_lifetimes (bot_id, session_id, channel_id) VALUES ('b1', 's1', 'grp-1');
		`)
		if err != nil {
			t.Fatalf("seed legacy: %v", err)
		}
		_ = ldb.Close()

		for _, dry := range []bool{true, false} {
			targetDir := t.TempDir()
			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			rep, impErr := Import(ctx, tdb, Options{
				LegacyDBPath:  legDB,
				LegacyDataDir: base,
				TargetDataDir: targetDir,
				DryRun:        dry,
			})
			if !errors.Is(impErr, ErrReconciliationFailed) {
				t.Fatalf("R15-01 dm_lifetime->group dry=%v expected ErrReconciliationFailed, got err=%v rep=%+v", dry, impErr, rep)
			}
			if rep != nil && rep.Reconciliation.Verified {
				t.Fatalf("R15-01 dry=%v must NOT report Verified=true: %+v", dry, rep)
			}
			_ = tdb.Close()
		}
	})

	t.Run("preexisting_target_group_collides_with_dm_epoch", func(t *testing.T) {
		base := t.TempDir()
		legDB := filepath.Join(base, "gian.db")
		ldb := openSeeded121MigrationLegacyDB(t, legDB)
		_, err := ldb.Exec(`
			INSERT INTO sessions (id, executor, native_session_id, status, created_at, updated_at)
			VALUES ('s1', 'claude', 'ns1', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
			INSERT INTO pa_bots (id, name, instructions, agent_id, created_at) VALUES ('b1', 'Bot1', 'help', 'ag1', '2026-10-01T00:00:00Z');
			INSERT INTO pa_channel_epochs (bot_id, session_id, epoch) VALUES ('b1', 's1', 'ep');
			INSERT INTO pa_channel_entries (id, epoch, source_key, seq, scope, kind, created_at, revision, attention, body)
			VALUES ('dm1', 'ep', 'sk1', 1, 'channel', 'message', 1730000002000, 1, 'none', '{"text":"private dm","author":"owner"}');
		`)
		if err != nil {
			t.Fatalf("seed legacy: %v", err)
		}
		_ = ldb.Close()

		targetDir := t.TempDir()
		tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
		if err != nil {
			t.Fatalf("open target: %v", err)
		}
		defer tdb.Close()
		_, err = tdb.Writer().ExecContext(ctx, `
			INSERT INTO main.im_conversations (id, remote_id, kind, name, topic, dm_key, sync_state, created_at, updated_at)
			VALUES ('pa-epoch:ep', NULL, 'channel', 'Existing Group', '', NULL, 'local_only', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z')
		`)
		if err != nil {
			t.Fatalf("seed target conv: %v", err)
		}
		rep, impErr := Import(ctx, tdb, Options{
			LegacyDBPath:  legDB,
			LegacyDataDir: base,
			TargetDataDir: targetDir,
		})
		if !errors.Is(impErr, ErrReconciliationFailed) {
			t.Fatalf("R15-01 target group collision expected ErrReconciliationFailed, got err=%v rep=%+v", impErr, rep)
		}
	})
}

// TestR15_02_CaseInsensitiveCrossBotMemoryIsolation reproduces Codex Round 15 R15-02:
//  1. Pre-existing target bots/B/memory/own + legacy bot "b" with bots/b/memory/from-b MUST fail
//     closed on case-insensitive filesystems BEFORE DB commit without writing into bots/B/memory.
//  2. Single source bot "b" (without bots/b/memory) with sibling source dir bots/B/memory/other
//     MUST NOT copy B's files into target!
func TestR15_02_CaseInsensitiveCrossBotMemoryIsolation(t *testing.T) {
	ctx := context.Background()

	t.Run("target_preexisting_different_case_bot_never_contaminated", func(t *testing.T) {
		legacyDir := t.TempDir()
		legDB := filepath.Join(legacyDir, "gian.db")
		ldb := openSeeded121MigrationLegacyDB(t, legDB)
		if _, err := ldb.Exec(`INSERT INTO pa_bots (id, name, instructions, agent_id, created_at) VALUES ('b', 'BotLower', 'help', 'ag1', '2026-10-01T00:00:00Z')`); err != nil {
			t.Fatalf("seed bot: %v", err)
		}
		_ = ldb.Close()

		srcMem := filepath.Join(legacyDir, "bots", "b", "memory")
		if err := os.MkdirAll(srcMem, 0o700); err != nil {
			t.Fatalf("mkdir srcMem: %v", err)
		}
		if err := os.WriteFile(filepath.Join(srcMem, "from-b.md"), []byte("FROM-LOWER-B"), 0o600); err != nil {
			t.Fatalf("write src mem: %v", err)
		}

		targetDir := t.TempDir()
		if !isCaseInsensitiveDir(targetDir) {
			t.Skip("case-sensitive filesystem; macOS APFS case-folding probe not applicable")
		}
		dstBMem := filepath.Join(targetDir, "bots", "B", "memory")
		if err := os.MkdirAll(dstBMem, 0o700); err != nil {
			t.Fatalf("mkdir dstBMem: %v", err)
		}
		if err := os.WriteFile(filepath.Join(dstBMem, "own"), []byte("OWN-UPPER-B"), 0o600); err != nil {
			t.Fatalf("write own: %v", err)
		}

		for _, dry := range []bool{true, false} {
			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, fmt.Sprintf("gian-v2-%t.db", dry))})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			rep, impErr := Import(ctx, tdb, Options{
				LegacyDBPath:  legDB,
				LegacyDataDir: legacyDir,
				TargetDataDir: targetDir,
				CopyBotMemory: true,
				DryRun:        dry,
			})
			if !errors.Is(impErr, ErrFileConflict) {
				t.Fatalf("R15-02 dry=%v pre-existing bots/B vs legacy b expected ErrFileConflict, got err=%v rep=%+v", dry, impErr, rep)
			}
			if rep != nil && (rep.DBImported || rep.FilesCopied || rep.Reconciliation.Verified) {
				t.Fatalf("R15-02 dry=%v must fail BEFORE DB commit & copy; got %+v", dry, rep)
			}
			var botCount, markerCount int
			_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.pa_bots`).Scan(&botCount)
			_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.config WHERE key LIKE 'import.%'`).Scan(&markerCount)
			if botCount != 0 || markerCount != 0 {
				t.Fatalf("R15-02 dry=%v persisted botCount=%d markerCount=%d on collision", dry, botCount, markerCount)
			}
			// Verify bots/B/memory still contains ONLY "own" and NEVER "from-b.md"!
			entries, err := os.ReadDir(dstBMem)
			if err != nil {
				t.Fatalf("readdir dstBMem: %v", err)
			}
			if len(entries) != 1 || entries[0].Name() != "own" {
				t.Fatalf("R15-02 dry=%v contaminated pre-existing bots/B/memory: %v", dry, entries)
			}
			_ = tdb.Close()
		}
	})

	t.Run("source_sibling_different_case_dir_never_read_as_bot_b", func(t *testing.T) {
		legacyDir := t.TempDir()
		legDB := filepath.Join(legacyDir, "gian.db")
		ldb := openSeeded121MigrationLegacyDB(t, legDB)
		if _, err := ldb.Exec(`INSERT INTO pa_bots (id, name, instructions, agent_id, created_at) VALUES ('b', 'BotLower', 'help', 'ag1', '2026-10-01T00:00:00Z')`); err != nil {
			t.Fatalf("seed bot: %v", err)
		}
		_ = ldb.Close()

		// Only bots/B/memory/other exists on source (NO exact bots/b/memory)!
		siblingMem := filepath.Join(legacyDir, "bots", "B", "memory")
		if err := os.MkdirAll(siblingMem, 0o700); err != nil {
			t.Fatalf("mkdir siblingMem: %v", err)
		}
		if err := os.WriteFile(filepath.Join(siblingMem, "other"), []byte("WRONG-SIBLING-B"), 0o600); err != nil {
			t.Fatalf("write sibling file: %v", err)
		}

		targetDir := t.TempDir()
		tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
		if err != nil {
			t.Fatalf("open target: %v", err)
		}
		defer tdb.Close()

		rep, impErr := Import(ctx, tdb, Options{
			LegacyDBPath:  legDB,
			LegacyDataDir: legacyDir,
			TargetDataDir: targetDir,
			CopyBotMemory: true,
		})
		if impErr != nil || !rep.Reconciliation.Verified {
			t.Fatalf("R15-02 source sibling B import failed: rep=%+v err=%v", rep, impErr)
		}
		if rep.Counts.BotMemoryFiles != 0 {
			t.Fatalf("R15-02 expected 0 copied memory files (must NOT read sibling bots/B as bots/b), got %d", rep.Counts.BotMemoryFiles)
		}
		if _, err := os.Stat(filepath.Join(targetDir, "bots", "b")); !os.IsNotExist(err) {
			t.Fatalf("R15-02 must NOT create target bots/b from sibling source bots/B, stat err=%v", err)
		}
	})
}

// TestR15_03_BotNamedOwnerAttributedToBotMemberNotHumanOwner reproduces Codex Round 15 R15-03:
// A bot with id="owner" whose membership and group message carry explicit actor_kind='bot' /
// author_kind='bot' MUST resolve to bot_owner (NEVER local-owner), while human owner
// entries with actor_kind='owner' / author_kind='owner' still resolve to local-owner.
func TestR15_03_BotNamedOwnerAttributedToBotMemberNotHumanOwner(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	legDB := filepath.Join(base, "gian.db")
	ldb := openSeeded121MigrationLegacyDB(t, legDB)
	_, err := ldb.Exec(`
		INSERT INTO pa_bots (id, name, instructions, agent_id, created_at) VALUES ('owner', 'OwnerBot', 'help', 'ag1', '2026-10-01T00:00:00Z');
		INSERT INTO pa_conversations (id, kind, creator_kind, creator_id, created_at)
		VALUES ('grp-own', 'group', 'owner', 'owner-local', 1730000000000);
		INSERT INTO pa_group_rooms (channel_id, epoch, title) VALUES ('grp-own', 'ep-own', 'Owner Group');
		INSERT INTO pa_conversation_members (channel_id, actor_kind, actor_id, generation, active) VALUES
			('grp-own', 'owner', 'owner-local', 1, 1),
			('grp-own', 'bot', 'owner', 1, 1);
		INSERT INTO pa_group_messages (id, channel_id, epoch, root_id, created_at, author_kind, author_id, author_name, text, mentioned, attachments, also_send) VALUES
			('m-human', 'grp-own', 'ep-own', NULL, 1730000001000, 'owner', 'owner', 'Human Owner', 'from human', '[]', '[]', 0),
			('m-bot',   'grp-own', 'ep-own', NULL, 1730000002000, 'bot',   'owner', 'OwnerBot',    'from bot',   '[]', '[]', 0);
	`)
	if err != nil {
		t.Fatalf("seed legacy: %v", err)
	}
	_ = ldb.Close()

	targetDir := t.TempDir()
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	rep, impErr := Import(ctx, tdb, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: base,
		TargetDataDir: targetDir,
	})
	if impErr != nil || !rep.Reconciliation.Verified {
		t.Fatalf("R15-03 import failed: rep=%+v err=%v", rep, impErr)
	}

	var humanSender, botSender string
	if err := tdb.Reader().QueryRowContext(ctx, `SELECT sender_member_id FROM main.im_messages WHERE id = 'm-human'`).Scan(&humanSender); err != nil {
		t.Fatalf("query m-human: %v", err)
	}
	if err := tdb.Reader().QueryRowContext(ctx, `SELECT sender_member_id FROM main.im_messages WHERE id = 'm-bot'`).Scan(&botSender); err != nil {
		t.Fatalf("query m-bot: %v", err)
	}
	if humanSender != localOwnerMemberID {
		t.Fatalf("R15-03 m-human expected %q, got %q", localOwnerMemberID, humanSender)
	}
	if botSender != "bot_owner" {
		t.Fatalf("R15-03 m-bot expected %q, got %q (bot message was misattributed to human owner!)", "bot_owner", botSender)
	}

	var botMemberCount int
	if err := tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.im_conversation_members WHERE conversation_id = 'grp-own' AND member_id = 'bot_owner'`).Scan(&botMemberCount); err != nil {
		t.Fatalf("query bot membership: %v", err)
	}
	if botMemberCount != 1 {
		t.Fatalf("R15-03 expected bot_owner membership in grp-own, got %d", botMemberCount)
	}

	// Also verify unrecognized actor_kind fails closed with ErrInvalidLegacyData.
	badDir := t.TempDir()
	badDB := filepath.Join(badDir, "gian.db")
	rawBad, err := sql.Open("sqlite3", badDB)
	if err != nil {
		t.Fatalf("open bad db: %v", err)
	}
	_, err = rawBad.Exec(`
		CREATE TABLE pa_conversations (id TEXT PRIMARY KEY, kind TEXT NOT NULL, created_at INTEGER);
		CREATE TABLE pa_conversation_members (channel_id TEXT NOT NULL, actor_kind TEXT NOT NULL, actor_id TEXT NOT NULL, active INTEGER DEFAULT 1, generation INTEGER DEFAULT 1);
		INSERT INTO pa_conversations VALUES ('g1', 'group', 1730000000000);
		INSERT INTO pa_conversation_members VALUES ('g1', 'alien', 'x1', 1, 1);
	`)
	if err != nil {
		t.Fatalf("seed bad actor_kind: %v", err)
	}
	_ = rawBad.Close()

	badTarget := t.TempDir()
	badTDB, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(badTarget, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open bad target: %v", err)
	}
	defer badTDB.Close()
	if _, err := Import(ctx, badTDB, Options{LegacyDBPath: badDB, LegacyDataDir: badDir, TargetDataDir: badTarget}); !errors.Is(err, ErrInvalidLegacyData) {
		t.Fatalf("R15-03 unrecognized actor_kind expected ErrInvalidLegacyData, got %v", err)
	}
}

// TestR15_04_BotIMMemberIDReconciledAcrossAllRetryModes reproduces Codex Round 15 R15-04:
// Clearing or mutating pa_bots.im_member_id MUST fail closed across ordinary retry, partial retry
// (preventing file copies and completion markers), and forced reimport!
func TestR15_04_BotIMMemberIDReconciledAcrossAllRetryModes(t *testing.T) {
	ctx := context.Background()
	legacyDir := t.TempDir()
	legDB := filepath.Join(legacyDir, "gian.db")
	ldb := openSeeded121MigrationLegacyDB(t, legDB)
	if _, err := ldb.Exec(`INSERT INTO pa_bots (id, name, instructions, agent_id, created_at) VALUES ('b', 'BotB', 'help', 'ag1', '2026-10-01T00:00:00Z')`); err != nil {
		t.Fatalf("seed bot: %v", err)
	}
	_ = ldb.Close()
	srcMem := filepath.Join(legacyDir, "bots", "b", "memory")
	if err := os.MkdirAll(srcMem, 0o700); err != nil {
		t.Fatalf("mkdir srcMem: %v", err)
	}
	if err := os.WriteFile(filepath.Join(srcMem, "note.md"), []byte("hello"), 0o600); err != nil {
		t.Fatalf("write note: %v", err)
	}

	t.Run("ordinary_retry_and_forced_reimport_reject_cleared_or_mismatched_im_member_id", func(t *testing.T) {
		targetDir := t.TempDir()
		tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
		if err != nil {
			t.Fatalf("open target: %v", err)
		}
		defer tdb.Close()

		rep1, err := Import(ctx, tdb, Options{
			LegacyDBPath:  legDB,
			LegacyDataDir: legacyDir,
			TargetDataDir: targetDir,
			CopyBotMemory: true,
		})
		if err != nil || !rep1.Reconciliation.Verified {
			t.Fatalf("initial import failed: rep=%+v err=%v", rep1, err)
		}

		// 1. Clear im_member_id -> ForceReverify retry AND forced reimport MUST BOTH fail!
		if _, err := tdb.Writer().ExecContext(ctx, `UPDATE main.pa_bots SET im_member_id = NULL WHERE id = 'b'`); err != nil {
			t.Fatalf("clear im_member_id: %v", err)
		}
		for _, tc := range []struct {
			name          string
			force         bool
			forceReverify bool
		}{
			{name: "force_reverify", force: false, forceReverify: true},
			{name: "force", force: true, forceReverify: false},
		} {
			rep, err := Import(ctx, tdb, Options{
				LegacyDBPath:  legDB,
				LegacyDataDir: legacyDir,
				TargetDataDir: targetDir,
				CopyBotMemory: true,
				Force:         tc.force,
				ForceReverify: tc.forceReverify,
			})
			if !errors.Is(err, ErrReconciliationFailed) {
				t.Fatalf("R15-04 cleared im_member_id %s expected ErrReconciliationFailed, got err=%v rep=%+v", tc.name, err, rep)
			}
			if rep != nil && (rep.AlreadyImported || rep.Reconciliation.Verified) {
				t.Fatalf("R15-04 cleared im_member_id %s must NOT report Verified/AlreadyImported: %+v", tc.name, rep)
			}
		}

		// 2. Assign mismatched im_member_id ('bot_b ') -> forced reimport MUST fail!
		if _, err := tdb.Writer().ExecContext(ctx, `
			INSERT INTO main.im_members (id, locality, remote_id, kind, status, handle, display_name, host_label, is_local, local_bot_id, sync_state, created_at, updated_at)
			VALUES ('bot_b ', 'local', NULL, 'bot', 'active', 'botb-space', 'BotB', NULL, 1, NULL, 'local_only', '1970-01-01T00:00:00Z', '1970-01-01T00:00:00Z');
			UPDATE main.pa_bots SET im_member_id = 'bot_b ' WHERE id = 'b';
		`); err != nil {
			t.Fatalf("mutate im_member_id: %v", err)
		}
		repF, errF := Import(ctx, tdb, Options{
			LegacyDBPath:  legDB,
			LegacyDataDir: legacyDir,
			TargetDataDir: targetDir,
			CopyBotMemory: true,
			Force:         true,
		})
		if !errors.Is(errF, ErrReconciliationFailed) {
			t.Fatalf("R15-04 mismatched im_member_id forced reimport expected ErrReconciliationFailed, got err=%v rep=%+v", errF, repF)
		}
		if repF != nil && repF.Reconciliation.Verified {
			t.Fatalf("R15-04 mismatched im_member_id must NOT report Verified=true: %+v", repF)
		}
	})

	t.Run("partial_retry_rejects_cleared_im_member_id_without_copying_or_marking_complete", func(t *testing.T) {
		targetDir := t.TempDir()
		tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
		if err != nil {
			t.Fatalf("open target: %v", err)
		}
		defer tdb.Close()

		injectedErr := errors.New("simulated post-commit failure")
		rep1, err1 := Import(ctx, tdb, Options{
			LegacyDBPath:          legDB,
			LegacyDataDir:         legacyDir,
			TargetDataDir:         targetDir,
			CopyBotMemory:         true,
			testAfterDBCommitHook: func() error { return injectedErr },
		})
		if !errors.Is(err1, injectedErr) || !rep1.DBImported || rep1.FilesCopied {
			t.Fatalf("expected partial commit before hook error, got rep=%+v err=%v", rep1, err1)
		}

		// Clear im_member_id before partial retry!
		if _, err := tdb.Writer().ExecContext(ctx, `UPDATE main.pa_bots SET im_member_id = NULL WHERE id = 'b'`); err != nil {
			t.Fatalf("clear im_member_id: %v", err)
		}

		rep2, err2 := Import(ctx, tdb, Options{
			LegacyDBPath:  legDB,
			LegacyDataDir: legacyDir,
			TargetDataDir: targetDir,
			CopyBotMemory: true,
		})
		if !errors.Is(err2, ErrReconciliationFailed) {
			t.Fatalf("R15-04 partial retry with cleared im_member_id expected ErrReconciliationFailed, got err=%v rep=%+v", err2, rep2)
		}
		if rep2 != nil && (rep2.FilesCopied || rep2.Reconciliation.Verified || rep2.AlreadyImported) {
			t.Fatalf("R15-04 partial retry must NOT copy files or report Verified: %+v", rep2)
		}
		if _, err := os.Stat(filepath.Join(targetDir, "bots", "b", "memory", "note.md")); !os.IsNotExist(err) {
			t.Fatalf("R15-04 partial retry copied memory file despite tampered im_member_id!")
		}
		var completeCount int
		_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.config WHERE key LIKE 'import.legacy_07x.complete.%'`).Scan(&completeCount)
		if completeCount != 0 {
			t.Fatalf("R15-04 partial retry wrote %d completion markers despite tampered im_member_id!", completeCount)
		}
	})
}

// TestR15_05_UnsafeBotIDsRejectedBeforeDBCommitAndMarkers reproduces Codex Round 15 R15-05:
// Unsafe bot IDs (bad/id, ., .., a\b, NUL) MUST fail closed BEFORE DB transaction commit
// in BOTH dry-run and real import modes, leaving 0 pa_bots rows and 0 import.* markers!
func TestR15_05_UnsafeBotIDsRejectedBeforeDBCommitAndMarkers(t *testing.T) {
	ctx := context.Background()
	unsafeIDs := []string{"bad/id", ".", "..", `a\b`, "a\x00b"}

	for _, badID := range unsafeIDs {
		for _, copyMem := range []bool{true, false} {
			for _, dry := range []bool{true, false} {
				legacyDir := t.TempDir()
				legDB := filepath.Join(legacyDir, "gian.db")
				ldb := openSeeded121MigrationLegacyDB(t, legDB)
				if _, err := ldb.Exec(`INSERT INTO pa_bots (id, name, instructions, agent_id, created_at) VALUES (?, 'BadBot', 'help', 'ag1', '2026-10-01T00:00:00Z')`, badID); err != nil {
					t.Fatalf("seed bad bot %q: %v", badID, err)
				}
				_ = ldb.Close()

				targetDir := t.TempDir()
				tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
				if err != nil {
					t.Fatalf("open target: %v", err)
				}
				rep, impErr := Import(ctx, tdb, Options{
					LegacyDBPath:  legDB,
					LegacyDataDir: legacyDir,
					TargetDataDir: targetDir,
					CopyBotMemory: copyMem,
					DryRun:        dry,
				})
				if impErr == nil {
					t.Fatalf("R15-05 badID=%q copyMem=%v dry=%v MUST fail closed, got nil err rep=%+v", badID, copyMem, dry, rep)
				}
				if rep != nil && (rep.DBImported || rep.FilesCopied || rep.Reconciliation.Verified) {
					t.Fatalf("R15-05 badID=%q copyMem=%v dry=%v must NOT set DBImported/FilesCopied/Verified: %+v", badID, copyMem, dry, rep)
				}
				var botCount, markerCount int
				_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.pa_bots`).Scan(&botCount)
				_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.config WHERE key LIKE 'import.%'`).Scan(&markerCount)
				if botCount != 0 || markerCount != 0 {
					t.Fatalf("R15-05 badID=%q copyMem=%v dry=%v left persisted botCount=%d markerCount=%d!", badID, copyMem, dry, botCount, markerCount)
				}
				_ = tdb.Close()
			}
		}
	}
}

// TestR15_06_InboxSourceKeyAndMetadataPreservedVerbatim reproduces Codex Round 15 R15-06:
// Distinct inbox source_key values ("key", "key ", " ") and spaced candidate/skipped fields
// MUST be preserved verbatim without TrimSpace trimming or dropping!
func TestR15_06_InboxSourceKeyAndMetadataPreservedVerbatim(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	legDB := filepath.Join(base, "gian.db")
	ldb := openSeeded121MigrationLegacyDB(t, legDB)
	_, err := ldb.Exec(`
		INSERT INTO inbox_items (
			id, source_key, source_kind, status, generation, revision,
			title, summary, target_json, display_json,
			candidate_version, candidate_channel, skipped_channel,
			tombstone, created_at, updated_at
		) VALUES
			('in-1', 'key',  'product.update', 'pending', 1, 1, 'T1', 'S1', '{}', '{}', '1.0.0',  'beta',  'alpha',  0, '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z'),
			('in-2', 'key ', 'product.update', 'pending', 1, 1, 'T2', 'S2', '{}', '{}', '1.0.0 ', 'beta ', 'alpha ', 0, '2026-10-01T00:00:01Z', '2026-10-01T00:00:01Z'),
			('in-3', ' ',    'product.update', 'pending', 1, 1, 'T3', 'S3', '{}', '{}', ' ',      ' ',     ' ',      0, '2026-10-01T00:00:02Z', '2026-10-01T00:00:02Z');
	`)
	if err != nil {
		t.Fatalf("seed inbox_items: %v", err)
	}
	_ = ldb.Close()

	targetDir := t.TempDir()
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	rep, err := Import(ctx, tdb, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: base,
		TargetDataDir: targetDir,
	})
	if err != nil || !rep.Reconciliation.Verified {
		t.Fatalf("R15-06 import failed: rep=%+v err=%v", rep, err)
	}

	want := map[string]map[string]string{
		"in-1": {"source_key": "key", "candidate_version": "1.0.0", "candidate_channel": "beta", "skipped_channel": "alpha"},
		"in-2": {"source_key": "key ", "candidate_version": "1.0.0 ", "candidate_channel": "beta ", "skipped_channel": "alpha "},
		"in-3": {"source_key": " ", "candidate_version": " ", "candidate_channel": " ", "skipped_channel": " "},
	}
	for id, wantFields := range want {
		var rawPayload string
		if err := tdb.Reader().QueryRowContext(ctx, `SELECT legacy_payload_json FROM main.inbox_items WHERE id = ?`, id).Scan(&rawPayload); err != nil {
			t.Fatalf("query inbox %s: %v", id, err)
		}
		var obj map[string]any
		if err := json.Unmarshal([]byte(rawPayload), &obj); err != nil {
			t.Fatalf("decode payload %s: %v", id, err)
		}
		meta, ok := obj["_legacy_inbox"].(map[string]any)
		if !ok {
			t.Fatalf("R15-06 %s missing _legacy_inbox: %s", id, rawPayload)
		}
		for k, wv := range wantFields {
			if got, _ := meta[k].(string); got != wv {
				t.Fatalf("R15-06 %s field %q = %q, want verbatim %q", id, k, got, wv)
			}
		}
	}
}

// TestR15_07_InboxNullArrayMalformedDisplayJSONFailsCleanlyNoPanic reproduces Codex Round 15 R15-07:
// inbox_items.display_json (and turns.config_json / pa_events.payload) containing JSON null, array,
// primitive, or malformed JSON MUST fail cleanly with ErrInvalidLegacyData without panicking!
func TestR15_07_InboxNullArrayMalformedDisplayJSONFailsCleanlyNoPanic(t *testing.T) {
	ctx := context.Background()
	badPayloads := []string{"null", "[]", "{bad", "123", `"str"`, `{}{}`}

	for _, bad := range badPayloads {
		for _, dry := range []bool{true, false} {
			base := t.TempDir()
			legDB := filepath.Join(base, "gian.db")
			ldb := openSeeded121MigrationLegacyDB(t, legDB)
			_, err := ldb.Exec(`
				INSERT INTO inbox_items (
					id, source_key, source_kind, status, generation, revision,
					title, summary, target_json, display_json,
					tombstone, created_at, updated_at
				) VALUES (
					'in-bad', 'sk-1', 'product.update', 'pending', 1, 1,
					'T', 'S', '{}', ?, 0, '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z'
				)
			`, bad)
			if err != nil {
				t.Fatalf("seed inbox bad=%q: %v", bad, err)
			}
			_ = ldb.Close()

			targetDir := t.TempDir()
			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			rep, impErr := Import(ctx, tdb, Options{
				LegacyDBPath:  legDB,
				LegacyDataDir: base,
				TargetDataDir: targetDir,
				DryRun:        dry,
			})
			if !errors.Is(impErr, ErrInvalidLegacyData) {
				t.Fatalf("R15-07 inbox display_json=%q dry=%v expected ErrInvalidLegacyData, got err=%v rep=%+v", bad, dry, impErr, rep)
			}
			if rep != nil && rep.Reconciliation.Verified {
				t.Fatalf("R15-07 bad=%q dry=%v must NOT report Verified=true: %+v", bad, dry, rep)
			}
			_ = tdb.Close()
		}
	}

	// Also verify turns.config_json='null' and pa_events.payload='null' fail cleanly without nil-map panic!
	t.Run("turns_config_json_and_pa_events_payload_null_no_panic", func(t *testing.T) {
		for _, tableCase := range []string{"turns", "pa_events"} {
			base := t.TempDir()
			legDB := filepath.Join(base, "gian.db")
			ldb := openSeeded121MigrationLegacyDB(t, legDB)
			if tableCase == "turns" {
				_, err := ldb.Exec(`
					INSERT INTO sessions (id, executor, native_session_id, status, created_at, updated_at)
					VALUES ('s1', 'claude', 'ns1', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
					INSERT INTO turns (id, session_id, turn_number, status, config_json, created_at)
					VALUES ('t1', 's1', 1, 'completed', 'null', '2026-10-01T00:00:01Z');
				`)
				if err != nil {
					t.Fatalf("seed turns null: %v", err)
				}
			} else {
				_, err := ldb.Exec(`
					INSERT INTO pa_bots (id, name, instructions, agent_id, created_at) VALUES ('b1', 'Bot1', 'help', 'ag1', '2026-10-01T00:00:00Z');
					INSERT INTO pa_events (id, bot_id, source, kind, event_key, payload, wake, state, created_at)
					VALUES ('pe1', 'b1', 'user', 'note', 'ek1', 'null', 0, 'pending', 1730000001000);
				`)
				if err != nil {
					t.Fatalf("seed pa_events null: %v", err)
				}
			}
			_ = ldb.Close()

			targetDir := t.TempDir()
			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			_, impErr := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir})
			if !errors.Is(impErr, ErrInvalidLegacyData) {
				t.Fatalf("R15-07 %s null JSON expected ErrInvalidLegacyData, got %v", tableCase, impErr)
			}
			_ = tdb.Close()
		}
	})
}

// TestR15_08_ReservedInternalConfigKeysRejectedAndBackfillReconciled reproduces Codex Round 15 R15-08:
// 1. Legacy settings.json defining search.backfill_complete or import.* MUST fail closed.
// 2. Legacy SQL config table defining import.legacy_meta.* or search.* MUST fail closed.
// 3. Clean import writes search.backfill_complete='0' before reconciliation and retries idempotently!
func TestR15_08_ReservedInternalConfigKeysRejectedAndBackfillReconciled(t *testing.T) {
	ctx := context.Background()

	t.Run("settings_json_reserved_key_rejected", func(t *testing.T) {
		for _, reservedKey := range []string{"search.backfill_complete", "import.legacy_meta.pa_group_attachment.ghost", "import.legacy_07x.complete.fake"} {
			base := t.TempDir()
			legDB := filepath.Join(base, "gian.db")
			ldb := openSeeded121MigrationLegacyDB(t, legDB)
			_ = ldb.Close()
			raw, _ := json.Marshal(map[string]any{reservedKey: "1"})
			if err := os.WriteFile(filepath.Join(base, "settings.json"), raw, 0o600); err != nil {
				t.Fatalf("write settings.json: %v", err)
			}
			for _, dry := range []bool{true, false} {
				targetDir := t.TempDir()
				tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
				if err != nil {
					t.Fatalf("open target: %v", err)
				}
				rep, impErr := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir, DryRun: dry})
				if !errors.Is(impErr, ErrInvalidLegacyData) {
					t.Fatalf("R15-08 settings.json key=%q dry=%v expected ErrInvalidLegacyData, got err=%v rep=%+v", reservedKey, dry, impErr, rep)
				}
				_ = tdb.Close()
			}
		}
	})

	t.Run("sql_config_reserved_key_rejected", func(t *testing.T) {
		for _, reservedKey := range []string{"import.legacy_meta.pa_group_attachment.ghost", "search.backfill_complete", "import.legacy_07x.db.fake"} {
			base := t.TempDir()
			legDB := filepath.Join(base, "gian.db")
			ldb := openSeeded121MigrationLegacyDB(t, legDB)
			if _, err := ldb.Exec(`INSERT INTO config (key, value) VALUES (?, '{"ghost":true}')`, reservedKey); err != nil {
				t.Fatalf("seed config: %v", err)
			}
			_ = ldb.Close()
			for _, dry := range []bool{true, false} {
				targetDir := t.TempDir()
				tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
				if err != nil {
					t.Fatalf("open target: %v", err)
				}
				rep, impErr := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir, DryRun: dry})
				if !errors.Is(impErr, ErrInvalidLegacyData) {
					t.Fatalf("R15-08 sql config key=%q dry=%v expected ErrInvalidLegacyData, got err=%v rep=%+v", reservedKey, dry, impErr, rep)
				}
				_ = tdb.Close()
			}
		}
	})

	t.Run("clean_import_sets_backfill_zero_and_retries_cleanly", func(t *testing.T) {
		base := t.TempDir()
		legDB := filepath.Join(base, "gian.db")
		ldb := openSeeded121MigrationLegacyDB(t, legDB)
		if _, err := ldb.Exec(`INSERT INTO config (key, value) VALUES ('ui.theme', 'dark')`); err != nil {
			t.Fatalf("seed config: %v", err)
		}
		_ = ldb.Close()

		targetDir := t.TempDir()
		tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
		if err != nil {
			t.Fatalf("open target: %v", err)
		}
		defer tdb.Close()

		rep1, err := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir})
		if err != nil || !rep1.Reconciliation.Verified {
			t.Fatalf("R15-08 clean import failed: rep=%+v err=%v", rep1, err)
		}
		var bfVal string
		if err := tdb.Reader().QueryRowContext(ctx, `SELECT value FROM main.config WHERE key = 'search.backfill_complete'`).Scan(&bfVal); err != nil || bfVal != "0" {
			t.Fatalf("R15-08 expected search.backfill_complete='0', got %q err=%v", bfVal, err)
		}
		rep2, err := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir})
		if err != nil || !rep2.AlreadyImported || !rep2.Reconciliation.Verified {
			t.Fatalf("R15-08 clean retry failed: rep=%+v err=%v", rep2, err)
		}
	})
}

// TestR15_09_MalformedUTF8RejectedWithoutReplacementCollision reproduces Codex Round 15 R15-09:
// Distinct invalid UTF-8 SQLite TEXT values (CAST(X'FF' AS TEXT) vs CAST(X'FE' AS TEXT)) MUST
// fail closed with ErrInvalidLegacyData instead of colliding as U+FFFD under encoding/json!
func TestR15_09_MalformedUTF8RejectedWithoutReplacementCollision(t *testing.T) {
	ctx := context.Background()

	t.Run("official_quota_snapshots_invalid_utf8_scope_key", func(t *testing.T) {
		base := t.TempDir()
		legDB := filepath.Join(base, "gian.db")
		ldb := openSeeded121MigrationLegacyDB(t, legDB)
		_, err := ldb.Exec(`
			INSERT INTO official_quota_snapshots (
				scope_key, agent_id, plugin_id, label, eligibility, status, updated_at
			) VALUES
				(CAST(X'FF' AS TEXT), 'agent-1', 'claude', 'L1', 'eligible', 'ready', 1730000000000),
				(CAST(X'FE' AS TEXT), 'agent-1', 'claude', 'L2', 'eligible', 'rate_limited', 1730000001000);
		`)
		if err != nil {
			t.Fatalf("seed invalid utf8 quotas: %v", err)
		}
		_ = ldb.Close()

		for _, dry := range []bool{true, false} {
			targetDir := t.TempDir()
			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			rep, impErr := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir, DryRun: dry})
			if !errors.Is(impErr, ErrInvalidLegacyData) {
				t.Fatalf("R15-09 quota invalid UTF-8 dry=%v expected ErrInvalidLegacyData, got err=%v rep=%+v", dry, impErr, rep)
			}
			if rep != nil && rep.Reconciliation.Verified {
				t.Fatalf("R15-09 dry=%v must NOT report Verified=true: %+v", dry, rep)
			}
			_ = tdb.Close()
		}
	})

	t.Run("pa_channel_reads_invalid_utf8_scope_key", func(t *testing.T) {
		base := t.TempDir()
		legDB := filepath.Join(base, "gian.db")
		ldb := openSeeded121MigrationLegacyDB(t, legDB)
		_, err := ldb.Exec(`
			INSERT INTO sessions (id, executor, native_session_id, status, created_at, updated_at)
			VALUES ('s1', 'claude', 'ns1', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
			INSERT INTO pa_bots (id, name, instructions, agent_id, created_at) VALUES ('b1', 'Bot1', 'help', 'ag1', '2026-10-01T00:00:00Z');
			INSERT INTO pa_channel_epochs (bot_id, session_id, epoch) VALUES ('b1', 's1', 'ep1');
			INSERT INTO pa_channel_reads (epoch, actor_id, scope_key, read_through, changed_revision, delivered_through) VALUES
				('ep1', 'owner', CAST(X'FF' AS TEXT), 1, 1, 1),
				('ep1', 'owner', CAST(X'FE' AS TEXT), 2, 1, 2);
		`)
		if err != nil {
			t.Fatalf("seed invalid utf8 channel reads: %v", err)
		}
		_ = ldb.Close()

		targetDir := t.TempDir()
		tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
		if err != nil {
			t.Fatalf("open target: %v", err)
		}
		defer tdb.Close()
		if _, impErr := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir}); !errors.Is(impErr, ErrInvalidLegacyData) {
			t.Fatalf("R15-09 pa_channel_reads invalid UTF-8 expected ErrInvalidLegacyData, got %v", impErr)
		}
	})

	t.Run("settings_json_invalid_utf8_rejected", func(t *testing.T) {
		base := t.TempDir()
		legDB := filepath.Join(base, "gian.db")
		ldb := openSeeded121MigrationLegacyDB(t, legDB)
		_ = ldb.Close()
		if err := os.WriteFile(filepath.Join(base, "settings.json"), []byte("{\"k\":\"\xff\"}"), 0o600); err != nil {
			t.Fatalf("write invalid utf8 settings.json: %v", err)
		}
		targetDir := t.TempDir()
		tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
		if err != nil {
			t.Fatalf("open target: %v", err)
		}
		defer tdb.Close()
		if _, impErr := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir}); !errors.Is(impErr, ErrInvalidLegacyData) {
			t.Fatalf("R15-09 settings.json invalid UTF-8 expected ErrInvalidLegacyData, got %v", impErr)
		}
	})
}

// TestR16_01_GroupAttachmentRejectsDMCrossGroupAndCrossEpochMessages reproduces Codex Round 16 R16-01:
// Every pa_group_attachments.message_id reference MUST belong to an imported group message in the
// EXACT SAME group conversation and epoch; DM entries (e.g. "pa-entry:one"), cross-group messages,
// cross-epoch messages, and missing messages MUST fail closed with ErrInvalidLegacyData!
func TestR16_01_GroupAttachmentRejectsDMCrossGroupAndCrossEpochMessages(t *testing.T) {
	ctx := context.Background()

	cases := []struct {
		name         string
		attChannelID string
		attEpoch     string
		attMessageID string
	}{
		{name: "dm_entry_reference", attChannelID: "g", attEpoch: "ep-g", attMessageID: "pa-entry:one"},
		{name: "cross_group_reference", attChannelID: "g", attEpoch: "ep-g", attMessageID: "m-g2"},
		{name: "missing_message_reference", attChannelID: "g", attEpoch: "ep-g", attMessageID: "m-missing"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			base := t.TempDir()
			attRel := filepath.Join("attachments", "channels", "g", "doc.txt")
			attAbs := filepath.Join(base, attRel)
			if err := os.MkdirAll(filepath.Dir(attAbs), 0o700); err != nil {
				t.Fatalf("mkdir att dir: %v", err)
			}
			if err := os.WriteFile(attAbs, []byte("group-doc"), 0o600); err != nil {
				t.Fatalf("write att: %v", err)
			}

			legDB := filepath.Join(base, "gian.db")
			ldb := openSeeded121MigrationLegacyDB(t, legDB)
			_, err := ldb.Exec(`
				INSERT INTO sessions (id, executor, native_session_id, status, created_at, updated_at)
				VALUES ('s-dm', 'claude', 'ns-dm', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
				INSERT INTO pa_bots (id, name, instructions, agent_id, created_at)
				VALUES ('b1', 'Bot1', 'help', 'ag1', '2026-10-01T00:00:00Z');
				INSERT INTO pa_conversations (id, kind, creator_kind, creator_id, created_at) VALUES
					('g',  'group', 'owner', 'owner-local', 1730000000000),
					('g2', 'group', 'owner', 'owner-local', 1730000000000),
					('dm', 'dm',    'owner', 'owner-local', 1730000000000);
				INSERT INTO pa_dm_lifetimes (bot_id, session_id, channel_id) VALUES ('b1', 's-dm', 'dm');
				INSERT INTO pa_channel_epochs (bot_id, session_id, epoch) VALUES ('b1', 's-dm', 'ep-dm');
				INSERT INTO pa_channel_entries (id, epoch, source_key, seq, scope, kind, created_at, revision, attention, body)
				VALUES ('one', 'ep-dm', 'sk-one', 1, 'channel', 'message', 1730000001000, 1, 'none', '{"text":"dm msg"}');
				INSERT INTO pa_group_rooms (channel_id, epoch, title) VALUES
					('g',  'ep-g',  'Group 1'),
					('g2', 'ep-g2', 'Group 2');
				INSERT INTO pa_group_messages (id, channel_id, epoch, root_id, created_at, author_kind, author_id, author_name, text, mentioned, attachments, also_send) VALUES
					('m-g1', 'g',  'ep-g',  NULL, 1730000002000, 'owner', 'owner-local', 'Owner', 'hello g1', '[]', '[]', 0),
					('m-g2', 'g2', 'ep-g2', NULL, 1730000003000, 'owner', 'owner-local', 'Owner', 'hello g2', '[]', '[]', 0);
				INSERT INTO pa_group_attachments (id, channel_id, epoch, message_id, storage_path, mime, size, name, created_at)
				VALUES ('att-bad', ?, ?, ?, ?, 'text/plain', 9, 'doc.txt', 1730000004000);
			`, tc.attChannelID, tc.attEpoch, tc.attMessageID, attRel)
			if err != nil {
				t.Fatalf("seed legacy: %v", err)
			}
			_ = ldb.Close()

			for _, dry := range []bool{true, false} {
				targetDir := t.TempDir()
				tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
				if err != nil {
					t.Fatalf("open target: %v", err)
				}
				rep, impErr := Import(ctx, tdb, Options{
					LegacyDBPath:  legDB,
					LegacyDataDir: base,
					TargetDataDir: targetDir,
					DryRun:        dry,
				})
				if !errors.Is(impErr, ErrInvalidLegacyData) {
					t.Fatalf("R16-01 %s dry=%v expected ErrInvalidLegacyData, got err=%v rep=%+v", tc.name, dry, impErr, rep)
				}
				if rep != nil && rep.Reconciliation.Verified {
					t.Fatalf("R16-01 %s dry=%v must NOT report Verified=true: %+v", tc.name, dry, rep)
				}
				var assocCount int
				_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.config WHERE key LIKE 'import.legacy_meta.im_message_attachments.%'`).Scan(&assocCount)
				if assocCount != 0 {
					t.Fatalf("R16-01 %s dry=%v persisted %d im_message_attachments entries!", tc.name, dry, assocCount)
				}
				_ = tdb.Close()
			}
		})
	}

	t.Run("cross_epoch_reference", func(t *testing.T) {
		base := t.TempDir()
		attRel := filepath.Join("attachments", "channels", "g", "doc.txt")
		attAbs := filepath.Join(base, attRel)
		if err := os.MkdirAll(filepath.Dir(attAbs), 0o700); err != nil {
			t.Fatalf("mkdir att dir: %v", err)
		}
		if err := os.WriteFile(attAbs, []byte("group-doc"), 0o600); err != nil {
			t.Fatalf("write att: %v", err)
		}
		legDB := filepath.Join(base, "gian.db")
		ldb, err := sql.Open("sqlite3", legDB)
		if err != nil {
			t.Fatalf("open legacy: %v", err)
		}
		_, err = ldb.Exec(`
			CREATE TABLE pa_group_rooms (channel_id TEXT PRIMARY KEY, epoch TEXT, title TEXT);
			CREATE TABLE pa_group_messages (
				seq INTEGER PRIMARY KEY, id TEXT NOT NULL, channel_id TEXT NOT NULL, epoch TEXT,
				created_at TEXT, author_kind TEXT, author_id TEXT, text TEXT
			);
			CREATE TABLE pa_group_attachments (
				id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, epoch TEXT, message_id TEXT,
				storage_path TEXT NOT NULL, mime TEXT, size INTEGER, name TEXT, created_at TEXT
			);
			INSERT INTO pa_group_rooms VALUES ('g', 'ep-new', 'Group 1');
			INSERT INTO pa_group_messages VALUES (1, 'm-old', 'g', 'ep-old', '2026-10-01T00:00:00Z', 'owner', 'owner', 'old epoch msg');
			INSERT INTO pa_group_attachments VALUES ('att-xep', 'g', 'ep-new', 'm-old', ?, 'text/plain', 9, 'doc.txt', '2026-10-01T00:00:01Z');
		`, attRel)
		if err != nil {
			t.Fatalf("seed cross-epoch legacy: %v", err)
		}
		_ = ldb.Close()

		for _, dry := range []bool{true, false} {
			targetDir := t.TempDir()
			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			rep, impErr := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir, DryRun: dry})
			if !errors.Is(impErr, ErrInvalidLegacyData) {
				t.Fatalf("R16-01 cross_epoch dry=%v expected ErrInvalidLegacyData, got err=%v rep=%+v", dry, impErr, rep)
			}
			if rep != nil && rep.Reconciliation.Verified {
				t.Fatalf("R16-01 cross_epoch dry=%v must NOT report Verified=true: %+v", dry, rep)
			}
			_ = tdb.Close()
		}
	})
}

// TestR16_02_ChannelEntryOwnerAndHumanNeverInheritBotIdentity reproduces Codex Round 16 R16-02:
// A DM channel entry belonging to bot1 with {"authorKind":"owner","text":"hi"} (no explicit authorId)
// MUST attribute to local-owner (NEVER fabricating legacy-human-member:bot1), and explicit human
// entries without an authorId MUST NOT inherit the epoch bot's ID.
func TestR16_02_ChannelEntryOwnerAndHumanNeverInheritBotIdentity(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	legDB := filepath.Join(base, "gian.db")
	ldb := openSeeded121MigrationLegacyDB(t, legDB)
	_, err := ldb.Exec(`
		INSERT INTO sessions (id, executor, native_session_id, status, created_at, updated_at)
		VALUES ('s1', 'claude', 'ns1', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
		INSERT INTO pa_bots (id, name, instructions, agent_id, created_at)
		VALUES ('bot1', 'Bot One', 'help', 'ag1', '2026-10-01T00:00:00Z');
		INSERT INTO pa_channel_epochs (bot_id, session_id, epoch) VALUES ('bot1', 's1', 'ep1');
		INSERT INTO pa_channel_entries (id, epoch, source_key, seq, scope, kind, created_at, revision, attention, body) VALUES
			('e-owner',       'ep1', 'sk1', 1, 'channel', 'message', 1730000001000, 1, 'none', '{"authorKind":"owner","text":"hi from owner"}'),
			('e-human',       'ep1', 'sk2', 2, 'channel', 'message', 1730000002000, 1, 'none', '{"authorKind":"human","text":"hi from human"}'),
			('e-owner-botid', 'ep1', 'sk3', 3, 'channel', 'message', 1730000003000, 1, 'none', '{"authorKind":"owner","destination":{"scope":"channel","botId":"bot1"},"text":"owner with destination botId"}'),
			('e-named',       'ep1', 'sk4', 4, 'channel', 'message', 1730000004000, 1, 'none', '{"authorKind":"human","authorId":"alice","text":"hi from alice"}'),
			('e-bot',         'ep1', 'sk5', 5, 'channel', 'message', 1730000005000, 1, 'none', '{"text":"hi from bot"}');
	`)
	if err != nil {
		t.Fatalf("seed legacy: %v", err)
	}
	_ = ldb.Close()

	targetDir := t.TempDir()
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	rep, err := Import(ctx, tdb, Options{
		LegacyDBPath:  legDB,
		LegacyDataDir: base,
		TargetDataDir: targetDir,
	})
	if err != nil || !rep.Reconciliation.Verified {
		t.Fatalf("R16-02 import failed: rep=%+v err=%v", rep, err)
	}

	wantSenders := map[string]string{
		"pa-entry:e-owner":       localOwnerMemberID,
		"pa-entry:e-human":       localOwnerMemberID,
		"pa-entry:e-owner-botid": localOwnerMemberID,
		"pa-entry:e-named":       "legacy-human-member:alice",
		"pa-entry:e-bot":         "bot_bot1",
	}
	for msgID, wantSender := range wantSenders {
		var got string
		if err := tdb.Reader().QueryRowContext(ctx, `SELECT sender_member_id FROM main.im_messages WHERE id = ?`, msgID).Scan(&got); err != nil {
			t.Fatalf("query sender for %s: %v", msgID, err)
		}
		if got != wantSender {
			t.Fatalf("R16-02 %s sender_member_id = %q, want %q", msgID, got, wantSender)
		}
	}

	var fabricated int
	_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.im_members WHERE id = 'legacy-human-member:bot1'`).Scan(&fabricated)
	if fabricated != 0 {
		t.Fatalf("R16-02 fabricated legacy-human-member:bot1 in im_members!")
	}
}

// TestR16_03_UnsafeAttachmentAndUnmanagedConnectorIDsRejectedBeforeCommit reproduces Codex Round 16 R16-03:
// Unsafe IDs (., .., bad/id, a\b, a\x00b) on unmanaged/revoked connectors and group attachments MUST
// fail closed BEFORE DB commit with 0 rows and 0 import.* markers regardless of copy flags!
func TestR16_03_UnsafeAttachmentAndUnmanagedConnectorIDsRejectedBeforeCommit(t *testing.T) {
	ctx := context.Background()
	unsafeIDs := []string{".", "..", "bad/id", `a\b`, "a\x00b"}

	t.Run("unmanaged_and_revoked_connectors", func(t *testing.T) {
		for _, badID := range unsafeIDs {
			for _, dry := range []bool{true, false} {
				base := t.TempDir()
				legDB := filepath.Join(base, "gian.db")
				ldb := openSeeded121MigrationLegacyDB(t, legDB)
				_, err := ldb.Exec(`
					INSERT INTO pa_bots (id, name, instructions, agent_id, created_at)
					VALUES ('b1', 'Bot1', 'help', 'ag1', '2026-10-01T00:00:00Z');
					INSERT INTO pa_connectors (id, bot_id, name, description, wake, token_hash, credential_version, revoked_at, created_at)
					VALUES (?, 'b1', 'Unmanaged', '', 0, 'tokhash', NULL, NULL, 1730000000000);
				`, badID)
				if err != nil {
					t.Fatalf("seed unmanaged connector %q: %v", badID, err)
				}
				_ = ldb.Close()

				targetDir := t.TempDir()
				tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
				if err != nil {
					t.Fatalf("open target: %v", err)
				}
				rep, impErr := Import(ctx, tdb, Options{
					LegacyDBPath:             legDB,
					LegacyDataDir:            base,
					TargetDataDir:            targetDir,
					CopyConnectorCredentials: false,
					DryRun:                   dry,
				})
				if impErr == nil {
					t.Fatalf("R16-03 unmanaged connector %q dry=%v MUST fail closed, got nil err rep=%+v", badID, dry, rep)
				}
				var botCount, connCount, markerCount int
				_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.pa_bots`).Scan(&botCount)
				_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.pa_connectors`).Scan(&connCount)
				_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.config WHERE key LIKE 'import.%'`).Scan(&markerCount)
				if botCount != 0 || connCount != 0 || markerCount != 0 {
					t.Fatalf("R16-03 unmanaged connector %q dry=%v persisted bots=%d conns=%d markers=%d!", badID, dry, botCount, connCount, markerCount)
				}
				_ = tdb.Close()
			}
		}
	})

	t.Run("unsafe_group_attachment_ids", func(t *testing.T) {
		for _, badID := range unsafeIDs {
			for _, dry := range []bool{true, false} {
				base := t.TempDir()
				attRel := filepath.Join("attachments", "channels", "g", "ok.txt")
				attAbs := filepath.Join(base, attRel)
				if err := os.MkdirAll(filepath.Dir(attAbs), 0o700); err != nil {
					t.Fatalf("mkdir att dir: %v", err)
				}
				if err := os.WriteFile(attAbs, []byte("ok"), 0o600); err != nil {
					t.Fatalf("write att: %v", err)
				}

				legDB := filepath.Join(base, "gian.db")
				ldb := openSeeded121MigrationLegacyDB(t, legDB)
				_, err := ldb.Exec(`
					INSERT INTO pa_conversations (id, kind, creator_kind, creator_id, created_at)
					VALUES ('g', 'group', 'owner', 'owner-local', 1730000000000);
					INSERT INTO pa_group_rooms (channel_id, epoch, title) VALUES ('g', 'ep-g', 'Group');
					INSERT INTO pa_group_messages (id, channel_id, epoch, root_id, created_at, author_kind, author_id, author_name, text, mentioned, attachments, also_send)
					VALUES ('m1', 'g', 'ep-g', NULL, 1730000001000, 'owner', 'owner-local', 'Owner', 'hi', '[]', '[]', 0);
					INSERT INTO pa_group_attachments (id, channel_id, epoch, message_id, storage_path, mime, size, name, created_at)
					VALUES (?, 'g', 'ep-g', 'm1', ?, 'text/plain', 2, 'ok.txt', 1730000002000);
				`, badID, attRel)
				if err != nil {
					t.Fatalf("seed unsafe attachment %q: %v", badID, err)
				}
				_ = ldb.Close()

				targetDir := t.TempDir()
				tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
				if err != nil {
					t.Fatalf("open target: %v", err)
				}
				rep, impErr := Import(ctx, tdb, Options{
					LegacyDBPath:  legDB,
					LegacyDataDir: base,
					TargetDataDir: targetDir,
					DryRun:        dry,
				})
				if impErr == nil {
					t.Fatalf("R16-03 unsafe attachment_id %q dry=%v MUST fail closed, got nil err rep=%+v", badID, dry, rep)
				}
				var convCount, markerCount int
				_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.im_conversations`).Scan(&convCount)
				_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.config WHERE key LIKE 'import.%'`).Scan(&markerCount)
				if convCount != 0 || markerCount != 0 {
					t.Fatalf("R16-03 unsafe attachment_id %q dry=%v persisted convs=%d markers=%d!", badID, dry, convCount, markerCount)
				}
				_ = tdb.Close()
			}
		}
	})
}

// TestR16_04_DeterministicDestinationConflictsRejectedInPreflightBeforeDBCommit reproduces Codex Round 16 R16-04:
// (a) existing destination attachment with different content, (b) pre-existing destination symlink,
// (c) connector credential_version="send" colliding with generated helper, and (d) non-writable
// destination directory MUST ALL fail closed in preflight BEFORE DB commit in BOTH dry-run and real import,
// leaving 0 DB rows and 0 import.* markers!
func TestR16_04_DeterministicDestinationConflictsRejectedInPreflightBeforeDBCommit(t *testing.T) {
	ctx := context.Background()

	t.Run("differing_destination_attachment_content", func(t *testing.T) {
		base := t.TempDir()
		attRel := filepath.Join("attachments", "channels", "g", "spec.txt")
		attAbs := filepath.Join(base, attRel)
		if err := os.MkdirAll(filepath.Dir(attAbs), 0o700); err != nil {
			t.Fatalf("mkdir att dir: %v", err)
		}
		if err := os.WriteFile(attAbs, []byte("source-content"), 0o600); err != nil {
			t.Fatalf("write src att: %v", err)
		}

		legDB := filepath.Join(base, "gian.db")
		ldb := openSeeded121MigrationLegacyDB(t, legDB)
		_, err := ldb.Exec(`
			INSERT INTO pa_conversations (id, kind, creator_kind, creator_id, created_at)
			VALUES ('g', 'group', 'owner', 'owner-local', 1730000000000);
			INSERT INTO pa_group_rooms (channel_id, epoch, title) VALUES ('g', 'ep-g', 'Group');
			INSERT INTO pa_group_messages (id, channel_id, epoch, root_id, created_at, author_kind, author_id, author_name, text, mentioned, attachments, also_send)
			VALUES ('m1', 'g', 'ep-g', NULL, 1730000001000, 'owner', 'owner-local', 'Owner', 'hi', '[]', '[]', 0);
			INSERT INTO pa_group_attachments (id, channel_id, epoch, message_id, storage_path, mime, size, name, created_at)
			VALUES ('att-1', 'g', 'ep-g', 'm1', ?, 'text/plain', 14, 'spec.txt', 1730000002000);
		`, attRel)
		if err != nil {
			t.Fatalf("seed legacy: %v", err)
		}
		_ = ldb.Close()

		for _, dry := range []bool{true, false} {
			targetDir := t.TempDir()
			dstAtt := filepath.Join(targetDir, attRel)
			if err := os.MkdirAll(filepath.Dir(dstAtt), 0o700); err != nil {
				t.Fatalf("mkdir dst att dir: %v", err)
			}
			if err := os.WriteFile(dstAtt, []byte("existing-different-content"), 0o600); err != nil {
				t.Fatalf("write dst att: %v", err)
			}

			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			rep, impErr := Import(ctx, tdb, Options{
				LegacyDBPath:  legDB,
				LegacyDataDir: base,
				TargetDataDir: targetDir,
				DryRun:        dry,
			})
			if !errors.Is(impErr, ErrFileConflict) {
				t.Fatalf("R16-04 differing dst attachment dry=%v expected ErrFileConflict, got err=%v rep=%+v", dry, impErr, rep)
			}
			if rep != nil && (rep.DBImported || rep.FilesCopied || rep.Reconciliation.Verified) {
				t.Fatalf("R16-04 differing dst attachment dry=%v must fail BEFORE DB commit: %+v", dry, rep)
			}
			var convCount, markerCount int
			_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.im_conversations`).Scan(&convCount)
			_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.config WHERE key LIKE 'import.%'`).Scan(&markerCount)
			if convCount != 0 || markerCount != 0 {
				t.Fatalf("R16-04 differing dst attachment dry=%v persisted convs=%d markers=%d!", dry, convCount, markerCount)
			}
			got, _ := os.ReadFile(dstAtt)
			if string(got) != "existing-different-content" {
				t.Fatalf("R16-04 clobbered existing destination attachment: %q", string(got))
			}
			_ = tdb.Close()
		}
	})

	t.Run("destination_symlink_rejected_before_db_commit", func(t *testing.T) {
		base := t.TempDir()
		srcMem := filepath.Join(base, "bots", "b1", "memory")
		if err := os.MkdirAll(srcMem, 0o700); err != nil {
			t.Fatalf("mkdir srcMem: %v", err)
		}
		if err := os.WriteFile(filepath.Join(srcMem, "m.md"), []byte("hello"), 0o600); err != nil {
			t.Fatalf("write srcMem: %v", err)
		}
		legDB := filepath.Join(base, "gian.db")
		ldb := openSeeded121MigrationLegacyDB(t, legDB)
		if _, err := ldb.Exec(`INSERT INTO pa_bots (id, name, instructions, agent_id, created_at) VALUES ('b1', 'Bot1', 'help', 'ag1', '2026-10-01T00:00:00Z')`); err != nil {
			t.Fatalf("seed bot: %v", err)
		}
		_ = ldb.Close()

		for _, dry := range []bool{true, false} {
			targetDir := t.TempDir()
			outside := t.TempDir()
			if err := os.MkdirAll(filepath.Join(targetDir, "bots"), 0o700); err != nil {
				t.Fatalf("mkdir target bots: %v", err)
			}
			if err := os.Symlink(outside, filepath.Join(targetDir, "bots", "b1")); err != nil {
				t.Fatalf("symlink dst bot: %v", err)
			}

			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			rep, impErr := Import(ctx, tdb, Options{
				LegacyDBPath:  legDB,
				LegacyDataDir: base,
				TargetDataDir: targetDir,
				CopyBotMemory: true,
				DryRun:        dry,
			})
			if !errors.Is(impErr, ErrSymlinkEscape) {
				t.Fatalf("R16-04 dst symlink dry=%v expected ErrSymlinkEscape, got err=%v rep=%+v", dry, impErr, rep)
			}
			if rep != nil && (rep.DBImported || rep.FilesCopied || rep.Reconciliation.Verified) {
				t.Fatalf("R16-04 dst symlink dry=%v must fail BEFORE DB commit: %+v", dry, rep)
			}
			var botCount, markerCount int
			_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.pa_bots`).Scan(&botCount)
			_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.config WHERE key LIKE 'import.%'`).Scan(&markerCount)
			if botCount != 0 || markerCount != 0 {
				t.Fatalf("R16-04 dst symlink dry=%v persisted bots=%d markers=%d!", dry, botCount, markerCount)
			}
			_ = tdb.Close()
		}
	})

	t.Run("connector_credential_version_send_collision_rejected_before_db_commit", func(t *testing.T) {
		for _, badVer := range []string{"send", "SEND"} {
			base := t.TempDir()
			credDir := filepath.Join(base, "bots", "b1", "connectors", "c1")
			if err := os.MkdirAll(credDir, 0o700); err != nil {
				t.Fatalf("mkdir credDir: %v", err)
			}
			if err := os.WriteFile(filepath.Join(credDir, badVer), []byte("Authorization: Bearer secret\n"), 0o600); err != nil {
				t.Fatalf("write cred: %v", err)
			}

			legDB := filepath.Join(base, "gian.db")
			ldb := openSeeded121MigrationLegacyDB(t, legDB)
			_, err := ldb.Exec(`
				INSERT INTO pa_bots (id, name, instructions, agent_id, created_at)
				VALUES ('b1', 'Bot1', 'help', 'ag1', '2026-10-01T00:00:00Z');
				INSERT INTO pa_connectors (id, bot_id, name, description, wake, token_hash, credential_version, revoked_at, created_at)
				VALUES ('c1', 'b1', 'Conn', '', 1, 'tokhash', ?, NULL, 1730000000000);
			`, badVer)
			if err != nil {
				t.Fatalf("seed connector %q: %v", badVer, err)
			}
			_ = ldb.Close()

			for _, dry := range []bool{true, false} {
				targetDir := t.TempDir()
				tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
				if err != nil {
					t.Fatalf("open target: %v", err)
				}
				rep, impErr := Import(ctx, tdb, Options{
					LegacyDBPath:             legDB,
					LegacyDataDir:            base,
					TargetDataDir:            targetDir,
					CopyConnectorCredentials: true,
					DryRun:                   dry,
				})
				if !errors.Is(impErr, ErrFileConflict) {
					t.Fatalf("R16-04 credential_version=%q dry=%v expected ErrFileConflict, got err=%v rep=%+v", badVer, dry, impErr, rep)
				}
				if rep != nil && (rep.DBImported || rep.FilesCopied || rep.Reconciliation.Verified) {
					t.Fatalf("R16-04 credential_version=%q dry=%v must fail BEFORE DB commit: %+v", badVer, dry, rep)
				}
				var botCount, connCount, markerCount int
				_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.pa_bots`).Scan(&botCount)
				_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.pa_connectors`).Scan(&connCount)
				_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.config WHERE key LIKE 'import.%'`).Scan(&markerCount)
				if botCount != 0 || connCount != 0 || markerCount != 0 {
					t.Fatalf("R16-04 credential_version=%q dry=%v persisted bots=%d conns=%d markers=%d!", badVer, dry, botCount, connCount, markerCount)
				}
				_ = tdb.Close()
			}
		}
	})

	t.Run("non_writable_destination_dir_rejected_before_db_commit", func(t *testing.T) {
		base := t.TempDir()
		srcMem := filepath.Join(base, "bots", "b1", "memory")
		if err := os.MkdirAll(srcMem, 0o700); err != nil {
			t.Fatalf("mkdir srcMem: %v", err)
		}
		if err := os.WriteFile(filepath.Join(srcMem, "m.md"), []byte("hello"), 0o600); err != nil {
			t.Fatalf("write srcMem: %v", err)
		}
		legDB := filepath.Join(base, "gian.db")
		ldb := openSeeded121MigrationLegacyDB(t, legDB)
		if _, err := ldb.Exec(`INSERT INTO pa_bots (id, name, instructions, agent_id, created_at) VALUES ('b1', 'Bot1', 'help', 'ag1', '2026-10-01T00:00:00Z')`); err != nil {
			t.Fatalf("seed bot: %v", err)
		}
		_ = ldb.Close()

		for _, dry := range []bool{true, false} {
			dbDir := t.TempDir()
			targetDir := t.TempDir()
			roBotsDir := filepath.Join(targetDir, "bots")
			if err := os.MkdirAll(roBotsDir, 0o700); err != nil {
				t.Fatalf("mkdir roBotsDir: %v", err)
			}
			if err := os.Chmod(roBotsDir, 0o500); err != nil {
				t.Fatalf("chmod 0500: %v", err)
			}
			t.Cleanup(func() { _ = os.Chmod(roBotsDir, 0o700) })

			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dbDir, "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			rep, impErr := Import(ctx, tdb, Options{
				LegacyDBPath:  legDB,
				LegacyDataDir: base,
				TargetDataDir: targetDir,
				CopyBotMemory: true,
				DryRun:        dry,
			})
			if !errors.Is(impErr, ErrInvalidPermissions) {
				t.Fatalf("R16-04 readonly dst bots dir dry=%v expected ErrInvalidPermissions, got err=%v rep=%+v", dry, impErr, rep)
			}
			var botCount, markerCount int
			_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.pa_bots`).Scan(&botCount)
			_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.config WHERE key LIKE 'import.%'`).Scan(&markerCount)
			if botCount != 0 || markerCount != 0 {
				t.Fatalf("R16-04 readonly dst bots dir dry=%v persisted bots=%d markers=%d!", dry, botCount, markerCount)
			}
			_ = tdb.Close()
		}
	})
}

// TestR16_05_StrictJSONObjectDecodingAcrossInboxChannelAndTranslation reproduces Codex Round 16 R16-05:
// Whitespace-only inbox JSON, channel entry body "null"/"   "/"{} {}", and translation record_json
// "{} {}"/"null"/"   "/"{bad" MUST ALL fail closed with ErrInvalidLegacyData (never falling back to raw text)!
func TestR16_05_StrictJSONObjectDecodingAcrossInboxChannelAndTranslation(t *testing.T) {
	ctx := context.Background()

	t.Run("inbox_whitespace_and_empty_display_json_rejected", func(t *testing.T) {
		for _, bad := range []string{"   ", "", "\t\n"} {
			for _, dry := range []bool{true, false} {
				base := t.TempDir()
				legDB := filepath.Join(base, "gian.db")
				ldb := openSeeded121MigrationLegacyDB(t, legDB)
				_, err := ldb.Exec(`
					INSERT INTO inbox_items (
						id, source_key, source_kind, status, generation, revision,
						title, summary, target_json, display_json,
						tombstone, created_at, updated_at
					) VALUES (
						'in-ws', 'sk-ws', 'product.update', 'pending', 1, 1,
						'T', 'S', '{}', ?, 0, '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z'
					)
				`, bad)
				if err != nil {
					t.Fatalf("seed inbox ws=%q: %v", bad, err)
				}
				_ = ldb.Close()

				targetDir := t.TempDir()
				tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
				if err != nil {
					t.Fatalf("open target: %v", err)
				}
				rep, impErr := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir, DryRun: dry})
				if !errors.Is(impErr, ErrInvalidLegacyData) {
					t.Fatalf("R16-05 inbox display_json=%q dry=%v expected ErrInvalidLegacyData, got err=%v rep=%+v", bad, dry, impErr, rep)
				}
				_ = tdb.Close()
			}
		}
	})

	t.Run("channel_entry_body_null_nonobject_and_malformed_rejected", func(t *testing.T) {
		// 1. Valid non-object JSON (accepted by SQLite CHECK(json_valid(body)) in 121-migration schema)
		for _, bad := range []string{"null", "[]", "123", `"str"`} {
			for _, dry := range []bool{true, false} {
				base := t.TempDir()
				legDB := filepath.Join(base, "gian.db")
				ldb := openSeeded121MigrationLegacyDB(t, legDB)
				_, err := ldb.Exec(`
					INSERT INTO sessions (id, executor, native_session_id, status, created_at, updated_at)
					VALUES ('s1', 'claude', 'ns1', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
					INSERT INTO pa_bots (id, name, instructions, agent_id, created_at)
					VALUES ('b1', 'Bot1', 'help', 'ag1', '2026-10-01T00:00:00Z');
					INSERT INTO pa_channel_epochs (bot_id, session_id, epoch) VALUES ('b1', 's1', 'ep1');
					INSERT INTO pa_channel_entries (id, epoch, source_key, seq, scope, kind, created_at, revision, attention, body)
					VALUES ('e-bad', 'ep1', 'sk1', 1, 'channel', 'message', 1730000001000, 1, 'none', ?);
				`, bad)
				if err != nil {
					t.Fatalf("seed channel entry bad=%q: %v", bad, err)
				}
				_ = ldb.Close()

				targetDir := t.TempDir()
				tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
				if err != nil {
					t.Fatalf("open target: %v", err)
				}
				rep, impErr := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir, DryRun: dry})
				if !errors.Is(impErr, ErrInvalidLegacyData) {
					t.Fatalf("R16-05 channel entry body=%q dry=%v expected ErrInvalidLegacyData, got err=%v rep=%+v", bad, dry, impErr, rep)
				}
				_ = tdb.Close()
			}
		}
		// 2. Whitespace-only, malformed, and trailing-token bodies (pre-CHECK legacy schema)
		for _, bad := range []string{"   ", "{bad", "{} {}"} {
			base := t.TempDir()
			legDB := filepath.Join(base, "gian.db")
			ldb, err := sql.Open("sqlite3", legDB)
			if err != nil {
				t.Fatalf("open legacy: %v", err)
			}
			_, err = ldb.Exec(`
				CREATE TABLE pa_channel_epochs (bot_id TEXT, session_id TEXT, epoch TEXT);
				CREATE TABLE pa_channel_entries (seq INTEGER PRIMARY KEY, id TEXT, epoch TEXT, scope TEXT, root_id TEXT, kind TEXT, created_at INTEGER, body TEXT);
				INSERT INTO pa_channel_epochs VALUES ('b1', 's1', 'ep1');
				INSERT INTO pa_channel_entries VALUES (1, 'e-bad', 'ep1', 'channel', NULL, 'message', 1730000001000, ?);
			`, bad)
			if err != nil {
				t.Fatalf("seed pre-check channel entry bad=%q: %v", bad, err)
			}
			_ = ldb.Close()

			targetDir := t.TempDir()
			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			rep, impErr := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir})
			if !errors.Is(impErr, ErrInvalidLegacyData) {
				t.Fatalf("R16-05 pre-check channel entry body=%q expected ErrInvalidLegacyData, got err=%v rep=%+v", bad, impErr, rep)
			}
			_ = tdb.Close()
		}
	})

	t.Run("translation_record_json_trailing_tokens_and_malformed_rejected", func(t *testing.T) {
		for _, bad := range []string{"{} {}", "null", "   ", "[]", "{bad"} {
			for _, tbl := range []struct {
				name     string
				scopeCol string
			}{
				{"translation_results", "session_id"},
				{"im_translation_results", "scope_id"},
			} {
				base := t.TempDir()
				legDB := filepath.Join(base, "gian.db")
				ldb := openSeeded121MigrationLegacyDB(t, legDB)
				if tbl.name == "translation_results" {
					_, err := ldb.Exec(`
						INSERT INTO sessions (id, executor, native_session_id, status, created_at, updated_at)
						VALUES ('s1', 'claude', 'ns1', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
						INSERT INTO translation_results (id, session_id, cache_key, record_json, created_at)
						VALUES ('tr1', 's1', 'ck1', ?, '2026-10-01T00:00:00Z');
					`, bad)
					if err != nil {
						t.Fatalf("seed translation_results bad=%q: %v", bad, err)
					}
				} else {
					_, err := ldb.Exec(`
						INSERT INTO im_translation_results (id, scope_id, cache_key, record_json, created_at)
						VALUES ('tr1', 'room-1', 'ck1', ?, '2026-10-01T00:00:00Z');
					`, bad)
					if err != nil {
						t.Fatalf("seed im_translation_results bad=%q: %v", bad, err)
					}
				}
				_ = ldb.Close()

				for _, dry := range []bool{true, false} {
					targetDir := t.TempDir()
					tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
					if err != nil {
						t.Fatalf("open target: %v", err)
					}
					rep, impErr := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir, DryRun: dry})
					if !errors.Is(impErr, ErrInvalidLegacyData) {
						t.Fatalf("R16-05 %s record_json=%q dry=%v expected ErrInvalidLegacyData, got err=%v rep=%+v", tbl.name, bad, dry, impErr, rep)
					}
					_ = tdb.Close()
				}
			}
		}
	})
}

// TestR16_06_SearchBackfillInvalidationVerifiedInTxAndAllowsPostIndexRetry reproduces Codex Round 16 R16-06:
//  1. A target DB trigger ignoring or reverting search.backfill_complete='0' MUST cause the initial
//     import transaction to fail closed and roll back (0 sessions, 0 markers, Verified=false).
//  2. After a clean import completes and legitimate FTS backfill sets search.backfill_complete='1',
//     a subsequent ordinary retry MUST still succeed with AlreadyImported=true, Verified=true!
func TestR16_06_SearchBackfillInvalidationVerifiedInTxAndAllowsPostIndexRetry(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	legDB := filepath.Join(base, "gian.db")
	ldb := openSeeded121MigrationLegacyDB(t, legDB)
	_, err := ldb.Exec(`
		INSERT INTO sessions (id, executor, native_session_id, status, created_at, updated_at)
		VALUES ('s1', 'claude', 'ns1', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
	`)
	if err != nil {
		t.Fatalf("seed legacy: %v", err)
	}
	_ = ldb.Close()

	triggerCases := []struct {
		name string
		sql  string
	}{
		{
			name: "before_update_raise_ignore",
			sql: `
				INSERT INTO main.config (key, value, updated_at) VALUES ('search.backfill_complete', '1', datetime('now'));
				CREATE TRIGGER ignore_bf_update BEFORE UPDATE ON config
				WHEN NEW.key = 'search.backfill_complete'
				BEGIN
					SELECT RAISE(IGNORE);
				END;
			`,
		},
		{
			name: "after_update_revert_to_one",
			sql: `
				INSERT INTO main.config (key, value, updated_at) VALUES ('search.backfill_complete', '1', datetime('now'));
				CREATE TRIGGER revert_bf_update AFTER UPDATE ON config
				WHEN NEW.key = 'search.backfill_complete' AND NEW.value = '0'
				BEGIN
					UPDATE config SET value = '1' WHERE key = 'search.backfill_complete';
				END;
			`,
		},
	}

	for _, tc := range triggerCases {
		t.Run(tc.name, func(t *testing.T) {
			targetDir := t.TempDir()
			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			defer tdb.Close()
			if _, err := tdb.Writer().ExecContext(ctx, tc.sql); err != nil {
				t.Fatalf("install trigger %s: %v", tc.name, err)
			}

			rep, impErr := Import(ctx, tdb, Options{
				LegacyDBPath:  legDB,
				LegacyDataDir: base,
				TargetDataDir: targetDir,
			})
			if !errors.Is(impErr, ErrReconciliationFailed) {
				t.Fatalf("R16-06 %s expected ErrReconciliationFailed, got err=%v rep=%+v", tc.name, impErr, rep)
			}
			if rep != nil && (rep.DBImported || rep.Reconciliation.Verified) {
				t.Fatalf("R16-06 %s must roll back without DBImported/Verified: %+v", tc.name, rep)
			}
			var sessCount, markerCount int
			_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.sessions`).Scan(&sessCount)
			_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.config WHERE key LIKE 'import.%'`).Scan(&markerCount)
			if sessCount != 0 || markerCount != 0 {
				t.Fatalf("R16-06 %s did not roll back: sessions=%d markers=%d", tc.name, sessCount, markerCount)
			}
		})
	}

	t.Run("post_index_retry_succeeds_when_backfill_complete_is_one", func(t *testing.T) {
		targetDir := t.TempDir()
		tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
		if err != nil {
			t.Fatalf("open target: %v", err)
		}
		defer tdb.Close()

		rep1, err := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir})
		if err != nil || !rep1.Reconciliation.Verified {
			t.Fatalf("initial import failed: rep=%+v err=%v", rep1, err)
		}
		// Simulate legitimate FTS backfill completing and setting search.backfill_complete = '1'.
		if _, err := tdb.Writer().ExecContext(ctx, `UPDATE main.config SET value = '1' WHERE key = 'search.backfill_complete'`); err != nil {
			t.Fatalf("set backfill_complete=1: %v", err)
		}
		rep2, err := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir})
		if err != nil || !rep2.AlreadyImported || !rep2.Reconciliation.Verified {
			t.Fatalf("R16-06 ordinary retry after legitimate FTS backfill failed: rep=%+v err=%v", rep2, err)
		}
	})
}

// TestR16_07_SettingsJSONNullReservedKeyRejected reproduces Codex Round 16 R16-07:
// settings.json containing reserved internal keys with null values (e.g. {"search.x":null},
// {"import.foo":null}, or nested {"settings":{"search.x":null}}) MUST fail closed!
func TestR16_07_SettingsJSONNullReservedKeyRejected(t *testing.T) {
	ctx := context.Background()
	payloads := []string{
		`{"search.x":null}`,
		`{"search.backfill_complete":null}`,
		`{"import.legacy_07x.complete.fake":null}`,
		`{"settings":{"search.x":null}}`,
		`{"search.x":null,"settings":{"ui.theme":"dark"}}`,
	}

	for _, raw := range payloads {
		base := t.TempDir()
		legDB := filepath.Join(base, "gian.db")
		ldb := openSeeded121MigrationLegacyDB(t, legDB)
		_ = ldb.Close()
		if err := os.WriteFile(filepath.Join(base, "settings.json"), []byte(raw), 0o600); err != nil {
			t.Fatalf("write settings.json: %v", err)
		}

		for _, dry := range []bool{true, false} {
			targetDir := t.TempDir()
			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			rep, impErr := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir, DryRun: dry})
			if !errors.Is(impErr, ErrInvalidLegacyData) {
				t.Fatalf("R16-07 settings.json=%s dry=%v expected ErrInvalidLegacyData, got err=%v rep=%+v", raw, dry, impErr, rep)
			}
			if rep != nil && rep.Reconciliation.Verified {
				t.Fatalf("R16-07 settings.json=%s dry=%v must NOT report Verified=true: %+v", raw, dry, rep)
			}
			_ = tdb.Close()
		}
	}
}

// TestR17_01_ChannelEntryEmptyTextAndStructuredMetadataLossless reproduces Codex Round 17 R17-01:
//  1. A valid TS owner entry with explicit text:"" and attachments MUST set im_messages.body == ""
//     (NEVER dumping the raw JSON object into im_messages.body).
//  2. Structured fields (context_items, composer_document, receipt, receiptDetail, destination, summary,
//     originTitle, etc.) MUST be persisted losslessly and canonically verified on retry!
func TestR17_01_ChannelEntryEmptyTextAndStructuredMetadataLossless(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	legDB := filepath.Join(base, "gian.db")
	ldb := openSeeded121MigrationLegacyDB(t, legDB)
	_, err := ldb.Exec(`
		INSERT INTO sessions (id, executor, native_session_id, status, created_at, updated_at)
		VALUES ('s1', 'claude', 'ns1', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
		INSERT INTO pa_bots (id, name, instructions, agent_id, created_at)
		VALUES ('b1', 'Bot1', 'help', 'ag1', '2026-10-01T00:00:00Z');
		INSERT INTO pa_channel_epochs (bot_id, session_id, epoch) VALUES ('b1', 's1', 'ep1');
		INSERT INTO pa_channel_entries (id, epoch, source_key, seq, scope, kind, created_at, revision, attention, body) VALUES
			('e-empty', 'ep1', 'owner:ev1', 1, 'channel', 'message', 1730000001000, 1, 'none',
			 '{"text":"","author":"owner","receipt":"pending","receiptDetail":null,"attention":"none","reactions":[],"attachments":[{"ref":"photo.png","name":"photo.png","kind":"image"}],"kind":"message","destination":{"scope":"channel","botId":"b1"}}'),
			('e-rich',  'ep1', 'owner:ev2', 2, 'channel', 'message', 1730000002000, 3, 'none',
			 '{"text":"Ship it","author":"owner","context_items":[{"type":"file","path":"src/app.ts"}],"composer_document":{"blocks":[{"type":"text","text":"Ship it"}]},"receipt":"done","receiptDetail":"delivered-ok","originTitle":"Deploy Thread","attention":"none","reactions":[],"attachments":[]}');
	`)
	if err != nil {
		t.Fatalf("seed legacy: %v", err)
	}
	_ = ldb.Close()

	targetDir := t.TempDir()
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	rep, err := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir})
	if err != nil || !rep.Reconciliation.Verified {
		t.Fatalf("R17-01 import failed: rep=%+v err=%v", rep, err)
	}

	// 1. Explicit text:"" MUST become exact "" (never raw JSON object!)
	var emptyBody, richBody string
	if err := tdb.Reader().QueryRowContext(ctx, `SELECT body FROM main.im_messages WHERE id = 'pa-entry:e-empty'`).Scan(&emptyBody); err != nil {
		t.Fatalf("query e-empty body: %v", err)
	}
	if emptyBody != "" {
		t.Fatalf("R17-01 e-empty im_messages.body = %q, want exact empty string ''", emptyBody)
	}
	if err := tdb.Reader().QueryRowContext(ctx, `SELECT body FROM main.im_messages WHERE id = 'pa-entry:e-rich'`).Scan(&richBody); err != nil {
		t.Fatalf("query e-rich body: %v", err)
	}
	if richBody != "Ship it" {
		t.Fatalf("R17-01 e-rich im_messages.body = %q, want 'Ship it'", richBody)
	}

	// 2. Verify ALL structured metadata (context_items, composer_document, receipt, receiptDetail, originTitle, destination) survived!
	richMeta, found, err := tdb.Settings().GetRaw(ctx, legacyMetaPrefix+"im_message.pa-entry:e-rich")
	if err != nil || !found {
		t.Fatalf("R17-01 missing im_message meta for e-rich: found=%v err=%v", found, err)
	}
	for _, needle := range []string{`"context_items"`, `"src/app.ts"`, `"composer_document"`, `"receipt":"done"`, `"receiptDetail":"delivered-ok"`, `"originTitle":"Deploy Thread"`, `"source_key":"owner:ev2"`} {
		if !strings.Contains(richMeta, needle) {
			t.Fatalf("R17-01 e-rich metadata missing %s: %s", needle, richMeta)
		}
	}

	// 3. Tampering with persisted rich metadata MUST fail ForceReverify verification!
	if _, err := tdb.Writer().ExecContext(ctx, `UPDATE main.config SET value = '{"epoch":"ep1"}' WHERE key = ?`, legacyMetaPrefix+"im_message.pa-entry:e-rich"); err != nil {
		t.Fatalf("tamper rich meta: %v", err)
	}
	repTamper, errTamper := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir, ForceReverify: true})
	if !errors.Is(errTamper, ErrReconciliationFailed) {
		t.Fatalf("R17-01 tampered structured metadata expected ErrReconciliationFailed, got err=%v rep=%+v", errTamper, repTamper)
	}
}

// TestR17_02_BidirectionalAttachmentValidationAndEmptyMessageID reproduces Codex Round 17 R17-02:
//  1. Valid TS pattern (pa_group_attachments.message_id=NULL linked via pa_group_messages.attachments[].ref)
//     succeeds and reconciles im_message_attachments.
//  2. Cross-group reverse ref (group g message referencing attachment owned by group h with message_id=NULL)
//     and missing reverse ref MUST fail closed with ErrInvalidLegacyData.
//  3. Explicit empty string pa_group_attachments.message_id="" MUST be rejected (distinct from SQL NULL).
//  4. DM channel entry referencing a group attachment MUST fail closed.
func TestR17_02_BidirectionalAttachmentValidationAndEmptyMessageID(t *testing.T) {
	ctx := context.Background()

	t.Run("valid_ts_null_message_id_linked_by_message_attachments_ref", func(t *testing.T) {
		base := t.TempDir()
		attRel := filepath.Join("attachments", "channels", "g", "a-ok.txt")
		if err := os.MkdirAll(filepath.Dir(filepath.Join(base, attRel)), 0o700); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		if err := os.WriteFile(filepath.Join(base, attRel), []byte("valid-doc"), 0o600); err != nil {
			t.Fatalf("write: %v", err)
		}
		legDB := filepath.Join(base, "gian.db")
		ldb := openSeeded121MigrationLegacyDB(t, legDB)
		_, err := ldb.Exec(`
			INSERT INTO pa_conversations (id, kind, creator_kind, creator_id, created_at)
			VALUES ('g', 'group', 'owner', 'owner-local', 1730000000000);
			INSERT INTO pa_group_rooms (channel_id, epoch, title) VALUES ('g', 'ep-g', 'Group G');
			INSERT INTO pa_group_attachments (id, channel_id, epoch, message_id, storage_path, mime, size, name, created_at)
			VALUES ('a-ok', 'g', 'ep-g', NULL, ?, 'text/plain', 9, 'a-ok.txt', 1730000001000);
			INSERT INTO pa_group_messages (id, channel_id, epoch, root_id, created_at, author_kind, author_id, author_name, text, mentioned, attachments, also_send)
			VALUES ('m-g', 'g', 'ep-g', NULL, 1730000002000, 'owner', 'owner-local', 'Owner', 'see file', '[]', '[{"ref":"a-ok","name":"a-ok.txt","kind":"file"}]', 0);
		`, attRel)
		if err != nil {
			t.Fatalf("seed legacy: %v", err)
		}
		_ = ldb.Close()

		targetDir := t.TempDir()
		tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
		if err != nil {
			t.Fatalf("open target: %v", err)
		}
		defer tdb.Close()

		rep, err := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir})
		if err != nil || !rep.Reconciliation.Verified {
			t.Fatalf("R17-02 valid NULL-message_id attachment import failed: rep=%+v err=%v", rep, err)
		}
		assoc, found, err := tdb.Settings().GetRaw(ctx, legacyMetaPrefix+"im_message_attachments.m-g")
		if err != nil || !found || !strings.Contains(assoc, `"a-ok"`) {
			t.Fatalf("R17-02 expected reconciled im_message_attachments.m-g containing a-ok, got found=%v val=%s err=%v", found, assoc, err)
		}
	})

	t.Run("cross_group_reverse_ref_with_null_message_id_rejected", func(t *testing.T) {
		base := t.TempDir()
		attRel := filepath.Join("attachments", "channels", "h", "a-h.txt")
		if err := os.MkdirAll(filepath.Dir(filepath.Join(base, attRel)), 0o700); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		if err := os.WriteFile(filepath.Join(base, attRel), []byte("secret-h"), 0o600); err != nil {
			t.Fatalf("write: %v", err)
		}
		legDB := filepath.Join(base, "gian.db")
		ldb := openSeeded121MigrationLegacyDB(t, legDB)
		_, err := ldb.Exec(`
			INSERT INTO pa_conversations (id, kind, creator_kind, creator_id, created_at) VALUES
				('g', 'group', 'owner', 'owner-local', 1730000000000),
				('h', 'group', 'owner', 'owner-local', 1730000000000);
			INSERT INTO pa_group_rooms (channel_id, epoch, title) VALUES
				('g', 'ep-g', 'Group G'),
				('h', 'ep-h', 'Group H');
			INSERT INTO pa_group_attachments (id, channel_id, epoch, message_id, storage_path, mime, size, name, created_at)
			VALUES ('a-h', 'h', 'ep-h', NULL, ?, 'text/plain', 8, 'a-h.txt', 1730000001000);
			INSERT INTO pa_group_messages (id, channel_id, epoch, root_id, created_at, author_kind, author_id, author_name, text, mentioned, attachments, also_send)
			VALUES ('m-g', 'g', 'ep-g', NULL, 1730000002000, 'owner', 'owner-local', 'Owner', 'stealing h att', '[]', '[{"ref":"a-h","name":"a-h.txt","kind":"file"}]', 0);
		`, attRel)
		if err != nil {
			t.Fatalf("seed legacy: %v", err)
		}
		_ = ldb.Close()

		for _, dry := range []bool{true, false} {
			targetDir := t.TempDir()
			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			rep, impErr := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir, DryRun: dry})
			if !errors.Is(impErr, ErrInvalidLegacyData) {
				t.Fatalf("R17-02 cross-group reverse ref dry=%v expected ErrInvalidLegacyData, got err=%v rep=%+v", dry, impErr, rep)
			}
			_ = tdb.Close()
		}
	})

	t.Run("empty_string_message_id_rejected_distinct_from_sql_null", func(t *testing.T) {
		base := t.TempDir()
		attRel := filepath.Join("attachments", "channels", "g", "empty-mid.txt")
		if err := os.MkdirAll(filepath.Dir(filepath.Join(base, attRel)), 0o700); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		if err := os.WriteFile(filepath.Join(base, attRel), []byte("data"), 0o600); err != nil {
			t.Fatalf("write: %v", err)
		}
		legDB := filepath.Join(base, "gian.db")
		ldb := openSeeded121MigrationLegacyDB(t, legDB)
		_, err := ldb.Exec(`
			INSERT INTO pa_conversations (id, kind, creator_kind, creator_id, created_at)
			VALUES ('g', 'group', 'owner', 'owner-local', 1730000000000);
			INSERT INTO pa_group_rooms (channel_id, epoch, title) VALUES ('g', 'ep-g', 'Group G');
			INSERT INTO pa_group_attachments (id, channel_id, epoch, message_id, storage_path, mime, size, name, created_at)
			VALUES ('a-empty-mid', 'g', 'ep-g', '', ?, 'text/plain', 4, 'empty-mid.txt', 1730000001000);
		`, attRel)
		if err != nil {
			t.Fatalf("seed legacy: %v", err)
		}
		_ = ldb.Close()

		for _, dry := range []bool{true, false} {
			targetDir := t.TempDir()
			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			rep, impErr := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir, DryRun: dry})
			if !errors.Is(impErr, ErrInvalidLegacyData) {
				t.Fatalf("R17-02 empty string message_id dry=%v expected ErrInvalidLegacyData, got err=%v rep=%+v", dry, impErr, rep)
			}
			_ = tdb.Close()
		}
	})

	t.Run("dm_entry_referencing_group_attachment_rejected", func(t *testing.T) {
		base := t.TempDir()
		attRel := filepath.Join("attachments", "channels", "g", "a-g.txt")
		if err := os.MkdirAll(filepath.Dir(filepath.Join(base, attRel)), 0o700); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		if err := os.WriteFile(filepath.Join(base, attRel), []byte("grp"), 0o600); err != nil {
			t.Fatalf("write: %v", err)
		}
		legDB := filepath.Join(base, "gian.db")
		ldb := openSeeded121MigrationLegacyDB(t, legDB)
		_, err := ldb.Exec(`
			INSERT INTO sessions (id, executor, native_session_id, status, created_at, updated_at)
			VALUES ('s1', 'claude', 'ns1', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
			INSERT INTO pa_bots (id, name, instructions, agent_id, created_at)
			VALUES ('b1', 'Bot1', 'help', 'ag1', '2026-10-01T00:00:00Z');
			INSERT INTO pa_conversations (id, kind, creator_kind, creator_id, created_at)
			VALUES ('g', 'group', 'owner', 'owner-local', 1730000000000);
			INSERT INTO pa_group_rooms (channel_id, epoch, title) VALUES ('g', 'ep-g', 'Group G');
			INSERT INTO pa_group_attachments (id, channel_id, epoch, message_id, storage_path, mime, size, name, created_at)
			VALUES ('a-g', 'g', 'ep-g', NULL, ?, 'text/plain', 3, 'a-g.txt', 1730000001000);
			INSERT INTO pa_channel_epochs (bot_id, session_id, epoch) VALUES ('b1', 's1', 'ep-dm');
			INSERT INTO pa_channel_entries (id, epoch, source_key, seq, scope, kind, created_at, revision, attention, body)
			VALUES ('dm-steal', 'ep-dm', 'sk1', 1, 'channel', 'message', 1730000002000, 1, 'none', '{"text":"steal","author":"owner","attachments":[{"ref":"a-g","name":"a-g.txt","kind":"file"}]}');
		`, attRel)
		if err != nil {
			t.Fatalf("seed legacy: %v", err)
		}
		_ = ldb.Close()

		for _, dry := range []bool{true, false} {
			targetDir := t.TempDir()
			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			rep, impErr := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir, DryRun: dry})
			if !errors.Is(impErr, ErrInvalidLegacyData) {
				t.Fatalf("R17-02 DM->group attachment ref dry=%v expected ErrInvalidLegacyData, got err=%v rep=%+v", dry, impErr, rep)
			}
			_ = tdb.Close()
		}
	})
}

// TestR17_03_ContradictoryOwnerAuthorIDRejected reproduces Codex Round 17 R17-03:
// Explicit {"authorKind":"owner","authorId":"bot1"} (or group message author_kind='owner', author_id='bot1')
// MUST fail closed with ErrInvalidLegacyData rather than fabricating legacy-human-member:bot1!
func TestR17_03_ContradictoryOwnerAuthorIDRejected(t *testing.T) {
	ctx := context.Background()

	t.Run("channel_entry_contradictory_owner_author_id", func(t *testing.T) {
		for _, body := range []string{
			`{"authorKind":"owner","authorId":"bot1","text":"spoofed"}`,
			`{"authorKind":"owner","author_id":"alice","text":"spoofed"}`,
			`{"authorKind":"owner","author":"bot","text":"contradictory"}`,
		} {
			base := t.TempDir()
			legDB := filepath.Join(base, "gian.db")
			ldb := openSeeded121MigrationLegacyDB(t, legDB)
			_, err := ldb.Exec(`
				INSERT INTO sessions (id, executor, native_session_id, status, created_at, updated_at)
				VALUES ('s1', 'claude', 'ns1', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
				INSERT INTO pa_bots (id, name, instructions, agent_id, created_at)
				VALUES ('bot1', 'Bot1', 'help', 'ag1', '2026-10-01T00:00:00Z');
				INSERT INTO pa_channel_epochs (bot_id, session_id, epoch) VALUES ('bot1', 's1', 'ep1');
				INSERT INTO pa_channel_entries (id, epoch, source_key, seq, scope, kind, created_at, revision, attention, body)
				VALUES ('e1', 'ep1', 'sk1', 1, 'channel', 'message', 1730000001000, 1, 'none', ?);
			`, body)
			if err != nil {
				t.Fatalf("seed legacy: %v", err)
			}
			_ = ldb.Close()

			for _, dry := range []bool{true, false} {
				targetDir := t.TempDir()
				tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
				if err != nil {
					t.Fatalf("open target: %v", err)
				}
				rep, impErr := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir, DryRun: dry})
				if !errors.Is(impErr, ErrInvalidLegacyData) {
					t.Fatalf("R17-03 body=%s dry=%v expected ErrInvalidLegacyData, got err=%v rep=%+v", body, dry, impErr, rep)
				}
				_ = tdb.Close()
			}
		}
	})

	t.Run("group_message_contradictory_owner_author_id", func(t *testing.T) {
		base := t.TempDir()
		legDB := filepath.Join(base, "gian.db")
		ldb := openSeeded121MigrationLegacyDB(t, legDB)
		_, err := ldb.Exec(`
			INSERT INTO pa_conversations (id, kind, creator_kind, creator_id, created_at)
			VALUES ('g', 'group', 'owner', 'owner-local', 1730000000000);
			INSERT INTO pa_group_rooms (channel_id, epoch, title) VALUES ('g', 'ep-g', 'Group');
			INSERT INTO pa_group_messages (id, channel_id, epoch, root_id, created_at, author_kind, author_id, author_name, text, mentioned, attachments, also_send)
			VALUES ('m1', 'g', 'ep-g', NULL, 1730000001000, 'owner', 'bot1', 'Spoof', 'hi', '[]', '[]', 0);
		`)
		if err != nil {
			t.Fatalf("seed legacy: %v", err)
		}
		_ = ldb.Close()

		for _, dry := range []bool{true, false} {
			targetDir := t.TempDir()
			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			rep, impErr := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir, DryRun: dry})
			if !errors.Is(impErr, ErrInvalidLegacyData) {
				t.Fatalf("R17-03 group message owner/bot1 dry=%v expected ErrInvalidLegacyData, got err=%v rep=%+v", dry, impErr, rep)
			}
			_ = tdb.Close()
		}
	})
}

// TestR17_04_UnifiedPreflightCrossCategoryCollisionsRejectedBeforeCommit reproduces Codex Round 17 R17-04:
// Cross-category destination collisions between generated connector helpers ("send"), connector creds,
// bot memory files, and group attachments (both exact "send" vs "send" AND file-vs-directory
// "send" vs "send/sub") MUST fail closed in preflight BEFORE DB commit in BOTH dry-run and real import
// with 0 entity rows and 0 markers persisted!
func TestR17_04_UnifiedPreflightCrossCategoryCollisionsRejectedBeforeCommit(t *testing.T) {
	ctx := context.Background()

	cases := []struct {
		name    string
		attRel  string
		copyMem bool
	}{
		{name: "attachment_collides_with_connector_send_exact", attRel: filepath.Join("bots", "b", "connectors", "c", "send"), copyMem: false},
		{name: "attachment_collides_with_connector_send_file_vs_dir", attRel: filepath.Join("bots", "b", "connectors", "c", "send", "sub"), copyMem: false},
		{name: "attachment_collides_with_bot_memory_file", attRel: filepath.Join("bots", "b", "memory", "notes.md"), copyMem: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			base := t.TempDir()
			// Seed connector credential file.
			credDir := filepath.Join(base, "bots", "b", "connectors", "c")
			if err := os.MkdirAll(credDir, 0o700); err != nil {
				t.Fatalf("mkdir credDir: %v", err)
			}
			if err := os.WriteFile(filepath.Join(credDir, "v1"), []byte("Authorization: Bearer tok\n"), 0o600); err != nil {
				t.Fatalf("write cred: %v", err)
			}
			// Seed attachment file at colliding path.
			attAbs := filepath.Join(base, tc.attRel)
			if err := os.MkdirAll(filepath.Dir(attAbs), 0o700); err != nil {
				t.Fatalf("mkdir att dir: %v", err)
			}
			if err := os.WriteFile(attAbs, []byte("colliding-attachment-bytes"), 0o600); err != nil {
				t.Fatalf("write att: %v", err)
			}

			legDB := filepath.Join(base, "gian.db")
			ldb := openSeeded121MigrationLegacyDB(t, legDB)
			_, err := ldb.Exec(`
				INSERT INTO pa_bots (id, name, instructions, agent_id, created_at)
				VALUES ('b', 'BotB', 'help', 'ag1', '2026-10-01T00:00:00Z');
				INSERT INTO pa_connectors (id, bot_id, name, description, wake, token_hash, credential_version, revoked_at, created_at)
				VALUES ('c', 'b', 'ConnC', '', 1, 'tokhash', 'v1', NULL, 1730000000000);
				INSERT INTO pa_conversations (id, kind, creator_kind, creator_id, created_at)
				VALUES ('g', 'group', 'owner', 'owner-local', 1730000000000);
				INSERT INTO pa_group_rooms (channel_id, epoch, title) VALUES ('g', 'ep-g', 'Group G');
				INSERT INTO pa_group_attachments (id, channel_id, epoch, message_id, storage_path, mime, size, name, created_at)
				VALUES ('att-col', 'g', 'ep-g', NULL, ?, 'text/plain', 26, 'collide', 1730000001000);
			`, tc.attRel)
			if err != nil {
				t.Fatalf("seed legacy: %v", err)
			}
			_ = ldb.Close()

			for _, dry := range []bool{true, false} {
				targetDir := t.TempDir()
				tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
				if err != nil {
					t.Fatalf("open target: %v", err)
				}
				rep, impErr := Import(ctx, tdb, Options{
					LegacyDBPath:             legDB,
					LegacyDataDir:            base,
					TargetDataDir:            targetDir,
					CopyBotMemory:            tc.copyMem,
					CopyConnectorCredentials: true,
					DryRun:                   dry,
				})
				if !errors.Is(impErr, ErrFileConflict) {
					t.Fatalf("R17-04 %s dry=%v expected ErrFileConflict, got err=%v rep=%+v", tc.name, dry, impErr, rep)
				}
				if rep != nil && (rep.DBImported || rep.FilesCopied || rep.Reconciliation.Verified) {
					t.Fatalf("R17-04 %s dry=%v must fail BEFORE DB commit: %+v", tc.name, dry, rep)
				}
				var bots, conns, convs, markers int
				_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.pa_bots`).Scan(&bots)
				_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.pa_connectors`).Scan(&conns)
				_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.im_conversations`).Scan(&convs)
				_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.config WHERE key LIKE 'import.%'`).Scan(&markers)
				if bots != 0 || conns != 0 || convs != 0 || markers != 0 {
					t.Fatalf("R17-04 %s dry=%v persisted bots=%d conns=%d convs=%d markers=%d!", tc.name, dry, bots, conns, convs, markers)
				}
				_ = tdb.Close()
			}
		})
	}
}

// TestR17_05_JSON64BitIntegerPrecisionPreservedLosslessly reproduces Codex Round 17 R17-05:
// 64-bit integers beyond float64 precision (e.g. 9007199254740993) across inbox_items, channel
// entries, settings.json, and agents.json MUST round-trip with exact precision (never 9007199254740992)!
func TestR17_05_JSON64BitIntegerPrecisionPreservedLosslessly(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	legDB := filepath.Join(base, "gian.db")
	ldb := openSeeded121MigrationLegacyDB(t, legDB)
	_, err := ldb.Exec(`
		INSERT INTO sessions (id, executor, native_session_id, status, created_at, updated_at)
		VALUES ('s1', 'claude', 'ns1', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
		INSERT INTO pa_bots (id, name, instructions, agent_id, created_at)
		VALUES ('b1', 'Bot1', 'help', 'ag1', '2026-10-01T00:00:00Z');
		INSERT INTO pa_channel_epochs (bot_id, session_id, epoch) VALUES ('b1', 's1', 'ep1');
		INSERT INTO pa_channel_entries (id, epoch, source_key, seq, scope, kind, created_at, revision, attention, body)
		VALUES ('e-big', 'ep1', 'sk1', 1, 'channel', 'message', 1730000001000, 1, 'none', '{"author":"owner","text":"big","bigSeq":9007199254740993}');
		INSERT INTO inbox_items (
			id, source_key, source_kind, status, generation, revision,
			title, summary, target_json, display_json,
			tombstone, created_at, updated_at
		) VALUES (
			'in-big', 'sk-big', 'product.update', 'pending', 1, 1,
			'Big', 'Int', '{}', '{"offset":9007199254740993}',
			0, '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z'
		);
	`)
	if err != nil {
		t.Fatalf("seed legacy: %v", err)
	}
	_ = ldb.Close()

	if err := os.WriteFile(filepath.Join(base, "settings.json"), []byte(`{"bigCounter":9007199254740993}`), 0o600); err != nil {
		t.Fatalf("write settings.json: %v", err)
	}
	if err := os.WriteFile(filepath.Join(base, "agents.json"), []byte(`{"agents":[{"id":"ag1","name":"Agent1","pluginId":"claude","config":{"maxId":9007199254740993},"createdAt":"2026-10-01T00:00:00Z","updatedAt":"2026-10-01T00:00:00Z"}]}`), 0o600); err != nil {
		t.Fatalf("write agents.json: %v", err)
	}

	targetDir := t.TempDir()
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	rep1, err := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir})
	if err != nil || !rep1.Reconciliation.Verified {
		t.Fatalf("R17-05 import failed: rep=%+v err=%v", rep1, err)
	}

	var inboxPayload, agentCfg, settingVal string
	_ = tdb.Reader().QueryRowContext(ctx, `SELECT legacy_payload_json FROM main.inbox_items WHERE id = 'in-big'`).Scan(&inboxPayload)
	_ = tdb.Reader().QueryRowContext(ctx, `SELECT config_json FROM main.agents WHERE id = 'ag1'`).Scan(&agentCfg)
	_ = tdb.Reader().QueryRowContext(ctx, `SELECT value FROM main.config WHERE key = 'bigCounter'`).Scan(&settingVal)
	entryMeta, _, _ := tdb.Settings().GetRaw(ctx, legacyMetaPrefix+"im_message.pa-entry:e-big")

	const wantNum = "9007199254740993"
	for name, val := range map[string]string{
		"inbox_items.payload_json": inboxPayload,
		"agents.config_json":       agentCfg,
		"config.bigCounter":        settingVal,
		"im_message.e-big":         entryMeta,
	} {
		if !strings.Contains(val, wantNum) {
			t.Fatalf("R17-05 %s lost 64-bit integer precision! got=%s (want %s)", name, val, wantNum)
		}
	}

	rep2, err := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir})
	if err != nil || !rep2.AlreadyImported || !rep2.Reconciliation.Verified {
		t.Fatalf("R17-05 retry failed: rep=%+v err=%v", rep2, err)
	}
}

// TestR17_06_PostMarkerTriggerMutatingBackfillRollsBackAtomically reproduces Codex Round 17 R17-06:
// An AFTER INSERT trigger on main.config fired by the DB marker (or completion marker) restoring
// search.backfill_complete='1' MUST roll back the transaction atomically with ErrReconciliationFailed!
func TestR17_06_PostMarkerTriggerMutatingBackfillRollsBackAtomically(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	legDB := filepath.Join(base, "gian.db")
	ldb := openSeeded121MigrationLegacyDB(t, legDB)
	_, err := ldb.Exec(`
		INSERT INTO sessions (id, executor, native_session_id, status, created_at, updated_at)
		VALUES ('s1', 'claude', 'ns1', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
	`)
	if err != nil {
		t.Fatalf("seed legacy: %v", err)
	}
	_ = ldb.Close()

	t.Run("after_insert_db_marker_restores_backfill_one", func(t *testing.T) {
		targetDir := t.TempDir()
		tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
		if err != nil {
			t.Fatalf("open target: %v", err)
		}
		defer tdb.Close()

		_, err = tdb.Writer().ExecContext(ctx, `
			CREATE TRIGGER flip_bf_on_db_marker AFTER INSERT ON config
			WHEN NEW.key LIKE 'import.legacy_07x.db.%'
			BEGIN
				UPDATE config SET value = '1' WHERE key = 'search.backfill_complete';
			END;
		`)
		if err != nil {
			t.Fatalf("install trigger: %v", err)
		}

		rep, impErr := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir})
		if !errors.Is(impErr, ErrReconciliationFailed) {
			t.Fatalf("R17-06 db marker trigger expected ErrReconciliationFailed, got err=%v rep=%+v", impErr, rep)
		}
		if rep != nil && (rep.DBImported || rep.Reconciliation.Verified) {
			t.Fatalf("R17-06 must roll back without DBImported/Verified: %+v", rep)
		}
		var sessCount, markerCount int
		_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.sessions`).Scan(&sessCount)
		_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.config WHERE key LIKE 'import.%'`).Scan(&markerCount)
		if sessCount != 0 || markerCount != 0 {
			t.Fatalf("R17-06 db marker trigger did not roll back: sessions=%d markers=%d", sessCount, markerCount)
		}
	})

	t.Run("after_insert_complete_marker_restores_backfill_one", func(t *testing.T) {
		targetDir := t.TempDir()
		tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
		if err != nil {
			t.Fatalf("open target: %v", err)
		}
		defer tdb.Close()

		_, err = tdb.Writer().ExecContext(ctx, `
			CREATE TRIGGER flip_bf_on_complete_marker AFTER INSERT ON config
			WHEN NEW.key LIKE 'import.legacy_07x.complete.%'
			BEGIN
				UPDATE config SET value = '1' WHERE key = 'search.backfill_complete';
			END;
		`)
		if err != nil {
			t.Fatalf("install trigger: %v", err)
		}

		rep, impErr := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir})
		if !errors.Is(impErr, ErrReconciliationFailed) {
			t.Fatalf("R17-06 complete marker trigger expected ErrReconciliationFailed, got err=%v rep=%+v", impErr, rep)
		}
		if rep != nil && rep.Reconciliation.Verified {
			t.Fatalf("R17-06 complete marker trigger must NOT report Verified=true: %+v", rep)
		}
		var completeCount int
		_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.config WHERE key LIKE 'import.legacy_07x.complete.%'`).Scan(&completeCount)
		if completeCount != 0 {
			t.Fatalf("R17-06 complete marker trigger committed %d complete markers!", completeCount)
		}
	})
}

// TestR17_07_NonJSONUnicodeWhitespaceRejected reproduces Codex Round 17 R17-07:
// Non-RFC-8259 Unicode whitespace (e.g. NBSP \u00a0, ZWSP \u200b, BOM \ufeff) around JSON objects
// MUST fail closed with ErrInvalidLegacyData in both dry-run and real import!
func TestR17_07_NonJSONUnicodeWhitespaceRejected(t *testing.T) {
	ctx := context.Background()
	badJSONs := []string{
		"{}\u00a0",
		"\u00a0{}",
		"{}\u200b",
		"\ufeff{}",
	}

	t.Run("inbox_display_json_unicode_whitespace", func(t *testing.T) {
		for _, bad := range badJSONs {
			base := t.TempDir()
			legDB := filepath.Join(base, "gian.db")
			ldb := openSeeded121MigrationLegacyDB(t, legDB)
			_, err := ldb.Exec(`
				INSERT INTO inbox_items (
					id, source_key, source_kind, status, generation, revision,
					title, summary, target_json, display_json,
					tombstone, created_at, updated_at
				) VALUES (
					'in-nbsp', 'sk-nbsp', 'product.update', 'pending', 1, 1,
					'T', 'S', '{}', ?, 0, '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z'
				)
			`, bad)
			if err != nil {
				t.Fatalf("seed inbox bad=%q: %v", bad, err)
			}
			_ = ldb.Close()

			for _, dry := range []bool{true, false} {
				targetDir := t.TempDir()
				tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
				if err != nil {
					t.Fatalf("open target: %v", err)
				}
				rep, impErr := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir, DryRun: dry})
				if !errors.Is(impErr, ErrInvalidLegacyData) {
					t.Fatalf("R17-07 inbox display_json=%q dry=%v expected ErrInvalidLegacyData, got err=%v rep=%+v", bad, dry, impErr, rep)
				}
				_ = tdb.Close()
			}
		}
	})

	t.Run("settings_json_unicode_whitespace", func(t *testing.T) {
		base := t.TempDir()
		legDB := filepath.Join(base, "gian.db")
		ldb := openSeeded121MigrationLegacyDB(t, legDB)
		_ = ldb.Close()
		if err := os.WriteFile(filepath.Join(base, "settings.json"), []byte("{}\u00a0"), 0o600); err != nil {
			t.Fatalf("write settings.json: %v", err)
		}

		for _, dry := range []bool{true, false} {
			targetDir := t.TempDir()
			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			rep, impErr := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir, DryRun: dry})
			if !errors.Is(impErr, ErrInvalidLegacyData) {
				t.Fatalf("R17-07 settings.json NBSP dry=%v expected ErrInvalidLegacyData, got err=%v rep=%+v", dry, impErr, rep)
			}
			_ = tdb.Close()
		}
	})
}

// TestR18_01_ConflictingReverseAttachmentBindingsRejected reproduces Codex Round 18 R18-01:
// Two distinct group messages referencing the same pa_group_attachments row (with message_id=NULL)
// MUST fail closed with ErrInvalidLegacyData in both dry-run and real import!
func TestR18_01_ConflictingReverseAttachmentBindingsRejected(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	attRel := filepath.Join("attachments", "channels", "g", "shared.txt")
	if err := os.MkdirAll(filepath.Dir(filepath.Join(base, attRel)), 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(base, attRel), []byte("shared-bytes"), 0o600); err != nil {
		t.Fatalf("write att: %v", err)
	}

	legDB := filepath.Join(base, "gian.db")
	ldb := openSeeded121MigrationLegacyDB(t, legDB)
	_, err := ldb.Exec(`
		INSERT INTO pa_conversations (id, kind, creator_kind, creator_id, created_at)
		VALUES ('g', 'group', 'owner', 'owner-local', 1730000000000);
		INSERT INTO pa_group_rooms (channel_id, epoch, title) VALUES ('g', 'ep-g', 'Group G');
		INSERT INTO pa_group_attachments (id, channel_id, epoch, message_id, storage_path, mime, size, name, created_at)
		VALUES ('a', 'g', 'ep-g', NULL, ?, 'text/plain', 12, 'shared.txt', 1730000001000);
		INSERT INTO pa_group_messages (id, channel_id, epoch, root_id, created_at, author_kind, author_id, author_name, text, mentioned, attachments, also_send) VALUES
			('m1', 'g', 'ep-g', NULL, 1730000002000, 'owner', 'owner-local', 'Owner', 'first',  '[]', '[{"ref":"a","name":"shared.txt","kind":"file"}]', 0),
			('m2', 'g', 'ep-g', NULL, 1730000003000, 'owner', 'owner-local', 'Owner', 'second', '[]', '[{"ref":"a","name":"shared.txt","kind":"file"}]', 0);
	`, attRel)
	if err != nil {
		t.Fatalf("seed legacy: %v", err)
	}
	_ = ldb.Close()
	preSHA, err := FileSHA256(legDB)
	if err != nil {
		t.Fatalf("hash legacy: %v", err)
	}

	for _, dry := range []bool{true, false} {
		targetDir := t.TempDir()
		tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
		if err != nil {
			t.Fatalf("open target: %v", err)
		}
		rep, impErr := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir, DryRun: dry})
		if !errors.Is(impErr, ErrInvalidLegacyData) {
			t.Fatalf("R18-01 conflicting reverse attachment dry=%v expected ErrInvalidLegacyData, got err=%v rep=%+v", dry, impErr, rep)
		}
		if rep != nil && rep.Reconciliation.Verified {
			t.Fatalf("R18-01 dry=%v must NOT report Verified=true: %+v", dry, rep)
		}
		var assocCount, markerCount int
		_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.config WHERE key LIKE 'import.legacy_meta.im_message_attachments.%'`).Scan(&assocCount)
		_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.config WHERE key LIKE 'import.%'`).Scan(&markerCount)
		if assocCount != 0 || markerCount != 0 {
			t.Fatalf("R18-01 dry=%v persisted assoc=%d markers=%d!", dry, assocCount, markerCount)
		}
		_ = tdb.Close()
	}

	postSHA, _ := FileSHA256(legDB)
	if postSHA != preSHA {
		t.Fatalf("R18-01 modified legacy DB SHA: %s != %s", postSHA, preSHA)
	}
}

// TestR18_02_ContradictoryAuthorAliasesAndTypesRejected reproduces Codex Round 18 R18-02:
// Contradictory identity aliases (authorKind vs author_kind, authorId vs author_id, explicit bot
// kind + author:"user", owner + top-level botId, bot + mismatched botId/authorId, non-string types)
// MUST ALL fail closed with ErrInvalidLegacyData in both dry-run and real import!
func TestR18_02_ContradictoryAuthorAliasesAndTypesRejected(t *testing.T) {
	ctx := context.Background()
	badBodies := []struct {
		name string
		body string
	}{
		{"owner_authorId_vs_author_id", `{"authorKind":"owner","authorId":"owner","author_id":"bot1","text":"hi"}`},
		{"authorKind_vs_author_kind", `{"authorKind":"owner","author_kind":"bot","text":"hi"}`},
		{"bot_kind_with_author_user", `{"authorKind":"bot","author":"user","text":"hi"}`},
		{"owner_kind_with_top_level_botId", `{"authorKind":"owner","botId":"bot1","text":"hi"}`},
		{"bot_kind_mismatched_botId_authorId", `{"authorKind":"bot","botId":"bot1","authorId":"bot2","text":"hi"}`},
		{"non_string_authorKind", `{"authorKind":123,"text":"hi"}`},
		{"non_string_authorId", `{"authorKind":"owner","authorId":456,"text":"hi"}`},
	}

	for _, tc := range badBodies {
		t.Run(tc.name, func(t *testing.T) {
			base := t.TempDir()
			legDB := filepath.Join(base, "gian.db")
			ldb := openSeeded121MigrationLegacyDB(t, legDB)
			_, err := ldb.Exec(`
				INSERT INTO sessions (id, executor, native_session_id, status, created_at, updated_at)
				VALUES ('s1', 'claude', 'ns1', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
				INSERT INTO pa_bots (id, name, instructions, agent_id, created_at)
				VALUES ('bot1', 'Bot1', 'help', 'ag1', '2026-10-01T00:00:00Z');
				INSERT INTO pa_channel_epochs (bot_id, session_id, epoch) VALUES ('bot1', 's1', 'ep1');
				INSERT INTO pa_channel_entries (id, epoch, source_key, seq, scope, kind, created_at, revision, attention, body)
				VALUES ('e-bad', 'ep1', 'sk1', 1, 'channel', 'message', 1730000001000, 1, 'none', ?);
			`, tc.body)
			if err != nil {
				t.Fatalf("seed legacy: %v", err)
			}
			_ = ldb.Close()
			preSHA, _ := FileSHA256(legDB)

			for _, dry := range []bool{true, false} {
				targetDir := t.TempDir()
				tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
				if err != nil {
					t.Fatalf("open target: %v", err)
				}
				rep, impErr := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir, DryRun: dry})
				if !errors.Is(impErr, ErrInvalidLegacyData) {
					t.Fatalf("R18-02 %s dry=%v expected ErrInvalidLegacyData, got err=%v rep=%+v", tc.name, dry, impErr, rep)
				}
				if rep != nil && rep.Reconciliation.Verified {
					t.Fatalf("R18-02 %s dry=%v must NOT report Verified=true: %+v", tc.name, dry, rep)
				}
				_ = tdb.Close()
			}
			postSHA, _ := FileSHA256(legDB)
			if postSHA != preSHA {
				t.Fatalf("R18-02 %s modified legacy DB SHA", tc.name)
			}
		})
	}
}

// TestR18_03_UnicodeAndDeepNumericPathCaseFoldingCollisionsRejectedBeforeCommit reproduces Codex Round 18 R18-03:
//  1. Unicode case-fold collision (attachment bots/b/connectors/c/ſend U+017F vs generated send) MUST fail
//     closed in preflight BEFORE DB commit in both dry-run and real import!
//  2. ASCII SEND collision under 10 numeric-only ancestor directories MUST ALSO fail closed BEFORE DB commit!
func TestR18_03_UnicodeAndDeepNumericPathCaseFoldingCollisionsRejectedBeforeCommit(t *testing.T) {
	ctx := context.Background()

	cases := []struct {
		name            string
		attLeaf         string
		deepNumericDest bool
	}{
		{name: "unicode_long_s_send_collision", attLeaf: "\u017fend", deepNumericDest: false},
		{name: "ascii_SEND_under_10_numeric_dirs", attLeaf: "SEND", deepNumericDest: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			base := t.TempDir()
			credDir := filepath.Join(base, "bots", "b", "connectors", "c")
			if err := os.MkdirAll(credDir, 0o700); err != nil {
				t.Fatalf("mkdir credDir: %v", err)
			}
			if err := os.WriteFile(filepath.Join(credDir, "v1"), []byte("Authorization: Bearer tok\n"), 0o600); err != nil {
				t.Fatalf("write cred: %v", err)
			}
			attRel := filepath.Join("bots", "b", "connectors", "c", tc.attLeaf)
			if err := os.WriteFile(filepath.Join(base, attRel), []byte("colliding-bytes"), 0o600); err != nil {
				t.Fatalf("write att: %v", err)
			}

			legDB := filepath.Join(base, "gian.db")
			ldb := openSeeded121MigrationLegacyDB(t, legDB)
			_, err := ldb.Exec(`
				INSERT INTO pa_bots (id, name, instructions, agent_id, created_at)
				VALUES ('b', 'BotB', 'help', 'ag1', '2026-10-01T00:00:00Z');
				INSERT INTO pa_connectors (id, bot_id, name, description, wake, token_hash, credential_version, revoked_at, created_at)
				VALUES ('c', 'b', 'ConnC', '', 1, 'tokhash', 'v1', NULL, 1730000000000);
				INSERT INTO pa_conversations (id, kind, creator_kind, creator_id, created_at)
				VALUES ('g', 'group', 'owner', 'owner-local', 1730000000000);
				INSERT INTO pa_group_rooms (channel_id, epoch, title) VALUES ('g', 'ep-g', 'Group G');
				INSERT INTO pa_group_attachments (id, channel_id, epoch, message_id, storage_path, mime, size, name, created_at)
				VALUES ('att-fold', 'g', 'ep-g', NULL, ?, 'text/plain', 15, 'collide', 1730000001000);
			`, attRel)
			if err != nil {
				t.Fatalf("seed legacy: %v", err)
			}
			_ = ldb.Close()
			preSHA, _ := FileSHA256(legDB)

			for _, dry := range []bool{true, false} {
				rootTmp := t.TempDir()
				targetDir := rootTmp
				if tc.deepNumericDest {
					targetDir = filepath.Join(rootTmp, "1", "2", "3", "4", "5", "6", "7", "8", "9", "0")
					if err := os.MkdirAll(targetDir, 0o700); err != nil {
						t.Fatalf("mkdir deep numeric targetDir: %v", err)
					}
				}
				tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
				if err != nil {
					t.Fatalf("open target: %v", err)
				}
				rep, impErr := Import(ctx, tdb, Options{
					LegacyDBPath:             legDB,
					LegacyDataDir:            base,
					TargetDataDir:            targetDir,
					CopyConnectorCredentials: true,
					DryRun:                   dry,
				})
				if !errors.Is(impErr, ErrFileConflict) {
					t.Fatalf("R18-03 %s dry=%v expected ErrFileConflict, got err=%v rep=%+v", tc.name, dry, impErr, rep)
				}
				if rep != nil && (rep.DBImported || rep.FilesCopied || rep.Reconciliation.Verified) {
					t.Fatalf("R18-03 %s dry=%v must fail BEFORE DB commit: %+v", tc.name, dry, rep)
				}
				var bots, conns, convs, markers int
				_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.pa_bots`).Scan(&bots)
				_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.pa_connectors`).Scan(&conns)
				_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.im_conversations`).Scan(&convs)
				_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.config WHERE key LIKE 'import.%'`).Scan(&markers)
				if bots != 0 || conns != 0 || convs != 0 || markers != 0 {
					t.Fatalf("R18-03 %s dry=%v persisted bots=%d conns=%d convs=%d markers=%d!", tc.name, dry, bots, conns, convs, markers)
				}
				_ = tdb.Close()
			}
			postSHA, _ := FileSHA256(legDB)
			if postSHA != preSHA {
				t.Fatalf("R18-03 %s modified legacy DB SHA", tc.name)
			}
		})
	}
}

// TestR18_04_PartialRetryVerifiesBackfillNotMutatedByCompletionMarkerTriggers reproduces Codex Round 18 R18-04:
// An AFTER INSERT trigger on filesKey or completeKey restoring search.backfill_complete='1' MUST fail
// BOTH the initial import AND an unchanged partial retry (when dbAlreadyCommitted=true)!
func TestR18_04_PartialRetryVerifiesBackfillNotMutatedByCompletionMarkerTriggers(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	legDB := filepath.Join(base, "gian.db")
	ldb := openSeeded121MigrationLegacyDB(t, legDB)
	_, err := ldb.Exec(`
		INSERT INTO sessions (id, executor, native_session_id, status, created_at, updated_at)
		VALUES ('s1', 'claude', 'ns1', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
	`)
	if err != nil {
		t.Fatalf("seed legacy: %v", err)
	}
	_ = ldb.Close()

	for _, markerLike := range []string{"import.legacy_07x.files.%", "import.legacy_07x.complete.%"} {
		t.Run(markerLike, func(t *testing.T) {
			targetDir := t.TempDir()
			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			defer tdb.Close()

			_, err = tdb.Writer().ExecContext(ctx, fmt.Sprintf(`
				CREATE TRIGGER flip_bf_partial AFTER INSERT ON config
				WHEN NEW.key LIKE '%s'
				BEGIN
					UPDATE config SET value = '1' WHERE key = 'search.backfill_complete';
				END;
			`, markerLike))
			if err != nil {
				t.Fatalf("install trigger: %v", err)
			}

			// Attempt 1 (initial import): DB commits with backfill='0', completion marker tx fails & rolls back!
			rep1, err1 := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir})
			if !errors.Is(err1, ErrReconciliationFailed) {
				t.Fatalf("R18-04 attempt 1 (%s) expected ErrReconciliationFailed, got err=%v rep=%+v", markerLike, err1, rep1)
			}
			if rep1 != nil && rep1.Reconciliation.Verified {
				t.Fatalf("R18-04 attempt 1 must NOT report Verified=true")
			}

			// Attempt 2 (unchanged partial retry with dbAlreadyCommitted=true): MUST STILL FAIL!
			rep2, err2 := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir})
			if !errors.Is(err2, ErrReconciliationFailed) {
				t.Fatalf("R18-04 partial retry (%s) expected ErrReconciliationFailed, got err=%v rep=%+v", markerLike, err2, rep2)
			}
			if rep2 != nil && (rep2.AlreadyImported || rep2.Reconciliation.Verified) {
				t.Fatalf("R18-04 partial retry must NOT report AlreadyImported/Verified: %+v", rep2)
			}
			var completeCount int
			var bfVal string
			_ = tdb.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.config WHERE key LIKE 'import.legacy_07x.complete.%'`).Scan(&completeCount)
			_ = tdb.Reader().QueryRowContext(ctx, `SELECT value FROM main.config WHERE key = 'search.backfill_complete'`).Scan(&bfVal)
			if completeCount != 0 || bfVal != "0" {
				t.Fatalf("R18-04 partial retry left completeCount=%d bfVal=%q (want 0, '0')", completeCount, bfVal)
			}

			// Drop trigger -> Attempt 3 succeeds cleanly!
			if _, err := tdb.Writer().ExecContext(ctx, `DROP TRIGGER flip_bf_partial`); err != nil {
				t.Fatalf("drop trigger: %v", err)
			}
			rep3, err3 := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir})
			if err3 != nil || !rep3.Reconciliation.Verified {
				t.Fatalf("R18-04 attempt 3 after dropping trigger failed: rep=%+v err=%v", rep3, err3)
			}
		})
	}
}

// TestR18_05_PresentZeroAndEmptyChannelEntryMetadataPreserved reproduces Codex Round 18 R18-05:
// A schema-valid channel entry with seq=0, source_key="", and revision=0 MUST preserve all three
// fields explicitly in persisted metadata (never omitting present zero or empty values)!
func TestR18_05_PresentZeroAndEmptyChannelEntryMetadataPreserved(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	legDB := filepath.Join(base, "gian.db")
	ldb := openSeeded121MigrationLegacyDB(t, legDB)
	_, err := ldb.Exec(`
		INSERT INTO sessions (id, executor, native_session_id, status, created_at, updated_at)
		VALUES ('s1', 'claude', 'ns1', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
		INSERT INTO pa_bots (id, name, instructions, agent_id, created_at)
		VALUES ('b1', 'Bot1', 'help', 'ag1', '2026-10-01T00:00:00Z');
		INSERT INTO pa_channel_epochs (bot_id, session_id, epoch) VALUES ('b1', 's1', 'ep1');
		INSERT INTO pa_channel_entries (id, epoch, source_key, seq, scope, kind, created_at, revision, attention, body)
		VALUES ('e-zero', 'ep1', '', 0, 'channel', 'message', 1730000001000, 0, 'none', '{"author":"owner","text":"zero meta"}');
	`)
	if err != nil {
		t.Fatalf("seed legacy: %v", err)
	}
	_ = ldb.Close()

	targetDir := t.TempDir()
	tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	defer tdb.Close()

	repDry, errDry := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir, DryRun: true})
	if errDry != nil || !repDry.Reconciliation.Verified {
		t.Fatalf("R18-05 dry-run failed: rep=%+v err=%v", repDry, errDry)
	}
	rep, err := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir})
	if err != nil || !rep.Reconciliation.Verified {
		t.Fatalf("R18-05 import failed: rep=%+v err=%v", rep, err)
	}

	rawMeta, found, err := tdb.Settings().GetRaw(ctx, legacyMetaPrefix+"im_message.pa-entry:e-zero")
	if err != nil || !found {
		t.Fatalf("R18-05 missing metadata: found=%v err=%v", found, err)
	}
	var metaObj map[string]any
	if err := decodeStrictJSONValue(rawMeta, "meta", &metaObj); err != nil {
		t.Fatalf("decode meta: %v", err)
	}
	seqVal, hasSeq := metaObj["seq"]
	skVal, hasSK := metaObj["source_key"]
	revVal, hasRev := metaObj["revision"]
	if !hasSeq || fmt.Sprint(seqVal) != "0" {
		t.Fatalf("R18-05 expected present seq=0, got has=%v val=%v (raw=%s)", hasSeq, seqVal, rawMeta)
	}
	if !hasSK || skVal != "" {
		t.Fatalf("R18-05 expected present source_key='', got has=%v val=%#v (raw=%s)", hasSK, skVal, rawMeta)
	}
	if !hasRev || fmt.Sprint(revVal) != "0" {
		t.Fatalf("R18-05 expected present revision=0, got has=%v val=%v (raw=%s)", hasRev, revVal, rawMeta)
	}

	repRetry, errRetry := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir})
	if errRetry != nil || !repRetry.AlreadyImported || !repRetry.Reconciliation.Verified {
		t.Fatalf("R18-05 retry failed: rep=%+v err=%v", repRetry, errRetry)
	}
}

// TestR18_06_PassthroughJSONColumnsRejectNonRFC8259Whitespace reproduces Codex Round 18 R18-06:
// Passthrough JSON columns (sessions.executor_config_json, events.data, schedules.trigger_json,
// pa_group_messages.context_items, etc.) containing NBSP (\u00a0), ZWSP (\u200b), BOM (\ufeff),
// or trailing tokens MUST fail closed with ErrInvalidLegacyData in both dry-run and real import!
func TestR18_06_PassthroughJSONColumnsRejectNonRFC8259Whitespace(t *testing.T) {
	ctx := context.Background()
	badJSONs := []string{"{}\u00a0", "{}\u200b", "\ufeff{}", "{} {}"}

	t.Run("sessions_executor_config_json", func(t *testing.T) {
		for _, bad := range badJSONs {
			base := t.TempDir()
			legDB := filepath.Join(base, "gian.db")
			ldb := openSeeded121MigrationLegacyDB(t, legDB)
			_, err := ldb.Exec(`
				INSERT INTO sessions (id, executor, native_session_id, status, executor_config_json, created_at, updated_at)
				VALUES ('s1', 'claude', 'ns1', 'idle', ?, '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
			`, bad)
			if err != nil {
				t.Fatalf("seed session bad=%q: %v", bad, err)
			}
			_ = ldb.Close()
			preSHA, _ := FileSHA256(legDB)

			for _, dry := range []bool{true, false} {
				targetDir := t.TempDir()
				tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
				if err != nil {
					t.Fatalf("open target: %v", err)
				}
				rep, impErr := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir, DryRun: dry})
				if !errors.Is(impErr, ErrInvalidLegacyData) {
					t.Fatalf("R18-06 sessions.executor_config_json=%q dry=%v expected ErrInvalidLegacyData, got err=%v rep=%+v", bad, dry, impErr, rep)
				}
				if rep != nil && rep.Reconciliation.Verified {
					t.Fatalf("R18-06 dry=%v must NOT report Verified=true", dry)
				}
				_ = tdb.Close()
			}
			postSHA, _ := FileSHA256(legDB)
			if postSHA != preSHA {
				t.Fatalf("R18-06 modified legacy DB SHA")
			}
		}
	})

	t.Run("sibling_passthrough_json_columns", func(t *testing.T) {
		for _, tc := range []struct {
			name string
			sql  string
		}{
			{
				name: "events_data_nbsp",
				sql: `
					INSERT INTO sessions (id, executor, native_session_id, status, created_at, updated_at)
					VALUES ('s1', 'claude', 'ns1', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
					INSERT INTO turns (id, session_id, turn_number, status, created_at)
					VALUES ('t1', 's1', 1, 'completed', '2026-10-01T00:00:01Z');
					INSERT INTO events (id, session_id, turn_id, call_id, type, data, created_at)
					VALUES ('e1', 's1', 't1', 'c1', 'text', "{}` + "\u00a0" + `", '2026-10-01T00:00:02Z');
				`,
			},
			{
				name: "schedules_trigger_json_zwsp",
				sql: `
					INSERT INTO sessions (id, executor, native_session_id, status, created_at, updated_at)
					VALUES ('s1', 'claude', 'ns1', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
					INSERT INTO schedules (id, control_session_id, creator_kind, creator_actor_id, name, prompt, trigger_kind, trigger_json, timezone, created_at, updated_at)
					VALUES ('sch1', 's1', 'internal_session', 's1', 'Daily', 'run', 'cron', "{}` + "\u200b" + `", 'UTC', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
				`,
			},
			{
				name: "sessions_turn_config_json_bom",
				sql: `
					INSERT INTO sessions (id, executor, native_session_id, status, turn_config_json, created_at, updated_at)
					VALUES ('s1', 'claude', 'ns1', 'idle', "` + "\ufeff" + `{}", '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
				`,
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				base := t.TempDir()
				legDB := filepath.Join(base, "gian.db")
				ldb := openSeeded121MigrationLegacyDB(t, legDB)
				if _, err := ldb.Exec(tc.sql); err != nil {
					t.Fatalf("seed %s: %v", tc.name, err)
				}
				_ = ldb.Close()

				for _, dry := range []bool{true, false} {
					targetDir := t.TempDir()
					tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
					if err != nil {
						t.Fatalf("open target: %v", err)
					}
					rep, impErr := Import(ctx, tdb, Options{LegacyDBPath: legDB, LegacyDataDir: base, TargetDataDir: targetDir, DryRun: dry})
					if !errors.Is(impErr, ErrInvalidLegacyData) {
						t.Fatalf("R18-06 %s dry=%v expected ErrInvalidLegacyData, got err=%v rep=%+v", tc.name, dry, impErr, rep)
					}
					_ = tdb.Close()
				}
			})
		}
	})
}

// TestR19_01_UnicodeEquivalentBotIDsRejectedAcrossAllModes reproduces Codex Round 19 R19-01:
// Distinct bot IDs that map to the same physical directory on macOS APFS / case-insensitive /
// Unicode-normalizing filesystems (NFC vs NFD "caf\u00e9" vs "cafe\u0301", "\u01f0" vs "j\u030c",
// Armenian "\u0587" vs "\u0565\u0582") with even one memory file MUST fail closed with ErrFileConflict
// across dry-run, real import, ordinary retry, and forced reimport, leaving 0 target DB rows,
// 0 import.* markers, and unchanged legacy DB SHA-256!
func TestR19_01_UnicodeEquivalentBotIDsRejectedAcrossAllModes(t *testing.T) {
	ctx := context.Background()

	pairs := []struct {
		name string
		botA string
		botB string
	}{
		{name: "nfc_vs_nfd_cafe", botA: "caf\u00e9", botB: "cafe\u0301"},
		{name: "j_caron_precomposed_vs_decomposed", botA: "\u01f0", botB: "j\u030c"},
		{name: "armenian_ligature_ech_yiwn", botA: "\u0587", botB: "\u0565\u0582"},
	}

	for _, tc := range pairs {
		t.Run(tc.name, func(t *testing.T) {
			base := t.TempDir()
			legDB := filepath.Join(base, "gian.db")
			ldb := openSeeded121MigrationLegacyDB(t, legDB)
			_, err := ldb.Exec(`
				INSERT INTO pa_bots (id, name, instructions, agent_id, created_at) VALUES
					(?, 'Bot A', 'help', 'ag1', '2026-10-01T00:00:00Z'),
					(?, 'Bot B', 'help', 'ag1', '2026-10-01T00:00:01Z');
			`, tc.botA, tc.botB)
			if err != nil {
				t.Fatalf("seed bots (%q, %q): %v", tc.botA, tc.botB, err)
			}
			_ = ldb.Close()

			// Only botA has a memory file on source (exact Codex reproducer!).
			memDir := filepath.Join(base, "bots", tc.botA, "memory")
			if err := os.MkdirAll(memDir, 0o700); err != nil {
				t.Fatalf("mkdir memory: %v", err)
			}
			if err := os.WriteFile(filepath.Join(memDir, "note.txt"), []byte("BOT-A-MEMORY"), 0o600); err != nil {
				t.Fatalf("write memory: %v", err)
			}
			preSHA, _ := FileSHA256(legDB)

			targetDir := t.TempDir()
			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			defer tdb.Close()

			modes := []struct {
				label string
				dry   bool
				force bool
			}{
				{label: "dry_run", dry: true, force: false},
				{label: "real_import", dry: false, force: false},
				{label: "ordinary_retry", dry: false, force: false},
				{label: "forced_reimport", dry: false, force: true},
			}
			for _, m := range modes {
				rep, impErr := Import(ctx, tdb, Options{
					LegacyDBPath:  legDB,
					LegacyDataDir: base,
					TargetDataDir: targetDir,
					CopyBotMemory: true,
					DryRun:        m.dry,
					Force:         m.force,
				})
				if !errors.Is(impErr, ErrFileConflict) {
					t.Fatalf("R19-01 %s mode=%s expected ErrFileConflict, got err=%v rep=%+v", tc.name, m.label, impErr, rep)
				}
				if rep != nil && (rep.Reconciliation.Verified || rep.AlreadyImported || rep.FilesCopied) {
					t.Fatalf("R19-01 %s mode=%s must NOT report Verified/AlreadyImported/FilesCopied: %+v", tc.name, m.label, rep)
				}
				var botCount, markerCount int
				if err := tdb.Writer().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.pa_bots`).Scan(&botCount); err != nil {
					t.Fatalf("count pa_bots: %v", err)
				}
				if err := tdb.Writer().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.config WHERE key LIKE 'import.%'`).Scan(&markerCount); err != nil {
					t.Fatalf("count import markers: %v", err)
				}
				if botCount != 0 || markerCount != 0 {
					t.Fatalf("R19-01 %s mode=%s committed rows before rejection: pa_bots=%d markers=%d", tc.name, m.label, botCount, markerCount)
				}
				if _, statErr := os.Stat(filepath.Join(targetDir, "bots")); !os.IsNotExist(statErr) {
					t.Fatalf("R19-01 %s mode=%s unexpectedly created target bots dir: err=%v", tc.name, m.label, statErr)
				}
			}

			postSHA, _ := FileSHA256(legDB)
			if postSHA != preSHA {
				t.Fatalf("R19-01 %s modified legacy DB SHA", tc.name)
			}
		})
	}

	t.Run("pre_existing_target_unicode_alias_dir_blocks_single_bot_import", func(t *testing.T) {
		base := t.TempDir()
		legDB := filepath.Join(base, "gian.db")
		ldb := openSeeded121MigrationLegacyDB(t, legDB)
		if _, err := ldb.Exec(`
			INSERT INTO pa_bots (id, name, instructions, agent_id, created_at)
			VALUES (?, 'Bot NFD', 'help', 'ag1', '2026-10-01T00:00:00Z');
		`, "cafe\u0301"); err != nil {
			t.Fatalf("seed nfd bot: %v", err)
		}
		_ = ldb.Close()

		srcMem := filepath.Join(base, "bots", "cafe\u0301", "memory")
		if err := os.MkdirAll(srcMem, 0o700); err != nil {
			t.Fatalf("mkdir srcMem: %v", err)
		}
		if err := os.WriteFile(filepath.Join(srcMem, "nfd.txt"), []byte("NFD-DATA"), 0o600); err != nil {
			t.Fatalf("write srcMem: %v", err)
		}

		targetDir := t.TempDir()
		preTargetMem := filepath.Join(targetDir, "bots", "caf\u00e9", "memory")
		if err := os.MkdirAll(preTargetMem, 0o700); err != nil {
			t.Fatalf("mkdir preTargetMem: %v", err)
		}
		if err := os.WriteFile(filepath.Join(preTargetMem, "own.txt"), []byte("EXISTING-NFC"), 0o600); err != nil {
			t.Fatalf("write preTargetMem: %v", err)
		}

		tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
		if err != nil {
			t.Fatalf("open target: %v", err)
		}
		defer tdb.Close()

		for _, dry := range []bool{true, false} {
			rep, impErr := Import(ctx, tdb, Options{
				LegacyDBPath:  legDB,
				LegacyDataDir: base,
				TargetDataDir: targetDir,
				CopyBotMemory: true,
				DryRun:        dry,
			})
			if !errors.Is(impErr, ErrFileConflict) {
				t.Fatalf("R19-01 pre-existing NFC target vs NFD bot dry=%v expected ErrFileConflict, got err=%v rep=%+v", dry, impErr, rep)
			}
		}
		if _, err := os.Stat(filepath.Join(preTargetMem, "nfd.txt")); !os.IsNotExist(err) {
			t.Fatalf("R19-01 contaminated pre-existing NFC target dir with nfd.txt: stat err=%v", err)
		}
	})
}

// TestR19_02_IdentityAliasesRejectJSONNullAndContradictoryHumanAuthor reproduces Codex Round 19 R19-02:
//  1. Explicit JSON null on ANY of the 11 supported identity aliases MUST fail closed with ErrInvalidLegacyData.
//  2. Contradictory/ambiguous human/user + author combinations (including
//     {"actorKind":"user","author":"owner","actor_id":"bot1"} and {"authorKind":"human","author":"bot1"})
//     MUST fail closed with ErrInvalidLegacyData in both dry-run and real import.
func TestR19_02_IdentityAliasesRejectJSONNullAndContradictoryHumanAuthor(t *testing.T) {
	ctx := context.Background()

	seedChannelEntryFixture := func(t *testing.T, bodyJSON string) (string, string) {
		t.Helper()
		base := t.TempDir()
		legDB := filepath.Join(base, "gian.db")
		ldb := openSeeded121MigrationLegacyDB(t, legDB)
		_, err := ldb.Exec(`
			INSERT INTO pa_bots (id, name, instructions, agent_id, created_at)
			VALUES ('bot1', 'Bot One', 'help', 'ag1', '2026-10-01T00:00:00Z');
			INSERT INTO sessions (id, executor, native_session_id, status, created_at, updated_at)
			VALUES ('s1', 'claude', 'ns1', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
			INSERT INTO pa_channel_epochs (bot_id, session_id, epoch)
			VALUES ('bot1', 's1', 'ep1');
			INSERT INTO pa_channel_entries (id, epoch, source_key, seq, scope, root_id, kind, created_at, revision, attention, body)
			VALUES ('e1', 'ep1', 'sk1', 1, 'channel', NULL, 'message', 1730000001000, 1, 'none', ?);
		`, bodyJSON)
		if err != nil {
			t.Fatalf("seed body %s: %v", bodyJSON, err)
		}
		_ = ldb.Close()
		return base, legDB
	}

	t.Run("null_rejected_on_all_11_aliases", func(t *testing.T) {
		all11 := []string{
			"authorKind", "author_kind", "actorKind", "actor_kind",
			"authorId", "author_id", "actorId", "actor_id",
			"botId", "bot_id", "author",
		}
		for _, alias := range all11 {
			t.Run(alias, func(t *testing.T) {
				body := fmt.Sprintf(`{"%s":null,"text":"hello"}`, alias)
				base, legDB := seedChannelEntryFixture(t, body)
				preSHA, _ := FileSHA256(legDB)
				for _, dry := range []bool{true, false} {
					targetDir := t.TempDir()
					tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
					if err != nil {
						t.Fatalf("open target: %v", err)
					}
					rep, impErr := Import(ctx, tdb, Options{
						LegacyDBPath:  legDB,
						LegacyDataDir: base,
						TargetDataDir: targetDir,
						DryRun:        dry,
					})
					if !errors.Is(impErr, ErrInvalidLegacyData) {
						t.Fatalf("R19-02 null alias %q dry=%v expected ErrInvalidLegacyData, got err=%v rep=%+v", alias, dry, impErr, rep)
					}
					if rep != nil && rep.Reconciliation.Verified {
						t.Fatalf("R19-02 null alias %q dry=%v must NOT verify", alias, dry)
					}
					var msgCount, markerCount int
					_ = tdb.Writer().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.im_messages`).Scan(&msgCount)
					_ = tdb.Writer().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.config WHERE key LIKE 'import.%'`).Scan(&markerCount)
					if msgCount != 0 || markerCount != 0 {
						t.Fatalf("R19-02 null alias %q dry=%v left rows: msgs=%d markers=%d", alias, dry, msgCount, markerCount)
					}
					_ = tdb.Close()
				}
				postSHA, _ := FileSHA256(legDB)
				if postSHA != preSHA {
					t.Fatalf("R19-02 null alias %q modified legacy DB SHA", alias)
				}
			})
		}
	})

	t.Run("contradictory_human_user_author_combinations_rejected", func(t *testing.T) {
		badBodies := []struct {
			name string
			body string
		}{
			{name: "user_author_owner_actor_id_bot1", body: `{"actorKind":"user","author":"owner","actor_id":"bot1","text":"hi"}`},
			{name: "human_author_bot1", body: `{"authorKind":"human","author":"bot1","text":"hi"}`},
			{name: "user_author_bot1", body: `{"actorKind":"user","author":"bot1","text":"hi"}`},
			{name: "human_author_owner_authorId_alice", body: `{"authorKind":"human","author":"owner","authorId":"alice","text":"hi"}`},
			{name: "human_author_bot", body: `{"authorKind":"human","author":"bot","text":"hi"}`},
		}
		for _, tc := range badBodies {
			t.Run(tc.name, func(t *testing.T) {
				base, legDB := seedChannelEntryFixture(t, tc.body)
				for _, dry := range []bool{true, false} {
					targetDir := t.TempDir()
					tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
					if err != nil {
						t.Fatalf("open target: %v", err)
					}
					rep, impErr := Import(ctx, tdb, Options{
						LegacyDBPath:  legDB,
						LegacyDataDir: base,
						TargetDataDir: targetDir,
						DryRun:        dry,
					})
					if !errors.Is(impErr, ErrInvalidLegacyData) {
						t.Fatalf("R19-02 %s dry=%v expected ErrInvalidLegacyData, got err=%v rep=%+v", tc.name, dry, impErr, rep)
					}
					if rep != nil && rep.Reconciliation.Verified {
						t.Fatalf("R19-02 %s dry=%v must NOT verify", tc.name, dry)
					}
					_ = tdb.Close()
				}
			})
		}
	})

	t.Run("consistent_human_and_owner_aliases_still_succeed", func(t *testing.T) {
		for _, tc := range []struct {
			name       string
			body       string
			wantSender string
		}{
			{name: "user_author_owner_actor_id_owner", body: `{"actorKind":"user","author":"owner","actor_id":"owner","text":"ok"}`, wantSender: localOwnerMemberID},
			{name: "human_author_human_authorId_alice", body: `{"authorKind":"human","author":"human","authorId":"alice","text":"ok"}`, wantSender: "legacy-human-member:alice"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				base, legDB := seedChannelEntryFixture(t, tc.body)
				targetDir := t.TempDir()
				tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
				if err != nil {
					t.Fatalf("open target: %v", err)
				}
				defer tdb.Close()

				rep, impErr := Import(ctx, tdb, Options{
					LegacyDBPath:  legDB,
					LegacyDataDir: base,
					TargetDataDir: targetDir,
				})
				if impErr != nil || !rep.Reconciliation.Verified {
					t.Fatalf("R19-02 valid %s failed: rep=%+v err=%v", tc.name, rep, impErr)
				}
				var sender string
				if err := tdb.Writer().QueryRowContext(ctx, `SELECT sender_member_id FROM main.im_messages WHERE id = 'pa-entry:e1'`).Scan(&sender); err != nil {
					t.Fatalf("query sender: %v", err)
				}
				if sender != tc.wantSender {
					t.Fatalf("R19-02 valid %s sender = %q, want %q", tc.name, sender, tc.wantSender)
				}
			})
		}
	})
}

// TestR19_03_IgnoredMarkerWritesFailClosedAndRollBack reproduces Codex Round 19 R19-03:
// BEFORE INSERT ... RAISE(IGNORE) and BEFORE UPDATE ... RAISE(IGNORE) triggers on main.config
// targeting ANY of the 4 import markers (pending, db, files, complete) MUST fail closed with
// ErrReconciliationFailed, set Verified=false, and roll back the affected transaction cleanly.
func TestR19_03_IgnoredMarkerWritesFailClosedAndRollBack(t *testing.T) {
	ctx := context.Background()

	seedFixture := func(t *testing.T) (string, string) {
		t.Helper()
		base := t.TempDir()
		legDB := filepath.Join(base, "gian.db")
		ldb := openSeeded121MigrationLegacyDB(t, legDB)
		_, err := ldb.Exec(`
			INSERT INTO pa_bots (id, name, instructions, agent_id, created_at)
			VALUES ('b1', 'Bot One', 'help', 'ag1', '2026-10-01T00:00:00Z');
			INSERT INTO sessions (id, executor, native_session_id, status, created_at, updated_at)
			VALUES ('s1', 'claude', 'ns1', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
		`)
		if err != nil {
			t.Fatalf("seed fixture: %v", err)
		}
		_ = ldb.Close()
		return base, legDB
	}

	markers := []struct {
		name      string
		keyPrefix string
		inMainTx  bool
	}{
		{name: "pending", keyPrefix: pendingMarkerPrefix, inMainTx: true},
		{name: "db", keyPrefix: dbMarkerPrefix, inMainTx: true},
		{name: "files", keyPrefix: filesMarkerPrefix, inMainTx: false},
		{name: "complete", keyPrefix: completeMarkerPrefix, inMainTx: false},
	}

	for _, mk := range markers {
		t.Run("before_insert_raise_ignore_"+mk.name, func(t *testing.T) {
			base, legDB := seedFixture(t)
			targetDir := t.TempDir()
			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			defer tdb.Close()

			trigSQL := fmt.Sprintf(`
				CREATE TRIGGER ignore_ins_%s BEFORE INSERT ON main.config
				WHEN NEW.key LIKE '%s%%'
				BEGIN
					SELECT RAISE(IGNORE);
				END;
			`, mk.name, mk.keyPrefix)
			if _, err := tdb.Writer().ExecContext(ctx, trigSQL); err != nil {
				t.Fatalf("create trigger %s: %v", mk.name, err)
			}

			rep, impErr := Import(ctx, tdb, Options{
				LegacyDBPath:  legDB,
				LegacyDataDir: base,
				TargetDataDir: targetDir,
			})
			if !errors.Is(impErr, ErrReconciliationFailed) {
				t.Fatalf("R19-03 BEFORE INSERT ignore on %s expected ErrReconciliationFailed, got err=%v rep=%+v", mk.name, impErr, rep)
			}
			if rep != nil && rep.Reconciliation.Verified {
				t.Fatalf("R19-03 BEFORE INSERT ignore on %s must NOT report Verified=true", mk.name)
			}

			if mk.inMainTx {
				var sessCount, botCount, markerCount int
				_ = tdb.Writer().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.sessions`).Scan(&sessCount)
				_ = tdb.Writer().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.pa_bots`).Scan(&botCount)
				_ = tdb.Writer().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.config WHERE key LIKE 'import.%'`).Scan(&markerCount)
				if sessCount != 0 || botCount != 0 || markerCount != 0 {
					t.Fatalf("R19-03 %s ignore must roll back main tx: sessions=%d bots=%d markers=%d", mk.name, sessCount, botCount, markerCount)
				}
			} else {
				if rep != nil && rep.FilesCopied {
					t.Fatalf("R19-03 %s ignore must clear FilesCopied=false", mk.name)
				}
				var filesCnt, compCnt int
				_ = tdb.Writer().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.config WHERE key LIKE ?`, filesMarkerPrefix+"%").Scan(&filesCnt)
				_ = tdb.Writer().QueryRowContext(ctx, `SELECT COUNT(*) FROM main.config WHERE key LIKE ?`, completeMarkerPrefix+"%").Scan(&compCnt)
				if filesCnt != 0 || compCnt != 0 {
					t.Fatalf("R19-03 %s ignore must roll back completion tx: files=%d complete=%d", mk.name, filesCnt, compCnt)
				}
			}

			// Dropping the sabotaging trigger allows clean recovery on retry!
			if _, err := tdb.Writer().ExecContext(ctx, fmt.Sprintf(`DROP TRIGGER ignore_ins_%s`, mk.name)); err != nil {
				t.Fatalf("drop trigger: %v", err)
			}
			repOK, okErr := Import(ctx, tdb, Options{
				LegacyDBPath:  legDB,
				LegacyDataDir: base,
				TargetDataDir: targetDir,
			})
			if okErr != nil || !repOK.Reconciliation.Verified {
				t.Fatalf("R19-03 recovery after dropping %s trigger failed: rep=%+v err=%v", mk.name, repOK, okErr)
			}
		})

		t.Run("before_update_raise_ignore_"+mk.name, func(t *testing.T) {
			base, legDB := seedFixture(t)
			targetDir := t.TempDir()
			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			defer tdb.Close()

			// First import succeeds cleanly so all 4 markers already exist in main.config.
			rep1, err1 := Import(ctx, tdb, Options{
				LegacyDBPath:  legDB,
				LegacyDataDir: base,
				TargetDataDir: targetDir,
			})
			if err1 != nil || !rep1.Reconciliation.Verified {
				t.Fatalf("initial import failed: rep=%+v err=%v", rep1, err1)
			}

			trigSQL := fmt.Sprintf(`
				CREATE TRIGGER ignore_upd_%s BEFORE UPDATE ON main.config
				WHEN NEW.key LIKE '%s%%'
				BEGIN
					SELECT RAISE(IGNORE);
				END;
			`, mk.name, mk.keyPrefix)
			if _, err := tdb.Writer().ExecContext(ctx, trigSQL); err != nil {
				t.Fatalf("create update trigger %s: %v", mk.name, err)
			}

			rep2, err2 := Import(ctx, tdb, Options{
				LegacyDBPath:  legDB,
				LegacyDataDir: base,
				TargetDataDir: targetDir,
				Force:         true,
			})
			if !errors.Is(err2, ErrReconciliationFailed) {
				t.Fatalf("R19-03 BEFORE UPDATE ignore on %s expected ErrReconciliationFailed, got err=%v rep=%+v", mk.name, err2, rep2)
			}
			if rep2 != nil && rep2.Reconciliation.Verified {
				t.Fatalf("R19-03 BEFORE UPDATE ignore on %s must NOT report Verified=true", mk.name)
			}
		})
	}
}

// TestR19_04_ZeroSequenceChannelEntryIncludedInCursorProjection reproduces Codex Round 19 R19-04:
// A top-level pa_channel_entries row with seq=0 followed by a thread reply at seq=1 MUST project
// channel-level read cursors (both read_through=1 and read_through=0) to "pa-entry:e0" rather than
// falling back to nonexistent "seq:1", while thread replies remain excluded from channel cursors!
func TestR19_04_ZeroSequenceChannelEntryIncludedInCursorProjection(t *testing.T) {
	ctx := context.Background()

	for _, tc := range []struct {
		name               string
		channelReadThrough int
		threadReadThrough  int
		wantChannelCursor  string
		wantThreadCursor   string
	}{
		{
			name:               "read_through_1_skips_thread_reply_selects_seq_0_root",
			channelReadThrough: 1,
			threadReadThrough:  1,
			wantChannelCursor:  "pa-entry:e0",
			wantThreadCursor:   "pa-entry:e1",
		},
		{
			name:               "read_through_0_selects_seq_0_root",
			channelReadThrough: 0,
			threadReadThrough:  0,
			wantChannelCursor:  "pa-entry:e0",
			wantThreadCursor:   "pa-entry:e0",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			base := t.TempDir()
			legDB := filepath.Join(base, "gian.db")
			ldb := openSeeded121MigrationLegacyDB(t, legDB)
			_, err := ldb.Exec(`
				INSERT INTO pa_bots (id, name, instructions, agent_id, created_at)
				VALUES ('b1', 'Bot One', 'help', 'ag1', '2026-10-01T00:00:00Z');
				INSERT INTO sessions (id, executor, native_session_id, status, created_at, updated_at)
				VALUES ('s1', 'claude', 'ns1', 'idle', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z');
				INSERT INTO pa_channel_epochs (bot_id, session_id, epoch)
				VALUES ('b1', 's1', 'ep1');
				INSERT INTO pa_channel_entries (id, epoch, source_key, seq, scope, root_id, kind, created_at, revision, attention, body) VALUES
					('e0', 'ep1', 'sk0', 0, 'channel', NULL, 'message', 1730000000100, 1, 'none', '{"author":"owner","text":"root at seq 0"}'),
					('e1', 'ep1', 'sk1', 1, 'thread', 'e0', 'reply', 1730000000200, 2, 'none', '{"author":"bot","botId":"b1","text":"thread reply at seq 1"}');
				INSERT INTO pa_channel_reads (epoch, actor_id, scope_key, read_through, delivered_through, changed_revision) VALUES
					('ep1', 'owner', 'channel', ?, ?, 1),
					('ep1', 'owner', 'e0', ?, ?, 2);
			`, tc.channelReadThrough, tc.channelReadThrough, tc.threadReadThrough, tc.threadReadThrough)
			if err != nil {
				t.Fatalf("seed zero-seq fixture: %v", err)
			}
			_ = ldb.Close()

			targetDir := t.TempDir()
			tdb, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(targetDir, "gian-v2.db")})
			if err != nil {
				t.Fatalf("open target: %v", err)
			}
			defer tdb.Close()

			rep, impErr := Import(ctx, tdb, Options{
				LegacyDBPath:  legDB,
				LegacyDataDir: base,
				TargetDataDir: targetDir,
			})
			if impErr != nil || !rep.Reconciliation.Verified {
				t.Fatalf("R19-04 import failed: rep=%+v err=%v", rep, impErr)
			}

			var gotChannelCursor string
			if err := tdb.Writer().QueryRowContext(ctx, `
				SELECT last_read_message_id FROM main.im_read_cursors
				WHERE conversation_id = 'pa-epoch:ep1' AND member_id = ?
			`, localOwnerMemberID).Scan(&gotChannelCursor); err != nil {
				t.Fatalf("query channel read cursor: %v", err)
			}
			if gotChannelCursor != tc.wantChannelCursor {
				t.Fatalf("R19-04 channel cursor = %q, want %q", gotChannelCursor, tc.wantChannelCursor)
			}

			threadMetaKey := "import.legacy_meta.pa_thread_read." + encodeCompositeKey("pa-epoch:ep1", "e0", localOwnerMemberID)
			var rawThreadMeta string
			if err := tdb.Writer().QueryRowContext(ctx, `SELECT value FROM main.config WHERE key = ?`, threadMetaKey).Scan(&rawThreadMeta); err != nil {
				t.Fatalf("query thread read cursor meta (%s): %v", threadMetaKey, err)
			}
			var tm map[string]any
			if err := json.Unmarshal([]byte(rawThreadMeta), &tm); err != nil {
				t.Fatalf("unmarshal thread read meta: %v", err)
			}
			if got := fmt.Sprint(tm["last_read_message_id"]); got != tc.wantThreadCursor {
				t.Fatalf("R19-04 thread cursor = %q, want %q (raw=%s)", got, tc.wantThreadCursor, rawThreadMeta)
			}

			repRetry, errRetry := Import(ctx, tdb, Options{
				LegacyDBPath:  legDB,
				LegacyDataDir: base,
				TargetDataDir: targetDir,
			})
			if errRetry != nil || !repRetry.AlreadyImported || !repRetry.Reconciliation.Verified {
				t.Fatalf("R19-04 retry failed: rep=%+v err=%v", repRetry, errRetry)
			}
		})
	}
}
