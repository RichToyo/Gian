package im_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/httpapi"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

// P0-1: Cross-company message disclosure when Company A's channel-create response is blocked,
// A is unenrolled, B is enrolled, and A's blocked HTTP handler is released.
func TestRegressionP0_1_CrossCompanyBlockedCreateNoDisclosure(t *testing.T) {
	ctx := context.Background()

	// Company A server that blocks POST /v1/conversations until released.
	blockCh := make(chan struct{})
	inFlightEntered := make(chan struct{}, 1)
	srvA := newMockGianIMServer(t, "ENR-COMP-A")
	origHandlerA := srvA.server.Config.Handler
	srvA.server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/v1/conversations" {
			select {
			case inFlightEntered <- struct{}{}:
			default:
			}
			select {
			case <-blockCh:
			case <-r.Context().Done():
				return
			}
		}
		origHandlerA.ServeHTTP(w, r)
	})

	// Company B server that records every incoming request body to verify zero leakage.
	srvB := newMockGianIMServer(t, "ENR-COMP-B")
	var bBodiesMu sync.Mutex
	var bCapturedBodies []string
	origHandlerB := srvB.server.Config.Handler
	srvB.server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		r.Body = io.NopCloser(bytes.NewReader(raw))
		if len(raw) > 0 {
			bBodiesMu.Lock()
			bCapturedBodies = append(bCapturedBodies, string(raw))
			bBodiesMu.Unlock()
		}
		origHandlerB.ServeHTTP(w, r)
	})

	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:           store,
		KeyStore:        im.NewMemoryKeyStore(),
		WSBaseBackoff:   30 * time.Millisecond,
		OutboxBaseDelay: 30 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	svc.Start(ctx)
	defer svc.Close()

	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL:      srvA.server.URL,
		EnrollmentCode: "ENR-COMP-A",
		DeviceLabel:    "Mac",
	}); err != nil {
		t.Fatalf("Enroll A: %v", err)
	}

	// Create channel on A (blocks on server) + queue confidential message for A.
	chA, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "company-a-secret"})
	if err != nil {
		t.Fatalf("CreateChannel A: %v", err)
	}
	if _, err := svc.SendMessage(ctx, chA.ID, im.SendInput{
		Body:        "TOP_SECRET_COMPANY_A_PAYLOAD",
		ClientMsgID: "cmsg-secret-a",
	}); err != nil {
		t.Fatalf("SendMessage A: %v", err)
	}

	// Wait until outbox worker actually hits Company A's blocked channel-create endpoint.
	select {
	case <-inFlightEntered:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for A's channel-create in-flight request")
	}

	// Unenroll Company A (must cancel & drain in-flight workers cleanly), then enroll Company B!
	if _, err := svc.Unenroll(ctx, true); err != nil {
		t.Fatalf("Unenroll A: %v", err)
	}
	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL:      srvB.server.URL,
		EnrollmentCode: "ENR-COMP-B",
		DeviceLabel:    "Mac",
	}); err != nil {
		t.Fatalf("Enroll B: %v", err)
	}
	close(blockCh)

	// Force outbox flush on B and wait briefly to ensure zero stale items hit B.
	_, _ = svc.FlushOutbox(ctx)
	time.Sleep(100 * time.Millisecond)

	bBodiesMu.Lock()
	defer bBodiesMu.Unlock()
	for _, body := range bCapturedBodies {
		if strings.Contains(body, "TOP_SECRET_COMPANY_A_PAYLOAD") || strings.Contains(body, "company-a-secret") {
			t.Fatalf("P0-1 VIOLATION: Company A data leaked to Company B: %s", body)
		}
	}
}

// P0-2: Unenroll purges all company history & Browse/Join/ListMessages cannot read old company rooms.
func TestRegressionP0_2_UnenrollPurgesCompanyHistoryAndBlocksBrowseJoin(t *testing.T) {
	ctx := context.Background()
	srv := newMockGianIMServer(t, "ENR-PURGE-1")
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:    store,
		KeyStore: im.NewMemoryKeyStore(),
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.server.URL,
		EnrollmentCode: "ENR-PURGE-1",
		DeviceLabel:    "Mac",
	}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}

	ch, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "private-finance"})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	if _, err := svc.SendMessage(ctx, ch.ID, im.SendInput{Body: "Q4 confidential numbers"}); err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	if _, err := svc.FlushOutbox(ctx); err != nil {
		t.Fatalf("FlushOutbox: %v", err)
	}

	// Also verify company channel JoinChannel requires authoritative server acceptance while enrolled.
	unjoinedName := "board-only"
	if err := store.UpsertConversationScoped(ctx, im.Conversation{
		ID:        "conv_board_secret",
		RemoteID:  "conv_board_secret",
		Kind:      im.ConversationKindChannel,
		Name:      &unjoinedName,
		MemberIDs: []string{"mem_teammate"},
		CreatedAt: im.FormatTimestamp(time.Now()),
		SyncState: im.SyncStateSynced,
	}, "mem_teammate", im.ScopeCompany, svc.Client().EnrollmentID()); err != nil {
		t.Fatalf("seed board channel: %v", err)
	}
	// Server does not have conv_board_secret -> JoinChannel MUST fail closed instead of granting local history!
	if _, jerr := svc.JoinChannel(ctx, "conv_board_secret"); jerr == nil {
		t.Fatalf("expected company JoinChannel without authoritative server confirmation to fail")
	}

	// Unenroll MUST purge all company channels, messages, and remote members.
	if _, err := svc.Unenroll(ctx, true); err != nil {
		t.Fatalf("Unenroll: %v", err)
	}

	browsed, err := svc.BrowseChannels(ctx)
	if err != nil {
		t.Fatalf("BrowseChannels: %v", err)
	}
	if len(browsed) != 0 {
		t.Fatalf("P0-2 VIOLATION: BrowseChannels returned %d company channels after unenroll", len(browsed))
	}
	if _, err := svc.JoinChannel(ctx, ch.ID); err == nil {
		t.Fatalf("P0-2 VIOLATION: JoinChannel succeeded on purged company channel")
	}
	if _, err := svc.ListMessages(ctx, ch.ID, im.Page{Limit: 50}); err == nil {
		t.Fatalf("P0-2 VIOLATION: ListMessages succeeded on purged company channel")
	}
}

