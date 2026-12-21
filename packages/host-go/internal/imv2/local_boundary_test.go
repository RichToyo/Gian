package imv2_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imv2"
)

func TestSplitBoundaryLocalDMsAndLocalChannelsStayStrictlyLocalWhenEnrolled(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Remote server counts every request after setup so we can prove local-only DMs
	// and local-only channels generate ZERO traffic to VPS Gian-IM.
	srv := newDualHostServer(t, "comp_split_boundary")
	kp, err := im.GenerateIdentityKeyPair()
	if err != nil {
		t.Fatalf("GenerateIdentityKeyPair: %v", err)
	}
	srv.registerDevice(&dualHostDevice{
		deviceID:    "dev_split_mac",
		deviceLabel: "Split Mac",
		pubKey:      kp.PublicKey,
		owner:       contract.Actor{Kind: contract.Human, ID: "mem_owner", HostID: "dev_split_mac"},
		ownerHandle: "owner",
		ownerName:   "Owner",
		bot:         contract.Actor{Kind: contract.Bot, ID: "bot_remote_1", HostID: "dev_split_mac"},
		botHandle:   "localbot",
		botName:     "Local Bot",
	})

	var remoteHits atomic.Int64
	var recordRemote atomic.Bool
	var remotePathsMu sync.Mutex
	var remotePaths []string
	proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		remoteHits.Add(1)
		if recordRemote.Load() {
			remotePathsMu.Lock()
			remotePaths = append(remotePaths, r.Method+" "+r.URL.Path)
			remotePathsMu.Unlock()
		}
		srv.handler.ServeHTTP(w, r)
	}))
	defer proxySrv.Close()

	evBus := bus.New()
	defer evBus.Close()
	receiptCh, unsubReceipt := evBus.Subscribe("im:receipt", 32)
	defer unsubReceipt()

	var wakeMu sync.Mutex
	var wakes []im.BotWakeRequest

	dir := t.TempDir()
	rt, err := imv2.NewRuntime(ctx, imv2.Options{
		DataDir:          dir,
		LocalHostID:      "dev_split_mac",
		StandaloneHostID: "standalone_split_mac",
		CompanyID:        "comp_split_boundary",
		Account: &im.AccountRecord{
			State:             im.AccountStateEnrolled,
			ServerURL:         proxySrv.URL,
			DeviceID:          "dev_split_mac",
			DeviceLabel:       "Split Mac",
			MemberID:          "mem_owner",
			MemberHandle:      "owner",
			MemberDisplayName: "Owner",
			CompanyID:         "comp_split_boundary",
			EnrollmentID:      "enr_split_mac",
		},
		KeyStore: &memKeyStore{pair: &kp},
		Bus:      evBus,
		WakeFunc: func(_ context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
			wakeMu.Lock()
			wakes = append(wakes, req)
			wakeMu.Unlock()
			working := im.PhaseWorking
			return im.BotWakeResult{Phase: &working, StatusDetail: "working"}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewRuntime: %v", err)
	}
	defer func() { _ = rt.Close(context.Background()) }()

	rt.RegisterLocalBot(imv2.LocalBot{
		ID:          "bot-local-1",
		MemberID:    "bot_remote_1",
		Handle:      "localbot",
		DisplayName: "Local Bot",
	})
	rt.Start(ctx)

	mux := http.NewServeMux()
	rt.RegisterRoutesWithOptions(mux, im.HTTPOptions{
		BindHost:       "127.0.0.1",
		ExpectedOrigin: "http://127.0.0.1:8990",
	})

	waitUntil(t, 4*time.Second, "initial remote connect", func() bool {
		return rt.Status().ConnectionState == im.ConnConnected
	})

	// Pause remote sync via Disconnect so background polling does not increment remoteHits
	// while we test strictly local-only DM + channel operations.
	if _, err := rt.Disconnect(ctx); err != nil {
		t.Fatalf("Disconnect: %v", err)
	}
	time.Sleep(50 * time.Millisecond)
	hitsBefore := remoteHits.Load()
	recordRemote.Store(true)

	// 1. Open a strictly local-only DM via HTTP (scope="local") while remote is disconnected/paused.
	dmRec := doIMReq(t, mux, http.MethodPost, "/api/im/dm", map[string]any{
		"bot_id": "bot-local-1",
		"scope":  "local",
	}, nil)
	if dmRec.Code != http.StatusOK {
		t.Fatalf("POST /api/im/dm scope=local: status=%d body=%s", dmRec.Code, dmRec.Body.String())
	}
	var dmResp struct {
		ID    string `json:"id"`
		Scope string `json:"scope"`
	}
	if err := json.Unmarshal(dmRec.Body.Bytes(), &dmResp); err != nil {
		t.Fatalf("decode dmResp: %v", err)
	}
	if dmResp.ID == "" || dmResp.Scope != "local" {
		t.Fatalf("unexpected local DM response: %+v", dmResp)
	}
	if !rt.IsLocalConversation(dmResp.ID) {
		t.Fatalf("expected IsLocalConversation(%q)=true", dmResp.ID)
	}

	// 2. Create a strictly local-only channel via HTTP (local_only=true).
	chRec := doIMReq(t, mux, http.MethodPost, "/api/im/conversations", map[string]any{
		"name":       "local-scratchpad",
		"topic":      "stays on this Mac",
		"member_ids": []string{"bot-local-1"},
		"local_only": true,
	}, nil)
	if chRec.Code != http.StatusCreated {
		t.Fatalf("POST /api/im/conversations local_only=true: status=%d body=%s", chRec.Code, chRec.Body.String())
	}
	var chResp struct {
		Conversation im.Conversation `json:"conversation"`
		Scope        string          `json:"scope"`
	}
	if err := json.Unmarshal(chRec.Body.Bytes(), &chResp); err != nil {
		t.Fatalf("decode chResp: %v", err)
	}
	if chResp.Conversation.ID == "" || chResp.Scope != "local" {
		t.Fatalf("unexpected local channel response: %+v", chResp)
	}
	if !rt.IsLocalConversation(chResp.Conversation.ID) {
		t.Fatalf("expected IsLocalConversation(%q)=true", chResp.Conversation.ID)
	}

	// 3. Send a message in the local DM and verify local bot wakes + im:receipt fires!
	sendRec := doIMReq(t, mux, http.MethodPost, "/api/im/conversations/"+dmResp.ID+"/messages", map[string]any{
		"body": "hello strictly local DM",
	}, nil)
	if sendRec.Code != http.StatusCreated {
		t.Fatalf("send local DM message: status=%d body=%s", sendRec.Code, sendRec.Body.String())
	}
	var sendOut struct {
		Message im.Message `json:"message"`
	}
	_ = json.Unmarshal(sendRec.Body.Bytes(), &sendOut)
	if sendOut.Message.ID == "" {
		t.Fatalf("missing sent message id: %s", sendRec.Body.String())
	}

	// Wait for local bot wake from runLocalEvents even in ModeRemote + Disconnect!
	waitUntil(t, 3*time.Second, "local bot wake on local DM", func() bool {
		wakeMu.Lock()
		defer wakeMu.Unlock()
		return len(wakes) >= 1 && wakes[0].LocalBotID == "bot-local-1" && !wakes[0].IsRemote
	})

	// Confirm im:receipt event was emitted on the event bus.
	select {
	case ev := <-receiptCh:
		re, ok := ev.Payload.(imv2.ReceiptEvent)
		if !ok || re.ConversationID != dmResp.ID || re.LocalBotID != "bot-local-1" || re.Phase != im.PhaseWorking {
			t.Fatalf("unexpected im:receipt event: %+v", ev.Payload)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for im:receipt event")
	}

	// Bot replies directly into local DM via rt.Client().SendMessage using its remote member ID;
	// splitClient must translate the actor to the local bot member and keep it 100% local!
	if _, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    "bot-reply-local-1",
		Actor:          contract.Actor{Kind: contract.Bot, ID: "bot_remote_1", HostID: "dev_split_mac"},
		ConversationID: dmResp.ID,
		Body:           "reply stays local in SQLite",
	}); err != nil {
		t.Fatalf("bot reply to local DM failed: %v", err)
	}

	// Verify ZERO remote hits occurred during all local-only operations!
	recordRemote.Store(false)
	remotePathsMu.Lock()
	pathsCopy := append([]string(nil), remotePaths...)
	remotePathsMu.Unlock()
	if got := remoteHits.Load(); got != hitsBefore {
		t.Fatalf("local-only boundary violated: expected 0 remote hits, got %d new remote hits: %v", got-hitsBefore, pathsCopy)
	}

	// 4. Reconnect remote and verify shared channel creation STILL routes to remote VPS cleanly.
	if _, err := rt.Reconnect(ctx); err != nil {
		t.Fatalf("Reconnect: %v", err)
	}
	waitUntil(t, 4*time.Second, "remote reconnected", func() bool {
		return rt.Status().ConnectionState == im.ConnConnected
	})
	sharedRec := doIMReq(t, mux, http.MethodPost, "/api/im/conversations", map[string]any{
		"name":  "shared-team-channel",
		"scope": "shared",
	}, nil)
	if sharedRec.Code != http.StatusCreated {
		t.Fatalf("POST /api/im/conversations scope=shared: status=%d body=%s", sharedRec.Code, sharedRec.Body.String())
	}
	var sharedOut struct {
		Conversation im.Conversation `json:"conversation"`
		Scope        string          `json:"scope"`
	}
	_ = json.Unmarshal(sharedRec.Body.Bytes(), &sharedOut)
	if sharedOut.Scope != "shared" || rt.IsLocalConversation(sharedOut.Conversation.ID) {
		t.Fatalf("expected shared channel not to be local: %+v", sharedOut)
	}

	// Verify merged ListConversations includes BOTH local-only conversations AND the shared channel!
	convs, err := rt.Client().ListConversations(ctx, "comp_split_boundary")
	if err != nil {
		t.Fatalf("ListConversations: %v", err)
	}
	found := map[string]bool{}
	for _, c := range convs {
		found[c.ID] = true
	}
	for _, wantID := range []string{dmResp.ID, chResp.Conversation.ID, sharedOut.Conversation.ID} {
		if !found[wantID] {
			t.Fatalf("expected merged ListConversations to include %q, got %+v", wantID, found)
		}
	}
}
