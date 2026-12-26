package main

import (
	"errors"
	"io"
	"path/filepath"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func testHostIssuer(t *testing.T) *mcpHostServiceIssuer {
	t.Helper()
	db, err := sqlite.Open(t.Context(), sqlite.Options{Path: filepath.Join(t.TempDir(), "issuer.db"), LogWriter: io.Discard})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	store := mcp.NewCredentialStore(db, nil, nil)
	return &mcpHostServiceIssuer{creds: store, db: db, endpoint: "http://localhost/internal/mcp", channelReady: true}
}

func TestHostCredentialIssuer(t *testing.T) {
	ctx := t.Context()
	issuer := testHostIssuer(t)
	db, store := issuer.db, issuer.creds
	for _, tc := range []struct {
		id, typ, creator string
		want             mcp.ActorRole
	}{
		{"missing", "", "", ""},
		{"future-bot", "pa_front", "bot:future", ""},
		{"future-type", "unrecognized", "", ""},
		{"empty-bot", "manager", "bot:", ""},
		{"coding", "coding", "", mcp.RoleAdmin},
		{"task", "subtask", "regular-parent", mcp.RoleAdmin},
		{"task-manager", "manager", "", mcp.RoleAdmin},
		{"primary", "manager", "bot:primary", mcp.RolePABot},
		{"legacy-bot", "pa_bot", "bot:legacy", mcp.RolePABot},
		{"legacy-worker", "pa_worker", "", mcp.RolePAWorker},
	} {
		t.Run(tc.id, func(t *testing.T) {
			if tc.typ != "" {
				s := storage.Session{ID: tc.id, Executor: "codex", SessionType: tc.typ}
				if tc.creator != "" {
					s.CreatedByActorID = &tc.creator
				}
				if _, err := db.Sessions().Create(ctx, s); err != nil {
					t.Fatal(err)
				}
			}
			for _, provisional := range []bool{true, false} {
				lease, err := issuer.Prepare(ctx, tc.id, provisional)
				if tc.want == "" {
					// Fork requests arrive before persistence. They can continue without a lease.
					if lease != nil || (err == nil && !(provisional && tc.id == "missing")) || store.ProvisionalCount() != 0 {
						t.Fatalf("provisional=%t: expected no credential, got lease=%t, err=%v", provisional, lease != nil, err)
					}
					continue
				}
				if err != nil || lease == nil {
					t.Fatalf("provisional=%t: missing lease: %v", provisional, err)
				}
				auth := lease.Descriptor.Transport.Headers["Authorization"]
				actor, err := store.AuthenticateBearer(ctx, auth)
				if err != nil || actor.Role != tc.want || actor.Provisional != provisional || actor.SessionID != tc.id {
					t.Fatalf("provisional=%t: got role %q: %v", provisional, actor.Role, err)
				}
				if err := lease.Activate(ctx); err != nil {
					t.Fatal(err)
				}
				actor, err = store.AuthenticateBearer(ctx, auth)
				if err != nil || actor.Role != tc.want || actor.Provisional || actor.HasGrant("session.create") != (tc.want == mcp.RoleAdmin) {
					t.Fatalf("activated role %q: %v", actor.Role, err)
				}
				if err := lease.Revoke(ctx); err != nil {
					t.Fatal(err)
				}
				if _, err := store.AuthenticateBearer(ctx, auth); !errors.Is(err, mcp.ErrInvalidCredential) {
					t.Fatalf("revoked token: %v", err)
				}
			}
		})
	}
}

func TestHostCredentialIssuerRejectsFailedRotation(t *testing.T) {
	ctx := t.Context()
	issuer := testHostIssuer(t)
	db, store := issuer.db, issuer.creds
	sess, err := db.Sessions().Create(ctx, storage.Session{ID: "rotation", Executor: "codex"})
	if err != nil {
		t.Fatal(err)
	}
	old, err := issuer.Prepare(ctx, sess.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER block_rotation BEFORE UPDATE OF revoked_at ON tool_credentials
		BEGIN SELECT RAISE(ABORT, 'injected revocation failure'); END`); err != nil {
		t.Fatal(err)
	}
	if lease, err := issuer.Prepare(ctx, sess.ID, true); err == nil || lease != nil || store.ProvisionalCount() != 0 {
		t.Fatal("issued replacement without revoking previous lease")
	}
	if err := old.Revoke(ctx); err == nil {
		t.Fatal("expected revocation failure")
	}
	if _, err := db.Writer().ExecContext(ctx, "DROP TRIGGER block_rotation"); err != nil {
		t.Fatal(err)
	}
	if err := old.Revoke(ctx); err != nil {
		t.Fatal(err)
	}
	auth := old.Descriptor.Transport.Headers["Authorization"]
	if _, err := store.AuthenticateBearer(ctx, auth); !errors.Is(err, mcp.ErrInvalidCredential) {
		t.Fatal("revocation retry did not invalidate token")
	}
}
