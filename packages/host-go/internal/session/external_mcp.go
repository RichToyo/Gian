package session

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

// ExternalMCPServices returns enabled registry entries as additive HostServices.
// The mandatory Gian service is supplied separately and can never be replaced here.
func ExternalMCPServices(ctx context.Context, m *Manager, sess storage.Session) ([]proxy.HostServiceDescriptor, error) {
	if m == nil || m.db == nil {
		return nil, nil
	}
	optOuts := map[string]bool{}
	if isPASessionType(sess.SessionType) {
		var botID, raw string
		err := m.db.Reader().QueryRowContext(ctx, `SELECT b.id,b.mcp_opt_outs_json FROM pa_bots b
			WHERE b.deleted_at IS NULL AND (b.session_id=? OR EXISTS(SELECT 1 FROM pa_assignments a WHERE a.bot_id=b.id AND a.session_id=?)) LIMIT 1`, sess.ID, sess.ID).Scan(&botID, &raw)
		if err == nil {
			var ids []string
			if json.Unmarshal([]byte(raw), &ids) == nil {
				for _, id := range ids {
					optOuts[id] = true
				}
			}
		} else if !errors.Is(err, sql.ErrNoRows) && sess.SessionType != "subtask" {
			return nil, fmt.Errorf("session: resolve PA MCP opt-outs: %w", err)
		} else if actor := sess.CreatedByActorID; actor != nil {
			_ = m.db.Reader().QueryRowContext(ctx, `SELECT b.mcp_opt_outs_json FROM pa_bots b WHERE b.session_id=? AND b.deleted_at IS NULL`, *actor).Scan(&raw)
			var ids []string
			if json.Unmarshal([]byte(raw), &ids) == nil {
				for _, id := range ids {
					optOuts[id] = true
				}
			}
		}
		_ = botID
	}
	rows, err := m.db.Reader().QueryContext(ctx, `SELECT id,transport,command,args_json,url,env_keys_json FROM mcp_servers WHERE enabled=1 ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var services []proxy.HostServiceDescriptor
	for rows.Next() {
		var id, transport, command, argsRaw, url, envRaw string
		if err := rows.Scan(&id, &transport, &command, &argsRaw, &url, &envRaw); err != nil {
			return nil, err
		}
		if id == "gian" || id == "gian-builtin" || optOuts[id] {
			continue
		}
		var args []string
		if err := json.Unmarshal([]byte(argsRaw), &args); err != nil {
			return nil, fmt.Errorf("session: MCP %q args: %w", id, err)
		}
		d := proxy.HostServiceDescriptor{ID: id, Protocol: "mcp"}
		switch strings.ToLower(strings.TrimSpace(transport)) {
		case "stdio":
			if strings.TrimSpace(command) == "" {
				return nil, fmt.Errorf("session: MCP %q has no command", id)
			}
			var envKeys []string
			if err := json.Unmarshal([]byte(envRaw), &envKeys); err != nil {
				return nil, fmt.Errorf("session: MCP %q environment keys: %w", id, err)
			}
			env := map[string]string{}
			for _, key := range envKeys {
				if value, ok := os.LookupEnv(key); ok {
					env[key] = value
				}
			}
			d.Transport = proxy.HostServiceTransport{Type: "stdio", Command: command, Args: args, Env: env}
		case "http", "streamable-http", "sse":
			if strings.TrimSpace(url) == "" {
				return nil, fmt.Errorf("session: MCP %q has no URL", id)
			}
			kind := strings.ToLower(strings.TrimSpace(transport))
			if kind == "http" {
				kind = "streamable-http"
			}
			d.Transport = proxy.HostServiceTransport{Type: kind, URL: url}
		default:
			return nil, fmt.Errorf("session: MCP %q has unsupported transport %q", id, transport)
		}
		services = append(services, d)
	}
	return services, rows.Err()
}

func appendExternalMCPServices(ctx context.Context, m *Manager, sess storage.Session, builtin []proxy.HostServiceDescriptor) ([]proxy.HostServiceDescriptor, error) {
	external, err := ExternalMCPServices(ctx, m, sess)
	if err != nil {
		return nil, err
	}
	out := append([]proxy.HostServiceDescriptor{}, builtin...)
	seen := map[string]bool{}
	for _, service := range builtin {
		seen[service.ID] = true
	}
	for _, service := range external {
		if !seen[service.ID] {
			out = append(out, service)
			seen[service.ID] = true
		}
	}
	return out, nil
}
