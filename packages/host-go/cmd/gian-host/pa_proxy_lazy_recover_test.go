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
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/httpapi"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

func TestP1R2_BUG04_PABotLazyProxyRecoverAcrossDMBotActivityAndChannelMention(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()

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
            "capabilities":{"event.usage":1,"sidechat":1,"integration.mcp.streamableHttp":1}
        }}), flush=True)
    elif m == "catalog.list":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"catalogRevision":"r1","configOptions":[],"slashCommands":[]}}), flush=True)
    elif m == "session.create":
        sid = p.get("sessionId")
        if p.get("hostServices"):
            import os
            with os.fdopen(os.open(__file__ + ".auth", os.O_CREAT | os.O_TRUNC | os.O_WRONLY, 0o600), "w") as f:
                f.write(p["hostServices"][0]["transport"]["headers"]["Authorization"])
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{
            "session":{
                "id":sid,"streamId":"st-"+sid,"nativeSessionId":"nat-"+sid,"state":"idle",
                "configState":{},
                "turnConfigOptions":[
                    {"id":"model","displayName":"Model","binding":"turn","control":"select","required":False,"defaultValue":"gemini-3-pro"},
                    {"id":"mode","displayName":"Mode","binding":"turn","control":"select","required":False,"defaultValue":"default"}
                ],
                "turnConfigRevision":"rev1"
            }
        }}), flush=True)
    elif m == "sidechat.create":
        scid = p.get("sidechatId")
        psid = p.get("parentSessionId")
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{
            "sidechat":{
                "id":scid,"parentSessionId":psid,"streamId":"st-sc-"+scid,"resumeRef":{"id":"ref-"+scid},"state":"idle",
                "turnConfigOptions":[],"turnConfigRevision":"rev1"
            }
        }}), flush=True)
    elif m == "sidechat.resume":
        scid = p.get("sidechatId")
        psid = p.get("parentSessionId")
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{
            "sidechat":{
                "id":scid,"parentSessionId":psid,"streamId":"st-sc-"+scid,"state":"idle",
                "turnConfigOptions":[],"turnConfigRevision":"rev1"
            }
        }}), flush=True)
    elif m == "turn.start":
        sid = p.get("sessionId")
        stid = "st-" + sid
        tid = p.get("turnId")
        cfg = p.get("config") or {}
        for k in cfg.keys():
            if k not in ("model", "mode"):
                print(json.dumps({"jsonrpc":"2.0","id":rid,"error":{"code":-32000,"message":f"Unknown config id \"{k}\".","data":{"code":"CONFIG_VALUE_INVALID"}}}), flush=True)
                cfg = None
                break
        if cfg is None:
            continue
        inputs = p.get("input") or []
        prompt = ""
        if inputs and isinstance(inputs[0], dict):
            prompt = inputs[0].get("text") or ""
        reply = "ECHO:" + prompt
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
		t.Fatalf("write fake proxy: %v", err)
	}

	dbPath := filepath.Join(dataDir, "gian-v2.db")
	bootRuntime := func() (http.Handler, *sqlite.DB, *m2Runtime, *m4m5Runtime, func()) {
		db, err := sqlite.Open(ctx, sqlite.Options{Path: dbPath, LogWriter: io.Discard})
		if err != nil {
			t.Fatalf("sqlite.Open: %v", err)
		}
		evBus := bus.New()
		wsHub := ws.NewHub(ws.HubOptions{
			ValidateToken: func(string, ws.ClientMode) (string, bool) { return "dev", true },
			Logger:        slog.New(slog.NewTextHandler(io.Discard, nil)),
		})
		cfg := shippedIM(config.Config{
			Host:              "127.0.0.1",
			Port:              48091,
			DataDir:           dataDir,
			ReleaseVersion:    "0.8.0",
			InstanceID:        "p1r2-bug04-test",
			BundledProxiesDir: bundledDir,
		})
		logger := slog.New(slog.NewTextHandler(io.Discard, nil))
		m2, err := newM2Runtime(ctx, cfg, db, evBus, wsHub, nil, logger)
		if err != nil {
			t.Fatalf("newM2Runtime: %v", err)
		}
		m4m5, err := newM4M5Runtime(ctx, cfg, "http://127.0.0.1:48091", db, evBus, wsHub, m2.Sessions, nil, logger)
		if err != nil {
			t.Fatalf("newM4M5Runtime: %v", err)
		}
		srv := httpapi.NewHandler(httpapi.ServerDeps{
			Config:                cfg,
			Store:                 db,
			Bus:                   evBus,
			WSHub:                 wsHub,
			RegisterSessionRoutes: m2.Sessions.RegisterRoutes,
			RegisterExtraRoutes:   m4m5.RegisterExtraRoutes,
			RegisterIMRoutes:      m4m5.RegisterIMRoutes,
		})
		cleanup := func() {
			_ = srv.Close()
			_ = m4m5.Close(context.Background())
			_ = m2.Close(context.Background())
			_ = wsHub.Close(context.Background())
			evBus.Close()
			_ = db.Close()
		}
		return srv, db, m2, m4m5, cleanup
	}

	// Boot #1: seed agent, create PA bot, and create a regular session with an open sidechat.
	h1, db1, m2_1, rt1, cleanup1 := bootRuntime()
	ag, err := db1.Agents().Create(ctx, storage.Agent{
		Name:     "Antigravity",
		PluginID: "io.gian.antigravity",
		Executor: "io.gian.antigravity",
		Enabled:  true,
		HomePath: t.TempDir(),
	})
	if err != nil {
		cleanup1()
		t.Fatalf("create agent: %v", err)
	}
	recBot := httptest.NewRecorder()
	h1.ServeHTTP(recBot, httptest.NewRequest(http.MethodPost, "/api/pa/bots",
		strings.NewReader(`{"name":"Lazy Bot","agentId":"`+ag.ID+`"}`)))
	if recBot.Code != http.StatusCreated {
		cleanup1()
		t.Fatalf("POST /api/pa/bots status=%d body=%s", recBot.Code, recBot.Body.String())
	}
	var botResp struct {
		Bot struct {
			ID string `json:"id"`
		} `json:"bot"`
	}
	_ = json.Unmarshal(recBot.Body.Bytes(), &botResp)
	botID := botResp.Bot.ID
	if botID == "" {
		cleanup1()
		t.Fatalf("missing bot id in response: %s", recBot.Body.String())
	}

	checkBot := func(rt *m4m5Runtime) string {
		t.Helper()
		raw, err := os.ReadFile(proxyScript + ".auth")
		if err != nil {
			t.Fatal(err)
		}
		auth := string(raw)
		actor, err := rt.Creds.AuthenticateBearer(ctx, auth)
		if err != nil || actor.Kind != mcp.ActorInternalSession || actor.Role != mcp.RolePABot || actor.BotID != botID {
			t.Fatalf("expected activated bot credential: %v", err)
		}
		mux := http.NewServeMux()
		rt.MCPServer.RegisterInternalMCP(mux)
		for _, name := range []string{"gian_call", "gian_pa_call"} {
			for _, method := range []string{"pa.status", "pa.routes"} {
				params := `{}`
				if method == "pa.routes" {
					params = `{"difficulty":"standard"}`
				}
				body := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"` + name + `","arguments":{"method":"` + method + `","params":` + params + `}}}`
				req := httptest.NewRequest(http.MethodPost, rt.MCPServer.EndpointURL(), strings.NewReader(body))
				req.Header.Set("Content-Type", "application/json")
				req.Header.Set("Authorization", auth)
				w := httptest.NewRecorder()
				mux.ServeHTTP(w, req)
				var reply struct {
					Result struct {
						Content mcp.ToolResult `json:"structuredContent"`
					} `json:"result"`
				}
				if json.Unmarshal(w.Body.Bytes(), &reply) != nil || !reply.Result.Content.OK {
					t.Fatalf("%s %s: %s", name, method, w.Body.String())
				}
			}
		}
		return auth
	}
	first := checkBot(rt1)
	// Legacy primaries can be identified solely by pa_bots.session_id.
	if _, err := db1.Writer().ExecContext(ctx, `UPDATE sessions SET session_type='coding', created_by_actor_id=NULL
		WHERE id=(SELECT session_id FROM pa_bots WHERE id=?)`, botID); err != nil {
		cleanup1()
		t.Fatal(err)
	}

	// Create a normal session + sidechat so Boot #2 can test cold-boot sidechat resume.
	parentSess, err := m2_1.Sessions.CreateSession(ctx, session.CreateSessionInput{
		AgentID:  &ag.ID,
		Executor: "io.gian.antigravity",
	})
	if err != nil {
		cleanup1()
		t.Fatalf("CreateSession parent: %v", err)
	}
	sc, err := m2_1.Sessions.CreateSidechat(ctx, parentSess.ID, "sc-cold-boot-1")
	if err != nil {
		cleanup1()
		t.Fatalf("CreateSidechat: %v", err)
	}
	// Shut down Boot #1 cleanly so Boot #2 starts with completely empty in-memory live proxies!
	cleanup1()

	// Boot #2 (cold restart): all live proxy handles are absent.
	h2, _, m2_2, rt2, cleanup2 := bootRuntime()
	defer cleanup2()

	// 1. PA Bot DM MUST lazily attach proxy and succeed with 200 (never 500 proxy client not ready).
	recDM := httptest.NewRecorder()
	h2.ServeHTTP(recDM, httptest.NewRequest(http.MethodPost, "/api/pa/channels/dm:"+botID+"/messages",
		strings.NewReader(`{"action":"post","text":"IM_DM_OK","clientKey":"ck-dm-1"}`)))
	if recDM.Code != http.StatusOK {
		t.Fatalf("POST DM expected 200 after restart, got %d: %s", recDM.Code, recDM.Body.String())
	}

	if checkBot(rt2) == first {
		t.Fatal("cold attach reused the previous bearer")
	}
	if _, err := rt2.Creds.AuthenticateBearer(ctx, first); err == nil {
		t.Fatal("previous bearer still accepted")
	}

	// Wait for DM reply to appear in DM history.
	dmFound := false
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		recHist := httptest.NewRecorder()
		h2.ServeHTTP(recHist, httptest.NewRequest(http.MethodGet, "/api/pa/channels/dm:"+botID+"/history", nil))
		if recHist.Code == http.StatusOK && strings.Contains(recHist.Body.String(), "ECHO:IM_DM_OK") {
			dmFound = true
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !dmFound {
		t.Fatalf("expected bot reply ECHO:IM_DM_OK in DM history")
	}

	// 2. PA Bot Activity endpoint MUST succeed with 2xx.
	recAct := httptest.NewRecorder()
	h2.ServeHTTP(recAct, httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+botID+"/messages",
		strings.NewReader(`{"text":"BOT_ACTIVITY_OK"}`)))
	if recAct.Code != http.StatusOK && recAct.Code != http.StatusCreated {
		t.Fatalf("POST bot activity expected 2xx, got %d: %s", recAct.Code, recAct.Body.String())
	}

	// 3. Local Channel creation + membership + @mention wake MUST deliver reply into channel history.
	recCh := httptest.NewRecorder()
	h2.ServeHTTP(recCh, httptest.NewRequest(http.MethodPost, "/api/pa/channels",
		strings.NewReader(`{"title":"r2-local-chan","clientKey":"ck-ch-1"}`)))
	if recCh.Code != http.StatusCreated {
		t.Fatalf("POST /api/pa/channels status=%d body=%s", recCh.Code, recCh.Body.String())
	}
	var chResp struct {
		ChannelID string `json:"channelId"`
	}
	_ = json.Unmarshal(recCh.Body.Bytes(), &chResp)

	recMem := httptest.NewRecorder()
	h2.ServeHTTP(recMem, httptest.NewRequest(http.MethodPut, "/api/pa/channels/"+chResp.ChannelID+"/members/"+botID,
		strings.NewReader(`{"action":"add","clientKey":"ck-mem-1"}`)))
	if recMem.Code != http.StatusOK {
		t.Fatalf("PUT member status=%d body=%s", recMem.Code, recMem.Body.String())
	}

	recPost := httptest.NewRecorder()
	h2.ServeHTTP(recPost, httptest.NewRequest(http.MethodPost, "/api/pa/channels/"+chResp.ChannelID+"/messages",
		strings.NewReader(`{"action":"post","text":"@Lazy Bot CHAN_WAKE_OK","mentionedBotIds":["`+botID+`"],"clientKey":"ck-post-1"}`)))
	if recPost.Code != http.StatusOK {
		t.Fatalf("POST channel @mention status=%d body=%s", recPost.Code, recPost.Body.String())
	}

	chanReplyFound := false
	deadline = time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		recHist := httptest.NewRecorder()
		h2.ServeHTTP(recHist, httptest.NewRequest(http.MethodGet, "/api/pa/channels/"+chResp.ChannelID+"/history", nil))
		if recHist.Code == http.StatusOK {
			var hist struct {
				Items []struct {
					Author struct {
						Kind string `json:"kind"`
						ID   string `json:"id"`
					} `json:"author"`
					Text string `json:"text"`
				} `json:"items"`
			}
			if json.Unmarshal(recHist.Body.Bytes(), &hist) == nil {
				for _, it := range hist.Items {
					if it.Author.Kind == "bot" && it.Author.ID == botID &&
						strings.Contains(it.Text, "ECHO:") && strings.Contains(it.Text, "@Lazy Bot CHAN_WAKE_OK") {
						chanReplyFound = true
						break
					}
				}
			}
			if chanReplyFound {
				break
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !chanReplyFound {
		recHist := httptest.NewRecorder()
		h2.ServeHTTP(recHist, httptest.NewRequest(http.MethodGet, "/api/pa/channels/"+chResp.ChannelID+"/history", nil))
		recDM := httptest.NewRecorder()
		h2.ServeHTTP(recDM, httptest.NewRequest(http.MethodGet, "/api/pa/channels/dm:"+botID+"/history", nil))
		t.Fatalf("expected bot reply ECHO:@Lazy Bot CHAN_WAKE_OK in local channel history\npost=%s\nchanHist=%s\ndmHist=%s",
			recPost.Body.String(), recHist.Body.String(), recDM.Body.String())
	}

	// Verify channel turn did NOT leak into DM history.
	recDMCheck := httptest.NewRecorder()
	h2.ServeHTTP(recDMCheck, httptest.NewRequest(http.MethodGet, "/api/pa/channels/dm:"+botID+"/history", nil))
	if strings.Contains(recDMCheck.Body.String(), "CHAN_WAKE_OK") {
		t.Fatalf("channel @mention turn leaked into DM history: %s", recDMCheck.Body.String())
	}

	// 4. Cold-boot ResumeSidechat on a detached parent session MUST lazily attach parent without ErrProxyNotReady.
	resumedSC, err := m2_2.Sessions.ResumeSidechat(ctx, sc.ID, parentSess.ID)
	if err != nil {
		t.Fatalf("cold-boot ResumeSidechat failed (expected lazy parent attach): %v", err)
	}
	if resumedSC.ID != sc.ID || resumedSC.Status != "open" {
		t.Fatalf("unexpected resumed sidechat snapshot: %+v", resumedSC)
	}
}