// P1-1: WS is wake-hint only; SyncEvents commits receipt+projection+checkpoint atomically,
// rolling back checkpoint advancement on injected INSERT failure so retry recovers the message.
func TestRegressionP1_1_WSHintOnlyAndAtomicSyncRollbackOnInsertFail(t *testing.T) {
	ctx := context.Background()
	srv := newMockGianIMServer(t, "ENR-P1-1")
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:    store,
		KeyStore: im.NewMemoryKeyStore(),
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.server.URL,
		EnrollmentCode: "ENR-P1-1",
		DeviceLabel:    "Mac",
	}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	remoteConv, _, err := svc.Client().CreateChannel(ctx, im.WireCreateChannelRequest{
		Name:      "atomic-sync",
		MemberIDs: []string{"mem_teammate"},
	}, "p1-1-ch")
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	if _, err := svc.SyncEvents(ctx); err != nil {
		t.Fatalf("initial SyncEvents: %v", err)
	}
	accBefore, _ := store.GetAccount(ctx)

	// Inject SQLite BEFORE INSERT failure on im_messages for a specific body.
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER fail_msg_insert BEFORE INSERT ON im_messages
		WHEN NEW.body = 'MUST_NOT_BE_DROPPED'
		BEGIN
			SELECT RAISE(ABORT, 'injected message insert failure');
		END;
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}

	msg := srv.injectRemoteMessage(remoteConv.ID, "mem_teammate", "MUST_NOT_BE_DROPPED", false)
	if _, err := svc.SyncEvents(ctx); err == nil {
		t.Fatalf("expected SyncEvents to fail on injected message INSERT abort")
	}

	// Checkpoint MUST NOT have advanced past accBefore.LastEventSeq!
	accMid, _ := store.GetAccount(ctx)
	if accMid.LastEventSeq != accBefore.LastEventSeq {
		t.Fatalf("P1-1 VIOLATION: checkpoint advanced %d -> %d despite message INSERT failure",
			accBefore.LastEventSeq, accMid.LastEventSeq)
	}

	// Remove trigger -> retry SyncEvents -> message MUST be recovered and encrypted receipt stored!
	if _, err := db.Writer().ExecContext(ctx, `DROP TRIGGER fail_msg_insert;`); err != nil {
		t.Fatalf("drop trigger: %v", err)
	}
	if _, err := svc.SyncEvents(ctx); err != nil {
		t.Fatalf("retry SyncEvents failed: %v", err)
	}
	recovered, err := store.GetMessage(ctx, msg.ID)
	if err != nil || recovered == nil || recovered.Body != "MUST_NOT_BE_DROPPED" {
		t.Fatalf("P1-1 VIOLATION: message missing after retry: %+v err=%v", recovered, err)
	}
	var encLen int
	if err := db.Reader().QueryRowContext(ctx, `
		SELECT LENGTH(payload_encrypted) FROM im_sync_receipts WHERE message_id = ?
	`, msg.ID).Scan(&encLen); err != nil || encLen == 0 {
		t.Fatalf("expected non-empty encrypted sync receipt payload, err=%v len=%d", err, encLen)
	}
}

