package mcp

import (
	"context"
	"database/sql"
	"log/slog"
	"strings"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/schedule"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

const legacyAssignmentGrantsPrefix = "pa.assignment_grants."

func isAuditedTool(method string) bool {
	return strings.HasPrefix(method, "browser.") || method == "schedule.create"
}

// ToolAccessAuditEvent captures structured, secret-free audit telemetry for
// every cua_* and browser.* invocation attempt. It intentionally excludes tool
// arguments, typed text, fill values, screenshots, cookies, and credentials.
type ToolAccessAuditEvent struct {
	SessionID  string `json:"session_id"`
	Agent      string `json:"agent"`
	Role       string `json:"role,omitempty"`
	Tool       string `json:"tool"`
	Outcome    string `json:"outcome"` // "allowed" | "denied" | "error"
	DenyReason string `json:"deny_reason,omitempty"`
	Timestamp  string `json:"timestamp"`
}

func (d *Dispatcher) resolveSessionAgent(ctx context.Context, sessionID string) string {
	sid := strings.TrimSpace(sessionID)
	if d == nil || d.db == nil || sid == "" {
		return ""
	}
	var agent sql.NullString
	err := d.db.Reader().QueryRowContext(ctx, `
		SELECT COALESCE(NULLIF(TRIM(agent_id), ''), executor)
		FROM sessions
		WHERE id = ?
		LIMIT 1
	`, sid).Scan(&agent)
	if err != nil || !agent.Valid {
		return ""
	}
	return strings.TrimSpace(agent.String)
}

func (d *Dispatcher) logToolAccessAudit(ctx context.Context, actor Actor, toolName, outcome, denyReason string) {
	if d == nil || strings.TrimSpace(toolName) == "" {
		return
	}
	ts := ""
	if d.clock != nil {
		ts = d.clock().UTC().Format(time.RFC3339Nano)
	} else {
		ts = time.Now().UTC().Format(time.RFC3339Nano)
	}
	ev := ToolAccessAuditEvent{
		SessionID:  strings.TrimSpace(actor.SessionID),
		Agent:      d.resolveSessionAgent(ctx, actor.SessionID),
		Role:       string(actor.Role),
		Tool:       toolName,
		Outcome:    outcome,
		DenyReason: denyReason,
		Timestamp:  ts,
	}
	logger := d.logger
	if logger == nil {
		logger = slog.Default()
	}
	logger.Info("mcp.tool_access",
		"session", ev.SessionID,
		"agent", ev.Agent,
		"role", ev.Role,
		"tool", ev.Tool,
		"outcome", ev.Outcome,
		"deny_reason", ev.DenyReason,
		"timestamp", ev.Timestamp,
	)
	if d.toolAuditHook != nil {
		d.toolAuditHook(ev)
	}
}

// logScheduleCreatedAudit emits a secret-free structured audit record whenever
// MCP schedule.create creates an active schedule. It intentionally omits prompt
// bodies, credentials, and tokens.
func (d *Dispatcher) logScheduleCreatedAudit(actor Actor, created schedule.Schedule) {
	if d == nil {
		return
	}
	logger := d.logger
	if logger == nil {
		logger = slog.Default()
	}
	logger.Info("mcp.schedule_created",
		"schedule_id", created.ID,
		"control_session_id", created.ControlSessionID,
		"target_kind", created.TargetKind,
		"target_id", created.TargetID,
		"trigger_kind", created.Trigger.Kind,
		"timezone", created.Timezone,
		"role", string(actor.Role),
	)
}

// cleanupLegacyAssignmentGrants safely and idempotently removes any legacy
// pa.assignment_grants.* rows from SQLite config left by earlier pre-release
// builds. Unrelated config keys are never touched.
func cleanupLegacyAssignmentGrants(ctx context.Context, db *sqlite.DB) (int64, error) {
	if db == nil || db.Writer() == nil {
		return 0, nil
	}
	res, err := db.Writer().ExecContext(ctx, `DELETE FROM config WHERE key LIKE ?`, legacyAssignmentGrantsPrefix+"%")
	if err != nil {
		return 0, err
	}
	n, _ := res.RowsAffected()
	return n, nil
}
