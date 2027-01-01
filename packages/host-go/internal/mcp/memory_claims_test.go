package mcp_test

import (
	"context"
	"encoding/json"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pamemory"
)

func TestPAMemoryClaimsToolsWireContractAndLifecycle(t *testing.T) {
	f := newTypedPAFixture(t)
	ctx := context.Background()

	// 1. Verify tools/list exposes all 3 memory claim tools with compliant names and annotations.
	validName := regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)
	recList := postMCP(t, f.mux, f.token, "127.0.0.1:8990", "", paArgs{
		"jsonrpc": "2.0", "id": "list-claims", "method": "tools/list",
	})
	if recList.Code != 200 {
		t.Fatalf("tools/list status=%d body=%s", recList.Code, recList.Body.String())
	}
	var listReply struct {
		Result struct {
			Tools []struct {
				mcp.ToolDefinition
				Annotations map[string]any `json:"annotations"`
			}
		}
	}
	if err := json.Unmarshal(recList.Body.Bytes(), &listReply); err != nil {
		t.Fatalf("decode tools/list: %v", err)
	}

	wantTools := map[string]bool{
		"memory_claim_record": false,
		"memory_claim_search": true,
		"memory_claim_forget": false,
	}
	found := map[string]bool{}
	for _, tool := range listReply.Result.Tools {
		wantReadOnly, ok := wantTools[tool.Name]
		if !ok {
			continue
		}
		found[tool.Name] = true
		if !validName.MatchString(tool.Name) {
			t.Fatalf("tool name %q failed wire regex", tool.Name)
		}
		if err := mcp.ValidatePortableSchema(tool.Name, tool.InputSchema); err != nil {
			t.Fatalf("portable schema invalid for %s: %v", tool.Name, err)
		}
		for key, want := range map[string]bool{
			"readOnlyHint":    wantReadOnly,
			"destructiveHint": false,
			"openWorldHint":   false,
			"idempotentHint":  true,
		} {
			if got, exists := tool.Annotations[key]; !exists || got != want {
				t.Fatalf("%s annotation %s=%v (exists=%v), want %v", tool.Name, key, got, exists, want)
			}
		}
	}
	for name := range wantTools {
		if !found[name] {
			t.Fatalf("missing typed PA tool %q in tools/list", name)
		}
	}

	// 2. Record claim A via typed tool with auto-idempotency replay.
	recArgsA := paArgs{
		"subject":     "db.engine",
		"scope":       "project:muse",
		"kind":        "decision",
		"content":     "Use SQLite FTS5 legacy-v1.",
		"source_path": "MEMORY.md",
		"confidence":  0.85,
	}
	firstA := requireExpansionOK(t, f.call(t, "claim-a-1", "memory_claim_record", recArgsA))
	replayA := requireExpansionOK(t, f.call(t, "claim-a-1", "memory_claim_record", recArgsA))
	claimA := firstA["claim"].(map[string]any)
	claimAReplay := replayA["claim"].(map[string]any)
	if claimA["id"] != claimAReplay["id"] {
		t.Fatalf("auto-idempotency replay returned different claim ID: %v vs %v", claimA["id"], claimAReplay["id"])
	}
	claimAID := claimA["id"].(string)

	// 3. Supersede A -> B via typed tool, then B -> C via gian_pa_call fallback.
	recB := requireExpansionOK(t, f.call(t, "claim-b-1", "memory_claim_record", paArgs{
		"subject":             "db.engine",
		"scope":               "project:muse",
		"kind":                "correction",
		"content":             "Use SQLite FTS5 unicode61-v2.",
		"supersedes_claim_id": claimAID,
		"source_msg_id":       "msg-200",
	}))
	claimBID := recB["claim"].(map[string]any)["id"].(string)

	recC := requireExpansionOK(t, f.call(t, "claim-c-1", "gian_pa_call", paArgs{
		"method": "pa.memory.claims.record",
		"params": paArgs{
			"subject":             "db.engine",
			"scope":               "project:muse",
			"kind":                "correction",
			"content":             "Use SQLite FTS5 cjk-bigram-v3.",
			"supersedes_claim_id": claimBID,
			"source_path":         "notes/storage.md",
		},
	}))
	claimCID := recC["claim"].(map[string]any)["id"].(string)

	// 4. Active-only search returns ONLY C; legacy-v1 returns 0 results.
	resActive := requireExpansionOK(t, f.call(t, "search-1", "memory_claim_search", paArgs{
		"query": "SQLite FTS5",
		"scope": "project:muse",
	}))
	activeClaims := resActive["claims"].([]any)
	if len(activeClaims) != 1 || activeClaims[0].(map[string]any)["id"] != claimCID {
		t.Fatalf("expected only claim C in active search, got %+v", activeClaims)
	}
	resOld := requireExpansionOK(t, f.call(t, "search-old", "memory_claim_search", paArgs{
		"query": "legacy-v1",
	}))
	if len(resOld["claims"].([]any)) != 0 {
		t.Fatalf("zombie superseded claim returned: %+v", resOld)
	}

	// 5. include_history=true exposes all 3 versions.
	resHist := requireExpansionOK(t, f.call(t, "search-hist", "memory_claim_search", paArgs{
		"query":           "SQLite FTS5",
		"include_history": true,
	}))
	if len(resHist["claims"].([]any)) != 3 {
		t.Fatalf("expected 3 claims with include_history=true, got %+v", resHist)
	}

	// 6. Full-chain active forgetting starting at middle claim B forgets A, B, and C.
	resForget := requireExpansionOK(t, f.call(t, "forget-b", "memory_claim_forget", paArgs{
		"claim_id": claimBID,
	}))
	if got := int(resForget["forgotten_count"].(float64)); got != 3 {
		t.Fatalf("expected forgotten_count=3, got %+v", resForget)
	}
	var forgottenIDs []string
	for _, id := range resForget["forgotten_claim_ids"].([]any) {
		forgottenIDs = append(forgottenIDs, id.(string))
	}
	for _, want := range []string{claimAID, claimBID, claimCID} {
		if !slices.Contains(forgottenIDs, want) {
			t.Fatalf("missing %q in forgotten_claim_ids %v", want, forgottenIDs)
		}
	}

	// 7. After forget, active search AND include_history keyword search return 0 results,
	//    and include_history list mode returns only scrubbed tombstones (zero original wording).
	resPost := requireExpansionOK(t, f.call(t, "search-post", "memory_claim_search", paArgs{
		"query": "SQLite FTS5",
	}))
	if len(resPost["claims"].([]any)) != 0 {
		t.Fatalf("zombie claim returned after forget: %+v", resPost)
	}
	resPostHistQuery := requireExpansionOK(t, f.call(t, "search-post-hist-q", "memory_claim_search", paArgs{
		"query":           "SQLite FTS5",
		"include_history": true,
	}))
	if len(resPostHistQuery["claims"].([]any)) != 0 {
		t.Fatalf("scrubbed forgotten claim matched keyword search: %+v", resPostHistQuery)
	}
	resPostHistList := requireExpansionOK(t, f.call(t, "search-post-hist-list", "memory_claim_search", paArgs{
		"include_history": true,
	}))
	rawHistList, _ := json.Marshal(resPostHistList)
	for _, leaked := range []string{"legacy-v1", "unicode61-v2", "cjk-bigram-v3", "db.engine", "project:muse", "MEMORY.md", "notes/storage.md", "msg-200"} {
		if strings.Contains(string(rawHistList), leaked) {
			t.Fatalf("MCP include_history leaked forgotten wording %q: %s", leaked, string(rawHistList))
		}
	}
	histClaims := resPostHistList["claims"].([]any)
	if len(histClaims) != 3 {
		t.Fatalf("expected 3 scrubbed forgotten tombstones in MCP history list, got %+v", histClaims)
	}
	for _, rawItem := range histClaims {
		item := rawItem.(map[string]any)
		if item["status"] != string(pamemory.StatusForgotten) || item["forgotten_at"] == "" ||
			item["content"] != pamemory.ForgottenContentPlaceholder || item["subject"] != pamemory.ForgottenSubjectPlaceholder {
			t.Fatalf("unexpected scrubbed MCP history entry: %+v", item)
		}
	}

	// 8. Cross-bot isolation: Bot B cannot access Bot A's claims.
	botB, err := f.paEng.CreateBot(ctx, pa.CreateBotRequest{Name: "OtherBot", AgentID: "agent-claude", WorkspaceID: "ws-main"})
	if err != nil {
		t.Fatal(err)
	}
	issuedB, err := f.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID: botB.SessionID, Role: mcp.RolePABot, SearchScope: pa.SearchScopeDM,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.paEng.SendBotMessage(ctx, botB.ID, pa.BotMessageRequest{Text: "Start B", TurnSource: "dm"}); err != nil {
		t.Fatal(err)
	}
	fB := typedPAFixture{testStack: f.testStack, bot: botB, token: issuedB.Token}
	crossForget := fB.call(t, "cross-forget", "memory_claim_forget", paArgs{"claim_id": claimCID})
	if crossForget.OK || crossForget.Error == nil || crossForget.Error.Code != mcp.ErrCodeNotFound {
		t.Fatalf("expected NOT_FOUND on cross-bot forget, got %+v", crossForget)
	}

	// 9. Ordinary internal sessions and PA workers must NOT be granted pa.memory.claims.*.
	for _, m := range []string{"pa.memory.claims.record", "pa.memory.claims.search", "pa.memory.claims.forget"} {
		if !mcp.InternalOnlyMethod(m) {
			t.Fatalf("%s must be internal-only", m)
		}
		if slices.Contains(mcp.DefaultInternalSessionGrants(), m) {
			t.Fatalf("ordinary internal session must not hold %s", m)
		}
		if slices.Contains(mcp.PAWorkerToolGrants(), m) {
			t.Fatalf("PA worker must not hold %s", m)
		}
	}
}

