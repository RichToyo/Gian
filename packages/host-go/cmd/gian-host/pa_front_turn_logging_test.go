package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pafront"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

type capturedFrontLog struct {
	Level     string `json:"level"`
	Msg       string `json:"msg"`
	BotID     string `json:"bot_id"`
	RequestID string `json:"request_id"`
	Provider  string `json:"provider"`
	Stage     string `json:"stage"`
	Error     string `json:"error"`
}

type frontLogBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *frontLogBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *frontLogBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func (b *frontLogBuffer) Reset() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.buf.Reset()
}

func (b *frontLogBuffer) Entries() []capturedFrontLog {
	b.mu.Lock()
	defer b.mu.Unlock()
	var out []capturedFrontLog
	for _, line := range strings.Split(strings.TrimSpace(b.buf.String()), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var rec capturedFrontLog
		if err := json.Unmarshal([]byte(line), &rec); err == nil {
			out = append(out, rec)
		}
	}
	return out
}

// TestAckFaultProxy is a dedicated child proxy stub that injects controlled
// failures at each S1 front stage with realistic secret-bearing error strings.
func TestAckFaultProxy(t *testing.T) {
	mode := os.Getenv("GIAN_ACK_FAULT_MODE")
	if mode == "" {
		return
	}
	out := proxy.NewNDJSONWriter(os.Stdout, proxy.MaxNDJSONLineBytes)
	in := proxy.NewNDJSONReader(os.Stdin, proxy.MaxNDJSONLineBytes)
	provider := os.Getenv("GIAN_ACK_FAULT_PROVIDER")
	if provider == "" {
		provider = "claude"
	}
	var sess proxy.WireSession
	for {
		line, err := in.ReadLine()
		if err != nil {
			os.Exit(0)
		}
		var req struct {
			ID, Method string
			Params     json.RawMessage
		}
		if json.Unmarshal(line, &req) != nil {
			os.Exit(1)
		}
		reply := func(result any) {
			_ = out.WriteFrame(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": result})
		}
		replyErr := func(msg string) {
			_ = out.WriteFrame(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"error": map[string]any{
					"code":    proxy.RPCDomainError,
					"message": msg,
					"data": map[string]any{
						"domainCode": string(proxy.DomainRuntimeError),
						"retryable":  false,
					},
				},
			})
		}
		switch req.Method {
		case "initialize":
			if mode == "initialize" {
				replyErr("init rejected Authorization: Bearer sk-secret-init-999911112222 at https://user:pw123@host.local/rpc?api_key=qsecret-init-444\nRAW_MULTILINE_DUMP_SECRET_LINE2")
				continue
			}
			caps := map[string]int{proxy.CapToolProfile: 1, proxy.CapHostOnlyStrict: 1, proxy.CapIntegrationMCPStreamHTTP: 1}
			if mode == "capability" {
				caps = map[string]int{}
			}
			reply(proxy.InitializeResult{
				Protocol:     proxy.InitializeProtocolRes{Name: proxy.ProtocolName, Version: "2.3"},
				Plugin:       proxy.InitializePluginRes{ID: provider, Name: "FaultStub", Version: "1.0.0"},
				Process:      proxy.InitializeProcessRes{Scope: proxy.ProcessScopeShared},
				Capabilities: caps,
			})
		case "session.create":
			if mode == "session_create" {
				replyErr("host_only launch failed with Bearer sk-secret-sess-888833334444 and https://api.example.com/v1?token=qtoken-sess-555\nRAW_MULTILINE_DUMP_SECRET_SESS")
				continue
			}
			var p proxy.SessionCreateParams
			_ = json.Unmarshal(req.Params, &p)
			sess = proxy.WireSession{ID: p.SessionID, StreamID: "front-fault", State: "idle", ToolProfile: p.ToolProfile}
			reply(proxy.SessionResult{Session: sess})
		case "turn.start":
			if mode == "turn_start" {
				var p proxy.TurnStartParams
				_ = json.Unmarshal(req.Params, &p)
				echoed := ""
				if len(p.Input) > 0 {
					echoed = p.Input[0].Text
				}
				replyErr("upstream rejected Bearer sk-secret-turn-777755556666 for prompt: " + echoed + "\nRAW_MULTILINE_DUMP_SECRET_TURN")
				continue
			}
			var p proxy.TurnStartParams
			_ = json.Unmarshal(req.Params, &p)
			sess.State = "running"
			reply(proxy.TurnAcceptedResult{Accepted: true, TurnID: p.TurnID})
			switch mode {
			case "wait":
				os.Exit(0)
			case "timeout":
				// Hold open until the parent context deadline fires.
			}
		default:
			reply(proxy.OKResult{OK: true})
		}
	}
}

