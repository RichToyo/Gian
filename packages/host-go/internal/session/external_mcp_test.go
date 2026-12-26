package session

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestExternalMCPTransportOptOutsAndMandatoryService(t *testing.T) {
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
	ordinary, err := ExternalMCPServices(ctx, m, storage.Session{ID: "ordinary"})
	// A command or an SSE server would make every proxy refuse the session.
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
	if len(filtered) != 2 || filtered[0].ID != "gian" {
		t.Fatalf("mandatory Gian service missing or wrong count: %+v", filtered)
	}
	for _, service := range filtered[1:] {
		if service.ID == "http-tools" || service.ID == "gian" {
			t.Fatalf("opt-out or override leaked: %+v", filtered)
		}
	}
}
