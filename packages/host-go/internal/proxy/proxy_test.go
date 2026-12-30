package proxy

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
)

// TestHelperProcess runs a real fake NDJSON Proxy v2.3 subprocess when invoked
// with GIAN_TEST_HELPER_PROXY=1.
func TestHelperProcess(t *testing.T) {
	if os.Getenv("GIAN_TEST_HELPER_PROXY") != "1" {
		return
	}
	mode := os.Getenv("GIAN_TEST_HELPER_MODE")
	if mode == "" {
		mode = "normal"
	}

	reader := NewNDJSONReader(os.Stdin, MaxNDJSONLineBytes)
	writer := NewNDJSONWriter(os.Stdout, MaxNDJSONLineBytes)

	var grandchildPID int
	if mode == "orphan-child" {
		child := exec.Command("sleep", "60")
		if err := child.Start(); err == nil {
			grandchildPID = child.Process.Pid
		}
	}

	hostBindingKey := os.Getenv(EnvHostBindingKey)
	pluginID := os.Getenv("GIAN_PLUGIN_ID")
	if pluginID == "" {
		pluginID = "codex"
	}

	sendResp := func(id string, result any, rpcErr *RPCError) {
		msg := map[string]any{
			"jsonrpc": "2.0",
			"id":      id,
		}
		if rpcErr != nil {
			msg["error"] = rpcErr
		} else {
			msg["result"] = result
		}
		_ = writer.WriteFrame(msg)
	}
	sendNotif := func(method string, params any) {
		_ = writer.WriteFrame(map[string]any{
			"jsonrpc": "2.0",
			"method":  method,
			"params":  params,
		})
	}

	for {
		line, err := reader.ReadLine()
		if err != nil {
			os.Exit(0)
		}
		if len(line) == 0 {
			continue
		}
		var req struct {
			JSONRPC string          `json:"jsonrpc"`
			ID      string          `json:"id"`
			Method  string          `json:"method"`
			Params  json.RawMessage `json:"params"`
		}
		if err := json.Unmarshal(line, &req); err != nil {
			continue
		}

		switch req.Method {
		case "initialize":
			for _, forbidden := range []string{
				config.EnvDesktopToken,
				config.EnvGitHubBrokerSocket,
				config.EnvRemoteBrokerSocket,
				config.EnvBrowserBrokerSocket,
				config.EnvAuthPassword,
				"GIAN_TOOL_SECRET",
				"ANTHROPIC_API_KEY",
			} {
				if os.Getenv(forbidden) != "" {
					fmt.Fprintf(os.Stderr, "env leak detected: %s\n", forbidden)
					os.Exit(99)
				}
			}
			caps := map[string]int{}
			for _, c := range AllCapabilities {
				caps[c] = 1
			}
			sendResp(req.ID, InitializeResult{
				Protocol:     InitializeProtocolRes{Name: ProtocolName, Version: "2.3"},
				Plugin:       InitializePluginRes{ID: pluginID, Name: "Fake Proxy", Version: "1.0.0"},
				Process:      InitializeProcessRes{Scope: ProcessScopeShared},
				Capabilities: caps,
			}, nil)

		case "catalog.list":
			sendResp(req.ID, CatalogResult{
				CatalogRevision: "rev-1",
				Input:           []InputDesc{{Type: "text"}},
				ConfigOptions:   []ConfigOption{},
				SlashCommands:   []SlashCommand{{Name: "/help", Description: "Help", Source: "builtin", ArgHints: []SlashArgHint{}}},
			}, nil)

		case "session.create":
			var p SessionCreateParams
			_ = json.Unmarshal(req.Params, &p)
			if p.NativeSession != nil && p.NativeSession.ID != "" {
				if !VerifyHostBindingProof(hostBindingKey, pluginID, p.SessionID, p.NativeSession.ID, p.Workspace.CWD, p.NativeSession.HostBindingProof) {
					sendResp(req.ID, nil, &RPCError{
						Code:    RPCDomainError,
						Message: "invalid host binding proof",
						Data:    &RPCErrorData{DomainCode: DomainConflict},
					})
					continue
				}
			}
			now := time.Now().UTC().Format(time.RFC3339)
			extra := ConfigMap{}
			if mode == "crash-inherited-pipes" {
				// Spawn a sleeping grandchild that explicitly inherits stdout & stderr pipes! (P1-04)
				child := exec.Command("sleep", "60")
				child.Stdout = os.Stdout
				child.Stderr = os.Stderr
				if err := child.Start(); err == nil {
					grandchildPID = child.Process.Pid
					extra["grandchildPid"] = grandchildPID
				}
			} else if grandchildPID > 0 {
				extra["grandchildPid"] = grandchildPID
			}
			sendResp(req.ID, SessionResult{
				Session: WireSession{
					ID:            p.SessionID,
					NativeSession: p.NativeSession,
					StreamID:      "stream-" + p.SessionID,
					State:         "idle",
					SessionConfig: extra,
					CreatedAt:     now,
					UpdatedAt:     now,
				},
			}, nil)

		case "turn.start":
			var p TurnStartParams
			_ = json.Unmarshal(req.Params, &p)
			if mode == "hang" {
				continue
			}
			if mode == "crash" {
				fmt.Fprintln(os.Stderr, "fatal simulated crash token=sk-secret1234567890abcd Bearer: leakedtok")
				os.Exit(42)
			}
			if mode == "crash-inherited-pipes" {
				// Leader crashes while grandchild still holds stdout/stderr open!
				fmt.Fprintln(os.Stderr, "leader crashing with inherited pipe grandchild")
				os.Exit(9)
			}
			if mode == "session-fault" {
				sendResp(req.ID, TurnAcceptedResult{Accepted: true, TurnID: p.TurnID}, nil)
				now := time.Now().UTC().Format(time.RFC3339)
				// Emit a malformed session-scoped notification (invalid stopReason) to test shared fault isolation.
				sendNotif(NotifyTurnCompleted, map[string]any{
					"eventId": "ev-bad", "streamId": p.StreamID, "sequence": 1,
					"sessionId": p.SessionID, "turnId": p.TurnID, "sourceTurnId": p.TurnID,
					"emittedAt": now, "data": map[string]any{"stopReason": "BOGUS_REASON"},
				})
				continue
			}
			sendResp(req.ID, TurnAcceptedResult{Accepted: true, TurnID: p.TurnID}, nil)
			now := time.Now().UTC().Format(time.RFC3339)
			sendNotif(NotifyTurnStarted, map[string]any{
				"eventId": "ev-1", "streamId": p.StreamID, "sequence": 1,
				"sessionId": p.SessionID, "turnId": p.TurnID, "sourceTurnId": p.TurnID,
				"emittedAt": now, "data": map[string]any{},
			})
			// Valid usage.updated with {"context": null} (P1-02).
			sendNotif(NotifyUsageUpdated, map[string]any{
				"eventId": "ev-usage", "streamId": p.StreamID, "sequence": 2,
				"sessionId": p.SessionID, "turnId": p.TurnID, "sourceTurnId": p.TurnID,
				"emittedAt": now, "data": map[string]any{"context": nil},
			})
			bigText := strings.Repeat("A", 110*1024)
			sendNotif(NotifyContentDelta, map[string]any{
				"eventId": "ev-2", "streamId": p.StreamID, "sequence": 3,
				"sessionId": p.SessionID, "turnId": p.TurnID, "sourceTurnId": p.TurnID,
				"emittedAt": now,
				"data": map[string]any{
					"contentId": "c-1", "kind": "text", "format": "markdown", "delta": bigText,
				},
			})
			sendNotif(NotifyTurnCompleted, map[string]any{
				"eventId": "ev-3", "streamId": p.StreamID, "sequence": 4,
				"sessionId": p.SessionID, "turnId": p.TurnID, "sourceTurnId": p.TurnID,
				"emittedAt": now,
				"data":      map[string]any{"stopReason": "completed"},
			})

		case "shutdown":
			if mode == "orphan-child" {
				continue
			}
			sendResp(req.ID, OKResult{OK: true}, nil)
			os.Exit(0)

		default:
			sendResp(req.ID, nil, &RPCError{
				Code:    RPCMethodNotFound,
				Message: "method not found: " + req.Method,
			})
		}
	}
}

func helperSpawnSpec(t *testing.T, mode string, onNotif NotificationHandler, onExit ExitHandler) SpawnSpec {
	t.Helper()
	return SpawnSpec{
		Command: os.Args[0],
		Args:    []string{"-test.run=TestHelperProcess", "--"},
		BaseEnv: append(os.Environ(),
			config.EnvDesktopToken+"=secret-desktop-tok",
			config.EnvGitHubBrokerSocket+"=/tmp/fake-gh.sock",
			config.EnvRemoteBrokerSocket+"=/tmp/fake-remote.sock",
			config.EnvBrowserBrokerSocket+"=/tmp/fake-browser.sock",
			config.EnvAuthPassword+"=super-secret-web-password",
			"GIAN_TOOL_SECRET=must-not-leak",
			"ANTHROPIC_API_KEY=sk-ant-must-not-leak",
		),
		EnvOptions: ProxyEnvOptions{
			PluginID:      "codex",
			PluginDataDir: t.TempDir(),
			ExtraOverrides: map[string]string{
				"GIAN_TEST_HELPER_PROXY": "1",
				"GIAN_TEST_HELPER_MODE":  mode,
				"GIAN_TOOL_INJECTED":     "must-be-ignored",
			},
		},
		ShutdownGrace:  250 * time.Millisecond,
		TermGrace:      300 * time.Millisecond,
		KillGrace:      500 * time.Millisecond,
		OnNotification: onNotif,
		OnExit:         onExit,
	}
}

