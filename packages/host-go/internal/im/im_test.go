package im_test

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

func openTestSQLite(t *testing.T) *sqlite.DB {
	t.Helper()
	dbPath := filepath.Join(t.TempDir(), "gian-im-test.db")
	db, err := sqlite.Open(context.Background(), sqlite.Options{
		Path:        dbPath,
		DefaultHost: "127.0.0.1",
		DefaultPort: 8990,
	})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

type stubBotWake struct {
	mu      sync.Mutex
	calls   []im.BotWakeRequest
	failErr error
	phase   im.ReceiptPhase
}

func (s *stubBotWake) WakeBot(_ context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls = append(s.calls, req)
	if s.failErr != nil {
		return im.BotWakeResult{}, s.failErr
	}
	p := s.phase
	if p == "" {
		p = im.PhaseWorking
	}
	return im.BotWakeResult{
		Phase:        &p,
		StatusDetail: "running tests",
	}, nil
}

func (s *stubBotWake) count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.calls)
}

func TestEd25519CanonicalSigningAndVerification(t *testing.T) {
	pair, err := im.GenerateIdentityKeyPair()
	if err != nil {
		t.Fatalf("GenerateIdentityKeyPair: %v", err)
	}
	pubStr := pair.PublicKeyBase64URL()
	if len(pubStr) != 43 {
		t.Fatalf("expected 43-char base64url public key, got %d", len(pubStr))
	}
	decodedPub, err := im.DecodePublicKey(pubStr)
	if err != nil || !bytes.Equal(decodedPub, pair.PublicKey) {
		t.Fatalf("DecodePublicKey roundtrip failed: err=%v", err)
	}

	// Cross-verify exact canonical string matching RichToyo/Gian-IM/server/internal/auth/auth.go.
	body := []byte(`{"body":"hello company"}`)
	ts := "1765618800"
	nonce := "0123456789abcdef012345"
	req, err := http.NewRequest(http.MethodPost, "http://127.0.0.1:8080/v1/conversations/conv_1/messages?foo=bar", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	if err := im.SignRequestWithParams(req, "dev_01JTEST", pair.PrivateKey, body, ts, nonce); err != nil {
		t.Fatalf("SignRequestWithParams: %v", err)
	}

	expectedCanonical := strings.Join([]string{
		"gian-im-v1",
		"POST",
		"/v1/conversations/conv_1/messages?foo=bar",
		ts,
		nonce,
		im.BodySHA256Hex(body),
	}, "\n")
	if got := im.BuildCanonicalString(req.Method, req.URL.RequestURI(), ts, nonce, im.BodySHA256Hex(body)); got != expectedCanonical {
		t.Fatalf("canonical mismatch:\ngot:  %q\nwant: %q", got, expectedCanonical)
	}
	expectedSig := base64.RawURLEncoding.EncodeToString(ed25519.Sign(pair.PrivateKey, []byte(expectedCanonical)))
	if gotSig := req.Header.Get(im.HeaderSignature); gotSig != expectedSig || len(gotSig) != 86 {
		t.Fatalf("signature mismatch: got=%q len=%d want=%q", gotSig, len(gotSig), expectedSig)
	}

	// Verify signature passes within +-60s skew window.
	atTime := time.Unix(1765618800+30, 0).UTC()
	devID, gotNonce, err := im.VerifyRequestSignature(req, pair.PublicKey, body, atTime)
	if err != nil {
		t.Fatalf("VerifyRequestSignature failed: %v", err)
	}
	if devID != "dev_01JTEST" || gotNonce != nonce {
		t.Fatalf("unexpected verified principal: dev=%q nonce=%q", devID, gotNonce)
	}

	// Verify >60s skew returns AUTH_TIMESTAMP_SKEW.
	_, _, skewErr := im.VerifyRequestSignature(req, pair.PublicKey, body, time.Unix(1765618800+61, 0).UTC())
	se, ok := im.AsServerError(skewErr)
	if !ok || se.Code != im.CodeAuthTimestampSkew {
		t.Fatalf("expected AUTH_TIMESTAMP_SKEW, got %v", skewErr)
	}

	// Verify tampered body fails signature check.
	_, _, tamperErr := im.VerifyRequestSignature(req, pair.PublicKey, []byte(`{"body":"tampered"}`), atTime)
	se, ok = im.AsServerError(tamperErr)
	if !ok || se.Code != im.CodeAuthInvalidSignature {
		t.Fatalf("expected AUTH_INVALID_SIGNATURE on tampered body, got %v", tamperErr)
	}

	// Verify empty body uses canonical EmptyBodySHA256.
	if got := im.BodySHA256Hex(nil); got != im.EmptyBodySHA256 {
		t.Fatalf("empty body hash mismatch: %s", got)
	}
}

func TestKeyStorePermissionsAndRedaction(t *testing.T) {
	pair, err := im.GenerateIdentityKeyPair()
	if err != nil {
		t.Fatalf("GenerateIdentityKeyPair: %v", err)
	}

	// Verify private key NEVER leaks in String(), slog, or MarshalJSON().
	seedHex := base64.RawURLEncoding.EncodeToString(pair.PrivateKey.Seed())
	if strings.Contains(pair.String(), seedHex) {
		t.Fatalf("IdentityKeyPair.String leaked private key")
	}
	rawJSON, err := json.Marshal(pair)
	if err != nil {
		t.Fatalf("json.Marshal(pair): %v", err)
	}
	if strings.Contains(string(rawJSON), seedHex) || !strings.Contains(string(rawJSON), pair.PublicKeyBase64URL()) {
		t.Fatalf("MarshalJSON leaked secret or missed public key: %s", string(rawJSON))
	}
	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, nil))
	logger.Info("keypair check", "kp", pair)
	if strings.Contains(logBuf.String(), seedHex) || !strings.Contains(logBuf.String(), "[REDACTED]") {
		t.Fatalf("slog output leaked secret: %s", logBuf.String())
	}

	// Verify FileKeyStore 0600 permissions, load roundtrip, and delete using an isolated
	// AEAD KeyVault (R2-15: stock tests MUST NEVER invoke real macOS Keychain).
	keyPath := filepath.Join(t.TempDir(), "secrets", "device-key.json")
	master := make([]byte, 32)
	for i := range master {
		master[i] = byte(i + 1)
	}
	vault, err := im.NewAEADKeyVault(master)
	if err != nil {
		t.Fatalf("NewAEADKeyVault: %v", err)
	}
	ks := im.NewFileKeyStoreWithOptions(im.FileKeyStoreOptions{
		Path:  keyPath,
		Vault: vault,
	})
	if _, err := ks.Load(); err != im.ErrKeyNotFound {
		t.Fatalf("expected ErrKeyNotFound before save, got %v", err)
	}
	if err := ks.Save(pair); err != nil {
		t.Fatalf("Save: %v", err)
	}
	info, err := os.Stat(keyPath)
	if err != nil {
		t.Fatalf("Stat: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("expected key file mode 0600, got %o", perm)
	}
	loaded, err := ks.Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if !bytes.Equal(loaded.PublicKey, pair.PublicKey) || !bytes.Equal(loaded.PrivateKey, pair.PrivateKey) {
		t.Fatalf("loaded keypair mismatch")
	}
	if err := ks.Delete(); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if _, err := ks.Load(); err != im.ErrKeyNotFound {
		t.Fatalf("expected ErrKeyNotFound after delete, got %v", err)
	}
}