// P1-2: Entity and outbox writes commit atomically in ONE transaction; outbox failure rolls back entity.
func TestRegressionP1_2_AtomicEntityAndOutboxRollback(t *testing.T) {
	ctx := context.Background()
	srv := newMockGianIMServer(t, "ENR-P1-2")
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:    store,
		KeyStore: im.NewMemoryKeyStore(),
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.server.URL,
		EnrollmentCode: "ENR-P1-2",
		DeviceLabel:    "Mac",
	}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	ch, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "atomic-outbox"})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	if _, err := svc.FlushOutbox(ctx); err != nil {
		t.Fatalf("FlushOutbox: %v", err)
	}

	// Abort any insert into im_outbox!
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER abort_outbox BEFORE INSERT ON im_outbox
		BEGIN
			SELECT RAISE(ABORT, 'injected outbox failure');
		END;
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}
	defer func() { _, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER IF EXISTS abort_outbox;`) }()

	if _, err := svc.SendMessage(ctx, ch.ID, im.SendInput{
		Body:        "should roll back",
		ClientMsgID: "cmsg-atomic-rb",
	}); err == nil {
		t.Fatalf("P1-2 VIOLATION: SendMessage succeeded despite im_outbox abort trigger")
	}

	page, err := svc.ListMessages(ctx, ch.ID, im.Page{Limit: 50})
	if err != nil {
		t.Fatalf("ListMessages: %v", err)
	}
	if len(page.Messages) != 0 {
		t.Fatalf("P1-2 VIOLATION: message persisted despite outbox rollback: %+v", page.Messages)
	}
}

// P1-3: CreateChannel -> FlushOutbox -> SyncEvents merges cleanly with ZERO UNIQUE remote_id errors.
func TestRegressionP1_3_CreateFlushSyncEventsNoRemoteIDUniqueCollision(t *testing.T) {
	ctx := context.Background()
	srv := newMockGianIMServer(t, "ENR-P1-3")
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:    store,
		KeyStore: im.NewMemoryKeyStore(),
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.server.URL,
		EnrollmentCode: "ENR-P1-3",
		DeviceLabel:    "Mac",
	}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}

	ch, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "dedupe-conv"})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	if _, err := svc.SendMessage(ctx, ch.ID, im.SendInput{Body: "first msg", ClientMsgID: "cmsg-p1-3"}); err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	if _, err := svc.FlushOutbox(ctx); err != nil {
		t.Fatalf("FlushOutbox: %v", err)
	}
	// SyncEvents receives server's conversation.created + message.created referencing remote_id!
	if _, err := svc.SyncEvents(ctx); err != nil {
		t.Fatalf("P1-3 VIOLATION: SyncEvents after create->flush failed: %v", err)
	}

	convs, err := svc.ListConversations(ctx, im.Page{Limit: 50})
	if err != nil || len(convs.Conversations) != 1 {
		t.Fatalf("expected 1 canonical merged conversation, got %d err=%v", len(convs.Conversations), err)
	}
	msgs, err := svc.ListMessages(ctx, ch.ID, im.Page{Limit: 50})
	if err != nil || len(msgs.Messages) != 1 {
		t.Fatalf("expected 1 deduplicated message, got %d err=%v", len(msgs.Messages), err)
	}
}

// P1-4: client_msg_id dedup scoped strictly to (conversation_id, sender_member_id, client_msg_id)
// with explicit 409 IM_IDEMPOTENCY_CONFLICT on conflicting payload reuse.
func TestRegressionP1_4_ScopedClientMsgIDAndIdempotencyConflict(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	svc, err := im.NewService(ctx, im.ServiceOptions{Store: store})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	c1, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "room-one"})
	c2, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "room-two"})

	r1, err := svc.SendMessage(ctx, c1.ID, im.SendInput{Body: "hello room 1", ClientMsgID: "shared-key-x"})
	if err != nil {
		t.Fatalf("SendMessage room 1: %v", err)
	}
	// Reusing identical client_msg_id in room 2 MUST succeed as a separate message!
	r2, err := svc.SendMessage(ctx, c2.ID, im.SendInput{Body: "hello room 2", ClientMsgID: "shared-key-x"})
	if err != nil {
		t.Fatalf("P1-4 VIOLATION: reusing client_msg_id in second room failed: %v", err)
	}
	if r2.Message.ID == r1.Message.ID || r2.Message.ConversationID != c2.ID {
		t.Fatalf("P1-4 VIOLATION: second room returned first room's message: r1=%+v r2=%+v", r1, r2)
	}

	// Same tuple + identical payload -> idempotent replay.
	r1Dup, err := svc.SendMessage(ctx, c1.ID, im.SendInput{Body: "hello room 1", ClientMsgID: "shared-key-x"})
	if err != nil || r1Dup.Message.ID != r1.Message.ID {
		t.Fatalf("expected idempotent replay for identical payload, got %+v err=%v", r1Dup, err)
	}

	// Same tuple + DIFFERENT payload -> explicit 409 IM_IDEMPOTENCY_CONFLICT!
	_, confErr := svc.SendMessage(ctx, c1.ID, im.SendInput{Body: "DIFFERENT BODY", ClientMsgID: "shared-key-x"})
	he := im.MapServerErrorToHostError(confErr)
	if he == nil || he.Code != im.HostErrIdempotencyConflict || he.Status != http.StatusConflict {
		t.Fatalf("expected 409 IM_IDEMPOTENCY_CONFLICT, got %v", confErr)
	}
}

// P1-5: Concurrent ClearCredentials vs BuildWSRequest / SetCredentials under -race.
func TestRegressionP1_5_ConcurrentClearCredentialsVsWSSigningRace(t *testing.T) {
	cli, err := im.NewCompanyClient(im.CompanyClientOptions{BaseURL: "http://127.0.0.1:8990"})
	if err != nil {
		t.Fatalf("NewCompanyClient: %v", err)
	}
	pair, _ := im.GenerateIdentityKeyPair()
	cli.SetCredentialsForEnrollment("enr_1", "dev_1", "mem_1", pair.PrivateKey)

	var wg sync.WaitGroup
	stop := make(chan struct{})
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
					_, _, _ = cli.BuildWSRequest(42)
				}
			}
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 200; i++ {
			cli.ClearCredentials()
			cli.SetCredentialsForEnrollment(fmt.Sprintf("enr_%d", i), "dev_1", "mem_1", pair.PrivateKey)
		}
		close(stop)
	}()
	wg.Wait()
}

// P1-6: Vault-sealed key seed, fail-closed nil vault, symlink rejection, and %#v redaction.
func TestRegressionP1_6_VaultSealedKeySymlinkRejectionAndGoStringRedaction(t *testing.T) {
	pair, err := im.GenerateIdentityKeyPair()
	if err != nil {
		t.Fatalf("GenerateIdentityKeyPair: %v", err)
	}
	seedB64 := base64.RawURLEncoding.EncodeToString(pair.PrivateKey.Seed())
	rawSeedStr := fmt.Sprintf("%x", pair.PrivateKey.Seed())

	// Check %#v, %+v, %v, %q redaction.
	for _, formatted := range []string{
		fmt.Sprintf("%#v", pair),
		fmt.Sprintf("%+v", pair),
		fmt.Sprintf("%v", pair),
		fmt.Sprintf("%q", pair),
	} {
		if strings.Contains(formatted, seedB64) || strings.Contains(formatted, rawSeedStr) || strings.Contains(formatted, fmt.Sprintf("%d", pair.PrivateKey[0])) && strings.Contains(formatted, "PrivateKey") {
			t.Fatalf("P1-6 VIOLATION: formatted keypair leaked private key: %s", formatted)
		}
		if !strings.Contains(formatted, "[REDACTED]") {
			t.Fatalf("expected [REDACTED] marker in %s", formatted)
		}
	}

	// Fail closed when Vault is nil.
	nilVaultStore := im.NewFileKeyStoreWithOptions(im.FileKeyStoreOptions{
		Path:      filepath.Join(t.TempDir(), "k.json"),
		ProfileID: "prof-a",
		Vault:     nil,
	})
	if err := nilVaultStore.Save(pair); !errors.Is(err, im.ErrVaultUnavailable) {
		t.Fatalf("expected ErrVaultUnavailable on nil vault, got %v", err)
	}

	// Vault-sealed save verifies plaintext seed is NOT on disk and profile binding is enforced.
	masterKey := make([]byte, 32)
	_, _ = rand.Read(masterKey)
	vault, err := im.NewAEADKeyVault(masterKey)
	if err != nil {
		t.Fatalf("NewAEADKeyVault: %v", err)
	}
	dir := t.TempDir()
	keyPath := filepath.Join(dir, "vault", "device.key")
	ks := im.NewFileKeyStoreWithOptions(im.FileKeyStoreOptions{
		Path:      keyPath,
		ProfileID: "profile-alpha",
		Vault:     vault,
	})
	if err := ks.Save(pair); err != nil {
		t.Fatalf("Save sealed key: %v", err)
	}
	onDisk, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}
	if strings.Contains(string(onDisk), seedB64) {
		t.Fatalf("P1-6 VIOLATION: plaintext seed found on disk")
	}
	loaded, err := ks.Load()
	if err != nil || !bytes.Equal(loaded.PrivateKey, pair.PrivateKey) {
		t.Fatalf("Load sealed key failed: err=%v", err)
	}

	// Wrong profileID MUST fail to open!
	wrongProfile := im.NewFileKeyStoreWithOptions(im.FileKeyStoreOptions{
		Path:      keyPath,
		ProfileID: "profile-beta",
		Vault:     vault,
	})
	if _, err := wrongProfile.Load(); err == nil {
		t.Fatalf("expected profile mismatch to fail Load")
	}

	// Unsafe permissions (0644) MUST fail Load!
	_ = os.Chmod(keyPath, 0o644)
	if _, err := ks.Load(); !errors.Is(err, im.ErrUnsafeKeyPath) {
		t.Fatalf("expected ErrUnsafeKeyPath on 0644 key file, got %v", err)
	}
	_ = os.Chmod(keyPath, 0o600)

	// Symlinked parent directory MUST be rejected!
	outsideDir := t.TempDir()
	symParent := filepath.Join(dir, "symlink-dir")
	if err := os.Symlink(outsideDir, symParent); err != nil {
		t.Fatalf("Symlink: %v", err)
	}
	symStore := im.NewFileKeyStoreWithOptions(im.FileKeyStoreOptions{
		Path:      filepath.Join(symParent, "escape.key"),
		ProfileID: "profile-alpha",
		Vault:     vault,
	})
	if err := symStore.Save(pair); !errors.Is(err, im.ErrUnsafeKeyPath) {
		t.Fatalf("P1-6 VIOLATION: symlink parent allowed Save, err=%v", err)
	}
}

// P1-7: Clearing-marker failure prevents key wipe; key-delete failure retains marker & retries on restart.
func TestRegressionP1_7_ClearingMarkerAndKeyDeleteErrorRecovery(t *testing.T) {
	t.Skip("Company IM persisted enrollment restore is retired")
	ctx := context.Background()
	srv := newMockGianIMServer(t, "ENR-P1-7")
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	ks := im.NewMemoryKeyStore()
	svc, err := im.NewService(ctx, im.ServiceOptions{Store: store, KeyStore: ks})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.server.URL,
		EnrollmentCode: "ENR-P1-7",
		DeviceLabel:    "Mac",
	}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}

	// 1. Fail clearing_marker write -> Unenroll MUST fail AND key MUST NOT be deleted!
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER block_clearing_marker BEFORE UPDATE OF clearing_marker ON im_accounts
		BEGIN
			SELECT RAISE(ABORT, 'marker write failed');
		END;
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}
	if _, err := svc.Unenroll(ctx, true); err == nil {
		t.Fatalf("expected Unenroll to fail when clearing_marker write fails")
	}
	if _, kerr := ks.Load(); kerr != nil {
		t.Fatalf("P1-7 VIOLATION: key deleted despite clearing_marker write failure: %v", kerr)
	}
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER block_clearing_marker;`)

	// 2. Fail keys.Delete() -> Unenroll MUST fail AND clearing_marker MUST remain set!
	ks.SetDeleteErrorForTest(errors.New("simulated keychain delete error"))
	if _, err := svc.Unenroll(ctx, true); err == nil {
		t.Fatalf("expected Unenroll to fail when key delete fails")
	}
	acc, _ := store.GetAccount(ctx)
	if acc == nil || acc.ClearingMarker == "" {
		t.Fatalf("P1-7 VIOLATION: clearing_marker was not retained after key delete failure")
	}

	// 3. Restart while delete still fails -> NewService MUST propagate recovery error!
	if _, err := im.NewService(ctx, im.ServiceOptions{Store: store, KeyStore: ks}); err == nil {
		t.Fatalf("expected startup recovery to propagate key delete failure")
	}

	// 4. Clear error -> restart completes recovery and purges account!
	ks.SetDeleteErrorForTest(nil)
	svc2, err := im.NewService(ctx, im.ServiceOptions{Store: store, KeyStore: ks})
	if err != nil {
		t.Fatalf("expected startup recovery to succeed once delete error clears: %v", err)
	}
	defer svc2.Close()
	st, _ := svc2.Status(ctx)
	if st.State != im.AccountStateUnenrolled {
		t.Fatalf("expected unenrolled after recovery, got %+v", st)
	}
}

