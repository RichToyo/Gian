package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imv2"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestM4M5RuntimeIMV2FlagRouting(t *testing.T) {
	ctx := context.Background()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	t.Run("explicit_opt_out_uses_v1", func(t *testing.T) {
		dir := t.TempDir()
		db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "gian-v2.db"), LogWriter: io.Discard})
		if err != nil {
			t.Fatalf("open db: %v", err)
		}
		defer func() { _ = db.Close() }()

		cfg, err := config.LoadFromEnv(func(k string) (string, bool) {
			switch k {
			case config.EnvDataDir:
				return dir, true
			case config.EnvPort:
				return "8991", true
			case config.EnvIMV2Enabled:
				return "0", true
			default:
				return "", false
			}
		})
		if err != nil {
			t.Fatalf("LoadFromEnv: %v", err)
		}
		rt, err := newM4M5Runtime(ctx, cfg, cfg.DesktopOrigin(), db, bus.New(), nil, nil, nil, logger)
		if err != nil {
			t.Fatalf("newM4M5Runtime: %v", err)
		}
		defer func() { _ = rt.Close(ctx) }()

		if rt.IM == nil || rt.IMV2 != nil {
			t.Fatalf("expected V1 active when GIAN_IM_V2_ENABLED=0, got IM=%v IMV2=%v", rt.IM != nil, rt.IMV2 != nil)
		}
		mux := http.NewServeMux()
		rt.RegisterIMRoutes(mux)
		rt.RegisterExtraRoutes(mux)

		// V1 /api/im/working succeeds with 200 (not 501).
		req := httptest.NewRequest("GET", cfg.DesktopOrigin()+"/api/im/working?conversation_id=nonexistent", nil)
		req.Host = cfg.ListenAddr()
		req.Header.Set("Origin", cfg.DesktopOrigin())
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code == http.StatusNotImplemented {
			t.Fatalf("V1 mode unexpectedly returned 501 for /api/im/working")
		}
	})

	t.Run("default_on_routes_to_v2", func(t *testing.T) {
		dir := t.TempDir()
		db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "gian-v2.db"), LogWriter: io.Discard})
		if err != nil {
			t.Fatalf("open db: %v", err)
		}
		defer func() { _ = db.Close() }()

		cfg, err := config.LoadFromEnv(func(k string) (string, bool) {
			switch k {
			case config.EnvDataDir:
				return dir, true
			case config.EnvPort:
				return "8992", true
			default:
				return "", false
			}
		})
		if err != nil {
			t.Fatalf("LoadFromEnv: %v", err)
		}
		if !cfg.IMV2Enabled {
			t.Fatalf("expected IMV2Enabled=true by default")
		}
		rt, err := newM4M5Runtime(ctx, cfg, cfg.DesktopOrigin(), db, bus.New(), nil, nil, nil, logger)
		if err != nil {
			t.Fatalf("newM4M5Runtime v2: %v", err)
		}
		defer func() { _ = rt.Close(ctx) }()

		if rt.IMV2 == nil || rt.IM != nil {
			t.Fatalf("expected V2 active by default, got IM=%v IMV2=%v", rt.IM != nil, rt.IMV2 != nil)
		}
		mux := http.NewServeMux()
		rt.RegisterIMRoutes(mux)
		rt.RegisterExtraRoutes(mux)

		do := func(method, path string, body any) *httptest.ResponseRecorder {
			var r io.Reader
			if body != nil {
				raw, _ := json.Marshal(body)
				r = bytes.NewReader(raw)
			}
			req := httptest.NewRequest(method, cfg.DesktopOrigin()+path, r)
			req.Host = cfg.ListenAddr()
			req.Header.Set("Origin", cfg.DesktopOrigin())
			if body != nil {
				req.Header.Set("Content-Type", "application/json")
			}
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			return rec
		}

		// Create channel, send, edit (must succeed with 200, not 501), react (must return envelope).
		cr := do("POST", "/api/im/conversations", map[string]any{"name": "v2-room"})
		if cr.Code != http.StatusCreated {
			t.Fatalf("create channel: %d %s", cr.Code, cr.Body.String())
		}
		var crOut struct {
			Conversation struct {
				ID string `json:"id"`
			} `json:"conversation"`
		}
		_ = json.Unmarshal(cr.Body.Bytes(), &crOut)
		cid := crOut.Conversation.ID

		sr := do("POST", "/api/im/conversations/"+cid+"/messages", map[string]any{"body": "orig"})
		if sr.Code != http.StatusCreated {
			t.Fatalf("send: %d %s", sr.Code, sr.Body.String())
		}
		var srOut struct {
			Message struct {
				ID string `json:"id"`
			} `json:"message"`
		}
		_ = json.Unmarshal(sr.Body.Bytes(), &srOut)
		mid := srOut.Message.ID

		er := do("PATCH", "/api/im/conversations/"+cid+"/messages/"+mid, map[string]any{"body": "edited"})
		if er.Code != http.StatusOK {
			t.Fatalf("expected 200 on V2 edit, got %d %s", er.Code, er.Body.String())
		}

		rr := do("POST", "/api/im/conversations/"+cid+"/messages/"+mid+"/reactions", map[string]any{"emoji": "🎉", "on": true})
		if rr.Code != http.StatusOK {
			t.Fatalf("reaction: %d %s", rr.Code, rr.Body.String())
		}
		var rrOut map[string]any
		_ = json.Unmarshal(rr.Body.Bytes(), &rrOut)
		if _, hasKey := rrOut["reactions"]; !hasKey {
			t.Fatalf("expected {reactions: [...]} envelope, got %s", rr.Body.String())
		}

		// Working bar endpoint returns 200 OK (zero 501 routes remain).
		wr := do("GET", "/api/im/working?conversation_id="+cid, nil)
		if wr.Code != http.StatusOK {
			t.Fatalf("expected 200 on V2 /api/im/working, got %d %s", wr.Code, wr.Body.String())
		}

		// PA channels directory is powered by imv2.PABridge and exposes canSendOffline.
		paDir := do("GET", "/api/pa/channels", nil)
		if paDir.Code != http.StatusOK {
			t.Fatalf("expected 200 on /api/pa/channels, got %d %s", paDir.Code, paDir.Body.String())
		}
		if rt.IMV2Bridge == nil {
			t.Fatalf("expected IMV2Bridge to be wired when IMV2Enabled=true")
		}
		if got, want := rt.IMV2.LocalHostID(), im.DeriveDataDirProfileID(dir); got != want {
			t.Fatalf("standalone LocalHostID=%q, want stable profile ID %q", got, want)
		}
	})
}