func TestAll27ServerErrorCodesMapping(t *testing.T) {
	if len(im.AllServerErrorCodes) != 27 {
		t.Fatalf("expected exactly 27 Gian-IM v0.1 error codes, got %d", len(im.AllServerErrorCodes))
	}
	for code, status := range im.AllServerErrorCodes {
		if code.HTTPStatus() != status {
			t.Fatalf("code %s HTTPStatus mismatch: got %d want %d", code, code.HTTPStatus(), status)
		}
		he := im.MapServerErrorToHostError(&im.ServerError{Status: status, Code: code, Message: "err"})
		if he == nil || he.Code == "" {
			t.Fatalf("MapServerErrorToHostError returned empty for %s", code)
		}
	}
	if !im.CodeAuthDeviceRevoked.IsAuthTerminal() || !im.CodeAuthMemberOffboarded.IsAuthTerminal() {
		t.Fatalf("expected revoked/offboarded to be auth terminal")
	}
	if !im.CodeServiceUnavailable.IsRetryable() || im.CodeInvalidArgument.IsRetryable() {
		t.Fatalf("unexpected retryable classification")
	}
}

func TestUnifiedLocalIMHTTPAndFeatures(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)

	// Verify EnsureSchema is idempotent on top of M1's 0001_init.sql.
	if err := im.EnsureSchema(ctx, db.Writer()); err != nil {
		t.Fatalf("first EnsureSchema: %v", err)
	}
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	b := bus.New()
	defer b.Close()
	wake := &stubBotWake{phase: im.PhaseWorking}
	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:   store,
		Bus:     b,
		BotWake: wake,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	// Seed a local bot and a teammate member.
	devBot, err := svc.RegisterLocalBot(ctx, "dev-bot", "devbot", "Dev Bot")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	if err := store.UpsertMember(ctx, im.Member{
		ID:          "mem_priya",
		Kind:        im.MemberKindHuman,
		Status:      im.MemberStatusActive,
		Handle:      "priya",
		DisplayName: "Priya",
		IsLocal:     true,
	}); err != nil {
		t.Fatalf("UpsertMember priya: %v", err)
	}
	// Create an unjoined channel for browseChannels testing.
	unjoinedName := "announcements"
	if err := store.UpsertConversation(ctx, im.Conversation{
		ID:        "conv_unjoined",
		Kind:      im.ConversationKindChannel,
		Name:      &unjoinedName,
		MemberIDs: []string{"mem_priya"},
		CreatedAt: im.FormatTimestamp(time.Now()),
	}, "mem_priya"); err != nil {
		t.Fatalf("UpsertConversation unjoined: %v", err)
	}

	mux := http.NewServeMux()
	ts := httptest.NewUnstartedServer(mux)
	ts.Start()
	defer ts.Close()
	svc.RegisterRoutesWithOptions(mux, im.HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: ts.URL,
	})

	doJSON := func(method, path string, body any, wantStatus int) map[string]any {
		t.Helper()
		var reader *bytes.Reader
		if body != nil {
			raw, _ := json.Marshal(body)
			reader = bytes.NewReader(raw)
		} else {
			reader = bytes.NewReader(nil)
		}
		req, err := http.NewRequest(method, ts.URL+path, reader)
		if err != nil {
			t.Fatalf("NewRequest %s %s: %v", method, path, err)
		}
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("Do %s %s: %v", method, path, err)
		}
		defer resp.Body.Close()
		if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
			t.Fatalf("%s %s missing Cache-Control: no-store, got %q", method, path, cc)
		}
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		if resp.StatusCode != wantStatus {
			t.Fatalf("%s %s status=%d want=%d body=%v", method, path, resp.StatusCode, wantStatus, out)
		}
		return out
	}

	// 1. Status is unenrolled (strict 3-arm union).
	st := doJSON(http.MethodGet, "/api/im/status", nil, http.StatusOK)
	if st["state"] != "unenrolled" {
		t.Fatalf("expected state=unenrolled, got %v", st)
	}

	// 2. Members directory.
	mems := doJSON(http.MethodGet, "/api/im/members", nil, http.StatusOK)
	if len(mems["members"].([]any)) < 3 {
		t.Fatalf("expected >= 3 members, got %v", mems)
	}

	// 3. Create channel, browse unjoined channel, join it, update topic, add/remove member.
	created := doJSON(http.MethodPost, "/api/im/conversations", map[string]any{
		"name":       "release",
		"topic":      "v0.8 release coordination",
		"member_ids": []string{devBot.ID},
	}, http.StatusCreated)
	convID := created["conversation"].(map[string]any)["id"].(string)

	browsed := doJSON(http.MethodGet, "/api/im/channels/browse", nil, http.StatusOK)
	if len(browsed["channels"].([]any)) != 1 {
		t.Fatalf("expected 1 browseable channel, got %v", browsed)
	}
	doJSON(http.MethodPost, "/api/im/conversations/conv_unjoined/join", map[string]any{}, http.StatusOK)

	doJSON(http.MethodPatch, "/api/im/conversations/"+convID, map[string]any{
		"topic": "v0.8 release ready",
	}, http.StatusOK)
	doJSON(http.MethodPost, "/api/im/conversations/"+convID+"/members", map[string]any{
		"member_ids": []string{"mem_priya"},
	}, http.StatusOK)
	doJSON(http.MethodDelete, "/api/im/conversations/"+convID+"/members/mem_priya", nil, http.StatusOK)

	// 4. Open DM with Dev Bot (idempotent).
	dm1 := doJSON(http.MethodPost, "/api/im/dm", map[string]any{"member_id": devBot.ID}, http.StatusOK)
	dmID := dm1["conversation"].(map[string]any)["id"].(string)
	dm2 := doJSON(http.MethodPost, "/api/im/dm", map[string]any{"member_id": devBot.ID}, http.StatusOK)
	if dm2["conversation"].(map[string]any)["id"].(string) != dmID {
		t.Fatalf("expected idempotent DM open")
	}

	// 5. Send message mentioning Dev Bot -> triggers BotWakeDriver + PR #25 receipt + Working Bar!
	sent := doJSON(http.MethodPost, "/api/im/conversations/"+convID+"/messages", map[string]any{
		"body":          "@devbot please verify the release artifacts",
		"mentions":      []string{devBot.ID},
		"client_msg_id": "cmsg-release-1",
	}, http.StatusCreated)
	rootMsgID := sent["message"].(map[string]any)["id"].(string)
	if wake.count() != 1 {
		t.Fatalf("expected BotWakeDriver called once, got %d", wake.count())
	}

	// Verify receipts and working bar.
	rcpts := doJSON(http.MethodGet, "/api/im/conversations/"+convID+"/receipts", nil, http.StatusOK)
	rList := rcpts["receipts"].([]any)
	if len(rList) != 1 || rList[0].(map[string]any)["phase"] != "working" {
		t.Fatalf("expected working receipt chip, got %v", rcpts)
	}
	wb := doJSON(http.MethodGet, "/api/im/working?conversation_id="+convID, nil, http.StatusOK)
	if len(wb["items"].([]any)) != 1 {
		t.Fatalf("expected 1 active working bar chip, got %v", wb)
	}

	// Transition receipt to offline -> retry via HTTP!
	off := im.DispatchOffline
	_, _ = svc.UpdateReceipt(ctx, convID, im.Receipt{
		MessageID:   rootMsgID,
		BotMemberID: devBot.ID,
		Dispatch:    &off,
	}, "offline")
	retried := doJSON(http.MethodPost, fmt.Sprintf("/api/im/conversations/%s/messages/%s/receipts/%s/retry", convID, rootMsgID, devBot.ID), map[string]any{}, http.StatusOK)
	if retried["receipts"].([]any)[0].(map[string]any)["phase"] != "working" {
		t.Fatalf("expected retried receipt to transition to working, got %v", retried)
	}
	// Retrying a non-offline receipt must fail with 400 INVALID_ARGUMENT.
	doJSON(http.MethodPost, fmt.Sprintf("/api/im/conversations/%s/messages/%s/receipts/%s/retry", convID, rootMsgID, devBot.ID), map[string]any{}, http.StatusBadRequest)

	// Mark receipt done -> disappears from working bar.
	donePhase := im.PhaseDone
	_, _ = svc.UpdateReceipt(ctx, convID, im.Receipt{
		MessageID:   rootMsgID,
		BotMemberID: devBot.ID,
		Phase:       &donePhase,
	}, "")
	wbAfter := doJSON(http.MethodGet, "/api/im/working?conversation_id="+convID, nil, http.StatusOK)
	if len(wbAfter["items"].([]any)) != 0 {
		t.Fatalf("expected 0 active working bar chips after done, got %v", wbAfter)
	}

	// 6. Thread reply + also_send_to_channel + nested thread rejection.
	reply := doJSON(http.MethodPost, "/api/im/conversations/"+convID+"/messages", map[string]any{
		"body":                 "Artifacts look green",
		"root_id":              rootMsgID,
		"also_send_to_channel": true,
	}, http.StatusCreated)
	replyID := reply["message"].(map[string]any)["id"].(string)

	// Nested thread reply (reply to reply) MUST fail with 400 INVALID_ARGUMENT.
	doJSON(http.MethodPost, "/api/im/conversations/"+convID+"/messages", map[string]any{
		"body":    "Nested should fail",
		"root_id": replyID,
	}, http.StatusBadRequest)

	thread := doJSON(http.MethodGet, "/api/im/conversations/"+convID+"/threads/"+rootMsgID+"?limit=50", nil, http.StatusOK)
	if len(thread["messages"].([]any)) != 1 {
		t.Fatalf("expected 1 thread reply, got %v", thread)
	}

	// Top-level room should have 2 messages (original + also_send_to_channel mirror).
	msgs := doJSON(http.MethodGet, "/api/im/conversations/"+convID+"/messages?limit=50", nil, http.StatusOK)
	if len(msgs["messages"].([]any)) != 2 {
		t.Fatalf("expected 2 top-level messages, got %v", msgs)
	}

	// 7. Edit own message, reactions, pins, read cursor, mentions search.
	edited := doJSON(http.MethodPatch, "/api/im/conversations/"+convID+"/messages/"+rootMsgID, map[string]any{
		"body": "@devbot please verify release artifacts (updated)",
	}, http.StatusOK)
	if edited["message"].(map[string]any)["edited_at"] == nil {
		t.Fatalf("expected edited_at to be set")
	}

	reactOn := doJSON(http.MethodPost, "/api/im/conversations/"+convID+"/messages/"+rootMsgID+"/reactions", map[string]any{
		"emoji": "rocket",
		"on":    true,
	}, http.StatusOK)
	if len(reactOn["reactions"].([]any)) != 1 {
		t.Fatalf("expected 1 reaction, got %v", reactOn)
	}
	reactOff := doJSON(http.MethodPost, "/api/im/conversations/"+convID+"/messages/"+rootMsgID+"/reactions", map[string]any{
		"emoji": "rocket",
		"on":    false,
	}, http.StatusOK)
	if len(reactOff["reactions"].([]any)) != 0 {
		t.Fatalf("expected 0 reactions after toggle off, got %v", reactOff)
	}

	pins := doJSON(http.MethodPost, "/api/im/conversations/"+convID+"/messages/"+rootMsgID+"/pin", map[string]any{}, http.StatusOK)
	if len(pins["pins"].([]any)) != 1 {
		t.Fatalf("expected 1 pin, got %v", pins)
	}
	unpinned := doJSON(http.MethodDelete, "/api/im/conversations/"+convID+"/messages/"+rootMsgID+"/pin", nil, http.StatusOK)
	if len(unpinned["pins"].([]any)) != 0 {
		t.Fatalf("expected 0 pins after unpin, got %v", unpinned)
	}

	doJSON(http.MethodPost, "/api/im/conversations/"+convID+"/read", map[string]any{
		"last_read_message_id": rootMsgID,
	}, http.StatusOK)

	mentions := doJSON(http.MethodGet, "/api/im/mentions?q=dev&conversation_id="+convID, nil, http.StatusOK)
	cands := mentions["candidates"].([]any)
	if len(cands) != 1 || !cands[0].(map[string]any)["conversation_member"].(bool) {
		t.Fatalf("expected Dev Bot as conversation_member candidate, got %v", mentions)
	}

	// 8. PR #26 Later, Drafts, Merged Forward.
	laterSaved := doJSON(http.MethodPost, "/api/im/later", map[string]any{
		"conversation_id": convID,
		"message_id":      rootMsgID,
		"saved":           true,
	}, http.StatusOK)
	laterItems := laterSaved["items"].([]any)
	if len(laterItems) != 1 {
		t.Fatalf("expected 1 later item, got %v", laterSaved)
	}
	laterItemID := laterItems[0].(map[string]any)["id"].(string)
	laterDone := doJSON(http.MethodPost, "/api/im/later/"+laterItemID+"/done", map[string]any{"done": true}, http.StatusOK)
	if !laterDone["items"].([]any)[0].(map[string]any)["done"].(bool) {
		t.Fatalf("expected later item done=true")
	}

	draftSaved := doJSON(http.MethodPut, "/api/im/drafts", map[string]any{
		"conversation_id": convID,
		"root_id":         rootMsgID,
		"body":            "Draft thread reply",
	}, http.StatusOK)
	if len(draftSaved["drafts"].([]any)) != 1 || draftSaved["revision"] != float64(1) {
		t.Fatalf("expected 1 draft, got %v", draftSaved)
	}
	update := map[string]any{"conversation_id": convID, "root_id": rootMsgID, "body": "second", "expected_revision": 1}
	if saved := doJSON(http.MethodPut, "/api/im/drafts", update, http.StatusOK); saved["revision"] != float64(2) {
		t.Fatalf("second revision: %v", saved)
	}
	update["body"] = "stale"
	conflict := doJSON(http.MethodPut, "/api/im/drafts", update, http.StatusConflict)
	if conflict["revision"] != float64(2) || conflict["draft"].(map[string]any)["body"] != "second" {
		t.Fatalf("wrong conflict: %v", conflict)
	}
	listed := doJSON(http.MethodGet, "/api/im/drafts", nil, http.StatusOK)["drafts"].([]any)
	if listed[0].(map[string]any)["revision"] != float64(2) {
		t.Fatalf("list lost revision: %v", listed)
	}
	draftCleared := doJSON(http.MethodPut, "/api/im/drafts", map[string]any{
		"conversation_id": convID,
		"root_id":         rootMsgID,
		"body":            "   ",
	}, http.StatusOK)
	if len(draftCleared["drafts"].([]any)) != 0 || draftCleared["revision"] != float64(3) {
		t.Fatalf("expected empty draft body to discard draft, got %v", draftCleared)
	}

	fwd := doJSON(http.MethodPost, "/api/im/forward", map[string]any{
		"source_conversation_id":      convID,
		"message_ids":                 []string{rootMsgID, replyID},
		"destination_conversation_id": dmID,
		"note":                        "FYI release thread",
	}, http.StatusCreated)
	fwdCard := fwd["message"].(map[string]any)["forward"].(map[string]any)
	if fwdCard["source_title"] != "#release" || len(fwdCard["messages"].([]any)) != 2 {
		t.Fatalf("unexpected forward card: %v", fwdCard)
	}

	// 9. PR #22/#23 Home items (bot mentions owner -> appears in Home, mark done).
	_, err = svc.SendMessage(ctx, convID, im.SendInput{
		Body:     "@owner ready for signoff",
		Mentions: []string{svc.ActiveSelfMemberID()},
		AsBotID:  &devBot.ID,
	})
	if err != nil {
		t.Fatalf("SendMessage as bot: %v", err)
	}
	home := doJSON(http.MethodGet, "/api/im/home", nil, http.StatusOK)
	hItems := home["items"].([]any)
	if len(hItems) != 1 || hItems[0].(map[string]any)["kind"] != "mention" {
		t.Fatalf("expected 1 mention Home item, got %v", home)
	}
	homeID := hItems[0].(map[string]any)["id"].(string)
	homeDone := doJSON(http.MethodPost, "/api/im/home/"+homeID+"/done", map[string]any{"done": true}, http.StatusOK)
	if !homeDone["items"].([]any)[0].(map[string]any)["done"].(bool) {
		t.Fatalf("expected Home item done=true")
	}

	// 10. Strict input validation & security guards.
	doJSON(http.MethodGet, "/api/im/status?extra=1", nil, http.StatusBadRequest)
	doJSON(http.MethodGet, "/api/im/conversations?before_id=a&after_id=b", nil, http.StatusBadRequest)
	doJSON(http.MethodGet, "/api/im/conversations?limit=101", nil, http.StatusBadRequest)
	doJSON(http.MethodPost, "/api/im/conversations", map[string]any{"name": "bad", "unknown_field": 1}, http.StatusBadRequest)
	// Oversized /read body (>1024B) -> 413 INVALID_ARGUMENT.
	doJSON(http.MethodPost, "/api/im/conversations/"+convID+"/read", map[string]any{
		"last_read_message_id": strings.Repeat("a", 1200),
	}, http.StatusRequestEntityTooLarge)
}