func TestProtocolConstantsVersionGatingAndTSAlignedDTOs(t *testing.T) {
	if len(AllCapabilities) != 33 {
		t.Fatalf("expected 33 capabilities, got %d", len(AllCapabilities))
	}
	if len(AllNotificationFrameTypes) != 19 {
		t.Fatalf("expected 19 notification frame types, got %d", len(AllNotificationFrameTypes))
	}
	if len(AllDomainCodes) != 24 {
		t.Fatalf("expected 24 domain codes, got %d", len(AllDomainCodes))
	}

	// Dependency and version-gating checks (P1-02).
	if err := ValidateCapabilities(map[string]int{CapSessionFork: 1}); err == nil {
		t.Fatal("expected session.fork without session.replay to fail")
	}
	if err := ValidateCapabilitiesForVersion("2.1", map[string]int{CapRuntimeDiscover: 1}); err == nil {
		t.Fatal("expected runtime.discover on v2.1 to fail version gating")
	}
	if err := ValidateCapabilitiesForVersion("2.2", map[string]int{CapCustomizationList: 1}); err == nil {
		t.Fatal("expected customization.list on v2.2 to fail version gating")
	}

	// Live input.recorded MUST be rejected; replay input.recorded accepted (P1-02).
	rawInputRec := json.RawMessage(`{"eventId":"e1","streamId":"st","sequence":1,"sessionId":"s1","turnId":"t1","sourceTurnId":"t1","emittedAt":"2026-12-13T00:00:00Z","data":{"input":[{"type":"text","text":"hi"}]}}`)
	if _, err := ParseNotificationWithMode(NotifyInputRecorded, rawInputRec, nil, true); !errors.Is(err, ErrProtocolViolation) {
		t.Fatalf("expected live input.recorded rejected, got %v", err)
	}
	if _, err := ParseNotificationWithMode(NotifyInputRecorded, rawInputRec, nil, false); err != nil {
		t.Fatalf("expected replay input.recorded accepted, got %v", err)
	}

	// P1-02: usage.updated with {"context": null} MUST be accepted.
	rawUsageNull := json.RawMessage(`{"eventId":"e2","streamId":"st","sequence":2,"sessionId":"s1","turnId":"t1","sourceTurnId":"t1","emittedAt":"2026-12-13T00:00:00Z","data":{"context":null}}`)
	notif, err := ParseNotificationWithMode(NotifyUsageUpdated, rawUsageNull, nil, true)
	if err != nil {
		t.Fatalf("expected usage.updated {context: null} accepted, got %v", err)
	}
	ud := notif.Data.(UsageUpdatedData)
	if !ud.ContextPresent || ud.Context != nil {
		t.Fatalf("expected ContextPresent=true and Context=nil, got %+v", ud)
	}

	// P1-03: Array visibleWhen/enabledWhen, object customization scope/diagnostics, interaction choices, quota schema.
	var opt ConfigOption
	if err := json.Unmarshal([]byte(`{"id":"m","displayName":"Model","binding":"session","control":"select","required":true,"defaultValue":"a","visibleWhen":[{"optionId":"x","oneOf":["y"]}],"enabledWhen":[{"optionId":"x","oneOf":["y"]}]}`), &opt); err != nil {
		t.Fatalf("unmarshal ConfigOption array conditions: %v", err)
	}
	if len(opt.VisibleWhen) != 1 || opt.VisibleWhen[0].OptionID != "x" {
		t.Fatalf("unexpected visibleWhen: %+v", opt.VisibleWhen)
	}
	var cust CustomizationListResult
	if err := json.Unmarshal([]byte(`{"kind":"skill","status":"ok","completeness":"complete","observedAt":"2026-12-13T00:00:00Z","truncated":false,"items":[{"id":"ci1_00000000000000000000000000000000","kind":"skill","name":"test","activation":"enabled","scope":{"level":"user","root":"/tmp"},"origin":{"kind":"filesystem","path":"/tmp/a"},"discovery":{"method":"scan"}}],"diagnostics":[{"code":"PARTIAL","message":"ok"}]}`), &cust); err != nil {
		t.Fatalf("unmarshal CustomizationListResult: %v", err)
	}
	if cust.Items[0].Scope.Level != "user" || cust.Diagnostics[0].Code != "PARTIAL" {
		t.Fatalf("unexpected customization DTO: %+v", cust)
	}
	var quota AccountQuotaReadResult
	if err := json.Unmarshal([]byte(`{"status":"ready","authRevision":null,"source":"cli","error":null,"windows":[{"id":"5h","label":"5h","usedRatio":0.42,"resetAt":1700000000000,"windowDurationMinutes":300}],"balances":[{"currency":"USD","total":"12.50","granted":"10.00","toppedUp":"2.50"}]}`), &quota); err != nil {
		t.Fatalf("unmarshal Quota DTO: %v", err)
	}
	if quota.Windows[0].UsedRatio == nil || *quota.Windows[0].UsedRatio != 0.42 || quota.Balances[0].Currency != "USD" {
		t.Fatalf("unexpected quota DTO: %+v", quota)
	}

	// P1-16 #4 & #5: runtime.error / turn.failed use domainCode (not code) and request.updated.model is object descriptor.
	rawTurnFail := json.RawMessage(`{"eventId":"e3","streamId":"st","sequence":3,"sessionId":"s1","turnId":"t1","sourceTurnId":"t1","emittedAt":"2026-12-13T00:00:00Z","data":{"error":{"domainCode":"RUNTIME_ERROR","message":"boom","retryable":true,"details":{}}}}`)
	tfNotif, err := ParseNotificationWithMode(NotifyTurnFailed, rawTurnFail, nil, true)
	if err != nil {
		t.Fatalf("expected turn.failed with domainCode accepted, got %v", err)
	}
	if tfNotif.Data.(TurnFailedData).Error.DomainCode != DomainRuntimeError {
		t.Fatalf("unexpected domainCode: %+v", tfNotif.Data)
	}

	rawReqUpd := json.RawMessage(`{"eventId":"e4","streamId":"st","sequence":4,"sessionId":"s1","turnId":"t1","sourceTurnId":"t1","emittedAt":"2026-12-13T00:00:00Z","data":{"requestId":"r1","reason":"initial","model":{"provider":"openai","id":"gpt-5.4","displayName":"GPT-5.4"},"tools":[{"name":"bash","description":"run shell"}]}}`)
	reqNotif, err := ParseNotificationWithMode(NotifyRequestUpdated, rawReqUpd, nil, true)
	if err != nil {
		t.Fatalf("expected request.updated with object model accepted, got %v", err)
	}
	rd := reqNotif.Data.(RequestUpdatedData)
	if rd.Model == nil || rd.Model.ID != "gpt-5.4" || rd.Model.Provider != "openai" || len(rd.Tools) != 1 {
		t.Fatalf("unexpected request.updated model/tools: %+v", rd)
	}
}

func TestNDJSONFramingBoundariesAndPartialEOF(t *testing.T) {
	// P2-02: Exact 16 MiB boundary accepted, 16 MiB + \r\n accepted, 16 MiB + 1 byte rejected, partial EOF accepted.
	exact16M := bytes.Repeat([]byte("a"), MaxNDJSONLineBytes)

	rExact := NewNDJSONReader(bytes.NewReader(append(append([]byte{}, exact16M...), '\n')), MaxNDJSONLineBytes)
	got, err := rExact.ReadLine()
	if err != nil || len(got) != MaxNDJSONLineBytes {
		t.Fatalf("exact 16 MiB line failed: len=%d err=%v", len(got), err)
	}

	rCRLF := NewNDJSONReader(bytes.NewReader(append(append([]byte{}, exact16M...), '\r', '\n')), MaxNDJSONLineBytes)
	gotCRLF, err := rCRLF.ReadLine()
	if err != nil || len(gotCRLF) != MaxNDJSONLineBytes {
		t.Fatalf("exact 16 MiB + CRLF failed: len=%d err=%v", len(gotCRLF), err)
	}

	over16M := bytes.Repeat([]byte("a"), MaxNDJSONLineBytes+1)
	rOver := NewNDJSONReader(bytes.NewReader(append(over16M, '\n')), MaxNDJSONLineBytes)
	if _, err := rOver.ReadLine(); !errors.Is(err, ErrProtocolViolation) {
		t.Fatalf("expected 16 MiB + 1 byte rejected with ErrProtocolViolation, got %v", err)
	}

	// Partial EOF (line without trailing \n).
	rEOF := NewNDJSONReader(strings.NewReader(`{"partial":true}`), 1024)
	gotEOF, err := rEOF.ReadLine()
	if err != nil || string(gotEOF) != `{"partial":true}` {
		t.Fatalf("partial EOF line failed: %q err=%v", string(gotEOF), err)
	}

	// Invalid UTF-8 rejected.
	badUTF8 := NewNDJSONReader(bytes.NewReader([]byte{0xff, 0xfe, '\n'}), 1024)
	if _, err := badUTF8.ReadLine(); !errors.Is(err, ErrProtocolViolation) {
		t.Fatalf("expected ErrProtocolViolation for invalid UTF-8, got %v", err)
	}
}

