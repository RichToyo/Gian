package im_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

type failingTestVault struct {
	err error
}

func (f failingTestVault) Seal(string, []byte) ([]byte, error) { return nil, f.err }
func (f failingTestVault) Open(string, []byte) ([]byte, error) { return nil, f.err }

func TestP2BUG01_DeriveDataDirProfileIDIsolation(t *testing.T) {
	base := t.TempDir()
	dirA := filepath.Join(base, "data-a")
	dirB := filepath.Join(base, "data-b")

	profA1 := im.DeriveDataDirProfileID(dirA)
	profA2 := im.DeriveDataDirProfileID(dirA + string(filepath.Separator))
	profB := im.DeriveDataDirProfileID(dirB)

	if !strings.HasPrefix(profA1, "dir-") || len(profA1) != 20 {
		t.Fatalf("expected dir-<16hex> profile ID, got %q", profA1)
	}
	if profA1 != profA2 {
		t.Fatalf("expected deterministic profile ID for same dir, got %q vs %q", profA1, profA2)
	}
	if profA1 == profB {
		t.Fatalf("expected isolated profile IDs for distinct data dirs, both got %q", profA1)
	}
	if got := im.DeriveDataDirProfileID(""); got != "default" {
		t.Fatalf("expected empty dataDir to fall back to default, got %q", got)
	}
}

func TestP2BUG01_MacOSKeychainVaultRealProbeNonInteractive(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS Keychain probe only runs on darwin")
	}
	dataDir := t.TempDir()
	profileID := im.DeriveDataDirProfileID(dataDir)
	serviceName := "io.gian.host.company-im.unit-test"
	account := "profile:" + profileID

	t.Cleanup(func() {
		_ = exec.Command("/usr/bin/security", "delete-generic-password", "-s", serviceName, "-a", account).Run()
	})

	ks := im.NewFileKeyStoreWithOptions(im.FileKeyStoreOptions{
		Path:        filepath.Join(dataDir, "im", "device-key.sealed"),
		ProfileID:   profileID,
		Vault:       im.NewMacOSKeychainVault(serviceName),
		TrustedRoot: dataDir,
	})

	if err := ks.CheckReady(); err != nil {
		t.Fatalf("real macOS Keychain CheckReady failed: %v", err)
	}
	pair, err := im.GenerateIdentityKeyPair()
	if err != nil {
		t.Fatalf("GenerateIdentityKeyPair: %v", err)
	}
	if err := ks.Save(pair); err != nil {
		t.Fatalf("real macOS Keychain Save failed: %v", err)
	}

	// Open with a fresh vault instance (empty in-memory cache) to prove real Keychain find-generic-password works non-interactively.
	ksReload := im.NewFileKeyStoreWithOptions(im.FileKeyStoreOptions{
		Path:        filepath.Join(dataDir, "im", "device-key.sealed"),
		ProfileID:   profileID,
		Vault:       im.NewMacOSKeychainVault(serviceName),
		TrustedRoot: dataDir,
	})
	loaded, err := ksReload.Load()
	if err != nil {
		t.Fatalf("real macOS Keychain Load failed: %v", err)
	}
	if loaded.PublicKeyBase64URL() != pair.PublicKeyBase64URL() {
		t.Fatalf("loaded pubkey mismatch: got %q want %q", loaded.PublicKeyBase64URL(), pair.PublicKeyBase64URL())
	}
}

