package im_test

import (
	"bytes"
	"context"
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

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/auth"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/httpapi"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

// R2-01 (P0): WrapHandler MUST enforce M1 Desktop Token AND Web Auth middleware BEFORE
// serving any /api/im/* route so unauthenticated requests ALWAYS return 401 (both when
// HTTPOptions passes auth fields and when WrapHandler wraps a real authenticated M1 Server).
func TestRegressionR2_01_M1AuthMiddlewareEnforcedOnIMRoutes(t *testing.T) {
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

	ch, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "auth-check"})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}

	const desktopTok = "desktop-secret-token-r201"
	authMgr := auth.NewManager(auth.ManagerOptions{
		Required: true,
		Store:    db,
		DataDir:  t.TempDir(),
	})
	if err := authMgr.EnsureConfigured(ctx, "admin", "super-secret-pw", io.Discard); err != nil {
		t.Fatalf("EnsureConfigured: %v", err)
	}
	sessionTok, _, err := authMgr.Login(ctx, "admin", "super-secret-pw")
	if err != nil {
		t.Fatalf("Login: %v", err)
	}

	m1Server := httpapi.NewHandler(httpapi.ServerDeps{
		Config: config.Config{
			Host:           "127.0.0.1",
			Port:           8990,
			ReleaseVersion: "0.8.0-test",
			DesktopToken:   desktopTok,
			AuthRequired:   true,
		},
		Store:          db,
		Auth:           authMgr,
		ExpectedOrigin: "http://127.0.0.1:8990",
	})
	defer m1Server.Close()

	// Test BOTH: (a) explicit auth fields on HTTPOptions, and (b) default HTTPOptions wrapping M1.
	variants := []struct {
		name string
		h    http.Handler
	}{
		{
			name: "explicit_opts_auth",
			h: svc.WrapHandler(m1Server, im.HTTPOptions{
				BindHost:             "127.0.0.1",
				ExpectedOrigin:       "http://127.0.0.1:8990",
				DesktopToken:         desktopTok,
				AuthRequired:         true,
				ValidateSessionToken: authMgr.ValidateToken,
			}),
		},
		{
			name: "fallback_m1_auth_boundary",
			h: svc.WrapHandler(m1Server, im.HTTPOptions{
				BindHost:       "127.0.0.1",
				ExpectedOrigin: "http://127.0.0.1:8990",
			}),
		},
	}

	routes := []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/api/im/status", ""},
		{http.MethodGet, "/api/im/members", ""},
		{http.MethodGet, "/api/im/conversations", ""},
		{http.MethodPost, "/api/im/conversations", `{"name":"unauth-chan"}`},
		{http.MethodGet, "/api/im/conversations/" + ch.ID + "/messages", ""},
	}

	for _, v := range variants {
		t.Run(v.name, func(t *testing.T) {
			for _, rt := range routes {
				// 1. Completely unauthenticated -> MUST return 401.
				req1 := httptest.NewRequest(rt.method, "http://127.0.0.1:8990"+rt.path, strings.NewReader(rt.body))
				req1.Header.Set("Origin", "http://127.0.0.1:8990")
				if rt.body != "" {
					req1.Header.Set("Content-Type", "application/json")
				}
				rec1 := httptest.NewRecorder()
				v.h.ServeHTTP(rec1, req1)
				if rec1.Code != http.StatusUnauthorized {
					t.Fatalf("R2-01 VIOLATION (%s %s no auth): got %d want 401 body=%s", rt.method, rt.path, rec1.Code, rec1.Body.String())
				}

				// 2. Valid desktop token ONLY (missing session cookie) -> MUST return 401.
				req2 := httptest.NewRequest(rt.method, "http://127.0.0.1:8990"+rt.path, strings.NewReader(rt.body))
				req2.Header.Set("Origin", "http://127.0.0.1:8990")
				req2.Header.Set("X-Gian-Desktop-Token", desktopTok)
				if rt.body != "" {
					req2.Header.Set("Content-Type", "application/json")
				}
				rec2 := httptest.NewRecorder()
				v.h.ServeHTTP(rec2, req2)
				if rec2.Code != http.StatusUnauthorized {
					t.Fatalf("R2-01 VIOLATION (%s %s missing session): got %d want 401 body=%s", rt.method, rt.path, rec2.Code, rec2.Body.String())
				}

				// 3. Valid desktop token + valid session cookie -> MUST succeed (200/201).
				req3 := httptest.NewRequest(rt.method, "http://127.0.0.1:8990"+rt.path, strings.NewReader(rt.body))
				req3.Header.Set("Origin", "http://127.0.0.1:8990")
				req3.Header.Set("X-Gian-Desktop-Token", desktopTok)
				req3.AddCookie(&http.Cookie{Name: "gian_session", Value: sessionTok})
				if rt.body != "" {
					req3.Header.Set("Content-Type", "application/json")
				}
				rec3 := httptest.NewRecorder()
				v.h.ServeHTTP(rec3, req3)
				if rec3.Code != http.StatusOK && rec3.Code != http.StatusCreated {
					t.Fatalf("authenticated %s %s failed: got %d body=%s", rt.method, rt.path, rec3.Code, rec3.Body.String())
				}
			}
		})
	}
}

// R2-02 (P0): Suspended Company A /v1/members request across A -> unenroll -> enroll B -> release
// MUST NEVER leak Company A members into Company B's directory.
func TestRegressionR2_02_SuspendedDirectoryPullAcrossEnrollmentSwitch(t *testing.T) {
	ctx := context.Background()

	var (
		blockNextMembersA atomic.Bool
		membersAEntered   = make(chan struct{}, 1)
		releaseMembersA   = make(chan struct{})
	)

	srvA := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_a",
				MemberID: "mem_a_self",
				Member:   im.WireMember{ID: "mem_a_self", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "alice_a", DisplayName: "Alice A"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			if blockNextMembersA.Load() {
				select {
				case membersAEntered <- struct{}{}:
				default:
				}
				<-releaseMembersA
			}
			writeTestJSON(w, http.StatusOK, map[string]any{
				"members": []im.WireMember{
					{ID: "mem_a_self", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "alice_a", DisplayName: "Alice A"},
					{ID: "mem_a_only", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "secret_a", DisplayName: "Secret A Only"},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
		default:
			writeTestJSON(w, http.StatusOK, map[string]any{"events": []any{}, "has_more": false, "next_seq": 0})
		}
	}))
	defer srvA.Close()

	srvB := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_b",
				MemberID: "mem_b_self",
				Member:   im.WireMember{ID: "mem_b_self", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "bob_b", DisplayName: "Bob B"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{
				"members": []im.WireMember{
					{ID: "mem_b_self", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "bob_b", DisplayName: "Bob B"},
					{ID: "mem_b_only", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "teammate_b", DisplayName: "Teammate B"},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
		default:
			writeTestJSON(w, http.StatusOK, map[string]any{"events": []any{}, "has_more": false, "next_seq": 0})
		}
	}))
	defer srvB.Close()

	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	svc, _ := im.NewService(ctx, im.ServiceOptions{
		Store:    store,
		KeyStore: im.NewMemoryKeyStore(),
	})
	defer svc.Close()

	// 1. Enroll in Company A.
	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL:      srvA.URL,
		EnrollmentCode: "code-a",
		DeviceLabel:    "Mac A",
	}); err != nil {
		t.Fatalf("Enroll A: %v", err)
	}

	// 2. Suspend a concurrent PullRemoteState on Company A's /v1/members.
	blockNextMembersA.Store(true)
	pullDone := make(chan error, 1)
	go func() {
		pullDone <- svc.PullRemoteState(ctx)
	}()

	select {
	case <-membersAEntered:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for suspended /v1/members on Company A")
	}

	// 3. Unenroll A (which cancels the suspended pull via remoteEpochCancel & waits for drain),
	// release A's HTTP handler so it finishes immediately, then enroll in Company B!
	unenrollDone := make(chan error, 1)
	go func() {
		_, err := svc.Unenroll(ctx, true)
		unenrollDone <- err
	}()
	close(releaseMembersA)

	if err := <-unenrollDone; err != nil {
		t.Fatalf("Unenroll A: %v", err)
	}
	<-pullDone

	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL:      srvB.URL,
		EnrollmentCode: "code-b",
		DeviceLabel:    "Mac B",
	}); err != nil {
		t.Fatalf("Enroll B: %v", err)
	}

	// 4. Verify Company B's directory contains ONLY B's members + local owner, NEVER mem_a_only!
	membersResp, err := svc.ListMembers(ctx)
	if err != nil {
		t.Fatalf("ListMembers: %v", err)
	}
	foundB := false
	for _, m := range membersResp.Members {
		if m.ID == "mem_a_only" || m.ID == "mem_a_self" {
			t.Fatalf("R2-02 VIOLATION: Company A member %q leaked into Company B directory!", m.ID)
		}
		if m.ID == "mem_b_only" {
			foundB = true
		}
	}
	if !foundB {
		t.Fatalf("expected Company B member mem_b_only in directory, got %+v", membersResp.Members)
	}

	// 5. Also verify SQLite-level transactional enrollment guard rejects stale enrollment writes!
	err = store.UpsertMemberScoped(ctx, im.Member{
		ID:          "mem_a_late",
		Kind:        im.MemberKindHuman,
		Status:      im.MemberStatusActive,
		Handle:      "late_a",
		DisplayName: "Late A",
	}, im.ScopeCompany, "enr_stale_generation")
	if !errors.Is(err, im.ErrStaleEnrollment) {
		t.Fatalf("R2-02 VIOLATION: expected ErrStaleEnrollment on stale SQLite member write, got %v", err)
	}
}