func TestIsolatedMaintenanceSessionVerifiedMemoryAndClaimsAccess(t *testing.T) {
	st := setupMCPStack(t)
	t.Cleanup(st.dispatcher.Close)
	ctx := context.Background()

	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{Name: "MaintBot", AgentID: "agent-claude", WorkspaceID: "ws-main"})
	if err != nil {
		t.Fatal(err)
	}
	// Primary session stays completely idle (0 turns!).
	deliv, err := st.paEng.SendBotMaintenanceMessage(ctx, bot.ID, pa.BotMessageRequest{
		Text:        "[Gian memory review] Consolidate claims.",
		TurnSource:  "schedule",
		DeliveryID:  "sched-deliv-maint-1",
		TriggerKind: "schedule",
	})
	if err != nil {
		t.Fatalf("SendBotMaintenanceMessage: %v", err)
	}
	if deliv.SessionID == "" || deliv.SessionID == bot.SessionID {
		t.Fatalf("expected distinct maintenance session, got %q (primary=%q)", deliv.SessionID, bot.SessionID)
	}

	// Issue MCP session credential for the dedicated maintenance session.
	issued, err := st.dispatcher.Credentials().IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{
		SessionID:   deliv.SessionID,
		Role:        mcp.RolePABot,
		SearchScope: pa.SearchScopeDM,
	})
	if err != nil {
		t.Fatalf("issue maintenance session credential: %v", err)
	}
	fMaint := typedPAFixture{testStack: st, bot: bot, token: issued.Token}

	// Maintenance session can write/read files AND record/search claims while primary session is idle.
	requireExpansionOK(t, fMaint.call(t, "m-write", "memory_write", paArgs{
		"path": "MEMORY.md", "content": "# Maintenance note\n", "mode": "overwrite",
	}))
	requireExpansionOK(t, fMaint.call(t, "m-read", "memory_read", paArgs{
		"path": "MEMORY.md",
	}))
	rec := requireExpansionOK(t, fMaint.call(t, "m-claim-rec", "memory_claim_record", paArgs{
		"subject": "maint.check",
		"scope":   "global",
		"kind":    "status",
		"content": "Nightly maintenance succeeded cleanly.",
	}))
	if rec["claim"].(map[string]any)["source_session_id"] != deliv.SessionID {
		t.Fatalf("expected source_session_id=%q, got %v", deliv.SessionID, rec["claim"])
	}
	sr := requireExpansionOK(t, fMaint.call(t, "m-claim-search", "memory_claim_search", paArgs{
		"query": "Nightly maintenance",
	}))
	if len(sr["claims"].([]any)) != 1 {
		t.Fatalf("expected 1 maintenance claim, got %+v", sr)
	}

	// Once maintenance turn finishes, idle maintenance session fails closed on memory tools.
	if _, err := pa.NewSQLiteSessionDriver(st.db).CompleteActiveTurn(ctx, deliv.SessionID); err != nil {
		t.Fatalf("complete maintenance turn: %v", err)
	}
	idleRes := fMaint.call(t, "m-idle", "memory_claim_search", paArgs{"query": "Nightly"})
	if idleRes.OK || idleRes.Error == nil || idleRes.Error.Code != mcp.ErrCodePermissionDenied {
		t.Fatalf("expected PERMISSION_DENIED on idle maintenance session, got %+v", idleRes)
	}
}
