package im_test

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

type fallbackLogBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *fallbackLogBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *fallbackLogBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

type fallbackCountingTransport struct {
	hits atomic.Int64
}

func (c *fallbackCountingTransport) RoundTrip(*http.Request) (*http.Response, error) {
	c.hits.Add(1)
	return nil, errors.New("unexpected network call")
}

type fallbackSpyKeyStore struct {
	pair        im.IdentityKeyPair
	loadCalls   atomic.Int64
	saveCalls   atomic.Int64
	deleteCalls atomic.Int64
}

func (s *fallbackSpyKeyStore) Load() (im.IdentityKeyPair, error) {
	s.loadCalls.Add(1)
	return s.pair, nil
}

func (s *fallbackSpyKeyStore) Save(p im.IdentityKeyPair) error {
	s.saveCalls.Add(1)
	s.pair = p
	return nil
}

func (s *fallbackSpyKeyStore) Delete() error {
	s.deleteCalls.Add(1)
	return nil
}

func TestLegacyServicePersistedEnrollmentFallsBackToLocalWithZeroNetworkCalls(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}

	// Seed a persisted Company IM enrollment on disk.
	if err := store.SaveAccount(ctx, im.AccountRecord{
		EnrollmentID:      "enr_legacy_svc_1",
		CompanyID:         "comp_legacy_svc_1",
		ServerURL:         "https://company.example.test",
		DeviceID:          "dev_legacy_svc_1",
		DeviceLabel:       "Test Host",
		MemberID:          "mem_remote_svc_1",
		MemberHandle:      "alice",
		MemberDisplayName: "Alice",
		State:             im.AccountStateEnrolled,
		ConnectionState:   im.ConnConnected,
	}); err != nil {
		t.Fatalf("SaveAccount: %v", err)
	}

	pair, err := im.GenerateIdentityKeyPair()
	if err != nil {
		t.Fatalf("GenerateIdentityKeyPair: %v", err)
	}
	ks := &fallbackSpyKeyStore{pair: pair}
	transport := &fallbackCountingTransport{}
	var logBuf fallbackLogBuffer
	logger := slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelInfo}))

	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:      store,
		KeyStore:   ks,
		HTTPClient: &http.Client{Transport: transport},
		Logger:     logger,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	svc.Start(ctx)
	time.Sleep(100 * time.Millisecond)

	st, err := svc.Status(ctx)
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	if st.State != im.AccountStateUnenrolled {
		t.Fatalf("Status().State = %q, want %q", st.State, im.AccountStateUnenrolled)
	}
	if enrolled, connected := svc.IsCompanyConnected(); enrolled || connected {
		t.Fatalf("IsCompanyConnected() = (%v, %v), want (false, false)", enrolled, connected)
	}
	if got := transport.hits.Load(); got != 0 {
		t.Fatalf("expected 0 network calls, got %d", got)
	}
	if ks.loadCalls.Load() != 0 || ks.saveCalls.Load() != 0 || ks.deleteCalls.Load() != 0 {
		t.Fatalf("expected keychain untouched (load=%d save=%d delete=%d)", ks.loadCalls.Load(), ks.saveCalls.Load(), ks.deleteCalls.Load())
	}
	if count := strings.Count(logBuf.String(), "ignoring retired Company IM enrollment"); count != 1 {
		t.Fatalf("expected 1 retired enrollment log line, got %d; logs=%q", count, logBuf.String())
	}

	// Verify persisted account record on disk is still intact.
	acc, err := store.GetAccount(ctx)
	if err != nil || acc == nil {
		t.Fatalf("GetAccount after startup: acc=%+v err=%v", acc, err)
	}
	if acc.State != im.AccountStateEnrolled || acc.ServerURL != "https://company.example.test" || acc.EnrollmentID != "enr_legacy_svc_1" {
		t.Fatalf("expected persisted account preserved untouched, got %+v", acc)
	}

	// Verify local send and read still work.
	ch, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "local-legacy-ch"})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	if _, err := svc.SendMessage(ctx, ch.ID, im.SendInput{Body: "legacy local hello"}); err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	msgs, err := svc.ListMessages(ctx, ch.ID, im.Page{Limit: 10})
	if err != nil {
		t.Fatalf("ListMessages: %v", err)
	}
	if len(msgs.Messages) != 1 || msgs.Messages[0].Body != "legacy local hello" {
		t.Fatalf("ListMessages = %+v, want 1 message 'legacy local hello'", msgs.Messages)
	}
	if got := transport.hits.Load(); got != 0 {
		t.Fatalf("expected 0 network calls after local send/read, got %d", got)
	}
}

func TestLegacyRetiredEnrollmentRoutesReturn404(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:    store,
		KeyStore: im.NewMemoryKeyStore(),
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	mux := http.NewServeMux()
	svc.RegisterRoutesWithOptions(mux, im.HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: "http://127.0.0.1:8990",
	})

	for _, path := range []string{
		"/api/im/enroll",
		"/api/im/disconnect",
		"/api/im/reconnect",
		"/api/im/unenroll",
	} {
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8990"+path, strings.NewReader(`{}`))
		req.Host = "127.0.0.1:8990"
		req.Header.Set("Origin", "http://127.0.0.1:8990")
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Errorf("POST %s = %d, want 404; body=%s", path, rec.Code, rec.Body.String())
		}
	}
}