// R2-03 (P1): Company join MUST reject HTTP 200 `{}` without granting local membership,
// and SyncEvents MUST reject missing conversation fetch instead of fabricating self-membership.
func TestRegressionR2_03_RejectEmptyJoinAndNoPlaceholderSelfMembership(t *testing.T) {
	ctx := context.Background()
	now := im.NowTimestamp()

	msgPayload, _ := json.Marshal(im.WireMessageCreatedPayload{
		Message: im.WireMessage{
			ID:             "msg_unknown_1",
			ConversationID: "conv_ghost_99",
			SenderMemberID: "mem_other",
			ClientMsgID:    "cmsg_ghost_1",
			Body:           "Hello from ghost room",
			CreatedAt:      now,
		},
	})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_r203",
				MemberID: "mem_r203",
				Member:   im.WireMember{ID: "mem_r203", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "alice", DisplayName: "Alice"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{"members": []im.WireMember{
				{ID: "mem_r203", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "alice", DisplayName: "Alice"},
			}})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			chName := "private-ops"
			writeTestJSON(w, http.StatusOK, map[string]any{
				"conversations": []im.WireConversationSummary{
					{
						Conversation: im.WireConversation{
							ID:                "conv_priv_1",
							Kind:              im.ConversationKindChannel,
							Name:              &chName,
							MemberIDs:         []string{"mem_other"},
							CreatedByMemberID: "mem_other",
							CreatedAt:         now,
						},
					},
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations/conv_priv_1/members":
			// Malformed 200 `{}` response without canonical conversation or confirmed membership!
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v1/events":
			writeTestJSON(w, http.StatusOK, im.WireListEventsResponse{
				Events: []im.WireEvent{
					{
						Seq:        1,
						EventID:    "ev_ghost_1",
						Type:       im.WireEventMessageCreated,
						OccurredAt: now,
						Payload:    msgPayload,
					},
				},
				HasMore: false,
				NextSeq: 1,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations/conv_ghost_99":
			// Server refuses conversation metadata fetch.
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":{"code":"NOT_CONVERSATION_MEMBER","message":"not a member"}}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	svc, _ := im.NewService(ctx, im.ServiceOptions{
		Store:    store,
		KeyStore: im.NewMemoryKeyStore(),
	})
	defer svc.Close()

	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.URL,
		EnrollmentCode: "code-r203",
		DeviceLabel:    "Mac",
	}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}

	// 1. Empty 200 `{}` on JoinChannel MUST fail and NOT grant local membership!
	if _, err := svc.JoinChannel(ctx, "conv_priv_1"); err == nil {
		t.Fatalf("R2-03 VIOLATION: JoinChannel accepted HTTP 200 {}")
	}
	if ok, _ := store.IsConversationMember(ctx, "conv_priv_1", "mem_r203"); ok {
		t.Fatalf("R2-03 VIOLATION: JoinChannel granted local membership despite empty 200 {}")
	}

	// 2. SyncEvents MUST fail when missing conversation fetch fails, and NEVER fabricate self-membership!
	if _, err := svc.SyncEvents(ctx); err == nil {
		t.Fatalf("R2-03 VIOLATION: SyncEvents succeeded despite failed conversation fetch")
	}
	if ghost, _ := store.GetConversation(ctx, "conv_ghost_99"); ghost != nil {
		t.Fatalf("R2-03 VIOLATION: fabricated placeholder conversation %+v", ghost)
	}
	acc, _ := store.GetAccount(ctx)
	if acc.LastEventSeq != 0 {
		t.Fatalf("R2-03 VIOLATION: checkpoint advanced to %d on failed conversation fetch", acc.LastEventSeq)
	}
}

// R2-04 (P1): Reversed event page [2,1], regressive next_seq, and non-progressing has_more
// MUST be rejected BEFORE committing any event or advancing checkpoint.
func TestRegressionR2_04_RejectReversedAndNonProgressingEventPages(t *testing.T) {
	ctx := context.Background()
	now := im.NowTimestamp()
	memPayload, _ := json.Marshal(im.WireMemberUpdatedPayload{
		Member: im.WireMember{ID: "mem_peer", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "peer", DisplayName: "Peer"},
		Reason: "updated",
	})

	var mode atomic.Int32 // 1=reversed [2,1], 2=regressive next_seq, 3=non-progressing has_more

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_r204",
				MemberID: "mem_r204",
				Member:   im.WireMember{ID: "mem_r204", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "alice", DisplayName: "Alice"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{"members": []any{}})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/events":
			switch mode.Load() {
			case 1:
				writeTestJSON(w, http.StatusOK, im.WireListEventsResponse{
					Events: []im.WireEvent{
						{Seq: 2, EventID: "ev_2", Type: im.WireEventMemberUpdated, OccurredAt: now, Payload: memPayload},
						{Seq: 1, EventID: "ev_1", Type: im.WireEventMemberUpdated, OccurredAt: now, Payload: memPayload},
					},
					HasMore: false,
					NextSeq: 2,
				})
			case 2:
				writeTestJSON(w, http.StatusOK, im.WireListEventsResponse{
					Events: []im.WireEvent{
						{Seq: 1, EventID: "ev_1", Type: im.WireEventMemberUpdated, OccurredAt: now, Payload: memPayload},
						{Seq: 2, EventID: "ev_2", Type: im.WireEventMemberUpdated, OccurredAt: now, Payload: memPayload},
					},
					HasMore: false,
					NextSeq: 1,
				})
			case 3:
				writeTestJSON(w, http.StatusOK, im.WireListEventsResponse{
					Events:  []im.WireEvent{},
					HasMore: true,
					NextSeq: 0,
				})
			}
		}
	}))
	defer srv.Close()

	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	svc, _ := im.NewService(ctx, im.ServiceOptions{
		Store:    store,
		KeyStore: im.NewMemoryKeyStore(),
	})
	defer svc.Close()

	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.URL,
		EnrollmentCode: "code-r204",
		DeviceLabel:    "Mac",
	}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}

	for _, tc := range []struct {
		name string
		m    int32
	}{
		{"reversed_[2,1]", 1},
		{"regressive_next_seq", 2},
		{"non_progressing_has_more", 3},
	} {
		mode.Store(tc.m)
		if _, err := svc.SyncEvents(ctx); err == nil {
			t.Fatalf("R2-04 VIOLATION (%s): expected SyncEvents error, got nil", tc.name)
		}
		var receiptCount int
		_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_sync_receipts`).Scan(&receiptCount)
		if receiptCount != 0 {
			t.Fatalf("R2-04 VIOLATION (%s): committed %d receipts despite invalid page", tc.name, receiptCount)
		}
		acc, _ := store.GetAccount(ctx)
		if acc.LastEventSeq != 0 {
			t.Fatalf("R2-04 VIOLATION (%s): checkpoint advanced to %d", tc.name, acc.LastEventSeq)
		}
	}
}

type failingKeyVault struct {
	err error
}

func (f failingKeyVault) Seal(string, []byte) ([]byte, error) { return nil, f.err }
func (f failingKeyVault) Open(string, []byte) ([]byte, error) { return nil, f.err }

// R2-05 (P1): Vault loss MUST fail closed on sync receipt encryption without storing empty
// encrypted payloads or advancing last_event_seq.
func TestRegressionR2_05_VaultLossFailsClosedOnSyncEncryption(t *testing.T) {
	ctx := context.Background()
	now := im.NowTimestamp()
	memPayload, _ := json.Marshal(im.WireMemberUpdatedPayload{
		Member: im.WireMember{ID: "mem_peer", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "peer", DisplayName: "Peer"},
		Reason: "updated",
	})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_r205",
				MemberID: "mem_r205",
				Member:   im.WireMember{ID: "mem_r205", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "alice", DisplayName: "Alice"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{"members": []any{}})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/events":
			writeTestJSON(w, http.StatusOK, im.WireListEventsResponse{
				Events: []im.WireEvent{
					{Seq: 1, EventID: "ev_1", Type: im.WireEventMemberUpdated, OccurredAt: now, Payload: memPayload},
					{Seq: 2, EventID: "ev_2", Type: im.WireEventMemberUpdated, OccurredAt: now, Payload: memPayload},
				},
				HasMore: false,
				NextSeq: 2,
			})
		}
	}))
	defer srv.Close()

	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	svc, _ := im.NewService(ctx, im.ServiceOptions{
		Store:        store,
		KeyStore:     im.NewMemoryKeyStore(),
		ReceiptVault: failingKeyVault{err: errors.New("simulated vault loss")},
	})
	defer svc.Close()

	if _, err := svc.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.URL,
		EnrollmentCode: "code-r205",
		DeviceLabel:    "Mac",
	}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}

	_, err := svc.SyncEvents(ctx)
	if !errors.Is(err, im.ErrVaultUnavailable) {
		t.Fatalf("R2-05 VIOLATION: expected ErrVaultUnavailable on vault loss, got %v", err)
	}
	var receiptCount int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(1) FROM im_sync_receipts`).Scan(&receiptCount)
	if receiptCount != 0 {
		t.Fatalf("R2-05 VIOLATION: stored %d empty encrypted receipts despite vault loss", receiptCount)
	}
	acc, _ := store.GetAccount(ctx)
	if acc.LastEventSeq != 0 {
		t.Fatalf("R2-05 VIOLATION: checkpoint advanced to %d despite vault loss", acc.LastEventSeq)
	}
}

