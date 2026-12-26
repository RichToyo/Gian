package slackbridge

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	c "github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-IM/pkg/core"
	"github.com/RichToyo/Gian-IM/pkg/sdk"
	"github.com/RichToyo/Gian-IM/pkg/store"
	v2sqlite "github.com/RichToyo/Gian-IM/pkg/store/sqlite"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

func (h *testHostAdapter) SetSlackDirectory(p []MemberProfile) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.directory = p
}
func (h *testHostAdapter) SyncLocalBotSlackAvatar(_ context.Context, botID, avatarURL string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.slackBotAvatars == nil {
		h.slackBotAvatars = make(map[string]string)
	}
	b, ok := h.bots[botID]
	if !ok {
		return
	}
	prev := h.slackBotAvatars[botID]
	if b.AvatarURL != "" && b.AvatarURL != prev {
		return
	}
	b.AvatarURL = avatarURL
	h.bots[botID] = b
	h.slackBotAvatars[botID] = avatarURL
}
func (h *testHostAdapter) SlackChannelReady(context.Context, c.Conversation) {}

type testHostAdapter struct {
	directory       []MemberProfile
	client          sdk.Client
	owner           c.Actor
	bots            map[string]LocalBotInfo
	slackBotAvatars map[string]string
	localConvs      map[string]bool
	receiptCh       chan WorkingStatusEvent
	mu              sync.RWMutex
}

type testFixedTimeCtxKey struct{}

type clockedTestStore struct {
	*v2sqlite.Store
	mu     sync.Mutex
	active time.Time
}

func (s *clockedTestStore) Update(ctx context.Context, fn func(store.Tx) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if ts, ok := ctx.Value(testFixedTimeCtxKey{}).(time.Time); ok && !ts.IsZero() {
		s.active = ts
	} else {
		s.active = time.Time{}
	}
	defer func() { s.active = time.Time{} }()
	return s.Store.Update(ctx, fn)
}

func (s *clockedTestStore) Now() time.Time {
	if !s.active.IsZero() {
		return s.active
	}
	return time.Now().UTC()
}

