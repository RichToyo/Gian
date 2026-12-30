package main

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/httpapi"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

func buildPhase2EchoProxyDir(t *testing.T) string {
	t.Helper()
	bundledDir := filepath.Join(t.TempDir(), "proxies")
	if err := os.MkdirAll(bundledDir, 0o755); err != nil {
		t.Fatalf("mkdir bundledDir: %v", err)
	}
	proxyScript := filepath.Join(bundledDir, "antigravity-proxy")
	scriptBody := `#!/usr/bin/env python3
import json, sys

stream_seq = {}
for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    req = json.loads(line)
    rid = req.get("id")
    m = req.get("method")
    p = req.get("params") or {}
    if m == "initialize":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{
            "protocol":{"name":"gian.proxy","version":"2.3"},
            "plugin":{"id":"io.gian.antigravity","name":"Antigravity","version":"0.8.0"},
            "process":{"scope":"shared"},
            "capabilities":{"event.usage":1,"integration.mcp.streamableHttp":1}
        }}), flush=True)
    elif m == "catalog.list":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"catalogRevision":"r1","configOptions":[],"slashCommands":[]}}), flush=True)
    elif m == "session.create":
        sid = p.get("sessionId")
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{
            "session":{
                "id":sid,"streamId":"st-"+sid,"nativeSessionId":"nat-"+sid,"state":"idle",
                "configState":{},
                "turnConfigOptions":[
                    {"id":"model","displayName":"Model","binding":"turn","control":"select","required":False,"defaultValue":"gemini-3-pro"}
                ],
                "turnConfigRevision":"rev1"
            }
        }}), flush=True)
    elif m == "turn.start":
        sid = p.get("sessionId")
        stid = "st-" + sid
        tid = p.get("turnId")
        inputs = p.get("input") or []
        prompt = ""
        if inputs and isinstance(inputs[0], dict):
            prompt = inputs[0].get("text") or ""
        reply = "BOT_REPLY:" + prompt
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"accepted":True,"turnId":tid}}), flush=True)
        now = "2026-12-14T00:00:00Z"
        for meth, data in [
            ("turn.started", {}),
            ("content.delta", {"contentId":"c1","kind":"text","delta":reply}),
            ("content.completed", {"contentId":"c1","kind":"text","content":reply}),
            ("turn.completed", {"stopReason":"completed"}),
        ]:
            seq = stream_seq.get(stid, 0) + 1
            stream_seq[stid] = seq
            print(json.dumps({"jsonrpc":"2.0","method":meth,"params":{
                "eventId":f"ev-{tid}-{seq}","sessionId":sid,"streamId":stid,
                "turnId":tid,"sourceTurnId":tid,"sequence":seq,"emittedAt":now,"data":data
            }}), flush=True)
    elif m in ("session.close", "shutdown"):
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"ok":True}}), flush=True)
        if m == "shutdown":
            break
    else:
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"ok":True}}), flush=True)
`
	if err := os.WriteFile(proxyScript, []byte(scriptBody), 0o755); err != nil {
		t.Fatalf("write mock proxy: %v", err)
	}
	return bundledDir
}