// R2-06 (P1): Competing conversation merge MUST preserve ALL dependent entities (messages,
// drafts, outbox) and MUST roll back the entire transaction on any unresolved conflict
// without deleting the competing row.
func TestRegressionR2_06_CompetingConversationMergePreservesDataAndRollsBackConflict(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())

	enrID := "enr_r206"
	if err := store.SaveAccount(ctx, im.AccountRecord{
		EnrollmentID: enrID,
		ServerURL:    "http://127.0.0.1:9999",
		DeviceID:     "dev_r206",
		MemberID:     "mem_r206",
		State:        im.AccountStateEnrolled,
	}); err != nil {
		t.Fatalf("SaveAccount: %v", err)
	}
	_ = store.UpsertMemberScoped(ctx, im.Member{ID: "mem_r206", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "alice", DisplayName: "Alice", IsLocal: true}, im.ScopeCompany, enrID)

	// Part A: Clean merge preserves message, draft, and queued outbox item.
	chName := "eng"
	_ = store.UpsertConversationScoped(ctx, im.Conversation{ID: "conv_local_a", Kind: im.ConversationKindChannel, Name: &chName, MemberIDs: []string{"mem_r206"}}, "mem_r206", im.ScopeCompany, enrID)
	_ = store.UpsertConversationScoped(ctx, im.Conversation{ID: "conv_remote_a", RemoteID: "conv_remote_a", Kind: im.ConversationKindChannel, Name: &chName, MemberIDs: []string{"mem_r206"}}, "mem_r206", im.ScopeCompany, enrID)

	if _, err := store.InsertMessage(ctx, im.Message{ID: "msg_a_1", ConversationID: "conv_remote_a", SenderMemberID: "mem_r206", ClientMsgID: "cmsg_a_1", Body: "preserve me"}); err != nil {
		t.Fatalf("InsertMessage A: %v", err)
	}
	if err := store.SaveDraft(ctx, "conv_remote_a", nil, "my unsent draft"); err != nil {
		t.Fatalf("SaveDraft A: %v", err)
	}
	if err := store.EnqueueOutbox(ctx, im.OutboxItem{
		ID:             "obx_a_1",
		EnrollmentID:   enrID,
		IdempotencyKey: "k_a_1",
		Operation:      im.OutboxOpSendMessage,
		ConversationID: "conv_remote_a",
		PayloadJSON:    `{}`,
		Status:         "pending",
	}); err != nil {
		t.Fatalf("EnqueueOutbox A: %v", err)
	}

	if err := store.ReconcileConversationRemote(ctx, enrID, "conv_local_a", "conv_remote_a"); err != nil {
		t.Fatalf("ReconcileConversationRemote clean merge: %v", err)
	}
	msgs, _ := store.ListMessages(ctx, "conv_local_a", "", im.Page{Limit: 50})
	if len(msgs.Messages) != 1 || msgs.Messages[0].Body != "preserve me" {
		t.Fatalf("R2-06 VIOLATION: message lost during merge: %+v", msgs.Messages)
	}
	drafts, _ := store.ListDrafts(ctx, []string{"mem_r206"})
	if len(drafts) != 1 || drafts[0].ConversationID != "conv_local_a" || drafts[0].Body != "my unsent draft" {
		t.Fatalf("R2-06 VIOLATION: draft lost during merge: %+v", drafts)
	}
	outboxItems, _ := store.ListOutbox(ctx, "pending")
	if len(outboxItems) != 1 || outboxItems[0].ConversationID != "conv_local_a" {
		t.Fatalf("R2-06 VIOLATION: outbox item lost during merge: %+v", outboxItems)
	}

	// Part B: Conflicting (sender, client_msg_id) tuple MUST fail and roll back cleanly!
	chName2 := "ops"
	_ = store.UpsertConversationScoped(ctx, im.Conversation{ID: "conv_local_b", Kind: im.ConversationKindChannel, Name: &chName2, MemberIDs: []string{"mem_r206"}}, "mem_r206", im.ScopeCompany, enrID)
	_ = store.UpsertConversationScoped(ctx, im.Conversation{ID: "conv_remote_b", RemoteID: "conv_remote_b", Kind: im.ConversationKindChannel, Name: &chName2, MemberIDs: []string{"mem_r206"}}, "mem_r206", im.ScopeCompany, enrID)
	_, _ = store.InsertMessage(ctx, im.Message{ID: "msg_b_local", ConversationID: "conv_local_b", SenderMemberID: "mem_r206", ClientMsgID: "dup_key", Body: "local body"})
	_, _ = store.InsertMessage(ctx, im.Message{ID: "msg_b_remote", ConversationID: "conv_remote_b", SenderMemberID: "mem_r206", ClientMsgID: "dup_key", Body: "conflicting remote body"})
	_ = store.SaveDraft(ctx, "conv_remote_b", nil, "must survive rollback")

	if err := store.ReconcileConversationRemote(ctx, enrID, "conv_local_b", "conv_remote_b"); err == nil {
		t.Fatalf("R2-06 VIOLATION: conflicting merge succeeded instead of rolling back")
	}
	compConv, _ := store.GetConversation(ctx, "conv_remote_b")
	if compConv == nil {
		t.Fatalf("R2-06 VIOLATION: competing conversation was deleted despite merge conflict!")
	}
	compMsgs, _ := store.ListMessages(ctx, "conv_remote_b", "", im.Page{Limit: 50})
	if len(compMsgs.Messages) != 1 || compMsgs.Messages[0].Body != "conflicting remote body" {
		t.Fatalf("R2-06 VIOLATION: competing conversation message lost after rollback: %+v", compMsgs.Messages)
	}
}