func newTestHostAdapter(t *testing.T, bots ...LocalBotInfo) *testHostAdapter {
	t.Helper()
	dir := t.TempDir()
	st, err := v2sqlite.Open(filepath.Join(dir, "local-im.db"))
	if err != nil {
		t.Fatalf("open local v2sqlite: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	clocked := &clockedTestStore{Store: st}
	coreSvc := core.New(clocked, clocked, nil)
	client := sdk.NewLocal(coreSvc, sdk.LocalOptions{
		CompanyID:     "local",
		LocalHostID:   "host-test",
		AttachmentDir: filepath.Join(dir, "attachments"),
	})
	botMap := make(map[string]LocalBotInfo, len(bots))
	for _, b := range bots {
		if b.MemberID == "" {
			b.MemberID = "bot_" + b.ID
		}
		botMap[b.ID] = b
	}
	return &testHostAdapter{
		client:     client,
		owner:      c.Actor{Kind: c.Human, ID: "mem_local_owner", HostID: "host-test"},
		bots:       botMap,
		localConvs: make(map[string]bool),
		receiptCh:  make(chan WorkingStatusEvent, 64),
	}
}

func (h *testHostAdapter) LocalChannelMembers(ctx context.Context, id string) ([]c.Member, error) {
	return h.client.ListMembers(ctx, id)
}

func (h *testHostAdapter) LocalClient() sdk.Client { return h.client }
func (h *testHostAdapter) SendLocalMessageAt(ctx context.Context, cmd c.SendMessageCmd, createdAt time.Time) (c.Message, error) {
	if !createdAt.IsZero() {
		ctx = context.WithValue(ctx, testFixedTimeCtxKey{}, createdAt.UTC())
	}
	return h.client.SendMessage(ctx, cmd)
}
func (h *testHostAdapter) LocalCompanyID() string { return "local" }
func (h *testHostAdapter) LocalOwner() c.Actor    { return h.owner }
func (h *testHostAdapter) OwnerProfile() MemberProfile {
	return MemberProfile{ID: h.owner.ID, Kind: c.Human, Handle: "owner", DisplayName: "Owner"}
}
func (h *testHostAdapter) ListLocalBots() []LocalBotInfo {
	h.mu.RLock()
	defer h.mu.RUnlock()
	out := make([]LocalBotInfo, 0, len(h.bots))
	for _, b := range h.bots {
		out = append(out, b)
	}
	return out
}
func (h *testHostAdapter) LookupLocalBot(idOrMemberID string) (LocalBotInfo, bool) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	if b, ok := h.bots[idOrMemberID]; ok {
		return b, true
	}
	if trimmed, had := strings.CutPrefix(idOrMemberID, "bot_"); had {
		if b, ok := h.bots[trimmed]; ok {
			return b, true
		}
	}
	return LocalBotInfo{}, false
}
func (h *testHostAdapter) OpenLocalDM(ctx context.Context, botID string) (c.Conversation, error) {
	b, ok := h.LookupLocalBot(botID)
	if !ok {
		return c.Conversation{}, fmt.Errorf("bot %q not found", botID)
	}
	conv, err := h.client.GetOrCreateDM(ctx, c.GetOrCreateDMCmd{
		OpID:         "open-dm-" + b.ID,
		Actor:        h.owner,
		CompanyID:    "local",
		PeerMemberID: "bot_" + b.ID,
		PeerKind:     c.Bot,
		PeerHostID:   "host-test",
	})
	if err != nil {
		return c.Conversation{}, err
	}
	h.mu.Lock()
	h.localConvs[conv.ID] = true
	h.mu.Unlock()
	return conv, nil
}
func (h *testHostAdapter) IsLocalConversation(convID string) bool {
	h.mu.RLock()
	ok := h.localConvs[convID]
	h.mu.RUnlock()
	if ok {
		return true
	}
	if _, err := h.client.GetConversation(context.Background(), convID); err == nil {
		h.mu.Lock()
		h.localConvs[convID] = true
		h.mu.Unlock()
		return true
	}
	return false
}
func (h *testHostAdapter) SubscribeReceipts(_ int) (<-chan WorkingStatusEvent, func()) {
	return h.receiptCh, func() {}
}

type mockSlackCall struct {
	Method  string
	Token   string
	Payload map[string]any
}

type mockSlackServer struct {
	srv             *httptest.Server
	wsURL           string
	mu              sync.Mutex
	wsWriteMu       sync.Mutex
	calls           []mockSlackCall
	nextTS          int
	failAuth        bool
	failSocketOpen  bool
	dmChannelByUser map[string]string
	wsConns         []*websocket.Conn
	wsAcked         []string
	wsAckCh         chan string
}

func newMockSlackServer(t *testing.T) *mockSlackServer {
	t.Helper()
	m := &mockSlackServer{
		nextTS:          1000,
		dmChannelByUser: map[string]string{"U_OWNER": "D_BOT1_DM"},
		wsAckCh:         make(chan string, 32),
	}
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	mux := http.NewServeMux()
	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		m.wsWriteMu.Lock()
		_ = conn.WriteJSON(map[string]any{"type": "hello"})
		m.wsWriteMu.Unlock()
		m.mu.Lock()
		m.wsConns = append(m.wsConns, conn)
		m.mu.Unlock()
		for {
			var ack map[string]string
			if err := conn.ReadJSON(&ack); err != nil {
				return
			}
			if eid := ack["envelope_id"]; eid != "" {
				m.mu.Lock()
				m.wsAcked = append(m.wsAcked, eid)
				m.mu.Unlock()
				select {
				case m.wsAckCh <- eid:
				default:
				}
			}
		}
	})
	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		method := strings.TrimPrefix(r.URL.Path, "/api/")
		tok := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		var payload map[string]any
		if r.Body != nil {
			raw, _ := io.ReadAll(r.Body)
			if len(raw) > 0 {
				_ = json.Unmarshal(raw, &payload)
			}
		}
		m.mu.Lock()
		m.calls = append(m.calls, mockSlackCall{Method: method, Token: tok, Payload: payload})
		failAuth := m.failAuth
		failSocket := m.failSocketOpen
		m.mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		switch method {
		case "auth.test":
			if failAuth {
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "invalid_auth"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":      true,
				"team":    "Acme Workspace",
				"team_id": "T_ACME",
				"user":    "alpha-bot",
				"user_id": "U_BOT1",
				"bot_id":  "B_BOT1",
			})
		case "apps.connections.open":
			if failSocket {
				_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": "not_authed"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":  true,
				"url": m.wsURL,
			})
		case "conversations.open":
			uid, _ := payload["users"].(string)
			m.mu.Lock()
			chID := m.dmChannelByUser[uid]
			m.mu.Unlock()
			if chID == "" {
				chID = "D_AUTO_DM"
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ok":      true,
				"channel": map[string]any{"id": chID},
			})
		case "chat.postMessage":
			m.mu.Lock()
			m.nextTS++
			ts := fmt.Sprintf("1700000000.%06d", m.nextTS)
			m.mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "ts": ts})
		case "chat.update", "chat.delete", "reactions.add", "reactions.remove", "assistant.threads.setStatus", "conversations.invite":
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		default:
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		}
	})
	m.srv = httptest.NewServer(mux)
	m.wsURL = "ws" + strings.TrimPrefix(m.srv.URL, "http") + "/ws"
	t.Cleanup(func() {
		m.mu.Lock()
		for _, conn := range m.wsConns {
			_ = conn.Close()
		}
		m.mu.Unlock()
		m.srv.Close()
	})
	return m
}