// bootPhase2Runtime starts a Host on the older IM, which most tests that call it are about; with
// shippedIM it starts on the one Gian ships.
func bootPhase2Runtime(t *testing.T, withProxy bool, with ...func(config.Config) config.Config) (http.Handler, *sqlite.DB, *m2Runtime, *m4m5Runtime) {
	t.Helper()
	ctx := context.Background()
	dataDir := t.TempDir()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	db, err := sqlite.Open(ctx, sqlite.Options{
		Path:      filepath.Join(dataDir, "gian-v2.db"),
		LogWriter: io.Discard,
	})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}

	evBus := bus.New()
	wsHub := ws.NewHub(ws.HubOptions{
		ValidateToken: func(string, ws.ClientMode) (string, bool) { return "dev", true },
		Logger:        logger,
	})

	cfg := config.Config{
		Host:           "127.0.0.1",
		Port:           48191,
		DataDir:        dataDir,
		ReleaseVersion: "0.8.0",
		InstanceID:     "phase2-im-fixes-test",
	}
	for _, change := range with {
		cfg = change(cfg)
	}
	var m2 *m2Runtime
	if withProxy {
		cfg.BundledProxiesDir = buildPhase2EchoProxyDir(t)
		m2, err = newM2Runtime(ctx, cfg, db, evBus, wsHub, nil, logger)
		if err != nil {
			_ = wsHub.Close(context.Background())
			evBus.Close()
			_ = db.Close()
			t.Fatalf("newM2Runtime: %v", err)
		}
	}

	var sessMgrPtr = func() *m2Runtime { return m2 }()
	var rt *m4m5Runtime
	if sessMgrPtr != nil {
		rt, err = newM4M5Runtime(ctx, cfg, "http://127.0.0.1:48191", db, evBus, wsHub, sessMgrPtr.Sessions, nil, logger)
	} else {
		rt, err = newM4M5Runtime(ctx, cfg, "http://127.0.0.1:48191", db, evBus, wsHub, nil, nil, logger)
	}
	if err != nil {
		if m2 != nil {
			_ = m2.Close(context.Background())
		}
		_ = wsHub.Close(context.Background())
		evBus.Close()
		_ = db.Close()
		t.Fatalf("newM4M5Runtime: %v", err)
	}

	deps := httpapi.ServerDeps{
		Config:              cfg,
		Store:               db,
		Bus:                 evBus,
		WSHub:               wsHub,
		RegisterExtraRoutes: rt.RegisterExtraRoutes,
		RegisterIMRoutes:    rt.RegisterIMRoutes,
	}
	if m2 != nil {
		deps.RegisterSessionRoutes = m2.Sessions.RegisterRoutes
	}
	srv := httpapi.NewHandler(deps)
	t.Cleanup(func() {
		_ = srv.Close()
		_ = rt.Close(context.Background())
		if m2 != nil {
			_ = m2.Close(context.Background())
		}
		_ = wsHub.Close(context.Background())
		evBus.Close()
		_ = db.Close()
	})
	return srv, db, m2, rt
}

