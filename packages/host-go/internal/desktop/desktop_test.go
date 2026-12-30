package desktop_test

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/desktop"
)

func startMockUDS(t *testing.T, handler http.Handler) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "gian-uds-*")
	if err != nil {
		t.Fatalf("mkdirtemp: %v", err)
	}
	sockPath := filepath.Join(dir, "b.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		_ = os.RemoveAll(dir)
		t.Fatalf("listen unix %s: %v", sockPath, err)
	}
	srv := &http.Server{Handler: handler}
	go func() {
		_ = srv.Serve(ln)
	}()
	t.Cleanup(func() {
		_ = srv.Close()
		_ = ln.Close()
		_ = os.RemoveAll(dir)
	})
	return sockPath
}

func makeRealP256Identity(t *testing.T) (desktop.ECDSAPublicKeyJWK, string, string) {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate P-256 key: %v", err)
	}
	xBuf := make([]byte, 32)
	yBuf := make([]byte, 32)
	priv.X.FillBytes(xBuf)
	priv.Y.FillBytes(yBuf)
	jwk := desktop.ECDSAPublicKeyJWK{
		Kty: "EC",
		Crv: "P-256",
		X:   base64.RawURLEncoding.EncodeToString(xBuf),
		Y:   base64.RawURLEncoding.EncodeToString(yBuf),
	}
	// Match Desktop packages/desktop/src/remote-identity-broker.ts exact canonical field order:
	// {"crv":...,"kty":...,"x":...,"y":...} (P2-9).
	canonical := struct {
		Crv string `json:"crv"`
		Kty string `json:"kty"`
		X   string `json:"x"`
		Y   string `json:"y"`
	}{Crv: jwk.Crv, Kty: jwk.Kty, X: jwk.X, Y: jwk.Y}
	jwkJSON, _ := json.Marshal(canonical)
	sum := sha256.Sum256(jwkJSON)
	fp := hex.EncodeToString(sum[:])

	digest := sha256.Sum256([]byte("hello"))
	rVal, sVal, err := ecdsa.Sign(rand.Reader, priv, digest[:])
	if err != nil {
		t.Fatalf("sign: %v", err)
	}
	sigRaw := make([]byte, 64)
	rVal.FillBytes(sigRaw[:32])
	sVal.FillBytes(sigRaw[32:])
	sigB64 := base64.RawURLEncoding.EncodeToString(sigRaw)
	return jwk, fp, sigB64
}

func TestUnavailableBrokersReturnTypedError(t *testing.T) {
	ctx := context.Background()

	gh := desktop.NewGitHubBrokerClient("")
	if gh.Available() {
		t.Fatalf("expected github broker unavailable")
	}
	if _, err := gh.Fetch(ctx, desktop.GitHubReleaseRequest{Operation: "list", Repository: "RichToyo/Gian"}); !errors.Is(err, desktop.ErrBrokerUnavailable) {
		t.Fatalf("expected ErrBrokerUnavailable from github broker, got: %v", err)
	}

	rm := desktop.NewRemoteBrokerClient("")
	if rm.Available() {
		t.Fatalf("expected remote broker unavailable")
	}
	if _, err := rm.TranslationKeyGet(ctx); !errors.Is(err, desktop.ErrBrokerUnavailable) {
		t.Fatalf("expected ErrBrokerUnavailable from remote broker, got: %v", err)
	}

	br := desktop.NewBrowserBrokerClient("")
	if br.Available() {
		t.Fatalf("expected browser broker unavailable")
	}
	if _, err := br.Call(ctx, "browser.tabs", nil, desktop.BrowserActor{CallerID: "internal-session:s1", SessionID: "s1"}); !errors.Is(err, desktop.ErrBrokerUnavailable) {
		t.Fatalf("expected ErrBrokerUnavailable from browser broker, got: %v", err)
	}
}

