package session

import (
	"context"
	"fmt"
	"log/slog"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/agentlaunch"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/connector"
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
	excluded, err := m.db.SessionMCPOptOuts(ctx, sess.ID)
	if err != nil {
		return nil, err
	}
	rows, err := m.db.Reader().QueryContext(ctx, `SELECT id,name,transport,url,stdio_json FROM mcp_servers WHERE enabled=1 ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var services []proxy.HostServiceDescriptor
	for rows.Next() {
		var id, name, transport, url, config string
		if err := rows.Scan(&id, &name, &transport, &url, &config); err != nil {
			return nil, err
		}
		if id == "gian" || id == "gian-builtin" || excluded[id] {
			continue
		}
		// Agent proxies only support streamable HTTP and reject the whole session
		// if given an SSE or stdio descriptor. Keep SSE and stdio servers in the
		// registry for Host probes/tools, and omit them from direct Agent session
		// attachment.
		kind := strings.ToLower(strings.TrimSpace(transport))
		if kind == "sse" {
			slog.Info("session: skipping SSE external MCP server for agent session",
				"session_id", sess.ID,
				"server_id", id,
				"server_name", name,
				"transport", kind,
			)
			continue
		}
		if kind != "http" && kind != "streamable-http" {
			continue
		}
		if strings.TrimSpace(url) == "" {
			return nil, fmt.Errorf("session: MCP %q has no URL", id)
		}
		headers, err := connector.ResolveHTTPHeaders(ctx, config, agentlaunch.NewKeychainSecretStore(m.dataDir))
		if err != nil {
			// Fail closed for this server only: never downgrade to unauthenticated
			// or partial headers, and isolate the failure so other healthy external
			// MCP servers still attach and the Agent session starts normally.
			slog.Warn("session: skipping external MCP server with unavailable secret headers",
				"session_id", sess.ID,
				"server_id", id,
				"server_name", name,
				"reason", "secret_headers_unavailable",
			)
			continue
		}
		d := proxy.HostServiceDescriptor{ID: id, Protocol: "mcp", Transport: proxy.HostServiceTransport{Type: "streamable-http", URL: url, Headers: headers}}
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