func TestSanitizeFrontErrorRedactsSecretsAndUserMessage(t *testing.T) {
	const userDM = "Please wire $42,500 to payroll account 99887766 immediately"
	err := errors.New(
		"upstream failed: Authorization: Bearer sk-secret-1234567890abcdef " +
			"url=https://alice:topsecretpw@api.example.com/v1?api_key=qsec12345&token=qtok98765&key=qrawkey555 " +
			"jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig99887766 " +
			"oauth=ya29.a0AfH6SM_secret_google_token " +
			"short=sk-secret99 " +
			"echo=" + userDM + "\n" +
			"RAW_MULTILINE_DUMP_LINE2 Bearer sk-secret-line2-999999999999\n" +
			"Owner message (JSON data only): \"" + userDM + "\"",
	)
	got := sanitizeFrontError(err, userDM)
	if got == "" {
		t.Fatal("expected non-empty sanitized error")
	}
	if strings.ContainsAny(got, "\r\n") {
		t.Fatalf("sanitized error must be single-line, got: %q", got)
	}
	for _, secret := range []string{
		"sk-secret-1234567890abcdef",
		"sk-secret99",
		"sk-secret-line2-999999999999",
		"topsecretpw",
		"qsec12345",
		"qtok98765",
		"qrawkey555",
		"sig99887766",
		"a0AfH6SM_secret_google_token",
		"RAW_MULTILINE_DUMP_LINE2",
		userDM,
		"99887766",
	} {
		if strings.Contains(got, secret) {
			t.Fatalf("secret or user message %q leaked into sanitized error: %q", secret, got)
		}
	}

	// Verify prompt marker stripping even when user message is short.
	promptErr := errors.New("bad input: " + ownerPromptMarker + ` "hi secret"`)
	gotPrompt := sanitizeFrontError(promptErr, "hi secret")
	if strings.Contains(gotPrompt, "hi secret") {
		t.Fatalf("prompt marker content leaked: %q", gotPrompt)
	}
}