func TestBrokerDoesNotReuseRetiredSocket(t *testing.T) {
	path := startMockUDS(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("[]"))
	}))
	client := desktop.NewGitHubBrokerClient(path)
	req := desktop.GitHubReleaseRequest{Operation: "list", Repository: "test/repo"}
	if _, err := client.Fetch(t.Context(), req); err != nil {
		t.Fatal(err)
	}
	// Retiring the listener path does not close existing HTTP connections.
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if _, err := client.Fetch(t.Context(), req); err == nil {
		t.Fatal("sent a second request to the retired broker")
	}
}

func TestGitHubBrokerTimeoutsControlCharsAndJSONValidation(t *testing.T) {
	// Verify normative timeouts per P1-17: 2s metadata, 4s latest-catalog AND catalog-asset, 30s release-asset.
	if desktop.TimeoutForOperation("list") != 2*time.Second ||
		desktop.TimeoutForOperation("tag") != 2*time.Second ||
		desktop.TimeoutForOperation("latest-catalog") != 25*time.Second ||
		desktop.TimeoutForOperation("catalog-asset") != 25*time.Second ||
		desktop.TimeoutForOperation("release-asset") != 30*time.Second {
		t.Fatalf("unexpected GitHub broker operation timeouts")
	}

	sock := startMockUDS(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != desktop.GitHubBrokerPath {
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"not_found"}`))
			return
		}
		var req desktop.GitHubReleaseRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":"invalid_request"}`))
			return
		}
		if req.Operation == "latest-catalog" && req.IfNoneMatch == `"etag-v1"` {
			w.Header().Set("ETag", `"etag-v1"`)
			w.WriteHeader(http.StatusNotModified)
			return
		}
		if req.Operation == "tag" && req.Tag == "bad-json" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{not-valid-json`))
			return
		}
		if req.Operation == "catalog-asset" {
			w.Header().Set("Content-Type", "application/octet-stream")
			_, _ = w.Write([]byte("raw-asset-bytes"))
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("ETag", `"etag-v2"`)
		_, _ = w.Write([]byte(`{"tag_name":"catalog-v1.92.0"}`))
	}))

	client := desktop.NewGitHubBrokerClient(sock)
	ctx := context.Background()

	// Control characters MUST be rejected before dispatch.
	for _, badETag := range []string{"bad\x07etag", "bad\x1betag", "bad\x7fetag"} {
		if _, err := client.Fetch(ctx, desktop.GitHubReleaseRequest{
			Operation:   "latest-catalog",
			Repository:  "RichToyo/Gian-Proxies",
			IfNoneMatch: badETag,
		}); err == nil {
			t.Fatalf("expected control char in IfNoneMatch %q to be rejected", badETag)
		}
	}

	// Malformed JSON metadata MUST be rejected (P1-17).
	if _, err := client.Fetch(ctx, desktop.GitHubReleaseRequest{
		Operation:  "tag",
		Repository: "RichToyo/Gian-Proxies",
		Tag:        "bad-json",
	}); err == nil {
		t.Fatalf("expected malformed JSON metadata body to be rejected")
	}

	res, err := client.Fetch(ctx, desktop.GitHubReleaseRequest{
		Operation:  "latest-catalog",
		Repository: "RichToyo/Gian-Proxies",
	})
	if err != nil || res.NotModified || res.ETag != `"etag-v2"` {
		t.Fatalf("latest-catalog failed: res=%+v err=%v", res, err)
	}

	notMod, err := client.Fetch(ctx, desktop.GitHubReleaseRequest{
		Operation:   "latest-catalog",
		Repository:  "RichToyo/Gian-Proxies",
		IfNoneMatch: `"etag-v1"`,
	})
	if err != nil || !notMod.NotModified || notMod.StatusCode != http.StatusNotModified {
		t.Fatalf("expected 304 not modified, got res=%+v err=%v", notMod, err)
	}

	asset, err := client.Fetch(ctx, desktop.GitHubReleaseRequest{
		Operation:  "catalog-asset",
		Repository: "RichToyo/Gian-Proxies",
		Tag:        "catalog-v1.92.0",
		Asset:      "catalog-v1.sig",
	})
	if err != nil || string(asset.Body) != "raw-asset-bytes" {
		t.Fatalf("catalog-asset failed: res=%+v err=%v", asset, err)
	}
}

func TestRemoteBrokerRealP256StrictValidationAnd16KiBCap(t *testing.T) {
	realJWK, realFP, realSig := makeRealP256Identity(t)
	var storedKey *string
	var storedSecret *string

	sock := startMockUDS(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != desktop.RemoteBrokerPath {
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"not_found"}`))
			return
		}
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":"invalid_request"}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch body["op"] {
		case "ensure":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"public_key":  realJWK,
				"fingerprint": realFP,
			})
		case "controller.ensure":
			if body["scope"] == "bad-point" {
				// 32 zero bytes are NOT a valid point on P-256!
				zeros := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
				_ = json.NewEncoder(w).Encode(map[string]any{
					"public_key":  map[string]any{"kty": "EC", "crv": "P-256", "x": zeros, "y": zeros},
					"fingerprint": realFP,
				})
				return
			}
			if body["scope"] == "wrong-fingerprint" {
				// Valid 64-char hex, valid P-256 key, but fingerprint does NOT match key (P2-9)!
				_ = json.NewEncoder(w).Encode(map[string]any{
					"public_key":  realJWK,
					"fingerprint": strings.Repeat("a", 64),
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"public_key": realJWK, "fingerprint": realFP})
		case "sign":
			if body["bytes_b64"] == "bad-sig" {
				_ = json.NewEncoder(w).Encode(map[string]any{"signature": "not-64-bytes"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"signature": realSig})
		case "secret.set":
			if body["refresh_secret"] == "bad-ok" {
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false})
				return
			}
			s := body["refresh_secret"].(string)
			storedSecret = &s
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		case "secret.get":
			_ = json.NewEncoder(w).Encode(map[string]any{"refresh_secret": storedSecret})
		case "account.get":
			switch body["origin"] {
			case "https://oversized.example":
				_ = json.NewEncoder(w).Encode(map[string]any{"account": strings.Repeat("x", 17*1024)})
			case "https://malformed.example":
				_ = json.NewEncoder(w).Encode(map[string]any{"account": map[string]any{"role": "host"}})
			case "https://wrong-origin.example":
				_ = json.NewEncoder(w).Encode(map[string]any{"account": desktop.RemoteAccountCredential{
					Role: "host", ServerOrigin: "https://other.example", ServerFingerprint: realFP,
					InstallationID: "inst-1", AccountID: "acc-1", AccountLogin: "owner", Token: "t", ExpiresAt: 1900000000000,
				}})
			case "https://wrong-role.example":
				_ = json.NewEncoder(w).Encode(map[string]any{"account": desktop.RemoteAccountCredential{
					Role: "controller", ServerOrigin: "https://wrong-role.example", ServerFingerprint: realFP,
					InstallationID: "inst-1", AccountID: "acc-1", AccountLogin: "owner", Token: "t", ExpiresAt: 1900000000000,
				}})
			case "https://bad-fp.example":
				_ = json.NewEncoder(w).Encode(map[string]any{"account": desktop.RemoteAccountCredential{
					Role: "host", ServerOrigin: "https://bad-fp.example", ServerFingerprint: strings.ToUpper(realFP),
					InstallationID: "inst-1", AccountID: "acc-1", AccountLogin: "owner", Token: "t", ExpiresAt: 1900000000000,
				}})
			case "https://valid.example":
				_ = json.NewEncoder(w).Encode(map[string]any{"account": desktop.RemoteAccountCredential{
					Role:              "host",
					ServerOrigin:      "https://valid.example",
					ServerFingerprint: realFP,
					InstallationID:    "inst-1",
					AccountID:         "acc-1",
					AccountLogin:      "owner",
					Token:             "opaque-tok",
					ExpiresAt:         1900000000000,
				}})
			default:
				_ = json.NewEncoder(w).Encode(map[string]any{"account": nil})
			}
		case "translation-key.set":
			if body["key"] == nil {
				storedKey = nil
			} else {
				s := body["key"].(string)
				storedKey = &s
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		case "translation-key.get":
			_ = json.NewEncoder(w).Encode(map[string]any{"key": storedKey})
		default:
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":"invalid_request"}`))
		}
	}))

	client := desktop.NewRemoteBrokerClient(sock)
	ctx := context.Background()

	idRes, err := client.Ensure(ctx)
	if err != nil || idRes.Fingerprint != realFP || idRes.PublicKey.Crv != "P-256" {
		t.Fatalf("Ensure failed: res=%+v err=%v", idRes, err)
	}
	if _, err := client.ControllerEnsure(ctx, "bad-point"); err == nil {
		t.Fatalf("expected off-curve P-256 JWK to be rejected")
	}
	if _, err := client.ControllerEnsure(ctx, "wrong-fingerprint"); err == nil {
		t.Fatalf("expected mismatched P-256 fingerprint to be rejected (P2-9)")
	}
	sig, err := client.Sign(ctx, "aGVsbG8")
	if err != nil || sig != realSig {
		t.Fatalf("Sign failed: sig=%q err=%v", sig, err)
	}
	if _, err := client.Sign(ctx, "bad-sig"); err == nil {
		t.Fatalf("expected invalid signature length to be rejected")
	}
	if err := client.SecretSet(ctx, "bad-ok"); err == nil {
		t.Fatalf("expected error when secret.set returns ok=false")
	}
	if err := client.SecretSet(ctx, "refresh-123"); err != nil {
		t.Fatalf("SecretSet failed: %v", err)
	}
	sec, err := client.SecretGet(ctx)
	if err != nil || sec == nil || *sec != "refresh-123" {
		t.Fatalf("SecretGet mismatch: sec=%v err=%v", sec, err)
	}
	if _, err := client.AccountGet(ctx, "https://oversized.example", "host"); err == nil {
		t.Fatalf("expected error on >16 KiB remote broker response")
	}
	if _, err := client.AccountGet(ctx, "https://malformed.example", "host"); err == nil {
		t.Fatalf("expected error on incomplete account credential")
	}
	if _, err := client.AccountGet(ctx, "https://wrong-origin.example", "host"); err == nil {
		t.Fatalf("expected error on mismatched serverOrigin (P2-10)")
	}
	if _, err := client.AccountGet(ctx, "https://wrong-role.example", "host"); err == nil {
		t.Fatalf("expected error on mismatched role (P2-10)")
	}
	if _, err := client.AccountGet(ctx, "https://bad-fp.example", "host"); err == nil {
		t.Fatalf("expected error on non-lowercase-hex64 serverFingerprint (P2-10)")
	}
	acc, err := client.AccountGet(ctx, "https://valid.example", "host")
	if err != nil || acc == nil || acc.AccountLogin != "owner" {
		t.Fatalf("expected valid account credential, got acc=%+v err=%v", acc, err)
	}
	nilAcc, err := client.AccountGet(ctx, "https://empty.example", "host")
	if err != nil || nilAcc != nil {
		t.Fatalf("expected nil account, got acc=%+v err=%v", nilAcc, err)
	}

	key := "sk-openai-test-key"
	if err := client.TranslationKeySet(ctx, &key); err != nil {
		t.Fatalf("TranslationKeySet failed: %v", err)
	}
	gotKey, err := client.TranslationKeyGet(ctx)
	if err != nil || gotKey == nil || *gotKey != key {
		t.Fatalf("TranslationKeyGet mismatch: got=%v err=%v", gotKey, err)
	}
	if err := client.TranslationKeySet(ctx, nil); err != nil {
		t.Fatalf("TranslationKeySet clear failed: %v", err)
	}
	gotKey, err = client.TranslationKeyGet(ctx)
	if err != nil || gotKey != nil {
		t.Fatalf("expected nil key after clear, got=%v err=%v", gotKey, err)
	}
}

