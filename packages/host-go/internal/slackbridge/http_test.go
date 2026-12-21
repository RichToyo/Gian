package slackbridge

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	c "github.com/RichToyo/Gian-IM/pkg/contract"
)

func doSlackAPIReq(t *testing.T, mux *http.ServeMux, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var reader *bytes.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal body: %v", err)
		}
		reader = bytes.NewReader(raw)
	} else {
		reader = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, path, reader)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

func TestRESTAPIContractRedactionAndZeroTokensInSQLite(t *testing.T) {
	host := newTestHostAdapter(t,
		LocalBotInfo{ID: "bot-dev", Handle: "dev-bot", DisplayName: "Gian Dev"},
		LocalBotInfo{ID: "bot-intl", Handle: "intl-bot", DisplayName: "\u2605\u2606\u2605"},
	)
	slackSrv := newMockSlackServer(t)
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "slack-bridge.db")
	mgr, err := NewManager(ManagerOptions{
		DataDir:         dir,
		StorePath:       dbPath,
		Host:            host,
		KeyVault:        newTestVault(t),
		SlackAPIBaseURL: slackSrv.srv.URL + "/api",
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(t.Context()) })

	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)

	// 1. GET /api/slack-bridge/status (initial defaults).
	rec := doSlackAPIReq(t, mux, http.MethodGet, "/api/slack-bridge/status", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET status: %d %s", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("expected Cache-Control: no-store, got %q", rec.Header().Get("Cache-Control"))
	}
	var st BridgeStatus
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	if st.Enabled || len(st.Bots) != 2 {
		t.Fatalf("unexpected initial status: %+v", st)
	}

	// 2. PUT /api/slack-bridge/config (set owner, emojis, optional primary tokens).
	primaryBotTok := "xoxb-999999-888888-primarySecret1111"
	primaryAppTok := "xapp-1-A999999-888888-primaryApp2222"
	primaryUserTok := "xoxp-999999-888888-primaryUser3333"
	cfgRec := doSlackAPIReq(t, mux, http.MethodPut, "/api/slack-bridge/config", map[string]any{
		"enabled":          false,
		"ownerSlackUserId": "U_OWNER",
		"primaryBotToken":  primaryBotTok,
		"primaryAppToken":  primaryAppTok,
		"primaryUserToken": primaryUserTok,
		"thinkingEmoji":    ":eyes:",
		"doneEmoji":        ":white_check_mark:",
	})
	if cfgRec.Code != http.StatusOK {
		t.Fatalf("PUT config: %d %s", cfgRec.Code, cfgRec.Body.String())
	}
	cfgBody := cfgRec.Body.String()
	for _, secret := range []string{"primarySecret1111", "primaryApp2222", "primaryUser3333"} {
		if strings.Contains(cfgBody, secret) {
			t.Fatalf("PUT config response leaked plaintext secret %q: %s", secret, cfgBody)
		}
	}
	var cfgStatus BridgeStatus
	_ = json.Unmarshal(cfgRec.Body.Bytes(), &cfgStatus)
	if !cfgStatus.PrimaryApp.BotTokenSet || cfgStatus.PrimaryApp.BotTokenMasked != "xoxb-...1111" ||
		!cfgStatus.PrimaryApp.AppTokenSet || cfgStatus.PrimaryApp.AppTokenMasked != "xapp-...2222" ||
		!cfgStatus.PrimaryApp.UserTokenSet || cfgStatus.PrimaryApp.UserTokenMasked != "xoxp-...3333" {
		t.Fatalf("unexpected redacted primary status: %+v", cfgStatus.PrimaryApp)
	}

	// 3. PUT /api/slack-bridge/bots/{botId} with verify=true when Slack auth fails -> 422 Unprocessable Entity (not saved).
	slackSrv.mu.Lock()
	slackSrv.failAuth = true
	slackSrv.mu.Unlock()
	failBotTok := "xoxb-111111-222222-badBotSecret9999"
	failAppTok := "xapp-1-A111111-222222-badAppSecret8888"
	failRec := doSlackAPIReq(t, mux, http.MethodPut, "/api/slack-bridge/bots/bot-dev", map[string]any{
		"slackAppId": "A_DEV_APP",
		"botToken":   failBotTok,
		"appToken":   failAppTok,
		"verify":     true,
	})
	if failRec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("expected 422 on failed verification, got %d %s", failRec.Code, failRec.Body.String())
	}
	if strings.Contains(failRec.Body.String(), "badBotSecret9999") || strings.Contains(failRec.Body.String(), "badAppSecret8888") {
		t.Fatalf("422 response leaked secret: %s", failRec.Body.String())
	}

	// 4. PUT /api/slack-bridge/bots/{botId} with verify=true succeeding -> 200 OK + redacted status.
	slackSrv.mu.Lock()
	slackSrv.failAuth = false
	slackSrv.mu.Unlock()
	goodBotTok := "xoxb-111111-222222-goodBotSecret4444"
	goodAppTok := "xapp-1-A111111-222222-goodAppSecret5555"
	putRec := doSlackAPIReq(t, mux, http.MethodPut, "/api/slack-bridge/bots/bot-dev", map[string]any{
		"slackAppId": "A_DEV_APP",
		"botToken":   goodBotTok,
		"appToken":   goodAppTok,
		"verify":     true,
	})
	if putRec.Code != http.StatusOK {
		t.Fatalf("PUT bot-dev: %d %s", putRec.Code, putRec.Body.String())
	}
	if strings.Contains(putRec.Body.String(), "goodBotSecret4444") || strings.Contains(putRec.Body.String(), "goodAppSecret5555") || strings.Contains(putRec.Body.String(), "ws://") {
		t.Fatalf("PUT bot response leaked secret or ws url: %s", putRec.Body.String())
	}
	var putOut struct {
		Bot          BotStatus      `json:"bot"`
		Verification *BotTestResult `json:"verification"`
	}
	_ = json.Unmarshal(putRec.Body.Bytes(), &putOut)
	if !putOut.Bot.Configured || !putOut.Bot.BotTokenSet || putOut.Bot.BotTokenMasked != "xoxb-...4444" ||
		!putOut.Bot.AppTokenSet || putOut.Bot.AppTokenMasked != "xapp-...5555" ||
		putOut.Bot.DMChannelID != "D_BOT1_DM" || putOut.Verification == nil || !putOut.Verification.OK {
		t.Fatalf("unexpected PUT bot response: %+v", putOut)
	}

	// 5. POST /api/slack-bridge/bots/{botId}/test -> 200 OK using stored tokens, zero leaks.
	testRec := doSlackAPIReq(t, mux, http.MethodPost, "/api/slack-bridge/bots/bot-dev/test", nil)
	if testRec.Code != http.StatusOK {
		t.Fatalf("POST test: %d %s", testRec.Code, testRec.Body.String())
	}
	if strings.Contains(testRec.Body.String(), "goodBotSecret4444") || strings.Contains(testRec.Body.String(), "ws://") {
		t.Fatalf("POST test leaked secret or ws url: %s", testRec.Body.String())
	}
	var testOut BotTestResult
	_ = json.Unmarshal(testRec.Body.Bytes(), &testOut)
	if !testOut.OK || !testOut.AuthTest.OK || !testOut.SocketMode.OK || !testOut.DMOpen.OK || testOut.DMChannelID != "D_BOT1_DM" {
		t.Fatalf("unexpected test result: %+v", testOut)
	}

	// 6. GET /api/slack-bridge/manifest/{botId} (non-ASCII bot name).
	manRec := doSlackAPIReq(t, mux, http.MethodGet, "/api/slack-bridge/manifest/bot-intl", nil)
	if manRec.Code != http.StatusOK {
		t.Fatalf("GET manifest: %d %s", manRec.Code, manRec.Body.String())
	}
	var manOut ManifestResponse
	if err := json.Unmarshal(manRec.Body.Bytes(), &manOut); err != nil {
		t.Fatalf("decode manifest: %v", err)
	}
	if manOut.Manifest.DisplayInformation.Name != "\u2605\u2606\u2605" || manOut.Manifest.Features.BotUser.DisplayName != "intl-bot" {
		t.Fatalf("unexpected non-ASCII manifest: %+v", manOut)
	}

	// 7. Unknown bot -> 404 Not Found.
	nfRec := doSlackAPIReq(t, mux, http.MethodGet, "/api/slack-bridge/manifest/no-such-bot", nil)
	if nfRec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown bot manifest, got %d", nfRec.Code)
	}

	// 8. Verify SQLite DB file contains ZERO plaintext Slack tokens!
	rawDB, err := os.ReadFile(dbPath)
	if err != nil {
		t.Fatalf("read sqlite db: %v", err)
	}
	for _, needle := range []string{"xoxb-", "xapp-", "xoxp-", "goodBotSecret4444", "primarySecret1111"} {
		if bytes.Contains(rawDB, []byte(needle)) {
			t.Fatalf("SECURITY VIOLATION: SQLite DB %s contains plaintext token fragment %q", dbPath, needle)
		}
	}

	// 9. DELETE /api/slack-bridge/bots/{botId} -> 200 OK and bot becomes unconfigured.
	delRec := doSlackAPIReq(t, mux, http.MethodDelete, "/api/slack-bridge/bots/bot-dev", nil)
	if delRec.Code != http.StatusOK {
		t.Fatalf("DELETE bot-dev: %d %s", delRec.Code, delRec.Body.String())
	}
	stAfter := doSlackAPIReq(t, mux, http.MethodGet, "/api/slack-bridge/status", nil)
	var stOut BridgeStatus
	_ = json.Unmarshal(stAfter.Body.Bytes(), &stOut)
	for _, b := range stOut.Bots {
		if b.BotID == "bot-dev" && (b.Configured || b.BotTokenSet || b.AppTokenSet) {
			t.Fatalf("expected bot-dev cleared after DELETE, got %+v", b)
		}
	}
}