func TestLoopbackOriginGuardAndRouteCollisionSafety(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	svc, err := im.NewService(ctx, im.ServiceOptions{Store: store})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	// Verify non-loopback bind host rejects with 403 IM_LOCAL_ONLY.
	nonLoopMux := http.NewServeMux()
	svc.RegisterRoutesWithOptions(nonLoopMux, im.HTTPOptions{BindHost: "0.0.0.0"})
	rec := httptest.NewRecorder()
	nonLoopMux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://0.0.0.0:8990/api/im/status", nil))
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "IM_LOCAL_ONLY") {
		t.Fatalf("expected 403 IM_LOCAL_ONLY, got %d %s", rec.Code, rec.Body.String())
	}

	// Verify Origin mismatch rejects with 403 IM_LOCAL_ONLY.
	origMux := http.NewServeMux()
	svc.RegisterRoutesWithOptions(origMux, im.HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: "http://127.0.0.1:8990",
	})
	badReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8990/api/im/status", nil)
	badReq.Header.Set("Origin", "http://evil.example")
	rec2 := httptest.NewRecorder()
	origMux.ServeHTTP(rec2, badReq)
	if rec2.Code != http.StatusForbidden || !strings.Contains(rec2.Body.String(), "IM_LOCAL_ONLY") {
		t.Fatalf("expected 403 IM_LOCAL_ONLY on bad origin, got %d %s", rec2.Code, rec2.Body.String())
	}

	// Route collision test: mount M1 core routes + M3 /api/im/{channelId}/translation/* + ALL im.RegisterRoutes on ONE ServeMux!
	combined := http.NewServeMux()
	combined.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	combined.HandleFunc("GET /api/im/{channelId}/translation/state", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"route":"m3-translation-state","channelId":"` + r.PathValue("channelId") + `"}`))
	})
	combined.HandleFunc("PATCH /api/im/{channelId}/translation/state", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	combined.HandleFunc("POST /api/im/{channelId}/translation/requests", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	combined.HandleFunc("DELETE /api/im/{channelId}/translation/requests/{requestId}", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	// Must NOT panic with ServeMux pattern conflicts!
	svc.RegisterRoutes(combined)

	// Verify both M3 translation route AND IM status route dispatch cleanly.
	recTrans := httptest.NewRecorder()
	combined.ServeHTTP(recTrans, httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8990/api/im/ch-42/translation/state", nil))
	if recTrans.Code != http.StatusOK || !strings.Contains(recTrans.Body.String(), "m3-translation-state") {
		t.Fatalf("M3 translation route broken: %d %s", recTrans.Code, recTrans.Body.String())
	}
	recIM := httptest.NewRecorder()
	combined.ServeHTTP(recIM, httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8990/api/im/status", nil))
	if recIM.Code != http.StatusOK || !strings.Contains(recIM.Body.String(), `"unenrolled"`) {
		t.Fatalf("IM status route broken: %d %s", recIM.Code, recIM.Body.String())
	}
}

func TestBotHopLoopGuard(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	wake := &stubBotWake{}
	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:     store,
		BotWake:   wake,
		BotHopCap: 2,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	botA, _ := svc.RegisterLocalBot(ctx, "bot-a", "bota", "Bot A")
	botB, _ := svc.RegisterLocalBot(ctx, "bot-b", "botb", "Bot B")
	conv, err := svc.CreateChannel(ctx, im.CreateChannelInput{
		Name:      "bots",
		MemberIDs: []string{botA.ID, botB.ID},
	})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}

	// Bot A -> Bot B (hop 1: wakes), Bot B -> Bot A (hop 2: wakes), Bot A -> Bot B (hop 3 > cap 2: blocked!).
	_, _ = svc.SendMessage(ctx, conv.ID, im.SendInput{Body: "ping 1", Mentions: []string{botB.ID}, AsBotID: &botA.ID})
	_, _ = svc.SendMessage(ctx, conv.ID, im.SendInput{Body: "pong 2", Mentions: []string{botA.ID}, AsBotID: &botB.ID})
	_, _ = svc.SendMessage(ctx, conv.ID, im.SendInput{Body: "ping 3", Mentions: []string{botB.ID}, AsBotID: &botA.ID})
	if wake.count() != 2 {
		t.Fatalf("expected bot hop cap=2 to allow 2 wakes and suppress 3rd, got %d", wake.count())
	}

	// Fresh human input resets the hop counter!
	_, _ = svc.SendMessage(ctx, conv.ID, im.SendInput{Body: "human reset"})
	_, _ = svc.SendMessage(ctx, conv.ID, im.SendInput{Body: "ping after reset", Mentions: []string{botB.ID}, AsBotID: &botA.ID})
	if wake.count() != 3 {
		t.Fatalf("expected human input to reset hop cap, got %d wakes", wake.count())
	}
}

func TestWSCommandsAndBroadcastOrdering(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	hub := ws.NewHub(ws.HubOptions{
		ValidateToken: func(token string, _ ws.ClientMode) (string, bool) {
			return "owner", token == "tok"
		},
	})
	defer func() {
		cctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = hub.Close(cctx)
	}()

	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store: store,
		WSHub: hub,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()
	svc.RegisterWSCommands(hub)

	conv, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "ws-room"})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}

	srv := httptest.NewServer(hub)
	defer srv.Close()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")

	// Connect full client + attention client.
	fullConn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial full: %v", err)
	}
	defer fullConn.Close()
	_ = fullConn.WriteJSON(map[string]any{"type": "auth", "token": "tok"})
	var authOK map[string]any
	if err := fullConn.ReadJSON(&authOK); err != nil || authOK["type"] != "auth_ok" {
		t.Fatalf("expected auth_ok, got %v %v", authOK, err)
	}

	attConn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial attention: %v", err)
	}
	defer attConn.Close()
	_ = attConn.WriteJSON(map[string]any{"type": "auth", "token": "tok", "client": "attention"})
	var attAuth, attBadge map[string]any
	_ = attConn.ReadJSON(&attAuth)
	_ = attConn.ReadJSON(&attBadge)

	// Send mutating im:send with request_id and verify im:message + im:changed arrive BEFORE operation:result!
	_ = fullConn.WriteJSON(map[string]any{
		"type":            "im:send",
		"request_id":      "req-1",
		"conversation_id": conv.ID,
		"body":            "hello over ws",
	})

	var rootID string
	var seenTypes []string
	_ = fullConn.SetReadDeadline(time.Now().Add(3 * time.Second))
	for {
		var frame map[string]any
		if err := fullConn.ReadJSON(&frame); err != nil {
			t.Fatalf("read full frame: %v (seen=%v)", err, seenTypes)
		}
		typ, _ := frame["type"].(string)
		seenTypes = append(seenTypes, typ)
		if typ == "im:message" {
			rootID = frame["message"].(map[string]any)["id"].(string)
		}
		if typ == "operation:result" {
			if okVal, _ := frame["ok"].(bool); !okVal {
				t.Fatalf("im:send operation:result not ok: %v", frame)
			}
			break
		}
	}
	if len(seenTypes) < 3 || seenTypes[len(seenTypes)-1] != "operation:result" {
		t.Fatalf("expected im:message & im:changed before operation:result, got %v", seenTypes)
	}

	reply, err := svc.SendMessage(ctx, conv.ID, im.SendInput{Body: "broadcast", RootID: &rootID, AlsoSendToChannel: true})
	if err != nil {
		t.Fatal(err)
	}
	for {
		var frame im.WSMessageEvent
		if err := fullConn.ReadJSON(&frame); err != nil {
			t.Fatal(err)
		}
		if frame.Type == "im:message" && frame.Message.RootID == nil {
			if frame.Message.BroadcastRootID != rootID || frame.Message.BroadcastReplyID != reply.Message.ID {
				t.Fatal("live mirror missing thread link")
			}
			break
		}
	}

	// Verify attention client did NOT receive any im:* frame.
	_ = attConn.SetReadDeadline(time.Now().Add(150 * time.Millisecond))
	var leak map[string]any
	if err := attConn.ReadJSON(&leak); err == nil {
		t.Fatalf("attention socket leaked non-attention frame: %v", leak)
	}
}

func TestBroadcastMigrationAndEcho(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	check(err)
	svc, err := im.NewService(ctx, im.ServiceOptions{Store: store})
	check(err)
	conv, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "legacy"})
	check(err)
	root, err := svc.SendMessage(ctx, conv.ID, im.SendInput{Body: "parent"})
	check(err)
	svc.Close()
	message := func(id, body, at string, parent *string) im.Message {
		return im.Message{ID: id, ClientMsgID: "client-" + id, ConversationID: conv.ID,
			SenderMemberID: root.Message.SenderMemberID, Body: body, CreatedAt: at, RootID: parent}
	}
	const before = "2026-12-16T09:00:00.999Z"
	const after = "2026-12-16T09:00:01.000Z"
	mirror := message("mirror", "unique", after, nil)
	ambiguous := message("ambiguous", "same", after, nil)
	_, err = store.CommitMessageBatch(ctx, im.MessageBatchCommit{
		Primary: message("reply", "unique", before, &root.Message.ID), Mirror: &mirror})
	check(err)
	_, err = store.CommitMessageBatch(ctx, im.MessageBatchCommit{
		Primary: message("first", "same", before, &root.Message.ID), Mirror: &ambiguous})
	check(err)
	_, err = store.InsertMessage(ctx, message("second", "same", before, &root.Message.ID))
	check(err)
	_, err = store.InsertMessage(ctx, message("ordinary", "unique", after, nil))
	check(err)
	_, err = db.Writer().ExecContext(ctx, "ALTER TABLE im_messages DROP COLUMN broadcast_root_id; ALTER TABLE im_messages DROP COLUMN broadcast_reply_id")
	check(err)
	for i := 0; i < 2; i++ {
		store, err = im.NewStore(ctx, db.Writer(), db.Reader())
		check(err)
		for _, id := range []string{"mirror", "ordinary", "ambiguous"} {
			msg, err := store.GetMessage(ctx, id)
			check(err)
			var wantRoot, wantReply string
			if id == "mirror" {
				wantRoot, wantReply = root.Message.ID, "reply"
			}
			if msg == nil || msg.RootID != nil || msg.BroadcastRootID != wantRoot || msg.BroadcastReplyID != wantReply {
				t.Fatalf("incorrect link for %s on open %d", id, i)
			}
		}
		if i == 0 {
			// Force ON CONFLICT(id) with an echo omitting both link fields.
			mirror.SyncState = im.SyncStateSynced
			_, err = store.CommitMessageBatch(ctx, im.MessageBatchCommit{
				Primary: message("echo", "echo", after, nil), Mirror: &mirror})
			check(err)
			got, err := store.GetMessage(ctx, mirror.ID)
			check(err)
			if got == nil || got.SyncState != im.SyncStateSynced || got.BroadcastRootID != root.Message.ID || got.BroadcastReplyID != "reply" {
				t.Fatal("sync echo did not preserve mirror links")
			}
		}
	}
}

func TestPaginationAndConcurrentRaceSafety(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	svc, err := im.NewService(ctx, im.ServiceOptions{Store: store})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	conv, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "paging"})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}

	var ids []string
	for i := 1; i <= 7; i++ {
		res, err := svc.SendMessage(ctx, conv.ID, im.SendInput{
			Body:        fmt.Sprintf("msg-%d", i),
			ClientMsgID: fmt.Sprintf("cmsg-pg-%d", i),
		})
		if err != nil {
			t.Fatalf("SendMessage %d: %v", i, err)
		}
		ids = append(ids, res.Message.ID)
		time.Sleep(2 * time.Millisecond)
	}

	// Default tail page limit=3 -> returns [msg-5, msg-6, msg-7], has_more=true.
	p1, err := svc.ListMessages(ctx, conv.ID, im.Page{Limit: 3})
	if err != nil || len(p1.Messages) != 3 || !p1.HasMore || p1.Messages[0].ID != ids[4] || p1.Messages[2].ID != ids[6] {
		t.Fatalf("unexpected tail page: %+v err=%v", p1, err)
	}

	// Page backward with before_id=ids[4], limit=3 -> [msg-2, msg-3, msg-4], has_more=true.
	p2, err := svc.ListMessages(ctx, conv.ID, im.Page{BeforeID: ids[4], Limit: 3})
	if err != nil || len(p2.Messages) != 3 || !p2.HasMore || p2.Messages[0].ID != ids[1] || p2.Messages[2].ID != ids[3] {
		t.Fatalf("unexpected before page: %+v err=%v", p2, err)
	}

	// Page forward with after_id=ids[1], limit=2 -> [msg-3, msg-4], has_more=true.
	p3, err := svc.ListMessages(ctx, conv.ID, im.Page{AfterID: ids[1], Limit: 2})
	if err != nil || len(p3.Messages) != 2 || !p3.HasMore || p3.Messages[0].ID != ids[2] || p3.Messages[1].ID != ids[3] {
		t.Fatalf("unexpected after page: %+v err=%v", p3, err)
	}

	// Concurrent writers + readers under -race (SQLite WAL write serialization check).
	var wg sync.WaitGroup
	for g := 0; g < 6; g++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for j := 0; j < 5; j++ {
				res, err := svc.SendMessage(ctx, conv.ID, im.SendInput{
					Body:        fmt.Sprintf("concurrent-%d-%d", worker, j),
					ClientMsgID: fmt.Sprintf("conc-%d-%d", worker, j),
				})
				if err != nil {
					t.Errorf("concurrent send %d-%d: %v", worker, j, err)
					return
				}
				_, _ = svc.ToggleReaction(ctx, conv.ID, res.Message.ID, "thumbsup", true)
				_, _ = svc.SaveDraft(ctx, conv.ID, nil, fmt.Sprintf("draft-%d-%d", worker, j))
				_, _ = svc.ListMessages(ctx, conv.ID, im.Page{Limit: 10})
			}
		}(g)
	}
	wg.Wait()
}