func TestIMV2AutoImportsLocalV1HistoryReadOnly(t *testing.T) {
	ctx := context.Background()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "gian-v2.db")

	db, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath, LogWriter: io.Discard})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer func() { _ = db.Close() }()

	// Seed a legacy V1 conversation and message in gian-v2.db using the real V1 schema.
	v1Store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("init v1 store: %v", err)
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO im_members(id, kind, handle, display_name, status, is_local, created_at, updated_at)
		VALUES (?, 'human', 'owner', 'Owner', 'active', 1, ?, ?);
		INSERT INTO im_conversations(id, kind, name, topic, created_at, updated_at)
		VALUES ('conv_legacy_1', 'channel', 'legacy-channel', 'preserved on upgrade', ?, ?);
		INSERT INTO im_conversation_members(conversation_id, member_id, role, joined_at)
		VALUES ('conv_legacy_1', ?, 'admin', ?);
		INSERT INTO im_messages(id, conversation_id, sender_member_id, client_msg_id, body, mentions_json, reactions_json, created_at)
		VALUES ('msg_legacy_1', 'conv_legacy_1', ?, 'cmsg_legacy_1', 'hello from v1', '[]', '[]', ?);
	`, imv2.DefaultLocalOwnerID, now, now, now, now, imv2.DefaultLocalOwnerID, now, imv2.DefaultLocalOwnerID, now); err != nil {
		t.Fatalf("seed legacy v1 data: %v", err)
	}

	cfg := config.Config{Host: "127.0.0.1", Port: 8993, DataDir: dir, IMV2Enabled: true}
	rt1, err := newM4M5Runtime(ctx, cfg, cfg.DesktopOrigin(), db, bus.New(), nil, nil, nil, logger)
	if err != nil {
		t.Fatalf("newM4M5Runtime first start: %v", err)
	}
	convs, err := rt1.IMV2.Client().ListConversations(ctx, rt1.IMV2.CompanyID())
	if err != nil {
		t.Fatalf("ListConversations: %v", err)
	}
	if len(convs) != 1 || convs[0].Name != "legacy-channel" {
		t.Fatalf("expected 1 auto-imported conversation named legacy-channel, got %+v", convs)
	}
	msgs, err := rt1.IMV2.Client().ListMessages(ctx, convs[0].ID, "")
	if err != nil {
		t.Fatalf("ListMessages: %v", err)
	}
	if len(msgs) != 1 || msgs[0].Body != "hello from v1" {
		t.Fatalf("expected 1 auto-imported message, got %+v", msgs)
	}
	_ = rt1.Close(ctx)

	// Verify V1 store data is completely intact and a second startup is idempotent.
	v1Page, err := v1Store.ListMessages(ctx, "conv_legacy_1", "", im.Page{Limit: 50})
	if err != nil || len(v1Page.Messages) != 1 || v1Page.Messages[0].Body != "hello from v1" {
		t.Fatalf("V1 DB mutated or unreadable after auto-import: msgs=%+v err=%v", v1Page.Messages, err)
	}

	rt2, err := newM4M5Runtime(ctx, cfg, cfg.DesktopOrigin(), db, bus.New(), nil, nil, nil, logger)
	if err != nil {
		t.Fatalf("newM4M5Runtime second start: %v", err)
	}
	defer func() { _ = rt2.Close(ctx) }()
	convs2, err := rt2.IMV2.Client().ListConversations(ctx, rt2.IMV2.CompanyID())
	if err != nil || len(convs2) != 1 {
		t.Fatalf("expected idempotent 1 conversation on restart, got %+v err=%v", convs2, err)
	}
	msgs2, err := rt2.IMV2.Client().ListMessages(ctx, convs2[0].ID, "")
	if err != nil || len(msgs2) != 1 {
		t.Fatalf("expected idempotent 1 message on restart, got %+v err=%v", msgs2, err)
	}
}

func TestIMV2EnrolledUpgradeFetchesCompanyIDFromMe(t *testing.T) {
	ctx := context.Background()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	dir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "gian-v2.db"), LogWriter: io.Discard})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer func() { _ = db.Close() }()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/me":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"company_id": "comp_upgraded_080",
				"member": map[string]any{
					"id":           "mem_owner_1",
					"handle":       "owner",
					"display_name": "Owner",
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			_ = json.NewEncoder(w).Encode(map[string]any{"members": []any{}})
		case r.Method == http.MethodGet && r.URL.Path == "/v2/events":
			_ = json.NewEncoder(w).Encode(map[string]any{"events": []any{}})
		case r.Method == http.MethodGet && r.URL.Path == "/v2/conversations":
			_ = json.NewEncoder(w).Encode(map[string]any{"conversations": []any{}})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	// Seed enrolled V1 account with empty CompanyID and valid sealed device key.
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	imStore, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("im.NewStore: %v", err)
	}
	keyStore := im.NewFileKeyStoreWithOptions(im.FileKeyStoreOptions{
		Path:        filepath.Join(dir, "im", "device-key.sealed"),
		ProfileID:   im.DeriveDataDirProfileID(dir),
		Vault:       im.NewMacOSKeychainVault(""),
		TrustedRoot: dir,
	})
	if err := keyStore.Save(im.IdentityKeyPair{PublicKey: pub, PrivateKey: priv}); err != nil {
		t.Fatalf("save key: %v", err)
	}
	if err := imStore.SaveAccount(ctx, im.AccountRecord{
		State:             im.AccountStateEnrolled,
		ServerURL:         srv.URL,
		EnrollmentID:      "enr_legacy_1",
		DeviceID:          "dev_legacy_1",
		DeviceLabel:       "MacBook",
		MemberID:          "mem_owner_1",
		MemberHandle:      "owner",
		MemberDisplayName: "Owner",
		CompanyID:         "", // Empty in legacy V1 enrollment
	}); err != nil {
		t.Fatalf("save account: %v", err)
	}

	cfg := config.Config{Host: "127.0.0.1", Port: 8994, DataDir: dir, IMV2Enabled: true}
	rt, err := newM4M5Runtime(ctx, cfg, cfg.DesktopOrigin(), db, bus.New(), nil, nil, nil, logger)
	if err != nil {
		t.Fatalf("newM4M5Runtime: %v", err)
	}
	defer func() { _ = rt.Close(ctx) }()

	if rt.IMV2 == nil || rt.IMV2.Mode() != imv2.ModeRemote {
		t.Fatalf("expected IMV2 remote mode for enrolled V1 upgrade, got %v", rt.IMV2)
	}

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if rt.IMV2.CompanyID() == "comp_upgraded_080" {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if got := rt.IMV2.CompanyID(); got != "comp_upgraded_080" {
		t.Fatalf("expected company_id fetched from GET /v1/me = comp_upgraded_080, got %q", got)
	}

	// Verify it was persisted back into gian-v2.db account record.
	acc, err := imStore.GetAccount(ctx)
	if err != nil || acc == nil || acc.CompanyID != "comp_upgraded_080" {
		t.Fatalf("expected persisted account CompanyID=comp_upgraded_080, got %+v err=%v", acc, err)
	}
}

func TestConfigLoadFromEnvIMV2(t *testing.T) {
	cfgDefault, err := config.LoadFromEnv(func(string) (string, bool) { return "", false })
	if err != nil {
		t.Fatalf("default LoadFromEnv: %v", err)
	}
	if !cfgDefault.IMV2Enabled || cfgDefault.IMV2RemoteURL != "" {
		t.Fatalf("expected IMV2 enabled by default, got enabled=%v url=%q", cfgDefault.IMV2Enabled, cfgDefault.IMV2RemoteURL)
	}

	for _, offVal := range []string{"0", "false", "off", "no"} {
		cfgOff, err := config.LoadFromEnv(func(k string) (string, bool) {
			if k == "GIAN_IM_V2_ENABLED" {
				return offVal, true
			}
			return "", false
		})
		if err != nil {
			t.Fatalf("opt-out LoadFromEnv(%q): %v", offVal, err)
		}
		if cfgOff.IMV2Enabled {
			t.Fatalf("expected IMV2 disabled for %q", offVal)
		}
	}

	env := map[string]string{
		"GIAN_IM_V2_ENABLED":    "1",
		"GIAN_IM_V2_REMOTE_URL": "http://127.0.0.1:18080",
	}
	cfgOn, err := config.LoadFromEnv(func(k string) (string, bool) { v, ok := env[k]; return v, ok })
	if err != nil {
		t.Fatalf("enabled LoadFromEnv: %v", err)
	}
	if !cfgOn.IMV2Enabled || cfgOn.IMV2RemoteURL != "http://127.0.0.1:18080" {
		t.Fatalf("unexpected IMV2 config: %+v", cfgOn)
	}
}
