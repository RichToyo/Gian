package mcp_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imv2"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-IM/pkg/contract"
)

type paArgs = map[string]any
type typedPAFixture struct {
	*testStack
	bot   pa.Bot
	token string
}

func newTypedPAFixture(t *testing.T) typedPAFixture {
	t.Helper()
	st := setupMCPStack(t)
	t.Cleanup(st.dispatcher.Close)
	ctx := context.Background()
	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{Name: "Coordinator", AgentID: "agent-claude", WorkspaceID: "ws-main"})
	if err != nil {
		t.Fatal(err)
	}
	issued, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{SessionID: bot.SessionID, Role: mcp.RolePABot, SearchScope: pa.SearchScopeDM})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = st.paEng.SendBotMessage(ctx, bot.ID, pa.BotMessageRequest{Text: "Start", TurnSource: "dm"}); err != nil {
		t.Fatal(err)
	}
	return typedPAFixture{st, bot, issued.Token}
}

func (f typedPAFixture) call(t *testing.T, id any, name string, args any) mcp.ToolResult {
	t.Helper()
	rec := postMCP(t, f.mux, f.token, "127.0.0.1:8990", "", paArgs{"jsonrpc": "2.0", "id": id, "method": "tools/call", "params": paArgs{"name": name, "arguments": args}})
	var reply struct {
		Result struct {
			Content mcp.ToolResult `json:"structuredContent"`
		}
		Error *struct{ Code int }
	}
	if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &reply) != nil {
		t.Fatalf("bad response for %s", name)
	}
	if reply.Error != nil {
		if reply.Error.Code != -32602 {
			t.Fatalf("unexpected RPC error %d", reply.Error.Code)
		}
		return mcp.ToolResult{Error: &mcp.ToolError{Code: "rpc_invalid_params"}}
	}
	return reply.Result.Content
}

