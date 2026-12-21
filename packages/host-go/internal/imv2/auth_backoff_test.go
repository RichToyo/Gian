package imv2

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

func doAuthTestJSON(t *testing.T, handler http.Handler, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal %s %s: %v", method, path, err)
		}
		reader = bytes.NewReader(raw)
	}
	req := httptest.NewRequest(method, "http://127.0.0.1:8990"+path, reader)
	req.Host = "127.0.0.1:8990"
	req.Header.Set("Origin", "http://127.0.0.1:8990")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec
}

type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func TestIsRemoteAuthFailureClassification(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want bool
	}{
		{
			name: "v1 401 AUTH_INVALID_SIGNATURE",
			err:  &im.ServerError{Status: http.StatusUnauthorized, Code: im.CodeAuthInvalidSignature, Message: "Unknown device_id or invalid Ed25519 signature."},
			want: true,
		},
		{
			name: "v1 401 AUTH_DEVICE_REVOKED",
			err:  &im.ServerError{Status: http.StatusUnauthorized, Code: im.CodeAuthDeviceRevoked, Message: "device revoked"},
			want: true,
		},
		{
			name: "v1 401 AUTH_TOKEN_REVOKED",
			err:  &im.ServerError{Status: http.StatusUnauthorized, Code: im.ServerErrorCode("AUTH_TOKEN_REVOKED"), Message: "token revoked"},
			want: true,
		},
		{
			name: "v1 403 AUTH_MEMBER_OFFBOARDED",
			err:  &im.ServerError{Status: http.StatusForbidden, Code: im.CodeAuthMemberOffboarded, Message: "member offboarded"},
			want: true,
		},
		{
			name: "v1 retryable 401 AUTH_TIMESTAMP_SKEW",
			err:  &im.ServerError{Status: http.StatusUnauthorized, Code: im.CodeAuthTimestampSkew, Message: "clock skew"},
			want: false,
		},
		{
			name: "v1 retryable 401 AUTH_NONCE_REPLAY",
			err:  &im.ServerError{Status: http.StatusUnauthorized, Code: im.CodeAuthNonceReplay, Message: "nonce replay"},
			want: false,
		},
		{
			name: "v1 500 internal error",
			err:  &im.ServerError{Status: http.StatusInternalServerError, Code: im.CodeInternalError, Message: "boom"},
			want: false,
		},
		{
			name: "v2 contract Unauthenticated",
			err:  &contract.Error{Code: contract.Unauthenticated, Message: "unknown device"},
			want: true,
		},
		{
			name: "v2 sdk wrapped 401 body as Invalid",
			err:  &contract.Error{Code: contract.Invalid, Message: "401 Unauthorized"},
			want: true,
		},
		{
			name: "v2 conversation-scoped Forbidden",
			err:  &contract.Error{Code: contract.Forbidden, Message: "not conversation member"},
			want: false,
		},
	}

	for _, tc := range cases {
		if got := isRemoteAuthFailure(tc.err); got != tc.want {
			t.Errorf("%s: isRemoteAuthFailure(%v) = %v, want %v", tc.name, tc.err, got, tc.want)
		}
	}
}

