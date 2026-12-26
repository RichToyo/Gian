package auth

import (
	"context"
	"errors"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

type failingUsernameStore struct {
	storage.Store
	settings storage.SettingsRepo
}

func (s failingUsernameStore) Settings() storage.SettingsRepo { return s.settings }

type failingUsernameSettings struct {
	storage.SettingsRepo
	hash string
}

func (s failingUsernameSettings) GetRaw(_ context.Context, key string) (string, bool, error) {
	if key == passwordHashKey {
		return s.hash, true, nil
	}
	return "", false, errors.New("username read failed")
}

func TestLoginFailsClosedOnUsernameReadError(t *testing.T) {
	hash, err := HashPassword("test-password")
	if err != nil {
		t.Fatal(err)
	}
	store := failingUsernameStore{settings: failingUsernameSettings{hash: hash}}
	m := NewManager(ManagerOptions{Required: true, Store: store})
	token, user, err := m.Login(t.Context(), "admin", "test-password")
	if !errors.Is(err, ErrInvalidCredentials) || token != "" || user != "" {
		t.Fatalf("username read failure returned user %q, token issued = %t, err = %v", user, token != "", err)
	}
}

func TestVerifyPasswordRejectsTruncatedRecord(t *testing.T) {
	hash, err := HashPassword("test-password")
	if err != nil {
		t.Fatal(err)
	}
	if VerifyPassword("test-password", hash[:len(hash)-2]) {
		t.Fatal("accepted an incomplete password record")
	}
}