func (m *mockSlackServer) snapshotCalls() []mockSlackCall {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]mockSlackCall(nil), m.calls...)
}

func (m *mockSlackServer) clearCalls() {
	m.mu.Lock()
	m.calls = nil
	m.mu.Unlock()
}

func (m *mockSlackServer) sendEvent(t *testing.T, envelopeID string, ev SlackEvent) {
	t.Helper()
	inner, _ := json.Marshal(ev)
	wrapper, _ := json.Marshal(EventsAPIWrapper{Type: "event_callback", EventID: "Ev_" + envelopeID, Event: inner})
	env := SocketModeEnvelope{
		EnvelopeID: envelopeID,
		Type:       "events_api",
		Payload:    wrapper,
	}
	m.mu.Lock()
	var conn *websocket.Conn
	if len(m.wsConns) > 0 {
		conn = m.wsConns[len(m.wsConns)-1]
	}
	m.mu.Unlock()
	if conn == nil {
		t.Fatalf("no active socket mode connection")
	}
	m.wsWriteMu.Lock()
	err := conn.WriteJSON(env)
	m.wsWriteMu.Unlock()
	if err != nil {
		t.Fatalf("write socket mode event: %v", err)
	}
}

func newTestVault(t *testing.T) im.KeyVault {
	t.Helper()
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	v, err := im.NewAEADKeyVault(key)
	if err != nil {
		t.Fatalf("NewAEADKeyVault: %v", err)
	}
	return v
}

func newTestManager(t *testing.T, host *testHostAdapter, slackSrv *mockSlackServer) *Manager {
	t.Helper()
	dir := t.TempDir()
	mgr, err := NewManager(ManagerOptions{
		DataDir:         dir,
		Host:            host,
		KeyVault:        newTestVault(t),
		SlackAPIBaseURL: slackSrv.srv.URL + "/api",
		Logger:          slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = mgr.Close(ctx)
	})
	return mgr
}