func TestP2BUG03_UnifiedIMAndPAChannelsSyncAndWSBroadcast(t *testing.T) {
	ctx := context.Background()
	h, _, _, rt := bootPhase2Runtime(t, false)

	// 1. Create a PA bot without implicitly creating a DM.
	bot, err := rt.PA.CreateBot(ctx, pa.CreateBotRequest{Name: "UnifiedBot"})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	syncBotToLocalIM(ctx, rt.IM, rt.PA, bot, nil)

	// 2. Create a channel AND a DM via Unified IM API (/api/im/*).
	imChan, err := rt.IM.CreateChannel(ctx, im.CreateChannelInput{Name: "im-cloud-room"})
	if err != nil {
		t.Fatalf("IM.CreateChannel: %v", err)
	}
	imDM, err := rt.IM.OpenDM(ctx, "bot_"+bot.ID)
	if err != nil {
		t.Fatalf("IM.OpenDM: %v", err)
	}

	// Verify BOTH imChan and imDM appear in GET /api/pa/channels.
	recDir := httptest.NewRecorder()
	h.ServeHTTP(recDir, httptest.NewRequest(http.MethodGet, "/api/pa/channels", nil))
	if recDir.Code != http.StatusOK {
		t.Fatalf("GET /api/pa/channels status=%d body=%s", recDir.Code, recDir.Body.String())
	}
	var dirResp struct {
		Items []struct {
			ChannelID string `json:"channelId"`
			Epoch     string `json:"epoch"`
			Title     string `json:"title"`
			Kind      string `json:"kind"`
		} `json:"items"`
	}
	if err := json.Unmarshal(recDir.Body.Bytes(), &dirResp); err != nil {
		t.Fatalf("decode /api/pa/channels: %v", err)
	}
	found := map[string]string{}
	for _, it := range dirResp.Items {
		found[it.ChannelID] = it.Kind
		if it.Epoch == "" {
			t.Fatalf("channel %q missing required non-empty epoch", it.ChannelID)
		}
	}
	if found["dm:"+bot.ID] != "" {
		t.Fatalf("unexpected legacy Phase 1 dm:%s in /api/pa/channels, got %+v", bot.ID, found)
	}
	if found[imChan.ID] != "group" {
		t.Fatalf("P2-BUG-03 VIOLATION: Unified IM channel %s missing from /api/pa/channels: %+v", imChan.ID, found)
	}
	if found[imDM.ID] != "dm" {
		t.Fatalf("P2-BUG-03 VIOLATION: Unified IM DM %s missing from /api/pa/channels: %+v", imDM.ID, found)
	}

	// 3. Create a channel via POST /api/pa/channels -> MUST appear in GET /api/im/conversations!
	recCreate := httptest.NewRecorder()
	h.ServeHTTP(recCreate, httptest.NewRequest(http.MethodPost, "/api/pa/channels",
		strings.NewReader(`{"title":"ui-unified-room","clientKey":"ck-ui-1"}`)))
	if recCreate.Code != http.StatusCreated {
		t.Fatalf("POST /api/pa/channels status=%d body=%s", recCreate.Code, recCreate.Body.String())
	}
	var created struct {
		ChannelID string `json:"channelId"`
		Epoch     string `json:"epoch"`
	}
	_ = json.Unmarshal(recCreate.Body.Bytes(), &created)
	if !strings.HasPrefix(created.ChannelID, "conv_") {
		t.Fatalf("expected Unified IM conv_* channelId from POST /api/pa/channels, got %q", created.ChannelID)
	}
	imConvs, err := rt.IM.ListConversations(ctx, im.Page{Limit: 50})
	if err != nil {
		t.Fatalf("IM.ListConversations: %v", err)
	}
	foundInIM := false
	for _, cs := range imConvs.Conversations {
		if cs.Conversation.ID == created.ChannelID {
			foundInIM = true
		}
	}
	if !foundInIM {
		t.Fatalf("P2-BUG-03 VIOLATION: UI-created channel %s missing from IM conversations", created.ChannelID)
	}

	// 4. Add member, post message, reply in thread, react, read history & thread, ack read via /api/pa/channels/*.
	recMem := httptest.NewRecorder()
	h.ServeHTTP(recMem, httptest.NewRequest(http.MethodPut, "/api/pa/channels/"+created.ChannelID+"/members/"+bot.ID,
		strings.NewReader(`{"action":"add","clientKey":"ck-mem"}`)))
	if recMem.Code != http.StatusOK {
		t.Fatalf("PUT member status=%d body=%s", recMem.Code, recMem.Body.String())
	}

	recPost := httptest.NewRecorder()
	h.ServeHTTP(recPost, httptest.NewRequest(http.MethodPost, "/api/pa/channels/"+created.ChannelID+"/messages",
		strings.NewReader(`{"action":"post","text":"Hello unified channel","mentionedBotIds":[],"clientKey":"ck-p1"}`)))
	if recPost.Code != http.StatusOK {
		t.Fatalf("POST message status=%d body=%s", recPost.Code, recPost.Body.String())
	}
	var postRec struct {
		EntryID string `json:"entryId"`
		RootID  string `json:"rootId"`
	}
	_ = json.Unmarshal(recPost.Body.Bytes(), &postRec)
	if postRec.EntryID == "" || postRec.RootID != postRec.EntryID {
		t.Fatalf("unexpected post receipt: %s", recPost.Body.String())
	}

	recReply := httptest.NewRecorder()
	h.ServeHTTP(recReply, httptest.NewRequest(http.MethodPost, "/api/pa/channels/"+created.ChannelID+"/messages",
		strings.NewReader(`{"action":"reply","rootId":"`+postRec.RootID+`","text":"Thread reply 1","mentionedBotIds":[],"clientKey":"ck-r1"}`)))
	if recReply.Code != http.StatusOK {
		t.Fatalf("POST reply status=%d body=%s", recReply.Code, recReply.Body.String())
	}

	recReact := httptest.NewRecorder()
	h.ServeHTTP(recReact, httptest.NewRequest(http.MethodPut, "/api/pa/channels/"+created.ChannelID+"/entries/"+postRec.EntryID+"/reactions/👍", nil))
	if recReact.Code != http.StatusOK || !strings.Contains(recReact.Body.String(), "👍") {
		t.Fatalf("PUT reaction status=%d body=%s", recReact.Code, recReact.Body.String())
	}

	recHist := httptest.NewRecorder()
	h.ServeHTTP(recHist, httptest.NewRequest(http.MethodGet, "/api/pa/channels/"+created.ChannelID+"/history", nil))
	if recHist.Code != http.StatusOK || !strings.Contains(recHist.Body.String(), "Hello unified channel") || !strings.Contains(recHist.Body.String(), `"replyCount":1`) {
		t.Fatalf("GET history status=%d body=%s", recHist.Code, recHist.Body.String())
	}

	recThread := httptest.NewRecorder()
	h.ServeHTTP(recThread, httptest.NewRequest(http.MethodGet, "/api/pa/channels/"+created.ChannelID+"/threads/"+postRec.RootID, nil))
	if recThread.Code != http.StatusOK || !strings.Contains(recThread.Body.String(), "Thread reply 1") {
		t.Fatalf("GET thread status=%d body=%s", recThread.Code, recThread.Body.String())
	}

	recAck := httptest.NewRecorder()
	h.ServeHTTP(recAck, httptest.NewRequest(http.MethodPut, "/api/pa/channels/"+created.ChannelID+"/reads",
		strings.NewReader(`{"epoch":"1","rootId":null,"throughSeq":1}`)))
	if recAck.Code != http.StatusOK {
		t.Fatalf("PUT reads status=%d body=%s", recAck.Code, recAck.Body.String())
	}

	// 5. Verify mapIMChangedToChannelsChanged emits strict @gian/shared channels.changed frames.
	frame, ok := mapIMChangedToChannelsChanged(im.WSChangedEvent{
		Type:           "im:changed",
		Scope:          "message",
		ConversationID: created.ChannelID,
		Revision:       42,
	})
	if !ok || frame["type"] != "channels.changed" || frame["channelId"] != created.ChannelID || frame["reason"] != "messages" || frame["revision"] != 42 {
		t.Fatalf("unexpected mapped channels.changed frame: ok=%v frame=%+v", ok, frame)
	}
	syncFrame, ok := mapIMChangedToChannelsChanged(im.WSChangedEvent{
		Type:     "im:changed",
		Scope:    "sync",
		Revision: 43,
	})
	if !ok || syncFrame["channelId"] != "__im__" || syncFrame["reason"] != "membership" {
		t.Fatalf("unexpected sync channels.changed frame: ok=%v frame=%+v", ok, syncFrame)
	}
}