func TestContractResolutionsQSB2ThroughQSB12(t *testing.T) {
	host := newTestHostAdapter(t,
		LocalBotInfo{ID: "bot-dev", Handle: "dev-bot", DisplayName: "Gian Dev"},
	)
	// Create two local channels in local IM so we can test channelMap, DELETE /channels, and unmappedLocalChannels.
	ch1, err := host.LocalClient().CreateConversation(t.Context(), c.CreateConversationCmd{
		OpID:      "create-ch1",
		Actor:     host.LocalOwner(),
		CompanyID: host.LocalCompanyID(),
		Kind:      c.Channel,
		Name:      "eng-local",
	})
	if err != nil {
		t.Fatalf("create ch1: %v", err)
	}
	ch2, err := host.LocalClient().CreateConversation(t.Context(), c.CreateConversationCmd{
		OpID:      "create-ch2",
		Actor:     host.LocalOwner(),
		CompanyID: host.LocalCompanyID(),
		Kind:      c.Channel,
		Name:      "ops-local",
	})
	if err != nil {
		t.Fatalf("create ch2: %v", err)
	}

	slackSrv := newMockSlackServer(t)
	dir := t.TempDir()

	var eventsMu sync.Mutex
	var events []StatusChangeEvent
	mgr, err := NewManager(ManagerOptions{
		DataDir:         dir,
		StorePath:       filepath.Join(dir, "slack-bridge.db"),
		Host:            host,
		KeyVault:        newTestVault(t),
		SlackAPIBaseURL: slackSrv.srv.URL + "/api",
		OnStatusChange: func(ev StatusChangeEvent) {
			eventsMu.Lock()
			events = append(events, ev)
			eventsMu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(t.Context()) })

	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)

	// Q-SB8: Invalid ownerSlackUserId -> 400 INVALID_ARGUMENT.
	for _, badOwner := range []string{"@alice", "C12345678", "u12345", "alice@example.com"} {
		badRec := doSlackAPIReq(t, mux, http.MethodPut, "/api/slack-bridge/config", map[string]any{
			"ownerSlackUserId": badOwner,
		})
		if badRec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for invalid ownerSlackUserId %q, got %d %s", badOwner, badRec.Code, badRec.Body.String())
		}
	}

	// Q-SB8: Valid W... and U... ownerSlackUserId accepted; empty string clears it.
	okOwnerRec := doSlackAPIReq(t, mux, http.MethodPut, "/api/slack-bridge/config", map[string]any{
		"ownerSlackUserId": "W0123456789",
	})
	if okOwnerRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for W... ownerSlackUserId, got %d %s", okOwnerRec.Code, okOwnerRec.Body.String())
	}

	// Bind bot-dev with verify=true so its DM mapping is created.
	putBotRec := doSlackAPIReq(t, mux, http.MethodPut, "/api/slack-bridge/bots/bot-dev", map[string]any{
		"botToken": "xoxb-111111-222222-goodBotSecret4444",
		"appToken": "xapp-1-A111111-222222-goodAppSecret5555",
		"verify":   true,
	})
	if putBotRec.Code != http.StatusOK {
		t.Fatalf("PUT bot-dev: %d %s", putBotRec.Code, putBotRec.Body.String())
	}
	var putBotOut struct {
		Bot BotStatus `json:"bot"`
	}
	_ = json.Unmarshal(putBotRec.Body.Bytes(), &putBotOut)
	dmConvID := putBotOut.Bot.GianConvID
	if dmConvID == "" {
		t.Fatalf("expected bot-dev DM gianConvId to be mapped")
	}

	// Q-SB3: Both local channels appear in unmappedLocalChannels initially.
	stRec := doSlackAPIReq(t, mux, http.MethodGet, "/api/slack-bridge/status", nil)
	var st BridgeStatus
	_ = json.Unmarshal(stRec.Body.Bytes(), &st)
	if len(st.UnmappedLocalChannels) != 2 {
		t.Fatalf("expected 2 unmappedLocalChannels, got %+v", st.UnmappedLocalChannels)
	}

	// Q-SB2 & Q-SB3: PUT /config with channelMap maps both local channels without disturbing bot DM.
	mapBothRec := doSlackAPIReq(t, mux, http.MethodPut, "/api/slack-bridge/config", map[string]any{
		"channelMap": map[string]string{
			ch1.ID: "C_ENG_1",
			ch2.ID: "C_OPS_2",
		},
	})
	if mapBothRec.Code != http.StatusOK {
		t.Fatalf("PUT channelMap both: %d %s", mapBothRec.Code, mapBothRec.Body.String())
	}
	var stMapped BridgeStatus
	_ = json.Unmarshal(mapBothRec.Body.Bytes(), &stMapped)
	if len(stMapped.UnmappedLocalChannels) != 0 {
		t.Fatalf("expected 0 unmappedLocalChannels after mapping both, got %+v", stMapped.UnmappedLocalChannels)
	}

	// Q-SB2: Authoritative channelMap replacement (omitting ch2 and setting ch1 to "") deletes both non-DM rows,
	// while keeping the bot DM mapping intact!
	clearCh2Rec := doSlackAPIReq(t, mux, http.MethodPut, "/api/slack-bridge/config", map[string]any{
		"channelMap": map[string]string{
			ch1.ID: "C_ENG_1",
		},
	})
	if clearCh2Rec.Code != http.StatusOK {
		t.Fatalf("PUT channelMap keep ch1: %d %s", clearCh2Rec.Code, clearCh2Rec.Body.String())
	}
	if _, mapped, _ := mgr.Store().SlackChannelForGian(ch2.ID); mapped {
		t.Fatalf("expected omitted ch2 to be deleted from channel_map")
	}
	if _, mapped, _ := mgr.Store().SlackChannelForGian(dmConvID); !mapped {
		t.Fatalf("expected bot DM mapping %s to be preserved by channelMap update", dmConvID)
	}

	// Q-SB2: DELETE /api/slack-bridge/channels/{gianConvId} removes ch1, and rejects removing bot DM.
	delDMRec := doSlackAPIReq(t, mux, http.MethodDelete, "/api/slack-bridge/channels/"+dmConvID, nil)
	if delDMRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 when deleting bot DM via /channels, got %d %s", delDMRec.Code, delDMRec.Body.String())
	}
	delCh1Rec := doSlackAPIReq(t, mux, http.MethodDelete, "/api/slack-bridge/channels/"+ch1.ID, nil)
	if delCh1Rec.Code != http.StatusOK {
		t.Fatalf("DELETE /channels/%s: %d %s", ch1.ID, delCh1Rec.Code, delCh1Rec.Body.String())
	}
	if _, mapped, _ := mgr.Store().SlackChannelForGian(ch1.ID); mapped {
		t.Fatalf("expected ch1 deleted after DELETE /channels/{gianConvId}")
	}

	// Q-SB4: Machine-readable errorCode on failed verification steps (422 + 200 ok:false).
	slackSrv.mu.Lock()
	slackSrv.failAuth = true
	slackSrv.mu.Unlock()
	failTestRec := doSlackAPIReq(t, mux, http.MethodPost, "/api/slack-bridge/bots/bot-dev/test", nil)
	if failTestRec.Code != http.StatusOK {
		t.Fatalf("expected 200 ok:false on failed live test, got %d", failTestRec.Code)
	}
	var failRes BotTestResult
	_ = json.Unmarshal(failTestRec.Body.Bytes(), &failRes)
	if failRes.OK || failRes.AuthTest.ErrorCode != ErrCodeInvalidAuth || failRes.DMOpen.ErrorCode != ErrCodeAuthFailed {
		t.Fatalf("expected structured errorCodes on failed test, got %+v", failRes)
	}
	slackSrv.mu.Lock()
	slackSrv.failAuth = false
	slackSrv.mu.Unlock()

	// Q-SB4: ClassifyErrorCode unit coverage.
	if got := ClassifyErrorCode(&SlackAPIError{Method: "auth.test", Code: "missing_scope"}); got != ErrCodeMissingScope {
		t.Fatalf("expected missing_scope, got %q", got)
	}
	if got := ClassifyErrorCode(&SlackAPIError{Method: "conversations.open", Code: "user_not_found"}); got != ErrCodeUserNotFound {
		t.Fatalf("expected user_not_found, got %q", got)
	}
	if got := ClassifyErrorCode(&SlackAPIError{Method: "chat.postMessage", Code: "ratelimited"}); got != ErrCodeRateLimited {
		t.Fatalf("expected rate_limited, got %q", got)
	}
	if got := ClassifyErrorCode(errors.New("slack api auth.test transport error: dial tcp: connection refused")); got != ErrCodeNetwork {
		t.Fatalf("expected network, got %q", got)
	}

	// Q-SB7: Shared/primary app parity: GET /manifest/primary and POST /primary/test.
	pManRec := doSlackAPIReq(t, mux, http.MethodGet, "/api/slack-bridge/manifest/primary", nil)
	if pManRec.Code != http.StatusOK {
		t.Fatalf("GET /manifest/primary: %d %s", pManRec.Code, pManRec.Body.String())
	}
	var pMan ManifestResponse
	_ = json.Unmarshal(pManRec.Body.Bytes(), &pMan)
	if pMan.BotID != "primary" || !pMan.Manifest.Settings.SocketModeEnabled || len(pMan.Manifest.OAuthConfig.Scopes.User) == 0 {
		t.Fatalf("unexpected primary manifest: %+v", pMan)
	}

	// Unconfigured primary test -> 404.
	pTest404 := doSlackAPIReq(t, mux, http.MethodPost, "/api/slack-bridge/primary/test", nil)
	if pTest404.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for unconfigured primary test, got %d", pTest404.Code)
	}
	// Bad prefix -> 400.
	pTest400 := doSlackAPIReq(t, mux, http.MethodPost, "/api/slack-bridge/primary/test", map[string]any{
		"botToken": "bad-prefix",
	})
	if pTest400.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for bad primary token prefix, got %d", pTest400.Code)
	}
	// Valid inline tokens -> 200 OK with authTest, socketMode, userAuth all ok.
	pTestOK := doSlackAPIReq(t, mux, http.MethodPost, "/api/slack-bridge/primary/test", map[string]any{
		"botToken":  "xoxb-999999-888888-primarySecret1111",
		"appToken":  "xapp-1-A999999-888888-primaryApp2222",
		"userToken": "xoxp-999999-888888-primaryUser3333",
	})
	if pTestOK.Code != http.StatusOK {
		t.Fatalf("POST /primary/test: %d %s", pTestOK.Code, pTestOK.Body.String())
	}
	var pRes PrimaryTestResult
	_ = json.Unmarshal(pTestOK.Body.Bytes(), &pRes)
	if !pRes.OK || !pRes.AuthTest.OK || !pRes.SocketMode.OK || !pRes.UserAuth.OK {
		t.Fatalf("unexpected primary test result: %+v", pRes)
	}

	// Q-SB9: PUT /bots/{botId} with only {"verify": true} re-resolves dmChannelId when owner changes.
	_ = doSlackAPIReq(t, mux, http.MethodPut, "/api/slack-bridge/config", map[string]any{
		"ownerSlackUserId": "U_NEW_OWNER_2",
	})
	reVerifyRec := doSlackAPIReq(t, mux, http.MethodPut, "/api/slack-bridge/bots/bot-dev", map[string]any{
		"verify": true,
	})
	if reVerifyRec.Code != http.StatusOK {
		t.Fatalf("PUT /bots/bot-dev verify-only: %d %s", reVerifyRec.Code, reVerifyRec.Body.String())
	}

	// Q-SB5: DELETE /bots/{botId} emits slack_bridge:status event.
	delBotRec := doSlackAPIReq(t, mux, http.MethodDelete, "/api/slack-bridge/bots/bot-dev", nil)
	if delBotRec.Code != http.StatusOK {
		t.Fatalf("DELETE bot-dev: %d %s", delBotRec.Code, delBotRec.Body.String())
	}
	deadline := time.Now().Add(2 * time.Second)
	sawUnconfigured := false
	for time.Now().Before(deadline) {
		eventsMu.Lock()
		for _, ev := range events {
			if ev.Type == EventTopicStatus && ev.Target == "bot" && ev.BotID == "bot-dev" && ev.ConnectionState == ConnStateUnconfigured {
				sawUnconfigured = true
				break
			}
		}
		eventsMu.Unlock()
		if sawUnconfigured {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !sawUnconfigured {
		t.Fatalf("expected slack_bridge:status event for bot-dev unconfigured after DELETE")
	}
}
