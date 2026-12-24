package pa

import (
	"database/sql"
	"strings"
)

func sqlNullTrimmed(s string) sql.NullString {
	s = strings.TrimSpace(s)
	if s == "" {
		return sql.NullString{}
	}
	return sql.NullString{String: s, Valid: true}
}

func normalizePATriggerKind(explicit, source string) string {
	for _, raw := range []string{explicit, source} {
		s := strings.ToLower(strings.TrimSpace(raw))
		if s == "" {
			continue
		}
		switch s {
		case "dm":
			return "dm"
		case "channel", "thread":
			return "channel"
		case "worker.completed", "worker_completed":
			return "worker_completed"
		case "worker.approval", "worker_approval":
			return "worker_approval"
		case "worker.question", "worker_question":
			return "worker_question"
		case "worker.stalled", "worker_stalled":
			return "worker_stalled"
		case "connector":
			return "connector"
		case "schedule", "automation":
			return "schedule"
		case "deadline":
			return "deadline"
		case "manual", "workbench":
			return "manual"
		default:
			if strings.HasPrefix(s, "worker.") {
				return strings.ReplaceAll(s, ".", "_")
			}
			return s
		}
	}
	return "manual"
}

func resolveSQLiteDriverTriggerKind(explicit, dispatchKind, internalEventKind string, origin *TurnOrigin, displayOrigin map[string]any) string {
	for _, raw := range []string{explicit, dispatchKind, internalEventKind} {
		if k := normalizePATriggerKind(raw, ""); k != "" && raw != "" {
			return k
		}
	}
	if displayOrigin != nil {
		if kind, ok := displayOrigin["kind"].(string); ok && strings.TrimSpace(kind) != "" {
			return normalizePATriggerKind(kind, "")
		}
	}
	if origin != nil {
		if origin.Scope == SearchScopeChannel {
			return "channel"
		}
		if origin.Scope == SearchScopeDM {
			return "dm"
		}
	}
	return "manual"
}
