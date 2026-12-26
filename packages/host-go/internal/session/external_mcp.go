package session

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

// ExternalMCPServices returns the enabled registry entries that agents can take
// as additive HostServices.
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
	rows, err := m.db.Reader().QueryContext(ctx, `SELECT id,transport,url FROM mcp_servers WHERE enabled=1 ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var services []proxy.HostServiceDescriptor
	for rows.Next() {
		var id, transport, url string
		if err := rows.Scan(&id, &transport, &url); err != nil {
			return nil, err
		}
		if id == "gian" || id == "gian-builtin" || optOuts[id] {
			continue
		}
		// The proxies take streamable HTTP only and refuse the whole session over
		// anything else: one registered command, or an SSE server, would keep every
		// agent from starting. Those stay in the registry, where they can be tested.
		kind := strings.ToLower(strings.TrimSpace(transport))
		if kind != "http" && kind != "streamable-http" {
			continue
		}
		if strings.TrimSpace(url) == "" {
			return nil, fmt.Errorf("session: MCP %q has no URL", id)
		}
		d := proxy.HostServiceDescriptor{ID: id, Protocol: "mcp", Transport: proxy.HostServiceTransport{Type: "streamable-http", URL: url}}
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
