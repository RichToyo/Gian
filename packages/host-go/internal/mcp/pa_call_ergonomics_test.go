package mcp_test

import (
	"context"
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/paprompt"
)

func TestPACallErgonomics(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)
	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{Name: "Test PA", AgentID: "agent-claude", WorkspaceID: "ws-main"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pa.WriteMemory(st.dataDir, bot.ID, "MEMORY.md", "first line\nsecond line\n"); err != nil {
		t.Fatal(err)
	}
	cred, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: bot.SessionID, Role: mcp.RolePABot, ChannelEpochReady: true, SearchScope: pa.SearchScopeDM,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.paEng.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{Text: "Check memory", TurnSource: "dm"}); err != nil {
		t.Fatal(err)
	}

	type obj = map[string]any
	call := func(method string, params obj) mcp.ToolResult {
		t.Helper()
		rec := postMCP(t, st.mux, cred.Token, "127.0.0.1:8990", "", obj{
			"jsonrpc": "2.0", "id": "pa-test", "method": "tools/call",
			"params": obj{"name": "gian_pa_call", "arguments": obj{"method": method, "params": params}},
		})
		var reply struct {
			Result struct {
				Content mcp.ToolResult `json:"structuredContent"`
			}
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &reply); err != nil {
			t.Fatal(err)
		}
		res := reply.Result.Content
		if !res.OK && (res.Error == nil || res.Error.Code != mcp.ErrCodeInvalidArgument) {
			t.Fatalf("%s: unexpected result %s", method, rec.Body.String())
		}
		return res
	}
	success := func(method string, params obj) obj {
		t.Helper()
		res := call(method, params)
		if !res.OK {
			t.Fatalf("%s: %v", method, res.Error)
		}
		return res.Data.(obj)
	}
	reject := func(method string, params obj, hint string) {
		t.Helper()
		res := call(method, params)
		if res.OK || !strings.Contains(res.Error.Message, hint) {
			t.Errorf("%s %v: want INVALID_ARGUMENT containing %q, got %+v", method, params, hint, res)
		}
	}

	for _, path := range []string{"notes/a.md", "notes/sub/b.md", "notes-old/c.md"} {
		if _, err := pa.WriteMemory(st.dataDir, bot.ID, path, "note"); err != nil {
			t.Fatal(err)
		}
	}
	all := []string{"MEMORY.md", "notes-old/c.md", "notes/a.md", "notes/sub/b.md"}
	notes := []string{"notes/a.md", "notes/sub/b.md"}
	for _, tc := range []struct {
		params obj
		want   []string
	}{
		{obj{}, all},
		{obj{"path": "", "prefix": " "}, all},
		{obj{"path": "notes"}, notes},
		{obj{"prefix": "notes/"}, notes},
		{obj{"path": "./notes//", "prefix": "notes"}, notes},
		{obj{"prefix": "notes/sub"}, []string{"notes/sub/b.md"}},
		{obj{"path": "MEMORY.md"}, []string{"MEMORY.md"}},
		{obj{"prefix": "missing"}, []string{}},
	} {
		files := success("pa.memory.list", tc.params)["files"].([]any)
		got := make([]string, 0, len(files))
		for _, file := range files {
			got = append(got, file.(obj)["path"].(string))
		}
		if !reflect.DeepEqual(got, tc.want) {
			t.Errorf("list %v: got %v, want %v", tc.params, got, tc.want)
		}
	}
	for _, key := range []string{"path", "prefix"} {
		for _, bad := range []any{"../etc", "..", "notes/../etc", "/etc", `..\etc`, "C:/etc", "a\x00b", nil, 42} {
			reject("pa.memory.list", obj{key: bad}, key)
		}
	}
	reject("pa.memory.list", obj{"path": "notes", "prefix": "journal"}, "must agree")
	reject("pa.memory.list", obj{"path": "notes", "extra": true}, "extra")

	mem := success("pa.memory.read", obj{"path": "MEMORY.md"})
	first := success("pa.memory.read", obj{"path": "MEMORY.md", "line": 1})
	second := success("pa.memory.read", obj{"path": "MEMORY.md", "line": 2})
	if !reflect.DeepEqual(mem, first) || reflect.DeepEqual(mem, second) {
		t.Errorf("memory default: %v, first: %v, second: %v", mem, first, second)
	}
	for _, line := range []any{0, -1, nil} {
		reject("pa.memory.read", obj{"path": "MEMORY.md", "line": line}, "line")
	}
	note := strings.Repeat("a", 16001)
	if _, err := pa.WriteMemory(st.dataDir, bot.ID, "MEMORY.md", note); err != nil {
		t.Fatal(err)
	}
	for _, limit := range []int{1, 8192, 12000, 16000} {
		got := success("pa.memory.read", obj{"path": "MEMORY.md", "max_chars": limit})
		want := min(limit, 8192)
		if got["text"] != note[:want] || !reflect.DeepEqual(got["next"], obj{"line": float64(1), "column": float64(want)}) {
			t.Errorf("max_chars=%d: want %d characters and matching cursor, got next=%v", limit, want, got["next"])
		}
	}
	for _, limit := range []any{-1, 0, nil, "16000", 8192.5} {
		reject("pa.memory.read", obj{"path": "MEMORY.md", "max_chars": limit}, "max_chars")
	}
	routes := success("pa.routes", obj{})
	standard := success("pa.routes", obj{"difficulty": "standard"})
	if !reflect.DeepEqual(routes, standard) || len(routes["candidates"].([]any)) == 0 {
		t.Errorf("default routes: %v, standard: %v", routes, standard)
	}
	for _, difficulty := range []any{"hard", "", nil} {
		reject("pa.routes", obj{"difficulty": difficulty}, "difficulty")
	}
	preview := obj{"trigger": obj{"kind": "interval", "every_ms": 300000, "anchor_at": "2025-01-01T00:00:00Z"}, "timezone": "UTC"}
	if got := success("schedule.preview", preview)["occurrences"].([]any); len(got) != 5 {
		t.Errorf("expected 5 preview occurrences, got %v", got)
	}
	preview["limit"] = 2
	reject("schedule.preview", preview, ">= 3")

	reject("im.messages.send", obj{"text": "hello"}, "idempotency_key")
	reject("pa.work", obj{"title": "Check"}, "idempotency_key")
	reject("pa.work", obj{"title": "Check", "extra": true}, "pa.work (write) {title*, goal}")
	delegate := obj{"difficulty": "standard", "spec": "Run tests", "reason": "Verify"}
	reject("pa.delegate", delegate, "difficulty, title, spec, reason")
	delegate["title"] = "Check"
	delegate["extra"] = true
	reject("pa.delegate", delegate, "Accepted params: pa.delegate (write)")
}