func TestAssistantAppThreadSlackThreadTSFixAndThinkingLoop(t *testing.T) {
	ctx := context.Background()
	host := newTestHostAdapter(t, LocalBotInfo{
		ID:          "bot-alpha",
		Handle:      "alpha",
		DisplayName: "Alpha Bot",
	})
	slackSrv := newMockSlackServer(t)
	mgr := newTestManager(t, host, slackSrv)

	ownerID := "U_OWNER"
	if _, err := mgr.UpdateConfig(ctx, ConfigUpdateRequest{
		OwnerSlackUserID: &ownerID,
	}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	botTok := "xoxb-111111-222222-alphaToken1234"
	appTok := "xapp-1-A111111-222222-alphaApp5678"
	if _, _, err := mgr.UpsertBot(ctx, "bot-alpha", BotUpsertRequest{
		BotToken: &botTok,
		AppToken: &appTok,
		Verify:   true,
	}); err != nil {
		t.Fatalf("UpsertBot: %v", err)
	}

	slackSrv.clearCalls()

	// 1. User sends a message inside an UNMAPPED Slack assistant_app_thread!
	//    Real Slack assistant thread root is "1700.001"; user's message TS is "1700.002".
	mgr.HandleSlackEvent(ctx, SlackEvent{
		Type:        "message",
		Channel:     "D_BOT1_DM",
		ChannelType: "im",
		User:        "U_OWNER",
		Text:        "Summarize today's commits",
		TS:          "1700.002",
		ThreadTS:    "1700.001",
	})

	// Verify local Gian DM message was created and mapped with SlackTS="1700.002", SlackThreadTS="1700.001".
	gianConvID, ok, err := mgr.Store().GianConvForSlack("D_BOT1_DM")
	if err != nil || !ok {
		t.Fatalf("expected mapped local DM for D_BOT1_DM, ok=%v err=%v", ok, err)
	}
	mapping, ok, err := mgr.Store().GetMessageBySlackTS("D_BOT1_DM", "1700.002")
	if err != nil || !ok {
		t.Fatalf("expected message mapping for 1700.002, ok=%v err=%v", ok, err)
	}
	if mapping.SlackThreadTS != "1700.001" {
		t.Fatalf("expected SlackThreadTS=1700.001, got %q", mapping.SlackThreadTS)
	}

	// Messages mode uses reactions only.
	calls := slackSrv.snapshotCalls()
	sawAssistantStart := false
	sawEyes := false
	for _, call := range calls {
		if call.Method == "assistant.threads.setStatus" && call.Payload["thread_ts"] == "1700.001" && call.Payload["status"] == "is thinking..." {
			sawAssistantStart = true
		}
		if call.Method == "reactions.add" && call.Payload["name"] == "eyes" && call.Payload["timestamp"] == "1700.002" {
			sawEyes = true
		}
	}
	if sawAssistantStart || !sawEyes {
		t.Fatalf("expected only :eyes:(1700.002), got calls: %+v", calls)
	}

	// A working receipt extends the reaction without calling Assistant APIs.
	slackSrv.clearCalls()
	mgr.HandleWorkingStatus(ctx, WorkingStatusEvent{
		ConversationID: gianConvID,
		MessageID:      mapping.GianMsgID,
		LocalBotID:     "bot-alpha",
		BotMemberID:    "bot_bot-alpha",
		Phase:          "working",
	})
	sawWorkingUpdate := false
	for _, call := range slackSrv.snapshotCalls() {
		if call.Method == "assistant.threads.setStatus" && call.Payload["thread_ts"] == "1700.001" && call.Payload["status"] == "is working..." {
			sawWorkingUpdate = true
		}
	}
	if sawWorkingUpdate {
		t.Fatalf("unexpected assistant status update to 'is working...', got calls: %+v", slackSrv.snapshotCalls())
	}

	// 3. Bot replies in Gian thread with RootID = mapping.GianMsgID!
	//    CRITICAL FIX CHECK: chat.postMessage MUST use thread_ts = "1700.001" (NOT "1700.002")!
	slackSrv.clearCalls()
	replyMsg, err := host.LocalClient().SendMessage(ctx, c.SendMessageCmd{
		ClientMsgID:    "bot-reply-1",
		Actor:          c.Actor{Kind: c.Bot, ID: "bot_bot-alpha", HostID: "host-test"},
		ConversationID: gianConvID,
		RootID:         mapping.GianMsgID,
		Body:           "**All done!** 3 commits merged.",
	})
	if err != nil {
		t.Fatalf("SendMessage bot reply: %v", err)
	}
	rawPayload, _ := json.Marshal(replyMsg)
	if err := mgr.HandleGianEvent(ctx, c.Event{
		Type:           c.MessageCreated,
		ConversationID: gianConvID,
		Payload:        rawPayload,
	}); err != nil {
		t.Fatalf("HandleGianEvent bot reply: %v", err)
	}

	replyCalls := slackSrv.snapshotCalls()
	sawCorrectThreadTS := false
	sawAssistantClear := false
	sawEyesRemoved := false
	sawDoneCheckmark := false
	for _, call := range replyCalls {
		switch call.Method {
		case "chat.postMessage":
			if call.Payload["thread_ts"] != "1700.001" {
				t.Fatalf("SlackThreadTS fix failed: chat.postMessage got thread_ts=%v, want 1700.001", call.Payload["thread_ts"])
			}
			// Also verify Block Kit markdown block was included!
			if blocks, ok := call.Payload["blocks"].([]any); !ok || len(blocks) == 0 {
				t.Fatalf("expected Block Kit markdown blocks in chat.postMessage, got %+v", call.Payload)
			}
			sawCorrectThreadTS = true
		case "assistant.threads.setStatus":
			if call.Payload["thread_ts"] == "1700.001" && call.Payload["status"] == "" {
				sawAssistantClear = true
			}
		case "reactions.remove":
			if call.Payload["name"] == "eyes" && call.Payload["timestamp"] == "1700.002" {
				sawEyesRemoved = true
			}
		case "reactions.add":
			if call.Payload["name"] == "white_check_mark" && call.Payload["timestamp"] == "1700.002" {
				sawDoneCheckmark = true
			}
		}
	}
	if !sawCorrectThreadTS || sawAssistantClear || !sawEyesRemoved || !sawDoneCheckmark {
		t.Fatalf("incomplete reply/thinking completion lifecycle: thread=%v clear=%v eyesRemoved=%v done=%v calls=%+v",
			sawCorrectThreadTS, sawAssistantClear, sawEyesRemoved, sawDoneCheckmark, replyCalls)
	}
}

func TestThinkingTTLTimeoutClearsWithoutCheckmark(t *testing.T) {
	ctx := context.Background()
	host := newTestHostAdapter(t, LocalBotInfo{ID: "bot-ttl", DisplayName: "TTL Bot"})
	slackSrv := newMockSlackServer(t)
	mgr := newTestManager(t, host, slackSrv)
	mgr.SetThinkingTTL(60 * time.Millisecond)

	ownerID := "U_OWNER"
	_, _ = mgr.UpdateConfig(ctx, ConfigUpdateRequest{OwnerSlackUserID: &ownerID})
	botTok := "xoxb-111111-222222-ttlToken1234"
	appTok := "xapp-1-A111111-222222-ttlApp5678"
	if _, _, err := mgr.UpsertBot(ctx, "bot-ttl", BotUpsertRequest{
		BotToken: &botTok,
		AppToken: &appTok,
		Verify:   true,
	}); err != nil {
		t.Fatalf("UpsertBot: %v", err)
	}

	slackSrv.clearCalls()
	mgr.HandleSlackEvent(ctx, SlackEvent{
		Type:        "message",
		Channel:     "D_BOT1_DM",
		ChannelType: "im",
		User:        "U_OWNER",
		Text:        "Will time out",
		TS:          "1800.001",
	})

	deadline := time.Now().Add(2 * time.Second)
	cleared := false
	for time.Now().Before(deadline) {
		for _, call := range slackSrv.snapshotCalls() {
			if call.Method == "reactions.remove" && call.Payload["name"] == "eyes" && call.Payload["timestamp"] == "1800.001" {
				cleared = true
				break
			}
		}
		if cleared {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !cleared {
		t.Fatalf("expected TTL timeout to remove :eyes: reaction, got calls: %+v", slackSrv.snapshotCalls())
	}
	for _, call := range slackSrv.snapshotCalls() {
		if call.Method == "reactions.add" && call.Payload["name"] == "white_check_mark" {
			t.Fatalf("TTL timeout must NOT add :white_check_mark: reaction")
		}
	}
}

func TestSplitBoundarySharedConversationsIgnoredByLocalBridge(t *testing.T) {
	ctx := context.Background()
	host := newTestHostAdapter(t, LocalBotInfo{ID: "bot-a", DisplayName: "Bot A"})
	slackSrv := newMockSlackServer(t)
	mgr := newTestManager(t, host, slackSrv)

	// Force a channel map entry for a shared (non-local) conversation ID and verify
	// HandleGianEvent strictly ignores it (zero Slack API calls!).
	sharedConvID := "conv_shared_vps_only"
	if err := mgr.Store().SetChannelMap(sharedConvID, "C_SHARED"); err != nil {
		t.Fatalf("SetChannelMap: %v", err)
	}
	slackSrv.clearCalls()
	raw, _ := json.Marshal(c.Message{
		ID:             "msg_shared_1",
		ConversationID: sharedConvID,
		Sender:         host.LocalOwner(),
		Body:           "must not be mirrored by local host bridge",
	})
	if err := mgr.HandleGianEvent(ctx, c.Event{
		Type:           c.MessageCreated,
		ConversationID: sharedConvID,
		Payload:        raw,
	}); err != nil {
		t.Fatalf("HandleGianEvent: %v", err)
	}
	if calls := slackSrv.snapshotCalls(); len(calls) != 0 {
		t.Fatalf("expected 0 Slack calls for shared VPS conversation, got %+v", calls)
	}
}

func TestLiveSocketModeHotReloadAndEchoDedup(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	host := newTestHostAdapter(t, LocalBotInfo{ID: "bot-live", Handle: "livebot", DisplayName: "Live Bot"})
	slackSrv := newMockSlackServer(t)
	mgr := newTestManager(t, host, slackSrv)
	mgr.Start(ctx)

	// Disabled by default -> not running.
	if st := mgr.Status(ctx); st.Enabled || st.Running {
		t.Fatalf("expected bridge disabled/stopped by default, got %+v", st)
	}

	enabled := true
	ownerID := "U_OWNER"
	if _, err := mgr.UpdateConfig(ctx, ConfigUpdateRequest{
		Enabled:          &enabled,
		OwnerSlackUserID: &ownerID,
	}); err != nil {
		t.Fatalf("UpdateConfig enable: %v", err)
	}

	// Bind bot while running -> hot-reloads its Socket Mode stream immediately!
	botTok := "xoxb-111111-222222-liveToken1234"
	appTok := "xapp-1-A111111-222222-liveApp5678"
	if _, _, err := mgr.UpsertBot(ctx, "bot-live", BotUpsertRequest{
		BotToken: &botTok,
		AppToken: &appTok,
		Verify:   true,
	}); err != nil {
		t.Fatalf("UpsertBot: %v", err)
	}

	// Wait until bot's Socket Mode reports connected.
	deadline := time.Now().Add(3 * time.Second)
	connected := false
	for time.Now().Before(deadline) {
		for _, bs := range mgr.Status(ctx).Bots {
			if bs.BotID == "bot-live" && bs.ConnectionState == ConnStateConnected {
				connected = true
				break
			}
		}
		if connected {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !connected {
		t.Fatalf("expected bot-live to reach connected state, got %+v", mgr.Status(ctx).Bots)
	}

	// Send live Socket Mode events_api frame (twice for dedup verification!) and verify ACK + single Gian message!
	ev := SlackEvent{
		Type:        "message",
		Channel:     "D_BOT1_DM",
		ChannelType: "im",
		User:        "U_OWNER",
		Text:        "Hello over live Socket Mode",
		TS:          "1900.001",
	}
	slackSrv.sendEvent(t, "env-live-1", ev)
	slackSrv.sendEvent(t, "env-live-2", ev) // duplicate event from another listener

	select {
	case eid := <-slackSrv.wsAckCh:
		if eid != "env-live-1" && eid != "env-live-2" {
			t.Fatalf("unexpected ack envelope_id: %q", eid)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for Socket Mode envelope ACK")
	}

	gianConvID, ok, _ := mgr.Store().GianConvForSlack("D_BOT1_DM")
	if !ok {
		t.Fatalf("expected DM channel mapped")
	}
	deadline = time.Now().Add(3 * time.Second)
	var msgs []c.Message
	for time.Now().Before(deadline) {
		msgs, _ = host.LocalClient().ListMessages(ctx, gianConvID, "")
		if len(msgs) >= 1 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if len(msgs) != 1 || msgs[0].Body != "Hello over live Socket Mode" {
		t.Fatalf("expected exactly 1 deduped local message, got %+v", msgs)
	}

	// Unbind bot -> stops its Socket Mode stream cleanly.
	if err := mgr.DeleteBot(ctx, "bot-live"); err != nil {
		t.Fatalf("DeleteBot: %v", err)
	}
	for _, bs := range mgr.Status(ctx).Bots {
		if bs.BotID == "bot-live" && (bs.Configured || bs.ConnectionState != ConnStateUnconfigured) {
			t.Fatalf("expected bot-live unconfigured after delete, got %+v", bs)
		}
	}
}

func TestSlackUnfurlPreservesGianMarkdownUntilRemoteEdit(t *testing.T) {
	ctx := t.Context()
	host := newTestHostAdapter(t, LocalBotInfo{ID: "ops"})
	slack := newMockSlackServer(t)
	mgr := newTestManager(t, host, slack)
	conv, err := host.OpenLocalDM(ctx, "ops")
	if err != nil {
		t.Fatal(err)
	}
	const channel = "D_OPS"
	owner, token := "U_OWNER", "xoxp-test"
	if _, err := mgr.UpdateConfig(ctx, ConfigUpdateRequest{
		OwnerSlackUserID: &owner, PrimaryUserToken: &token, ChannelMap: map[string]string{conv.ID: channel},
	}); err != nil {
		t.Fatal(err)
	}
	const url = "https://github.com/example/project/pull/42"
	const original = "## Review\n- **Ready**\n- 👉 " + url
	msg, err := host.LocalClient().SendMessage(ctx, c.SendMessageCmd{
		ClientMsgID: "review", Actor: host.LocalOwner(), ConversationID: conv.ID, Body: original,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := mgr.mirrorGianMessage(ctx, msg, false); err != nil {
		t.Fatal(err)
	}
	mapping, ok, err := mgr.store.GetMessageByGianIDInChannel(msg.ID, channel)
	if err != nil || !ok || mapping.Origin != OriginGian {
		t.Fatalf("missing outbound mapping: %+v, %v", mapping, err)
	}
	var fallback string
	for _, call := range slack.snapshotCalls() {
		if call.Method == "chat.postMessage" {
			fallback, _ = call.Payload["text"].(string)
		}
	}
	if fallback != "*Review*\n- *Ready*\n- 👉 "+url {
		t.Fatalf("unexpected Slack fallback: %q", fallback)
	}
	check := func(want string, edited bool) {
		t.Helper()
		got, err := host.LocalClient().GetMessage(ctx, conv.ID, msg.ID)
		if err != nil || got.Body != want || (got.EditedAt != nil) != edited {
			t.Fatalf("body = %q, edited at %v, err = %v; want %q, edited = %t", got.Body, got.EditedAt, err, want, edited)
		}
		stored, ok, err := mgr.store.GetMessageBySlackTS(channel, mapping.SlackTS)
		if err != nil || !ok || stored.LastBody != want {
			t.Fatalf("unexpected stored mapping: %+v, %v", stored, err)
		}
	}
	change := func(text string, edit *SlackMessageEdit, previous *SlackMessagePayload) {
		mgr.HandleSlackEvent(ctx, SlackEvent{
			Type: "message", Subtype: "message_changed", Channel: channel,
			Message:         &SlackMessagePayload{User: owner, TS: mapping.SlackTS, Text: text, Edited: edit},
			PreviousMessage: previous,
		})
	}
	unfurled := "*Review*\n- *Ready*\n- :point_right: <" + url + ">"
	change("Review: <"+url+">", nil, nil)
	check(original, false)
	change(unfurled, nil, &SlackMessagePayload{Text: fallback})
	check(original, false)
	edit := &SlackMessageEdit{TS: "1700000001.000001"}
	change(fallback, edit, nil)
	check(original, false)
	change(unfurled, edit, nil)
	check(original, false)
	const updated = "*Merged* :white_check_mark:\n1. _Deploy_\n2. ~Wait~"
	change(updated, edit, &SlackMessagePayload{Text: updated})
	check(original, false)
	change(updated, edit, &SlackMessagePayload{Text: unfurled})
	const merged = "**Merged** ✅\n1. *Deploy*\n2. ~~Wait~~"
	check(merged, true)
	change("Merged: <"+url+">", edit, &SlackMessagePayload{Text: updated, Edited: edit})
	check(merged, true)
	// A new edit can intentionally restore previously seen text.
	next := &SlackMessageEdit{TS: "1700000002.000001"}
	change("Pending", next, &SlackMessagePayload{Text: updated, Edited: edit})
	check("Pending", true)
	change(updated, &SlackMessageEdit{TS: "1700000003.000001"}, &SlackMessagePayload{Text: "Pending", Edited: next})
	check(merged, true)
}

func TestEditDeleteReactionAndFailedReceiptLifecycle(t *testing.T) {
	ctx := context.Background()
	host := newTestHostAdapter(t, LocalBotInfo{ID: "bot-ops", Handle: "ops", DisplayName: "Ops Bot"})
	slackSrv := newMockSlackServer(t)
	mgr := newTestManager(t, host, slackSrv)

	ownerID := "U_OWNER"
	_, _ = mgr.UpdateConfig(ctx, ConfigUpdateRequest{OwnerSlackUserID: &ownerID})
	botTok := "xoxb-111111-222222-opsToken1234"
	appTok := "xapp-1-A111111-222222-opsApp5678"
	if _, _, err := mgr.UpsertBot(ctx, "bot-ops", BotUpsertRequest{
		BotToken: &botTok,
		AppToken: &appTok,
		Verify:   true,
	}); err != nil {
		t.Fatalf("UpsertBot: %v", err)
	}

	slackSrv.clearCalls()
	// 1. Slack message -> local Gian DM + thinking indicator started.
	mgr.HandleSlackEvent(ctx, SlackEvent{
		Type:        "message",
		Channel:     "D_BOT1_DM",
		ChannelType: "im",
		User:        "U_OWNER",
		Text:        "*Review*\n- :point_right: `*raw*`\n- _Next_\n1. First\n2. Second",
		TS:          "2000.001",
	})
	mapping, ok, _ := mgr.Store().GetMessageBySlackTS("D_BOT1_DM", "2000.001")
	if !ok {
		t.Fatalf("expected mapped message")
	}
	initial, err := host.LocalClient().GetMessage(ctx, mapping.GianConvID, mapping.GianMsgID)
	if err != nil || initial.Body != "**Review**\n- 👉 `*raw*`\n- *Next*\n1. First\n2. Second" || initial.EditedAt != nil {
		t.Fatalf("unexpected inbound Markdown: %+v, %v", initial, err)
	}

	// 2. Failed receipt clears thinking indicator WITHOUT adding :white_check_mark:.
	slackSrv.clearCalls()
	mgr.HandleWorkingStatus(ctx, WorkingStatusEvent{
		ConversationID: mapping.GianConvID,
		MessageID:      mapping.GianMsgID,
		LocalBotID:     "bot-ops",
		BotMemberID:    "bot_bot-ops",
		Phase:          "failed",
		StatusDetail:   "runtime error",
	})
	sawRemovedEyes := false
	for _, call := range slackSrv.snapshotCalls() {
		if call.Method == "reactions.remove" && call.Payload["name"] == "eyes" {
			sawRemovedEyes = true
		}
		if call.Method == "reactions.add" && call.Payload["name"] == "white_check_mark" {
			t.Fatalf("failed receipt must NOT add :white_check_mark:")
		}
	}
	if !sawRemovedEyes {
		t.Fatalf("expected failed receipt to remove :eyes:, got %+v", slackSrv.snapshotCalls())
	}

	// 3. Edit message from Slack -> updates local Gian message.
	mgr.HandleSlackEvent(ctx, SlackEvent{
		Type:    "message",
		Subtype: "message_changed",
		Channel: "D_BOT1_DM",
		Message: &SlackMessagePayload{
			User: "U_OWNER",
			TS:   "2000.001",
			Text: "Edited text",
		},
	})
	msg, err := host.LocalClient().GetMessage(ctx, mapping.GianConvID, mapping.GianMsgID)
	if err != nil || msg.Body != "Edited text" {
		t.Fatalf("expected local message edited, got msg=%+v err=%v", msg, err)
	}

	// 4. Reaction added from Slack -> toggled in local Gian message.
	mgr.HandleSlackEvent(ctx, SlackEvent{
		Type:     "reaction_added",
		User:     "U_OWNER",
		Reaction: "rocket",
		EventTS:  "2000.002",
		Item:     &SlackReactionItem{Type: "message", Channel: "D_BOT1_DM", TS: "2000.001"},
	})
	msg, _ = host.LocalClient().GetMessage(ctx, mapping.GianConvID, mapping.GianMsgID)
	if len(msg.Reactions) != 1 || msg.Reactions[0].Emoji != "🚀" {
		t.Fatalf("expected rocket reaction synced to local Gian message, got %+v", msg.Reactions)
	}

	// 5. Delete message from Slack -> soft-deleted in local Gian message.
	mgr.HandleSlackEvent(ctx, SlackEvent{
		Type:      "message",
		Subtype:   "message_deleted",
		Channel:   "D_BOT1_DM",
		DeletedTS: "2000.001",
	})
	msg, _ = host.LocalClient().GetMessage(ctx, mapping.GianConvID, mapping.GianMsgID)
	if msg.DeletedAt == nil {
		t.Fatalf("expected local message soft-deleted after Slack message_deleted")
	}
}