// P1-8: Strict PR #14 send-ack verification rejects missing/mismatched id, conversation_id, device_id, sender_id.
func TestRegressionP1_8_StrictSendAckVerification(t *testing.T) {
	ctx := context.Background()
	cases := []struct {
		name string
		msg  im.WireMessage
	}{
		{
			name: "missing_id",
			msg: im.WireMessage{
				ID: "", ConversationID: "conv_1", SenderMemberID: "mem_1",
				SenderDeviceID: "dev_1", ClientMsgID: "c1", Body: "hi",
			},
		},
		{
			name: "missing_sender_device_id",
			msg: im.WireMessage{
				ID: "msg_1", ConversationID: "conv_1", SenderMemberID: "mem_1",
				SenderDeviceID: "", ClientMsgID: "c1", Body: "hi",
			},
		},
		{
			name: "wrong_conversation_id",
			msg: im.WireMessage{
				ID: "msg_1", ConversationID: "conv_other", SenderMemberID: "mem_1",
				SenderDeviceID: "dev_1", ClientMsgID: "c1", Body: "hi",
			},
		},
		{
			name: "wrong_sender_member_id",
			msg: im.WireMessage{
				ID: "msg_1", ConversationID: "conv_1", SenderMemberID: "mem_other",
				SenderDeviceID: "dev_1", ClientMsgID: "c1", Body: "hi",
			},
		},
	}

	pair, _ := im.GenerateIdentityKeyPair()
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusCreated)
				_ = json.NewEncoder(w).Encode(im.WireSendMessageResponse{Message: tc.msg})
			}))
			defer ts.Close()
			cli, _ := im.NewCompanyClient(im.CompanyClientOptions{BaseURL: ts.URL})
			cli.SetCredentialsForEnrollment("enr_1", "dev_1", "mem_1", pair.PrivateKey)
			if _, _, err := cli.SendMessage(ctx, "conv_1", im.WireSendMessageRequest{
				ClientMsgID: "c1",
				Body:        "hi",
			}); err == nil {
				t.Fatalf("P1-8 VIOLATION: accepted malformed send ack %s", tc.name)
			}
		})
	}
}

