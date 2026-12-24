package imv2_test

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imv2"
)

type lockedLogBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedLogBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedLogBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

type countingRoundTripper struct {
	hits atomic.Int64
}

func (c *countingRoundTripper) RoundTrip(*http.Request) (*http.Response, error) {
	c.hits.Add(1)
	return nil, errors.New("unexpected network call")
}

type spyKeyStore struct {
	pair        im.IdentityKeyPair
	loadCalls   atomic.Int64
	saveCalls   atomic.Int64
	deleteCalls atomic.Int64
}

func (s *spyKeyStore) Load() (im.IdentityKeyPair, error) {
	s.loadCalls.Add(1)
	return s.pair, nil
}

func (s *spyKeyStore) Save(p im.IdentityKeyPair) error {
	s.saveCalls.Add(1)
	s.pair = p
	return nil
}

func (s *spyKeyStore) Delete() error {
	s.deleteCalls.Add(1)
	return nil
}

func TestPersistedEnrollmentFallsBackToModeLocalWithZeroNetworkCalls(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	pair, err := im.GenerateIdentityKeyPair()
	if err != nil {
		t.Fatalf("GenerateIdentityKeyPair: %v", err)
	}
	ks := &spyKeyStore{pair: pair}
	rtTransport := &countingRoundTripper{}
	var logBuf lockedLogBuffer
	logger := slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelInfo}))

	persisted := &im.AccountRecord{
		EnrollmentID:      "enr_legacy_1",
		CompanyID:         "comp_legacy_1",
		ServerURL:         "https://company.example.test",
		DeviceID:          "dev_legacy_1",
		DeviceLabel:       "Test Device",
		MemberID:          "mem_remote_owner_1",
		MemberHandle:      "alice",
		MemberDisplayName: "Alice",
		State:             im.AccountStateEnrolled,
		ConnectionState:   im.ConnConnected,
	}

	rt, err := imv2.NewRuntime(ctx, imv2.Options{
		DataDir:           t.TempDir(),
		StandaloneHostID:  "standalone-host-1",
		RemoteURLOverride: "https://company.example.test",
		Account:           persisted,
		KeyStore:          ks,
		HTTPClient:        &http.Client{Transport: rtTransport},
		Logger:            logger,
	})
	if err != nil {
		t.Fatalf("NewRuntime: %v", err)
	}
	defer func() { _ = rt.Close(context.Background()) }()

	rt.Start(ctx)
	time.Sleep(100 * time.Millisecond)

	if rt.Mode() != imv2.ModeLocal {
		t.Fatalf("Mode() = %q, want %q", rt.Mode(), imv2.ModeLocal)
	}
	if rt.CompanyID() != imv2.DefaultLocalCompanyID {
		t.Fatalf("CompanyID() = %q, want %q", rt.CompanyID(), imv2.DefaultLocalCompanyID)
	}
	if rt.LocalHostID() != "standalone-host-1" {
		t.Fatalf("LocalHostID() = %q, want %q", rt.LocalHostID(), "standalone-host-1")
	}
	if st := rt.Status(); st.State != im.AccountStateUnenrolled {
		t.Fatalf("Status().State = %q, want %q", st.State, im.AccountStateUnenrolled)
	}
	if got := rtTransport.hits.Load(); got != 0 {
		t.Fatalf("expected 0 network calls, got %d", got)
	}
	if ks.loadCalls.Load() != 0 || ks.saveCalls.Load() != 0 || ks.deleteCalls.Load() != 0 {
		t.Fatalf("expected keychain untouched (load=%d save=%d delete=%d)", ks.loadCalls.Load(), ks.saveCalls.Load(), ks.deleteCalls.Load())
	}
	if count := strings.Count(logBuf.String(), "ignoring retired Company IM enrollment"); count != 1 {
		t.Fatalf("expected 1 retired enrollment log line, got %d; logs=%q", count, logBuf.String())
	}

	// Verify local send and read work normally.
	owner := rt.LocalOwner()
	ch, err := rt.Client().CreateConversation(ctx, contract.CreateConversationCmd{
		OpID:      "op-local-ch-1",
		Actor:     owner,
		CompanyID: rt.CompanyID(),
		Kind:      contract.Channel,
		Name:      "local-general",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	if _, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    "cmsg-local-1",
		Actor:          owner,
		ConversationID: ch.ID,
		Body:           "hello local world",
	}); err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	msgs, err := rt.Client().ListMessages(ctx, ch.ID, "")
	if err != nil {
		t.Fatalf("ListMessages: %v", err)
	}
	if len(msgs) != 1 || msgs[0].Body != "hello local world" {
		t.Fatalf("ListMessages = %+v, want 1 message with body 'hello local world'", msgs)
	}

	// Verify Slack Bridge directory members are still projected in ModeLocal.
	rt.SetSlackDirectory(map[string]imv2.RemoteMemberInfo{
		"slack_U_REMOTE": {
			ID:           "slack_U_REMOTE",
			Kind:         im.MemberKindBot,
			Status:       im.MemberStatusActive,
			Handle:       "slack-helper",
			DisplayName:  "Slack Helper",
			AvatarURL:    "https://avatar.example.test/slack-helper.png",
			HostDeviceID: "slack",
			HostLabel:    "Slack",
		},
	})
	if err := rt.Client().UpsertMember(ctx, contract.UpsertMemberCmd{
		OpID:           "op-slack-member-1",
		Actor:          owner,
		ConversationID: ch.ID,
		Member: contract.Member{
			Actor:  contract.Actor{Kind: contract.Bot, ID: "slack_U_REMOTE", HostID: "slack"},
			Role:   contract.Participant,
			HostID: "slack",
		},
	}); err != nil {
		t.Fatalf("UpsertMember slack bot: %v", err)
	}
	rt.SlackChannelReady(ctx, ch)

	bridge := rt.NewPABridge()
	items, err := bridge.ListDirectoryItems(ctx, 50)
	if err != nil {
		t.Fatalf("ListDirectoryItems: %v", err)
	}
	var foundSlack bool
	for _, item := range items {
		if item["channelId"] != ch.ID {
			continue
		}
		members, _ := item["members"].([]map[string]any)
		for _, m := range members {
			if m["id"] != "slack_U_REMOTE" {
				continue
			}
			remoteInfo, _ := m["remote"].(map[string]any)
			if m["name"] != "Slack Helper" ||
				m["avatarUrl"] != "https://avatar.example.test/slack-helper.png" ||
				remoteInfo["environmentId"] != "slack" ||
				remoteInfo["environmentName"] != "Slack" ||
				remoteInfo["connected"] != true {
				t.Fatalf("unexpected Slack member projection: %+v", m)
			}
			foundSlack = true
		}
	}
	if !foundSlack {
		t.Fatalf("expected slack_U_REMOTE projected in directory items: %+v", items)
	}
	if got := rtTransport.hits.Load(); got != 0 {
		t.Fatalf("expected 0 network calls after local send/read and Slack projection, got %d", got)
	}
}