// R2-07 (P1): Published-bot DM MUST use canonical local member IDs for dm_key so
// open -> flush -> sync -> open NEVER creates duplicate DMs.
func TestRegressionR2_07_PublishedBotDMCanonicalKeyNoDuplicates(t *testing.T) {
	ctx := context.Background()
	now := im.NowTimestamp()
	remoteBotID := "mem_remote_bot_r207"
	remoteDMID := "conv_remote_dm_r207"
	var dmCreated atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_r207",
				MemberID: "mem_self_r207",
				Member:   im.WireMember{ID: "mem_self_r207", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "alice", DisplayName: "Alice"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/bots":
			hostDev := "dev_r207"
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"bot": im.WireMember{
					ID:           remoteBotID,
					Kind:         im.MemberKindBot,
					Status:       im.MemberStatusActive,
					Handle:       "helperbot",
					DisplayName:  "Helper Bot",
					HostDeviceID: &hostDev,
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations/dm":
			dmCreated.Store(true)
			writeTestJSON(w, http.StatusCreated, im.WireDMResponse{
				Created: true,
				Conversation: im.WireConversation{
					ID:                remoteDMID,
					Kind:              im.ConversationKindDM,
					MemberIDs:         []string{"mem_self_r207", remoteBotID},
					CreatedByMemberID: "mem_self_r207",
					CreatedAt:         now,
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			hostDev := "dev_r207"
			writeTestJSON(w, http.StatusOK, map[string]any{
				"members": []im.WireMember{
					{ID: "mem_self_r207", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "alice", DisplayName: "Alice"},
					{ID: remoteBotID, Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "helperbot", DisplayName: "Helper Bot", HostDeviceID: &hostDev},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			var convs []im.WireConversationSummary
			if dmCreated.Load() {
				convs = append(convs, im.WireConversationSummary{
					Conversation: im.WireConversation{
						ID:                remoteDMID,
						Kind:              im.ConversationKindDM,
						MemberIDs:         []string{"mem_self_r207", remoteBotID},
						CreatedByMemberID: "mem_self_r207",
						CreatedAt:         now,
					},
				})
			}
			writeTestJSON(w, http.StatusOK, map[string]any{"conversations": convs})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/events":
			var evs []im.WireEvent
			var nextSeq uint64
			if dmCreated.Load() {
				p, _ := json.Marshal(im.WireConversationCreatedPayload{
					Conversation: im.WireConversation{
						ID:                remoteDMID,
						Kind:              im.ConversationKindDM,
						MemberIDs:         []string{"mem_self_r207", remoteBotID},
						CreatedByMemberID: "mem_self_r207",
						CreatedAt:         now,
					},
				})
				evs = append(evs, im.WireEvent{Seq: 1, EventID: "ev_dm_1", Type: im.WireEventConversationCreated, OccurredAt: now, Payload: p})
				nextSeq = 1
			}
			writeTestJSON(w, http.StatusOK, im.WireListEventsResponse{Events: evs, HasMore: false, NextSeq: nextSeq})
		}
	}))
	defer srv.Close()

	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	svc, _ := im.NewService(ctx, im.ServiceOptions{
		Store:    store,
		KeyStore: im.NewMemoryKeyStore(),
	})
	defer svc.Close()

	if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	bot, err := svc.RegisterLocalBot(ctx, "helper-bot", "helperbot", "Helper Bot")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	if _, err := svc.PublishBots(ctx, []string{"helper-bot"}, true); err != nil {
		t.Fatalf("PublishBots: %v", err)
	}

	dm1, err := svc.OpenDM(ctx, bot.ID)
	if err != nil {
		t.Fatalf("OpenDM #1: %v", err)
	}
	if _, err := svc.FlushOutbox(ctx); err != nil {
		t.Fatalf("FlushOutbox: %v", err)
	}
	if _, err := svc.SyncEvents(ctx); err != nil {
		t.Fatalf("SyncEvents: %v", err)
	}
	if err := svc.PullRemoteState(ctx); err != nil {
		t.Fatalf("PullRemoteState: %v", err)
	}
	dm2, err := svc.OpenDM(ctx, bot.ID)
	if err != nil {
		t.Fatalf("OpenDM #2: %v", err)
	}
	if dm2.ID != dm1.ID {
		t.Fatalf("R2-07 VIOLATION: duplicate DM created: first=%q second=%q", dm1.ID, dm2.ID)
	}
	convs, err := svc.ListConversations(ctx, im.Page{Limit: 50})
	if err != nil {
		t.Fatalf("ListConversations: %v", err)
	}
	if len(convs.Conversations) != 1 {
		t.Fatalf("R2-07 VIOLATION: expected exactly 1 DM conversation, got %d", len(convs.Conversations))
	}
}

// R2-08 (P1): 12 concurrent identical idempotent sends MUST ALL succeed returning the exact
// same message ID, and reusing client_msg_id with a changed also_send_to_channel flag MUST
// fail with 409 IM_IDEMPOTENCY_CONFLICT.
func TestRegressionR2_08_ConcurrentIdempotentSendsAndMirrorFlagConflict(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store})
	defer svc.Close()

	ch, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "idemp-race"})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}

	const N = 12
	start := make(chan struct{})
	var wg sync.WaitGroup
	ids := make([]string, N)
	errs := make([]error, N)
	for i := 0; i < N; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			res, err := svc.SendMessage(ctx, ch.ID, im.SendInput{
				ClientMsgID: "cmsg-concurrent-12",
				Body:        "identical concurrent payload",
			})
			errs[idx] = err
			ids[idx] = res.Message.ID
		}(i)
	}
	close(start)
	wg.Wait()

	firstID := ""
	for i := 0; i < N; i++ {
		if errs[i] != nil {
			t.Fatalf("R2-08 VIOLATION: goroutine %d failed on identical concurrent send: %v", i, errs[i])
		}
		if firstID == "" {
			firstID = ids[i]
		} else if ids[i] != firstID {
			t.Fatalf("R2-08 VIOLATION: goroutine %d returned different message ID %q vs %q", i, ids[i], firstID)
		}
	}
	msgs, _ := svc.ListMessages(ctx, ch.ID, im.Page{Limit: 50})
	if len(msgs.Messages) != 1 {
		t.Fatalf("R2-08 VIOLATION: expected 1 persisted message, got %d", len(msgs.Messages))
	}

	// Now verify changed also_send_to_channel flag triggers 409 IM_IDEMPOTENCY_CONFLICT!
	rootID := firstID
	if _, err := svc.SendMessage(ctx, ch.ID, im.SendInput{
		ClientMsgID:       "cmsg-mirror-check",
		RootID:            &rootID,
		Body:              "thread reply",
		AlsoSendToChannel: false,
	}); err != nil {
		t.Fatalf("initial thread reply: %v", err)
	}
	_, err = svc.SendMessage(ctx, ch.ID, im.SendInput{
		ClientMsgID:       "cmsg-mirror-check",
		RootID:            &rootID,
		Body:              "thread reply",
		AlsoSendToChannel: true,
	})
	var he *im.HostError
	if !errors.As(err, &he) || he.Code != im.HostErrIdempotencyConflict || he.Status != http.StatusConflict {
		t.Fatalf("R2-08 VIOLATION: expected 409 IM_IDEMPOTENCY_CONFLICT on changed mirror flag, got %v", err)
	}
}

