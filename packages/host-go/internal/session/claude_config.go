package session

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"maps"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

// Older native-option clients submit Claude permissions as session config.
// Preserve unrelated settings and never mutate the caller's draft.
func splitClaudeConfig(session, turn map[string]any) (map[string]any, map[string]any) {
	_, native := session["permission_mode"]
	_, canonical := session["approval_mode"]
	if !native && !canonical {
		return session, turn
	}
	session = maps.Clone(session)
	_, hasNative := turn["permission_mode"]
	_, hasCanonical := turn["approval_mode"]
	if !hasNative && !hasCanonical {
		next := make(map[string]any, len(turn)+1)
		maps.Copy(next, turn)
		if native {
			next["permission_mode"] = session["permission_mode"]
		} else {
			next["approval_mode"] = session["approval_mode"]
		}
		turn = next
	}
	delete(session, "permission_mode")
	delete(session, "approval_mode")
	return session, turn
}

func claudeApprovalSelection(cfg map[string]any) (string, bool) {
	v, present := cfg["permission_mode"]
	if !present {
		mode, ok := cfg["approval_mode"].(string)
		return mode, ok
	}
	switch v {
	case "default", "manual", "ask", nil:
		return "ask", true
	case "acceptEdits":
		return "auto", true
	case "bypassPermissions", "full-access":
		return "full-access", true
	case "plan":
		return "plan", true
	default:
		// Native auto (classifier) is distinct from Gian auto (accept edits).
		return "custom", true
	}
}

func (m *Manager) claudeTurnConfig(ctx context.Context, sess storage.Session, explicit map[string]any) (map[string]any, error) {
	cfg := make(map[string]any, len(explicit)+1)
	for k, v := range explicit {
		cfg[k] = v
	}
	if cfg["permission_mode"] != nil {
		delete(cfg, "approval_mode")
		return cfg, nil
	}
	mode := ""
	if v, ok := cfg["approval_mode"]; ok && v != nil {
		raw, ok := v.(string)
		if !ok {
			return nil, fmt.Errorf("%w: expected Claude approval mode string", ErrInvalidArgument)
		}
		mode = strings.TrimSpace(raw)
	} else if sess.ApprovalMode != nil {
		mode = strings.TrimSpace(*sess.ApprovalMode)
	}
	delete(cfg, "approval_mode")
	var saved map[string]any
	if mode == "" || mode == "custom" {
		var raw sql.NullString
		if err := m.db.Reader().QueryRowContext(ctx, "SELECT turn_config_json FROM sessions WHERE id = ?", sess.ID).Scan(&raw); err != nil {
			return nil, err
		}
		if raw.String != "" && json.Unmarshal([]byte(raw.String), &saved) != nil {
			return nil, fmt.Errorf("%w: invalid Claude turn configuration", ErrInvalidArgument)
		}
	}
	cfg["permission_mode"] = claudePermissionMode(mode, saved)
	return cfg, nil
}

func claudePermissionMode(mode string, saved map[string]any) string {
	switch mode {
	case "", "custom":
		native, _ := saved["permission_mode"].(string)
		if mode == "" || native == "auto" || native == "dontAsk" {
			mode = native
		}
		if mode == "" || mode == "custom" {
			mode = "default"
		}
	case "ask":
		mode = "default"
	case "auto":
		mode = "acceptEdits"
	case "full-access":
		mode = "bypassPermissions"
	}
	return mode
}
