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
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"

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

func TestIMV2PersistedEnrollmentFallsBackToLocalWithZeroNetworkCalls(t *testing.T) {
	ctx := context.Background()
	var logBuf bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelInfo}))
	dir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "gian-v2.db"), LogWriter: io.Discard})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer func() { _ = db.Close() }()

	var serverHits atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		serverHits.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer srv.Close()

	// Seed enrolled V1 account and valid sealed device key on disk.
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	imStore, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("im.NewStore: %v", err)
	}
	keyPath := filepath.Join(dir, "im", "device-key.sealed")
	keyStore := im.NewFileKeyStoreWithOptions(im.FileKeyStoreOptions{
		Path:        keyPath,
		ProfileID:   im.DeriveDataDirProfileID(dir),
		Vault:       im.NewMacOSKeychainVault(""),
		TrustedRoot: dir,
	})
	if err := keyStore.Save(im.IdentityKeyPair{PublicKey: pub, PrivateKey: priv}); err != nil {
		t.Fatalf("save key: %v", err)
	}
	keyBytesBefore, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatalf("read key file: %v", err)
	}
	if err := imStore.SaveAccount(ctx, im.AccountRecord{
		State:             im.AccountStateEnrolled,
		ServerURL:         srv.URL,
		EnrollmentID:      "enr_legacy_1",
		DeviceID:          "dev_legacy_1",
		DeviceLabel:       "Test Host",
		MemberID:          "mem_owner_1",
		MemberHandle:      "owner",
		MemberDisplayName: "Owner",
		CompanyID:         "comp_legacy_1",
	}); err != nil {
		t.Fatalf("save account: %v", err)
	}

	cfg := config.Config{Host: "127.0.0.1", Port: 8994, DataDir: dir, IMV2Enabled: true, IMV2RemoteURL: srv.URL}
	rt, err := newM4M5Runtime(ctx, cfg, cfg.DesktopOrigin(), db, bus.New(), nil, nil, nil, logger)
	if err != nil {
		t.Fatalf("newM4M5Runtime: %v", err)
	}
	defer func() { _ = rt.Close(ctx) }()

	time.Sleep(100 * time.Millisecond)

	if rt.IMV2 == nil || rt.IMV2.Mode() != imv2.ModeLocal {
		t.Fatalf("expected IMV2 local mode for persisted enrollment, got %v", rt.IMV2)
	}
	if got := rt.IMV2.CompanyID(); got != imv2.DefaultLocalCompanyID {
		t.Fatalf("CompanyID() = %q, want %q", got, imv2.DefaultLocalCompanyID)
	}
	if got := serverHits.Load(); got != 0 {
		t.Fatalf("expected 0 calls to retired company server, got %d", got)
	}
	if count := strings.Count(logBuf.String(), "ignoring retired Company IM enrollment"); count != 1 {
		t.Fatalf("expected 1 retired enrollment log line, got %d; logs=%q", count, logBuf.String())
	}

	// Verify saved enrollment record and sealed key file were NOT deleted or mutated.
	acc, err := imStore.GetAccount(ctx)
	if err != nil || acc == nil {
		t.Fatalf("GetAccount after startup: acc=%+v err=%v", acc, err)
	}
	if acc.State != im.AccountStateEnrolled || acc.ServerURL != srv.URL || acc.CompanyID != "comp_legacy_1" {
		t.Fatalf("expected persisted account preserved intact, got %+v", acc)
	}
	keyBytesAfter, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatalf("expected sealed key file preserved on disk: %v", err)
	}
	if !bytes.Equal(keyBytesBefore, keyBytesAfter) {
		t.Fatalf("expected sealed key file unchanged on disk")
	}

	// Verify local send/read works.
	owner := rt.IMV2.LocalOwner()
	ch, err := rt.IMV2.Client().CreateConversation(ctx, contract.CreateConversationCmd{
		OpID:      "op-host-local-ch",
		Actor:     owner,
		CompanyID: rt.IMV2.CompanyID(),
		Kind:      contract.Channel,
		Name:      "local-fallback",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	if _, err := rt.IMV2.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    "cmsg-host-local-1",
		Actor:          owner,
		ConversationID: ch.ID,
		Body:           "local message works",
	}); err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	msgs, err := rt.IMV2.Client().ListMessages(ctx, ch.ID, "")
	if err != nil || len(msgs) != 1 || msgs[0].Body != "local message works" {
		t.Fatalf("ListMessages = %+v err=%v", msgs, err)
	}
	if got := serverHits.Load(); got != 0 {
		t.Fatalf("expected 0 server calls after local send/read, got %d", got)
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

func TestRemoteBotSummaryFallbackLabelIsRemote(t *testing.T) {
	summary := remoteBotSummaryFromEntry(im.RemoteBotDirectoryEntry{
		Member: im.Member{
			ID:          "mem_remote_unlabeled",
			Kind:        im.MemberKindBot,
			Status:      im.MemberStatusActive,
			Handle:      "helper",
			DisplayName: "Helper Bot",
		},
		Connected: true,
	})
	if summary["environmentName"] != "Remote" {
		t.Fatalf("environmentName = %q, want %q", summary["environmentName"], "Remote")
	}
	if summary["environmentId"] == "company-im" || summary["environmentName"] == "Company IM" {
		t.Fatalf("unexpected legacy Company IM fallback in summary: %+v", summary)
	}
}
