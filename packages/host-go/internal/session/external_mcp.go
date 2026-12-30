package session

import (
	"context"
	"fmt"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

// ExternalMCPServices returns the enabled registry entries that agents can take
// as additive HostServices.
// The mandatory Gian service is supplied separately and can never be replaced here.
func ExternalMCPServices(ctx context.Context, m *Manager, _ storage.Session) ([]proxy.HostServiceDescriptor, error) {
	if m == nil || m.db == nil {
		return nil, nil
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
		if id == "gian" || id == "gian-builtin" {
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