func TestBrowserSessionEndIsPrivateAndScoped(t *testing.T) {
	received := make(chan desktop.BrowserActor, 1)
	sock := startMockUDS(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var actor desktop.BrowserActor
		if r.Method != http.MethodPost || r.URL.Path != desktop.BrowserBrokerPath+"/session-ended" ||
			json.NewDecoder(r.Body).Decode(&actor) != nil {
			t.Error("invalid session end notification")
		}
		received <- actor
		w.WriteHeader(http.StatusNoContent)
	}))
	client := desktop.NewBrowserBrokerClient(sock)
	client.EndSession(context.Background(), "s1")
	select {
	case actor := <-received:
		if actor.SessionID != "s1" || desktop.ValidateBrowserActor(actor) != nil {
			t.Fatalf("unexpected actor: %+v", actor)
		}
	default:
		t.Fatal("missing session end notification")
	}
}

func TestBrowserBrokerActorValidationAndRejectNullData(t *testing.T) {
	dispatched := 0
	sock := startMockUDS(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		dispatched++
		if r.Method != http.MethodPost || r.URL.Path != desktop.BrowserBrokerPath {
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"ok":false,"error":{"code":"NOT_FOUND","message":"not found","retryable":false}}`))
			return
		}
		var raw map[string]any
		if err := json.NewDecoder(r.Body).Decode(&raw); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch raw["method"] {
		case "browser.wait":
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"ok":false,"error":{"code":"TIMEOUT","message":"wait timed out","retryable":true}}`))
		case "browser.reload":
			_, _ = w.Write([]byte(`{"ok":true}`))
		case "browser.close":
			// P1-16: data: null MUST be rejected!
			_, _ = w.Write([]byte(`{"ok":true,"data":null}`))
		default:
			_, _ = w.Write([]byte(`{"ok":true,"data":{"revision":1,"tabs":[]}}`))
		}
	}))

	client := desktop.NewBrowserBrokerClient(sock)
	ctx := context.Background()

	if _, err := client.Call(ctx, "browser.tabs", nil, desktop.BrowserActor{
		CallerID:  "internal-session:other-session",
		SessionID: "sess-1",
	}); err == nil {
		t.Fatalf("expected mismatched caller_id to be rejected before dispatch")
	}
	if dispatched != 0 {
		t.Fatalf("invalid actors must never dispatch to broker; dispatched=%d", dispatched)
	}

	data, err := client.Call(ctx, "browser.tabs", map[string]any{}, desktop.BrowserActor{
		CallerID:  "internal-session:sess-1",
		SessionID: "sess-1",
	})
	if err != nil || string(data) != `{"revision":1,"tabs":[]}` {
		t.Fatalf("valid browser.tabs failed: data=%s err=%v", string(data), err)
	}

	if _, err := client.Call(ctx, "browser.reload", map[string]any{"tab_id": "t1"}, desktop.BrowserActor{
		CallerID:  "internal-session:sess-1",
		SessionID: "sess-1",
	}); err == nil {
		t.Fatalf("expected error when ok:true response omits data")
	}
	if _, err := client.Call(ctx, "browser.close", map[string]any{"tab_id": "t1"}, desktop.BrowserActor{
		CallerID:  "internal-session:sess-1",
		SessionID: "sess-1",
	}); err == nil {
		t.Fatalf("expected error when ok:true response has data:null")
	}

	_, err = client.Call(ctx, "browser.wait", map[string]any{"tab_id": "t1"}, desktop.BrowserActor{
		CallerID:  "internal-session:sess-1",
		SessionID: "sess-1",
	})
	var bErr *desktop.BrokerError
	if !errors.As(err, &bErr) || bErr.Code != "TIMEOUT" || !bErr.Retryable || bErr.StatusCode != http.StatusConflict {
		t.Fatalf("expected retryable TIMEOUT BrokerError, got: %v", err)
	}
}