func TestHostBindingProofCrossLanguageU2028U2029Parity(t *testing.T) {
	key, err := GenerateHostBindingKey()
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	cwdWithLineSeps := "/tmp/dir-\u2028-and-\u2029-<html>&\"quote\""
	goProof, err := ComputeHostBindingProof(key, "codex", "sess-1", "native-1", cwdWithLineSeps)
	if err != nil {
		t.Fatalf("compute Go proof: %v", err)
	}
	if !VerifyHostBindingProof(key, "codex", "sess-1", "native-1", cwdWithLineSeps, goProof) {
		t.Fatal("Go proof self-verify failed")
	}
	// Reject invalid key length (P2-01).
	if _, err := ComputeHostBindingProof("short", "codex", "s", "n", "/tmp"); err == nil {
		t.Fatal("expected short hostBindingKey to be rejected")
	}

	// Cross-verify against real Node.js JSON.stringify + crypto.createHmac('sha256')! (P2-01)
	if _, err := exec.LookPath("node"); err == nil {
		nodeScript := fmt.Sprintf(`
const crypto = require('node:crypto');
const payload = JSON.stringify([%q, %q, %q, %q, %q]);
const proof = crypto.createHmac('sha256', Buffer.from(%q, 'utf8')).update(Buffer.from(payload, 'utf8')).digest('base64url');
process.stdout.write(proof);
`, HostBindingDomain, "codex", "sess-1", "native-1", cwdWithLineSeps, key)
		out, err := exec.Command("node", "-e", nodeScript).CombinedOutput()
		if err != nil {
			t.Fatalf("node hmac parity check failed: %v\n%s", err, string(out))
		}
		if string(out) != goProof {
			t.Fatalf("U+2028/U+2029 HMAC mismatch between Go (%s) and Node JSON.stringify (%s)", goProof, string(out))
		}
	}
}

func TestProviderHomeIsolationAndM1EnvSanitization(t *testing.T) {
	dataDir := t.TempDir()
	userHome := t.TempDir()

	// P1-06: Symlink planted at plugin root MUST be rejected BEFORE child creation.
	homesDir := filepath.Join(dataDir, "homes")
	_ = os.MkdirAll(homesDir, 0o700)
	escapeDir := t.TempDir()
	_ = os.Symlink(escapeDir, filepath.Join(homesDir, "codex"))
	if _, err := ResolveManagedHome(dataDir, "codex", "agent-1"); !errors.Is(err, ErrInvalidAgentHome) {
		t.Fatalf("expected symlink plugin root rejected, got %v", err)
	}
	_ = os.Remove(filepath.Join(homesDir, "codex"))

	// Verify all 7 canonical providers + 0700 permission repair.
	providers := []string{
		"claude", "codex", "kimi", "grok",
		"ai.deepseek.harness", "com.zhipu.zcode", "io.gian.antigravity",
	}
	for _, p := range providers {
		home, err := ResolveManagedHome(dataDir, p, "agent-1")
		if err != nil {
			t.Fatalf("ResolveManagedHome(%s): %v", p, err)
		}
		info, _ := os.Stat(home)
		if info.Mode().Perm() != 0o700 {
			t.Fatalf("expected 0700 on managed home %s, got %o", home, info.Mode().Perm())
		}
	}

	// Custom home non-canonical path & non-writable check (P1-06).
	roDir := filepath.Join(t.TempDir(), "readonly")
	_ = os.MkdirAll(roDir, 0o500)
	defer func() { _ = os.Chmod(roDir, 0o700) }()
	if _, err := ValidateCustomHome("codex", roDir+"/", nil); !errors.Is(err, ErrInvalidAgentHome) {
		t.Fatalf("expected trailing-slash non-canonical path rejected, got %v", err)
	}
	if os.Geteuid() != 0 {
		if _, err := ValidateCustomHome("codex", roDir, nil); !errors.Is(err, ErrInvalidAgentHome) {
			t.Fatalf("expected non-writable custom home rejected, got %v", err)
		}
	}

	// P1-07: M1 config.ProxyChildEnvironment strips GIAN_AUTH_PASSWORD and merges NO_PROXY + no_proxy.
	built, bindingKey, err := BuildProxyChildEnv([]string{
		"PATH=/usr/bin",
		config.EnvDesktopToken + "=top-secret",
		config.EnvAuthPassword + "=web-secret",
		config.EnvGitHubBrokerSocket + "=/tmp/gh.sock",
		"GIAN_TOOL_TOKEN=bad",
		"ANTHROPIC_API_KEY=bad",
		"NO_PROXY=corp-a.internal",
		"no_proxy=corp-b.internal",
	}, ProxyEnvOptions{
		PluginID:      "io.gian.antigravity",
		PluginDataDir: dataDir,
		UserHome:      userHome,
	})
	if err != nil || len(bindingKey) != 43 {
		t.Fatalf("BuildProxyChildEnv failed: err=%v keyLen=%d", err, len(bindingKey))
	}
	m := map[string]string{}
	for _, kv := range built {
		k, v, _ := strings.Cut(kv, "=")
		m[k] = v
	}
	for _, forbidden := range []string{config.EnvDesktopToken, config.EnvAuthPassword, config.EnvGitHubBrokerSocket, "GIAN_TOOL_TOKEN", "ANTHROPIC_API_KEY"} {
		if _, leaked := m[forbidden]; leaked {
			t.Fatalf("secret %s leaked into child env", forbidden)
		}
	}
	if m[EnvHostBindingKey] != bindingKey {
		t.Fatalf("injected hostBindingKey mismatch")
	}
	if !strings.Contains(m["NO_PROXY"], "corp-a.internal") || !strings.Contains(m["NO_PROXY"], "corp-b.internal") || !strings.Contains(m["NO_PROXY"], "127.0.0.1") {
		t.Fatalf("NO_PROXY merge failed: %q", m["NO_PROXY"])
	}
}