func TestRemoteMemberFallbackLabelIsRemote(t *testing.T) {
	ctx := context.Background()
	rt, err := imv2.NewRuntime(ctx, imv2.Options{
		DataDir:          t.TempDir(),
		StandaloneHostID: "standalone-label-1",
	})
	if err != nil {
		t.Fatalf("NewRuntime: %v", err)
	}
	defer func() { _ = rt.Close(ctx) }()

	owner := rt.LocalOwner()
	ch, err := rt.Client().CreateConversation(ctx, contract.CreateConversationCmd{
		OpID:      "op-label-ch",
		Actor:     owner,
		CompanyID: rt.CompanyID(),
		Kind:      contract.Channel,
		Name:      "remote-label-test",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	if err := rt.Client().UpsertMember(ctx, contract.UpsertMemberCmd{
		OpID:           "op-label-member",
		Actor:          owner,
		ConversationID: ch.ID,
		Member: contract.Member{
			Actor:  contract.Actor{Kind: contract.Bot, ID: "remote_bot_unlabeled"},
			Role:   contract.Participant,
			HostID: "",
		},
	}); err != nil {
		t.Fatalf("UpsertMember: %v", err)
	}
	rt.SlackChannelReady(ctx, ch)

	items, err := rt.NewPABridge().ListDirectoryItems(ctx, 50)
	if err != nil {
		t.Fatalf("ListDirectoryItems: %v", err)
	}
	var found bool
	for _, item := range items {
		if item["channelId"] != ch.ID {
			continue
		}
		members, _ := item["members"].([]map[string]any)
		for _, m := range members {
			if m["id"] != "remote_bot_unlabeled" {
				continue
			}
			remoteInfo, _ := m["remote"].(map[string]any)
			if remoteInfo["environmentName"] != "Remote" {
				t.Fatalf("environmentName = %q, want %q", remoteInfo["environmentName"], "Remote")
			}
			if remoteInfo["environmentId"] == "company-im" || remoteInfo["environmentName"] == "Company IM" {
				t.Fatalf("unexpected legacy Company IM label in remote projection: %+v", remoteInfo)
			}
			found = true
		}
	}
	if !found {
		t.Fatalf("expected remote_bot_unlabeled in directory items: %+v", items)
	}
}

func TestRetiredEnrollmentRoutesReturn404(t *testing.T) {
	ctx := context.Background()
	rt, err := imv2.NewRuntime(ctx, imv2.Options{
		DataDir:          t.TempDir(),
		StandaloneHostID: "standalone-routes-1",
	})
	if err != nil {
		t.Fatalf("NewRuntime: %v", err)
	}
	defer func() { _ = rt.Close(ctx) }()

	mux := http.NewServeMux()
	rt.RegisterRoutesWithOptions(mux, im.HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: "http://127.0.0.1:8990",
	})

	for _, path := range []string{
		"/api/im/enroll",
		"/api/im/disconnect",
		"/api/im/reconnect",
		"/api/im/unenroll",
	} {
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8990"+path, strings.NewReader(`{}`))
		req.Host = "127.0.0.1:8990"
		req.Header.Set("Origin", "http://127.0.0.1:8990")
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Errorf("POST %s = %d, want 404; body=%s", path, rec.Code, rec.Body.String())
		}
	}

	// Verify dm-policy route is strictly preserved.
	policyReq := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:8990/api/im/bots/bot-1/dm-policy", nil)
	policyReq.Host = "127.0.0.1:8990"
	policyReq.Header.Set("Origin", "http://127.0.0.1:8990")
	policyRec := httptest.NewRecorder()
	mux.ServeHTTP(policyRec, policyReq)
	if policyRec.Code != http.StatusOK {
		t.Errorf("GET /api/im/bots/bot-1/dm-policy = %d, want 200; body=%s", policyRec.Code, policyRec.Body.String())
	}
}