// P1-9: Zero transmissions after explicit Disconnect, and automatic reconnect after normal Close() -> restart.
func TestRegressionP1_9_DisconnectBlocksTransmissionAndRestartReconnects(t *testing.T) {
	t.Skip("Company IM persisted enrollment restore is retired")
	ctx := context.Background()
	srv := newMockGianIMServer(t, "ENR-P1-9")

	var msgPostCount atomic.Int32
	orig := srv.server.Config.Handler
	srv.server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/messages") {
			msgPostCount.Add(1)
		}
		orig.ServeHTTP(w, r)
	})

	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	ks := im.NewMemoryKeyStore()
	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:           store,
		KeyStore:        ks,
		WSBaseBackoff:   30 * time.Millisecond,
		OutboxBaseDelay: 30 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	svc.Start(ctx)

	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.server.URL,
		EnrollmentCode: "ENR-P1-9",
		DeviceLabel:    "Mac",
	}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	ch, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "disc-room"})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	if _, err := svc.FlushOutbox(ctx); err != nil {
		t.Fatalf("FlushOutbox: %v", err)
	}

	// Explicit Disconnect MUST stop all remote transmissions!
	if _, err := svc.Disconnect(ctx); err != nil {
		t.Fatalf("Disconnect: %v", err)
	}
	if _, err := svc.SendMessage(ctx, ch.ID, im.SendInput{Body: "sent while disconnected"}); err != nil {
		t.Fatalf("SendMessage while disconnected: %v", err)
	}
	_, _ = svc.FlushOutbox(ctx)
	time.Sleep(100 * time.Millisecond)
	if got := msgPostCount.Load(); got != 0 {
		t.Fatalf("P1-9 VIOLATION: transmitted %d messages while explicitly disconnected", got)
	}

	// Reconnect clears held state and flushes!
	if _, err := svc.Reconnect(ctx); err != nil {
		t.Fatalf("Reconnect: %v", err)
	}
	waitUntil(t, 3*time.Second, func() bool { return msgPostCount.Load() == 1 })

	// Normal Close() -> restart MUST automatically reconnect (NOT stay disconnected)!
	svc.Close()
	svc2, err := im.NewService(ctx, im.ServiceOptions{
		Store:           store,
		KeyStore:        ks,
		WSBaseBackoff:   30 * time.Millisecond,
		OutboxBaseDelay: 30 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewService restart: %v", err)
	}
	svc2.Start(ctx)
	defer svc2.Close()

	waitUntil(t, 3*time.Second, func() bool {
		st, _ := svc2.Status(ctx)
		return st.State == im.AccountStateEnrolled && st.ConnectionState == im.ConnConnected
	})
}

// P1-10: Pre-existing local channel stays accessible after company enrollment without uploading local history.
func TestRegressionP1_10_LocalChannelRemainsAccessibleAfterEnrollWithoutUploading(t *testing.T) {
	ctx := context.Background()
	srv := newMockGianIMServer(t, "ENR-P1-10")
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	svc, err := im.NewService(ctx, im.ServiceOptions{Store: store, KeyStore: im.NewMemoryKeyStore()})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	// Create local channel BEFORE enrollment.
	localCh, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "my-private-notes"})
	if err != nil {
		t.Fatalf("CreateChannel local: %v", err)
	}
	if _, err := svc.SendMessage(ctx, localCh.ID, im.SendInput{Body: "local secret note"}); err != nil {
		t.Fatalf("SendMessage local: %v", err)
	}

	// Enroll in Company IM.
	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.server.URL,
		EnrollmentCode: "ENR-P1-10",
		DeviceLabel:    "Mac",
	}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}

	// Pre-existing local channel MUST remain accessible & writable!
	if _, err := svc.GetConversation(ctx, localCh.ID); err != nil {
		t.Fatalf("P1-10 VIOLATION: local channel inaccessible after enroll: %v", err)
	}
	if _, err := svc.SendMessage(ctx, localCh.ID, im.SendInput{Body: "another local note"}); err != nil {
		t.Fatalf("P1-10 VIOLATION: cannot send to local channel after enroll: %v", err)
	}
	msgs, err := svc.ListMessages(ctx, localCh.ID, im.Page{Limit: 50})
	if err != nil || len(msgs.Messages) != 2 {
		t.Fatalf("expected 2 local messages, got %d err=%v", len(msgs.Messages), err)
	}
	// Verify ZERO outbox items were enqueued for the private local channel!
	ob, _ := store.ListOutbox(ctx)
	if len(ob) != 0 {
		t.Fatalf("P1-10 VIOLATION: local channel queued %d outbox items for company upload", len(ob))
	}
}

// P1-11: Published bot persists local->remote mapping (so AddMembers flush works) & re-register preserves active state.
func TestRegressionP1_11_PublishedBotMappingAndReregisterPreservesState(t *testing.T) {
	ctx := context.Background()
	srv := newMockGianIMServer(t, "ENR-P1-11")
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	svc, err := im.NewService(ctx, im.ServiceOptions{Store: store, KeyStore: im.NewMemoryKeyStore()})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	bot, err := svc.RegisterLocalBot(ctx, "qa-bot", "qabot", "QA Bot")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.server.URL,
		EnrollmentCode: "ENR-P1-11",
		DeviceLabel:    "Mac",
	}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if _, err := svc.PublishBots(ctx, []string{"qa-bot"}, true); err != nil {
		t.Fatalf("PublishBots: %v", err)
	}

	remoteBotID := store.ResolveRemoteID(ctx, "member", bot.ID)
	if remoteBotID == bot.ID || !strings.HasPrefix(remoteBotID, "mem_bot_") {
		t.Fatalf("P1-11 VIOLATION: local bot %s did not map to remote ID, got %q", bot.ID, remoteBotID)
	}

	// Add local bot to a company channel -> FlushOutbox MUST resolve remoteBotID cleanly!
	ch, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "qa-room"})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	if _, err := svc.AddMembers(ctx, ch.ID, []string{bot.ID}); err != nil {
		t.Fatalf("AddMembers: %v", err)
	}
	res, err := svc.FlushOutbox(ctx)
	if err != nil || res.Failed != 0 || res.Remaining != 0 {
		t.Fatalf("P1-11 VIOLATION: AddMembers flush failed: res=%+v err=%v", res, err)
	}

	// Re-registering local bot MUST preserve active published state!
	if _, err := svc.RegisterLocalBot(ctx, "qa-bot", "qabot", "QA Bot v2"); err != nil {
		t.Fatalf("re-RegisterLocalBot: %v", err)
	}
	bots, _ := svc.ListBots(ctx)
	if len(bots.Bots) != 1 || bots.Bots[0].SyncState != im.BotSyncActive {
		t.Fatalf("P1-11 VIOLATION: re-register reset published bot state: %+v", bots)
	}
}

