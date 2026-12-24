package mcp_test

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/paprompt"
)

func TestPAParamHintsMatchCanonicalSchemas(t *testing.T) {
	generated := mcp.FormatPAParamHints(mcp.AllMethodNames())
	if generated == "" {
		t.Fatal("expected non-empty PA param hints")
	}
	if paprompt.PACallHints != generated {
		t.Fatalf("paprompt.PACallHints drifted from canonical_schemas.json:\nwant:\n%s\ngot:\n%s", generated, paprompt.PACallHints)
	}
	for _, method := range []string{"im.messages.send", "pa.delegate", "pa.work", "pa.routes", "session.send"} {
		def, ok := mcp.LookupTool(method)
		if !ok {
			t.Fatalf("missing canonical tool %q", method)
		}
		if !strings.Contains(generated, "- "+def.Signature) {
			t.Errorf("hint block missing canonical signature for %q: %q", method, def.Signature)
		}
	}

	// Grant narrowing: only granted top PA methods appear in hints.
	narrowed := mcp.FormatPAParamHints([]string{"pa.work"})
	if !strings.Contains(narrowed, "pa.work (write)") {
		t.Fatalf("expected pa.work in narrowed hints, got:\n%s", narrowed)
	}
	if strings.Contains(narrowed, "pa.delegate") || strings.Contains(narrowed, "im.messages.send") {
		t.Fatalf("ungranted methods leaked into narrowed hints:\n%s", narrowed)
	}
	if empty := mcp.FormatPAParamHints([]string{"workspace.list"}); empty != "" {
		t.Fatalf("expected empty hints when no top PA methods are granted, got:\n%s", empty)
	}
}

func TestGianPACallEagerParamHintsInInitializeAndToolsList(t *testing.T) {
	st := setupMCPStack(t)
	ctx := context.Background()

	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{
		Name:         "Latency Bot",
		AgentID:      "agent-claude",
		WorkspaceID:  "ws-main",
		Instructions: "Respond quickly",
	})
	if err != nil {
		t.Fatalf("create bot: %v", err)
	}

	store := st.dispatcher.Credentials()
	issued, err := store.IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID:         bot.SessionID,
		Role:              mcp.RolePABot,
		ChannelEpochReady: true,
	})
	if err != nil {
		t.Fatalf("issue bot credential: %v", err)
	}
	actor, err := store.AuthenticateBearer(ctx, "Bearer "+issued.Token)
	if err != nil {
		t.Fatalf("authenticate bot credential: %v", err)
	}
	expectedHints := mcp.FormatPAParamHints(actor.Grants)
	if expectedHints == "" {
		t.Fatal("expected non-empty hints for PA bot grants")
	}

	initRec := postMCP(t, st.mux, issued.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0",
		"id":      "init-1",
		"method":  "initialize",
	})
	if initRec.Code != http.StatusOK {
		t.Fatalf("initialize status=%d body=%s", initRec.Code, initRec.Body.String())
	}
	var initResp struct {
		Result struct {
			Instructions string `json:"instructions"`
		} `json:"result"`
	}
	if err := json.Unmarshal(initRec.Body.Bytes(), &initResp); err != nil {
		t.Fatalf("unmarshal initialize: %v", err)
	}
	if !strings.Contains(initResp.Result.Instructions, expectedHints) {
		t.Fatalf("initialize instructions missing eager PA param hints:\n%s", initResp.Result.Instructions)
	}

	listRec := postMCP(t, st.mux, issued.Token, "127.0.0.1:8990", "", map[string]any{
		"jsonrpc": "2.0",
		"id":      "list-1",
		"method":  "tools/list",
	})
	if listRec.Code != http.StatusOK {
		t.Fatalf("tools/list status=%d body=%s", listRec.Code, listRec.Body.String())
	}
	var listResp struct {
		Result struct {
			Tools []struct {
				Name        string `json:"name"`
				Description string `json:"description"`
			} `json:"tools"`
		} `json:"result"`
	}
	if err := json.Unmarshal(listRec.Body.Bytes(), &listResp); err != nil {
		t.Fatalf("unmarshal tools/list: %v", err)
	}
	var foundPACall, foundGianCall bool
	for _, tool := range listResp.Result.Tools {
		switch tool.Name {
		case "gian_pa_call":
			foundPACall = true
			if !strings.Contains(tool.Description, expectedHints) {
				t.Fatalf("gian_pa_call description missing eager PA param hints:\n%s", tool.Description)
			}
		case "gian_call":
			foundGianCall = true
			if strings.Contains(tool.Description, "gian_pa_call canonical params") {
				t.Fatalf("gian_call description should stay unchanged for schema parity:\n%s", tool.Description)
			}
		}
	}
	if !foundPACall || !foundGianCall {
		t.Fatalf("expected both gian_pa_call and gian_call in tools/list (pa=%v, call=%v)", foundPACall, foundGianCall)
	}
}