func TestReconcileBots401AuthInvalidSignatureDoesNotTightLoopAndTripsCircuitBreaker(t *testing.T) {
	var rejectAuth atomic.Bool
	rejectAuth.Store(true)

	var v1MembersHits atomic.Int64
	var v1MeHits atomic.Int64
	var totalHits atomic.Int64

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		totalHits.Add(1)
		if r.URL.Path == "/v1/members" {
			v1MembersHits.Add(1)
		}
		if r.URL.Path == "/v1/me" {
			v1MeHits.Add(1)
		}
		if rejectAuth.Load() {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			if strings.HasPrefix(r.URL.Path, "/v2/") {
				_, _ = w.Write([]byte(`{"code":"unauthenticated","message":"AUTH_INVALID_SIGNATURE: Unknown device_id or invalid Ed25519 signature."}`))
				return
			}
			_, _ = w.Write([]byte(`{"error":{"code":"AUTH_INVALID_SIGNATURE","message":"Unknown device_id or invalid Ed25519 signature."}}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			_ = json.NewEncoder(w).Encode(map[string]any{"members": []any{}})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/bots":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"bot": map[string]any{
					"id":             "mem_bot_restored",
					"kind":           "bot",
					"status":         "active",
					"handle":         "local-bot",
					"display_name":   "Local Bot",
					"host_device_id": "dev_revoked_1",
					"metadata":       map[string]any{"local_bot_id": "bot-local-1", "dm_visibility": "private"},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v2/events":
			_ = json.NewEncoder(w).Encode(map[string]any{"events": []any{}})
		case r.Method == http.MethodGet && r.URL.Path == "/v2/conversations":
			_ = json.NewEncoder(w).Encode(map[string]any{"conversations": []any{}})
		default:
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	defer srv.Close()

	pair, err := im.GenerateIdentityKeyPair()
	if err != nil {
		t.Fatalf("GenerateIdentityKeyPair: %v", err)
	}
	ks := im.NewMemoryKeyStore()
	if err := ks.Save(pair); err != nil {
		t.Fatalf("ks.Save: %v", err)
	}

	var logBuf syncBuffer
	logger := slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelWarn}))

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	rt, err := NewRuntime(ctx, Options{
		DataDir:           t.TempDir(),
		RemoteURLOverride: srv.URL,
		CompanyID:         "cmp_test",
		Account: &im.AccountRecord{
			State:             im.AccountStateEnrolled,
			ServerURL:         srv.URL,
			DeviceID:          "dev_revoked_1",
			DeviceLabel:       "Home Gian",
			MemberID:          "mem_owner_1",
			MemberHandle:      "owner",
			MemberDisplayName: "Owner",
			EnrollmentID:      "enr_1",
			CompanyID:         "cmp_test",
		},
		KeyStore:   ks,
		HTTPClient: srv.Client(),
		Logger:     logger,
	})
	if err != nil {
		t.Fatalf("NewRuntime: %v", err)
	}
	defer func() { _ = rt.Close(context.Background()) }()

	// Register an unpublished local bot (synthetic MemberID "bot_bot-local-1"),
	// which previously caused buildBotsResponse -> triggerReconcileBotsAsync ->
	// publishOrReconcileBots -> buildBotsResponse every ~15ms.
	rt.RegisterLocalBot(LocalBot{
		ID:          "bot-local-1",
		MemberID:    "bot_bot-local-1",
		Handle:      "local-bot",
		DisplayName: "Local Bot",
	})

	mux := http.NewServeMux()
	rt.RegisterRoutesWithOptions(mux, im.HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: "http://127.0.0.1:8990",
	})
	rt.Start(ctx)

	// Wait for the initial startup request to trip the 401 circuit breaker.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if rt.Status().ConnectionState == im.ConnAuthFailed {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if st := rt.Status(); st.ConnectionState != im.ConnAuthFailed {
		t.Fatalf("expected ConnAuthFailed after 401 AUTH_INVALID_SIGNATURE, got %+v", st)
	}

	// Hammer GET /api/im/bots, POST /api/im/bots/reconcile, GET /api/im/status,
	// and POST /api/im/dm while the auth circuit breaker is open, then wait 300ms.
	hitsAfterTrip := totalHits.Load()
	v1MembersAfterTrip := v1MembersHits.Load()

	for i := 0; i < 5; i++ {
		botsRec := doAuthTestJSON(t, mux, http.MethodGet, "/api/im/bots", nil)
		if botsRec.Code != http.StatusOK {
			t.Fatalf("GET /api/im/bots: status=%d body=%s", botsRec.Code, botsRec.Body.String())
		}
		recResp := doAuthTestJSON(t, mux, http.MethodPost, "/api/im/bots/reconcile", map[string]any{})
		if recResp.Code != http.StatusOK {
			t.Fatalf("POST /api/im/bots/reconcile: status=%d body=%s", recResp.Code, recResp.Body.String())
		}
	}

	// Verify GET /api/im/status reports auth_failed + clear last_error.
	stRec := doAuthTestJSON(t, mux, http.MethodGet, "/api/im/status", nil)
	if stRec.Code != http.StatusOK {
		t.Fatalf("GET /api/im/status: status=%d body=%s", stRec.Code, stRec.Body.String())
	}
	var st im.Status
	if err := json.Unmarshal(stRec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	if st.State != im.AccountStateEnrolled || st.ConnectionState != im.ConnAuthFailed {
		t.Fatalf("unexpected status: %+v", st)
	}
	if !strings.Contains(strings.ToLower(st.LastError), "credentials") || !strings.Contains(st.LastError, "AUTH_INVALID_SIGNATURE") {
		t.Fatalf("expected clear last_error mentioning revoked/invalid credentials, got %q", st.LastError)
	}

	// Verify POST /api/im/dm fails cleanly with 401 UNAUTHENTICATED and does NOT hit remote server.
	dmRec := doAuthTestJSON(t, mux, http.MethodPost, "/api/im/dm", map[string]any{"peer_member_id": "mem_other"})
	if dmRec.Code != http.StatusUnauthorized {
		t.Fatalf("POST /api/im/dm under 401 circuit breaker: got status=%d body=%s, want 401", dmRec.Code, dmRec.Body.String())
	}
	if !strings.Contains(dmRec.Body.String(), "UNAUTHENTICATED") {
		t.Fatalf("expected UNAUTHENTICATED code in /api/im/dm error body, got %s", dmRec.Body.String())
	}

	// Observe for 300ms: previously a 15ms tight loop would have fired ~20+ requests here.
	time.Sleep(300 * time.Millisecond)

	if delta := totalHits.Load() - hitsAfterTrip; delta != 0 {
		t.Fatalf("expected 0 remote requests while 401 circuit breaker is open, got %d extra requests (total=%d)", delta, totalHits.Load())
	}
	if delta := v1MembersHits.Load() - v1MembersAfterTrip; delta != 0 {
		t.Fatalf("expected 0 /v1/members requests while 401 circuit breaker is open, got %d extra", delta)
	}
	logs := logBuf.String()
	if strings.Contains(logs, "imv2 bot reconcile member list failed") {
		t.Fatalf("expected no spammy bot reconcile member list warning on 401, got logs:\n%s", logs)
	}
	if warnCount := strings.Count(logs, "imv2 remote device credentials rejected"); warnCount != 1 {
		t.Fatalf("expected exactly 1 auth rejection warning log, got %d:\n%s", warnCount, logs)
	}

	// Now simulate credentials restored on server and call Reconnect: breaker must reset cleanly.
	rejectAuth.Store(false)
	reconnRec := doAuthTestJSON(t, mux, http.MethodPost, "/api/im/reconnect", map[string]any{})
	if reconnRec.Code != http.StatusOK {
		t.Fatalf("POST /api/im/reconnect: status=%d body=%s", reconnRec.Code, reconnRec.Body.String())
	}
	var reconnStatus im.Status
	if err := json.Unmarshal(reconnRec.Body.Bytes(), &reconnStatus); err != nil {
		t.Fatalf("decode reconnect status: %v", err)
	}
	if reconnStatus.LastError != "" {
		t.Fatalf("expected Reconnect to clear last_error, got %q", reconnStatus.LastError)
	}
	if reconnStatus.ConnectionState == im.ConnAuthFailed {
		t.Fatalf("expected Reconnect to reset ConnectionState from auth_failed, got %+v", reconnStatus)
	}

	// Verify bot reconcile now succeeds and onboards the local bot.
	rt.ReconcileBots(ctx)
	lb, ok := rt.LookupLocalBot("bot-local-1")
	if !ok || lb.MemberID != "mem_bot_restored" {
		t.Fatalf("expected bot to reconcile to mem_bot_restored after Reconnect, got ok=%v bot=%+v", ok, lb)
	}

	// Verify Unenroll resets back to unenrolled with no lingering error.
	unenrollRec := doAuthTestJSON(t, mux, http.MethodPost, "/api/im/unenroll", map[string]any{"confirmed": true})
	if unenrollRec.Code != http.StatusOK {
		t.Fatalf("POST /api/im/unenroll: status=%d body=%s", unenrollRec.Code, unenrollRec.Body.String())
	}
	finalStatus := rt.Status()
	if finalStatus.State != im.AccountStateUnenrolled || finalStatus.LastError != "" {
		t.Fatalf("expected clean unenrolled status after Unenroll, got %+v", finalStatus)
	}
}

func TestReconcileBotsTransient500AppliesExponentialBackoff(t *testing.T) {
	var listCalls atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/members" {
			listCalls.Add(1)
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"error":{"code":"INTERNAL_ERROR","message":"transient server error"}}`))
	}))
	defer srv.Close()

	pair, err := im.GenerateIdentityKeyPair()
	if err != nil {
		t.Fatalf("GenerateIdentityKeyPair: %v", err)
	}
	ks := im.NewMemoryKeyStore()
	if err := ks.Save(pair); err != nil {
		t.Fatalf("ks.Save: %v", err)
	}

	ctx := context.Background()
	rt, err := NewRuntime(ctx, Options{
		DataDir:           t.TempDir(),
		RemoteURLOverride: srv.URL,
		CompanyID:         "cmp_test",
		Account: &im.AccountRecord{
			State:             im.AccountStateEnrolled,
			ServerURL:         srv.URL,
			DeviceID:          "dev_transient_1",
			DeviceLabel:       "Test Host",
			MemberID:          "mem_owner_1",
			MemberHandle:      "owner",
			MemberDisplayName: "Owner",
			EnrollmentID:      "enr_2",
			CompanyID:         "cmp_test",
		},
		KeyStore:   ks,
		HTTPClient: srv.Client(),
	})
	if err != nil {
		t.Fatalf("NewRuntime: %v", err)
	}
	defer func() { _ = rt.Close(context.Background()) }()

	rt.RegisterLocalBot(LocalBot{
		ID:          "bot-transient-1",
		MemberID:    "bot_bot-transient-1",
		Handle:      "transient-bot",
		DisplayName: "Transient Bot",
	})

	// First reconcile attempt fails with 500 and must NOT self-retrigger via buildBotsResponse.
	rt.ReconcileBots(ctx)
	if rt.Status().ConnectionState == im.ConnAuthFailed {
		t.Fatalf("500 transient error must NOT trip ConnAuthFailed")
	}

	// Repeated GET /api/im/bots during the backoff window must NOT trigger extra reconcile calls.
	mux := http.NewServeMux()
	rt.RegisterRoutesWithOptions(mux, im.HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: "http://127.0.0.1:8990",
	})
	callsAfterFirst := listCalls.Load()
	for i := 0; i < 5; i++ {
		rec := doAuthTestJSON(t, mux, http.MethodGet, "/api/im/bots", nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET /api/im/bots: status=%d body=%s", rec.Code, rec.Body.String())
		}
	}
	time.Sleep(250 * time.Millisecond)

	// Allow at most 1 background member sync call (for bot+human) from GET /api/im/bots,
	// never a tight loop of bot reconcile calls.
	if delta := listCalls.Load() - callsAfterFirst; delta > 2 {
		t.Fatalf("expected exponential backoff to suppress reconcile retries on 500, got %d extra /v1/members calls", delta)
	}
}