// R2-09 (P1): Deep symlink traversal (`linked/one/two/key`) MUST be rejected via ancestor
// os.OpenRoot walking without writing outside the intended directory.
func TestRegressionR2_09_DeepSymlinkTraversalRejected(t *testing.T) {
	outside := t.TempDir()
	base := t.TempDir()
	linkPath := filepath.Join(base, "linked")
	if err := os.Symlink(outside, linkPath); err != nil {
		t.Fatalf("os.Symlink: %v", err)
	}

	master := make([]byte, 32)
	for i := range master {
		master[i] = byte(i + 7)
	}
	vault, _ := im.NewAEADKeyVault(master)
	pair, _ := im.GenerateIdentityKeyPair()

	deepTarget := filepath.Join(linkPath, "one", "two", "device-key.json")
	for _, tc := range []struct {
		name        string
		trustedRoot string
	}{
		{"with_trusted_root", base},
		{"default_root_walk", ""},
	} {
		ks := im.NewFileKeyStoreWithOptions(im.FileKeyStoreOptions{
			Path:        deepTarget,
			TrustedRoot: tc.trustedRoot,
			Vault:       vault,
		})
		err := ks.Save(pair)
		if !errors.Is(err, im.ErrUnsafeKeyPath) {
			t.Fatalf("R2-09 VIOLATION (%s): expected ErrUnsafeKeyPath for deep symlink traversal, got %v", tc.name, err)
		}
		escaped := filepath.Join(outside, "one", "two", "device-key.json")
		if _, statErr := os.Stat(escaped); !os.IsNotExist(statErr) {
			t.Fatalf("R2-09 VIOLATION (%s): key file escaped outside intended tree at %s!", tc.name, escaped)
		}
	}
}

// R2-10 (P1): MacOSKeychainVault MUST NEVER pass secrets in process argv, MUST NOT use -U,
// and MUST fail closed without overwriting existing keys on non-44 lookup errors.
func TestRegressionR2_10_KeychainNoArgvSecretAndNoOverwriteOnNon44Error(t *testing.T) {
	type invocation struct {
		args  []string
		stdin string
	}

	// Case 1: Exit code 44 (errSecItemNotFound) creates key strictly via stdin `-i` without `-U` or secret in argv.
	var calls1 []invocation
	vault1 := im.NewMacOSKeychainVault("ai.gian.test.r210")
	vault1.Runner = func(_ string, args []string, stdin string) ([]byte, int, error) {
		calls1 = append(calls1, invocation{args: append([]string(nil), args...), stdin: stdin})
		if len(args) > 0 && args[0] == "find-generic-password" {
			return []byte("The specified item could not be found in the keychain."), 44, errors.New("exit status 44")
		}
		return nil, 0, nil
	}
	ct, err := vault1.Seal("profile-1", []byte("plaintext-secret"))
	if err != nil {
		t.Fatalf("Seal on exit 44: %v", err)
	}
	if len(calls1) != 2 {
		t.Fatalf("expected 2 security calls (find + stdin add), got %d", len(calls1))
	}
	addCall := calls1[1]
	if len(addCall.args) != 1 || addCall.args[0] != "-i" {
		t.Fatalf("R2-10 VIOLATION: expected /usr/bin/security -i, got args=%v", addCall.args)
	}
	for _, a := range addCall.args {
		if a == "-w" || a == "-U" || len(a) >= 32 {
			t.Fatalf("R2-10 VIOLATION: secret or -U leaked in argv: %v", addCall.args)
		}
	}
	if !strings.Contains(addCall.stdin, "add-generic-password") || strings.Contains(addCall.stdin, " -U ") {
		t.Fatalf("R2-10 VIOLATION: unexpected stdin command: %q", addCall.stdin)
	}
	pt, err := vault1.Open("profile-1", ct)
	if err != nil || string(pt) != "plaintext-secret" {
		t.Fatalf("Open roundtrip failed: err=%v pt=%q", err, string(pt))
	}

	// Case 2: Non-44 error (e.g. exit 36 errSecAuthFailed / keychain locked) MUST fail closed and NEVER write!
	var calls2 []invocation
	vault2 := im.NewMacOSKeychainVault("ai.gian.test.r210")
	vault2.Runner = func(_ string, args []string, stdin string) ([]byte, int, error) {
		calls2 = append(calls2, invocation{args: append([]string(nil), args...), stdin: stdin})
		return []byte("User interaction is not allowed."), 36, errors.New("exit status 36")
	}
	if _, err := vault2.Seal("profile-locked", []byte("secret")); !errors.Is(err, im.ErrVaultUnavailable) {
		t.Fatalf("R2-10 VIOLATION: expected ErrVaultUnavailable on exit 36, got %v", err)
	}
	if len(calls2) != 1 {
		t.Fatalf("R2-10 VIOLATION: attempted %d calls (must NOT call add-generic-password on non-44 error)", len(calls2))
	}
}

