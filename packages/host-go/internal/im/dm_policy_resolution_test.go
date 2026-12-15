package im_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestBotDMPolicyBareUUIDAndPersistence(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "dm_policy.db")
	db, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		_ = db.Close()
		t.Fatalf("im.NewStore: %v", err)
	}
	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:          store,
		LocalMachineID: "mac-local-qa",
	})
	if err != nil {
		_ = db.Close()
		t.Fatalf("im.NewService: %v", err)
	}

	const rawBotID = "e2e-bot-uuid-1234"
	if _, err := svc.RegisterLocalBot(ctx, rawBotID, "e2ebot", "E2E Local Bot"); err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}

	handler := svc.Handler(im.HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: "http://127.0.0.1:48123",
	})

	// 1. GET with bare PA bot UUID resolves to bot_<uuid> and defaults to private.
	getReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:48123/api/im/bots/"+rawBotID+"/dm-policy", nil)
	getReq.Host = "127.0.0.1:48123"
	getReq.Header.Set("Origin", "http://127.0.0.1:48123")
	getRec := httptest.NewRecorder()
	handler.ServeHTTP(getRec, getReq)
	if getRec.Code != http.StatusOK {
		t.Fatalf("GET dm-policy bare UUID: expected 200, got %d: %s", getRec.Code, getRec.Body.String())
	}
	var got struct {
		Policy im.BotDMPolicy `json:"policy"`
	}
	if err := json.Unmarshal(getRec.Body.Bytes(), &got); err != nil {
		t.Fatalf("unmarshal GET: %v", err)
	}
	if got.Policy.Visibility != im.BotDMVisibilityPrivate || got.Policy.BotMemberID != "bot_"+rawBotID {
		t.Fatalf("unexpected initial policy: %+v", got.Policy)
	}

	// 2. PUT with bare PA bot UUID switches to public and persists across restart.
	putReq := httptest.NewRequest(
		http.MethodPut,
		"http://127.0.0.1:48123/api/im/bots/"+rawBotID+"/dm-policy",
		bytes.NewBufferString(`{"dm_visibility":"public","allowed_machine_ids":[]}`),
	)
	putReq.Host = "127.0.0.1:48123"
	putReq.Header.Set("Origin", "http://127.0.0.1:48123")
	putReq.Header.Set("Content-Type", "application/json")
	putRec := httptest.NewRecorder()
	handler.ServeHTTP(putRec, putReq)
	if putRec.Code != http.StatusOK {
		t.Fatalf("PUT dm-policy bare UUID: expected 200, got %d: %s", putRec.Code, putRec.Body.String())
	}

	svc.Close()
	_ = db.Close()

	// 3. Reopen database and verify policy persisted as public.
	db2, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath})
	if err != nil {
		t.Fatalf("sqlite.Open reopen: %v", err)
	}
	defer db2.Close()
	store2, err := im.NewStore(ctx, db2.Writer(), db2.Reader())
	if err != nil {
		t.Fatalf("im.NewStore reopen: %v", err)
	}
	svc2, err := im.NewService(ctx, im.ServiceOptions{
		Store:          store2,
		LocalMachineID: "mac-local-qa",
	})
	if err != nil {
		t.Fatalf("im.NewService reopen: %v", err)
	}
	defer svc2.Close()

	reloaded, err := svc2.GetBotDMPolicy(ctx, rawBotID)
	if err != nil {
		t.Fatalf("GetBotDMPolicy after restart: %v", err)
	}
	if reloaded.Visibility != im.BotDMVisibilityPublic {
		t.Fatalf("expected persisted public visibility, got %q", reloaded.Visibility)
	}
}