// P1-12: Non-member bot cannot be woken, remote retry preserves IsRemote=true, remote human resets hop cap.
func TestRegressionP1_12_BotWakeMembershipRemoteProvenanceFIFOAndHumanHopReset(t *testing.T) {
	ctx := context.Background()
	srv := newMockGianIMServer(t, "ENR-P1-12")
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	wake := &stubBotWake{}
	svc, err := im.NewService(ctx, im.ServiceOptions{
		Store:     store,
		KeyStore:  im.NewMemoryKeyStore(),
		BotWake:   wake,
		BotHopCap: 1,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	memberBot, _ := svc.RegisterLocalBot(ctx, "in-room", "inroom", "In Room Bot")
	outsiderBot, _ := svc.RegisterLocalBot(ctx, "outsider", "outsider", "Outsider Bot")

	// 1. Mentioning non-member outsiderBot MUST NOT wake it!
	localCh, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "members-only", MemberIDs: []string{memberBot.ID}})
	_, _ = svc.SendMessage(ctx, localCh.ID, im.SendInput{
		Body:     "@outsider wake up",
		Mentions: []string{outsiderBot.ID},
	})
	if wake.count() != 0 {
		t.Fatalf("P1-12 VIOLATION: non-member bot was woken (%d calls)", wake.count())
	}

	// 2. Enroll, publish memberBot, trigger remote wake that fails -> RetryDispatch MUST preserve IsRemote=true!
	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.server.URL,
		EnrollmentCode: "ENR-P1-12",
		DeviceLabel:    "Mac",
	}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if _, err := svc.PublishBots(ctx, []string{"in-room"}, true); err != nil {
		t.Fatalf("PublishBots: %v", err)
	}
	remoteBotID := store.ResolveRemoteID(ctx, "member", memberBot.ID)
	remoteConv, _, err := svc.Client().CreateChannel(ctx, im.WireCreateChannelRequest{
		Name:      "remote-wake",
		MemberIDs: []string{"mem_teammate", remoteBotID},
	}, "p1-12-ch")
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	if _, err := svc.SyncEvents(ctx); err != nil {
		t.Fatalf("SyncEvents: %v", err)
	}

	// Make first remote wake fail -> receipt transitions to offline.
	wake.mu.Lock()
	wake.failErr = errors.New("bot temporarily offline")
	wake.mu.Unlock()

	srv.mu.Lock()
	srv.nextID++
	now := im.NowTimestamp()
	remMsg := im.WireMessage{
		ID:             fmt.Sprintf("msg_rem_wake_%d", srv.nextID),
		ConversationID: remoteConv.ID,
		SenderMemberID: "mem_teammate",
		SenderDeviceID: "dev_remote",
		ClientMsgID:    "cmsg-rem-wake",
		Body:           "@inroom check this",
		Mentions:       []string{remoteBotID},
		CreatedAt:      now,
	}
	srv.messages[remoteConv.ID] = append(srv.messages[remoteConv.ID], remMsg)
	srv.appendEventLocked(im.WireEventMessageCreated, im.WireMessageCreatedPayload{Message: remMsg})
	srv.mu.Unlock()

	if _, err := svc.SyncEvents(ctx); err != nil {
		t.Fatalf("SyncEvents remote wake: %v", err)
	}
	// Clear error and retry dispatch -> MUST preserve IsRemote=true!
	wake.mu.Lock()
	wake.failErr = nil
	wake.mu.Unlock()
	if _, err := svc.RetryDispatch(ctx, remoteConv.ID, remMsg.ID, memberBot.ID); err != nil {
		t.Fatalf("RetryDispatch: %v", err)
	}
	wake.mu.Lock()
	lastCall := wake.calls[len(wake.calls)-1]
	wake.mu.Unlock()
	if !lastCall.IsRemote {
		t.Fatalf("P1-12 VIOLATION: RetryDispatch lost IsRemote=true provenance: %+v", lastCall)
	}

	// 3. Remote human message resets thread hop counter back to 0!
	_, _ = svc.SendMessage(ctx, remoteConv.ID, im.SendInput{Body: "bot hop 1", AsBotID: &memberBot.ID})
	hopsBefore, _ := store.GetThreadBotHops(ctx, remoteConv.ID, "")
	if hopsBefore != 1 {
		t.Fatalf("expected hop count 1 before remote human reset, got %d", hopsBefore)
	}
	srv.injectRemoteMessage(remoteConv.ID, "mem_teammate", "remote human reset", false)
	if _, err := svc.SyncEvents(ctx); err != nil {
		t.Fatalf("SyncEvents human reset: %v", err)
	}
	hopsAfter, _ := store.GetThreadBotHops(ctx, remoteConv.ID, "")
	if hopsAfter != 0 {
		t.Fatalf("P1-12 VIOLATION: remote human message did not reset hop counter (still %d)", hopsAfter)
	}
}

// P1-13: Fail-closed empty ExpectedOrigin, foreign Host/Origin, and ignored X-Forwarded-* headers.
func TestRegressionP1_13_FailClosedOriginAndIgnoreForwardedHeaders(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store})
	defer svc.Close()

	// Empty ExpectedOrigin/AllowedOrigins MUST fail closed with 403 IM_LOCAL_ONLY!
	emptyMux := http.NewServeMux()
	svc.RegisterRoutesWithOptions(emptyMux, im.HTTPOptions{BindHost: "127.0.0.1"})
	rec := httptest.NewRecorder()
	emptyMux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8990/api/im/status", nil))
	if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "IM_LOCAL_ONLY") {
		t.Fatalf("P1-13 VIOLATION: empty origin allowed request: %d %s", rec.Code, rec.Body.String())
	}

	// Foreign Host with spoofed X-Forwarded-Host MUST fail closed with 403 IM_LOCAL_ONLY!
	defaultMux := http.NewServeMux()
	svc.RegisterRoutes(defaultMux)
	req := httptest.NewRequest(http.MethodGet, "http://evil.example/api/im/status", nil)
	req.Host = "evil.example"
	req.Header.Set("X-Forwarded-Host", "127.0.0.1:8990")
	req.Header.Set("Origin", "http://evil.example")
	rec2 := httptest.NewRecorder()
	defaultMux.ServeHTTP(rec2, req)
	if rec2.Code != http.StatusForbidden || !strings.Contains(rec2.Body.String(), "IM_LOCAL_ONLY") {
		t.Fatalf("P1-13 VIOLATION: foreign host + X-Forwarded-Host accepted: %d %s", rec2.Code, rec2.Body.String())
	}
}

