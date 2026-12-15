package auth_test

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/auth"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestAuthManagerLifecycleNoPlaintextLogAndRevokeHook(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{
		Path:      filepath.Join(dataDir, "gian-v2.db"),
		LogWriter: io.Discard,
	})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()

	var revokedToken string
	mgr := auth.NewManager(auth.ManagerOptions{
		Required: true,
		Store:    db,
		DataDir:  dataDir,
		OnRevoke: func(tok string) { revokedToken = tok },
	})
	var logBuf bytes.Buffer
	if err := mgr.EnsureConfigured(ctx, "owner", "", &logBuf); err != nil {
		t.Fatalf("EnsureConfigured: %v", err)
	}

	credPath := mgr.InitialPasswordPath()
	info, err := os.Stat(credPath)
	if err != nil {
		t.Fatalf("stat initial-password file: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("expected initial-password file mode 0600, got %o", info.Mode().Perm())
	}
	rawPass, err := os.ReadFile(credPath)
	if err != nil {
		t.Fatalf("read initial-password file: %v", err)
	}
	initialPassword := strings.TrimSpace(string(rawPass))
	if initialPassword == "" {
		t.Fatalf("expected non-empty generated password")
	}

	// P1-21: Logs MUST contain ZERO occurrences of the generated password!
	if strings.Contains(logBuf.String(), initialPassword) {
		t.Fatalf("plaintext initial password leaked to logs: %q", logBuf.String())
	}
	if !strings.Contains(logBuf.String(), "mode 0600") {
		t.Fatalf("expected redacted credential file notice in logs, got %q", logBuf.String())
	}

	// Wrong password fails.
	if _, _, err := mgr.Login(ctx, "owner", "wrong"); !errors.Is(err, auth.ErrInvalidCredentials) {
		t.Fatalf("expected ErrInvalidCredentials, got %v", err)
	}

	// Correct login yields valid session token.
	tok, user, err := mgr.Login(ctx, "owner", initialPassword)
	if err != nil || user != "owner" || len(tok) != 64 {
		t.Fatalf("login failed: user=%q tokLen=%d err=%v", user, len(tok), err)
	}
	if gotUser, ok := mgr.ValidateToken(tok); !ok || gotUser != "owner" {
		t.Fatalf("ValidateToken failed: user=%q ok=%v", gotUser, ok)
	}

	// Change password succeeds, invalidates old password, and removes one-time file.
	if err := mgr.ChangePassword(ctx, initialPassword, "new-secret-pw"); err != nil {
		t.Fatalf("ChangePassword: %v", err)
	}
	if _, err := os.Stat(credPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected one-time initial-password file removed after password change")
	}
	if _, _, err := mgr.Login(ctx, "owner", initialPassword); !errors.Is(err, auth.ErrInvalidCredentials) {
		t.Fatalf("old password should fail after change, got %v", err)
	}
	if _, _, err := mgr.Login(ctx, "owner", "new-secret-pw"); err != nil {
		t.Fatalf("new password login failed: %v", err)
	}

	// Logout invalidates token and invokes revoke hook (for active WS termination).
	mgr.Logout(tok)
	if _, ok := mgr.ValidateToken(tok); ok {
		t.Fatalf("expected logged out token to be rejected")
	}
	if revokedToken != tok {
		t.Fatalf("expected OnRevoke hook called with %q, got %q", tok, revokedToken)
	}
}
