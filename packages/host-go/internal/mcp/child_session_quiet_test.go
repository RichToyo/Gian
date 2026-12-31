package mcp_test

import (
	"context"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func TestSessionCreateByInternalSessionSetsQuietForOwner(t *testing.T) {
	st := setupMCPStack(t)
	ctx := context.Background()

	parent, err := st.db.Sessions().Create(ctx, storage.Session{
		ID:          "sess-parent-q146a",
		WorkspaceID: strPtr("ws-main"),
		AgentID:     strPtr("agent-claude"),
		Executor:    "claude",
		Status:      "running",
		SessionType: "coding",
	})
	if err != nil {
		t.Fatalf("create parent session: %v", err)
	}

	internalActor := mcp.Actor{
		CallerID:  "internal-session:" + parent.ID,
		Kind:      mcp.ActorInternalSession,
		ActorID:   parent.ID,
		Role:      mcp.RoleStandard,
		SessionID: parent.ID,
		Grants:    []string{"session.create"},
	}
	res := st.dispatcher.Dispatch(ctx, internalActor, "q146a-internal-create", "session.create", map[string]any{
		"workspace_id": "ws-main",
		"agent_id":     "agent-claude",
		"name":         "Child helper",
	}, "idem-q146a-internal")
	if !res.OK {
		t.Fatalf("internal session.create failed: %+v", res.Error)
	}
	resData, ok := res.Data.(map[string]any)
	if !ok {
		t.Fatalf("unexpected data payload: %T %+v", res.Data, res.Data)
	}
	wire, ok := resData["session"].(storage.SessionWire)
	if !ok {
		t.Fatalf("unexpected session payload: %T %+v", resData["session"], resData)
	}
	if !wire.QuietForOwner {
		t.Fatalf("expected session-spawned child wire quiet_for_owner=true, got %+v", wire)
	}
	if wire.CreatedByActorKind == nil || *wire.CreatedByActorKind != string(mcp.ActorInternalSession) {
		t.Fatalf("expected created_by_actor_kind=internal_session, got %v", wire.CreatedByActorKind)
	}
	if wire.CreatedByActorID == nil || *wire.CreatedByActorID != parent.ID {
		t.Fatalf("expected created_by_actor_id=%q, got %v", parent.ID, wire.CreatedByActorID)
	}

	persisted, err := st.db.Sessions().Get(ctx, wire.ID)
	if err != nil {
		t.Fatalf("get persisted child session: %v", err)
	}
	if !persisted.QuietForOwner {
		t.Fatalf("expected persisted child session quiet_for_owner=true")
	}

	// External controller sessions remain visible/non-quiet for the Owner.
	externalActor := mcp.Actor{
		CallerID: "external-controller:ext-q146a",
		Kind:     mcp.ActorExternalController,
		ActorID:  "ext-q146a",
		Role:     mcp.RoleAdmin,
		Grants:   []string{"session.create"},
	}
	extRes := st.dispatcher.Dispatch(ctx, externalActor, "q146a-external-create", "session.create", map[string]any{
		"workspace_id": "ws-main",
		"agent_id":     "agent-claude",
		"name":         "External session",
	}, "idem-q146a-external")
	if !extRes.OK {
		t.Fatalf("external session.create failed: %+v", extRes.Error)
	}
	extData, ok := extRes.Data.(map[string]any)
	if !ok {
		t.Fatalf("unexpected external data payload: %T %+v", extRes.Data, extRes.Data)
	}
	extWire, ok := extData["session"].(storage.SessionWire)
	if !ok {
		t.Fatalf("unexpected external session payload: %T %+v", extData["session"], extData)
	}
	if extWire.QuietForOwner {
		t.Fatalf("expected external controller session quiet_for_owner=false, got %+v", extWire)
	}
	extPersisted, err := st.db.Sessions().Get(ctx, extWire.ID)
	if err != nil {
		t.Fatalf("get persisted external session: %v", err)
	}
	if extPersisted.QuietForOwner {
		t.Fatalf("expected persisted external controller session quiet_for_owner=false")
	}
}