// R2-11 (P1): Lifecycle gates MUST block held PublishBots, block restored disabled accounts
// from flushing pending outbox ops, and cleanly restore workers if Unenroll aborts before
// committing the clearing marker.
func TestRegressionR2_11_LifecycleGatesHeldDisabledAndFailedUnenrollRestore(t *testing.T) {
	t.Skip("Company IM persisted enrollment restore is retired")
	ctx := context.Background()
	var (
		botPublishHits atomic.Int32
		sendHits       atomic.Int32
		channelHits    atomic.Int32
	)
	now := im.NowTimestamp()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_r211",
				MemberID: "mem_r211",
				Member:   im.WireMember{ID: "mem_r211", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "alice", DisplayName: "Alice"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{"members": []any{}})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/bots":
			botPublishHits.Add(1)
			writeTestJSON(w, http.StatusCreated, map[string]any{"bot": im.WireMember{ID: "mem_bot_1", Kind: im.MemberKindBot, Status: im.MemberStatusActive, Handle: "b1", DisplayName: "B1"}})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations":
			channelHits.Add(1)
			name := "chan"
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"conversation": im.WireConversation{ID: "conv_srv_r211", Kind: im.ConversationKindChannel, Name: &name, MemberIDs: []string{"mem_r211"}, CreatedByMemberID: "mem_r211", CreatedAt: now},
			})
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/messages"):
			sendHits.Add(1)
			var req im.WireSendMessageRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			writeTestJSON(w, http.StatusCreated, map[string]any{
				"message": im.WireMessage{
					ID:             fmt.Sprintf("msg_srv_%d", sendHits.Load()),
					ConversationID: "conv_srv_r211",
					SenderMemberID: "mem_r211",
					SenderDeviceID: "dev_r211",
					ClientMsgID:    req.ClientMsgID,
					Body:           req.Body,
					CreatedAt:      now,
				},
			})
		default:
			writeTestJSON(w, http.StatusOK, map[string]any{"events": []any{}, "has_more": false, "next_seq": 0})
		}
	}))
	defer srv.Close()

	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	ks := im.NewMemoryKeyStore()
	svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store, KeyStore: ks})

	if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if _, err := svc.RegisterLocalBot(ctx, "bot-one", "botone", "Bot One"); err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}

	// Part A: Held (disconnected) account MUST block PublishBots with 0 HTTP requests!
	if _, err := svc.Disconnect(ctx); err != nil {
		t.Fatalf("Disconnect: %v", err)
	}
	if _, err := svc.PublishBots(ctx, []string{"bot-one"}, true); err == nil {
		t.Fatalf("R2-11 VIOLATION: held PublishBots succeeded")
	}
	if botPublishHits.Load() != 0 {
		t.Fatalf("R2-11 VIOLATION: held PublishBots transmitted %d HTTP requests", botPublishHits.Load())
	}

	// Enqueue 2 pending outbox items while disconnected.
	ch, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "queued-ch"})
	if err != nil {
		t.Fatalf("CreateChannel while disconnected: %v", err)
	}
	if _, err := svc.SendMessage(ctx, ch.ID, im.SendInput{Body: "queued msg"}); err != nil {
		t.Fatalf("SendMessage while disconnected: %v", err)
	}
	svc.Close()

	// Part B: Restart with CompanyDisabled=true MUST NOT flush those 2 pending outbox ops!
	disabledSvc, err := im.NewService(ctx, im.ServiceOptions{
		Store:           store,
		KeyStore:        ks,
		CompanyDisabled: true,
	})
	if err != nil {
		t.Fatalf("NewService(CompanyDisabled): %v", err)
	}
	disabledSvc.Start(ctx)
	_, _ = disabledSvc.FlushOutbox(ctx)
	time.Sleep(50 * time.Millisecond)
	disabledSvc.Close()
	if channelHits.Load() != 0 || sendHits.Load() != 0 {
		t.Fatalf("R2-11 VIOLATION: disabled restored account flushed ops (channels=%d sends=%d)", channelHits.Load(), sendHits.Load())
	}

	// Part C: Reconnect, then abort Unenroll via clearing-marker failure -> workers MUST recover!
	activeSvc, err := im.NewService(ctx, im.ServiceOptions{Store: store, KeyStore: ks})
	if err != nil {
		t.Fatalf("NewService(active): %v", err)
	}
	defer activeSvc.Close()
	activeSvc.Start(ctx)
	if _, err := activeSvc.Reconnect(ctx); err != nil {
		t.Fatalf("Reconnect: %v", err)
	}
	if _, err := activeSvc.FlushOutbox(ctx); err != nil {
		t.Fatalf("FlushOutbox after reconnect: %v", err)
	}
	beforeSends := sendHits.Load()

	// Inject trigger blocking clearing_marker update on im_accounts.
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER fail_clearing_marker BEFORE UPDATE OF clearing_marker ON im_accounts
		BEGIN
			SELECT RAISE(ABORT, 'injected clearing marker failure');
		END;
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}
	if _, err := activeSvc.Unenroll(ctx, true); err == nil {
		t.Fatalf("expected Unenroll to fail on clearing marker trigger")
	}
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER fail_clearing_marker`)

	// Outbox/worker state MUST be restored so a subsequent send flushes cleanly!
	if _, err := activeSvc.SendMessage(ctx, ch.ID, im.SendInput{Body: "after aborted unenroll"}); err != nil {
		t.Fatalf("SendMessage after aborted unenroll: %v", err)
	}
	res, err := activeSvc.FlushOutbox(ctx)
	if err != nil || res.Remaining != 0 || sendHits.Load() <= beforeSends {
		t.Fatalf("R2-11 VIOLATION: outbox remained permanently paused after aborted Unenroll (res=%+v, err=%v, sends=%d->%d)", res, err, beforeSends, sendHits.Load())
	}
}

// R2-12 (P1): Local unpublished-bot DM created while enrolled MUST use localOwner.ID so it
// stays accessible after unenroll while company self-member is completely purged.
func TestRegressionR2_12_LocalUnpublishedBotDMUsesLocalOwnerAcrossUnenroll(t *testing.T) {
	ctx := context.Background()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			writeTestJSON(w, http.StatusCreated, im.WireEnrollResponse{
				DeviceID: "dev_r212",
				MemberID: "mem_company_self_r212",
				Member:   im.WireMember{ID: "mem_company_self_r212", Kind: im.MemberKindHuman, Status: im.MemberStatusActive, Handle: "alice", DisplayName: "Alice"},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			writeTestJSON(w, http.StatusOK, map[string]any{"members": []any{}})
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			writeTestJSON(w, http.StatusOK, map[string]any{"conversations": []any{}})
		default:
			writeTestJSON(w, http.StatusOK, map[string]any{"events": []any{}, "has_more": false, "next_seq": 0})
		}
	}))
	defer srv.Close()

	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store, KeyStore: im.NewMemoryKeyStore()})
	defer svc.Close()

	if _, err := svc.Enroll(ctx, im.EnrollInput{ServerURL: srv.URL, EnrollmentCode: "c", DeviceLabel: "Mac"}); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	localBot, err := svc.RegisterLocalBot(ctx, "private-assistant", "privbot", "Private Assistant")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}

	dm, err := svc.OpenDM(ctx, localBot.ID)
	if err != nil {
		t.Fatalf("OpenDM with unpublished local bot while enrolled: %v", err)
	}
	for _, mid := range dm.MemberIDs {
		if mid == "mem_company_self_r212" {
			t.Fatalf("R2-12 VIOLATION: local unpublished-bot DM used company self-member ID: %+v", dm.MemberIDs)
		}
	}
	if _, err := svc.SendMessage(ctx, dm.ID, im.SendInput{Body: "private local note"}); err != nil {
		t.Fatalf("SendMessage in local DM: %v", err)
	}

	if _, err := svc.Unenroll(ctx, true); err != nil {
		t.Fatalf("Unenroll: %v", err)
	}

	// Company self-member MUST be completely purged.
	if m, _ := store.GetMember(ctx, "mem_company_self_r212"); m != nil {
		t.Fatalf("R2-12 VIOLATION: company self-member survived unenroll: %+v", m)
	}
	// Local unpublished-bot DM MUST remain completely accessible after unenroll!
	details, err := svc.GetConversation(ctx, dm.ID)
	if err != nil {
		t.Fatalf("R2-12 VIOLATION: local unpublished-bot DM became inaccessible after unenroll: %v", err)
	}
	msgs, err := svc.ListMessages(ctx, details.Conversation.ID, im.Page{Limit: 50})
	if err != nil || len(msgs.Messages) != 1 || msgs.Messages[0].Body != "private local note" {
		t.Fatalf("R2-12 VIOLATION: local DM messages inaccessible after unenroll: err=%v msgs=%+v", err, msgs.Messages)
	}
}

// R2-13 (P1): 6 concurrent bot sends under BotHopCap=1 MUST produce EXACTLY 1 wake,
// and ONLY fresh human input resets the hop counter.
func TestRegressionR2_13_ConcurrentBotSendsRespectAtomicHopCap(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	wake := &stubBotWake{phase: im.PhaseWorking}
	svc, _ := im.NewService(ctx, im.ServiceOptions{
		Store:     store,
		BotWake:   wake,
		BotHopCap: 1,
	})
	defer svc.Close()

	botA, _ := svc.RegisterLocalBot(ctx, "bot-a", "bota", "Bot A")
	botB, _ := svc.RegisterLocalBot(ctx, "bot-b", "botb", "Bot B")
	ch, err := svc.CreateChannel(ctx, im.CreateChannelInput{
		Name:      "hop-race",
		MemberIDs: []string{botA.ID, botB.ID},
	})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}

	const N = 6
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := 0; i < N; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			asBot := botA.ID
			_, err := svc.SendMessage(ctx, ch.ID, im.SendInput{
				Body:     fmt.Sprintf("bot ping %d", idx),
				Mentions: []string{botB.ID},
				AsBotID:  &asBot,
			})
			if err != nil {
				t.Errorf("bot send %d: %v", idx, err)
			}
		}(i)
	}
	close(start)
	wg.Wait()

	if got := wake.count(); got != 1 {
		t.Fatalf("R2-13 VIOLATION: 6 concurrent bot sends with BotHopCap=1 produced %d wakes, want EXACTLY 1", got)
	}

	// Fresh human input resets the hop counter, allowing 1 new bot wake.
	if _, err := svc.SendMessage(ctx, ch.ID, im.SendInput{Body: "human reset"}); err != nil {
		t.Fatalf("human reset send: %v", err)
	}
	asBot := botA.ID
	if _, err := svc.SendMessage(ctx, ch.ID, im.SendInput{
		Body:     "bot ping after human reset",
		Mentions: []string{botB.ID},
		AsBotID:  &asBot,
	}); err != nil {
		t.Fatalf("bot send after reset: %v", err)
	}
	if got := wake.count(); got != 2 {
		t.Fatalf("expected 2 total wakes after human reset, got %d", got)
	}
}

type toggleWakeDriver struct {
	mu       sync.Mutex
	fail     bool
	requests []im.BotWakeRequest
}

func (d *toggleWakeDriver) WakeBot(_ context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.requests = append(d.requests, req)
	if d.fail {
		return im.BotWakeResult{}, errors.New("bot offline")
	}
	p := im.PhaseWorking
	return im.BotWakeResult{Phase: &p}, nil
}

func (d *toggleWakeDriver) snapshot() []im.BotWakeRequest {
	d.mu.Lock()
	defer d.mu.Unlock()
	cp := make([]im.BotWakeRequest, len(d.requests))
	copy(cp, d.requests)
	return cp
}

// R2-14 (P1): Atomic claim prevents duplicate wake on post-dispatch failure/replay, and
// RetryDispatch durably persists retry attempts while enforcing the original expires_at TTL.
func TestRegressionR2_14_DurableClaimFIFOAndPersistedRetryWithExpiry(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	wake := &toggleWakeDriver{}
	svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store, BotWake: wake})
	defer svc.Close()

	bot, _ := svc.RegisterLocalBot(ctx, "fifo-bot", "fifobot", "FIFO Bot")
	ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "fifo-room", MemberIDs: []string{bot.ID}})

	// Part A: Abort post-dispatch status='done' update -> claim already persisted, so replay NEVER double-wakes!
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER fail_wake_done BEFORE UPDATE OF status ON im_wake_intents
		WHEN NEW.status = 'done'
		BEGIN
			SELECT RAISE(ABORT, 'post-dispatch update failed');
		END;
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}
	if _, err := svc.SendMessage(ctx, ch.ID, im.SendInput{Body: "wake once", Mentions: []string{bot.ID}}); err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	if got := len(wake.snapshot()); got != 1 {
		t.Fatalf("expected 1 wake, got %d", got)
	}
	// Simulate restart / replay claiming pending intents for bot.
	claimedAgain, err := store.ClaimNextWakeIntent(ctx, bot.ID, time.Now().UTC())
	if err != nil {
		t.Fatalf("ClaimNextWakeIntent: %v", err)
	}
	if claimedAgain != nil {
		t.Fatalf("R2-14 VIOLATION: already-claimed intent was re-claimed on replay: %+v", claimedAgain)
	}
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER fail_wake_done`)

	// Part B: Failing dispatch -> RetryDispatch persists attempt=2 & succeeds -> expired intent rejected!
	wake.mu.Lock()
	wake.fail = true
	wake.mu.Unlock()

	sent2, err := svc.SendMessage(ctx, ch.ID, im.SendInput{Body: "retry me", Mentions: []string{bot.ID}})
	if err != nil {
		t.Fatalf("SendMessage #2: %v", err)
	}
	wake.mu.Lock()
	wake.fail = false
	wake.mu.Unlock()

	if _, err := svc.RetryDispatch(ctx, ch.ID, sent2.Message.ID, bot.ID); err != nil {
		t.Fatalf("RetryDispatch: %v", err)
	}
	reqs := wake.snapshot()
	if len(reqs) != 3 || reqs[2].Attempt != 2 || reqs[2].IntentID == "" || reqs[2].IntentID != reqs[1].IntentID {
		t.Fatalf("R2-14 VIOLATION: retry did not reuse durable persisted intent (reqs=%+v)", reqs)
	}

	// Backdate expires_at into the past and mark receipt offline -> RetryDispatch MUST reject expired intent!
	past := im.FormatTimestamp(time.Now().UTC().Add(-time.Hour))
	if _, err := db.Writer().ExecContext(ctx, `
		UPDATE im_wake_intents SET expires_at = ?, status = 'failed' WHERE message_id = ? AND bot_member_id = ?
	`, past, sent2.Message.ID, bot.ID); err != nil {
		t.Fatalf("backdate expires_at: %v", err)
	}
	off := im.DispatchOffline
	_, _ = svc.UpdateReceipt(ctx, ch.ID, im.Receipt{MessageID: sent2.Message.ID, BotMemberID: bot.ID, Dispatch: &off}, "offline")

	if _, err := svc.RetryDispatch(ctx, ch.ID, sent2.Message.ID, bot.ID); err == nil {
		t.Fatalf("R2-14 VIOLATION: RetryDispatch succeeded on expired wake intent")
	}
	if len(wake.snapshot()) != 3 {
		t.Fatalf("R2-14 VIOLATION: WakeBot was invoked for expired intent")
	}
}