func TestPATypedToolDiscovery(t *testing.T) {
	f := newTypedPAFixture(t)
	names := []string{"im_send", "im_read", "im_find", "worker_routes", "worker_delegate", "worker_status", "worker_control", "work_manage", "owner_ask", "timer_set", "schedule_manage", "memory_list", "memory_read", "memory_write", "memory_claim_record", "memory_claim_search", "memory_claim_forget", "gian_pa_call"}
	rec := postMCP(t, f.mux, f.token, "127.0.0.1:8990", "", paArgs{"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
	var reply struct {
		Result struct {
			Tools []struct {
				mcp.ToolDefinition
				Annotations map[string]any `json:"annotations"`
			}
		}
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &reply); err != nil {
		t.Fatal(err)
	}
	lifecycle := map[string][]any{
		"worker_control":  {"stop", "archive"},
		"work_manage":     {"cancel"},
		"schedule_manage": {"archive"},
		"gian_pa_call":    {"session.stop", "session.archive", "pa.job.cancel", "schedule.archive"},
	}
	seen := map[string]bool{}
	for _, def := range reply.Result.Tools {
		if !slices.Contains(names, def.Name) {
			continue
		}
		if seen[def.Name] || def.Description == "" || def.InputSchema["additionalProperties"] != false {
			t.Fatal(def.Name)
		}
		seen[def.Name] = true
		if def.Annotations == nil {
			t.Fatalf("%s has no annotations on the wire", def.Name)
		}
		readOnly := slices.Contains([]string{"im_read", "im_find", "worker_routes", "worker_status", "memory_list", "memory_read", "memory_claim_search"}, def.Name)
		for key, want := range map[string]bool{
			"readOnlyHint": readOnly, "destructiveHint": false, "openWorldHint": false, "idempotentHint": true,
		} {
			if got, ok := def.Annotations[key]; !ok || got != want {
				t.Errorf("%s requires explicit %s=%t, got %v", def.Name, key, want, def.Annotations)
			}
		}
		if want := lifecycle[def.Name]; len(want) > 0 {
			key := "action"
			if def.Name == "gian_pa_call" {
				key = "method"
			}
			props := def.InputSchema["properties"].(paArgs)
			values := props[key].(paArgs)["enum"].([]any)
			for _, v := range want {
				if !slices.Contains(values, v) {
					t.Errorf("%s missing %s %q", def.Name, key, v)
				}
			}
		}
		if def.Name == "gian_pa_call" {
			props := def.InputSchema["properties"].(paArgs)
			methods := props["method"].(paArgs)["enum"].([]any)
			for _, method := range methods {
				target, ok := mcp.LookupTool(method.(string))
				if !ok || target.Annotations.OpenWorldHint || (target.Annotations.DestructiveHint && !slices.Contains(lifecycle[def.Name], method)) {
					t.Errorf("unexpected fallback method %q", method)
				}
			}
		}
		if err := mcp.ValidatePortableSchema(def.Name, def.InputSchema); err != nil {
			t.Fatal(err)
		}
		fields, _ := def.InputSchema["required"].([]any)
		for _, field := range fields {
			if field == "idempotency_key" {
				t.Fatalf("required key for %s", def.Name)
			}
		}
	}
	for _, name := range names {
		if !seen[name] {
			t.Errorf("missing tool %s", name)
		}
	}
	for i, tc := range []struct {
		name string
		args paArgs
	}{
		{"im_send", paArgs{"body": "wrong"}},
		{"worker_delegate", paArgs{"difficulty": "standard"}},
		{"worker_control", paArgs{"action": "send", "session_id": "s"}},
		{"worker_control", paArgs{"action": "stop"}},
		{"worker_control", paArgs{"action": "archive", "session_id": "s"}},
		{"work_manage", paArgs{"action": "cancel"}},
		{"schedule_manage", paArgs{"action": "archive"}},
		{"work_manage", paArgs{"action": "unknown"}},
		{"work_manage", paArgs{"action": "finish", "title": "extra"}},
		{"schedule_manage", paArgs{"action": "update", "schedule_id": "s"}},
		{"schedule_manage", paArgs{"action": "preview", "trigger": paArgs{"kind": "invalid"}, "timezone": "UTC"}},
		{"memory_write", paArgs{"path": "notes/a.md", "content": "text", "mode": "invalid"}},
		{"memory_read", paArgs{"path": "MEMORY.md", "max_chars": 9000}},
		{"worker_status", paArgs{"idempotency_key": "read"}},
	} {
		res := f.call(t, i, tc.name, tc.args)
		if res.Error == nil || res.Error.Code != mcp.ErrCodeInvalidArgument {
			t.Errorf("%s accepted invalid input: %+v", tc.name, res)
		}
	}
	requireExpansionOK(t, f.call(t, "routes", "worker_routes", paArgs{}))
	requireExpansionOK(t, f.call(t, "list", "schedule_manage", paArgs{"action": "list"}))
	requireExpansionOK(t, f.call(t, "preview", "schedule_manage", paArgs{"action": "preview", "trigger": paArgs{"kind": "interval", "every_ms": 300000, "anchor_at": "2025-01-01T00:00:00Z"}, "timezone": "UTC"}))
}

func TestPALifecycleDispatch(t *testing.T) {
	for _, surface := range []string{"typed", "fallback"} {
		t.Run(surface, func(t *testing.T) {
			f := newTypedPAFixture(t)
			job := requireExpansionOK(t, f.call(t, "create", "work_manage", paArgs{"action": "create", "title": "Check lifecycle"}))["job_id"]
			worker := requireExpansionOK(t, f.call(t, "delegate", "worker_delegate", paArgs{
				"title": "Worker", "spec": "Inspect state", "difficulty": "standard", "reason": "Test control", "job_id": job,
			}))["session_id"]
			schedule := requireExpansionOK(t, f.call(t, "schedule", "schedule_manage", paArgs{
				"action": "create", "name": "Check", "prompt": "Run check", "timezone": "UTC",
				"trigger": paArgs{"kind": "cron", "expression": "0 * * * *"},
			}))["schedule"].(paArgs)["id"]
			for i, tc := range []struct {
				tool, action, method string
				params               paArgs
			}{
				{"worker_control", "stop", "session.stop", paArgs{"session_id": worker}},
				{"worker_control", "archive", "session.archive", paArgs{"session_id": worker, "archived": true}},
				{"worker_control", "archive", "session.archive", paArgs{"session_id": worker, "archived": false}},
				{"work_manage", "cancel", "pa.job.cancel", paArgs{"job_id": job}},
				{"schedule_manage", "archive", "schedule.archive", paArgs{"schedule_id": schedule}},
			} {
				if surface == "fallback" {
					requireExpansionOK(t, f.call(t, i, "gian_pa_call", paArgs{"method": tc.method, "params": tc.params}))
				} else {
					tc.params["action"] = tc.action
					requireExpansionOK(t, f.call(t, i, tc.tool, tc.params))
				}
			}
		})
	}
}

func TestPAFallbackRequiresDedicatedToolsForFlaggedMethods(t *testing.T) {
	f := newTypedPAFixture(t)
	for _, name := range mcp.PABotToolGrants(true) {
		switch name {
		case "session.stop", "session.archive", "pa.job.cancel", "schedule.archive":
			continue
		}
		def, ok := mcp.LookupTool(name)
		if !ok || !(def.Annotations.DestructiveHint || def.Annotations.OpenWorldHint) {
			continue
		}
		res := f.call(t, name, "gian_pa_call", paArgs{"method": name, "params": paArgs{}})
		if res.Error == nil || res.Error.Code != mcp.ErrCodePermissionDenied {
			t.Errorf("fallback did not reject %s: %+v", name, res)
		}
	}
}

func TestPAWriteKeysAndWorkActions(t *testing.T) {
	f := newTypedPAFixture(t)
	ctx := context.Background()
	create := paArgs{"action": "create", "title": "Check"}
	job := requireExpansionOK(t, f.call(t, "one", "work_manage", create))["job_id"]
	create["idempotency_key"] = " \t "
	if got := requireExpansionOK(t, f.call(t, "one", "work_manage", create))["job_id"]; got != job {
		t.Fatal("whitespace changed the auto key")
	}
	fallback := paArgs{"method": "pa.work", "params": paArgs{"title": "Check"}}
	if got := requireExpansionOK(t, f.call(t, "one", "gian_pa_call", fallback))["job_id"]; got != job {
		t.Fatal("fallback did not replay")
	}
	other := requireExpansionOK(t, f.call(t, 2, "gian_pa_call", fallback))["job_id"]
	if other == job || other != requireExpansionOK(t, f.call(t, 2, "gian_pa_call", fallback))["job_id"] {
		t.Fatal("fallback request identity")
	}
	const explicit = "  preserve this key  "
	fallback["idempotency_key"] = explicit
	third := requireExpansionOK(t, f.call(t, "two", "gian_pa_call", fallback))["job_id"]
	create["idempotency_key"] = explicit
	if third != requireExpansionOK(t, f.call(t, "three", "work_manage", create))["job_id"] {
		t.Fatal("explicit retry")
	}
	var rows, keys int
	if err := f.db.Reader().QueryRowContext(ctx, "SELECT count(*),sum(idempotency_key=?) FROM tool_requests WHERE method='pa.work'", explicit).Scan(&rows, &keys); err != nil || rows != 3 || keys != 1 {
		t.Fatalf("writes=%d exact=%d err=%v", rows, keys, err)
	}
	requireExpansionOK(t, f.call(t, 4, "work_manage", paArgs{"action": "progress", "job_id": job, "note": "Verified"}))
	for _, id := range []int{5, 6} {
		requireExpansionOK(t, f.call(t, id, "work_manage", paArgs{"action": "finish", "job_id": job, "summary": "Done"}))
	}
	requireExpansionOK(t, f.call(t, 7, "pa.job.cancel", paArgs{"job_id": other}))
	if err := f.db.Reader().QueryRowContext(ctx, "SELECT count(*) FROM pa_events WHERE job_id=? AND kind IN ('work.progress','work.finished')", job).Scan(&rows); err != nil || rows != 2 {
		t.Fatalf("events=%d err=%v", rows, err)
	}
}

func TestPATurnAndCallIDIsolation(t *testing.T) {
	f := newTypedPAFixture(t)
	ctx := context.Background()
	runtime := &recordingIMRuntime{}
	f.dispatcher.SetIMRuntime(runtime)
	for _, id := range []any{1, 1, "1", "", ""} {
		requireExpansionOK(t, f.call(t, id, "im_send", paArgs{"text": "Hello"}))
	}
	if len(runtime.calls) != 3 {
		t.Fatalf("got %d side effects, want 3", len(runtime.calls))
	}
	if _, err := f.paEng.DrainBotQueue(ctx, f.bot.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.paEng.SendBotMessage(ctx, f.bot.ID, pa.BotMessageRequest{Text: "Next", TurnSource: "dm"}); err != nil {
		t.Fatal(err)
	}
	requireExpansionOK(t, f.call(t, 1, "im_send", paArgs{"text": "Hello"}))
	if len(runtime.calls) != 4 {
		t.Fatal("request ID reused in a new turn should execute")
	}
}

func TestPAReadOlderPages(t *testing.T) {
	for _, thread := range []bool{false, true} {
		t.Run(fmt.Sprintf("thread=%t", thread), func(t *testing.T) {
			f := newTypedPAFixture(t)
			ctx := context.Background()
			rt, err := imv2.NewRuntime(ctx, imv2.Options{DataDir: t.TempDir(), StandaloneHostID: "test-host"})
			if err != nil {
				t.Fatal(err)
			}
			defer rt.Close(ctx)
			rt.RegisterLocalBot(imv2.LocalBot{ID: f.bot.ID, MemberID: "bot_" + f.bot.ID, DisplayName: "Reader", Handle: "reader"})
			conv, _, err := rt.OpenLocalDM(ctx, f.bot.ID)
			if err != nil {
				t.Fatal(err)
			}
			f.dispatcher.SetIMRuntime(rt.NewChannelDriver())
			var root string
			var want []string
			send := func(n int) string {
				id := fmt.Sprint(n)
				msg, err := rt.SendLocalMessageAt(ctx, contract.SendMessageCmd{ClientMsgID: "client-" + id, Actor: rt.LocalOwner(), ConversationID: conv.ID, Body: "Message " + id, RootID: root}, time.Unix(int64(n/3)+1700000000, 0))
				if err != nil {
					t.Fatal(err)
				}
				return msg.ID
			}
			for n := 0; n < 11; n++ {
				id := send(n)
				want = append(want, id)
				if thread && n == 0 {
					root = id
				}
			}
			slices.Reverse(want)
			args := paArgs{"conversation_id": conv.ID, "limit": 4}
			if thread {
				args["root_id"] = root
			}
			var got []string
			for page := 0; page < 4; page++ {
				res := f.call(t, page, "im_read", args)
				if !res.OK {
					t.Fatal(res.Error)
				}
				raw, _ := json.Marshal(res.Data)
				var out im.BotChannelHistoryResponse
				if err := json.Unmarshal(raw, &out); err != nil {
					t.Fatal(err)
				}
				if (thread && page == 0) != (out.Root != nil) || out.Root != nil && out.Root.ID != root {
					t.Fatal("incorrect thread root")
				}
				for _, m := range out.Messages {
					got = append(got, m.ID)
				}
				if !out.HasMore {
					if out.NextCursor != "" {
						t.Fatal("unexpected final cursor")
					}
					break
				}
				if len(out.Messages) != 4 || out.NextCursor != out.Messages[3].ID {
					t.Fatal("cursor is not the oldest message")
				}
				args["cursor"] = out.NextCursor
				send(100 + page)
			}
			if !slices.Equal(got, want) {
				t.Fatalf("IDs %v, want %v", got, want)
			}
		})
	}
}

func TestPATelemetryAcrossWireOutcomes(t *testing.T) {
	f := newTypedPAFixture(t)
	const private = "sensitive-test-content"
	runtime := &recordingIMRuntime{}
	f.dispatcher.SetIMRuntime(runtime)
	for i, tc := range []struct {
		name string
		args any
		code string
	}{
		{"im_send", paArgs{"text": private}, ""},
		{"im_send", paArgs{"text": private, "idempotency_key": private}, ""},
		{"memory_write", paArgs{"path": "notes/test.md", "content": private}, ""},
		{"work_manage", paArgs{"action": private}, mcp.ErrCodeInvalidArgument},
		{"gian_pa_call", paArgs{"method": private, "params": paArgs{private: private}}, mcp.ErrCodeInvalidArgument},
		{"gian_pa_call", paArgs{"method": "task.list", "params": paArgs{}}, mcp.ErrCodePermissionDenied},
		{"work_manage", paArgs{"action": "finish", "summary": private, "job_id": "missing"}, mcp.ErrCodeNotFound},
		{"im_read", []string{private}, "rpc_invalid_params"},
	} {
		res := f.call(t, fmt.Sprintf("%s-%d", private, i), tc.name, tc.args)
		if tc.code == "" && !res.OK || tc.code != "" && (res.Error == nil || res.Error.Code != tc.code) {
			t.Fatalf("case %d: %+v", i, res)
		}
	}
	rows, err := f.db.Reader().Query("SELECT tool,method,turn_key,outcome FROM pa_tool_calls")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var a, b, c, d string
		if err := rows.Scan(&a, &b, &c, &d); err != nil {
			t.Fatal(err)
		}
		if strings.Contains(a+b+c+d, private) {
			t.Fatal("private data in telemetry")
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	var leaked int
	if err := f.db.Reader().QueryRow("SELECT COUNT(*) FROM trace_events WHERE instr(method,?1) OR instr(param_keys,?1) OR instr(data_json,?1)", private).Scan(&leaked); err != nil || leaked != 0 {
		t.Fatalf("legacy trace privacy: leaks=%d, err=%v", leaked, err)
	}
	for _, q := range []string{"", "?days=7", "?days=1", "?days=0", "?days=91", "?days=x", "?days=7&days=8"} {
		rec := httptest.NewRecorder()
		f.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/pa/telemetry"+q, nil))
		if q != "" && q != "?days=7" && q != "?days=1" {
			if rec.Code != 400 {
				t.Errorf("expected 400 for %s", q)
			}
			continue
		}
		var stats sqlite.PATelemetry
		if rec.Code != 200 || strings.Contains(rec.Body.String(), private) || json.Unmarshal(rec.Body.Bytes(), &stats) != nil {
			t.Fatal("invalid or unsafe response")
		}
		days := 7
		if q == "?days=1" {
			days = 1
		}
		if stats.Days != days || stats.TotalCalls != 8 || stats.SuccessCount != 3 || stats.SchemaFailureCount != 3 || stats.PermissionDeniedCount != 1 || stats.ExecutionErrorCount != 1 || stats.AutoIdempotencyCount != 3 || stats.PerTool["im_send"].TotalCalls != 2 || stats.FirstCallCount != 5 || stats.FirstCallSuccessCount != 2 {
			t.Fatalf("unexpected summary: %+v", stats)
		}
	}
}