func TestPAFrontTurnFailureLoggingStagesAndRedaction(t *testing.T) {
	const sensitiveDM = "Private DM: transfer $42,500 to payroll account 99887766"

	installFaultProxy := func(t *testing.T, h *ackHost, mode string) {
		t.Helper()
		path := filepath.Join(h.root, "proxies", "cc-proxy")
		if mode == "spawn" {
			if err := os.WriteFile(path, []byte("#!/nonexistent/missing-interpreter\n"), 0755); err != nil {
				t.Fatal(err)
			}
			return
		}
		script := fmt.Sprintf(
			"#!/bin/sh\nGIAN_ACK_FAULT_MODE='%s' GIAN_ACK_FAULT_PROVIDER='claude' exec '%s' -test.run='^TestAckFaultProxy$'\n",
			mode, os.Args[0],
		)
		if err := os.WriteFile(path, []byte(script), 0755); err != nil {
			t.Fatal(err)
		}
	}

	newHarness := func(t *testing.T) (*ackHost, *paFront, *frontLogBuffer, pa.FrontSettings) {
		t.Helper()
		h := ackFixture(t, nil)
		h.exec(`INSERT OR REPLACE INTO config (key,value) VALUES ('pa_front_model','haiku'),('pa_front_effort','low')`)
		front := h.m45.imFlow.(*imRequestFlow).front
		front.Close()
		front.pool = nil
		bot, err := front.engine.GetBot(t.Context(), h.botPA.ID)
		if err != nil {
			t.Fatal(err)
		}
		logs := &frontLogBuffer{}
		front.logger = slog.New(slog.NewJSONHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
		return h, front, logs, bot.Front
	}

	assertNoLeaks := func(t *testing.T, rawLogs string) {
		t.Helper()
		for _, forbidden := range []string{
			sensitiveDM,
			"payroll account 99887766",
			"sk-secret-init-999911112222",
			"sk-secret-sess-888833334444",
			"sk-secret-turn-777755556666",
			"pw123",
			"qsecret-init-444",
			"qtoken-sess-555",
			"RAW_MULTILINE_DUMP_SECRET",
			"Authorization: Bearer ",
		} {
			if strings.Contains(rawLogs, forbidden) {
				t.Fatalf("sensitive data %q leaked into front logs:\n%s", forbidden, rawLogs)
			}
		}
	}

	assertStageLogged := func(t *testing.T, logs *frontLogBuffer, botID, reqID, provider, wantStage string) capturedFrontLog {
		t.Helper()
		assertNoLeaks(t, logs.String())
		foundTiming := false
		for _, line := range strings.Split(logs.String(), "\n") {
			var rec map[string]any
			if json.Unmarshal([]byte(line), &rec) != nil || rec["msg"] != "pa front latency" {
				continue
			}
			foundTiming = true
			for _, field := range []string{"warm_hit", "spawn_ms", "init_ms", "session_create_ms", "resolve_opts_ms", "turn_start_ms", "ack_ms", "total_ms"} {
				if _, ok := rec[field]; !ok {
					t.Fatalf("failure telemetry missing %s", field)
				}
			}
			if rec["warm_hit"] != false || rec["outcome"] != "failed" {
				t.Fatal("invalid cold failure telemetry")
			}
		}
		if !foundTiming {
			t.Fatal("failure telemetry missing")
		}
		entries := logs.Entries()
		for _, e := range entries {
			if e.Level == "WARN" && e.Stage == wantStage && e.BotID == botID && e.RequestID == reqID && e.Provider == provider {
				if e.Error == "" {
					t.Fatalf("expected non-empty sanitized error for stage %q: %+v", wantStage, e)
				}
				if strings.ContainsAny(e.Error, "\r\n") {
					t.Fatalf("expected single-line error for stage %q: %+v", wantStage, e)
				}
				return e
			}
		}
		t.Fatalf("expected WARN log with bot_id=%q request_id=%q provider=%q stage=%q, got:\n%s",
			botID, reqID, provider, wantStage, logs.String())
		return capturedFrontLog{}
	}

	t.Run("spec_stage", func(t *testing.T) {
		h, front, logs, cfg := newHarness(t)
		req := parequest.Request{ID: "req-spec-1", BotID: h.botPA.ID, Epoch: 1}
		badCfg := cfg
		badCfg.Provider = "unknown-missing-provider"
		err := front.turn(t.Context(), req, sensitiveDM, pafront.Grant{}, badCfg)
		if !errors.Is(err, pafront.ErrIneligible) {
			t.Fatalf("expected ErrIneligible, got %v", err)
		}
		assertStageLogged(t, logs, h.botPA.ID, req.ID, badCfg.Provider, "spec")
	})

	for _, tc := range []struct {
		mode      string
		wantStage string
		wantErr   error
	}{
		{mode: "spawn", wantStage: "spawn"},
		{mode: "initialize", wantStage: "initialize", wantErr: pafront.ErrDenied},
		{mode: "capability", wantStage: "capability", wantErr: pafront.ErrDenied},
		{mode: "session_create", wantStage: "session_create", wantErr: pafront.ErrDenied},
		{mode: "enforcement_update", wantStage: "enforcement_update", wantErr: pafront.ErrLate},
		{mode: "turn_start", wantStage: "turn_start"},
		{mode: "wait", wantStage: "wait", wantErr: pafront.ErrLate},
		{mode: "timeout", wantStage: "timeout", wantErr: context.DeadlineExceeded},
	} {
		t.Run(tc.wantStage+"_stage", func(t *testing.T) {
			h, front, logs, cfg := newHarness(t)
			proxyMode := tc.mode
			if tc.mode == "enforcement_update" {
				proxyMode = "wait"
			}
			installFaultProxy(t, h, proxyMode)

			reqID := "req-" + tc.wantStage
			if tc.mode != "enforcement_update" {
				// Seed an open pa_requests row so enforcement_update succeeds for later stages.
				now := time.Now().UTC().Format(time.RFC3339Nano)
				msgID := "msg-" + tc.wantStage
				h.exec(`INSERT INTO pa_requests (id, bot_id, conversation_id, message_id, message_key, sender, state, ack_state, epoch, created_at, active_since, updated_at)
					VALUES (?, ?, ?, ?, ?, 'owner', 'main_queued', 'open', 1, ?, ?, ?)`,
					reqID, h.botPA.ID, h.dm, msgID, msgID, now, now, now)
			}
			req := parequest.Request{ID: reqID, BotID: h.botPA.ID, ConversationID: h.dm, Epoch: 1}
			ctx := t.Context()
			var cancel context.CancelFunc
			if tc.mode == "timeout" {
				ctx, cancel = context.WithTimeout(ctx, 400*time.Millisecond)
				defer cancel()
			}
			err := front.turn(ctx, req, sensitiveDM, pafront.Grant{}, cfg)
			if err == nil {
				t.Fatalf("expected failure at stage %q", tc.wantStage)
			}
			if tc.wantErr != nil && !errors.Is(err, tc.wantErr) {
				t.Fatalf("stage %q: got err=%v, want %v", tc.wantStage, err, tc.wantErr)
			}
			rec := assertStageLogged(t, logs, h.botPA.ID, reqID, cfg.Provider, tc.wantStage)
			if tc.mode == "session_create" && !strings.Contains(rec.Error, "host_only launch failed") {
				t.Fatalf("expected sanitized diagnostic summary to survive redaction, got %q", rec.Error)
			}
		})
	}
}

func TestPAFrontTurnFailClosedOnTokenError(t *testing.T) {
	const sensitiveDM = "Private DM: wire $42,500 to payroll account 99887766"
	const leakedToken = "gian_mcp_v1.11111111-2222-3333-4444-555555555555.ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmno01"

	for _, tc := range []struct {
		name    string
		tokenFn func() (string, error)
		wantErr error
	}{
		{
			name: "entropy_error",
			tokenFn: func() (string, error) {
				return "", fmt.Errorf("csprng unavailable for %s echoing %s", leakedToken, sensitiveDM)
			},
		},
		{
			name: "empty_token_nil_error",
			tokenFn: func() (string, error) {
				return "", nil
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := ackFixture(t, nil)
			h.exec(`INSERT OR REPLACE INTO config (key,value) VALUES ('pa_front_model','haiku'),('pa_front_effort','low')`)

			// Install a canary proxy binary that writes a marker if ever spawned.
			launchedMarker := filepath.Join(h.root, "proxy-launched-canary")
			canary := fmt.Sprintf("#!/bin/sh\necho launched > '%s'\nexit 1\n", launchedMarker)
			if err := os.WriteFile(filepath.Join(h.root, "proxies", "cc-proxy"), []byte(canary), 0755); err != nil {
				t.Fatal(err)
			}

			front := h.m45.imFlow.(*imRequestFlow).front
			front.Close()
			front.pool = nil
			bot, err := front.engine.GetBot(t.Context(), h.botPA.ID)
			if err != nil {
				t.Fatal(err)
			}
			logs := &frontLogBuffer{}
			front.logger = slog.New(slog.NewJSONHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
			front.frontToken = tc.tokenFn

			req := parequest.Request{ID: "req-front-token-" + tc.name, BotID: h.botPA.ID, ConversationID: h.dm, Epoch: 1}
			err = front.turn(t.Context(), req, sensitiveDM, pafront.Grant{}, bot.Front)
			if err == nil {
				t.Fatalf("expected fail-closed error when FrontToken fails (%s)", tc.name)
			}
			if _, statErr := os.Stat(launchedMarker); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatalf("proxy must NOT be launched when front token generation fails (stat err=%v)", statErr)
			}
			rawLogs := logs.String()
			for _, forbidden := range []string{sensitiveDM, "99887766", leakedToken} {
				if strings.Contains(rawLogs, forbidden) {
					t.Fatalf("sensitive value %q leaked into front_token logs:\n%s", forbidden, rawLogs)
				}
			}
			found := false
			for _, entry := range logs.Entries() {
				if entry.Level == "WARN" && entry.Stage == "front_token" && entry.BotID == h.botPA.ID && entry.RequestID == req.ID && entry.Provider == bot.Front.Provider {
					if entry.Error == "" {
						t.Fatalf("expected non-empty sanitized error in front_token WARN log: %+v", entry)
					}
					found = true
					break
				}
			}
			if !found {
				t.Fatalf("expected structured WARN log with stage=front_token, got:\n%s", rawLogs)
			}
		})
	}
}
