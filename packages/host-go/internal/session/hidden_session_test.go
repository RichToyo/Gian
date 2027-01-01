package session

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func decodeJSONMap(t *testing.T, v any) map[string]any {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal %T: %v", v, err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("unmarshal %s: %v", string(raw), err)
	}
	return out
}

func TestHiddenSessionFirstCreatedFrameUpdatedFrameAndRESTEndpoints(t *testing.T) {
	ctx := context.Background()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: t.TempDir() + "/hidden-session.db"})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	evBus := bus.New()
	defer evBus.Close()
	createdCh, unsubCreated := evBus.Subscribe("session:created", 16)
	defer unsubCreated()
	updatedCh, unsubUpdated := evBus.Subscribe("session:updated", 16)
	defer unsubUpdated()

	mgr, err := NewManager(ctx, ManagerOptions{DB: db, Bus: evBus})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer mgr.Close(ctx)

	normalName := "Visible Session"
	normalSess, err := mgr.CreateSession(ctx, CreateSessionInput{
		Executor:    "codex",
		Name:        &normalName,
		SessionType: "coding",
	})
	if err != nil {
		t.Fatalf("CreateSession normal: %v", err)
	}
	if normalSess.Hidden {
		t.Fatalf("expected normal session Hidden=false")
	}

	select {
	case ev := <-createdCh:
		frame := decodeJSONMap(t, ev.Payload)
		sessObj := frame["session"].(map[string]any)
		if sessObj["id"] != normalSess.ID {
			t.Fatalf("unexpected normal session:created id=%v", sessObj["id"])
		}
		if _, exists := sessObj["hidden"]; exists {
			t.Fatalf("normal session:created must omit hidden, got %v", sessObj)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for normal session:created")
	}

	hiddenName := "Bot (Maintenance)"
	hiddenSess, err := mgr.CreateSession(ctx, CreateSessionInput{
		Executor:      "codex",
		Name:          &hiddenName,
		SessionType:   "manager",
		Hidden:        true,
		QuietForOwner: true,
	})
	if err != nil {
		t.Fatalf("CreateSession hidden: %v", err)
	}
	if !hiddenSess.Hidden {
		t.Fatalf("expected persisted hidden session Hidden=true")
	}

	// Very first session:created frame MUST already carry "hidden": true.
	select {
	case ev := <-createdCh:
		frame := decodeJSONMap(t, ev.Payload)
		sessObj := frame["session"].(map[string]any)
		if sessObj["id"] != hiddenSess.ID {
			t.Fatalf("unexpected hidden session:created id=%v", sessObj["id"])
		}
		if got, ok := sessObj["hidden"].(bool); !ok || !got {
			t.Fatalf("first session:created frame must have hidden=true, got %v", sessObj)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for hidden session:created")
	}

	// session:updated preserves hidden=true on hidden sessions and omits hidden on normal sessions.
	renamedHidden := "Bot (Maintenance Updated)"
	if _, err := mgr.PatchSession(ctx, hiddenSess.ID, SessionPatch{Name: &renamedHidden}); err != nil {
		t.Fatalf("PatchSession hidden: %v", err)
	}
	select {
	case ev := <-updatedCh:
		frame := decodeJSONMap(t, ev.Payload)
		sessObj := frame["session"].(map[string]any)
		if sessObj["id"] != hiddenSess.ID {
			t.Fatalf("unexpected session:updated id=%v", sessObj["id"])
		}
		if got, ok := sessObj["hidden"].(bool); !ok || !got {
			t.Fatalf("session:updated must preserve hidden=true, got %v", sessObj)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for hidden session:updated")
	}

	renamedNormal := "Visible Session Updated"
	if _, err := mgr.PatchSession(ctx, normalSess.ID, SessionPatch{Name: &renamedNormal}); err != nil {
		t.Fatalf("PatchSession normal: %v", err)
	}
	select {
	case ev := <-updatedCh:
		frame := decodeJSONMap(t, ev.Payload)
		sessObj := frame["session"].(map[string]any)
		if sessObj["id"] != normalSess.ID {
			t.Fatalf("unexpected normal session:updated id=%v", sessObj["id"])
		}
		if _, exists := sessObj["hidden"]; exists {
			t.Fatalf("normal session:updated must omit hidden, got %v", sessObj)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for normal session:updated")
	}

	// Mount session HTTP routes and check GET /api/sessions and GET /api/sessions/{id}.
	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)

	listRec := httptest.NewRecorder()
	mux.ServeHTTP(listRec, httptest.NewRequest(http.MethodGet, "/api/sessions", nil))
	if listRec.Code != http.StatusOK {
		t.Fatalf("GET /api/sessions status=%d body=%s", listRec.Code, listRec.Body.String())
	}
	var list []map[string]any
	if err := json.Unmarshal(listRec.Body.Bytes(), &list); err != nil {
		t.Fatalf("decode GET /api/sessions: %v", err)
	}
	byID := make(map[string]map[string]any, len(list))
	for _, item := range list {
		byID[item["id"].(string)] = item
	}
	if len(byID) != 2 {
		t.Fatalf("GET /api/sessions must include both normal and hidden sessions, got %d (%v)", len(byID), list)
	}
	if got, ok := byID[hiddenSess.ID]["hidden"].(bool); !ok || !got {
		t.Fatalf("GET /api/sessions hidden entry missing hidden=true: %v", byID[hiddenSess.ID])
	}
	if _, exists := byID[normalSess.ID]["hidden"]; exists {
		t.Fatalf("GET /api/sessions normal entry must omit hidden: %v", byID[normalSess.ID])
	}

	// GET /api/sessions/{hiddenID} -> "hidden": true
	getHiddenRec := httptest.NewRecorder()
	mux.ServeHTTP(getHiddenRec, httptest.NewRequest(http.MethodGet, "/api/sessions/"+hiddenSess.ID, nil))
	if getHiddenRec.Code != http.StatusOK {
		t.Fatalf("GET /api/sessions/%s status=%d body=%s", hiddenSess.ID, getHiddenRec.Code, getHiddenRec.Body.String())
	}
	var gotHidden map[string]any
	if err := json.Unmarshal(getHiddenRec.Body.Bytes(), &gotHidden); err != nil {
		t.Fatalf("decode hidden session: %v", err)
	}
	if got, ok := gotHidden["hidden"].(bool); !ok || !got {
		t.Fatalf("GET /api/sessions/{hidden} missing hidden=true: %v", gotHidden)
	}

	// GET /api/sessions/{normalID} -> omits "hidden"
	getNormalRec := httptest.NewRecorder()
	mux.ServeHTTP(getNormalRec, httptest.NewRequest(http.MethodGet, "/api/sessions/"+normalSess.ID, nil))
	if getNormalRec.Code != http.StatusOK {
		t.Fatalf("GET /api/sessions/%s status=%d body=%s", normalSess.ID, getNormalRec.Code, getNormalRec.Body.String())
	}
	var gotNormal map[string]any
	if err := json.Unmarshal(getNormalRec.Body.Bytes(), &gotNormal); err != nil {
		t.Fatalf("decode normal session: %v", err)
	}
	if _, exists := gotNormal["hidden"]; exists {
		t.Fatalf("GET /api/sessions/{normal} must omit hidden: %v", gotNormal)
	}
}