func TestWrongAliasParamErrorsNameCanonicalField(t *testing.T) {
	st := setupMCPStack(t)
	ctx := context.Background()
	botActor := mcp.Actor{
		CallerID:  "bot:hints",
		Kind:      mcp.ActorInternalSession,
		Role:      mcp.RolePABot,
		SessionID: "bot-sess-alias",
		BotID:     "bot-alias",
		Grants:    []string{"im.messages.send", "pa.delegate", "pa.work", "session.send"},
	}

	// 1. action -> method on gian_call / gian_pa_call envelope (rejected, not silently accepted).
	actionRes := st.dispatcher.DispatchGianCall(ctx, botActor, "req-alias-1", map[string]any{
		"action": "im.messages.send",
		"params": map[string]any{"text": "hi"},
	})
	if actionRes.OK || actionRes.Error == nil {
		t.Fatalf("expected error for wrong alias action, got %+v", actionRes)
	}
	if actionRes.Error.Code != mcp.ErrCodeInvalidArgument {
		t.Fatalf("expected INVALID_ARGUMENT, got %+v", actionRes.Error)
	}
	if !strings.Contains(actionRes.Error.Message, `use "method" instead`) {
		t.Fatalf("expected hint naming canonical field \"method\", got: %s", actionRes.Error.Message)
	}

	// 2. body -> text on im.messages.send (rejected, not silently accepted).
	bodyRes := st.dispatcher.DispatchGianCall(ctx, botActor, "req-alias-2", map[string]any{
		"method":          "im.messages.send",
		"params":          map[string]any{"body": "hello owner"},
		"idempotency_key": "idem-body-1",
	})
	if bodyRes.OK || bodyRes.Error == nil {
		t.Fatalf("expected error for wrong alias body, got %+v", bodyRes)
	}
	if bodyRes.Error.Code != mcp.ErrCodeInvalidArgument {
		t.Fatalf("expected INVALID_ARGUMENT, got %+v", bodyRes.Error)
	}
	if !strings.Contains(bodyRes.Error.Message, `use "text" instead`) {
		t.Fatalf("expected hint naming canonical field \"text\", got: %s", bodyRes.Error.Message)
	}

	// 3. prompt -> spec on pa.delegate (rejected, not silently accepted).
	promptRes := st.dispatcher.DispatchGianCall(ctx, botActor, "req-alias-3", map[string]any{
		"method": "pa.delegate",
		"params": map[string]any{
			"difficulty": "standard",
			"title":      "Check tests",
			"prompt":     "Run unit tests and report counts",
			"reason":     "Verification",
		},
		"idempotency_key": "idem-prompt-1",
	})
	if promptRes.OK || promptRes.Error == nil {
		t.Fatalf("expected error for wrong alias prompt, got %+v", promptRes)
	}
	if promptRes.Error.Code != mcp.ErrCodeInvalidArgument {
		t.Fatalf("expected INVALID_ARGUMENT, got %+v", promptRes.Error)
	}
	if !strings.Contains(promptRes.Error.Message, `use "spec" instead`) {
		t.Fatalf("expected hint naming canonical field \"spec\", got: %s", promptRes.Error.Message)
	}

	// 4. body -> text on session.send.
	sendRes := st.dispatcher.DispatchGianCall(ctx, botActor, "req-alias-4", map[string]any{
		"method": "session.send",
		"params": map[string]any{
			"session_id": "sess-1",
			"body":       "follow up",
		},
		"idempotency_key": "idem-send-1",
	})
	if sendRes.OK || sendRes.Error == nil || !strings.Contains(sendRes.Error.Message, `use "text" instead`) {
		t.Fatalf("expected hint naming \"text\" on session.send, got %+v", sendRes)
	}

	// 5. Unknown non-alias field still returns clean error with canonical signature and no bogus hint.
	unknownRes := st.dispatcher.DispatchGianCall(ctx, botActor, "req-alias-5", map[string]any{
		"method":          "pa.work",
		"params":          map[string]any{"title": "Track latency", "bogus_field": true},
		"idempotency_key": "idem-unknown-1",
	})
	if unknownRes.OK || unknownRes.Error == nil {
		t.Fatalf("expected error for unknown field, got %+v", unknownRes)
	}
	if strings.Contains(unknownRes.Error.Message, "instead") {
		t.Fatalf("unexpected alias hint for non-alias field: %s", unknownRes.Error.Message)
	}
	if !strings.Contains(unknownRes.Error.Message, "pa.work (write) {title*, goal}") {
		t.Fatalf("expected canonical signature in unknown parameter error, got: %s", unknownRes.Error.Message)
	}
}