// R2-15 (P2): Stock tests MUST NEVER invoke real macOS Keychain; OS Keychain testing is
// strictly gated behind opt-in env var GIAN_TEST_OS_KEYCHAIN=1.
func TestRegressionR2_15_OptInKeychainNeverRunsInStockTests(t *testing.T) {
	// Isolated AEAD vault works in any temp HOME with zero OS Keychain interaction.
	keyPath := filepath.Join(t.TempDir(), "isolated", "device-key.json")
	master := make([]byte, 32)
	for i := range master {
		master[i] = byte(0xA0 + i)
	}
	vault, err := im.NewAEADKeyVault(master)
	if err != nil {
		t.Fatalf("NewAEADKeyVault: %v", err)
	}
	ks := im.NewFileKeyStoreWithOptions(im.FileKeyStoreOptions{
		Path:  keyPath,
		Vault: vault,
	})
	pair, err := im.GenerateIdentityKeyPair()
	if err != nil {
		t.Fatalf("GenerateIdentityKeyPair: %v", err)
	}
	if err := ks.Save(pair); err != nil {
		t.Fatalf("Save: %v", err)
	}
	loaded, err := ks.Load()
	if err != nil || !bytes.Equal(loaded.PrivateKey, pair.PrivateKey) {
		t.Fatalf("Load mismatch: err=%v", err)
	}

	if os.Getenv("GIAN_TEST_OS_KEYCHAIN") != "1" {
		return
	}
	// Real OS Keychain integration test runs ONLY when explicitly opted in via GIAN_TEST_OS_KEYCHAIN=1.
	osVault := im.NewMacOSKeychainVault("ai.gian.test.optin")
	profile := fmt.Sprintf("optin-%d", time.Now().UnixNano())
	ct, err := osVault.Seal(profile, []byte("hello"))
	if err != nil {
		t.Fatalf("opt-in OS vault Seal: %v", err)
	}
	pt, err := osVault.Open(profile, ct)
	if err != nil || string(pt) != "hello" {
		t.Fatalf("opt-in OS vault Open: err=%v pt=%q", err, string(pt))
	}
}