func TestSubprocessHandshakeStreamHostBindingAndSharedSessionFaultIsolation(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	var mu sync.Mutex
	var notifs []*Notification
	doneCh := make(chan struct{})

	spec := helperSpawnSpec(t, "normal", func(n *Notification) {
		mu.Lock()
		notifs = append(notifs, n)
		mu.Unlock()
		if n.FrameType == FrameTurnCompleted {
			close(doneCh)
		}
	}, nil)

	client, err := Spawn(ctx, spec)
	if err != nil {
		t.Fatalf("spawn: %v", err)
	}
	defer func() { _ = client.Close(context.Background()) }()

	if _, err := client.Initialize(ctx); err != nil {
		t.Fatalf("initialize: %v", err)
	}

	sessRes, err := client.SessionCreate(ctx, SessionCreateParams{
		SessionID:     "sess-1",
		Workspace:     WorkspaceSpec{CWD: "/tmp/ws", Roots: []string{"/tmp/ws"}},
		NativeSession: &NativeSessionRef{ID: "native-abc", History: "replay"},
	})
	if err != nil {
		t.Fatalf("session.create failed: %v", err)
	}

	if _, err := client.TurnStart(ctx, TurnStartParams{
		SessionID: "sess-1", StreamID: sessRes.Session.StreamID, TurnID: "turn-1",
		Input: []InputItem{{Type: "text", Text: "hello"}},
	}); err != nil {
		t.Fatalf("turn.start: %v", err)
	}

	select {
	case <-doneCh:
	case <-ctx.Done():
		t.Fatal("timed out waiting for turn.completed")
	}

	mu.Lock()
	if len(notifs) != 4 {
		t.Fatalf("expected 4 notifications (start, usage-null, 110K delta, complete), got %d", len(notifs))
	}
	mu.Unlock()

	// P0-01 + P1-01: Shared process isolates malformed session notification WITH client+stream identity without killing the process!
	faultCh := make(chan SessionFault, 1)
	faultSpec := helperSpawnSpec(t, "session-fault", nil, nil)
	faultSpec.OnSessionFault = func(f SessionFault) {
		faultCh <- f
	}
	sharedClient, err := Spawn(ctx, faultSpec)
	if err != nil {
		t.Fatalf("spawn shared fault client: %v", err)
	}
	defer func() { _ = sharedClient.Close(context.Background()) }()
	if _, err := sharedClient.Initialize(ctx); err != nil {
		t.Fatalf("init shared fault client: %v", err)
	}
	sr, _ := sharedClient.SessionCreate(ctx, SessionCreateParams{SessionID: "s-bad", Workspace: WorkspaceSpec{CWD: "/tmp", Roots: []string{"/tmp"}}})
	_, _ = sharedClient.TurnStart(ctx, TurnStartParams{SessionID: "s-bad", StreamID: sr.Session.StreamID, TurnID: "t-bad", Input: []InputItem{{Type: "text", Text: "x"}}})

	select {
	case fault := <-faultCh:
		if fault.Client != sharedClient || fault.SessionID != "s-bad" || fault.StreamID != sr.Session.StreamID {
			t.Fatalf("expected fault carrying client+session+stream, got %+v", fault)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("expected OnSessionFault callback")
	}
	// Shared proxy MUST still be alive and serve RPCs for other sessions!
	if _, err := sharedClient.CatalogList(ctx); err != nil {
		t.Fatalf("shared proxy died after session-local notification fault: %v", err)
	}
}

func TestCrashWithInheritedPipesDoesNotDeadlockAndReapsGrandchild(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	exitCh := make(chan ExitInfo, 1)
	client, err := Spawn(ctx, helperSpawnSpec(t, "crash-inherited-pipes", nil, func(info ExitInfo) {
		exitCh <- info
	}))
	if err != nil {
		t.Fatalf("spawn: %v", err)
	}
	defer func() { _ = client.Close(context.Background()) }()

	if _, err := client.Initialize(ctx); err != nil {
		t.Fatalf("init: %v", err)
	}
	sr, err := client.SessionCreate(ctx, SessionCreateParams{
		SessionID: "sess-pipe",
		Workspace: WorkspaceSpec{CWD: "/tmp", Roots: []string{"/tmp"}},
	})
	if err != nil {
		t.Fatalf("session.create: %v", err)
	}
	grandchildPID, err := strconv.Atoi(fmt.Sprintf("%.0f", sr.Session.SessionConfig["grandchildPid"]))
	if err != nil || grandchildPID <= 0 {
		t.Fatalf("invalid grandchildPid: %v", sr.Session.SessionConfig["grandchildPid"])
	}

	// Trigger leader crash while grandchild still holds stdout/stderr FDs open (P1-04).
	_, err = client.TurnStart(ctx, TurnStartParams{
		SessionID: "sess-pipe", StreamID: sr.Session.StreamID, TurnID: "t1",
		Input: []InputItem{{Type: "text", Text: "crash"}},
	})
	if !errors.Is(err, ErrProcessExited) {
		t.Fatalf("expected ErrProcessExited, got %v", err)
	}

	// waitDone and OnExit MUST complete promptly without deadlocking on inherited pipes!
	select {
	case info := <-exitCh:
		if !info.Unexpected || info.ExitCode != 9 {
			t.Fatalf("expected unexpected exit code 9, got %+v", info)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("DEADLOCK: leader exit blocked on inherited descendant pipes!")
	}

	// Grandchild holding inherited pipes MUST also be dead (ESRCH).
	if err := syscall.Kill(grandchildPID, 0); !errors.Is(err, syscall.ESRCH) {
		t.Fatalf("expected inherited-pipe grandchild pid %d reaped (ESRCH), got %v", grandchildPID, err)
	}
}

func TestStderrRedactionAndPGIDOrphanCleanup(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// P2-03: Crash stderr must redact tokens & keys.
	exitCh := make(chan ExitInfo, 1)
	crashClient, err := Spawn(ctx, helperSpawnSpec(t, "crash", nil, func(info ExitInfo) {
		exitCh <- info
	}))
	if err != nil {
		t.Fatalf("spawn crash: %v", err)
	}
	_, _ = crashClient.Initialize(ctx)
	_, _ = crashClient.TurnStart(ctx, TurnStartParams{SessionID: "s", StreamID: "st", TurnID: "t", Input: []InputItem{{Type: "text", Text: "x"}}})
	select {
	case info := <-exitCh:
		if strings.Contains(info.StderrTail, "sk-secret1234567890abcd") || strings.Contains(info.StderrTail, "leakedtok") {
			t.Fatalf("stderr tail was not redacted: %q", info.StderrTail)
		}
		if !strings.Contains(info.StderrTail, "[REDACTED]") {
			t.Fatalf("expected [REDACTED] marker in stderr tail: %q", info.StderrTail)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("timed out waiting for crash exit")
	}

	// Orphan cleanup on Close.
	orphanClient, err := Spawn(ctx, helperSpawnSpec(t, "orphan-child", nil, nil))
	if err != nil {
		t.Fatalf("spawn orphan-child: %v", err)
	}
	_, _ = orphanClient.Initialize(ctx)
	sr, err := orphanClient.SessionCreate(ctx, SessionCreateParams{SessionID: "s-orph", Workspace: WorkspaceSpec{CWD: "/tmp", Roots: []string{"/tmp"}}})
	if err != nil {
		t.Fatalf("session.create: %v", err)
	}
	gcPID, _ := strconv.Atoi(fmt.Sprintf("%.0f", sr.Session.SessionConfig["grandchildPid"]))
	if err := orphanClient.Close(ctx); err != nil {
		t.Fatalf("close orphan-child: %v", err)
	}
	if err := syscall.Kill(gcPID, 0); !errors.Is(err, syscall.ESRCH) {
		t.Fatalf("expected grandchild pid %d terminated, got %v", gcPID, err)
	}
}

func TestRound2ProxyWireValidationRedactionFramingAndSymlinkRoot(t *testing.T) {
	// P1-02: WireSession accepts empty non-nil turnConfigOptions paired with turnConfigRevision!
	var validEmpty WireSession
	if err := json.Unmarshal([]byte(`{"id":"s1","streamId":"st1","state":"idle","sessionConfig":{},"turnConfigOptions":[],"turnConfigRevision":"rev-0","createdAt":"2026-01-01T00:00:00Z","updatedAt":"2026-01-01T00:00:00Z"}`), &validEmpty); err != nil {
		t.Fatalf("unmarshal valid empty options: %v", err)
	}
	if err := validEmpty.Validate(); err != nil {
		t.Fatalf("P1-02: empty turnConfigOptions + revision MUST be valid, got: %v", err)
	}

	// P1-02: Reject unknown usage mode and negative token totals.
	badMode := json.RawMessage(`{"eventId":"e1","streamId":"st1","sequence":1,"sessionId":"s1","turnId":"t1","sourceTurnId":"t1","emittedAt":"2026-01-01T00:00:00Z","data":{"conversation":{"mode":"bogus","totalTokens":10}}}`)
	if _, err := ParseNotificationWithMode(NotifyUsageUpdated, badMode, nil, true); !errors.Is(err, ErrProtocolViolation) {
		t.Fatalf("expected ErrProtocolViolation for unknown usage mode, got %v", err)
	}
	negTok := json.RawMessage(`{"eventId":"e2","streamId":"st1","sequence":2,"sessionId":"s1","turnId":"t1","sourceTurnId":"t1","emittedAt":"2026-01-01T00:00:00Z","data":{"conversation":{"mode":"delta","totalTokens":-5}}}`)
	if _, err := ParseNotificationWithMode(NotifyUsageUpdated, negTok, nil, true); !errors.Is(err, ErrProtocolViolation) {
		t.Fatalf("expected ErrProtocolViolation for negative token total, got %v", err)
	}
	// P1-02: content.delta requires `delta` field (rejects `text` or missing `delta`).
	missingDelta := json.RawMessage(`{"eventId":"e3","streamId":"st1","sequence":3,"sessionId":"s1","turnId":"t1","sourceTurnId":"t1","emittedAt":"2026-01-01T00:00:00Z","data":{"contentId":"c1","kind":"text","text":"wrong"}}`)
	if _, err := ParseNotificationWithMode(NotifyContentDelta, missingDelta, nil, true); !errors.Is(err, ErrProtocolViolation) {
		t.Fatalf("expected ErrProtocolViolation for content.delta missing delta, got %v", err)
	}

	// P1-20: Complete redaction of Authorization: Bearer TEST_MARKER.
	redacted := RedactDiagnosticText("upstream error: Authorization: Bearer TEST_MARKER\nX-Api-Key: secret_value_123")
	if strings.Contains(redacted, "TEST_MARKER") || strings.Contains(redacted, "secret_value_123") {
		t.Fatalf("P1-20 redaction leaked secret: %q", redacted)
	}

	// P2-01: Incremental unterminated over-limit frame rejected IMMEDIATELY without EOF or newline!
	pr, pw := io.Pipe()
	defer pr.Close()
	defer pw.Close()
	reader := NewNDJSONReader(pr, 32)
	errCh := make(chan error, 1)
	go func() {
		_, err := reader.ReadLine()
		errCh <- err
	}()
	// Write 33 non-CR bytes and keep pipe open (stalled without newline!).
	_, _ = pw.Write(bytes.Repeat([]byte("a"), 33))
	select {
	case err := <-errCh:
		if !errors.Is(err, ErrProtocolViolation) {
			t.Fatalf("P2-01: expected immediate ErrProtocolViolation on 33 non-CR bytes, got %v", err)
		}
	case <-time.After(1 * time.Second):
		t.Fatal("P2-01: ReadLine blocked instead of rejecting unterminated over-limit frame incrementally")
	}

	// P1-05: Symlinked `homes` root MUST be rejected BEFORE creating/chmodding any child!
	dataDir := t.TempDir()
	outsideDir := t.TempDir()
	if err := os.Symlink(outsideDir, filepath.Join(dataDir, "homes")); err != nil {
		t.Fatalf("symlink homes: %v", err)
	}
	if _, err := ResolveManagedHome(dataDir, "codex", "agent-1"); !errors.Is(err, ErrInvalidAgentHome) {
		t.Fatalf("P1-05: expected ErrInvalidAgentHome for symlinked homes root, got %v", err)
	}
	if entries, _ := os.ReadDir(outsideDir); len(entries) != 0 {
		t.Fatalf("P1-05: symlinked outside dir was mutated: %v", entries)
	}
}

func TestP1_04_ExpiredQueuedWriteDroppedOnBlockedPipe(t *testing.T) {
	pr, pw, err := os.Pipe()
	if err != nil {
		t.Fatalf("os.Pipe: %v", err)
	}
	defer pr.Close()
	defer pw.Close()

	// Create a minimal Client harness with writeLoop attached to a pipe we intentionally leave unread.
	c := &Client{
		spec:            SpawnSpec{WriteTimeout: 50 * time.Millisecond},
		stdinFile:       pw,
		writeCh:         make(chan *outboundWrite, 8),
		writeStop:       make(chan struct{}),
		maxLineLen:      MaxNDJSONLineBytes,
		pending:         make(map[string]*pendingRPC),
		expiredIDs:      make(map[string]struct{}),
		timedOutCreates: make(map[string]string),
		streams:         make(map[string]*streamSeqState),
		leaderDone:      make(chan struct{}),
		waitDone:        make(chan struct{}),
		readDone:        make(chan struct{}),
		stderrDone:      make(chan struct{}),
	}
	close(c.leaderDone)

	// Queue an already-expired message BEFORE starting writeLoop to simulate queued expiration during a blocked pipe!
	expiredMsg := &outboundWrite{
		data:    []byte("{\"should\":\"never-be-written\"}\n"),
		done:    make(chan error, 1),
		expired: true,
	}
	liveMsg := &outboundWrite{
		data: []byte("{\"should\":\"be-written\"}\n"),
		done: make(chan error, 1),
	}
	c.writeCh <- expiredMsg
	c.writeCh <- liveMsg
	go c.writeLoop()

	select {
	case err := <-liveMsg.done:
		if err != nil {
			t.Fatalf("live write failed: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for live write")
	}
	c.closeStdin()

	got, _ := io.ReadAll(pr)
	if strings.Contains(string(got), "never-be-written") {
		t.Fatalf("P1-04: expired queued request was written to pipe: %s", string(got))
	}
	if !strings.Contains(string(got), "be-written") {
		t.Fatalf("expected live request to be written, got: %s", string(got))
	}
}

func TestP1_02_RealProxyProtocolTSZodSchemaParity(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node not installed")
	}
	repoRoot, err := filepath.Abs(filepath.Join("..", "..", "..", ".."))
	if err != nil {
		t.Fatalf("abs repoRoot: %v", err)
	}
	schemasPath := filepath.Join(repoRoot, "packages", "proxy-protocol", "src", "schemas.ts")
	if _, err := os.Stat(schemasPath); err != nil {
		t.Skipf("proxy-protocol schemas not found at %s", schemasPath)
	}
	// Resolve zod read-only from worktree or git common-dir parent repo.
	var zodEntry string
	candidates := []string{
		filepath.Join(repoRoot, "packages", "proxy-protocol", "node_modules", "zod", "index.js"),
		filepath.Join(repoRoot, "node_modules", "zod", "index.js"),
	}
	if out, err := exec.Command("git", "-C", repoRoot, "rev-parse", "--git-common-dir").Output(); err == nil {
		commonRoot := filepath.Dir(strings.TrimSpace(string(out)))
		candidates = append(candidates,
			filepath.Join(commonRoot, "packages", "proxy-protocol", "node_modules", "zod", "index.js"),
			filepath.Join(commonRoot, "node_modules", "zod", "index.js"),
		)
	}
	for _, c := range candidates {
		if _, err := os.Stat(c); err == nil {
			zodEntry = c
			break
		}
	}
	if zodEntry == "" {
		t.Skip("zod module not available locally")
	}

	tot := int64(165)
	inTok := int64(100)
	outTok := int64(65)
	payloads := map[string]any{
		"configOption": ConfigOption{
			ID:           "model",
			DisplayName:  "Model",
			Binding:      "turn",
			Control:      "select",
			DefaultValue: "gpt-5",
			VisibleWhen: []ConfigCondition{
				{OptionID: "mode", OneOf: []any{"auto"}},
			},
			EnabledWhen: []ConfigCondition{
				{OptionID: "mode", OneOf: []any{"auto", "ask"}},
			},
			Choices: []ConfigChoice{{Value: "gpt-5", DisplayName: "GPT-5"}},
		},
		"usageNullContext": UsageUpdatedData{
			Conversation: &UsageConversationInfo{
				Mode:         "delta",
				TotalTokens:  &tot,
				InputTokens:  &inTok,
				OutputTokens: &outTok,
			},
			Context: nil,
		},
		"requestUpdated": RequestUpdatedData{
			RequestID: "req-1",
			Reason:    "initial",
			Model: &RequestModelDescriptor{
				Provider:    "openai",
				ID:          "gpt-5",
				DisplayName: "GPT-5",
			},
		},
		"usageNotification": map[string]any{
			"jsonrpc": "2.0",
			"method":  "usage.updated",
			"params": map[string]any{
				"eventId":      "ev-1",
				"sessionId":    "sess-1",
				"streamId":     "stream-1",
				"turnId":       "turn-1",
				"sourceTurnId": "turn-1",
				"sequence":     1,
				"emittedAt":    "2026-12-13T10:00:00Z",
				"data": map[string]any{
					"conversation": map[string]any{
						"mode":         "delta",
						"totalTokens":  165,
						"inputTokens":  100,
						"outputTokens": 65,
					},
					"context": nil,
				},
			},
		},
		"turnStartParams": TurnStartParams{
			SessionID: "sess-1",
			StreamID:  "stream-1",
			TurnID:    "turn-1",
			Input:     []InputItem{{Type: "text", Text: "hello"}},
			Config:    ConfigMap{},
		},
	}
	raw, err := json.Marshal(payloads)
	if err != nil {
		t.Fatalf("marshal payloads: %v", err)
	}
	payloadFile := filepath.Join(t.TempDir(), "proxy-payloads.json")
	if err := os.WriteFile(payloadFile, raw, 0o600); err != nil {
		t.Fatalf("write payloadFile: %v", err)
	}

	script := fmt.Sprintf(`
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

const zodURL = pathToFileURL(%q).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'zod') {
      return { url: zodURL, shortCircuit: true };
    }
    if (specifier.startsWith('.') && specifier.endsWith('.js')) {
      try { return nextResolve(specifier.slice(0, -3) + '.ts', context); } catch {}
    }
    return nextResolve(specifier, context);
  },
});

const s = await import(pathToFileURL(%q).href);
const d = JSON.parse(readFileSync(%q, 'utf8'));
s.configOptionSchema.parse(d.configOption);
s.usageDataSchema.parse(d.usageNullContext);
s.requestUpdatedDataSchema.parse(d.requestUpdated);
s.proxyNotificationSchema.parse(d.usageNotification);
s.turnStartParamsSchema.parse(d.turnStartParams);
console.log('ALL 5 @gian/proxy-protocol TS ZOD SCHEMAS PASSED');
`, zodEntry, schemasPath, payloadFile)

	out, runErr := exec.Command("node", "--input-type=module", "-e", script).CombinedOutput()
	if runErr != nil {
		t.Fatalf("@gian/proxy-protocol TS Zod validator failed: %v\nOutput:\n%s", runErr, string(out))
	}
	t.Logf("TS Zod validator output: %s", strings.TrimSpace(string(out)))
}

func TestR3_P1_10_P1_13_ProtocolEnforcementAndCompleteRedaction(t *testing.T) {
	// P1-10: Uninitialized client, unnegotiated reasoning + stepId, unknown stream seq 2,
	// sequence gaps, conflicting duplicate eventId, and canonical duplicate eventId handling.
	c := &Client{
		streams: make(map[string]*streamSeqState),
	}
	nText := &Notification{
		Method:    NotifyContentDelta,
		FrameType: FrameContentDelta,
		Scope:     ScopeTurn,
		EventID:   "ev-1",
		SessionID: "s1",
		StreamID:  "st1",
		TurnID:    "t1",
		Sequence:  1,
		EmittedAt: "2026-12-13T10:00:00Z",
		RawData:   json.RawMessage(`{"contentId":"c1","kind":"text","delta":"hi"}`),
		Data:      ContentDeltaData{ContentID: "c1", Kind: "text", Delta: "hi"},
	}
	// Must reject notifications before initialize completes!
	if err := c.validateNotificationCapability(nText); !errors.Is(err, ErrProtocolViolation) {
		t.Fatalf("P1-10: expected ErrProtocolViolation before initialize, got %v", err)
	}
	if err := c.validateNotificationOrdering(nText); !errors.Is(err, ErrProtocolViolation) {
		t.Fatalf("P1-10: expected ErrProtocolViolation ordering before initialize, got %v", err)
	}

	// Mark initialized WITHOUT event.reasoning or event.step capabilities!
	c.initialized = true
	c.initResult = InitializeResult{
		Capabilities: map[string]int{},
	}
	nReasonStep := &Notification{
		Method:    NotifyContentDelta,
		FrameType: FrameContentDelta,
		Scope:     ScopeTurn,
		EventID:   "ev-reason",
		SessionID: "s1",
		StreamID:  "st1",
		TurnID:    "t1",
		Sequence:  1,
		Data:      ContentDeltaData{ContentID: "c1", Kind: "reasoning", StepID: "step-1", Delta: "think"},
	}
	if err := c.validateNotificationCapability(nReasonStep); !errors.Is(err, ErrProtocolViolation) {
		t.Fatalf("P1-10: unnegotiated reasoning+stepId MUST be rejected, got %v", err)
	}
	c.initResult.Capabilities[CapEventReasoning] = 1
	if err := c.validateNotificationCapability(nReasonStep); !errors.Is(err, ErrProtocolViolation) {
		t.Fatalf("P1-10: unnegotiated stepId MUST be rejected even with reasoning cap, got %v", err)
	}

	// Unknown unregistered stream starting at seq 2 MUST be rejected!
	nUnknownSeq2 := *nText
	nUnknownSeq2.StreamID = "unknown-stream"
	nUnknownSeq2.Sequence = 2
	if err := c.validateNotificationOrdering(&nUnknownSeq2); !errors.Is(err, ErrProtocolViolation) {
		t.Fatalf("P1-10: unknown stream starting at seq 2 MUST be rejected, got %v", err)
	}

	// Pre-register stream st1 -> seq 2 without seq 1 MUST fail, seq 1 succeeds, exact duplicate returns errCanonicalDuplicate, conflicting duplicate fails!
	c.registerStreamOwner("st1", "s1")
	nGap := *nText
	nGap.Sequence = 2
	if err := c.validateNotificationOrdering(&nGap); !errors.Is(err, ErrProtocolViolation) {
		t.Fatalf("P1-10: sequence gap (seq 2 before seq 1) MUST be rejected, got %v", err)
	}
	if err := c.validateNotificationOrdering(nText); err != nil {
		t.Fatalf("P1-10: valid seq 1 on registered stream failed: %v", err)
	}
	if err := c.validateNotificationOrdering(nText); !errors.Is(err, errCanonicalDuplicate) {
		t.Fatalf("P1-10: identical duplicate eventId should return errCanonicalDuplicate, got %v", err)
	}
	nConflictDup := *nText
	nConflictDup.RawData = json.RawMessage(`{"contentId":"c1","kind":"text","delta":"TAMPERED"}`)
	if err := c.validateNotificationOrdering(&nConflictDup); !errors.Is(err, ErrProtocolViolation) {
		t.Fatalf("P1-10: conflicting duplicate eventId MUST return ErrProtocolViolation, got %v", err)
	}

	// P1-13: Complete secret redaction across GIAN_* env vars, host binding key, and JSON access_token.
	rawDiag := `env GIAN_AUTH_PASSWORD=pw_secret_999 GIAN_HOST_BINDING_KEY=hb_hex_888 body={"access_token":"tok_777","refresh_token":"ref_666","safe":"ok"} Authorization: Bearer bearer_555`
	redacted := RedactDiagnosticText(rawDiag)
	for _, secret := range []string{"pw_secret_999", "hb_hex_888", "tok_777", "ref_666", "bearer_555"} {
		if strings.Contains(redacted, secret) {
			t.Fatalf("P1-13: secret %q leaked in RedactDiagnosticText output: %s", secret, redacted)
		}
	}
	structured := RedactDiagnosticValue(map[string]any{
		"message":      "err GIAN_AUTH_PASSWORD=pw_123",
		"access_token": "tok_json_456",
		"nested":       map[string]any{"GIAN_HOST_BINDING_KEY": "hb_json_789", "ok": "visible"},
	})
	b, _ := json.Marshal(structured)
	for _, secret := range []string{"pw_123", "tok_json_456", "hb_json_789"} {
		if strings.Contains(string(b), secret) {
			t.Fatalf("P1-13: secret %q leaked in RedactDiagnosticValue output: %s", secret, string(b))
		}
	}
}

func TestR4_P1_09_P1_10_P2_01_FingerprintRedactionAndCustomizationZod(t *testing.T) {
	// ---- P1-09: Canonical event fingerprint MUST include SourceTurnID and Extensions ----
	c := &Client{
		initialized: true,
		initResult:  InitializeResult{Capabilities: map[string]int{}},
		streams:     make(map[string]*streamSeqState),
	}
	c.registerStreamOwner("st-r4", "s-r4")
	base := &Notification{
		Method:       NotifyContentDelta,
		FrameType:    FrameContentDelta,
		Scope:        ScopeTurn,
		EventID:      "ev-fp-1",
		SessionID:    "s-r4",
		StreamID:     "st-r4",
		TurnID:       "t1",
		SourceTurnID: "src-turn-A",
		Sequence:     1,
		EmittedAt:    "2026-12-13T10:00:00Z",
		RawData:      json.RawMessage(`{"contentId":"c1","kind":"text","delta":"hi"}`),
		Data:         ContentDeltaData{ContentID: "c1", Kind: "text", Delta: "hi"},
		Extensions:   Extensions{"x.vendor": {SchemaVersion: 1, Payload: json.RawMessage(`{"v":1}`)}},
	}
	if err := c.validateNotificationOrdering(base); err != nil {
		t.Fatalf("base notification failed: %v", err)
	}
	// Identical redelivery -> errCanonicalDuplicate
	same := *base
	if err := c.validateNotificationOrdering(&same); !errors.Is(err, errCanonicalDuplicate) {
		t.Fatalf("P1-09: identical duplicate should return errCanonicalDuplicate, got %v", err)
	}
	// Changed SourceTurnID -> MUST fail with ErrProtocolViolation!
	diffSrc := *base
	diffSrc.SourceTurnID = "src-turn-B"
	if err := c.validateNotificationOrdering(&diffSrc); !errors.Is(err, ErrProtocolViolation) {
		t.Fatalf("P1-09: changed SourceTurnID on same eventId MUST return ErrProtocolViolation, got %v", err)
	}
	// Changed Extensions -> MUST fail with ErrProtocolViolation!
	diffExt := *base
	diffExt.Extensions = Extensions{"x.vendor": {SchemaVersion: 1, Payload: json.RawMessage(`{"v":2}`)}}
	if err := c.validateNotificationOrdering(&diffExt); !errors.Is(err, ErrProtocolViolation) {
		t.Fatalf("P1-09: changed Extensions on same eventId MUST return ErrProtocolViolation, got %v", err)
	}

	// ---- P1-10: Nested JSON diagnostic strings & multi-parameter Digest Authorization headers ----
	nestedJSON := `{"outer":"info","inner":"{\"access_token\":\"NESTED_SECRET_111\",\"deeper\":\"{\\\"password\\\":\\\"DEEP_SECRET_222\\\"}\"}"}`
	redNested := RedactDiagnosticText(nestedJSON)
	for _, secret := range []string{"NESTED_SECRET_111", "DEEP_SECRET_222"} {
		if strings.Contains(redNested, secret) {
			t.Fatalf("P1-10: nested JSON secret %q survived redaction: %s", secret, redNested)
		}
	}
	digestHdr := `HTTP failed: Authorization: Digest username="alice", realm="gian", nonce="DIGEST_NONCE_333", uri="/api", response="DIGEST_RESP_444", opaque="OPAQUE_555"`
	redDigest := RedactDiagnosticText(digestHdr)
	for _, secret := range []string{"DIGEST_NONCE_333", "DIGEST_RESP_444", "OPAQUE_555"} {
		if strings.Contains(redDigest, secret) {
			t.Fatalf("P1-10: Digest auth secret %q survived redaction: %s", secret, redDigest)
		}
	}
	// Also test bare Digest scheme without Authorization: prefix!
	bareDigest := `failed with Digest username="bob", nonce="BARE_NONCE_666", response="BARE_RESP_777"`
	redBare := RedactDiagnosticText(bareDigest)
	for _, secret := range []string{"BARE_NONCE_666", "BARE_RESP_777"} {
		if strings.Contains(redBare, secret) {
			t.Fatalf("P1-10: bare Digest secret %q survived redaction: %s", secret, redBare)
		}
	}

	// ---- P2-01: CustomizationListResult MUST serialize required empty diagnostics: [] and pass real TS Zod ----
	emptyDiag := CustomizationListResult{
		Kind:         "skill",
		Status:       "ok",
		Completeness: "configured",
		ObservedAt:   "2026-12-13T10:00:00Z",
		Items:        nil,
		Truncated:    false,
		Diagnostics:  nil,
	}
	rawCust, err := json.Marshal(emptyDiag)
	if err != nil {
		t.Fatalf("marshal CustomizationListResult: %v", err)
	}
	if !strings.Contains(string(rawCust), `"diagnostics":[]`) || !strings.Contains(string(rawCust), `"items":[]`) {
		t.Fatalf("P2-01: expected required empty arrays in JSON, got: %s", string(rawCust))
	}
	if _, err := exec.LookPath("node"); err == nil {
		repoRoot, _ := filepath.Abs(filepath.Join("..", "..", "..", ".."))
		custSchemaPath := filepath.Join(repoRoot, "packages", "proxy-protocol", "src", "customization.ts")
		var zodEntry string
		candidates := []string{
			filepath.Join(repoRoot, "packages", "proxy-protocol", "node_modules", "zod", "index.js"),
			filepath.Join(repoRoot, "node_modules", "zod", "index.js"),
		}
		if out, gErr := exec.Command("git", "-C", repoRoot, "rev-parse", "--git-common-dir").Output(); gErr == nil {
			commonRoot := filepath.Dir(strings.TrimSpace(string(out)))
			candidates = append(candidates,
				filepath.Join(commonRoot, "packages", "proxy-protocol", "node_modules", "zod", "index.js"),
				filepath.Join(commonRoot, "node_modules", "zod", "index.js"),
			)
		}
		for _, cand := range candidates {
			if _, statErr := os.Stat(cand); statErr == nil {
				zodEntry = cand
				break
			}
		}
		if zodEntry != "" {
			if _, statErr := os.Stat(custSchemaPath); statErr == nil {
				pf := filepath.Join(t.TempDir(), "cust-list.json")
				_ = os.WriteFile(pf, rawCust, 0o600)
				script := fmt.Sprintf(`
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
const zodURL = pathToFileURL(%q).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'zod') return { url: zodURL, shortCircuit: true };
    if (specifier.startsWith('.') && specifier.endsWith('.js')) {
      try { return nextResolve(specifier.slice(0, -3) + '.ts', context); } catch {}
    }
    return nextResolve(specifier, context);
  },
});
const c = await import(pathToFileURL(%q).href);
const d = JSON.parse(readFileSync(%q, 'utf8'));
c.customizationListResultSchema.parse(d);
console.log('customizationListResultSchema (empty diagnostics) PASSED');
`, zodEntry, custSchemaPath, pf)
				out, runErr := exec.Command("node", "--input-type=module", "-e", script).CombinedOutput()
				if runErr != nil {
					t.Fatalf("P2-01: customizationListResultSchema failed: %v\n%s", runErr, string(out))
				}
				t.Logf("P2-01 TS Zod validator: %s", strings.TrimSpace(string(out)))
			}
		}
	}
}

func TestR5_P1_07_LogPrefixedNestedJSONAndStructuredGianKeysRedacted(t *testing.T) {
	// 1. Log-prefixed nested JSON with GIAN_*_KEY and nested JSON string!
	logPrefixed := `[proxy] 2026-12-13 error: {"env":{"GIAN_CUSTOM_KEY":"SECRET_R5_A","GIAN_BROKER_TOKEN":"SECRET_R5_B"},"nested":"{\"GIAN_SIGNING_KEY\":\"SECRET_R5_C\",\"SIGNING_KEY\":\"SECRET_R5_D\"}"}`
	redactedLog := RedactDiagnosticText(logPrefixed)
	for _, marker := range []string{"SECRET_R5_A", "SECRET_R5_B", "SECRET_R5_C", "SECRET_R5_D"} {
		if strings.Contains(redactedLog, marker) {
			t.Fatalf("P1-07: log-prefixed nested JSON leaked %q in: %s", marker, redactedLog)
		}
	}
	if !strings.Contains(redactedLog, "[REDACTED]") {
		t.Fatalf("P1-07: expected [REDACTED] marker in %s", redactedLog)
	}

	// 2. Structured value redaction covering GIAN_*_KEY and signing/encryption/webhook keys.
	structured := RedactDiagnosticValue(map[string]any{
		"GIAN_CUSTOM_KEY":  "SECRET_STRUCT_1",
		"GIAN_SIGNING_KEY": "SECRET_STRUCT_2",
		"ENCRYPTION_KEY":   "SECRET_STRUCT_3",
		"WEBHOOK_KEY":      "SECRET_STRUCT_4",
		"safeField":        "ok-value",
		"logLine":          `[runner] failed: {"GIAN_INNER_KEY":"SECRET_STRUCT_5"}`,
	})
	rawStruct, _ := json.Marshal(structured)
	for _, marker := range []string{"SECRET_STRUCT_1", "SECRET_STRUCT_2", "SECRET_STRUCT_3", "SECRET_STRUCT_4", "SECRET_STRUCT_5"} {
		if strings.Contains(string(rawStruct), marker) {
			t.Fatalf("P1-07: structured value leaked %q in: %s", marker, string(rawStruct))
		}
	}
	if !strings.Contains(string(rawStruct), "ok-value") {
		t.Fatalf("P1-07: safeField should remain intact, got %s", string(rawStruct))
	}

	// 3. Truncated / malformed JSON with sensitive keys MUST fail-safe to redacted summary without leaking!
	malformed := `[proxy] crash: {"GIAN_MY_KEY":"SECRET_TRUNC_999`
	redactedMal := RedactDiagnosticText(malformed)
	if strings.Contains(redactedMal, "SECRET_TRUNC_999") {
		t.Fatalf("P1-07: malformed JSON leaked secret: %s", redactedMal)
	}
}

func TestR6_P1_07_GenericSensitiveKeyRedaction(t *testing.T) {
	// Structured maps with generic sensitive key names (TENANT_KEY, DECRYPTION_KEY, camelCase, *_AUTH, *_CREDENTIAL, APIKEY).
	structured := RedactDiagnosticValue(map[string]any{
		"TENANT_KEY":        "MARKER_TENANT_001",
		"DECRYPTION_KEY":    "MARKER_DECRYPT_002",
		"tenantKey":         "MARKER_CAMEL_003",
		"decryptionKey":     "MARKER_CAMEL_004",
		"SERVICE_AUTH":      "MARKER_AUTH_005",
		"CUSTOM_CREDENTIAL": "MARKER_CRED_006",
		"APIKEY":            "MARKER_APIKEY_007",
		"PRIVATE_KEY":       "MARKER_PRIV_008",
		"safeField":         "keep-me",
	})
	rawStruct, _ := json.Marshal(structured)
	for _, m := range []string{
		"MARKER_TENANT_001", "MARKER_DECRYPT_002", "MARKER_CAMEL_003", "MARKER_CAMEL_004",
		"MARKER_AUTH_005", "MARKER_CRED_006", "MARKER_APIKEY_007", "MARKER_PRIV_008",
	} {
		if strings.Contains(string(rawStruct), m) {
			t.Fatalf("P1-07 (R6): structured redaction leaked %q in %s", m, string(rawStruct))
		}
	}
	if !strings.Contains(string(rawStruct), "keep-me") {
		t.Fatalf("P1-07 (R6): safeField unexpectedly altered: %s", string(rawStruct))
	}

	// Textual KV and log-prefixed JSON with TENANT_KEY & DECRYPTION_KEY.
	txt := `[proxy] err: TENANT_KEY=MARKER_TXT_1 DECRYPTION_KEY="MARKER_TXT_2" payload={"TENANT_KEY":"MARKER_TXT_3","DECRYPTION_KEY":"MARKER_TXT_4"}`
	redTxt := RedactDiagnosticText(txt)
	for _, m := range []string{"MARKER_TXT_1", "MARKER_TXT_2", "MARKER_TXT_3", "MARKER_TXT_4"} {
		if strings.Contains(redTxt, m) {
			t.Fatalf("P1-07 (R6): textual redaction leaked %q in %s", m, redTxt)
		}
	}
}

func TestR6_P1_05_PreDispatchCapabilityErrorSentinel(t *testing.T) {
	c := &Client{
		initialized: true,
		initResult: InitializeResult{
			Capabilities: map[string]int{}, // input.skill NOT advertised!
		},
		streams: make(map[string]*streamSeqState),
	}
	_, err := c.TurnStart(context.Background(), TurnStartParams{
		SessionID: "s1",
		StreamID:  "st1",
		TurnID:    "t1",
		Input:     []InputItem{{Type: "skill", Name: "my-skill"}},
	})
	if !errors.Is(err, ErrPreDispatch) || !errors.Is(err, ErrCapabilityNotSupported) {
		t.Fatalf("P1-05 (R6): expected ErrPreDispatch + ErrCapabilityNotSupported for unadvertised input.skill, got %v", err)
	}
}

func TestR7_P1_07_TextualKVCamelCaseSensitiveKeysRedacted(t *testing.T) {
	txt := `level=info pid=42 tenantKey=SECRET_TK_01 decryptionKey="SECRET_DK_02" serviceAuth=SECRET_SA_03 myAuth: SECRET_MA_04 TenantKey=SECRET_PTK_05 ServiceAuth='SECRET_PSA_06'`
	red := RedactDiagnosticText(txt)
	for _, m := range []string{"SECRET_TK_01", "SECRET_DK_02", "SECRET_SA_03", "SECRET_MA_04", "SECRET_PTK_05", "SECRET_PSA_06"} {
		if strings.Contains(red, m) {
			t.Fatalf("P1-07 (R7): textual KV redaction leaked %q in: %s", m, red)
		}
	}
	if !strings.Contains(red, "level=info") || !strings.Contains(red, "pid=42") {
		t.Fatalf("P1-07 (R7): harmless KV fields altered: %s", red)
	}
}

func TestR7_P1_04_OversizedOutboundFrameReturnsErrPreDispatch(t *testing.T) {
	c := &Client{
		initialized: true,
		maxLineLen:  2048,
		pending:     make(map[string]*pendingRPC),
		streams:     make(map[string]*streamSeqState),
		writeCh:     make(chan *outboundWrite, 1),
		writeStop:   make(chan struct{}),
		spec:        SpawnSpec{WriteTimeout: time.Second},
	}
	bigPrompt := strings.Repeat("x", 2200)
	_, err := c.TurnStart(context.Background(), TurnStartParams{
		SessionID: "s1",
		StreamID:  "st1",
		TurnID:    "t1",
		Input:     []InputItem{{Type: "text", Text: bigPrompt}},
	})
	if !errors.Is(err, ErrPreDispatch) || !errors.Is(err, ErrProtocolViolation) {
		t.Fatalf("P1-04 (R7): oversized outbound frame MUST return ErrPreDispatch + ErrProtocolViolation, got %v", err)
	}
}

// timeUpContext is a deadline that is over when the test closes up.
type timeUpContext struct {
	context.Context
	up chan struct{}
}

func (c timeUpContext) Done() <-chan struct{} { return c.up }

func (c timeUpContext) Err() error {
	select {
	case <-c.up:
		return context.DeadlineExceeded
	default:
		return nil
	}
}

func TestR8_P1_04_BlockedWriterPreWriteExpirationReturnsErrPreDispatch(t *testing.T) {
	// 1. Pre-write expiration while queued behind a blocked earlier write MUST return ErrPreDispatch
	// and write ZERO bytes of the expired frame to the pipe!
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatalf("os.Pipe: %v", err)
	}
	defer r.Close()
	defer w.Close()

	c := &Client{
		initialized: true,
		initResult:  InitializeResult{Capabilities: map[string]int{}},
		maxLineLen:  16 * 1024 * 1024,
		stdinFile:   w,
		pending:     make(map[string]*pendingRPC),
		streams:     make(map[string]*streamSeqState),
		writeCh:     make(chan *outboundWrite, 4),
		writeStop:   make(chan struct{}),
		spec:        SpawnSpec{WriteTimeout: 5 * time.Second},
	}
	go c.writeLoop()
	defer c.closeStdin()

	// Fill the OS pipe buffer with a single large blocker write so writeLoop blocks inside stdinFile.Write.
	blockerPayload := append(bytes.Repeat([]byte("B"), 2*1024*1024), '\n')
	blocker := &outboundWrite{data: blockerPayload, done: make(chan error, 1)}
	c.writeCh <- blocker

	// Wait until writeLoop has picked up the blocker and started writing (started=true).
	deadline := time.Now().Add(2 * time.Second)
	for {
		blocker.mu.Lock()
		started := blocker.started
		blocker.mu.Unlock()
		if started {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("blocker write did not start in time")
		}
		time.Sleep(5 * time.Millisecond)
	}

	// Now enqueue TurnStart with a short timeout; it enters writeCh (capacity 4) and expires BEFORE
	// writeLoop can ever dequeue it!
	shortCtx, cancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
	defer cancel()
	_, callErr := c.TurnStart(shortCtx, TurnStartParams{
		SessionID: "sess-r8-p104",
		StreamID:  "stream-r8-p104",
		TurnID:    "turn-r8-p104",
		Input:     []InputItem{{Type: "text", Text: "UNIQUE_UNSENT_MARKER_R8"}},
	})
	if !errors.Is(callErr, ErrPreDispatch) {
		t.Fatalf("P1-04 (R8): queued pre-write expiration MUST wrap ErrPreDispatch, got: %v", callErr)
	}
	if !errors.Is(callErr, context.DeadlineExceeded) {
		t.Fatalf("P1-04 (R8): expected context.DeadlineExceeded alongside ErrPreDispatch, got: %v", callErr)
	}

	// Drain pipe after closing write side and prove ZERO bytes of turn.start ever entered the pipe!
	var drained bytes.Buffer
	drainDone := make(chan struct{})
	go func() {
		_, _ = io.Copy(&drained, r)
		close(drainDone)
	}()
	// Wait for blocker write to finish once reader drains, then close stdin.
	select {
	case <-blocker.done:
	case <-time.After(3 * time.Second):
		t.Fatal("blocker write did not unblock after pipe drain")
	}
	c.closeStdin()
	<-drainDone

	if bytes.Contains(drained.Bytes(), []byte("turn.start")) || bytes.Contains(drained.Bytes(), []byte("UNIQUE_UNSENT_MARKER_R8")) {
		t.Fatalf("P1-04 (R8): expired pre-write turn.start leaked into pipe!")
	}

	// 2. Conversely, when a write HAS already started on a blocked pipe and times out, it MUST NOT
	// return ErrPreDispatch (ambiguity must be strictly preserved).
	r2, w2, err := os.Pipe()
	if err != nil {
		t.Fatalf("os.Pipe 2: %v", err)
	}
	defer r2.Close()
	defer w2.Close()

	c2 := &Client{
		initialized:     true,
		initResult:      InitializeResult{Capabilities: map[string]int{}},
		maxLineLen:      16 * 1024 * 1024,
		stdinFile:       w2,
		pending:         make(map[string]*pendingRPC),
		expiredIDs:      make(map[string]struct{}),
		timedOutCreates: make(map[string]string),
		streams:         make(map[string]*streamSeqState),
		writeCh:         make(chan *outboundWrite, 4),
		writeStop:       make(chan struct{}),
		spec:            SpawnSpec{WriteTimeout: 5 * time.Second},
	}
	go c2.writeLoop()
	defer c2.closeStdin()

	// Send an oversized TurnStart directly into an un-read pipe so stdinFile.Write starts and blocks mid-write.
	// Its time is up when the first byte is in the pipe: encoding 2 MiB can take longer than any short timeout.
	bigText := strings.Repeat("Z", 2*1024*1024)
	midCtx := timeUpContext{context.Background(), make(chan struct{})}
	midDone := make(chan error, 1)
	go func() {
		_, err := c2.TurnStart(midCtx, TurnStartParams{
			SessionID: "sess-r8-mid",
			StreamID:  "stream-r8-mid",
			TurnID:    "turn-r8-mid",
			Input:     []InputItem{{Type: "text", Text: bigText}},
		})
		midDone <- err
	}()
	_ = r2.SetReadDeadline(time.Now().Add(20 * time.Second))
	if _, err := r2.Read(make([]byte, 1)); err != nil {
		t.Fatalf("P1-04 (R8): the write never started: %v", err)
	}
	close(midCtx.up)
	midErr := <-midDone
	if midErr == nil {
		t.Fatal("P1-04 (R8): expected mid-write timeout error")
	}
	if errors.Is(midErr, ErrPreDispatch) {
		t.Fatalf("P1-04 (R8): started/in-flight write timeout MUST NOT return ErrPreDispatch, got: %v", midErr)
	}
}

func TestR8_P1_06_PrefixedTextualDiagnosticRedaction(t *testing.T) {
	cases := []struct {
		name   string
		input  string
		secret string
		keep   string
	}{
		{"colon-prefix-apiKey", "prefix: apiKey=SYNTH_R8_01", "SYNTH_R8_01", "prefix:"},
		{"stderr-prefix-accessToken", "stderr: accessToken=SYNTH_R8_02", "SYNTH_R8_02", "stderr:"},
		{"multi-word-prefix-clientSecret", "runner failed: clientSecret=SYNTH_R8_03", "SYNTH_R8_03", "runner failed:"},
		{"nested-colons-camelCase", "proxy stderr: auth error: tenantKey: SYNTH_R8_04", "SYNTH_R8_04", "proxy stderr:"},
		{"quoted-after-prefix", `diag: decryptionKey="SYNTH_R8_05" serviceAuth='SYNTH_R8_06'`, "SYNTH_R8_05", "diag:"},
		{"quoted-second-after-prefix", `diag: decryptionKey="SYNTH_R8_05" serviceAuth='SYNTH_R8_06'`, "SYNTH_R8_06", "diag:"},
		{"myAuth-colon-after-prefix", "err: myAuth: SYNTH_R8_07 extra=ok", "SYNTH_R8_07", "extra=ok"},
		{"camelCase-mid-token", "warn: customAuthHeader=SYNTH_R8_08", "SYNTH_R8_08", "warn:"},
		{"snake-after-prefix", "stderr: tenant_key=SYNTH_R8_09", "SYNTH_R8_09", "stderr:"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			red := RedactDiagnosticText(tc.input)
			if strings.Contains(red, tc.secret) {
				t.Fatalf("P1-06 (R8): prefixed textual diagnostic leaked %q in %q", tc.secret, red)
			}
			if !strings.Contains(red, tc.keep) {
				t.Fatalf("P1-06 (R8): expected non-sensitive %q preserved in %q", tc.keep, red)
			}
		})
	}
}

func TestR9_P1_01_P2_01_SupervisorStopClientIdentityAndRegisterOrAdopt(t *testing.T) {
	ctx := context.Background()
	spawnReal := func() *Client {
		c, err := Spawn(ctx, helperSpawnSpec(t, "normal", nil, nil))
		if err != nil {
			t.Fatalf("Spawn: %v", err)
		}
		t.Cleanup(func() { _ = c.Close(context.Background()) })
		if _, err := c.Initialize(ctx); err != nil {
			t.Fatalf("Initialize: %v", err)
		}
		return c
	}

	sup := NewSupervisor()
	c1 := spawnReal()
	c2 := spawnReal()

	// 1. RegisterOrAdopt returns (winner, registeredNew=true) when newly registered,
	// and (existing, registeredNew=false) when adopting an existing live client!
	w1, regNew1 := sup.RegisterOrAdopt("agent:shared", c1)
	if w1 != c1 || !regNew1 {
		t.Fatalf("P2-01 (R9): expected (c1, registeredNew=true), got (%p, %v)", w1, regNew1)
	}
	w2, regNew2 := sup.RegisterOrAdopt("agent:shared", c2)
	if w2 != c1 || regNew2 {
		t.Fatalf("P2-01 (R9): expected adopted (c1, registeredNew=false), got (%p, %v)", w2, regNew2)
	}
	if !c2.IsClosed() {
		t.Fatal("P2-01 (R9): losing duplicate client c2 should be closed by RegisterOrAdopt")
	}

	// 2. Identity-checked StopClient MUST NOT remove or close a newer replacement client registered under the same key!
	cOld := spawnReal()
	cNew := spawnReal()
	sup.Register("session:s1", cOld)
	sup.Register("session:s1", cNew)
	if err := sup.StopClient(ctx, "session:s1", cOld); err != nil {
		t.Fatalf("StopClient(cOld): %v", err)
	}
	got, ok := sup.Get("session:s1")
	if !ok || got != cNew || cNew.IsClosed() {
		t.Fatalf("P1-01 (R9): StopClient(cOld) clobbered replacement client cNew! got=%p ok=%v closed=%v", got, ok, cNew.IsClosed())
	}
	// Stopping the matching identity cNew cleanly removes and closes it.
	if err := sup.StopClient(ctx, "session:s1", cNew); err != nil {
		t.Fatalf("StopClient(cNew): %v", err)
	}
	if _, ok := sup.Get("session:s1"); ok {
		t.Fatal("P1-01 (R9): expected session:s1 removed after StopClient(cNew)")
	}
	if !cNew.IsClosed() {
		t.Fatal("P1-01 (R9): expected cNew closed after StopClient(cNew)")
	}
}