func TestP2BUG04_IMBotWakeChannelAndDMWritebackAndReceiptFinalization(t *testing.T) {
	ctx := context.Background()
	h, db, _, rt := bootPhase2Runtime(t, true)
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	ag, err := db.Agents().Create(ctx, storage.Agent{
		Name:     "AGY P2",
		PluginID: "io.gian.antigravity",
		Executor: "io.gian.antigravity",
		Enabled:  true,
		HomePath: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}
	bot, err := rt.PA.CreateBot(ctx, pa.CreateBotRequest{Name: "CloudPubBot", AgentID: ag.ID})
	if err != nil {
		t.Fatalf("CreateBot: %v", err)
	}
	syncBotToLocalIM(ctx, rt.IM, rt.PA, bot, logger)

	waitForBotReplyAndDoneReceipt := func(convID, triggerMsgID, expectedToken string) {
		t.Helper()
		deadline := time.Now().Add(8 * time.Second)
		for time.Now().Before(deadline) {
			msgs, _ := rt.IM.ListMessages(ctx, convID, im.Page{Limit: 20})
			hasBotReply := false
			for _, m := range msgs.Messages {
				if m.SenderMemberID == "bot_"+bot.ID && strings.Contains(m.Body, "BOT_REPLY:") && strings.Contains(m.Body, expectedToken) {
					hasBotReply = true
					break
				}
			}
			rcpts, _ := rt.IM.ListReceipts(ctx, convID)
			doneReceipt := false
			for _, r := range rcpts {
				if r.MessageID == triggerMsgID && r.BotMemberID == "bot_"+bot.ID && r.Phase != nil && *r.Phase == im.PhaseDone {
					doneReceipt = true
					break
				}
			}
			if hasBotReply && doneReceipt {
				s, err := db.Sessions().Get(ctx, bot.SessionID)
				if err != nil || s.Unread {
					t.Fatalf("IM wake duplicated into bot unread: unread=%v err=%v", s.Unread, err)
				}
				return
			}
			time.Sleep(50 * time.Millisecond)
		}
		msgs, _ := rt.IM.ListMessages(ctx, convID, im.Page{Limit: 20})
		rcpts, _ := rt.IM.ListReceipts(ctx, convID)
		var phases []string
		for _, r := range rcpts {
			p := "<nil>"
			if r.Phase != nil {
				p = string(*r.Phase)
			}
			phases = append(phases, r.MessageID+":"+r.BotMemberID+"="+p)
		}
		t.Fatalf("P2-BUG-04 VIOLATION for conv=%s: expected bot reply containing %q AND receipt phase=done; msgs=%d phases=%v receipts=%+v",
			convID, expectedToken, len(msgs.Messages), phases, rcpts)
	}

	// 1. Unified IM Channel @mention wake -> bot reply MUST write back to im_messages & finalize receipt to done.
	ch, err := rt.IM.CreateChannel(ctx, im.CreateChannelInput{
		Name:      "p2bug04-chan",
		MemberIDs: []string{"bot_" + bot.ID},
	})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	sentCh, err := rt.IM.SendMessage(ctx, ch.ID, im.SendInput{
		Body:     "@cloudpubbot CHANNEL_PING_OK",
		Mentions: []string{"bot_" + bot.ID},
	})
	if err != nil {
		t.Fatalf("SendMessage channel: %v", err)
	}
	waitForBotReplyAndDoneReceipt(ch.ID, sentCh.Message.ID, "CHANNEL_PING_OK")

	// 2. Unified IM DM wake -> bot reply MUST write back to im_messages for the DM & finalize receipt to done.
	dm, err := rt.IM.OpenDM(ctx, "bot_"+bot.ID)
	if err != nil {
		t.Fatalf("OpenDM: %v", err)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/pa/channels/"+dm.ID+"/messages", strings.NewReader(`{"action":"post","text":"DM_PING_OK","clientKey":"ping"}`)))
	var sentDM struct {
		EntryID string `json:"entryId"`
	}
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &sentDM) != nil || sentDM.EntryID == "" {
		t.Fatalf("DM post: %d %s", w.Code, w.Body.String())
	}
	waitForBotReplyAndDoneReceipt(dm.ID, sentDM.EntryID, "DM_PING_OK")

	// Replay session projections against an isolated wake origin, then ensure
	// late activity cannot revive the terminal receipt.
	var tid string
	var number int
	if err := db.Reader().QueryRowContext(ctx, "SELECT id,turn_number FROM turns WHERE session_id=? ORDER BY turn_number DESC LIMIT 1", bot.SessionID).Scan(&tid, &number); err != nil {
		t.Fatal(err)
	}
	tracker := newIMWakeTracker()
	token := tracker.BeginWake(bot.ID, "bot_"+bot.ID, dm.ID, dm.Kind, "", []string{sentDM.EntryID})
	tracker.BindDelivery(token, pa.DeliveryResult{TurnID: tid})
	for _, step := range []struct {
		kind  string
		phase im.ReceiptPhase
	}{
		{"activity.reasoning", im.PhaseThinking}, {"agent", im.PhaseDelegating}, {"interaction.approval", im.PhaseNeedsYou}, {"interaction.resolved", im.PhaseWorking}, {"message", im.PhaseFailed},
	} {
		if step.phase == im.PhaseFailed {
			completeIMWakeOnTurnFinished(ctx, db, nil, rt.IM, tracker, bot, tid, "failed", "test failure", logger)
		}
		tracker.onActivity(ctx, db, rt.IM, bot.SessionID, number, step.kind, logger)
		r, err := rt.IM.Store().GetReceipt(ctx, sentDM.EntryID, "bot_"+bot.ID)
		if err != nil || r == nil || r.Phase == nil || *r.Phase != step.phase {
			t.Fatalf("%s: receipt=%+v err=%v", step.kind, r, err)
		}
	}

	// 3. Explicit pa.channel.post deduplication: marking explicit post prevents duplicate auto-reply while still finalizing receipt.
	tok := rt.imWakes.BeginWake(bot.ID, "bot_"+bot.ID, ch.ID, im.ConversationKindChannel, "", []string{sentCh.Message.ID})
	rt.imWakes.BindDelivery(tok, pa.DeliveryResult{TurnID: "turn-dedup-1"})
	rt.imWakes.MarkExplicitPosted(bot.ID, ch.ID)
	beforeMsgs, _ := rt.IM.ListMessages(ctx, ch.ID, im.Page{Limit: 50})
	completeIMWakeOnTurnFinished(ctx, db, rt.PA, rt.IM, rt.imWakes, bot, "turn-dedup-1", "completed", "", logger)
	afterMsgs, _ := rt.IM.ListMessages(ctx, ch.ID, im.Page{Limit: 50})
	if len(afterMsgs.Messages) != len(beforeMsgs.Messages) {
		t.Fatalf("expected explicit pa.channel.post to skip duplicate auto-reply; before=%d after=%d", len(beforeMsgs.Messages), len(afterMsgs.Messages))
	}

	// 4. Enrolled Company IM room: verify bot reply is ALSO enqueued into im_outbox for Cloud IM sync!
	var mu sync.Mutex
	var remoteBotSendSeen bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/enroll":
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"device_id":"dev_p2bug04","member_id":"mem_p2bug04","member":{"id":"mem_p2bug04","kind":"human","status":"active","handle":"alice","display_name":"Alice"}}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/bots":
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"bot":{"id":"mem_bot_remote_p2","kind":"bot","status":"active","handle":"cloudpubbot","display_name":"CloudPubBot"}}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/conversations":
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"conversation":{"id":"conv_co_p2bug04","kind":"channel","name":"co-chan","member_ids":["mem_p2bug04","mem_bot_remote_p2"],"created_at":"2026-12-14T00:00:00Z"}}`))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/messages"):
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body["as_bot_id"] != nil && strings.Contains(body["body"].(string), "CO_PING_OK") {
				mu.Lock()
				remoteBotSendSeen = true
				mu.Unlock()
			}
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"message":{"id":"msg_remote_ack","conversation_id":"conv_co_p2bug04","sender_member_id":"mem_p2bug04","body":"ack","created_at":"2026-12-14T00:00:00Z"}}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v1/members":
			_, _ = w.Write([]byte(`{"members":[{"id":"mem_p2bug04","kind":"human","status":"active","handle":"alice","display_name":"Alice"}]}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v1/conversations":
			_, _ = w.Write([]byte(`{"conversations":[]}`))
		default:
			_, _ = w.Write([]byte(`{"events":[],"next_seq":0,"latest_seq":0,"has_more":false}`))
		}
	}))
	defer srv.Close()

	// Use an isolated Service with MemoryKeyStore on the same runtime DB/PA to test enrolled outbox writeback without touching OS Keychain.
	coWakeTracker := newIMWakeTracker()
	coStore, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore co: %v", err)
	}
	coSvc, err := im.NewService(ctx, im.ServiceOptions{
		Store:    coStore,
		KeyStore: im.NewMemoryKeyStore(),
		BotWake:  &imBotWakeAdapter{pa: rt.PA, tracker: coWakeTracker, logger: logger},
		Logger:   logger,
	})
	if err != nil {
		t.Fatalf("NewService co: %v", err)
	}
	defer coSvc.Close()

	if _, err := coSvc.Enroll(ctx, im.EnrollInput{
		ServerURL:      srv.URL,
		EnrollmentCode: "co-p2bug04",
		DeviceLabel:    "Mac Co",
	}); err != nil {
		t.Fatalf("Enroll co: %v", err)
	}
	if _, err := coSvc.PublishBots(ctx, []string{bot.ID}, true); err != nil {
		t.Fatalf("PublishBots co: %v", err)
	}
	coCh, err := coSvc.CreateChannel(ctx, im.CreateChannelInput{
		Name:      "co-chan",
		MemberIDs: []string{"bot_" + bot.ID},
	})
	if err != nil {
		t.Fatalf("CreateChannel co: %v", err)
	}
	coSent, err := coSvc.SendMessage(ctx, coCh.ID, im.SendInput{
		Body:     "@cloudpubbot CO_PING_OK",
		Mentions: []string{"bot_" + bot.ID},
	})
	if err != nil {
		t.Fatalf("SendMessage co: %v", err)
	}
	// Wait for the PA bot turn to record assistant events, then finalize via completeIMWakeOnTurnFinished against coSvc.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if strings.Contains(rt.PA.ExtractAssistantTurnReply(ctx, bot.SessionID, ""), "CO_PING_OK") {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}
	completeIMWakeOnTurnFinished(ctx, db, rt.PA, coSvc, coWakeTracker, bot, "", "completed", "", logger)
	_, _ = coSvc.FlushOutbox(ctx)

	mu.Lock()
	seen := remoteBotSendSeen
	mu.Unlock()
	if !seen {
		// Also accept pending outbox row if outbox flushed asynchronously or is queued.
		var outboxCnt int
		_ = db.Reader().QueryRowContext(ctx,
			`SELECT COUNT(1) FROM im_outbox WHERE conversation_id = ? AND payload_json LIKE '%CO_PING_OK%' AND payload_json LIKE '%as_bot_id%'`,
			coCh.ID,
		).Scan(&outboxCnt)
		if outboxCnt == 0 {
			t.Fatalf("expected enrolled company bot reply to be enqueued/synced via im_outbox (msg=%s)", coSent.Message.ID)
		}
	}

	// The workbench sends to the same bot and also resolves to DM scope.
	// Its completion must still mark the session unread after IM activity.
	owner := httptest.NewRecorder()
	h.ServeHTTP(owner, httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+bot.ID+"/messages",
		strings.NewReader(`{"text":"OWNER_PING_OK","key":"owner"}`)))
	if owner.Code != http.StatusCreated {
		t.Fatalf("owner composer send: %d", owner.Code)
	}
	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		s, err := db.Sessions().Get(ctx, bot.SessionID)
		if err == nil && s.Status == "done" && s.Unread {
			return
		}
		time.Sleep(30 * time.Millisecond)
	}
	t.Fatal("direct owner bot completion did not set unread")
}