func TestPACallMemoryShorthandIsNotCanonical(t *testing.T) {
	for method, params := range map[string]map[string]any{
		"pa.memory.list": {"path": "notes"},
		"pa.memory.read": {"path": "MEMORY.md", "line": 1, "max_chars": 16000},
	} {
		def, ok := mcp.LookupTool(method)
		if !ok || mcp.ValidateToolParams(def, params) == nil {
			t.Errorf("expected strict canonical validation for %s", method)
		}
	}
}

func TestPACallAdvertisedSchema(t *testing.T) {
	st := setupMCPStack(t)
	ctx := context.Background()
	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{Name: "Schema PA", AgentID: "agent-claude"})
	if err != nil {
		t.Fatal(err)
	}
	cred, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{SessionID: bot.SessionID, Role: mcp.RolePABot, ChannelEpochReady: true})
	if err != nil {
		t.Fatal(err)
	}
	rec := postMCP(t, st.mux, cred.Token, "127.0.0.1:8990", "", map[string]any{"jsonrpc": "2.0", "id": "pa-list", "method": "tools/list"})
	var reply struct {
		Result struct{ Tools []mcp.ToolDefinition }
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &reply); err != nil {
		t.Fatal(err)
	}
	for _, tool := range reply.Result.Tools {
		if tool.Name != "gian_pa_call" {
			continue
		}
		if err := mcp.ValidatePortableSchema(tool.Name, tool.InputSchema); err != nil {
			t.Fatal(err)
		}
		for _, want := range []string{"Every (write) method requires a non-empty top-level idempotency_key", "pa.delegate requires difficulty, title, spec, reason", "limit defaults to 5; range 3-10"} {
			if !strings.Contains(tool.Description, want) {
				t.Errorf("missing %q in %s", want, tool.Description)
			}
		}
		if !strings.Contains(tool.Description, paprompt.PADelegateExample) {
			t.Error("missing delegate example")
		}
		props := tool.InputSchema["properties"].(map[string]any)
		desc := props["params"].(map[string]any)["description"].(string)
		for _, want := range []string{"pa.memory.list {} gian_pa_call only: optional path or prefix", "max_chars <= 8192", "im.messages.send (write) {conversation_id, text*"} {
			if !strings.Contains(desc, want) || !strings.Contains(tool.Description, want) {
				t.Errorf("expected %q in both PA descriptions", want)
			}
		}
		for _, want := range []string{"top-level idempotency_key", "pa.routes {difficulty=", "pa.memory.read {path*, line:integer", "range 3-10", "pa.delegate (write) {difficulty*="} {
			if !strings.Contains(desc, want) {
				t.Errorf("params missing %q", want)
			}
		}
		return
	}
	t.Fatal("missing gian_pa_call")
}
