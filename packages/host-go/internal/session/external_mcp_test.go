package session

import (
	"bytes"
	"context"
	"log/slog"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/agentlaunch"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/connector"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

type lockedLogBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedLogBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedLogBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func TestExternalMCPTransportIgnoresLegacyOptOutsAndKeepsMandatoryService(t *testing.T) {
	ctx := context.Background()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "gian.db")})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	m, err := NewManager(ctx, ManagerOptions{DB: db})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close(context.Background())
	for _, row := range []struct {
		id, transport, command, args, url string
		enabled                           int
	}{
		{"stdio-tools", "stdio", "tool-server", `["--safe"]`, "", 1},
		{"http-tools", "streamable-http", "", `[]`, "http://127.0.0.1:9000/mcp", 1},
		{"more-http-tools", "http", "", `[]`, "https://tools.example.test/mcp", 1},
		{"sse-tools", "sse", "", `[]`, "http://127.0.0.1:9001/sse", 1},
		{"disabled", "stdio", "disabled", `[]`, "", 0},
	} {
		if _, err := db.Writer().ExecContext(ctx, `INSERT INTO mcp_servers(id,name,transport,command,args_json,url,enabled) VALUES(?,?,?,?,?,?,?)`, row.id, row.id, row.transport, row.command, row.args, row.url, row.enabled); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO sessions(id,executor,name,status) VALUES('ordinary','claude','Ordinary','idle')`); err != nil {
		t.Fatal(err)
	}
	ordinary, err := ExternalMCPServices(ctx, m, storage.Session{ID: "ordinary"})
	// HTTP aliases normalize to streamable-http while SSE and stdio are skipped for Agent sessions.
	if err != nil || len(ordinary) != 2 {
		t.Fatalf("ordinary services=%v err=%v", ordinary, err)
	}
	if ordinary[0].ID != "http-tools" || ordinary[0].Transport.URL != "http://127.0.0.1:9000/mcp" || ordinary[1].ID != "more-http-tools" ||
		ordinary[0].Transport.Type != "streamable-http" || ordinary[1].Transport.Type != "streamable-http" {
		t.Fatalf("transport specs changed: %+v", ordinary)
	}
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO sessions(id,executor,name,status) VALUES('bot-session','claude','Bot','idle')`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO pa_bots(id,name,session_id,mcp_opt_outs_json) VALUES('bot-1','Bot','bot-session','["http-tools"]')`); err != nil {
		t.Fatal(err)
	}
	filtered, err := appendExternalMCPServices(ctx, m, storage.Session{ID: "bot-session", SessionType: "pa_bot"}, []proxy.HostServiceDescriptor{{ID: "gian", Protocol: "mcp"}})
	if err != nil {
		t.Fatal(err)
	}
	if len(filtered) != 3 || filtered[0].ID != "gian" || filtered[1].ID != "http-tools" || filtered[2].ID != "more-http-tools" {
		t.Fatalf("legacy opt-out changed the available services: %+v", filtered)
	}
}

func TestExternalHTTPAgentOptOutsAndKeychainHeaders(t *testing.T) {
	dir := t.TempDir()
	db, err := sqlite.Open(t.Context(), sqlite.Options{Path: filepath.Join(dir, "test.db")})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	m, err := NewManager(t.Context(), ManagerOptions{DB: db, DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close(context.Background())
	for _, stmt := range []string{
		`INSERT INTO agents(id,plugin_id,name,executor) VALUES('one','claude','One','claude'),('two','claude','Two','claude')`,
		`INSERT INTO sessions(id,executor,name,status,agent_id) VALUES('one-session','claude','One','idle','one'),('two-session','claude','Two','idle','two'),('legacy','claude','Legacy','idle',NULL)`,
		`INSERT INTO config(key,value) VALUES('mcp.agent_opt_outs','{"browser":["one"],"old-source":["one"]}')`,
	} {
		if _, err := db.Writer().Exec(stmt); err != nil {
			t.Fatal(err)
		}
	}
	keychain := agentlaunch.NewKeychainSecretStore(dir)
	svc, err := connector.NewService(connector.ServiceOptions{DB: db, DataDir: dir, StdioSecrets: keychain})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.CloseStdio()
	for _, transport := range []string{"streamable-http", "sse"} {
		_, err := svc.CreateExternalConnectorWithSecrets(t.Context(), connector.ExternalConnectorInput{ExternalConnector: connector.ExternalConnector{ID: transport, Name: transport, Transport: transport, URL: "https://example.test/mcp", Enabled: true, Headers: map[string]string{"X-Region": "west"}}, SecretHeaders: map[string]string{"Authorization": "fixture-session-private"}})
		if err != nil {
			t.Fatal(err)
		}
		if err := db.SetMCPAgentEnabled(t.Context(), transport, "one", false); err != nil {
			t.Fatal(err)
		}
	}
	disabled, err := db.SessionMCPOptOuts(t.Context(), "one-session")
	if err != nil || !disabled["browser"] || !disabled["old-source"] || !disabled["sse"] || !disabled["streamable-http"] {
		t.Fatal("legacy opt-outs changed")
	}
	for _, id := range []string{"one-session", "two-session", "legacy"} {
		services, err := appendExternalMCPServices(t.Context(), m, storage.Session{ID: id}, []proxy.HostServiceDescriptor{{ID: "gian", Protocol: "mcp"}})
		if err != nil {
			t.Fatal(err)
		}
		// Only streamable-http attaches to Agent sessions; sse is always skipped.
		want := 2
		if id == "one-session" {
			want = 1
		}
		if len(services) != want || services[0].ID != "gian" {
			t.Fatalf("per-agent descriptor policy failed for %s: %+v", id, services)
		}
		for _, service := range services[1:] {
			if service.ID != "streamable-http" || service.Transport.Type != "streamable-http" {
				t.Fatalf("unexpected external transport attached: %+v", service)
			}
			if service.Transport.Headers["Authorization"] != "fixture-session-private" || service.Transport.Headers["X-Region"] != "west" {
				t.Fatal("runtime headers missing")
			}
		}
	}
	if _, err := ExternalMCPServices(t.Context(), m, storage.Session{ID: "missing"}); err == nil {
		t.Fatal("missing session must fail closed")
	}
	for _, transport := range []string{"streamable-http", "sse"} {
		if err := db.SetMCPAgentEnabled(t.Context(), transport, "one", true); err != nil {
			t.Fatal(err)
		}
	}
	services, err := ExternalMCPServices(t.Context(), m, storage.Session{ID: "one-session"})
	if err != nil || len(services) != 1 || services[0].ID != "streamable-http" {
		t.Fatalf("permission re-enable failed: services=%+v err=%v", services, err)
	}
	if _, err := svc.UpdateExternalConnector(t.Context(), "sse", map[string]any{"enabled": false}); err != nil {
		t.Fatal(err)
	}
	if err := svc.DeleteExternalConnector(t.Context(), "streamable-http"); err != nil {
		t.Fatal(err)
	}
	services, err = ExternalMCPServices(t.Context(), m, storage.Session{ID: "one-session"})
	if err != nil || len(services) != 0 {
		t.Fatal("disabled or deleted server attached")
	}
}

func TestExternalMCPKeychainFailureIsolatesServerAndLogsZeroSecretWarning(t *testing.T) {
	dir := t.TempDir()
	db, err := sqlite.Open(t.Context(), sqlite.Options{Path: filepath.Join(dir, "test.db")})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	m, err := NewManager(t.Context(), ManagerOptions{DB: db, DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close(context.Background())
	if _, err := db.Writer().Exec(`INSERT INTO sessions(id,executor,name,status) VALUES('sess-iso','claude','Iso','idle')`); err != nil {
		t.Fatal(err)
	}

	keychain := agentlaunch.NewKeychainSecretStore(dir)
	svc, err := connector.NewService(connector.ServiceOptions{DB: db, DataDir: dir, StdioSecrets: keychain})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.CloseStdio()

	const brokenSecret = "fixture-broken-secret-value-999"
	const healthySecret = "fixture-healthy-secret-value-777"
	const sseSecret = "fixture-sse-secret-value-555"

	if _, err := svc.CreateExternalConnectorWithSecrets(t.Context(), connector.ExternalConnectorInput{
		ExternalConnector: connector.ExternalConnector{
			ID:        "broken-auth",
			Name:      "Broken Auth Server",
			Transport: "streamable-http",
			URL:       "https://broken.example.test/mcp",
			Enabled:   true,
			Headers:   map[string]string{"X-Team": "alpha"},
		},
		SecretHeaders: map[string]string{"Authorization": brokenSecret},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.CreateExternalConnectorWithSecrets(t.Context(), connector.ExternalConnectorInput{
		ExternalConnector: connector.ExternalConnector{
			ID:        "healthy-http",
			Name:      "Healthy HTTP Server",
			Transport: "streamable-http",
			URL:       "https://healthy.example.test/mcp",
			Enabled:   true,
			Headers:   map[string]string{"X-Team": "beta"},
		},
		SecretHeaders: map[string]string{"Authorization": healthySecret},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.CreateExternalConnectorWithSecrets(t.Context(), connector.ExternalConnectorInput{
		ExternalConnector: connector.ExternalConnector{
			ID:        "sse-ignored",
			Name:      "Legacy SSE Server",
			Transport: "sse",
			URL:       "https://sse.example.test/sse",
			Enabled:   true,
			Headers:   map[string]string{"X-Team": "gamma"},
		},
		SecretHeaders: map[string]string{"Authorization": sseSecret},
	}); err != nil {
		t.Fatal(err)
	}

	// Simulate a missing Keychain entry for broken-auth only while keeping its SQLite reference.
	if _, err := db.Writer().Exec(`UPDATE mcp_servers SET stdio_json=? WHERE id='broken-auth'`,
		`{"headers":{"X-Team":"alpha"},"secret_header_refs":{"Authorization":"missing-keychain-ref"}}`); err != nil {
		t.Fatal(err)
	}

	var logBuf lockedLogBuffer
	prevLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelInfo})))
	defer slog.SetDefault(prevLogger)

	services, err := appendExternalMCPServices(t.Context(), m, storage.Session{ID: "sess-iso"}, []proxy.HostServiceDescriptor{{ID: "gian", Protocol: "mcp"}})
	if err != nil {
		t.Fatalf("expected isolated session startup without error, got: %v", err)
	}
	if len(services) != 2 || services[0].ID != "gian" || services[1].ID != "healthy-http" {
		t.Fatalf("expected only builtin gian and healthy-http, got: %+v", services)
	}
	if services[1].Transport.Type != "streamable-http" ||
		services[1].Transport.Headers["X-Team"] != "beta" ||
		services[1].Transport.Headers["Authorization"] != healthySecret {
		t.Fatalf("healthy server descriptor mismatch: %+v", services[1])
	}

	logs := logBuf.String()
	if !strings.Contains(logs, "broken-auth") || !strings.Contains(logs, "Broken Auth Server") {
		t.Fatalf("expected warning log to name broken-auth and Broken Auth Server, got: %s", logs)
	}
	for _, secret := range []string{brokenSecret, healthySecret, sseSecret} {
		if strings.Contains(logs, secret) {
			t.Fatalf("secret value leaked into logs: %s", logs)
		}
	}
}