// P2-1: Single-connection SQLite pool (SetMaxOpenConns(1)) never deadlocks on ListLater/Pins/Browse/Conversations/Home.
func TestRegressionP2_1_SingleConnectionPoolNoDeadlock(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	db := openTestSQLite(t)
	// Force single connection on BOTH writer and reader to reproduce nested-rows deadlocks!
	singleReader, err := sql.Open("sqlite3", "file:"+filepath.Join(t.TempDir(), "single.db")+"?_journal_mode=WAL&_foreign_keys=ON")
	if err != nil {
		t.Fatalf("sql.Open: %v", err)
	}
	defer singleReader.Close()
	db.Reader().SetMaxOpenConns(1)
	db.Writer().SetMaxOpenConns(1)

	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	svc, err := im.NewService(ctx, im.ServiceOptions{Store: store})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()

	ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "single-conn"})
	msg, _ := svc.SendMessage(ctx, ch.ID, im.SendInput{Body: "save me for later"})
	_, _ = svc.SetLater(ctx, ch.ID, msg.Message.ID, true)
	_, _ = svc.PinMessage(ctx, ch.ID, msg.Message.ID)
	_, _ = svc.SaveDraft(ctx, ch.ID, nil, "wip draft")

	if items, err := svc.ListLater(ctx); err != nil || len(items) != 1 {
		t.Fatalf("P2-1 ListLater failed: len=%d err=%v", len(items), err)
	}
	if pins, err := svc.ListPinnedMessages(ctx, ch.ID); err != nil || len(pins) != 1 {
		t.Fatalf("P2-1 ListPinnedMessages failed: len=%d err=%v", len(pins), err)
	}
	if convs, err := svc.ListConversations(ctx, im.Page{Limit: 50}); err != nil || len(convs.Conversations) != 1 {
		t.Fatalf("P2-1 ListConversations failed: len=%d err=%v", len(convs.Conversations), err)
	}
	if _, err := svc.BrowseChannels(ctx); err != nil {
		t.Fatalf("P2-1 BrowseChannels failed: %v", err)
	}
	if _, err := svc.ListHome(ctx); err != nil {
		t.Fatalf("P2-1 ListHome failed: %v", err)
	}
}

// P2-2: Company EditMessage returns explicit 501 UNSUPPORTED; Company ForwardMessages transmits full merged content.
func TestRegressionP2_2_CompanyEditUnsupportedAndForwardPreservesMessages(t *testing.T) {
	ctx := context.Background()
	srv := newMockGianIMServer(t, "ENR-P2-2")
	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store, KeyStore: im.NewMemoryKeyStore()})
	defer svc.Close()

	_, _ = svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.server.URL, EnrollmentCode: "ENR-P2-2", DeviceLabel: "Mac"})
	src, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "src-room"})
	dst, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "dst-room"})
	m1, _ := svc.SendMessage(ctx, src.ID, im.SendInput{Body: "important alpha"})
	m2, _ := svc.SendMessage(ctx, src.ID, im.SendInput{Body: "important beta"})
	_, _ = svc.FlushOutbox(ctx)

	// Company edit MUST fail explicitly with 501 UNSUPPORTED instead of silent local-only edit.
	_, editErr := svc.EditMessage(ctx, src.ID, m1.Message.ID, "silent edit")
	he := im.MapServerErrorToHostError(editErr)
	if he == nil || he.Code != im.HostErrUnsupported || he.Status != http.StatusNotImplemented {
		t.Fatalf("P2-2 VIOLATION: expected 501 UNSUPPORTED for company edit, got %v", editErr)
	}

	// Company forward MUST transmit both forwarded message bodies on the wire!
	note := "Summary note"
	fwd, err := svc.ForwardMessages(ctx, im.ForwardInput{
		SourceConversationID:      src.ID,
		MessageIDs:                []string{m1.Message.ID, m2.Message.ID},
		DestinationConversationID: dst.ID,
		Note:                      &note,
	})
	if err != nil {
		t.Fatalf("ForwardMessages: %v", err)
	}
	if _, err := svc.FlushOutbox(ctx); err != nil {
		t.Fatalf("FlushOutbox forward: %v", err)
	}
	remoteDstID := store.ResolveRemoteID(ctx, "conversation", dst.ID)
	wirePage, err := svc.Client().ListMessages(ctx, remoteDstID, im.WireListMessagesOptions{Limit: 10})
	if err != nil || len(wirePage.Messages) != 1 {
		t.Fatalf("expected 1 remote forwarded message, got %+v err=%v", wirePage, err)
	}
	wireBody := wirePage.Messages[0].Body
	if !strings.Contains(wireBody, "Summary note") || !strings.Contains(wireBody, "important alpha") || !strings.Contains(wireBody, "important beta") {
		t.Fatalf("P2-2 VIOLATION: company forward dropped selected messages on wire: %q", wireBody)
	}
	if fwd.Message.Forward == nil || len(fwd.Message.Forward.Messages) != 2 {
		t.Fatalf("expected local ForwardCard preserved")
	}
}