// R2-16 (P2): Pin endpoint MUST reject JSON `null`, bare whitespace, empty body, arrays,
// and missing application/json Content-Type, accepting ONLY `{}` with application/json.
func TestRegressionR2_16_StrictPinRejectsNullAndWhitespace(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store})
	defer svc.Close()

	ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "pin-strict"})
	sent, _ := svc.SendMessage(ctx, ch.ID, im.SendInput{Body: "pin target"})

	mux := http.NewServeMux()
	ts := httptest.NewUnstartedServer(mux)
	ts.Start()
	defer ts.Close()
	svc.RegisterRoutesWithOptions(mux, im.HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: ts.URL,
	})

	pinURL := fmt.Sprintf("%s/api/im/conversations/%s/messages/%s/pin", ts.URL, ch.ID, sent.Message.ID)
	badCases := []struct {
		name string
		ct   string
		body string
	}{
		{"json_null", "application/json", "null"},
		{"bare_whitespace", "application/json", "   \n\t  "},
		{"empty_body", "application/json", ""},
		{"json_array", "application/json", "[]"},
		{"missing_content_type", "", "{}"},
		{"wrong_content_type", "text/plain", "{}"},
		{"unknown_field", "application/json", `{"extra":true}`},
	}
	for _, tc := range badCases {
		req, _ := http.NewRequest(http.MethodPost, pinURL, strings.NewReader(tc.body))
		req.Header.Set("Origin", ts.URL)
		if tc.ct != "" {
			req.Header.Set("Content-Type", tc.ct)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST pin (%s): %v", tc.name, err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("R2-16 VIOLATION (%s): got %d want 400", tc.name, resp.StatusCode)
		}
	}

	// Exact contract `{}` + `application/json` MUST return 200!
	okReq, _ := http.NewRequest(http.MethodPost, pinURL, strings.NewReader(`{}`))
	okReq.Header.Set("Origin", ts.URL)
	okReq.Header.Set("Content-Type", "application/json")
	okResp, err := http.DefaultClient.Do(okReq)
	if err != nil {
		t.Fatalf("POST pin valid: %v", err)
	}
	okResp.Body.Close()
	if okResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for valid {} pin, got %d", okResp.StatusCode)
	}
}

// R2-17 (P2): Assembly test with real M1 authentication AND realistic M3 4-verb IM
// translation semantics (404 Scope not found on unseeded conversation, 200 on all 4 verbs
// GET/PATCH/POST/DELETE for a seeded conversation) + authenticated IM routing.
func TestRegressionR2_17_RealM1AuthAndM3FourVerbTranslationAssembly(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
	svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store})
	defer svc.Close()

	const desktopTok = "desktop-tok-r217"
	authMgr := auth.NewManager(auth.ManagerOptions{
		Required: true,
		Store:    db,
		DataDir:  t.TempDir(),
	})
	_ = authMgr.EnsureConfigured(ctx, "admin", "pw-r217", io.Discard)
	sessionTok, _, err := authMgr.Login(ctx, "admin", "pw-r217")
	if err != nil {
		t.Fatalf("Login: %v", err)
	}

	// Real M1 handler enforcing Desktop + Web Auth.
	m1Server := httpapi.NewHandler(httpapi.ServerDeps{
		Config: config.Config{
			Host:           "127.0.0.1",
			Port:           8990,
			ReleaseVersion: "0.8.0-test",
			DesktopToken:   desktopTok,
			AuthRequired:   true,
		},
		Store:          db,
		Auth:           authMgr,
		ExpectedOrigin: "http://127.0.0.1:8990",
	})
	defer m1Server.Close()

	// Realistic M3 4-verb IM translation router backed by real im_conversations lookup
	// (404 "Scope not found" when channelId does not exist; 200 for all 4 verbs when seeded).
	m3Mux := http.NewServeMux()
	checkScope := func(w http.ResponseWriter, r *http.Request) (string, bool) {
		chID := r.PathValue("channelId")
		conv, gerr := store.GetConversation(r.Context(), chID)
		if gerr != nil || conv == nil {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"Scope not found"}`))
			return "", false
		}
		return chID, true
	}
	m3Mux.HandleFunc("GET /api/im/{channelId}/translation/state", func(w http.ResponseWriter, r *http.Request) {
		if _, ok := checkScope(w, r); !ok {
			return
		}
		writeTestJSON(w, http.StatusOK, map[string]any{"enabled": true, "results": []any{}})
	})
	m3Mux.HandleFunc("PATCH /api/im/{channelId}/translation/state", func(w http.ResponseWriter, r *http.Request) {
		if _, ok := checkScope(w, r); !ok {
			return
		}
		writeTestJSON(w, http.StatusOK, map[string]any{"enabled": true})
	})
	m3Mux.HandleFunc("POST /api/im/{channelId}/translation/requests", func(w http.ResponseWriter, r *http.Request) {
		if _, ok := checkScope(w, r); !ok {
			return
		}
		writeTestJSON(w, http.StatusOK, map[string]any{"requestId": "req-1", "status": "completed"})
	})
	m3Mux.HandleFunc("DELETE /api/im/{channelId}/translation/requests/{requestId}", func(w http.ResponseWriter, r *http.Request) {
		if _, ok := checkScope(w, r); !ok {
			return
		}
		writeTestJSON(w, http.StatusOK, map[string]any{"deleted": true, "requestId": r.PathValue("requestId")})
	})

	// Compose M3 translation inside M1's auth boundary, then wrap with IM WrapHandler!
	m1WithM3 := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/im/") && strings.Contains(r.URL.Path, "/translation/") {
			// Enforce M1 Desktop + Web Auth before dispatching M3 translation routes!
			if r.Header.Get("X-Gian-Desktop-Token") != desktopTok {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			c, cerr := r.Cookie("gian_session")
			if cerr != nil {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			if _, ok := authMgr.ValidateToken(c.Value); !ok {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			m3Mux.ServeHTTP(w, r)
			return
		}
		m1Server.ServeHTTP(w, r)
	})

	assembled := svc.WrapHandler(m1WithM3, im.HTTPOptions{
		BindHost:             "127.0.0.1",
		ExpectedOrigin:       "http://127.0.0.1:8990",
		DesktopToken:         desktopTok,
		AuthRequired:         true,
		ValidateSessionToken: authMgr.ValidateToken,
	})

	doAuth := func(method, path, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, "http://127.0.0.1:8990"+path, strings.NewReader(body))
		req.Header.Set("Origin", "http://127.0.0.1:8990")
		req.Header.Set("X-Gian-Desktop-Token", desktopTok)
		req.AddCookie(&http.Cookie{Name: "gian_session", Value: sessionTok})
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		assembled.ServeHTTP(rec, req)
		return rec
	}

	// 1. Unseeded channel MUST return 404 Scope not found on M3 translation!
	recMissing := doAuth(http.MethodGet, "/api/im/ch-unseeded/translation/state", "")
	if recMissing.Code != http.StatusNotFound || !strings.Contains(recMissing.Body.String(), "Scope not found") {
		t.Fatalf("R2-17 VIOLATION: unseeded translation returned %d %s, want 404 Scope not found", recMissing.Code, recMissing.Body.String())
	}

	// 2. Seed a real conversation via authenticated IM route, then verify ALL 4 M3 translation verbs!
	recCreate := doAuth(http.MethodPost, "/api/im/conversations", `{"name":"translated-room"}`)
	if recCreate.Code != http.StatusCreated {
		t.Fatalf("authenticated IM CreateChannel failed: %d %s", recCreate.Code, recCreate.Body.String())
	}
	var created struct {
		Conversation im.Conversation `json:"conversation"`
	}
	_ = json.Unmarshal(recCreate.Body.Bytes(), &created)
	chID := created.Conversation.ID

	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/api/im/" + chID + "/translation/state", ""},
		{http.MethodPatch, "/api/im/" + chID + "/translation/state", `{"enabled":true}`},
		{http.MethodPost, "/api/im/" + chID + "/translation/requests", `{"requestId":"req-1","text":"hi","purpose":"send"}`},
		{http.MethodDelete, "/api/im/" + chID + "/translation/requests/req-1", ""},
	} {
		rec := doAuth(tc.method, tc.path, tc.body)
		if rec.Code != http.StatusOK {
			t.Fatalf("R2-17 VIOLATION: M3 %s %s failed: %d %s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}

	// 3. Authenticated IM status returns "unenrolled" (replacing M1 stub) while unauthenticated returns 401!
	recStatus := doAuth(http.MethodGet, "/api/im/status", "")
	if recStatus.Code != http.StatusOK || !strings.Contains(recStatus.Body.String(), `"unenrolled"`) {
		t.Fatalf("IM status failed: %d %s", recStatus.Code, recStatus.Body.String())
	}
	recUnauth := httptest.NewRecorder()
	assembled.ServeHTTP(recUnauth, httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8990/api/im/status", nil))
	if recUnauth.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated IM status returned %d want 401", recUnauth.Code)
	}
}

func writeTestJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
