package mcp_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func TestInternalCredentialRequiresKnownSession(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)
	store := st.dispatcher.Credentials()
	bot, err := st.paEng.CreateBot(ctx, pa.CreateBotRequest{Name: "Primary", AgentID: "agent-claude", WorkspaceID: "ws-main"})
	if err != nil {
		t.Fatal(err)
	}
	// A worker attaches before its assignment is committed.
	worker, err := st.db.Sessions().Create(ctx, storage.Session{
		ID: "pre-assignment", Executor: "codex", SessionType: "subtask", CreatedByActorID: &bot.SessionID,
	})
	if err != nil {
		t.Fatal(err)
	}
	cred, err := store.IssueInternalSessionCredential(ctx, mcp.InternalCredentialOptions{SessionID: worker.ID, Role: mcp.RoleAdmin})
	if err != nil || cred.Credential.Role != string(mcp.RolePAWorker) {
		t.Errorf("pre-assignment role %q: %v", cred.Credential.Role, err)
	}
	opts := mcp.InternalCredentialOptions{SessionID: bot.SessionID, Role: mcp.RoleAdmin}
	active, err := store.IssueInternalSessionCredential(ctx, opts)
	if err != nil {
		t.Fatal(err)
	}
	pending, err := store.IssueProvisionalInternalCredential(opts)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, "UPDATE sessions SET session_type='pa_front' WHERE id=?", bot.SessionID); err != nil {
		t.Fatal(err)
	}
	if _, err := store.AuthenticateBearer(ctx, "Bearer "+active.Token); err == nil {
		t.Error("unrecognized assistant type authenticated")
	}
	if _, err := store.AuthenticateBearer(ctx, "Bearer "+pending.Token); err == nil {
		t.Error("unrecognized assistant type authenticated provisionally")
	}
	if err := store.ActivateProvisionalInternalSession(ctx, pending.Credential.ID); err == nil {
		t.Error("unrecognized assistant type activated")
	}
	for _, id := range []string{"missing", bot.SessionID} {
		opts.SessionID = id
		if issued, err := store.IssueProvisionalInternalCredential(opts); !errors.Is(err, mcp.ErrCredentialInvalid) || issued.Token != "" {
			t.Errorf("provisional %s: %v", id, err)
		}
		if issued, err := store.IssueInternalSessionCredential(ctx, opts); !errors.Is(err, mcp.ErrCredentialInvalid) || issued.Token != "" {
			t.Errorf("active %s: %v", id, err)
		}
	}
}

func TestCredentialExpiryAndRenewal(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)
	store := st.dispatcher.Credentials()
	sess, err := st.db.Sessions().Create(ctx, storage.Session{ID: "expiry", Executor: "codex"})
	if err != nil {
		t.Fatal(err)
	}
	opts := mcp.InternalCredentialOptions{SessionID: sess.ID}
	pending, err := store.IssueProvisionalInternalCredential(opts)
	if err != nil {
		t.Fatal(err)
	}
	external, err := store.IssueExternalCredential(ctx, "controller", mcp.RoleStandard, nil, mcp.ProvisionalTTL)
	if err != nil {
		t.Fatal(err)
	}
	st.now.Add(int64(mcp.ProvisionalTTL))
	for _, cred := range []mcp.IssuedCredential{pending, external} {
		if _, err := store.AuthenticateBearer(ctx, "Bearer "+cred.Token); !errors.Is(err, mcp.ErrInvalidCredential) {
			t.Fatalf("token accepted at exact expiry: %v", err)
		}
	}
	if err := store.ActivateProvisionalInternalSession(ctx, pending.Credential.ID); !errors.Is(err, mcp.ErrInvalidCredential) {
		t.Fatalf("expired provisional activated: %v", err)
	}
	active, err := store.IssueInternalSessionCredential(ctx, opts)
	if err != nil {
		t.Fatal(err)
	}
	st.now.Add(int64(mcp.InternalSessionTTL - mcp.InternalRenewalWindow))
	if _, err := st.db.Writer().ExecContext(ctx, "UPDATE sessions SET session_type='pa_front' WHERE id=?", sess.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := store.AuthenticateBearer(ctx, "Bearer "+active.Token); !errors.Is(err, mcp.ErrInvalidCredential) {
		t.Fatalf("invalid credential in renewal window: %v", err)
	}
	if _, err := st.db.Writer().ExecContext(ctx, "UPDATE sessions SET session_type='coding' WHERE id=?", sess.ID); err != nil {
		t.Fatal(err)
	}
	st.now.Add(int64(mcp.InternalRenewalWindow))
	if _, err := store.AuthenticateBearer(ctx, "Bearer "+active.Token); !errors.Is(err, mcp.ErrInvalidCredential) {
		t.Fatalf("failed authentication renewed credential: %v", err)
	}
}

func TestInvalidCredentialAuthority(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)
	store := st.dispatcher.Credentials()
	sess, err := st.db.Sessions().Create(ctx, storage.Session{ID: "authority", Executor: "codex"})
	if err != nil {
		t.Fatal(err)
	}
	opts := mcp.InternalCredentialOptions{SessionID: sess.ID, Role: "future"}
	if _, err := store.IssueInternalSessionCredential(ctx, opts); !errors.Is(err, mcp.ErrCredentialInvalid) {
		t.Errorf("unknown role accepted: %v", err)
	}
	for _, set := range []string{
		"role='future'", "actor_kind='future'", "revoked_at=''", "grants_json='[\"session.list\",1]'",
	} {
		cred, err := store.IssueExternalCredential(ctx, "controller", mcp.RoleStandard, nil, time.Hour)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := st.db.Writer().ExecContext(ctx, "UPDATE tool_credentials SET "+set+" WHERE id=?", cred.Credential.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := store.AuthenticateBearer(ctx, "Bearer "+cred.Token); !errors.Is(err, mcp.ErrInvalidCredential) {
			t.Errorf("invalid authority %s: %v", set, err)
		}
	}
	for _, role := range []mcp.ActorRole{"future", mcp.RolePAWorker} {
		a := mcp.Actor{Kind: mcp.ActorInternalSession, SessionID: sess.ID, Role: role, Grants: []string{"session.list"}}
		res := st.dispatcher.Dispatch(ctx, a, "list", "session.list", nil, "")
		if res.Error == nil || res.Error.Code != mcp.ErrCodePermissionDenied {
			t.Errorf("role %q bypassed dispatch restrictions: %+v", role, res.Error)
		}
	}
}
