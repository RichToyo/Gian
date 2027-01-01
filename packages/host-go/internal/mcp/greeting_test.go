package mcp_test

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

// The Antigravity connector decides by the greeting whether somebody can answer a question
// of a session (proxies-go internal/antigravity/host_greeting.go). Hosts and connectors are
// updated apart from each other, so these words are a contract: only the greeting of an
// ordinary session starts with "Gian Tool MCP Server." and names schedule.create. A bot or
// a Worker that looked ordinary would wait for good on a question that nobody sees.
func TestGreetingTellsSessionKinds(t *testing.T) {
	st := setupMCPStack(t)
	ctx := t.Context()
	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{Name: "Greeter", AgentID: "agent-claude", WorkspaceID: "ws-main"})
	if err != nil {
		t.Fatal(err)
	}
	sessions := map[string]string{"bot": bot.SessionID}
	for kind, s := range map[string]storage.Session{
		"ordinary":     {SessionType: "coding"},
		"sub-session":  {SessionType: "subtask"},
		"Worker":       {SessionType: "pa_worker"},
		"bot's helper": {SessionType: "subtask", CreatedByActorID: strPtr(bot.SessionID)},
	} {
		s.ID, s.WorkspaceID, s.Executor, s.Status = "s-"+strings.ReplaceAll(kind, " ", "-"), strPtr("ws-main"), "antigravity", "running"
		if _, err := st.db.Sessions().Create(ctx, s); err != nil {
			t.Fatal(err)
		}
		sessions[kind] = s.ID
	}
	for kind, id := range sessions {
		opts, err := st.dispatcher.Credentials().HostSessionOptions(ctx, id)
		if err != nil {
			t.Fatal(kind, err)
		}
		issued, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, opts)
		if err != nil {
			t.Fatal(kind, err)
		}
		rec := postMCP(t, st.mux, issued.Token, "127.0.0.1:8990", "", map[string]any{"jsonrpc": "2.0", "id": "greeting", "method": "initialize"})
		var reply struct {
			Result struct {
				Instructions string `json:"instructions"`
			} `json:"result"`
		}
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &reply) != nil {
			t.Fatalf("%s: %d %s", kind, rec.Code, rec.Body)
		}
		greeting := reply.Result.Instructions
		looksOrdinary := strings.HasPrefix(greeting, "Gian Tool MCP Server.") && strings.Contains(greeting, "schedule.create")
		if want := opts.Role == mcp.RoleAdmin; looksOrdinary != want || want != (kind == "ordinary" || kind == "sub-session") {
			t.Errorf("%s (%s) looks ordinary = %v: %q", kind, opts.Role, looksOrdinary, greeting)
		}
	}
}
