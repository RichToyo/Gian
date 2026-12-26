package auth

import (
	"context"
	"errors"
	"io"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

// The clock tests run in a synctest bubble, without SQLite or wall-clock sleeps.
type webStore struct {
	storage.Store
	settings webSettings
}
type webSettings struct {
	storage.SettingsRepo
	mu        sync.Mutex
	hash      string
	afterRead func()
}

func (s *webStore) Settings() storage.SettingsRepo { return &s.settings }
func (s *webSettings) GetRaw(_ context.Context, key string) (string, bool, error) {
	if key != passwordHashKey {
		return "", false, nil
	}
	s.mu.Lock()
	h, after := s.hash, s.afterRead
	s.afterRead = nil
	s.mu.Unlock()
	if after != nil {
		after()
	}
	return h, true, nil
}
func (s *webSettings) SetRaw(_ context.Context, _ string, value string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.hash = value
	return nil
}

func webManager(t *testing.T, revoke func(string)) (*Manager, *webStore) {
	t.Helper()
	store := &webStore{}
	m := NewManager(ManagerOptions{Required: true, Store: store, OnRevoke: revoke})
	if err := m.EnsureConfigured(t.Context(), "", "original", io.Discard); err != nil {
		t.Fatal(err)
	}
	return m, store
}

func webLogin(t *testing.T, m *Manager) string {
	t.Helper()
	tok, _, err := m.Login(t.Context(), "admin", "original")
	if err != nil {
		t.Fatal(err)
	}
	return tok
}

func TestWebSessionRotation(t *testing.T) {
	var revoked []string
	m, _ := webManager(t, func(tok string) { revoked = append(revoked, tok) })
	a, b := webLogin(t, m), webLogin(t, m)
	if err := m.ChangePassword(t.Context(), "wrong", "new"); !errors.Is(err, ErrInvalidCredentials) {
		t.Fatal(err)
	}
	if _, ok := m.ValidateToken(a); !ok || len(revoked) != 0 {
		t.Fatal("failed rotation revoked sessions")
	}
	if err := m.ChangePassword(t.Context(), "original", "new"); err != nil {
		t.Fatal(err)
	}
	for _, tok := range []string{a, b} {
		if _, ok := m.ValidateToken(tok); ok {
			t.Error("token survived rotation")
		}
	}
	if len(revoked) != 2 || revoked[0] == revoked[1] {
		t.Errorf("got %d revocations, want two distinct sessions", len(revoked))
	}
}

func TestWebSessionStaleLogin(t *testing.T) {
	m, store := webManager(t, nil)
	read, resume := make(chan struct{}), make(chan struct{})
	store.settings.afterRead = func() { close(read); <-resume }
	done := make(chan error, 1)
	go func() {
		_, _, err := m.Login(t.Context(), "admin", "original")
		done <- err
	}()
	<-read
	err := m.ChangePassword(t.Context(), "original", "new")
	close(resume)
	if err != nil {
		t.Fatal(err)
	}
	if err := <-done; !errors.Is(err, ErrInvalidCredentials) {
		t.Fatalf("login using stale password snapshot: %v", err)
	}
}

func TestWebSessionExpiry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		revoked := make(chan string, 1)
		m, _ := webManager(t, func(tok string) { revoked <- tok })
		token := webLogin(t, m)
		time.Sleep(24*time.Hour - time.Second)
		if _, ok := m.ValidateToken(token); !ok {
			t.Fatal("session expired early")
		}
		time.Sleep(time.Second)
		synctest.Wait()
		if len(revoked) != 1 || <-revoked != token {
			t.Error("idle session did not trigger revocation at expiry")
		}
		if _, ok := m.ValidateToken(token); ok {
			t.Error("session accepted at absolute expiry")
		}
		if len(m.tokens) != 0 {
			t.Errorf("%d expired sessions retained", len(m.tokens))
		}
	})
}

func TestWebSessionBound(t *testing.T) {
	var revoked []string
	m, _ := webManager(t, func(tok string) { revoked = append(revoked, tok) })
	var issued []string
	for i := 1; i <= 19; i++ {
		issued = append(issued, webLogin(t, m))
		if len(m.tokens) != min(i, 16) {
			t.Errorf("registry size after %d logins: %d", i, len(m.tokens))
		}
	}
	for i, tok := range issued {
		if _, ok := m.ValidateToken(tok); ok != (i >= 3) {
			t.Errorf("unexpected validity for session %d", i)
		}
	}
	if len(revoked) != 3 || revoked[0] != issued[0] || revoked[2] != issued[2] {
		t.Error("oldest sessions not revoked in order")
	}
}