func TestP2BUG02_EnrollPreflightPreventsBurningRemoteCodeOnNilOrFailingVault(t *testing.T) {
	ctx := context.Background()

	var enrollCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/enroll" {
			enrollCalls.Add(1)
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"device_id":"dev_burned","member_id":"mem_burned","member":{"id":"mem_burned","kind":"human","status":"active","handle":"alice","display_name":"Alice"}}`))
	}))
	defer srv.Close()

	cases := []struct {
		name  string
		vault im.KeyVault
	}{
		{name: "nil_vault", vault: nil},
		{name: "failing_vault", vault: failingTestVault{err: im.ErrVaultUnavailable}},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			enrollCalls.Store(0)
			dataDir := t.TempDir()
			db := openTestSQLite(t)
			st, err := im.NewStore(ctx, db.Writer(), db.Reader())
			if err != nil {
				t.Fatalf("NewStore: %v", err)
			}
			ks := im.NewFileKeyStoreWithOptions(im.FileKeyStoreOptions{
				Path:        filepath.Join(dataDir, "im", "device-key.sealed"),
				ProfileID:   im.DeriveDataDirProfileID(dataDir),
				Vault:       tc.vault,
				TrustedRoot: dataDir,
			})
			svc, err := im.NewService(ctx, im.ServiceOptions{
				Store:    st,
				KeyStore: ks,
			})
			if err != nil {
				t.Fatalf("NewService: %v", err)
			}
			defer svc.Close()

			_, err = svc.Enroll(ctx, im.EnrollInput{
				ServerURL:      srv.URL,
				EnrollmentCode: "one-time-code-1234",
				DeviceLabel:    "Test Mac",
			})
			if err == nil {
				t.Fatalf("expected Enroll to fail when vault is unavailable")
			}
			var he *im.HostError
			if !errors.As(err, &he) || he.Code != im.HostErrUnavailable || he.Status != http.StatusServiceUnavailable {
				t.Fatalf("expected 503 IM_UNAVAILABLE HostError, got %T %v", err, err)
			}
			if got := enrollCalls.Load(); got != 0 {
				t.Fatalf("P2-BUG-02 VIOLATION: remote /v1/enroll was called %d times despite unavailable local KeyStore/Vault!", got)
			}
		})
	}
}

func TestP2BUG06_CrossMachineBotMetadataPublishIngestAndRemoteDMEnforcement(t *testing.T) {
	ctx := context.Background()

	var mu sync.Mutex
	onboarded := map[string]im.WireMember{}
	onboardRequests := map[string]im.WireOnboardBotRequest{}
	botSeq := 0
	var sharedConv map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			var req im.WireEnrollRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			devID := "dev_" + req.EnrollmentCode
			memID := "mem_" + req.EnrollmentCode
			resp := map[string]any{
				"device_id": devID,
				"member_id": memID,
				"member": map[string]any{
					"id":           memID,
					"kind":         "human",
					"status":       "active",
					"handle":       req.EnrollmentCode,
					"display_name": req.DeviceLabel,
				},
			}
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(resp)

		case r.Method == http.MethodPost && r.URL.Path == "/v1/bots":
			var req im.WireOnboardBotRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			mu.Lock()
			botSeq++
			remoteID := "mem_bot_" + req.Handle
			hostDev := r.Header.Get(im.HeaderDeviceID)
			wm := im.WireMember{
				ID:           remoteID,
				Kind:         im.MemberKindBot,
				Status:       im.MemberStatusActive,
				Handle:       req.Handle,
				DisplayName:  req.DisplayName,
				HostDeviceID: &hostDev,
				Metadata:     req.Metadata,
			}
			onboarded[req.Handle] = wm
			onboardRequests[req.Handle] = req
			mu.Unlock()
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{"bot": wm})

		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			mu.Lock()
			members := []im.WireMember{
				{ID: "mem_alice", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "alice", DisplayName: "Alice"},
				{ID: "mem_bob", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "bob", DisplayName: "Bob"},
				{ID: "mem_carol", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "carol", DisplayName: "Carol"},
			}
			for _, wm := range onboarded {
				members = append(members, wm)
			}
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"members": members})

		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			mu.Lock()
			convs := []any{}
			if sharedConv != nil {
				convs = append(convs, map[string]any{"conversation": sharedConv})
			}
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"conversations": convs})

		case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations/dm":
			var req struct {
				PeerMemberID string `json:"peer_member_id"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			now := time.Now().UTC().Format(time.RFC3339Nano)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"conversation": map[string]any{
					"id":         "conv_dm_" + req.PeerMemberID,
					"kind":       "dm",
					"member_ids": []string{"mem_bob", req.PeerMemberID},
					"created_at": now,
				},
			})

		default:
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"events":[],"next_seq":0,"latest_seq":0,"has_more":false}`))
		}
	}))
	defer srv.Close()

	// 1. Peer A enrolls, registers PrivBot (private + allowlist ["dev_carol"]) and PubBot (public), and publishes both.
	dbA := openTestSQLite(t)
	stA, err := im.NewStore(ctx, dbA.Writer(), dbA.Reader())
	if err != nil {
		t.Fatalf("NewStore A: %v", err)
	}
	svcA, err := im.NewService(ctx, im.ServiceOptions{
		Store:          stA,
		KeyStore:       im.NewMemoryKeyStore(),
		LocalMachineID: "mac-alice",
	})
	if err != nil {
		t.Fatalf("NewService A: %v", err)
	}
	defer svcA.Close()

	if _, err := svcA.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.URL,
		EnrollmentCode: "alice",
		DeviceLabel:    "Alice Mac",
	}); err != nil {
		t.Fatalf("Enroll A: %v", err)
	}
	if _, err := svcA.RegisterLocalBot(ctx, "priv-1", "cloudprivbot", "CloudPrivBot"); err != nil {
		t.Fatalf("RegisterLocalBot priv: %v", err)
	}
	if _, err := svcA.SetBotDMPolicy(ctx, "bot_priv-1", im.BotDMPolicy{
		Visibility:        im.BotDMVisibilityPrivate,
		AllowedMachineIDs: []string{"dev_carol"},
	}); err != nil {
		t.Fatalf("SetBotDMPolicy priv: %v", err)
	}
	if _, err := svcA.RegisterLocalBot(ctx, "pub-1", "cloudpubbot", "CloudPubBot"); err != nil {
		t.Fatalf("RegisterLocalBot pub: %v", err)
	}
	if _, err := svcA.SetBotDMPolicy(ctx, "bot_pub-1", im.BotDMPolicy{
		Visibility: im.BotDMVisibilityPublic,
	}); err != nil {
		t.Fatalf("SetBotDMPolicy pub: %v", err)
	}

	if _, err := svcA.PublishBots(ctx, []string{"priv-1", "pub-1"}, true); err != nil {
		t.Fatalf("PublishBots A: %v", err)
	}

	// Verify WireOnboardBotRequest.Metadata was populated accurately for both bots.
	mu.Lock()
	privReq := onboardRequests["cloudprivbot"]
	pubReq := onboardRequests["cloudpubbot"]
	mu.Unlock()

	var privMeta, pubMeta struct {
		DMVisibility      string   `json:"dm_visibility"`
		AllowedMachineIDs []string `json:"allowed_machine_ids"`
		HostMachineID     string   `json:"host_machine_id"`
	}
	if err := json.Unmarshal(privReq.Metadata, &privMeta); err != nil {
		t.Fatalf("expected valid metadata JSON on private bot publish, got %q: %v", string(privReq.Metadata), err)
	}
	if privMeta.DMVisibility != "private" || privMeta.HostMachineID != "dev_alice" || len(privMeta.AllowedMachineIDs) != 1 || privMeta.AllowedMachineIDs[0] != "dev_carol" {
		t.Fatalf("unexpected private bot published metadata: %+v", privMeta)
	}
	if err := json.Unmarshal(pubReq.Metadata, &pubMeta); err != nil {
		t.Fatalf("expected valid metadata JSON on public bot publish, got %q: %v", string(pubReq.Metadata), err)
	}
	if pubMeta.DMVisibility != "public" || pubMeta.HostMachineID != "dev_alice" {
		t.Fatalf("unexpected public bot published metadata: %+v", pubMeta)
	}

	// 2. Peer B (unauthorized machine) enrolls and pulls remote members.
	dbB := openTestSQLite(t)
	stB, err := im.NewStore(ctx, dbB.Writer(), dbB.Reader())
	if err != nil {
		t.Fatalf("NewStore B: %v", err)
	}
	svcB, err := im.NewService(ctx, im.ServiceOptions{
		Store:          stB,
		KeyStore:       im.NewMemoryKeyStore(),
		LocalMachineID: "mac-bob",
	})
	if err != nil {
		t.Fatalf("NewService B: %v", err)
	}
	defer svcB.Close()

	if _, err := svcB.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.URL,
		EnrollmentCode: "bob",
		DeviceLabel:    "Bob Mac",
	}); err != nil {
		t.Fatalf("Enroll B: %v", err)
	}

	// Verify persisted remote bot DM policy on Peer B.
	polPrivB, err := svcB.Store().GetBotDMPolicy(ctx, "mem_bot_cloudprivbot")
	if err != nil || polPrivB.Visibility != im.BotDMVisibilityPrivate || polPrivB.HostMachineID != "dev_alice" {
		t.Fatalf("expected Peer B to persist private DM policy for remote PrivBot, got %+v err=%v", polPrivB, err)
	}
	polPubB, err := svcB.Store().GetBotDMPolicy(ctx, "mem_bot_cloudpubbot")
	if err != nil || polPubB.Visibility != im.BotDMVisibilityPublic {
		t.Fatalf("expected Peer B to persist public DM policy for remote PubBot, got %+v err=%v", polPubB, err)
	}

	// Peer B directory MUST hide remote private bot (not yet in a shared channel) and show remote public bot.
	memsB, err := svcB.ListMembers(ctx)
	if err != nil {
		t.Fatalf("ListMembers B: %v", err)
	}
	var seesPriv, seesPub bool
	for _, m := range memsB.Members {
		if m.ID == "mem_bot_cloudprivbot" {
			seesPriv = true
		}
		if m.ID == "mem_bot_cloudpubbot" {
			seesPub = true
		}
	}
	if seesPriv {
		t.Fatalf("Peer B MUST hide remote private bot before shared channel membership")
	}
	if !seesPub {
		t.Fatalf("Peer B MUST see remote public bot in members directory")
	}

	// Peer B OpenDM to remote private bot MUST be blocked with 403 IM_LOCAL_ONLY even against Gian-IM v0.1!
	_, err = svcB.OpenDM(ctx, "mem_bot_cloudprivbot")
	var he *im.HostError
	if !errors.As(err, &he) || he.Code != im.HostErrLocalOnly || he.Status != http.StatusForbidden {
		t.Fatalf("expected 403 IM_LOCAL_ONLY when Peer B opens DM to remote private bot, got %v", err)
	}
	// Peer B OpenDM to remote public bot MUST succeed.
	if _, err := svcB.OpenDM(ctx, "mem_bot_cloudpubbot"); err != nil {
		t.Fatalf("expected Peer B OpenDM to remote public bot to succeed, got %v", err)
	}

	// 3. Peer C (explicitly allowlisted device "dev_carol") MUST be able to discover and DM remote PrivBot.
	dbC := openTestSQLite(t)
	stC, err := im.NewStore(ctx, dbC.Writer(), dbC.Reader())
	if err != nil {
		t.Fatalf("NewStore C: %v", err)
	}
	svcC, err := im.NewService(ctx, im.ServiceOptions{
		Store:          stC,
		KeyStore:       im.NewMemoryKeyStore(),
		LocalMachineID: "mac-carol",
	})
	if err != nil {
		t.Fatalf("NewService C: %v", err)
	}
	defer svcC.Close()

	if _, err := svcC.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.URL,
		EnrollmentCode: "carol",
		DeviceLabel:    "Carol Mac",
	}); err != nil {
		t.Fatalf("Enroll C: %v", err)
	}
	if _, err := svcC.OpenDM(ctx, "mem_bot_cloudprivbot"); err != nil {
		t.Fatalf("expected allowlisted Peer C OpenDM to remote private bot to succeed, got %v", err)
	}

	// 4. Verify shared channel makes remote private bot visible in channel members on Peer B while DM remains blocked.
	mu.Lock()
	sharedConv = map[string]any{
		"id":         "conv_shared_p2bug06",
		"kind":       "channel",
		"name":       "shared-room",
		"member_ids": []string{"mem_alice", "mem_bob", "mem_bot_cloudprivbot"},
		"created_at": time.Now().UTC().Format(time.RFC3339Nano),
	}
	mu.Unlock()
	if err := svcB.PullRemoteState(ctx); err != nil {
		t.Fatalf("PullRemoteState B after shared channel: %v", err)
	}
	chMembers, err := svcB.ListChannelMembers(ctx, "conv_shared_p2bug06")
	if err != nil {
		t.Fatalf("ListChannelMembers B: %v", err)
	}
	foundPrivInChannel := false
	for _, m := range chMembers {
		if m.ID == "mem_bot_cloudprivbot" {
			foundPrivInChannel = true
		}
	}
	if !foundPrivInChannel {
		t.Fatalf("expected remote private bot to be visible inside shared channel on Peer B")
	}
	if _, err := svcB.OpenDM(ctx, "mem_bot_cloudprivbot"); !errors.As(err, &he) || he.Code != im.HostErrLocalOnly {
		t.Fatalf("expected DM to remote private bot to remain IM_LOCAL_ONLY even after joining shared channel, got %v", err)
	}
}