func TestP2BUG05_PABotPrimarySessionRoleGrantsAndChannelRead(t *testing.T) {
	ctx := context.Background()
	h, db, _, rt := bootPhase2Runtime(t, true)

	ag, err := db.Agents().Create(ctx, storage.Agent{
		Name:     "Kimi Read Agent",
		PluginID: "io.gian.antigravity",
		Executor: "io.gian.antigravity",
		Enabled:  true,
		HomePath: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}

	// 1. Create PA Bot via HTTP API (exercises real CreateSession -> mcpHostServiceIssuer.Prepare).
	recBot := httptest.NewRecorder()
	h.ServeHTTP(recBot, httptest.NewRequest(http.MethodPost, "/api/bots",
		strings.NewReader(`{"name":"KimiReadBot","agentId":"`+ag.ID+`"}`)))
	if recBot.Code != http.StatusCreated {
		t.Fatalf("POST /api/bots status=%d body=%s", recBot.Code, recBot.Body.String())
	}
	var botEnvelope struct {
		Bot struct {
			ID        string `json:"id"`
			SessionID string `json:"sessionId"`
		} `json:"bot"`
	}
	if err := json.Unmarshal(recBot.Body.Bytes(), &botEnvelope); err != nil || botEnvelope.Bot.ID == "" || botEnvelope.Bot.SessionID == "" {
		t.Fatalf("unexpected POST /api/bots response: %s", recBot.Body.String())
	}
	botResp := botEnvelope.Bot

	// Verify tool_credentials in SQLite has role="pa_bot" and includes pa.work, pa.delegate, pa.status, pa.channel.read!
	var role, grantsJSON string
	if err := db.Reader().QueryRowContext(ctx,
		`SELECT role, grants_json FROM tool_credentials WHERE session_id = ? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`,
		botResp.SessionID,
	).Scan(&role, &grantsJSON); err != nil {
		t.Fatalf("query tool_credentials for bot session %s: %v", botResp.SessionID, err)
	}
	if role != string(mcp.RolePABot) {
		t.Fatalf("P2-BUG-05 VIOLATION: expected tool_credentials role=%q, got %q (grants=%s)", mcp.RolePABot, role, grantsJSON)
	}
	var grants []string
	if err := json.Unmarshal([]byte(grantsJSON), &grants); err != nil {
		t.Fatalf("unmarshal grants_json: %v", err)
	}
	grantSet := map[string]bool{}
	for _, g := range grants {
		grantSet[g] = true
	}
	for _, want := range []string{"pa.work", "pa.delegate", "pa.status", "pa.channel.read", "pa.channel.post", "pa.channel.reply", "pa.channel.react"} {
		if !grantSet[want] {
			t.Fatalf("P2-BUG-05 VIOLATION: bot tool_credentials missing grant %q; grants=%v", want, grants)
		}
	}

	// 2. Verify the envelope epoch and live conversation ID.
	bot, err := rt.PA.GetBot(ctx, botResp.ID)
	if err != nil {
		t.Fatalf("GetBot: %v", err)
	}
	syncBotToLocalIM(ctx, rt.IM, rt.PA, bot, nil)
	ch, err := rt.IM.CreateChannel(ctx, im.CreateChannelInput{
		Name:      "p2bug05-read-chan",
		MemberIDs: []string{"bot_" + botResp.ID},
	})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	seedMsg, err := rt.IM.SendMessage(ctx, ch.ID, im.SendInput{Body: "Historical context line 1"})
	if err != nil {
		t.Fatalf("SendMessage seed: %v", err)
	}
	env := im.FormatWakeEnvelope(ch, []im.Message{seedMsg.Message}, 1, 0, time.Now().UTC())
	if !strings.Contains(env, "epoch 1") || !strings.Contains(env, `conversation_id="`+ch.ID+`"`) {
		t.Fatalf("P2-BUG-05 VIOLATION: FormatWakeEnvelope must include epoch and conversation_id, got:\n%s", env)
	}

	// 3. Seed an active running channel turn origin for this bot and verify pa.channel.read succeeds
	//    with explicit epoch="1", omitted epoch, AND empty epoch="".
	_, err = pa.NewSQLiteSessionDriver(db).SendMessage(ctx, pa.SendMessageRequest{
		SessionID: botResp.SessionID,
		Text:      "live channel turn",
		Origin: &pa.TurnOrigin{
			Scope:     pa.SearchScopeChannel,
			ChannelID: ch.ID,
			Epoch:     "1",
		},
	})
	if err != nil {
		t.Fatalf("seed live channel turn: %v", err)
	}
	if err := rt.PA.SetActiveTurnOrigin(ctx, botResp.ID, pa.TurnOrigin{
		Scope:     pa.SearchScopeChannel,
		ChannelID: ch.ID,
		Epoch:     "1",
	}); err != nil {
		t.Fatalf("SetActiveTurnOrigin: %v", err)
	}

	actor := mcp.Actor{
		Kind:              mcp.ActorInternalSession,
		CallerID:          "internal-session:" + botResp.SessionID,
		ActorID:           botResp.SessionID,
		SessionID:         botResp.SessionID,
		BotID:             botResp.ID,
		Role:              mcp.RolePABot,
		Grants:            grants,
		ChannelEpochReady: true,
		SearchScope:       pa.SearchScopeChannel,
	}

	for _, tc := range []struct {
		name   string
		params map[string]any
	}{
		{name: "explicit_epoch", params: map[string]any{"channel_id": ch.ID, "epoch": "1"}},
		{name: "omitted_epoch", params: map[string]any{"channel_id": ch.ID}},
		{name: "empty_epoch", params: map[string]any{"channel_id": ch.ID, "epoch": ""}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			res := rt.Dispatcher.Dispatch(ctx, actor, "p2bug05-"+tc.name, "pa.channel.read", tc.params, "")
			if !res.OK {
				t.Fatalf("pa.channel.read (%s) failed: %+v", tc.name, res.Error)
			}
			b, _ := json.Marshal(res.Data)
			if !strings.Contains(string(b), "Historical context line 1") {
				t.Fatalf("pa.channel.read (%s) missing expected channel history: %s", tc.name, string(b))
			}
		})
	}
}