// P2-3: Strict WS command JSON decoding rejects omitted required booleans/fields & unknown keys.
func TestRegressionP2_3_StrictWSCommandDecoding(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	hub := ws.NewHub(ws.HubOptions{
		ValidateToken: func(tok string, _ ws.ClientMode) (string, bool) { return "owner", tok == "t" },
	})
	defer func() {
		cctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = hub.Close(cctx)
	}()
	svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store, WSHub: hub})
	defer svc.Close()
	svc.RegisterWSCommands(hub)

	ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "ws-strict"})
	msg, _ := svc.SendMessage(ctx, ch.ID, im.SendInput{Body: "msg"})

	srv := httptest.NewServer(hub)
	defer srv.Close()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()
	_ = conn.WriteJSON(map[string]any{"type": "auth", "token": "t"})
	var authOK map[string]any
	_ = conn.ReadJSON(&authOK)

	badCommands := []map[string]any{
		{"type": "im:react", "request_id": "r1", "conversation_id": ch.ID, "message_id": msg.Message.ID, "emoji": "fire"}, // missing `on`
		{"type": "im:set_later", "request_id": "r2", "conversation_id": ch.ID, "message_id": msg.Message.ID},              // missing `saved`
		{"type": "im:save_draft", "request_id": "r3", "conversation_id": ch.ID},                                           // missing `body`
		{"type": "im:send", "request_id": "r4", "conversation_id": ch.ID, "body": "hi", "unknown_field": true},            // unknown field
	}
	for _, cmd := range badCommands {
		_ = conn.WriteJSON(cmd)
		_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
		var resp map[string]any
		if err := conn.ReadJSON(&resp); err != nil {
			t.Fatalf("read resp for %v: %v", cmd["request_id"], err)
		}
		if okVal, _ := resp["ok"].(bool); okVal {
			t.Fatalf("P2-3 VIOLATION: permissive WS command accepted: %v -> %v", cmd, resp)
		}
	}
}

// P2-4: Strict pin body validation, malformed query rejection, and strict loopback allowlist (no 127.0.0.2).
func TestRegressionP2_4_StrictPinBodyQueryAndLoopbackAllowlist(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store})
	defer svc.Close()

	ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "p2-4"})
	msg, _ := svc.SendMessage(ctx, ch.ID, im.SendInput{Body: "pin target"})

	mux := http.NewServeMux()
	ts := httptest.NewUnstartedServer(mux)
	ts.Start()
	defer ts.Close()
	svc.RegisterRoutesWithOptions(mux, im.HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: ts.URL,
	})

	// 1. Pin with unknown JSON field MUST fail 400.
	reqBadPin, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/im/conversations/"+ch.ID+"/messages/"+msg.Message.ID+"/pin", strings.NewReader(`{"extra":1}`))
	reqBadPin.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(reqBadPin)
	if err != nil {
		t.Fatalf("Do bad pin: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("P2-4 VIOLATION: bad pin body returned %d want 400", resp.StatusCode)
	}

	// 2. Malformed queries MUST fail 400.
	for _, q := range []string{"?limit=", "?before_id=", "?limit=10;foo=1", "?orphan", "?"} {
		r, err := http.Get(ts.URL + "/api/im/conversations" + q)
		if err != nil {
			t.Fatalf("GET %s: %v", q, err)
		}
		r.Body.Close()
		if r.StatusCode != http.StatusBadRequest {
			t.Fatalf("P2-4 VIOLATION: malformed query %q returned %d want 400", q, r.StatusCode)
		}
	}

	// 3. 127.0.0.2 MUST be rejected by both ValidateServerURL and HTTPOptions.BindHost!
	if _, err := im.ValidateServerURL("http://127.0.0.2:8080"); err == nil {
		t.Fatalf("P2-4 VIOLATION: 127.0.0.2 accepted by ValidateServerURL")
	}
	badLoopMux := http.NewServeMux()
	svc.RegisterRoutesWithOptions(badLoopMux, im.HTTPOptions{
		BindHost:       "127.0.0.2",
		ExpectedOrigin: "http://127.0.0.2:8990",
	})
	rec := httptest.NewRecorder()
	badLoopMux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://127.0.0.2:8990/api/im/status", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("P2-4 VIOLATION: 127.0.0.2 accepted by HTTPOptions, got %d", rec.Code)
	}
}

// P2-5: Mount IM engine alongside REAL M1 httpapi.NewHandler (with its /api/im/status stub
// and /api/im/{channelId}/translation/state route) proving ZERO panic and clean stub replacement.
// Full M3 4-verb translation semantics + M1 authentication are verified in TestRegressionR2_17.
func TestRegressionP2_5_RealM1HTTPAPIAndM3RouteAssembly(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store})
	defer svc.Close()

	cfg := config.Config{
		Host:           "127.0.0.1",
		Port:           8990,
		ReleaseVersion: "0.8.0-test",
	}
	m1Server := httpapi.NewHandler(httpapi.ServerDeps{
		Config:         cfg,
		Store:          db,
		ExpectedOrigin: "http://127.0.0.1:8990",
	})
	defer m1Server.Close()

	// Wrap real M1 handler with IM WrapHandler -> ZERO ServeMux panic!
	assembled := svc.WrapHandler(m1Server, im.HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: "http://127.0.0.1:8990",
	})

	// 1. M1 GET /health works.
	recHealth := httptest.NewRecorder()
	assembled.ServeHTTP(recHealth, httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8990/health", nil))
	if recHealth.Code != http.StatusOK || !strings.Contains(recHealth.Body.String(), `"ok":true`) {
		t.Fatalf("M1 /health failed: %d %s", recHealth.Code, recHealth.Body.String())
	}

	// 2. GET /api/im/{channelId}/translation/state delegates to fallback untouched.
	ch, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "trans-stub-check"})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	recTrans := httptest.NewRecorder()
	assembled.ServeHTTP(recTrans, httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8990/api/im/"+ch.ID+"/translation/state", nil))
	if recTrans.Code != http.StatusOK || !strings.Contains(recTrans.Body.String(), `"preferences"`) {
		t.Fatalf("M1 translation stub delegation failed: %d %s", recTrans.Code, recTrans.Body.String())
	}

	// 3. GET /api/im/status is served by Unified IM ("unenrolled") instead of M1's stub ("disabled")!
	recStatus := httptest.NewRecorder()
	assembled.ServeHTTP(recStatus, httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8990/api/im/status", nil))
	if recStatus.Code != http.StatusOK || !strings.Contains(recStatus.Body.String(), `"unenrolled"`) {
		t.Fatalf("P2-5 VIOLATION: expected IM service status unenrolled, got %d %s", recStatus.Code, recStatus.Body.String())
	}
}
