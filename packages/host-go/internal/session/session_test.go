package session

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/catalog"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/httpapi"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

// TestSessionProxyHelperProcess runs a stateful fake NDJSON Proxy v2.3 subprocess
// exercising interactive approvals, turn.steer, session.fork, sidechat, usage, quota,
// spoofed cross-session notifications, replayed approvals, and unexpected process crash.
func TestSessionProxyHelperProcess(t *testing.T) {
	if os.Getenv("GIAN_TEST_SESSION_PROXY") != "1" {
		return
	}
	r := proxy.NewNDJSONReader(os.Stdin, proxy.MaxNDJSONLineBytes)
	w := proxy.NewNDJSONWriter(os.Stdout, proxy.MaxNDJSONLineBytes)

	var writeMu sync.Mutex
	reply := func(id string, res any) {
		writeMu.Lock()
		defer writeMu.Unlock()
		_ = w.WriteFrame(map[string]any{"jsonrpc": "2.0", "id": id, "result": res})
	}
	notify := func(method string, params any) {
		writeMu.Lock()
		defer writeMu.Unlock()
		_ = w.WriteFrame(map[string]any{"jsonrpc": "2.0", "method": method, "params": params})
	}

	disabledCaps := map[string]bool{}
	for _, c := range strings.Split(os.Getenv("GIAN_TEST_PROXY_DISABLE_CAPS"), ",") {
		c = strings.TrimSpace(c)
		if c != "" {
			disabledCaps[c] = true
		}
	}

	var seqMu sync.Mutex
	streamSeq := map[string]int{}
	nextSeq := func(streamID string) int {
		seqMu.Lock()
		defer seqMu.Unlock()
		streamSeq[streamID]++
		return streamSeq[streamID]
	}
	notifyTurn := func(method, sessionID, streamID, turnID string, data map[string]any) {
		s := nextSeq(streamID)
		notify(method, map[string]any{
			"eventId":      fmt.Sprintf("ev-%s-%d", streamID, s),
			"sessionId":    sessionID,
			"streamId":     streamID,
			"turnId":       turnID,
			"sourceTurnId": turnID,
			"sequence":     s,
			"emittedAt":    time.Now().UTC().Format(time.RFC3339Nano),
			"data":         data,
		})
	}

	type activeTurn struct {
		sessionID      string
		streamID       string
		turnID         string
		holdAfterSteer bool
		missSteer      bool
	}
	activeBySession := map[string]*activeTurn{}
	generations := map[string]int{}
	streamLog := os.Getenv("GIAN_TEST_STREAM_LOG")
	trace := func(method, sessionID, streamID, turnID string) {
		if streamLog == "" {
			return
		}
		f, err := os.OpenFile(streamLog, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
		if err != nil {
			t.Fatal(err)
		}
		fmt.Fprintln(f, method, sessionID, streamID, turnID)
		_ = f.Close()
	}

	for {
		line, err := r.ReadLine()
		if err != nil {
			os.Exit(0)
		}
		if len(line) == 0 {
			continue
		}
		var req struct {
			ID     string          `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
		}
		if err := json.Unmarshal(line, &req); err != nil {
			continue
		}

		now := time.Now().UTC().Format(time.RFC3339)
		switch req.Method {
		case "initialize":
			caps := map[string]int{}
			for _, c := range proxy.AllCapabilities {
				if !disabledCaps[c] {
					caps[c] = 1
				}
			}
			scope := proxy.ProcessScopeShared
			if os.Getenv("GIAN_TEST_PROXY_SCOPE") == "session" {
				scope = proxy.ProcessScopeSession
			}
			pluginID := os.Getenv("GIAN_TEST_PROXY_PLUGIN_ID")
			if pluginID == "" {
				pluginID = "codex"
			}
			reply(req.ID, proxy.InitializeResult{
				Protocol:     proxy.InitializeProtocolRes{Name: proxy.ProtocolName, Version: "2.3"},
				Plugin:       proxy.InitializePluginRes{ID: pluginID, Name: "Fake " + pluginID, Version: "1.0.0"},
				Process:      proxy.InitializeProcessRes{Scope: scope},
				Capabilities: caps,
			})

		case "catalog.list":
			reply(req.ID, proxy.CatalogResult{
				CatalogRevision: "cat-1",
				Input:           []proxy.InputDesc{{Type: "text"}},
				ConfigOptions: []proxy.ConfigOption{
					{
						ID:           "model",
						DisplayName:  "Model",
						Binding:      "turn",
						Role:         "model",
						Control:      "select",
						DefaultValue: "gpt-5",
						Choices: []proxy.ConfigChoice{
							{Value: "gpt-5", DisplayName: "GPT-5", Description: "Default model"},
							{Value: "gpt-5-mini", DisplayName: "GPT-5 Mini", Description: "Fast model"},
						},
					},
				},
				SlashCommands: []proxy.SlashCommand{{Name: "/plan", Description: "Plan"}},
			})

		case "catalog.resolve":
			var p proxy.CatalogResolveParams
			_ = json.Unmarshal(req.Params, &p)
			if (p.SessionID == "") != (p.StreamID == "") {
				writeMu.Lock()
				_ = w.WriteFrame(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"error":   map[string]any{"code": -32602, "message": "sessionId and streamId must both be present or omitted."},
				})
				writeMu.Unlock()
				continue
			}
			if recPath := os.Getenv("GIAN_TEST_PROXY_RECORD_CATALOG_RESOLVE"); recPath != "" {
				b, _ := json.Marshal(map[string]any{
					"pid":             os.Getpid(),
					"catalogRevision": p.CatalogRevision,
					"sessionId":       p.SessionID,
					"streamId":        p.StreamID,
					"turnConfig":      p.TurnConfig,
				})
				if f, fErr := os.OpenFile(recPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600); fErr == nil {
					_, _ = f.Write(append(b, '\n'))
					_ = f.Close()
				}
			}
			if os.Getenv("GIAN_TEST_STALE_CATALOG") == "1" && generations[p.SessionID] == 1 {
				writeMu.Lock()
				_ = w.WriteFrame(map[string]any{"jsonrpc": "2.0", "id": req.ID, "error": map[string]any{"code": -32000, "message": "CLI exited", "data": map[string]any{"domainCode": "SESSION_STALE"}}})
				writeMu.Unlock()
				continue
			}
			switch os.Getenv("GIAN_TEST_CATALOG_RESOLVE") {
			case "no_answer":
				continue
			case "error":
				writeMu.Lock()
				_ = w.WriteFrame(map[string]any{"jsonrpc": "2.0", "id": req.ID, "error": map[string]any{"code": -32000, "message": "no list", "data": map[string]any{"domainCode": "RUNTIME_ERROR"}}})
				writeMu.Unlock()
				continue
			}
			rev := p.CatalogRevision
			if rev == "" {
				rev = "cat-1"
			}
			reply(req.ID, proxy.CatalogResolveResult{
				CatalogResult: proxy.CatalogResult{
					CatalogRevision: rev,
					Input:           []proxy.InputDesc{{Type: "text"}},
					ConfigOptions:   testModelList(p.TurnConfig["model"], []proxy.ConfigOption{}),
					SlashCommands:   []proxy.SlashCommand{},
				},
				ResolvedDefaults: proxy.ResolvedDefaults{
					SessionConfig: proxy.ConfigMap{},
					TurnConfig:    proxy.ConfigMap{},
				},
			})

		case "session.create":
			var p proxy.SessionCreateParams
			_ = json.Unmarshal(req.Params, &p)
			if rejectID := os.Getenv("GIAN_TEST_REJECT_NATIVE_SESSION"); rejectID != "" && p.NativeSession != nil && p.NativeSession.ID == rejectID {
				writeMu.Lock()
				_ = w.WriteFrame(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"error": map[string]any{
						"code":    -32000,
						"message": "no rollout found for thread id " + p.NativeSession.ID,
						"data": map[string]any{
							"domainCode": string(proxy.DomainNativeSessionNotFound),
							"retryable":  false,
						},
					},
				})
				writeMu.Unlock()
				continue
			}
			if recPath := os.Getenv("GIAN_TEST_PROXY_RECORD_HOST_SERVICES"); recPath != "" {
				b, _ := json.Marshal(map[string]any{"method": "session.create", "sessionId": p.SessionID, "hostServices": p.HostServices})
				if f, fErr := os.OpenFile(recPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600); fErr == nil {
					_, _ = f.Write(append(b, '\n'))
					_ = f.Close()
				}
			}
			reqID := req.ID
			nativePrefix := os.Getenv("GIAN_TEST_NATIVE_PREFIX")
			if nativePrefix == "" {
				nativePrefix = "native-"
			}
			generations[p.SessionID]++
			streamID := "stream-" + p.SessionID
			if generations[p.SessionID] > 1 {
				streamID += fmt.Sprintf("-%d", generations[p.SessionID])
			}
			respondSessCreate := func() {
				native := "-"
				if p.NativeSession != nil {
					native = p.NativeSession.ID
				}
				trace("create", p.SessionID, streamID, native)
				early := os.Getenv("GIAN_TEST_EARLY_UPDATE")
				if early == "resume" && p.NativeSession != nil {
					early = "before"
				}
				update := func() {
					notify("session.updated", map[string]any{
						"eventId": "early", "sessionId": p.SessionID, "streamId": streamID,
						"sequence": nextSeq(streamID), "emittedAt": now,
						"data": map[string]any{"state": "idle", "turnConfigOptions": []any{}, "turnConfigRevision": "early"},
					})
				}
				if early == "before" {
					update()
				}
				nativeRef := &proxy.NativeSessionRef{ID: nativePrefix + p.SessionID}
				if os.Getenv("GIAN_TEST_LAZY_NATIVE") == "1" {
					nativeRef = p.NativeSession
				}
				reply(reqID, proxy.SessionResult{
					Session: proxy.WireSession{
						ID:            p.SessionID,
						NativeSession: nativeRef,
						StreamID:      streamID,
						State:         "idle",
						SessionConfig: proxy.ConfigMap{},
						CreatedAt:     now,
						UpdatedAt:     now,
					},
				})
				if early == "after" {
					update()
				}
			}
			if gate := os.Getenv("GIAN_TEST_SESS_CREATE_GATE"); gate != "" && strings.Contains(p.SessionID, "delay") {
				if entered := os.Getenv("GIAN_TEST_SESS_CREATE_ENTERED"); entered != "" {
					_ = os.WriteFile(entered, []byte(p.SessionID), 0o600)
				}
				go func() {
					deadline := time.Now().Add(5 * time.Second)
					for time.Now().Before(deadline) {
						if _, err := os.Stat(gate); err == nil {
							break
						}
						time.Sleep(10 * time.Millisecond)
					}
					respondSessCreate()
				}()
			} else {
				respondSessCreate()
			}

		case "session.close":
			var p proxy.SessionCloseParams
			_ = json.Unmarshal(req.Params, &p)
			trace("close", p.SessionID, p.StreamID, "-")
			if cur := activeBySession[p.SessionID]; cur != nil && cur.streamID == p.StreamID {
				delete(activeBySession, p.SessionID)
			}
			if delayStr := os.Getenv("GIAN_TEST_SESS_CLOSE_DELAY_MS"); delayStr != "" {
				if ms, pErr := strconv.Atoi(delayStr); pErr == nil && ms > 0 {
					time.Sleep(time.Duration(ms) * time.Millisecond)
				}
			}
			reply(req.ID, proxy.OKResult{OK: true})

		case "session.fork":
			var p proxy.SessionForkParams
			_ = json.Unmarshal(req.Params, &p)
			if recPath := os.Getenv("GIAN_TEST_PROXY_RECORD_HOST_SERVICES"); recPath != "" {
				b, _ := json.Marshal(map[string]any{"method": "session.fork", "sessionId": p.SessionID, "hostServices": p.HostServices})
				if f, fErr := os.OpenFile(recPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600); fErr == nil {
					_, _ = f.Write(append(b, '\n'))
					_ = f.Close()
				}
			}
			reqID := req.ID
			respondFork := func() {
				reply(reqID, proxy.SessionForkResult{
					Session: proxy.WireSession{
						ID:            p.SessionID,
						NativeSession: &proxy.NativeSessionRef{ID: "native-fork-" + p.SessionID},
						StreamID:      "stream-" + p.SessionID,
						State:         "idle",
						SessionConfig: proxy.ConfigMap{},
						CreatedAt:     now,
						UpdatedAt:     now,
					},
					Origin: proxy.ForkOrigin{
						Kind:         "fork",
						SessionID:    p.SourceSessionID,
						TurnID:       p.Anchor.TurnID,
						SourceTurnID: p.Anchor.SourceTurnID,
					},
				})
			}
			if gate := os.Getenv("GIAN_TEST_FORK_GATE"); gate != "" && strings.Contains(p.SessionID, "delay") {
				if entered := os.Getenv("GIAN_TEST_FORK_ENTERED"); entered != "" {
					_ = os.WriteFile(entered, []byte(p.SessionID), 0o600)
				}
				go func() {
					deadline := time.Now().Add(5 * time.Second)
					for time.Now().Before(deadline) {
						if _, err := os.Stat(gate); err == nil {
							break
						}
						time.Sleep(10 * time.Millisecond)
					}
					respondFork()
				}()
			} else {
				respondFork()
			}

		case "sidechat.create":
			var p proxy.SidechatCreateParams
			_ = json.Unmarshal(req.Params, &p)
			reqID := req.ID
			respondCreate := func() {
				reply(reqID, proxy.SidechatResult{
					Sidechat: proxy.SidechatSnapshot{
						ID:              p.SidechatID,
						ParentSessionID: p.ParentSessionID,
						StreamID:        "sc-stream-" + p.SidechatID,
						ResumeRef:       proxy.SidechatResumeRef{ID: "secret-resume-token-" + p.SidechatID},
						State:           "idle",
						Anchor: &proxy.SidechatAnchorWire{
							Type:         "turn",
							TurnID:       "provider-anchor-turn",
							SourceTurnID: "provider-anchor-turn",
						},
					},
				})
			}
			if gate := os.Getenv("GIAN_TEST_SIDECHAT_CREATE_GATE"); gate != "" && strings.Contains(p.SidechatID, "delay") {
				if entered := os.Getenv("GIAN_TEST_SIDECHAT_CREATE_ENTERED"); entered != "" {
					_ = os.WriteFile(entered, []byte(p.SidechatID), 0o600)
				}
				go func() {
					deadline := time.Now().Add(5 * time.Second)
					for time.Now().Before(deadline) {
						if _, err := os.Stat(gate); err == nil {
							break
						}
						time.Sleep(10 * time.Millisecond)
					}
					respondCreate()
				}()
			} else {
				respondCreate()
			}

		case "session.replay":
			if os.Getenv("GIAN_TEST_REPLAY_UNSUPPORTED") == "1" {
				writeMu.Lock()
				_ = w.WriteFrame(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"error": map[string]any{
						"code":    -32000,
						"message": "History replay: Not available in a Kimi conversation that uses Gian tools.",
						"data": map[string]any{
							"domainCode": string(proxy.DomainCapabilityNotSupported),
							"retryable":  false,
						},
					},
				})
				writeMu.Unlock()
				continue
			}
			var p proxy.SessionReplayParams
			_ = json.Unmarshal(req.Params, &p)
			bigText := strings.Repeat("REPLAY_ARTIFACT_LINE_", 1000) // >21 KiB -> triggers Event Storage v3 artifact chunking!
			nextCur := "cursor-page-2"
			reply(req.ID, proxy.SessionReplayResult{
				ReplayStreamID: "rstream-" + p.SessionID,
				NextCursor:     &nextCur,
				Events: []proxy.ReplayEvent{
					{
						Method:         "turn.started",
						EventID:        "rev-1",
						SessionID:      p.SessionID,
						ReplayStreamID: "rstream-" + p.SessionID,
						Sequence:       1,
						SourceTurnID:   "replay-turn-1",
						EmittedAt:      now,
						Data:           json.RawMessage(`{}`),
					},
					{
						Method:         "step.updated",
						EventID:        "rev-2",
						SessionID:      p.SessionID,
						ReplayStreamID: "rstream-" + p.SessionID,
						Sequence:       2,
						SourceTurnID:   "replay-turn-1",
						EmittedAt:      now,
						Data:           json.RawMessage(`{"stepId":"s1","index":1,"status":"running"}`),
					},
					{
						Method:         "content.delta",
						EventID:        "rev-3",
						SessionID:      p.SessionID,
						ReplayStreamID: "rstream-" + p.SessionID,
						Sequence:       3,
						SourceTurnID:   "replay-turn-1",
						EmittedAt:      now,
						Data:           json.RawMessage(fmt.Sprintf(`{"contentId":"rc1","kind":"text","delta":%q}`, bigText)),
					},
					{
						Method:         "turn.completed",
						EventID:        "rev-4",
						SessionID:      p.SessionID,
						ReplayStreamID: "rstream-" + p.SessionID,
						Sequence:       4,
						SourceTurnID:   "replay-turn-1",
						EmittedAt:      now,
						Data:           json.RawMessage(`{"stopReason":"completed"}`),
					},
				},
			})

		case "customization.list":
			var p proxy.CustomizationListParams
			_ = json.Unmarshal(req.Params, &p)
			reply(req.ID, proxy.CustomizationListResult{
				Kind:         p.Kind,
				Status:       "ok",
				Completeness: "complete",
				ObservedAt:   now,
				Items: []proxy.CustomizationItem{
					{
						ID:    "ci1_0123456789abcdef0123456789abcdef",
						Kind:  p.Kind,
						Name:  "Sample " + p.Kind,
						Scope: proxy.CustomizationScope{Level: "user"},
					},
				},
			})

		case "sidechat.resume":
			var p proxy.SidechatResumeParams
			_ = json.Unmarshal(req.Params, &p)
			streamID := "sc-stream-resumed-" + p.SidechatID
			if os.Getenv("GIAN_TEST_SAME_STREAM_RESUME") == "1" {
				streamID = "sc-stream-" + p.SidechatID
			}
			reqID := req.ID
			respondResume := func() {
				reply(reqID, proxy.SidechatResult{
					Sidechat: proxy.SidechatSnapshot{
						ID:              p.SidechatID,
						ParentSessionID: p.ParentSessionID,
						StreamID:        streamID,
						ResumeRef:       p.ResumeRef,
						State:           "idle",
					},
				})
			}
			if gate := os.Getenv("GIAN_TEST_SIDECHAT_RESUME_GATE"); gate != "" && strings.Contains(p.SidechatID, "delay") {
				if entered := os.Getenv("GIAN_TEST_SIDECHAT_RESUME_ENTERED"); entered != "" {
					_ = os.WriteFile(entered, []byte(p.SidechatID), 0o600)
				}
				go func() {
					deadline := time.Now().Add(5 * time.Second)
					for time.Now().Before(deadline) {
						if _, err := os.Stat(gate); err == nil {
							break
						}
						time.Sleep(10 * time.Millisecond)
					}
					respondResume()
				}()
			} else {
				respondResume()
			}

		case "sidechat.close":
			var p proxy.SidechatCloseParams
			_ = json.Unmarshal(req.Params, &p)
			if closeLog := os.Getenv("GIAN_TEST_SIDECHAT_CLOSE_LOG"); closeLog != "" {
				f, err := os.OpenFile(closeLog, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
				if err == nil {
					_, _ = f.WriteString(p.SidechatID + "|" + p.StreamID + "\n")
					_ = f.Close()
				}
			}
			reply(req.ID, proxy.SidechatCloseResult{
				OK:                  true,
				SidechatID:          p.SidechatID,
				ProviderDataDeleted: true,
			})

		case "turn.start":
			var p proxy.TurnStartParams
			_ = json.Unmarshal(req.Params, &p)
			trace("start", p.SessionID, p.StreamID, p.TurnID)
			if code := os.Getenv("GIAN_TEST_STALE_START"); code != "" && (len(p.Input) == 0 || p.Input[0].Text != "hold:before-crash") && (generations[p.SessionID] == 1 || os.Getenv("GIAN_TEST_ALWAYS_STALE") == "1") {
				writeMu.Lock()
				_ = w.WriteFrame(map[string]any{"jsonrpc": "2.0", "id": req.ID, "error": map[string]any{"code": -32000, "message": "Agent is not attached", "data": map[string]any{"domainCode": code, "retryable": false}}})
				writeMu.Unlock()
				continue
			}
			if streamLog != "" && activeBySession[p.SessionID] != nil {
				_ = w.WriteFrame(map[string]any{"jsonrpc": "2.0", "id": req.ID, "error": map[string]any{
					"code": -32000, "message": "SESSION_BUSY", "data": map[string]any{"domainCode": "SESSION_BUSY"}}})
				continue
			}
			if len(p.Input) > 0 && !beforeTurnAccepted(p.Input[0].Text, func(code int, msg string) {
				writeMu.Lock()
				defer writeMu.Unlock()
				_ = w.WriteFrame(map[string]any{"jsonrpc": "2.0", "id": req.ID, "error": map[string]any{
					"code": code, "message": msg, "data": map[string]any{"domainCode": string(proxy.DomainConfigValueInvalid), "retryable": false}}})
			}) {
				continue
			}
			preAckGap := len(p.Input) > 0 && p.Input[0].Text == "hold:gap-before-ack"
			if !preAckGap {
				reply(req.ID, proxy.TurnAcceptedResult{Accepted: true, TurnID: p.TurnID})
			}
			activeBySession[p.SessionID] = &activeTurn{sessionID: p.SessionID, streamID: p.StreamID, turnID: p.TurnID}

			text := ""
			if len(p.Input) > 0 {
				text = p.Input[0].Text
			}
			if preAckGap || text == "hold:sequence-gap" {
				nextSeq(p.StreamID)
			}
			notifyTurn("turn.started", p.SessionID, p.StreamID, p.TurnID, map[string]any{})

			switch {
			case strings.HasPrefix(text, "crash:"):
				os.Exit(1)

			case text == "hold:through-steer":
				// Let the caller inspect the acknowledged delivery before completion drains the queue.
				activeBySession[p.SessionID].holdAfterSteer = true

			case text == "hold:steer-misses-turn":
				// Simulate a turn that finishes right as turn.steer arrives, rejecting steer with TURN_NOT_FOUND.
				activeBySession[p.SessionID].missSteer = true

			case strings.HasPrefix(text, "hold:"):
				// Hold turn open until interrupted, steered, or spoofed.

			case text == "ask-owner":
				notifyTurn("interaction.requested", p.SessionID, p.StreamID, p.TurnID, map[string]any{
					"interactionId": "ask-1", "title": "Which file?",
					"presentation": map[string]any{"kind": "question"},
					"inputs":       []map[string]any{{"id": "file", "label": "File", "type": "text", "required": true}},
					"actions":      []map[string]any{{"id": "submit", "label": "Submit", "style": "primary"}},
				})

			case text == "claude-permission":
				preview, _ := json.Marshal(map[string]string{"command": testApprovalCommand})
				notifyTurn("interaction.requested", p.SessionID, p.StreamID, p.TurnID, map[string]any{
					"interactionId": "bash-1", "title": "Bash requires approval",
					"presentation": map[string]any{"kind": "permission", "tone": "warning"},
					"inputs":       []any{},
					"context":      map[string]any{"subject": map[string]any{"toolName": "Bash", "inputPreview": string(preview)}},
					"actions": []map[string]any{
						{"id": "allow_once", "label": "Allow once", "style": "primary"},
						{"id": "reject_once", "label": "Decline", "style": "danger"},
					},
				})

			case strings.HasPrefix(text, "approval:"):
				interID := "inter-" + strings.TrimPrefix(text, "approval:")
				notifyTurn("interaction.requested", p.SessionID, p.StreamID, p.TurnID, map[string]any{
					"interactionId": interID,
					"title":         "Run command",
					"description":   "Execute verification command",
					"presentation":  map[string]any{"kind": "approval", "tone": "warning"},
					"inputs":        []any{},
					"context":       map[string]any{"category": "command", "command": "echo ok"},
					"actions": []map[string]any{
						{"id": "allow", "label": "Allow once", "style": "primary"},
						{"id": "deny", "label": "Decline", "style": "danger"},
					},
				})

			default:
				notifyTurn("content.delta", p.SessionID, p.StreamID, p.TurnID, map[string]any{
					"contentId": "msg-1", "kind": "text", "delta": "Reply: " + text,
				})
				notifyTurn("usage.updated", p.SessionID, p.StreamID, p.TurnID, map[string]any{
					"conversation": map[string]any{
						"mode":         "delta",
						"inputTokens":  120,
						"outputTokens": 45,
						"totalTokens":  165,
					},
					"context": nil,
				})
				notifyTurn("turn.completed", p.SessionID, p.StreamID, p.TurnID, map[string]any{
					"stopReason": "completed",
				})
				delete(activeBySession, p.SessionID)
			}

		case "turn.steer":
			var p proxy.TurnSteerParams
			_ = json.Unmarshal(req.Params, &p)
			if reliabilitySteer(p, req.ID, reply, func(code proxy.DomainCode) {
				writeMu.Lock()
				defer writeMu.Unlock()
				_ = w.WriteFrame(map[string]any{"jsonrpc": "2.0", "id": req.ID, "error": map[string]any{"code": proxy.RPCDomainError, "message": "Stand-in agent rejected the input.", "data": map[string]any{"domainCode": code}}})
			}, func() {
				if cur := activeBySession[p.SessionID]; cur != nil {
					notifyTurn("turn.completed", cur.sessionID, cur.streamID, cur.turnID, map[string]any{"stopReason": "completed"})
					delete(activeBySession, p.SessionID)
				}
			}) {
				continue
			}
			if cur := activeBySession[p.SessionID]; cur != nil && cur.missSteer {
				notifyTurn("turn.completed", cur.sessionID, cur.streamID, cur.turnID, map[string]any{
					"stopReason": "completed",
				})
				delete(activeBySession, p.SessionID)
				writeMu.Lock()
				_ = w.WriteFrame(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"error": map[string]any{
						"code":    proxy.RPCDomainError,
						"message": "Turn is no longer active.",
						"data":    map[string]any{"domainCode": string(proxy.DomainTurnNotFound)},
					},
				})
				writeMu.Unlock()
				continue
			}
			reply(req.ID, proxy.TurnAcceptedResult{Accepted: true, TurnID: p.TurnID})
			if cur := activeBySession[p.SessionID]; cur != nil {
				notifyTurn("content.delta", cur.sessionID, cur.streamID, cur.turnID, map[string]any{
					"contentId": "steer-1", "kind": "text", "delta": "steered",
				})
				if cur.holdAfterSteer {
					continue
				}
				notifyTurn("turn.completed", cur.sessionID, cur.streamID, cur.turnID, map[string]any{
					"stopReason": "completed",
				})
				delete(activeBySession, p.SessionID)
			}

		case "turn.interrupt":
			var p proxy.TurnInterruptParams
			_ = json.Unmarshal(req.Params, &p)
			trace("interrupt", p.SessionID, p.StreamID, p.TurnID)
			reply(req.ID, proxy.TurnAcceptedResult{Accepted: true, TurnID: p.TurnID})
			if cur := activeBySession[p.SessionID]; cur != nil && cur.streamID == p.StreamID && cur.turnID == p.TurnID {
				notifyTurn("turn.completed", cur.sessionID, cur.streamID, cur.turnID, map[string]any{
					"stopReason": "interrupted",
				})
				delete(activeBySession, p.SessionID)
			}

		case "interaction.respond":
			var p proxy.InteractionRespondParams
			_ = json.Unmarshal(req.Params, &p)
			if p.InteractionID == "ask-1" && (p.ActionID != "submit" || p.Values["file"] != "guide.txt") {
				os.Exit(2)
			}
			if rejFile := os.Getenv("GIAN_TEST_REJECT_INTERACTION_FILE"); rejFile != "" {
				if _, statErr := os.Stat(rejFile); statErr == nil {
					_ = os.Remove(rejFile)
					code := proxy.DomainCode(os.Getenv("GIAN_TEST_REJECT_INTERACTION_CODE"))
					if code == "" {
						code = proxy.DomainConflict
					}
					writeMu.Lock()
					_ = w.WriteFrame(map[string]any{
						"jsonrpc": "2.0",
						"id":      req.ID,
						"error": map[string]any{
							"code":    -32000,
							"message": "definitive test rejection",
							"data":    map[string]any{"domainCode": string(code)},
						},
					})
					writeMu.Unlock()
					continue
				}
			}
			// For P0-04 ambiguous delivery test: first attempt on "inter-ambig" delays past caller deadline!
			if p.InteractionID == "inter-ambig" && os.Getenv("GIAN_TEST_AMBIG_FILE") != "" {
				logPath := os.Getenv("GIAN_TEST_AMBIG_FILE")
				existing, _ := os.ReadFile(logPath)
				_ = os.WriteFile(logPath, append(existing, []byte(p.ResponseID+"\n")...), 0o600)
				if len(existing) == 0 {
					// First attempt: hang slightly longer than caller's short timeout, then drop response!
					time.Sleep(150 * time.Millisecond)
					continue
				}
			}
			reply(req.ID, proxy.InteractionRespondResult{Accepted: true, InteractionID: p.InteractionID, ResponseID: p.ResponseID})
			if cur := activeBySession[p.SessionID]; cur != nil {
				notifyTurn("interaction.resolved", cur.sessionID, cur.streamID, cur.turnID, map[string]any{
					"interactionId": p.InteractionID, "outcome": "submitted", "actionId": p.ActionID,
				})
				notifyTurn("turn.completed", cur.sessionID, cur.streamID, cur.turnID, map[string]any{
					"stopReason": "completed",
				})
				delete(activeBySession, p.SessionID)
			}

		case "account.quota.read":
			resetAt := time.Now().Add(2 * time.Hour).UnixMilli()
			used := 0.35
			dur := int64(300)
			reply(req.ID, proxy.AccountQuotaReadResult{
				Status: "ok",
				Windows: []proxy.QuotaWindow{
					{ID: "5h", Label: "5-hour window", UsedRatio: &used, ResetAt: &resetAt, WindowDurationMinutes: &dur},
				},
				Balances: []proxy.QuotaBalance{},
			})

		default:
			reply(req.ID, proxy.OKResult{OK: true})
		}
	}
}

var NewTestSessionEnv = newTestSessionEnv
var FinishTestTurn = (*Manager).finishTurnTransaction

func newTestSessionEnv(t *testing.T, disableCaps string) (*Manager, *sqlite.DB, *bus.Bus, *ws.Hub, string) {
	t.Helper()
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "gian.db")})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	b := bus.New()
	hub := ws.NewHub(ws.HubOptions{})
	sup := proxy.NewSupervisor()
	catMgr := catalog.NewManager(catalog.ManagerOptions{DataDir: dataDir})

	spawner := func(_ context.Context, sess storage.Session, workspacePath string) (proxy.SpawnSpec, error) {
		extra := map[string]string{"GIAN_TEST_SESSION_PROXY": "1"}
		if disableCaps != "" {
			extra["GIAN_TEST_PROXY_DISABLE_CAPS"] = disableCaps
		}
		return proxy.SpawnSpec{
			Command: os.Args[0],
			Args:    []string{"-test.run=^TestSessionProxyHelperProcess$"},
			WorkDir: workspacePath,
			EnvOptions: proxy.ProxyEnvOptions{
				PluginID:       sess.Executor,
				ExtraOverrides: extra,
			},
		}, nil
	}

	mgr, err := NewManager(ctx, ManagerOptions{
		DB:           db,
		Bus:          b,
		WSHub:        hub,
		Supervisor:   sup,
		Catalog:      catMgr,
		ProxySpawner: spawner,
		DataDir:      dataDir,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })
	mgr.RegisterWSCommands(hub)
	return mgr, db, b, hub, dataDir
}

func strPtr(s string) *string { return &s }

func waitUntil(t *testing.T, timeout time.Duration, cond func() bool, msg string) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("timed out waiting: %s", msg)
}

func buildTestTarGz(t *testing.T, files map[string][]byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gw)
	for name, content := range files {
		hdr := &tar.Header{
			Name: name,
			Mode: 0o755,
			Size: int64(len(content)),
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatalf("tar header: %v", err)
		}
		if _, err := tw.Write(content); err != nil {
			t.Fatalf("tar write: %v", err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatalf("tar close: %v", err)
	}
	if err := gw.Close(); err != nil {
		t.Fatalf("gzip close: %v", err)
	}
	return buf.Bytes()
}

// ---- P0-02 Regression: Runtime install rejects caller-supplied URL/checksum & resolves strictly from signed Catalog ----

func TestP0_02_RuntimeInstallRejectsUntrustedCallerAndUsesSignedCatalog(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "gian.db")})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()

	// Build a valid runtime tar.gz with Manifest v4 + entry + PNG logo.
	logoPNG := []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0}
	manifest := map[string]any{
		"manifestVersion":  4,
		"id":               "codex",
		"name":             "Codex Proxy",
		"version":          "1.2.3",
		"protocolVersion":  "2.3",
		"runtimeVersion":   "1.2.3",
		"entry":            "bin/codex-proxy",
		"minHostVersion":   "0.8.0",
		"branding":         map[string]any{"logo": map[string]any{"light": "assets/logo.png"}},
		"verifiedVersions": []string{"1.2.3"},
		"capabilities":     []string{"session.create"},
		"description":      "Verified codex proxy",
	}
	manifestBytes, _ := json.Marshal(manifest)
	tarBytes := buildTestTarGz(t, map[string][]byte{
		"manifest.json":   manifestBytes,
		"bin/codex-proxy": []byte("#!/bin/sh\necho ok\n"),
		"assets/logo.png": logoPNG,
	})
	tarSHA := catalog.ComputeSHA256Hex(tarBytes)

	// Sign a real Ed25519 catalog bundle pointing to an approved GitHub release URL.
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	const keyID = "test-catalog-key-1"
	plat := catalog.CurrentPlatform()
	downloadURL := fmt.Sprintf("https://github.com/RichToyo/Gian-Proxies/releases/download/codex-v1.2.3/codex-%s.tar.gz", plat)

	catalogIndex := catalog.CatalogIndexV1{
		SchemaVersion: 1,
		SourceID:      catalog.OfficialSourceID,
		Sequence:      10,
		IssuedAt:      time.Now().UTC().Format(time.RFC3339),
		Plugins: []catalog.CompiledCatalogEntryV1{
			{
				PluginID:    "codex",
				DisplayName: "Codex",
				Summary:     "Codex Proxy",
				Logos:       map[string]string{"light": "assets/codex.png"},
				Stable: catalog.CatalogChannelEntry{
					PluginVersion: "1.2.3",
					ProtocolRange: ">=2.2.0 <3.0.0",
					ProcessScope:  "shared",
					Runtime:       &catalog.RuntimeRequirement{Kind: "external", ID: "codex", DisplayName: "Codex CLI", VerifiedVersions: []string{"1.2.3"}},
					Artifacts: map[catalog.PlatformID]catalog.DownloadAsset{
						plat: {
							URL:       downloadURL,
							SHA256:    tarSHA,
							Size:      int64(len(tarBytes)),
							Format:    "tar.gz",
							EntryPath: "bin/codex-proxy",
						},
					},
					Combination: &catalog.CertifiedRuntimeCombination{
						GenerationID: "gen-codex-1.2.3",
						Certificate: catalog.ManagedRuntimeCertificate{
							ID:     "cert-codex-1.2.3",
							SHA256: catalog.ComputeSHA256Hex([]byte("cert")),
						},
						Runtime: &catalog.ManagedRuntimeDistribution{
							Kind:      "native-binary",
							RuntimeID: "codex",
							Version:   "1.2.3",
							Asset: &catalog.DownloadAsset{
								URL:    downloadURL,
								SHA256: tarSHA,
								Size:   int64(len(tarBytes)),
							},
							Format:            "tar.gz",
							EntryRelativePath: "bin/codex-proxy",
						},
						Companions: []catalog.RuntimeCompanion{},
					},
				},
			},
		},
	}
	manifestObj := map[string]any{
		"schemaVersion": 4, "id": "codex", "displayName": "Codex", "pluginVersion": "1.2.3",
		"protocol": map[string]any{"name": "gian.proxy", "range": ">=2.2.0 <3.0.0"},
		"process":  map[string]any{"scope": "session"},
		"entry":    "proxy.mjs",
		"branding": map[string]any{"logo": map[string]any{"light": map[string]any{"path": "assets/codex.png", "mediaType": "image/png", "sha256": catalog.ComputeSHA256Hex(logoPNG)}}},
		"runtime":  map[string]any{"kind": "external", "id": "codex", "displayName": "Codex CLI", "verifiedVersions": []string{"1.2.3"}},
	}
	pluginManifestBytes, _ := json.Marshal(manifestObj)
	pluginTar := buildTestTarGz(t, map[string][]byte{
		"manifest.json":    pluginManifestBytes,
		"proxy.mjs":        []byte("console.log('ok');\n"),
		"assets/codex.png": logoPNG,
	})
	pluginSHA := catalog.ComputeSHA256Hex(pluginTar)
	pluginURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.2.3/codex-plugin.tar.gz"
	catalogIndex.Plugins[0].Stable.PluginVersion = "1.2.3"
	catalogIndex.Plugins[0].Stable.ProtocolRange = ">=2.2.0 <3.0.0"
	catalogIndex.Plugins[0].Stable.ProcessScope = "session"
	catalogIndex.Plugins[0].Stable.Runtime = &catalog.RuntimeRequirement{Kind: "external", ID: "codex", DisplayName: "Codex CLI", VerifiedVersions: []string{"1.2.3"}}
	catalogIndex.Plugins[0].Stable.Manifest = &catalog.DownloadAsset{URL: "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.2.3/manifest.json", SHA256: catalog.ComputeSHA256Hex(pluginManifestBytes), Size: int64(len(pluginManifestBytes))}
	catalogIndex.Plugins[0].Stable.Artifacts = map[catalog.PlatformID]catalog.DownloadAsset{
		catalog.CurrentPlatform(): {URL: pluginURL, SHA256: pluginSHA, Size: int64(len(pluginTar))},
	}

	indexBytes, _ := json.Marshal(catalogIndex)
	assetsManifest := catalog.CatalogAssetManifestV1{
		SchemaVersion: 1,
		Files: []catalog.CatalogAssetEntry{
			{Path: "catalog-v1.json", SHA256: catalog.ComputeSHA256Hex(indexBytes), Size: int64(len(indexBytes))},
			{Path: "assets/codex.png", SHA256: catalog.ComputeSHA256Hex(logoPNG), Size: int64(len(logoPNG))},
		},
	}
	assetsManifestBytes, _ := json.Marshal(assetsManifest)
	sigEnv := catalog.CatalogSignatureEnvelopeV1{
		SchemaVersion: 1,
		Algorithm:     "Ed25519",
		KeyID:         keyID,
		SignedAsset:   catalog.OfficialSignedAssetName,
		Signature:     base64.StdEncoding.EncodeToString(ed25519.Sign(priv, assetsManifestBytes)),
	}
	sigBytes, _ := json.Marshal(sigEnv)

	verifier := catalog.NewVerifier(catalog.WithTrustedKeys(map[string]ed25519.PublicKey{keyID: pub}))
	catMgr := catalog.NewManager(catalog.ManagerOptions{
		DataDir:  dataDir,
		Verifier: verifier,
		Fetcher: func(_ context.Context, rawURL string, _ int64) ([]byte, error) {
			switch rawURL {
			case downloadURL:
				return tarBytes, nil
			case pluginURL:
				return pluginTar, nil
			default:
				return nil, fmt.Errorf("unexpected download URL: %s", rawURL)
			}
		},
		SelfTestGate:  func(_ context.Context, _ string, _ *catalog.ManifestV4) (string, error) { return "2.2", nil },
		BootstrapGate: func(_ context.Context, _ string, _ string) (string, error) { return "2.2", nil },
		InstallPlanGate: func(_ context.Context, _ string, p proxy.RuntimeInstallPlanParams) (proxy.RuntimeInstallPlanResult, error) {
			return proxy.RuntimeInstallPlanResult{
				InstallerVersion: 1, RuntimeID: p.RuntimeID, Version: p.Version, ArtifactSHA256: p.ArtifactSHA256,
				Operation: proxy.RuntimeInstallOperation{
					Kind:              "managed",
					Directory:         fmt.Sprintf("%s/%s/%s", p.RuntimeID, p.Version, p.ArtifactSHA256),
					Format:            p.Distribution.Format,
					EntryRelativePath: p.Distribution.EntryRelativePath,
				},
			}, nil
		},
	})
	if _, err := catMgr.VerifyAndApplyCatalog(sigBytes, assetsManifestBytes, map[string][]byte{
		"catalog-v1.json":  indexBytes,
		"assets/codex.png": logoPNG,
	}); err != nil {
		t.Fatalf("VerifyAndApplyCatalog: %v", err)
	}
	if _, err := catMgr.InstallPluginFromCatalog(ctx, "codex", catalog.CurrentPlatform()); err != nil {
		t.Fatalf("InstallPluginFromCatalog: %v", err)
	}

	mgr, err := NewManager(ctx, ManagerOptions{DB: db, Catalog: catMgr, DataDir: dataDir})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer mgr.Close(ctx)

	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)

	// 1. Caller attempts to supply untrusted artifactUrl / artifactSha256 / format / entryRelativePath -> MUST be rejected (400)!
	evilBody := `{"artifactUrl":"https://evil.example/malware.tar.gz","artifactSha256":"` + tarSHA + `","format":"tar.gz","entryRelativePath":"bin/codex-proxy"}`
	req := httptest.NewRequest("POST", "/api/proxies/codex/runtime/install", strings.NewReader(evilBody))
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 rejecting caller-supplied install coordinates, got %d: %s", rec.Code, rec.Body.String())
	}

	// 2. Clean request with no untrusted coordinates resolves EXCLUSIVELY from verified signed Catalog -> 200 OK!
	reqOK := httptest.NewRequest("POST", "/api/proxies/codex/runtime/install", strings.NewReader(`{}`))
	recOK := httptest.NewRecorder()
	mux.ServeHTTP(recOK, reqOK)
	if recOK.Code != http.StatusOK {
		t.Fatalf("expected 200 installing from signed catalog, got %d: %s", recOK.Code, recOK.Body.String())
	}
	var genResp map[string]any
	if err := json.Unmarshal(recOK.Body.Bytes(), &genResp); err != nil || genResp["generation"] == nil {
		t.Fatalf("P1-10: expected {generation} response shape, got %s", recOK.Body.String())
	}
	st, err := catMgr.ActiveRuntime("codex")
	if err != nil || st.Version != "1.2.3" {
		t.Fatalf("expected active runtime 1.2.3, got st=%+v err=%v", st, err)
	}
}

// ---- P0-03 Regression: Cross-session notification probe isolation & transactional completion ----

func TestP0_03_CrossSessionNotificationProbeIsolation(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsDir := t.TempDir()
	wsRow, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "probe-ws", Path: wsDir})
	if err != nil {
		t.Fatalf("create workspace: %v", err)
	}

	sessA, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex", Name: strPtr("Session A")})
	if err != nil {
		t.Fatalf("create session A: %v", err)
	}
	sessB, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex", Name: strPtr("Session B")})
	if err != nil {
		t.Fatalf("create session B: %v", err)
	}

	recA, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sessA.ID, Text: "hold:A", Busy: "fail"})
	if err != nil || recA.State != "started" {
		t.Fatalf("start turn A: rec=%+v err=%v", recA, err)
	}
	recB, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sessB.ID, Text: "hold:B", Busy: "fail"})
	if err != nil || recB.State != "started" {
		t.Fatalf("start turn B: rec=%+v err=%v", recB, err)
	}

	lsA := mgr.getLiveSession(sessA.ID)
	lsB := mgr.getLiveSession(sessB.ID)
	if lsA == nil || lsB == nil {
		t.Fatalf("expected both live sessions attached")
	}

	// Codex SQLite probe: emit terminal notification claiming (session=A, stream=A, turn=tB)!
	mgr.handleProxyNotification(&proxy.Notification{
		Client:    lsA.client,
		Method:    proxy.NotifyTurnCompleted,
		SessionID: sessA.ID,
		StreamID:  lsA.streamID,
		TurnID:    recB.TurnID, // Mismatched turn ID belonging to Session B!
		Sequence:  99,
		EmittedAt: time.Now().UTC().Format(time.RFC3339),
		Data:      proxy.TurnCompletedData{StopReason: "completed"},
	})

	// Also emit mismatched stream generation for Session A with correct turnID!
	mgr.handleProxyNotification(&proxy.Notification{
		Client:    lsA.client,
		Method:    proxy.NotifyTurnCompleted,
		SessionID: sessA.ID,
		StreamID:  "stale-stream-gen",
		TurnID:    recA.TurnID,
		Sequence:  100,
		EmittedAt: time.Now().UTC().Format(time.RFC3339),
		Data:      proxy.TurnCompletedData{StopReason: "completed"},
	})

	// Verify NEITHER Session A nor Session B was mutated, and BOTH turns remain running in SQLite!
	gotA, _ := mgr.GetSession(ctx, sessA.ID)
	gotB, _ := mgr.GetSession(ctx, sessB.ID)
	if gotA.Status != "running" || gotB.Status != "running" {
		t.Fatalf("cross-session notification corrupted sessions: A=%q B=%q", gotA.Status, gotB.Status)
	}
	var turnAStatus, turnBStatus string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM turns WHERE id = ?`, recA.TurnID).Scan(&turnAStatus)
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM turns WHERE id = ?`, recB.TurnID).Scan(&turnBStatus)
	if turnAStatus != "running" || turnBStatus != "running" {
		t.Fatalf("cross-session notification corrupted turns: tA=%q tB=%q", turnAStatus, turnBStatus)
	}

	// Cleanly stop both sessions.
	if _, err := mgr.StopSession(ctx, sessA.ID, nil); err != nil {
		t.Fatalf("stop A: %v", err)
	}
	if _, err := mgr.StopSession(ctx, sessB.ID, nil); err != nil {
		t.Fatalf("stop B: %v", err)
	}
	waitUntil(t, 3*time.Second, func() bool {
		a, _ := mgr.GetSession(ctx, sessA.ID)
		b, _ := mgr.GetSession(ctx, sessB.ID)
		return a.Status != "running" && b.Status != "running"
	}, "sessions stopped cleanly")
}

// ---- P0-04 Regression: Approval replay never resets resolved rev 2 & expected_inbox validated ----

func TestP0_04_ApprovalReplayAndExpectedInboxOccurrenceIsolation(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsDir := t.TempDir()
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "appr-ws", Path: wsDir})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex", Name: strPtr("Approval Test")})
	if err != nil {
		t.Fatalf("create session: %v", err)
	}

	rec, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess.ID, Text: "approval:p004", Busy: "fail"})
	if err != nil || rec.State != "started" {
		t.Fatalf("send approval turn: rec=%+v err=%v", rec, err)
	}

	waitUntil(t, 3*time.Second, func() bool {
		items, _ := mgr.ListInteractions(ctx, sess.ID, true)
		return len(items) == 1
	}, "pending interaction recorded")

	items, _ := mgr.ListInteractions(ctx, sess.ID, true)
	inter := items[0]
	if inter.ID != "inter-p004" || inter.Revision != 1 || inter.Status != "pending" {
		t.Fatalf("unexpected initial interaction: %+v", inter)
	}

	// 1. Stale expected_inbox (wrong generation) MUST be rejected!
	_, err = mgr.RespondInteraction(ctx, RespondInteractionInput{
		SessionID:     sess.ID,
		InteractionID: inter.ID,
		Decision:      "allow_once",
		ExpectedInbox: &ws.AttentionInboxRef{ID: "approval:" + inter.ID, Generation: 999},
	})
	if !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict for stale expected_inbox, got %v", err)
	}

	// 2. Valid expected_inbox resolves interaction rev 1 -> rev 2.
	rev1 := 1
	resolved, err := mgr.RespondInteraction(ctx, RespondInteractionInput{
		SessionID:                   sess.ID,
		InteractionID:               inter.ID,
		Decision:                    "allow_once",
		ExpectedInteractionRevision: &rev1,
		ExpectedInbox:               &ws.AttentionInboxRef{ID: "approval:" + inter.ID, Generation: 1},
		ResolvedBy:                  "web",
	})
	if err != nil {
		t.Fatalf("RespondInteraction valid: %v", err)
	}
	if resolved.Status != "resolved" || resolved.Revision != 2 {
		t.Fatalf("expected resolved rev 2, got status=%q rev=%d", resolved.Status, resolved.Revision)
	}

	// 3. Replay probe: replay interaction.requested with exact same ID -> MUST NOT reset resolved rev 2!
	ls := mgr.getLiveSession(sess.ID)
	mgr.handleInteractionRequested(ctx, sess, &proxy.Notification{
		Client:    ls.client,
		Method:    proxy.NotifyInteractionRequested,
		SessionID: sess.ID,
		StreamID:  ls.streamID,
		TurnID:    rec.TurnID,
		Sequence:  500,
		EmittedAt: time.Now().UTC().Format(time.RFC3339),
	}, proxy.InteractionRequestedData{
		InteractionID: inter.ID,
		Title:         "Replayed command",
		Description:   "Replay attempt",
		Presentation:  proxy.InteractionPresentation{Kind: "approval"},
		Inputs:        []proxy.InteractionInput{},
		Actions:       []proxy.InteractionAction{{ID: "allow", Label: "Allow"}},
	}, ls.kindReg)

	afterReplay, err := mgr.GetInteraction(ctx, inter.ID)
	if err != nil {
		t.Fatalf("GetInteraction after replay: %v", err)
	}
	if afterReplay.Status != "resolved" || afterReplay.Revision != 2 {
		t.Fatalf("replay probe reset resolved approval! got status=%q rev=%d", afterReplay.Status, afterReplay.Revision)
	}
}

// ---- P0-05 & P1-18 Regression: Private SideChat resume_ref_id never exposed & parent verified & fail-closed ----

func TestP0_05_SidechatPrivateResumeRefNeverExposedAndParentVerified(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, hub, _ := newTestSessionEnv(t, "")
	wsDir := t.TempDir()
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "sc-ws", Path: wsDir})

	parentA, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex", Name: strPtr("Parent A")})
	if err != nil {
		t.Fatalf("create parent A: %v", err)
	}
	parentB, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex", Name: strPtr("Parent B")})
	if err != nil {
		t.Fatalf("create parent B: %v", err)
	}

	// Connect a WS client to capture broadcasts & narrow operation:result.
	wsSrv := httptest.NewServer(hub)
	defer wsSrv.Close()
	wsURL := "ws" + strings.TrimPrefix(wsSrv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer conn.Close()

	// Authenticate WS connection first per M1 ws.Hub protocol.
	if err := conn.WriteJSON(map[string]any{"type": "auth", "token": "dev-token"}); err != nil {
		t.Fatalf("ws auth write: %v", err)
	}
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	for {
		_, raw, err := conn.ReadMessage()
		if err != nil {
			t.Fatalf("ws auth read: %v", err)
		}
		var frame map[string]any
		_ = json.Unmarshal(raw, &frame)
		if frame["type"] == "auth_ok" {
			break
		}
	}

	// Send sidechat:create over WS.
	if err := conn.WriteJSON(map[string]any{
		"type":              "sidechat:create",
		"request_id":        "req-sc-1",
		"parent_session_id": parentA.ID,
		"sidechat_id":       "sc-secret-test",
	}); err != nil {
		t.Fatalf("ws write: %v", err)
	}

	// Read frames until operation:result, asserting ZERO resume_ref_id leakage anywhere!
	var gotOpResult map[string]any
	var gotCreated map[string]any
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	for gotOpResult == nil {
		_, raw, err := conn.ReadMessage()
		if err != nil {
			t.Fatalf("ws read: %v", err)
		}
		if strings.Contains(string(raw), "resume_ref_id") || strings.Contains(string(raw), "secret-resume-token") {
			t.Fatalf("P0-05 LEAK: private resume_ref_id leaked in WS frame: %s", string(raw))
		}
		var frame map[string]any
		_ = json.Unmarshal(raw, &frame)
		switch frame["type"] {
		case "sidechat:created":
			gotCreated = frame
		case "operation:result":
			gotOpResult = frame
		}
	}
	if gotCreated == nil {
		t.Fatalf("expected sidechat:created broadcast BEFORE operation:result")
	}
	resMap, ok := gotOpResult["result"].(map[string]any)
	if !ok || resMap["sidechat_id"] != "sc-secret-test" || len(resMap) != 1 {
		t.Fatalf("expected narrow operation:result {sidechat_id}, got %#v", gotOpResult["result"])
	}

	// Verify HTTP snapshot also strips resume_ref_id.
	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("GET", "/api/sessions/"+parentA.ID+"/sidechats", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET sidechats status %d: %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "resume_ref_id") || strings.Contains(rec.Body.String(), "secret-resume-token") {
		t.Fatalf("P0-05 LEAK: private resume_ref_id leaked in HTTP snapshot: %s", rec.Body.String())
	}

	// Verify ResumeSidechat rejects mismatched parentSessionID!
	if _, err := mgr.ResumeSidechat(ctx, "sc-secret-test", parentB.ID); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict when resuming sidechat with wrong parent, got %v", err)
	}
	// Verify ResumeSidechat succeeds with true persisted parent!
	resumed, err := mgr.ResumeSidechat(ctx, "sc-secret-test", parentA.ID)
	if err != nil || resumed.ID != "sc-secret-test" {
		t.Fatalf("ResumeSidechat valid parent failed: sc=%+v err=%v", resumed, err)
	}

	// Verify fail-closed when proxy lacks sidechat capability (P1-18).
	mgrNoSC, dbNoSC, _, _, _ := newTestSessionEnv(t, proxy.CapSidechat)
	wsRow2, _ := dbNoSC.Workspaces().Create(ctx, storage.Workspace{Name: "nosc", Path: t.TempDir()})
	sessNoSC, err := mgrNoSC.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow2.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("create session no-sidechat: %v", err)
	}
	if _, err := mgrNoSC.CreateSidechat(ctx, sessNoSC.ID, "sc-fail"); !errors.Is(err, ErrCapabilityUnsupported) {
		t.Fatalf("expected ErrCapabilityUnsupported when sidechat cap disabled, got %v", err)
	}
}

// ---- P0-06 Regression: Atomic active-turn reservation, missing proxy rejection, crash reconciliation ----

func TestP0_06_ConcurrentSendAtomicReservationMissingProxyAndCrashReconcile(t *testing.T) {
	ctx := context.Background()

	// 1. Missing live proxy MUST return ErrProxyNotReady (NEVER "started").
	dataDir := t.TempDir()
	dbNoProxy, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "noproxy.db")})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer dbNoProxy.Close()
	mgrNoProxy, err := NewManager(ctx, ManagerOptions{DB: dbNoProxy, DataDir: dataDir})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	defer mgrNoProxy.Close(ctx)
	wsRow0, _ := dbNoProxy.Workspaces().Create(ctx, storage.Workspace{Name: "np", Path: t.TempDir()})
	sess0, err := mgrNoProxy.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow0.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	if _, err := mgrNoProxy.SendMessage(ctx, SendMessageInput{SessionID: sess0.ID, Text: "hello"}); !errors.Is(err, ErrProxyNotReady) {
		t.Fatalf("expected ErrProxyNotReady when no live proxy attached, got %v", err)
	}

	// 2. Concurrent sends with busy="fail" under -race: EXACTLY 1 starts, all others get ErrSessionBusy!
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "race-ws", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex", Name: strPtr("Race Session")})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	const workers = 8
	var startedCount atomic.Int32
	var busyCount atomic.Int32
	var wg sync.WaitGroup
	startBarrier := make(chan struct{})
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-startBarrier
			rec, err := mgr.SendMessage(ctx, SendMessageInput{
				SessionID: sess.ID,
				Text:      fmt.Sprintf("hold:race-%d", idx),
				Busy:      "fail",
			})
			if err == nil && rec.State == "started" {
				startedCount.Add(1)
			} else if errors.Is(err, ErrSessionBusy) {
				busyCount.Add(1)
			} else {
				t.Errorf("worker %d unexpected result: rec=%+v err=%v", idx, rec, err)
			}
		}(i)
	}
	close(startBarrier)
	wg.Wait()

	if startedCount.Load() != 1 || busyCount.Load() != workers-1 {
		t.Fatalf("expected 1 started + %d busy, got started=%d busy=%d", workers-1, startedCount.Load(), busyCount.Load())
	}
	var runningTurns int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM turns WHERE session_id = ? AND status = 'running'`, sess.ID).Scan(&runningTurns)
	if runningTurns != 1 {
		t.Fatalf("expected exactly 1 running turn in SQLite, got %d", runningTurns)
	}
	_, _ = mgr.StopSession(ctx, sess.ID, nil)
	waitUntil(t, 3*time.Second, func() bool {
		s, _ := mgr.GetSession(ctx, sess.ID)
		return s.Status != "running"
	}, "race turn stopped")

	// 3. Unexpected proxy crash reconciles running turn to `failed` and session to `error`!
	sessCrash, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex", Name: strPtr("Crash Session")})
	if err != nil {
		t.Fatalf("CreateSession crash: %v", err)
	}
	recCrash, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sessCrash.ID, Text: "crash:now", Busy: "fail"})
	if err != nil {
		t.Fatalf("SendMessage crash: %v", err)
	}
	waitUntil(t, 4*time.Second, func() bool {
		var ts string
		_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM turns WHERE id = ?`, recCrash.TurnID).Scan(&ts)
		s, _ := mgr.GetSession(ctx, sessCrash.ID)
		return ts == "failed" && s.Status == "error"
	}, "unexpected proxy exit reconciled turn=failed session=error")
}

// ---- P1-15 & P1-17 Regression: Durable queue CAS, unsupported steer rejection, snake_case fork ----

func TestPAQueuePriorityAndOriginalDelivery(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	ws, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "priority", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &ws.ID, Executor: "codex"})
	if err != nil {
		t.Fatal(err)
	}
	turn, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess.ID, Text: "hold:through-steer"})
	if err != nil {
		t.Fatal(err)
	}
	for _, kind := range []string{"worker.completed", "schedule", "worker.question", "owner", "worker.approval"} {
		d := PADispatch{SessionID: sess.ID, InternalEventKind: kind, OwnerIM: kind == "owner"}
		if _, err = mgr.SendMessage(WithPADispatch(ctx, d), SendMessageInput{SessionID: sess.ID, Text: kind, DeliveryID: kind, Busy: "queue"}); err != nil {
			t.Fatal(err)
		}
	}
	entries, _, err := mgr.ListQueue(ctx, sess.ID)
	if err != nil || len(entries) != 5 {
		t.Fatal(entries, err)
	}
	for i, want := range []string{"owner", "worker.question", "worker.approval", "worker.completed", "schedule"} {
		if entries[i].Text != want {
			t.Fatal(entries)
		}
	}
	if _, _, _, err = mgr.SendQueueNow(ctx, sess.ID, nil); err != nil {
		t.Fatal(err)
	}
	if _, _, err = mgr.ClearQueue(ctx, sess.ID, nil); err != nil {
		t.Fatal(err)
	}
	var n int
	if err = db.Reader().QueryRowContext(ctx, `
		SELECT count(*) FROM tool_deliveries WHERE session_id=? AND (
			(id='owner' AND state='steered' AND turn_id=?) OR
			(id IN ('worker.question','worker.approval','worker.completed','schedule') AND state='stopped')
		)`, sess.ID, turn.TurnID).Scan(&n); err != nil || n != 5 {
		t.Fatalf("expected one original owner delivery steered into %s and four stopped deliveries, matched %d: %v", turn.TurnID, n, err)
	}
}

func TestP1_QueueDurableCASSteerAndFork(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, proxy.CapTurnSteer)
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "q-ws", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex", Name: strPtr("Queue Session")})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	// Start a holding turn.
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess.ID, Text: "hold:q", Busy: "fail"}); err != nil {
		t.Fatalf("start hold: %v", err)
	}

	// Steer MUST fail closed when CapTurnSteer is disabled (P1-15).
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess.ID, Text: "try steer", Busy: "steer"}); !errors.Is(err, ErrCapabilityUnsupported) {
		t.Fatalf("expected ErrCapabilityUnsupported for steer, got %v", err)
	}

	// Queue an entry and verify durable queue revision CAS in SQLite.
	entry, qList, rev, err := mgr.AddQueue(ctx, sess.ID, "queued prompt", nil, nil, nil, "")
	if err != nil || len(qList) != 1 || rev < 1 {
		t.Fatalf("AddQueue: entry=%+v len=%d rev=%d err=%v", entry, len(qList), rev, err)
	}
	badRev := rev + 99
	if _, _, _, err := mgr.UpdateQueue(ctx, sess.ID, entry.ID, "edited", &badRev); !errors.Is(err, ErrRevisionMismatch) {
		t.Fatalf("expected ErrRevisionMismatch on stale queue revision, got %v", err)
	}
	if _, _, rev, err = mgr.UpdateQueue(ctx, sess.ID, entry.ID, "edited prompt", &rev); err != nil {
		t.Fatalf("UpdateQueue valid CAS: %v", err)
	}
	_, _, _ = mgr.ClearQueue(ctx, sess.ID, &rev)
	_, _ = mgr.StopSession(ctx, sess.ID, nil)
	waitUntil(t, 3*time.Second, func() bool {
		s, _ := mgr.GetSession(ctx, sess.ID)
		return s.Status != "running"
	}, "queue session stopped")

	// Complete a normal turn and fork using snake_case `turn_id` (P1-17).
	turnRec, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess.ID, Text: "hello fork", Busy: "fail"})
	if err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	waitUntil(t, 3*time.Second, func() bool {
		s, _ := mgr.GetSession(ctx, sess.ID)
		return s.Status == "done"
	}, "turn completed before fork")

	var forkIn ForkSessionInput
	if err := json.Unmarshal([]byte(fmt.Sprintf(`{"source_session_id":%q,"anchor":{"type":"turn","turn_id":%q}}`, sess.ID, turnRec.TurnID)), &forkIn); err != nil {
		t.Fatalf("unmarshal snake_case fork: %v", err)
	}
	forked, _, err := mgr.ForkSession(ctx, forkIn)
	if err != nil {
		t.Fatalf("ForkSession: %v", err)
	}
	forkEvents, _, err := mgr.Events().ListEvents(ctx, forked.ID, ListEventsOptions{Limit: 100})
	if err != nil || len(forkEvents) == 0 {
		t.Fatalf("expected cloned events on forked session, got len=%d err=%v", len(forkEvents), err)
	}
}

// ---- P1-19 & P2-04 Regression: JSON Pointer artifact escaping, tamper detection, turn-aligned pagination ----

func TestP1_19_P2_04_EventStoreArtifactsAndPagination(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "ev-ws", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	// Create 4 turns with events; turn 1 has colliding dotted vs nested large keys (P2-04).
	largeDot := strings.Repeat("D", EventArtifactThresholdBytes+256)
	largeNested := strings.Repeat("N", EventArtifactThresholdBytes+256)
	for turnNum := 1; turnNum <= 4; turnNum++ {
		turnID := fmt.Sprintf("turn-%d", turnNum)
		_, err := db.Writer().ExecContext(ctx, `
			INSERT INTO turns (id, session_id, turn_number, status, input_json, config_json)
			VALUES (?, ?, ?, 'completed', '{}', '{}')
		`, turnID, sess.ID, turnNum)
		if err != nil {
			t.Fatalf("insert turn %d: %v", turnNum, err)
		}
		payload := map[string]any{"text": fmt.Sprintf("turn %d text", turnNum)}
		if turnNum == 1 {
			payload["a.b"] = largeDot
			payload["a"] = map[string]any{"b": largeNested}
		}
		if _, err := mgr.Events().AppendEvent(ctx, sess.ID, turnID, "", "text", payload); err != nil {
			t.Fatalf("AppendEvent turn %d: %v", turnNum, err)
		}
	}

	// Verify newest-window turn-aligned pagination via HTTP GET /api/sessions/{id}/events?limit=2 (P1-19, P1-21).
	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)

	rec1 := httptest.NewRecorder()
	mux.ServeHTTP(rec1, httptest.NewRequest("GET", "/api/sessions/"+sess.ID+"/events?limit=2", nil))
	if rec1.Code != http.StatusOK {
		t.Fatalf("GET events page 1: %d %s", rec1.Code, rec1.Body.String())
	}
	var page1 EventHistoryPage
	if err := json.Unmarshal(rec1.Body.Bytes(), &page1); err != nil {
		t.Fatalf("decode page 1: %v", err)
	}
	if !page1.HasMore || page1.NextCursor == nil || *page1.NextCursor != 3 || len(page1.Events) != 2 {
		t.Fatalf("unexpected page 1: hasMore=%v nextCursor=%v len=%d", page1.HasMore, page1.NextCursor, len(page1.Events))
	}
	if page1.Events[0].TurnNumber != 3 || page1.Events[1].TurnNumber != 4 {
		t.Fatalf("expected newest turns [3,4], got [%d,%d]", page1.Events[0].TurnNumber, page1.Events[1].TurnNumber)
	}

	// Fetch older page with ?before=3&limit=2 -> turns 1 & 2, verifying dotted vs nested artifact hydration!
	rec2 := httptest.NewRecorder()
	mux.ServeHTTP(rec2, httptest.NewRequest("GET", "/api/sessions/"+sess.ID+"/events?before=3&limit=2", nil))
	if rec2.Code != http.StatusOK {
		t.Fatalf("GET events page 2: %d %s", rec2.Code, rec2.Body.String())
	}
	var page2 EventHistoryPage
	if err := json.Unmarshal(rec2.Body.Bytes(), &page2); err != nil {
		t.Fatalf("decode page 2: %v", err)
	}
	if page2.HasMore || len(page2.Events) != 2 || page2.Events[0].TurnNumber != 1 {
		t.Fatalf("unexpected page 2: %+v", page2)
	}
	ev1Data := page2.Events[0].Data
	if ev1Data["a.b"] != largeDot {
		t.Fatalf("dotted key 'a.b' collided or failed hydration")
	}
	nestedMap, ok := ev1Data["a"].(map[string]any)
	if !ok || nestedMap["b"] != largeNested {
		t.Fatalf("nested key 'a.b' collided or failed hydration")
	}

	// Tamper artifact chunk bytes in SQLite -> hydration MUST fail closed on SHA-256 verification (P1-19)!
	if _, err := db.Writer().ExecContext(ctx, `UPDATE event_artifact_chunks SET data = X'54414D5045524544' WHERE chunk_index = 0`); err != nil {
		t.Fatalf("tamper chunk: %v", err)
	}
	if _, err := mgr.Events().ListEventsPage(ctx, sess.ID, 3, 2); err == nil {
		t.Fatalf("expected SHA-256 verification failure on tampered artifact chunk, got nil")
	}
}

// ---- P1-06 & P1-21 Regression: Agent Home Validation, UserAgentStatus DTO, and Session Attachments ----

func TestP1_06_AgentHomeValidationAndAttachments(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)

	// 1. Invalid custom home (relative path) rejected with 400.
	recBad := httptest.NewRecorder()
	mux.ServeHTTP(recBad, httptest.NewRequest("POST", "/api/agents", strings.NewReader(`{"name":"Bad","plugin_id":"codex","home_mode":"custom","home_path":"relative/dir"}`)))
	if recBad.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for relative custom home, got %d: %s", recBad.Code, recBad.Body.String())
	}

	// 2. Valid managed agent created -> returns UserAgentStatusWire (no raw runtime_json/config_json).
	recGood := httptest.NewRecorder()
	mux.ServeHTTP(recGood, httptest.NewRequest("POST", "/api/agents", strings.NewReader(`{"name":"Good Codex","plugin_id":"codex","home_mode":"managed"}`)))
	if recGood.Code != http.StatusCreated {
		t.Fatalf("expected 201 creating managed agent, got %d: %s", recGood.Code, recGood.Body.String())
	}
	if strings.Contains(recGood.Body.String(), "runtime_json") || strings.Contains(recGood.Body.String(), "config_json") {
		t.Fatalf("agent wire leaked internal columns: %s", recGood.Body.String())
	}

	// 3. Session attachment upload + safe confined download.
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "att-ws", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, _ := mw.CreateFormFile("file", "note.txt")
	_, _ = io.WriteString(fw, "hello attachment")
	_ = mw.Close()

	upReq := httptest.NewRequest("POST", "/api/sessions/"+sess.ID+"/attachments", &body)
	upReq.Header.Set("Content-Type", mw.FormDataContentType())
	upRec := httptest.NewRecorder()
	mux.ServeHTTP(upRec, upReq)
	if upRec.Code != http.StatusCreated {
		t.Fatalf("upload attachment: %d %s", upRec.Code, upRec.Body.String())
	}
	var upResp map[string]any
	_ = json.Unmarshal(upRec.Body.Bytes(), &upResp)
	fname, _ := upResp["name"].(string)
	mimeVal, _ := upResp["mime"].(string)
	if fname == "" || mimeVal == "" || upResp["path"] == nil || upResp["size"] == nil {
		t.Fatalf("P1-17: expected Web UploadedAttachment {path, name, size, mime}, got: %v", upResp)
	}

	getRec := httptest.NewRecorder()
	mux.ServeHTTP(getRec, httptest.NewRequest("GET", "/api/sessions/"+sess.ID+"/attachments/"+fname, nil))
	if getRec.Code != http.StatusOK || getRec.Body.String() != "hello attachment" {
		t.Fatalf("download attachment: %d %q", getRec.Code, getRec.Body.String())
	}
}

// ---- P1-23, P1-24, M1 Seam & Real @gian/shared TypeScript Runtime Guard Validation ----

func TestP1_24_RealSharedTSGuardsThroughHTTPAPIServer(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node binary not available")
	}
	ctx := context.Background()
	mgr, db, b, hub, _ := newTestSessionEnv(t, "")

	// Mount M2 directly onto the REAL M1 httpapi.NewHandler (verifying zero ServeMux pattern panic!).
	srv := httpapi.NewHandler(httpapi.ServerDeps{
		Config: config.Config{
			Host:           "127.0.0.1",
			Port:           8990,
			ReleaseVersion: "0.8.0-test",
			AuthRequired:   false,
		},
		Store:                 db,
		Bus:                   b,
		WSHub:                 hub,
		RegisterSessionRoutes: mgr.RegisterRoutes,
	})
	defer srv.Close()

	// Seed Workspace, Agent, Active + Unfiled + Archived Sessions, Task, Approval, SideChat, Usage, Official Quota.
	wsRow, err := db.Workspaces().Create(ctx, storage.Workspace{Name: "Main Workspace", Path: t.TempDir()})
	if err != nil {
		t.Fatalf("create workspace: %v", err)
	}
	ag, err := db.Agents().Create(ctx, storage.Agent{
		ID:       "agent-codex-1",
		Name:     "Codex Main",
		PluginID: "codex",
		Executor: "codex",
		Enabled:  true,
		HomeMode: "default",
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}

	sessActive, err := mgr.CreateSession(ctx, CreateSessionInput{
		WorkspaceID: &wsRow.ID,
		AgentID:     &ag.ID,
		Executor:    "codex",
		Name:        strPtr("Build M2"),
	})
	if err != nil {
		t.Fatalf("create active session: %v", err)
	}
	sessUnfiled, err := mgr.CreateSession(ctx, CreateSessionInput{
		WorkspaceID: nil, // Unfiled session MUST serialize workspace_id: null!
		Executor:    "codex",
		Name:        strPtr("Unfiled Chat"),
	})
	if err != nil {
		t.Fatalf("create unfiled session: %v", err)
	}
	if _, err := mgr.ArchiveSession(ctx, sessUnfiled.ID, true, sessUnfiled.Revision); err != nil {
		t.Fatalf("archive unfiled session: %v", err)
	}

	// Verify 3-state archived query semantics on real httpapi.Server.
	getJSON := func(path string) []byte {
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, httptest.NewRequest("GET", path, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s failed: %d %s", path, rec.Code, rec.Body.String())
		}
		return rec.Body.Bytes()
	}
	var activeList []map[string]any
	_ = json.Unmarshal(getJSON("/api/sessions"), &activeList)
	var archivedList []map[string]any
	_ = json.Unmarshal(getJSON("/api/sessions?archived=true"), &archivedList)
	var allList []map[string]any
	_ = json.Unmarshal(getJSON("/api/sessions?archived=all"), &allList)
	if len(activeList) != 1 || len(archivedList) != 1 || len(allList) != 2 {
		t.Fatalf("expected 3-state archived counts 1/1/2, got %d/%d/%d", len(activeList), len(archivedList), len(allList))
	}

	// Create Task & SideChat.
	if _, err := mgr.CreateTask(ctx, "Ship M2", strPtr("All P0/P1/P2 fixed")); err != nil {
		t.Fatalf("CreateTask: %v", err)
	}
	scSnap, err := mgr.CreateSidechat(ctx, sessActive.ID, "sc-guard-1")
	if err != nil {
		t.Fatalf("CreateSidechat: %v", err)
	}

	// Run a completed turn (records usage) AND then trigger an approval turn (populates pending + attention!).
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sessActive.ID, Text: "normal turn", Busy: "fail"}); err != nil {
		t.Fatalf("normal turn: %v", err)
	}
	waitUntil(t, 3*time.Second, func() bool {
		s, _ := mgr.GetSession(ctx, sessActive.ID)
		return s.Status == "done"
	}, "normal turn done")

	// Capture Desktop attention + badge bus events when approval arrives.
	var attnMu sync.Mutex
	var lastAttn json.RawMessage
	var lastBadge json.RawMessage
	attnCh, unsubAttn := b.Subscribe("attention", 16)
	defer unsubAttn()
	badgeCh, unsubBadge := b.Subscribe("attention:badge", 16)
	defer unsubBadge()
	stopSub := make(chan struct{})
	defer close(stopSub)
	go func() {
		for {
			select {
			case <-stopSub:
				return
			case ev, ok := <-attnCh:
				if !ok {
					return
				}
				if raw, err := json.Marshal(ev.Payload); err == nil {
					attnMu.Lock()
					lastAttn = raw
					attnMu.Unlock()
				}
			case ev, ok := <-badgeCh:
				if !ok {
					return
				}
				if raw, err := json.Marshal(ev.Payload); err == nil {
					attnMu.Lock()
					lastBadge = raw
					attnMu.Unlock()
				}
			}
		}
	}()

	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sessActive.ID, Text: "approval:guard", Busy: "fail"}); err != nil {
		t.Fatalf("approval turn: %v", err)
	}
	waitUntil(t, 3*time.Second, func() bool {
		attnMu.Lock()
		defer attnMu.Unlock()
		return len(lastAttn) > 0 && len(lastBadge) > 0
	}, "attention and badge emitted")

	// Refresh official quota via real proxy.
	refreshRec := httptest.NewRecorder()
	srv.ServeHTTP(refreshRec, httptest.NewRequest("POST", "/api/agents/"+ag.ID+"/official-quota/refresh", nil))
	if refreshRec.Code != http.StatusOK {
		t.Fatalf("refresh quota failed: %d %s", refreshRec.Code, refreshRec.Body.String())
	}

	// Capture live HTTP wire payloads.
	usageSummaryBytes := getJSON("/api/usage/summary?mode=calendar&period=day")
	menubarSnapBytes := getJSON("/api/menubar/snapshot?mode=calendar&period=day")
	menubarPendingBytes := getJSON("/api/menubar/pending")
	officialQuotaBytes := getJSON("/api/agents/official-quota")
	sessionsBytes := getJSON("/api/sessions?archived=all")
	sidechatBytes, _ := json.Marshal(scSnap)

	stateSync, err := mgr.BuildStateSync(ctx, ws.RunnerInfo{
		Host:         "127.0.0.1:8990",
		Latency:      1,
		StartedAgo:   "0s",
		Agents:       1,
		Disk:         "ok",
		CodexVersion: "1.0.0",
		CCVersion:    "1.0.0",
		WSRoot:       "/tmp",
	})
	if err != nil {
		t.Fatalf("BuildStateSync: %v", err)
	}
	stateSyncBytes, _ := json.Marshal(stateSync)

	// Extract pending item to test POST /api/menubar/navigate (string revision + rejecting non-pending session!).
	var pendingResp MenubarPending
	if err := json.Unmarshal(menubarPendingBytes, &pendingResp); err != nil || len(pendingResp.Pending) == 0 {
		t.Fatalf("expected non-empty menubar pending, got %s", string(menubarPendingBytes))
	}
	navBody, _ := json.Marshal(map[string]any{
		"sessionId": pendingResp.Pending[0].SessionID,
		"revision":  pendingResp.Pending[0].Revision,
	})
	navRec := httptest.NewRecorder()
	srv.ServeHTTP(navRec, httptest.NewRequest("POST", "/api/menubar/navigate", bytes.NewReader(navBody)))
	if navRec.Code != http.StatusOK {
		t.Fatalf("menubar navigate pending failed: %d %s", navRec.Code, navRec.Body.String())
	}
	// Reject non-pending session navigation cleanly without fabricating turn 1 (P1-24).
	badNavBody, _ := json.Marshal(map[string]any{"sessionId": sessUnfiled.ID, "revision": "1"})
	badNavRec := httptest.NewRecorder()
	srv.ServeHTTP(badNavRec, httptest.NewRequest("POST", "/api/menubar/navigate", bytes.NewReader(badNavBody)))
	if badNavRec.Code != http.StatusOK || strings.TrimSpace(badNavRec.Body.String()) != `{"valid":false}` {
		t.Fatalf("expected 200 {\"valid\":false} rejecting non-pending menubar navigate, got %d: %s", badNavRec.Code, badNavRec.Body.String())
	}

	// Test POST /api/usage/clear idempotency & GENERATION_CONFLICT (P1-23).
	clearRec1 := httptest.NewRecorder()
	srv.ServeHTTP(clearRec1, httptest.NewRequest("POST", "/api/usage/clear", strings.NewReader(`{"generation":1,"idempotencyKey":"k-1"}`)))
	if clearRec1.Code != http.StatusOK || strings.TrimSpace(clearRec1.Body.String()) != `{"generation":2}` {
		t.Fatalf("usage clear 1: %d %s", clearRec1.Code, clearRec1.Body.String())
	}
	// Replay same idempotencyKey + same expectedGeneration=1 -> idempotent {"generation":2}.
	clearReplay := httptest.NewRecorder()
	srv.ServeHTTP(clearReplay, httptest.NewRequest("POST", "/api/usage/clear", strings.NewReader(`{"generation":1,"idempotencyKey":"k-1"}`)))
	if clearReplay.Code != http.StatusOK || strings.TrimSpace(clearReplay.Body.String()) != `{"generation":2}` {
		t.Fatalf("usage clear replay: %d %s", clearReplay.Code, clearReplay.Body.String())
	}
	// Stale generation with new key -> 409 GENERATION_CONFLICT.
	clearConflict := httptest.NewRecorder()
	srv.ServeHTTP(clearConflict, httptest.NewRequest("POST", "/api/usage/clear", strings.NewReader(`{"generation":1,"idempotencyKey":"k-2"}`)))
	if clearConflict.Code != http.StatusConflict || !strings.Contains(clearConflict.Body.String(), "GENERATION_CONFLICT") {
		t.Fatalf("expected 409 GENERATION_CONFLICT, got %d %s", clearConflict.Code, clearConflict.Body.String())
	}

	// Validate ALL captured JSON payloads against the REAL @gian/shared TypeScript runtime guards!
	sharedDir, err := filepath.Abs(filepath.Join("..", "..", "..", "shared"))
	if err != nil {
		t.Fatalf("resolve shared dir: %v", err)
	}
	attnMu.Lock()
	attnCopy := append(json.RawMessage(nil), lastAttn...)
	badgeCopy := append(json.RawMessage(nil), lastBadge...)
	attnMu.Unlock()

	bundleBytes, _ := json.Marshal(map[string]json.RawMessage{
		"sessions":        sessionsBytes,
		"sidechat":        sidechatBytes,
		"stateSync":       stateSyncBytes,
		"attention":       attnCopy,
		"badge":           badgeCopy,
		"usageSummary":    usageSummaryBytes,
		"menubarSnapshot": menubarSnapBytes,
		"menubarPending":  menubarPendingBytes,
		"officialQuota":   officialQuotaBytes,
		"navigationReq":   navBody,
		"navigationResp":  navRec.Body.Bytes(),
	})
	payloadFile := filepath.Join(t.TempDir(), "m2-payloads.json")
	if err := os.WriteFile(payloadFile, bundleBytes, 0o600); err != nil {
		t.Fatalf("write payload bundle: %v", err)
	}

	validateScript := fmt.Sprintf(`
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && specifier.endsWith('.js')) {
      try {
        return nextResolve(specifier.slice(0, -3) + '.ts', context);
      } catch {}
    }
    return nextResolve(specifier, context);
  },
});

const rc = await import(pathToFileURL(%q).href);
const attn = await import(pathToFileURL(%q).href);
const mb = await import(pathToFileURL(%q).href);

const d = JSON.parse(readFileSync(%q, 'utf8'));

for (const s of d.sessions) {
  if (!rc.isSession(s)) {
    console.error('isSession FAILED:', JSON.stringify(s, null, 2));
    process.exit(1);
  }
}
if (!rc.isSideChatPublicSnapshot(d.sidechat)) {
  console.error('isSideChatPublicSnapshot FAILED:', JSON.stringify(d.sidechat, null, 2));
  process.exit(1);
}
if (!rc.isStateSyncMessage(d.stateSync)) {
  console.error('isStateSyncMessage FAILED:', JSON.stringify(d.stateSync, null, 2));
  process.exit(1);
}
if (!attn.isAttentionMessage(d.attention)) {
  console.error('isAttentionMessage FAILED:', JSON.stringify(d.attention, null, 2));
  process.exit(1);
}
if (!attn.isAttentionBadgeMessage(d.badge)) {
  console.error('isAttentionBadgeMessage FAILED:', JSON.stringify(d.badge, null, 2));
  process.exit(1);
}
if (!mb.isUsageSummary(d.usageSummary)) {
  console.error('isUsageSummary FAILED:', JSON.stringify(d.usageSummary, null, 2));
  process.exit(1);
}
if (!mb.isMenubarSnapshot(d.menubarSnapshot)) {
  console.error('isMenubarSnapshot FAILED:', JSON.stringify(d.menubarSnapshot, null, 2));
  process.exit(1);
}
if (!mb.isMenubarPending(d.menubarPending)) {
  console.error('isMenubarPending FAILED:', JSON.stringify(d.menubarPending, null, 2));
  process.exit(1);
}
if (!mb.isOfficialQuotaSnapshot(d.officialQuota)) {
  console.error('isOfficialQuotaSnapshot FAILED:', JSON.stringify(d.officialQuota, null, 2));
  process.exit(1);
}
if (!mb.isMenubarNavigation(d.navigationReq)) {
  console.error('isMenubarNavigation FAILED:', JSON.stringify(d.navigationReq, null, 2));
  process.exit(1);
}
if (!d.navigationResp || d.navigationResp.valid !== true || !attn.isAttentionNavigationTarget(d.navigationResp.target)) {
  console.error('navigationResp/isAttentionNavigationTarget FAILED:', JSON.stringify(d.navigationResp, null, 2));
  process.exit(1);
}
if (d.usageSummary.totalTokens !== 165) {
  console.error('P1-18 expected first delta totalTokens===165, got:', d.usageSummary.totalTokens);
  process.exit(1);
}
console.log('ALL 11 @gian/shared TS RUNTIME GUARDS + FIRST-DELTA USAGE PASSED');
`,
		filepath.Join(sharedDir, "src", "runtime-contracts.ts"),
		filepath.Join(sharedDir, "src", "attention.ts"),
		filepath.Join(sharedDir, "src", "menubar.ts"),
		payloadFile,
	)

	cmd := exec.Command("node", "--input-type=module", "-e", validateScript)
	out, runErr := cmd.CombinedOutput()
	if runErr != nil {
		t.Fatalf("@gian/shared TS validator failed: %v\nOutput:\n%s", runErr, string(out))
	}
	t.Logf("TS validator output: %s", strings.TrimSpace(string(out)))
}

// ---- Round 2 Probe Regression Tests (P0-01..P0-03, P1-05, P1-12..P1-18, P2-03) ----

func TestR2_P0_01_SessionFaultOwnershipBypassRejected(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r2-p001", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess.ID, Text: "hold:active", Busy: "fail"}); err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	ls := mgr.getLiveSession(sess.ID)
	if ls == nil {
		t.Fatal("expected live session")
	}

	// Probe 1: Fault with nil client or wrong client pointer -> MUST NOT mutate session!
	mgr.handleSessionFault(proxy.SessionFault{Client: nil, SessionID: sess.ID, StreamID: ls.streamID, Err: errors.New("spoof")})
	mgr.handleSessionFault(proxy.SessionFault{Client: &proxy.Client{}, SessionID: sess.ID, StreamID: ls.streamID, Err: errors.New("spoof-client")})
	// Probe 2: Fault with right client but stale streamID -> MUST NOT mutate session!
	mgr.handleSessionFault(proxy.SessionFault{Client: ls.client, SessionID: sess.ID, StreamID: "stale-stream", Err: errors.New("spoof-stream")})

	after, _ := mgr.GetSession(ctx, sess.ID)
	if after.Status != "running" {
		t.Fatalf("P0-01: unowned/stale session fault mutated active session to %q", after.Status)
	}
	_, _ = mgr.StopSession(ctx, sess.ID, nil)
}

func TestR2_P0_02_ApprovalDetachedAndWrongTurnRejected(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r2-p002", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess.ID, Text: "approval:detach", Busy: "fail"}); err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	waitUntil(t, 3*time.Second, func() bool {
		items, _ := mgr.ListInteractions(ctx, sess.ID, true)
		return len(items) == 1
	}, "approval pending")
	items, _ := mgr.ListInteractions(ctx, sess.ID, true)
	inter := items[0]

	// Probe 1: Wrong active turn on live session -> MUST reject with ErrConflict!
	mgr.liveMu.Lock()
	ls := mgr.live[sess.ID]
	origTurn := ls.activeTurnID
	ls.activeTurnID = "some-other-turn"
	mgr.liveMu.Unlock()
	if _, err := mgr.RespondInteraction(ctx, RespondInteractionInput{SessionID: sess.ID, InteractionID: inter.ID, Decision: "allow_once"}); !errors.Is(err, ErrConflict) {
		t.Fatalf("P0-02: expected ErrConflict on mismatched active turn, got %v", err)
	}
	mgr.liveMu.Lock()
	ls.activeTurnID = origTurn
	mgr.liveMu.Unlock()

	// Probe 2: Detach live session -> MUST fail with ErrProxyNotReady (NEVER resolve without provider delivery!)
	mgr.takeLiveSession(sess.ID)
	if _, err := mgr.RespondInteraction(ctx, RespondInteractionInput{SessionID: sess.ID, InteractionID: inter.ID, Decision: "allow_once"}); !errors.Is(err, ErrProxyNotReady) {
		t.Fatalf("P0-02: expected ErrProxyNotReady when detached, got %v", err)
	}
	got, _ := mgr.GetInteraction(ctx, inter.ID)
	if got.Status != "pending" {
		t.Fatalf("P0-02: detached approval mutated status to %q", got.Status)
	}
}

func TestR2_P0_03_TerminalCancelledContextAndRepeatedTerminalCAS(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r2-p003", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	rec, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess.ID, Text: "hold:term", Busy: "fail"})
	if err != nil {
		t.Fatalf("SendMessage: %v", err)
	}

	// Probe A: Pass an ALREADY-CANCELLED context to finishTurnTransaction -> MUST still commit cleanly via WithoutCancel!
	cancelledCtx, cancel := context.WithCancel(ctx)
	cancel()
	mgr.finishTurnTransaction(cancelledCtx, sess.ID, rec.TurnID, "failed", "other", "simulated failure")

	var turnSt string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM turns WHERE id = ?`, rec.TurnID).Scan(&turnSt)
	sAfterFail, _ := mgr.GetSession(ctx, sess.ID)
	if turnSt != "failed" || sAfterFail.Status != "error" {
		t.Fatalf("P0-03(a): cancelled ctx failed to persist terminal state: turn=%q session=%q", turnSt, sAfterFail.Status)
	}

	// Probe B: Repeated terminal call trying to flip error -> done MUST be a no-op via non-terminal CAS!
	mgr.finishTurnTransaction(ctx, sess.ID, rec.TurnID, "completed", "completed", "")
	sAfterRepeat, _ := mgr.GetSession(ctx, sess.ID)
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM turns WHERE id = ?`, rec.TurnID).Scan(&turnSt)
	if turnSt != "failed" || sAfterRepeat.Status != "error" {
		t.Fatalf("P0-03(b): repeated terminal transition flipped error->done! turn=%q session=%q", turnSt, sAfterRepeat.Status)
	}
}

func TestSessionStatusAndUnreadRevisions(t *testing.T) {
	ctx := context.Background()
	m, db, _, _, _ := newTestSessionEnv(t, "")
	s, err := db.Sessions().Create(ctx, storage.Session{ID: "revision-test", Executor: "codex", Status: "done", Unread: true})
	if err != nil {
		t.Fatal(err)
	}
	done := "completed"
	same, err := m.updateSessionFlag(ctx, s.ID, SessionPatch{Status: &done})
	if err != nil || same.Revision != s.Revision {
		t.Fatalf("duplicate done: %d, %v", same.Revision, err)
	}
	read := false
	running := "running"
	start := make(chan struct{})
	result := make(chan error, 1)
	go func() {
		<-start
		_, err := m.PatchSession(ctx, s.ID, SessionPatch{Unread: &read})
		result <- err
	}()
	close(start)
	_, err = m.updateSessionFlag(ctx, s.ID, SessionPatch{Status: &running})
	if readErr := <-result; readErr != nil || err != nil {
		t.Fatalf("concurrent updates: %v, %v", readErr, err)
	}
	current, err := m.PatchSession(ctx, s.ID, SessionPatch{Unread: &read})
	if err != nil || current.Unread || current.Status != running || current.Revision != s.Revision+2 {
		t.Fatalf("repeated read: unread=%t status=%s revision=%d err=%v", current.Unread, current.Status, current.Revision, err)
	}
	_, err = m.PatchSession(ctx, s.ID, SessionPatch{Unread: &read, ExpectedRevision: &s.Revision})
	if !errors.Is(err, ErrRevisionMismatch) {
		t.Fatalf("stale explicit revision: %v", err)
	}
}

func TestR2_P1_12_PatchSessionInvalidTaskFKNoPartialMutation(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r2-p112", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex", Name: strPtr("Original Name")})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	origRev := sess.Revision
	badTask := strPtr("nonexistent-task-id")
	if _, err := mgr.PatchSession(ctx, sess.ID, SessionPatch{
		Name:   strPtr("Should Not Persist"),
		TaskID: &badTask,
	}); err == nil {
		t.Fatal("P1-12: expected error for invalid task FK")
	}
	after, _ := mgr.GetSession(ctx, sess.ID)
	if after.Name == nil || *after.Name != "Original Name" || after.Revision != origRev {
		t.Fatalf("P1-12: failed patch partially mutated session! name=%v rev=%d (want Original Name, rev %d)", after.Name, after.Revision, origRev)
	}
}

func TestR2_P1_13_ConcurrentSendQueueNowSingleDelivery(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r2-p113", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess.ID, Text: "hold:qrace", Busy: "fail"}); err != nil {
		t.Fatalf("start hold: %v", err)
	}
	_, _, rev, err := mgr.AddQueue(ctx, sess.ID, "single steer item", nil, nil, nil, "")
	if err != nil {
		t.Fatalf("AddQueue: %v", err)
	}

	var okCount atomic.Int32
	var wg sync.WaitGroup
	barrier := make(chan struct{})
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-barrier
			rCopy := rev
			mode, _, _, err := mgr.SendQueueNow(ctx, sess.ID, &rCopy)
			if err == nil && mode == "steered" {
				okCount.Add(1)
			}
		}()
	}
	close(barrier)
	wg.Wait()

	if okCount.Load() != 1 {
		t.Fatalf("P1-13: expected exactly 1 winning SendQueueNow delivery, got %d", okCount.Load())
	}
	var steerCount int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM events WHERE session_id = ? AND type = 'user.steer'`, sess.ID).Scan(&steerCount)
	if steerCount != 1 {
		t.Fatalf("P1-13: expected exactly 1 user.steer event, got %d", steerCount)
	}
}

func TestR2_P1_14_P1_15_P1_16_P1_17_P2_03_EndToEndProbes(t *testing.T) {
	ctx := context.Background()
	mgr, db, b, _, dataDir := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r2-e2e", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex", Name: strPtr("R2 E2E")})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	// Run one completed turn to verify P1-16 TS event projection (`message` with {text, delta:true, itemId})!
	turnRec, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess.ID, Text: "hello world", Busy: "fail"})
	if err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	waitUntil(t, 3*time.Second, func() bool {
		s, _ := mgr.GetSession(ctx, sess.ID)
		return s.Status == "done"
	}, "turn done")

	evs, _, err := mgr.Events().ListEvents(ctx, sess.ID, ListEventsOptions{Limit: 50})
	if err != nil {
		t.Fatalf("ListEvents: %v", err)
	}
	foundMsg := false
	for _, ev := range evs {
		if ev.Type == "message" && ev.Data["text"] == "Reply: hello world" && ev.Data["delta"] == true && ev.Data["itemId"] == "msg-1" {
			foundMsg = true
		}
	}
	if !foundMsg {
		t.Fatalf("P1-16: expected TS-exact 'message' event {text, delta:true, itemId}, got: %+v", evs)
	}

	// P1-16: Session-scoped runtime.error without an active turn MUST NOT be dropped!
	ls := mgr.getLiveSession(sess.ID)
	mgr.handleProxyNotification(&proxy.Notification{
		Client:    ls.client,
		Method:    proxy.NotifyRuntimeError,
		FrameType: proxy.FrameSessionRuntimeError,
		Scope:     proxy.ScopeSession,
		EventID:   "err-turnless-1",
		SessionID: sess.ID,
		StreamID:  ls.streamID,
		Sequence:  900,
		EmittedAt: time.Now().UTC().Format(time.RFC3339),
		Data:      proxy.RuntimeErrorData{DomainCode: proxy.DomainCode("RUNTIME_CRASHED"), Message: "backend crashed", Retryable: true},
	})
	var errEvCount int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM events WHERE session_id = ? AND type = 'state.error'`, sess.ID).Scan(&errEvCount)
	if errEvCount == 0 {
		t.Fatal("P1-16: turnless session-scoped runtime.error was dropped!")
	}

	// P1-14: Fork with mismatched source_turn_id MUST be rejected!
	if _, _, err := mgr.ForkSession(ctx, ForkSessionInput{
		SourceSessionID: sess.ID,
		Anchor:          ForkAnchorInput{Type: "turn", TurnID: turnRec.TurnID, SourceTurnID: "wrong-source-turn"},
	}); !errors.Is(err, ErrInvalidArgument) {
		t.Fatalf("P1-14: expected ErrInvalidArgument for mismatched source_turn_id, got %v", err)
	}

	// P1-15: Live SideChat send + durable snapshot events/user_inputs/anchor!
	sc, err := mgr.CreateSidechat(ctx, sess.ID, "sc-live-send")
	if err != nil {
		t.Fatalf("CreateSidechat: %v", err)
	}
	if sc.Anchor.Type != "turn" {
		t.Fatalf("P1-15: expected persisted turn anchor on SideChat, got %+v", sc.Anchor)
	}
	scRec, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sc.ID, Text: "sidechat question"})
	if err != nil || scRec.State != "started" {
		t.Fatalf("P1-15: live SideChat SendMessage failed: rec=%+v err=%v", scRec, err)
	}
	waitUntil(t, 3*time.Second, func() bool {
		list, _ := mgr.ListSidechats(ctx, sess.ID)
		return len(list) == 1 && len(list[0].Events) > 0 && len(list[0].UserInputs) == 1
	}, "sidechat persisted events and user inputs")

	// P1-17 + P1-05: Non-Git merge rejected (400), raw workspace_path rejected (400), models DTO, symlinked attachments rejected!
	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)

	mergeRec := httptest.NewRecorder()
	mux.ServeHTTP(mergeRec, httptest.NewRequest("POST", "/api/sessions/"+sess.ID+"/merge", nil))
	if mergeRec.Code != http.StatusBadRequest {
		t.Fatalf("P1-17: non-Git session merge MUST return 400, got %d: %s", mergeRec.Code, mergeRec.Body.String())
	}
	ag, _ := db.Agents().Create(ctx, storage.Agent{ID: "ag-cust", Name: "Cust", PluginID: "codex", Executor: "codex", Enabled: true})
	custRec := httptest.NewRecorder()
	mux.ServeHTTP(custRec, httptest.NewRequest("GET", "/api/agents/"+ag.ID+"/customizations?workspace_path=/etc", nil))
	if custRec.Code != http.StatusBadRequest {
		t.Fatalf("P1-17: raw workspace_path MUST be rejected with 400, got %d: %s", custRec.Code, custRec.Body.String())
	}
	modelsRec := httptest.NewRecorder()
	mux.ServeHTTP(modelsRec, httptest.NewRequest("GET", "/api/proxy/codex/models", nil))
	var modelsObj map[string]any
	if err := json.Unmarshal(modelsRec.Body.Bytes(), &modelsObj); err != nil || modelsObj["models"] == nil {
		t.Fatalf("P1-17: /api/proxy/codex/models must return {models:[...]}, got %s", modelsRec.Body.String())
	}
	// Symlinked attachments root rejected (P1-05).
	_ = os.RemoveAll(filepath.Join(dataDir, "attachments"))
	if err := os.Symlink(t.TempDir(), filepath.Join(dataDir, "attachments")); err != nil {
		t.Fatalf("symlink attachments: %v", err)
	}
	attRec := httptest.NewRecorder()
	mux.ServeHTTP(attRec, httptest.NewRequest("POST", "/api/sessions/"+sess.ID+"/attachments?filename=x.txt", strings.NewReader("hi")))
	if attRec.Code != http.StatusBadRequest {
		t.Fatalf("P1-05: symlinked attachments root MUST return 400, got %d: %s", attRec.Code, attRec.Body.String())
	}

	// P2-03: Task pinned_at stays stable across non-pin edits, and queue:updated emits string queue_revision!
	task, err := mgr.CreateTask(ctx, "Pin Task", nil)
	if err != nil {
		t.Fatalf("CreateTask: %v", err)
	}
	pinTrue := true
	pinned, err := mgr.UpdateTask(ctx, task.ID, nil, nil, nil, &pinTrue)
	if err != nil || pinned.PinnedAt == nil {
		t.Fatalf("P2-03: expected non-nil pinned_at after pin: %+v err=%v", pinned, err)
	}
	origPinnedAt := *pinned.PinnedAt
	renamed, err := mgr.UpdateTask(ctx, task.ID, strPtr("Renamed Pin Task"), nil, nil, nil)
	if err != nil || renamed.PinnedAt == nil || *renamed.PinnedAt != origPinnedAt {
		t.Fatalf("P2-03: pinned_at changed on rename: got %v, want %q", renamed.PinnedAt, origPinnedAt)
	}

	qCh, unsubQ := b.Subscribe("queue:updated", 4)
	defer unsubQ()
	_, _, _, _ = mgr.AddQueue(ctx, sess.ID, "wire rev check", nil, nil, nil, "")
	select {
	case ev := <-qCh:
		m, _ := ev.Payload.(map[string]any)
		if _, isStr := m["queue_revision"].(string); !isStr {
			t.Fatalf("P2-03: queue:updated queue_revision must be string, got %T (%v)", m["queue_revision"], m["queue_revision"])
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for queue:updated")
	}
}

// ---- Round 3 Probe Regression Tests (P0-02..P0-04, P1-01..P1-04, P1-09, P1-11..P1-14, P2-02) ----

func TestR3_P0_02_SidechatIDCollisionRejected(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r3-p002", Path: t.TempDir()})
	sessA, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession A: %v", err)
	}
	sessB, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession B: %v", err)
	}
	origStreamB := mgr.getLiveSession(sessB.ID).streamID

	// Attempting to create a SideChat reusing sessB.ID MUST fail with ErrConflict and leave sessB routing untouched!
	if _, err := mgr.CreateSidechat(ctx, sessA.ID, sessB.ID); !errors.Is(err, ErrConflict) {
		t.Fatalf("P0-02: expected ErrConflict on SideChat ID collision with existing session, got %v", err)
	}
	if curStreamB := mgr.getLiveSession(sessB.ID).streamID; curStreamB != origStreamB {
		t.Fatalf("P0-02: existing session B live stream was hijacked! got %q want %q", curStreamB, origStreamB)
	}

	// Concurrent SideChat creation with identical ID MUST admit at most ONE winner!
	var wins atomic.Int32
	var wg sync.WaitGroup
	barrier := make(chan struct{})
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-barrier
			if _, err := mgr.CreateSidechat(ctx, sessA.ID, "race-sc-id"); err == nil {
				wins.Add(1)
			}
		}()
	}
	close(barrier)
	wg.Wait()
	if wins.Load() != 1 {
		t.Fatalf("P0-02: expected exactly 1 winning concurrent SideChat create, got %d", wins.Load())
	}
}

func TestR3_P0_03_GitMergeDropValidatesRevisionBeforeGitInvocation(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsPath := t.TempDir()
	wtPath := t.TempDir()
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r3-p003", Path: wsPath})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	// Link worktree metadata directly in DB.
	_, err = db.Writer().ExecContext(ctx, `UPDATE sessions SET worktree_path = ?, worktree_branch = 'feat-wt' WHERE id = ?`, wtPath, sess.ID)
	if err != nil {
		t.Fatalf("update worktree metadata: %v", err)
	}

	// Install a recording fake `git` binary ahead of PATH to prove ZERO mutating git calls happen on stale revision!
	fakeBinDir := t.TempDir()
	gitLogFile := filepath.Join(fakeBinDir, "git-invocations.log")
	fakeGit := filepath.Join(fakeBinDir, "git")
	script := fmt.Sprintf(`#!/bin/sh
echo "$@" >> %q
case "$*" in
  *"worktree list --porcelain"*)
    echo "worktree %s"
    echo "worktree %s"
    exit 0
    ;;
  *"status --porcelain"*)
    echo " M dirty.txt"
    exit 0
    ;;
  *"rev-parse --is-inside-work-tree"*)
    echo "true"
    exit 0
    ;;
  *"rev-parse --abbrev-ref HEAD"*)
    echo "feat-wt"
    exit 0
    ;;
esac
exit 0
`, gitLogFile, wsPath, wtPath)
	if err := os.WriteFile(fakeGit, []byte(script), 0o755); err != nil {
		t.Fatalf("write fake git: %v", err)
	}
	t.Setenv("PATH", fakeBinDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)

	// 1. Stale revision 99999 on /merge -> MUST return 409 with ZERO git invocations!
	mergeRec := httptest.NewRecorder()
	mux.ServeHTTP(mergeRec, httptest.NewRequest("POST", "/api/sessions/"+sess.ID+"/merge", strings.NewReader(`{"expected_session_revision":99999}`)))
	if mergeRec.Code != http.StatusConflict {
		t.Fatalf("P0-03: stale revision merge MUST return 409, got %d: %s", mergeRec.Code, mergeRec.Body.String())
	}
	// 2. Stale revision 99999 on /drop -> MUST return 409 with ZERO git invocations!
	dropRec := httptest.NewRecorder()
	mux.ServeHTTP(dropRec, httptest.NewRequest("POST", "/api/sessions/"+sess.ID+"/drop", strings.NewReader(`{"expected_session_revision":99999}`)))
	if dropRec.Code != http.StatusConflict {
		t.Fatalf("P0-03: stale revision drop MUST return 409, got %d: %s", dropRec.Code, dropRec.Body.String())
	}
	if rawLog, err := os.ReadFile(gitLogFile); err == nil && len(bytes.TrimSpace(rawLog)) > 0 {
		t.Fatalf("P0-03: git was invoked despite stale revision 99999! Log:\n%s", string(rawLog))
	}

	// 3. Matching revision on dirty worktree /drop without confirm_dirty -> MUST return 409 with ZERO `worktree remove`!
	curSess, _ := mgr.GetSession(ctx, sess.ID)
	dropDirtyRec := httptest.NewRecorder()
	mux.ServeHTTP(dropDirtyRec, httptest.NewRequest("POST", "/api/sessions/"+sess.ID+"/drop", strings.NewReader(fmt.Sprintf(`{"expected_session_revision":%d}`, curSess.Revision))))
	if dropDirtyRec.Code != http.StatusConflict {
		t.Fatalf("P0-03: unconfirmed dirty worktree drop MUST return 409, got %d: %s", dropDirtyRec.Code, dropDirtyRec.Body.String())
	}
	if rawLog, _ := os.ReadFile(gitLogFile); strings.Contains(string(rawLog), "worktree remove") || strings.Contains(string(rawLog), "merge") {
		t.Fatalf("P0-03: mutating git command executed on unconfirmed dirty worktree! Log:\n%s", string(rawLog))
	}
}

func TestR3_P0_04_ApprovalAuthorizationAndPersistedResponseID(t *testing.T) {
	ctx := context.Background()
	ambigLog := filepath.Join(t.TempDir(), "ambig-resp-ids.log")
	t.Setenv("GIAN_TEST_AMBIG_FILE", ambigLog)

	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r3-p004", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess.ID, Text: "approval:ambig", Busy: "fail"}); err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	waitUntil(t, 3*time.Second, func() bool {
		_, err := mgr.GetInteraction(ctx, "inter-ambig")
		return err == nil
	}, "inter-ambig persisted")

	// 1. Unadvertised native option MUST be rejected!
	if _, err := mgr.RespondInteraction(ctx, RespondInteractionInput{
		SessionID:      sess.ID,
		InteractionID:  "inter-ambig",
		NativeOptionID: "evil-unadvertised-option",
	}); !errors.Is(err, ErrInvalidArgument) {
		t.Fatalf("P0-04: unadvertised native_option_id MUST return ErrInvalidArgument, got %v", err)
	}

	// 2. Contradictory decision="decline" + native_option_id="allow" MUST be rejected!
	if _, err := mgr.RespondInteraction(ctx, RespondInteractionInput{
		SessionID:      sess.ID,
		InteractionID:  "inter-ambig",
		Decision:       "decline",
		NativeOptionID: "allow",
	}); !errors.Is(err, ErrInvalidArgument) {
		t.Fatalf("P0-04: contradictory decline+allow MUST return ErrInvalidArgument, got %v", err)
	}

	// 3. Ambiguous delivery timeout: first attempt times out at 40ms -> status MUST stay 'resolving'
	// (NOT reopened to 'pending'!), altering decision fails ErrConflict, and retrying SAME decision reuses exact persisted response_id!
	shortCtx, cancel := context.WithTimeout(ctx, 40*time.Millisecond)
	_, err = mgr.RespondInteraction(shortCtx, RespondInteractionInput{
		SessionID:      sess.ID,
		InteractionID:  "inter-ambig",
		NativeOptionID: "allow",
	})
	cancel()
	if err == nil {
		t.Fatal("P0-04: expected timeout error on first ambiguous delivery")
	}
	stAfterTimeout, _ := mgr.GetInteraction(ctx, "inter-ambig")
	if stAfterTimeout.Status != "resolving" {
		t.Fatalf("P0-04: ambiguous timeout MUST NOT reopen pending! got status=%q", stAfterTimeout.Status)
	}
	// Attempting to alter decision while in-flight MUST fail with ErrConflict!
	if _, err := mgr.RespondInteraction(ctx, RespondInteractionInput{
		SessionID:      sess.ID,
		InteractionID:  "inter-ambig",
		NativeOptionID: "deny",
	}); !errors.Is(err, ErrConflict) {
		t.Fatalf("P0-04: altering in-flight decision MUST fail ErrConflict, got %v", err)
	}
	// Retrying the exact same decision succeeds and MUST reuse the IDENTICAL persisted response_id!
	resolved, err := mgr.RespondInteraction(ctx, RespondInteractionInput{
		SessionID:      sess.ID,
		InteractionID:  "inter-ambig",
		NativeOptionID: "allow",
	})
	if err != nil || resolved.Status != "resolved" {
		t.Fatalf("P0-04: idempotent retry failed: %+v err=%v", resolved, err)
	}
	rawIDs, _ := os.ReadFile(ambigLog)
	lines := strings.Split(strings.TrimSpace(string(rawIDs)), "\n")
	if len(lines) < 2 || lines[0] == "" || lines[0] != lines[1] {
		t.Fatalf("P0-04: expected identical persisted response_id across retries, got %v", lines)
	}
}

func TestR3_P1_01_NonemptyReplayV3AndRestartOrphanReconciliation(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, dataDir := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r3-p101", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	// Real subprocess nonempty replay (turn.started + trace step.updated + >21KiB content.delta artifact + turn.completed)!
	res, err := mgr.ReplaySession(ctx, sess.ID, nil, 50)
	if err != nil {
		t.Fatalf("P1-01: nonempty ReplaySession failed: %v", err)
	}
	if len(res.Events) != 4 || res.NextCursor == nil || *res.NextCursor != "cursor-page-2" {
		t.Fatalf("P1-01: unexpected replay result: %+v", res)
	}
	// Verify Event Storage v3 events, artifact chunking, trace_events, and replay cursor!
	evs, _, err := mgr.Events().ListEvents(ctx, sess.ID, ListEventsOptions{Limit: 20})
	if err != nil || len(evs) != 3 { // turn.started, message, turn.completed (step.updated -> trace_events)
		t.Fatalf("P1-01: expected 3 hydrated v3 events, got %d (err=%v)", len(evs), err)
	}
	var artCount, traceCount, lastSeq int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM event_artifacts`).Scan(&artCount)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM trace_events WHERE session_id = ?`, sess.ID).Scan(&traceCount)
	_ = db.Reader().QueryRowContext(ctx, `SELECT last_sequence FROM proxy_replay_streams WHERE session_id = ?`, sess.ID).Scan(&lastSeq)
	if artCount == 0 || traceCount != 1 || lastSeq != 4 {
		t.Fatalf("P1-01: expected artifact>0, trace=1, lastSeq=4, got art=%d trace=%d seq=%d", artCount, traceCount, lastSeq)
	}

	// Restart orphan reconciliation: simulate a running session + turn left behind by a crashed Host, then boot a new Manager!
	_, _ = db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'running' WHERE id = ?`, sess.ID)
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO turns (id, session_id, turn_number, status) VALUES ('orphan-t1', ?, 99, 'running')`, sess.ID)
	mgr2, err := NewManager(ctx, ManagerOptions{DB: db, DataDir: dataDir})
	if err != nil {
		t.Fatalf("NewManager boot: %v", err)
	}
	defer func() { _ = mgr2.Close(ctx) }()
	var turnStatus, sessStatus string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM turns WHERE id = 'orphan-t1'`).Scan(&turnStatus)
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM sessions WHERE id = ?`, sess.ID).Scan(&sessStatus)
	if turnStatus != "failed" || sessStatus != "error" {
		t.Fatalf("P1-01: restart orphan reconciliation failed: turn=%q sess=%q (want failed/error)", turnStatus, sessStatus)
	}
}

func TestR3_P1_02_AutoDrainRespectsPreclaimedHeadAndStartupRecovery(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, dataDir := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r3-p102", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	added, _, _, err := mgr.AddQueue(ctx, sess.ID, "preclaimed item", nil, nil, nil, "")
	if err != nil {
		t.Fatalf("AddQueue: %v", err)
	}
	// Preclaim the head entry in queue_entry_claims!
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO queue_entry_claims (queue_id, session_id, delivery_id) VALUES (?, ?, 'external-owner-claim')
	`, added.ID, sess.ID); err != nil {
		t.Fatalf("preclaim head: %v", err)
	}
	// Trigger automatic drain: MUST NOT start a turn and MUST preserve both the queue entry and its claim!
	mgr.drainNextQueuedTurn(sess.ID)
	time.Sleep(150 * time.Millisecond)

	remaining, _, _ := mgr.ListQueue(ctx, sess.ID)
	if len(remaining) != 1 || remaining[0].ID != added.ID {
		t.Fatalf("P1-02: auto-drain deleted preclaimed head! remaining=%+v", remaining)
	}
	var turnCount int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM turns WHERE session_id = ?`, sess.ID).Scan(&turnCount)
	if turnCount != 0 {
		t.Fatalf("P1-02: auto-drain started %d turns for a preclaimed head!", turnCount)
	}

	// Startup recovery MUST clear interrupted stale claims so items can be dispatched after restart!
	mgr2, err := NewManager(ctx, ManagerOptions{DB: db, DataDir: dataDir})
	if err != nil {
		t.Fatalf("NewManager restart: %v", err)
	}
	defer func() { _ = mgr2.Close(ctx) }()
	var claimCount int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM queue_entry_claims`).Scan(&claimCount)
	if claimCount != 0 {
		t.Fatalf("P1-02: expected startup reconciliation to clear stale claims, got %d", claimCount)
	}
}

func TestR3_P1_03_ConcurrentSharedSessionSingleClientZeroLeaks(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r3-p103", Path: t.TempDir()})

	const n = 4
	sessions := make([]storage.Session, n)
	errs := make([]error, n)
	var wg sync.WaitGroup
	barrier := make(chan struct{})
	for i := range n {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-barrier
			sessions[idx], errs[idx] = mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
		}(i)
	}
	close(barrier)
	wg.Wait()

	pids := map[int]bool{}
	var clients []*proxy.Client
	for i := range n {
		if errs[i] != nil {
			t.Fatalf("CreateSession[%d] failed: %v", i, errs[i])
		}
		ls := mgr.getLiveSession(sessions[i].ID)
		if ls == nil || ls.client == nil {
			t.Fatalf("session %d missing live client", i)
		}
		pids[ls.client.PID()] = true
		clients = append(clients, ls.client)
	}
	if len(pids) != 1 {
		t.Fatalf("P1-03: concurrent shared-session creation spawned %d distinct proxy PIDs (%v); expected 1!", len(pids), pids)
	}
	if err := mgr.Close(ctx); err != nil {
		t.Fatalf("mgr.Close: %v", err)
	}
	for _, cl := range clients {
		if !cl.IsClosed() {
			t.Fatalf("P1-03: shared proxy client PID %d still alive after manager shutdown!", cl.PID())
		}
	}
}

func TestR3_P1_04_TerminalSQLFailurePropagatedOnStop(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r3-p104", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess.ID, Text: "hold:stopfail", Busy: "fail"}); err != nil {
		t.Fatalf("SendMessage hold: %v", err)
	}
	// Inject a SQLite trigger that forces UPDATE on turns to FAIL during StopSession!
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER fail_turns_update BEFORE UPDATE ON turns
		BEGIN SELECT RAISE(ABORT, 'injected_terminal_sql_failure'); END;
	`); err != nil {
		t.Fatalf("create failing trigger: %v", err)
	}
	_, stopErr := mgr.StopSession(ctx, sess.ID, nil)
	if stopErr == nil || !strings.Contains(stopErr.Error(), "injected_terminal_sql_failure") {
		t.Fatalf("P1-04: StopSession swallowed terminal SQL failure! got err=%v", stopErr)
	}
	// Drop trigger and wait for scheduled reconciliation to complete the turn automatically!
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER fail_turns_update;`)
	waitUntil(t, 3*time.Second, func() bool {
		var st string
		_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM turns WHERE session_id = ? ORDER BY turn_number DESC LIMIT 1`, sess.ID).Scan(&st)
		return st == "stopped"
	}, "scheduled reconciliation completed stopped turn")
}

func TestR3_P1_09_P1_11_P1_12_P1_13_P1_14_P2_02_ComprehensiveProbes(t *testing.T) {
	ctx := context.Background()
	mgr, db, b, _, dataDir := newTestSessionEnv(t, "")
	wsPath := t.TempDir()
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r3-all", Path: wsPath})
	customHome := t.TempDir()
	ag, err := db.Agents().Create(ctx, storage.Agent{
		ID: "ag-r3", Name: "R3 Agent", PluginID: "codex", Executor: "codex", HomePath: customHome, Enabled: true,
	})
	if err != nil {
		t.Fatalf("create agent: %v", err)
	}
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, AgentID: &ag.ID, Executor: "codex", Name: strPtr("R3 Session")})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	// ---- P2-02: Consistent HOME in usage source key across normal attach, fork, and fallback ----
	origLS := mgr.getLiveSession(sess.ID)
	expectedAttachKey := UsageSourceKey("codex", &customHome, *sess.NativeSessionID)
	nilHomeAttachKey := UsageSourceKey("codex", nil, *sess.NativeSessionID)
	if origLS.usageSourceKey != expectedAttachKey || origLS.usageSourceKey == nilHomeAttachKey {
		t.Fatalf("P2-02: attach usageSourceKey %q != expected customHome digest %q", origLS.usageSourceKey, expectedAttachKey)
	}
	rec1, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess.ID, Text: "turn for fork", Busy: "fail"})
	if err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	waitUntil(t, 3*time.Second, func() bool { s, _ := mgr.GetSession(ctx, sess.ID); return s.Status == "done" }, "turn done")
	forked, _, err := mgr.ForkSession(ctx, ForkSessionInput{
		SourceSessionID: sess.ID,
		Anchor:          ForkAnchorInput{Type: "turn", TurnID: rec1.TurnID, SourceTurnID: rec1.TurnID},
	})
	if err != nil {
		t.Fatalf("ForkSession: %v", err)
	}
	forkLS := mgr.getLiveSession(forked.ID)
	expectedForkKey := UsageSourceKey("codex", &customHome, *forked.NativeSessionID)
	nilHomeForkKey := UsageSourceKey("codex", nil, *forked.NativeSessionID)
	if forkLS.usageSourceKey != expectedForkKey || forkLS.usageSourceKey == nilHomeForkKey {
		t.Fatalf("P2-02: forked session usageSourceKey %q != expected customHome digest %q", forkLS.usageSourceKey, expectedForkKey)
	}
	fallbackKey := mgr.resolveUsageSourceKey(ctx, forked, "codex", *forked.NativeSessionID)
	if fallbackKey != forkLS.usageSourceKey {
		t.Fatalf("P2-02: fallback key %q != fork key %q", fallbackKey, forkLS.usageSourceKey)
	}

	// ---- P1-11: Real Node 24 @gian/shared isSession with POPULATED Proxy config option + empty-array replacement ----
	mgr.handleProxyNotification(&proxy.Notification{
		Client:    origLS.client,
		Method:    proxy.NotifySessionUpdated,
		FrameType: proxy.FrameSessionUpdated,
		Scope:     proxy.ScopeSession,
		EventID:   "cfg-pop-1",
		SessionID: sess.ID,
		StreamID:  origLS.streamID,
		Sequence:  50,
		EmittedAt: time.Now().UTC().Format(time.RFC3339),
		Data: proxy.SessionUpdatedData{
			TurnConfigRevision: "rev-pop-1",
			TurnConfigOptions: []proxy.ConfigOption{{
				ID:           "reasoning_effort",
				DisplayName:  "Reasoning Effort",
				Description:  "Controls reasoning depth",
				Binding:      "turn",
				Role:         "thinking",
				Control:      "select",
				DefaultValue: "high",
				Choices: []proxy.ConfigChoice{
					{Value: "low", DisplayName: "Low"},
					{Value: "high", DisplayName: "High", Description: "Deep reasoning"},
				},
			}},
		},
	})
	popWire := mgr.sessionToWire(ctx, sess)
	if len(popWire.NativeConfigOptions) != 1 {
		t.Fatalf("P1-11: expected 1 populated NativeConfigOption, got %d", len(popWire.NativeConfigOptions))
	}
	// Validate populated SessionWire directly against real Node 24 @gian/shared isSession!
	if _, err := exec.LookPath("node"); err == nil {
		sharedDir, _ := filepath.Abs(filepath.Join("..", "..", "..", "shared"))
		rcPath := filepath.Join(sharedDir, "src", "runtime-contracts.ts")
		if _, statErr := os.Stat(rcPath); statErr == nil {
			bWire, _ := json.Marshal(popWire)
			f := filepath.Join(t.TempDir(), "pop-session.json")
			_ = os.WriteFile(f, bWire, 0o600)
			script := fmt.Sprintf(`
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
registerHooks({ resolve(s, c, n) { if (s.startsWith('.') && s.endsWith('.js')) { try { return n(s.slice(0,-3)+'.ts', c); } catch {} } return n(s, c); } });
const rc = await import(pathToFileURL(%q).href);
const sess = JSON.parse(readFileSync(%q, 'utf8'));
if (!rc.isSession(sess)) { console.error('isSession FAILED:', JSON.stringify(sess, null, 2)); process.exit(1); }
console.log('POPULATED NativeConfigOption isSession PASSED');
`, rcPath, f)
			out, runErr := exec.Command("node", "--input-type=module", "-e", script).CombinedOutput()
			if runErr != nil {
				t.Fatalf("P1-11: real @gian/shared isSession failed on populated Proxy config option: %v\n%s", runErr, string(out))
			}
			t.Logf("P1-11 TS validator: %s", strings.TrimSpace(string(out)))
		}
	}
	// Empty replacement slice `[]` MUST clear prior options!
	mgr.handleProxyNotification(&proxy.Notification{
		Client:    origLS.client,
		Method:    proxy.NotifySessionUpdated,
		FrameType: proxy.FrameSessionUpdated,
		Scope:     proxy.ScopeSession,
		EventID:   "cfg-clear-2",
		SessionID: sess.ID,
		StreamID:  origLS.streamID,
		Sequence:  51,
		EmittedAt: time.Now().UTC().Format(time.RFC3339),
		Data: proxy.SessionUpdatedData{
			TurnConfigRevision: "rev-clear-2",
			TurnConfigOptions:  []proxy.ConfigOption{},
		},
	})
	clearedWire := mgr.sessionToWire(ctx, sess)
	if len(clearedWire.NativeConfigOptions) != 0 {
		t.Fatalf("P1-11: empty TurnConfigOptions replacement retained stale options: %+v", clearedWire.NativeConfigOptions)
	}

	// ---- P1-12: Closed SideChat rejects send, resume works, provider-derived anchor, true ordinals (1, 2) ----
	sc1, err := mgr.CreateSidechat(ctx, sess.ID, "r3-sc-1")
	if err != nil {
		t.Fatalf("CreateSidechat 1: %v", err)
	}
	sc2, err := mgr.CreateSidechat(ctx, sess.ID, "r3-sc-2")
	if err != nil {
		t.Fatalf("CreateSidechat 2: %v", err)
	}
	if sc1.Ordinal != 1 || sc2.Ordinal != 2 {
		t.Fatalf("P1-12: expected persisted ordinals 1 and 2, got %d and %d", sc1.Ordinal, sc2.Ordinal)
	}
	if sc1.Anchor.Type != "turn" || sc1.Anchor.TurnID != "provider-anchor-turn" {
		t.Fatalf("P1-12: expected provider-derived anchor, got %+v", sc1.Anchor)
	}
	if _, _, err := mgr.CloseSidechat(ctx, sc1.ID); err != nil {
		t.Fatalf("CloseSidechat: %v", err)
	}
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sc1.ID, Text: "should fail closed"}); !errors.Is(err, ErrConflict) {
		t.Fatalf("P1-12: closed SideChat MUST reject send with ErrConflict, got %v", err)
	}
	resumedSC, err := mgr.ResumeSidechat(ctx, sc1.ID, sess.ID)
	if err != nil || resumedSC.Ordinal != 1 {
		t.Fatalf("P1-12: ResumeSidechat failed or lost ordinal: %+v err=%v", resumedSC, err)
	}
	if recSC, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sc1.ID, Text: "resumed ok"}); err != nil || recSC.State != "started" {
		t.Fatalf("P1-12: send after explicit resume failed: rec=%+v err=%v", recSC, err)
	}

	// ---- P1-13: Process runtime.error WS broadcast MUST redact GIAN_AUTH_PASSWORD, GIAN_HOST_BINDING_KEY, access_token ----
	runCh, unsubRun := b.Subscribe("runner:updated", 4)
	defer unsubRun()
	mgr.handleProxyNotification(&proxy.Notification{
		Method:    proxy.NotifyRuntimeError,
		FrameType: proxy.FrameProcessRuntimeError,
		Scope:     proxy.ScopeProcess,
		EventID:   "proc-err-1",
		EmittedAt: time.Now().UTC().Format(time.RFC3339),
		Data: proxy.RuntimeErrorData{
			DomainCode: "INTERNAL",
			Message:    `crash GIAN_AUTH_PASSWORD=pw_ws_secret GIAN_HOST_BINDING_KEY=hb_ws_secret {"access_token":"tok_ws_secret"}`,
			Details:    map[string]any{"access_token": "tok_detail_secret", "safe": "ok"},
		},
	})
	select {
	case ev := <-runCh:
		bErr, _ := json.Marshal(ev.Payload)
		for _, secret := range []string{"pw_ws_secret", "hb_ws_secret", "tok_ws_secret", "tok_detail_secret"} {
			if strings.Contains(string(bErr), secret) {
				t.Fatalf("P1-13: process runtime error WS broadcast leaked secret %q: %s", secret, string(bErr))
			}
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for runner:updated")
	}

	// ---- P1-14: Approval permission-kind mapping, Diff summary counts+CWD, Model DTO, Customization inventory envelope ----
	reg := NewInteractionKindRegistry()
	_, _, reqData, _ := ProjectProxyNotificationWithContext(&proxy.Notification{
		Data: proxy.InteractionRequestedData{
			InteractionID: "i-kind",
			Title:         "Confirm",
			Presentation:  proxy.InteractionPresentation{Kind: "permission", Tone: "warning"},
			Actions:       []proxy.InteractionAction{{ID: "act-a", Label: "Always"}},
			Context:       map[string]any{"permissionOptionKinds": map[string]any{"act-a": "allow_always"}},
		},
	}, reg, wsPath)
	nOpts, _ := reqData["nativeOptions"].([]map[string]any)
	if len(nOpts) != 1 || nOpts[0]["kind"] != "allow_always" {
		t.Fatalf("P1-14: approval projection ignored permissionOptionKinds: %+v", reqData)
	}
	_, _, resData, _ := ProjectProxyNotificationWithContext(&proxy.Notification{
		Data: proxy.InteractionResolvedData{InteractionID: "i-kind", Outcome: "submitted", ActionID: "act-a"},
	}, reg, wsPath)
	if resData["decision"] != "allow_session" {
		t.Fatalf("P1-14: resolved decision must map allow_always -> allow_session, got %+v", resData)
	}
	diffText := "diff --git a/foo.go b/foo.go\n--- a/foo.go\n+++ b/foo.go\n@@ -1,2 +1,3 @@\n-old\n+new1\n+new2\n"
	_, _, diffData, _ := ProjectProxyNotificationWithContext(&proxy.Notification{
		Data: proxy.DiffUpdatedData{
			DiffID: "d1",
			Diff:   diffText,
			Files:  []proxy.DiffFile{{Path: "foo.go", Status: "modified"}},
		},
	}, reg, wsPath)
	dFiles, _ := diffData["files"].([]map[string]any)
	if diffData["cwd"] != wsPath || len(dFiles) != 1 || dFiles[0]["added"] != 2 || dFiles[0]["removed"] != 1 {
		t.Fatalf("P1-14: diff projection missing added/removed/cwd: %+v", diffData)
	}

	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)

	// Models DTO: id, model, displayName, description, hidden, isDefault
	mRec := httptest.NewRecorder()
	mux.ServeHTTP(mRec, httptest.NewRequest("GET", "/api/proxy/codex/models?agent="+ag.ID, nil))
	var mBody struct {
		Models []map[string]any `json:"models"`
	}
	if err := json.Unmarshal(mRec.Body.Bytes(), &mBody); err != nil || len(mBody.Models) != 2 {
		t.Fatalf("P1-14: unexpected models response: %s", mRec.Body.String())
	}
	if mBody.Models[0]["model"] != "gpt-5" || mBody.Models[0]["hidden"] != false || mBody.Models[0]["isDefault"] != true {
		t.Fatalf("P1-14: model DTO missing model/hidden/isDefault: %+v", mBody.Models[0])
	}

	// Customization inventory envelope: {agentId, workspaceId, fetchedAt, kinds: {skill: ..., mcp: ...}}
	cRec := httptest.NewRecorder()
	mux.ServeHTTP(cRec, httptest.NewRequest("GET", "/api/agents/"+ag.ID+"/customizations?workspaceId="+wsRow.ID+"&kinds=skill,mcp", nil))
	var cBody map[string]any
	if err := json.Unmarshal(cRec.Body.Bytes(), &cBody); err != nil {
		t.Fatalf("P1-14: parse customization response: %v", err)
	}
	kindsMap, _ := cBody["kinds"].(map[string]any)
	if cBody["agentId"] != ag.ID || cBody["workspaceId"] != wsRow.ID || cBody["fetchedAt"] == "" || kindsMap["skill"] == nil || kindsMap["mcp"] == nil {
		t.Fatalf("P1-14: customization route did not return Web inventory envelope: %s", cRec.Body.String())
	}

	// ---- P1-08 + P1-09: Runtime POST/GET identity consistency when runtimeId="cli" for plugin="codex" ----
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	pngBytes := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0, 0, 0, 0}
	plManifest, _ := json.Marshal(map[string]any{
		"schemaVersion": 4, "id": "codex", "displayName": "Codex", "pluginVersion": "1.0.0",
		"protocol": map[string]any{"name": "gian.proxy", "range": ">=2.2.0 <3.0.0"},
		"process":  map[string]any{"scope": "session"},
		"entry":    "proxy.mjs",
		"branding": map[string]any{"logo": map[string]any{"light": map[string]any{"path": "assets/light.png", "mediaType": "image/png", "sha256": catalog.ComputeSHA256Hex(pngBytes)}}},
		"runtime":  map[string]any{"kind": "external", "id": "cli", "displayName": "CLI", "verifiedVersions": []string{"2.0.0"}},
	})
	plTar := buildTestTarGz(t, map[string][]byte{
		"manifest.json":    plManifest,
		"proxy.mjs":        []byte("console.log('ok');\n"),
		"assets/light.png": pngBytes,
	})
	plURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/codex.tar.gz"
	rtTar := buildTestTarGz(t, map[string][]byte{"bin/codex-cli": []byte("#!/bin/sh\necho ok\n")})
	rtSHA := catalog.ComputeSHA256Hex(rtTar)
	rtURL := "https://github.com/RichToyo/Gian-Proxies/releases/download/v2.0.0/cli.tar.gz"
	catMgr := catalog.NewManager(catalog.ManagerOptions{
		DataDir:  dataDir,
		Verifier: catalog.NewVerifier(catalog.WithTrustedKeys(map[string]ed25519.PublicKey{"k1": pub})),
		Fetcher: func(_ context.Context, rawURL string, _ int64) ([]byte, error) {
			switch rawURL {
			case rtURL:
				return rtTar, nil
			case plURL:
				return plTar, nil
			default:
				return nil, fmt.Errorf("unexpected url %s", rawURL)
			}
		},
		SelfTestGate:  func(_ context.Context, _ string, _ *catalog.ManifestV4) (string, error) { return "2.2", nil },
		BootstrapGate: func(_ context.Context, _ string, _ string) (string, error) { return "2.2", nil },
		InstallPlanGate: func(_ context.Context, _ string, p proxy.RuntimeInstallPlanParams) (proxy.RuntimeInstallPlanResult, error) {
			return proxy.RuntimeInstallPlanResult{
				InstallerVersion: 1, RuntimeID: p.RuntimeID, Version: p.Version, ArtifactSHA256: p.ArtifactSHA256,
				Operation: proxy.RuntimeInstallOperation{
					Kind:              "managed",
					Directory:         fmt.Sprintf("%s/%s/%s", p.RuntimeID, p.Version, p.ArtifactSHA256),
					Format:            p.Distribution.Format,
					EntryRelativePath: p.Distribution.EntryRelativePath,
				},
			}, nil
		},
	})
	idx := catalog.CatalogIndexV1{
		SchemaVersion: 1, SourceID: catalog.OfficialSourceID, Sequence: 1, IssuedAt: time.Now().UTC().Format(time.RFC3339),
		Plugins: []catalog.CompiledCatalogEntryV1{{
			PluginID: "codex", DisplayName: "Codex",
			Stable: catalog.CatalogChannelEntry{
				PluginVersion: "1.0.0", ProtocolRange: ">=2.2.0 <3.0.0", ProcessScope: "session",
				Runtime:   &catalog.RuntimeRequirement{Kind: "external", ID: "cli", DisplayName: "CLI", VerifiedVersions: []string{"2.0.0"}},
				Manifest:  &catalog.DownloadAsset{URL: "https://github.com/RichToyo/Gian-Proxies/releases/download/v1.0.0/manifest.json", SHA256: catalog.ComputeSHA256Hex(plManifest), Size: int64(len(plManifest))},
				Artifacts: map[catalog.PlatformID]catalog.DownloadAsset{catalog.CurrentPlatform(): {URL: plURL, SHA256: catalog.ComputeSHA256Hex(plTar), Size: int64(len(plTar))}},
				Combination: &catalog.CertifiedRuntimeCombination{
					GenerationID: "gen-r3-cli",
					Certificate:  catalog.ManagedRuntimeCertificate{ID: "c1", SHA256: catalog.ComputeSHA256Hex([]byte("c"))},
					Runtime: &catalog.ManagedRuntimeDistribution{
						Kind: "native-binary", RuntimeID: "cli", Version: "2.0.0", Format: "tar.gz", EntryRelativePath: "bin/codex-cli",
						Asset: &catalog.DownloadAsset{URL: rtURL, SHA256: rtSHA, Size: int64(len(rtTar))},
					},
					Companions: []catalog.RuntimeCompanion{},
				},
			},
		}},
	}
	idxB, _ := json.Marshal(idx)
	manB, _ := json.Marshal(catalog.CatalogAssetManifestV1{
		SchemaVersion: 1, Files: []catalog.CatalogAssetEntry{{Path: catalog.CatalogIndexAssetName, SHA256: catalog.ComputeSHA256Hex(idxB), Size: int64(len(idxB))}},
	})
	sigB, _ := json.Marshal(catalog.CatalogSignatureEnvelopeV1{
		SchemaVersion: 1, Algorithm: "Ed25519", KeyID: "k1", SignedAsset: catalog.OfficialSignedAssetName,
		Signature: base64.StdEncoding.EncodeToString(ed25519.Sign(priv, manB)),
	})
	if _, err := catMgr.VerifyAndApplyCatalog(sigB, manB, map[string][]byte{catalog.CatalogIndexAssetName: idxB}); err != nil {
		t.Fatalf("apply catalog: %v", err)
	}
	if _, err := catMgr.InstallPluginFromCatalog(ctx, "codex", catalog.CurrentPlatform()); err != nil {
		t.Fatalf("install plugin: %v", err)
	}
	mgr.catalogMgr = catMgr
	postRec := httptest.NewRecorder()
	mux.ServeHTTP(postRec, httptest.NewRequest("POST", "/api/proxies/codex/runtime/install", strings.NewReader(`{}`)))
	if postRec.Code != http.StatusOK {
		t.Fatalf("P1-09: POST runtime install failed (%d): %s", postRec.Code, postRec.Body.String())
	}
	getRec := httptest.NewRecorder()
	mux.ServeHTTP(getRec, httptest.NewRequest("GET", "/api/proxies/codex/runtime", nil))
	var getBody map[string]any
	_ = json.Unmarshal(getRec.Body.Bytes(), &getBody)
	activeGen, _ := getBody["active"].(map[string]any)
	if getBody["pluginId"] != "codex" || activeGen == nil || activeGen["generationId"] != "gen-r3-cli" || activeGen["state"] != "active" || getBody["staged"] == nil {
		t.Fatalf("P1-08/P1-09: GET /api/proxies/codex/runtime MUST return ManagedRuntimeStatus {pluginId, active, staged}, got: %s", getRec.Body.String())
	}
}

// ---- Round 4 Probe Regression Tests (P0-01..P0-04, P1-01..P1-05, P1-11) ----

func TestR4_P0_01_ForkRespectsGlobalIDReservationAgainstSidechat(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r4-p001", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	rec, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess.ID, Text: "turn 1", Busy: "fail"})
	if err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	waitUntil(t, 3*time.Second, func() bool { s, _ := mgr.GetSession(ctx, sess.ID); return s.Status == "done" }, "turn done")

	sc, err := mgr.CreateSidechat(ctx, sess.ID, "live2")
	if err != nil {
		t.Fatalf("CreateSidechat live2: %v", err)
	}
	origSCStream := mgr.getLiveSession(sc.ID).streamID

	// Attempting ForkSession with NewSessionID="live2" MUST fail with ErrConflict and leave SideChat live2 intact!
	if _, _, err := mgr.ForkSession(ctx, ForkSessionInput{
		SourceSessionID: sess.ID,
		NewSessionID:    "live2",
		Anchor:          ForkAnchorInput{Type: "turn", TurnID: rec.TurnID, SourceTurnID: rec.TurnID},
	}); !errors.Is(err, ErrConflict) {
		t.Fatalf("P0-01: ForkSession reusing SideChat ID 'live2' MUST fail with ErrConflict, got %v", err)
	}
	if _, err := mgr.GetSession(ctx, "live2"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("P0-01: colliding ForkSession persisted a normal session 'live2'! err=%v", err)
	}
	if curStream := mgr.getLiveSession("live2").streamID; curStream != origSCStream {
		t.Fatalf("P0-01: SideChat 'live2' live stream was overwritten! got %q want %q", curStream, origSCStream)
	}
}

func TestR4_P0_02_WorktreeMergeDropAtomicRevisionBranchAndMalformedJSON(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsPath := t.TempDir()
	wtPath := t.TempDir()
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r4-p002", Path: wsPath})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	_, _ = db.Writer().ExecContext(ctx, `UPDATE sessions SET worktree_path = ?, worktree_branch = 'owned-branch' WHERE id = ?`, wtPath, sess.ID)

	fakeBinDir := t.TempDir()
	gitLogFile := filepath.Join(fakeBinDir, "git-r4.log")
	fakeGit := filepath.Join(fakeBinDir, "git")
	// Fake git reports worktree HEAD on 'wrong-branch' (not 'owned-branch')!
	script := fmt.Sprintf(`#!/bin/sh
echo "$@" >> %q
case "$*" in
  *"worktree list --porcelain"*)
    echo "worktree %s"
    echo "worktree %s"
    exit 0
    ;;
  *"rev-parse --is-inside-work-tree"*)
    echo "true"
    exit 0
    ;;
  *"rev-parse --abbrev-ref HEAD"*)
    echo "wrong-branch"
    exit 0
    ;;
  *"status --porcelain"*)
    exit 0
    ;;
esac
exit 0
`, gitLogFile, wsPath, wtPath)
	if err := os.WriteFile(fakeGit, []byte(script), 0o755); err != nil {
		t.Fatalf("write fake git: %v", err)
	}
	t.Setenv("PATH", fakeBinDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)

	// 1. Malformed JSON -> 400 with ZERO git invocations!
	badJSONRec := httptest.NewRecorder()
	mux.ServeHTTP(badJSONRec, httptest.NewRequest("POST", "/api/sessions/"+sess.ID+"/merge", strings.NewReader(`{bad json`)))
	if badJSONRec.Code != http.StatusBadRequest {
		t.Fatalf("P0-02: malformed JSON on /merge MUST return 400, got %d", badJSONRec.Code)
	}
	// 2. Unknown field -> 400 with ZERO git invocations!
	unkRec := httptest.NewRecorder()
	mux.ServeHTTP(unkRec, httptest.NewRequest("POST", "/api/sessions/"+sess.ID+"/drop", strings.NewReader(`{"unknown":true}`)))
	if unkRec.Code != http.StatusBadRequest {
		t.Fatalf("P0-02: unknown JSON field on /drop MUST return 400, got %d", unkRec.Code)
	}
	if rawLog, err := os.ReadFile(gitLogFile); err == nil && len(bytes.TrimSpace(rawLog)) > 0 {
		t.Fatalf("P0-02: git invoked on malformed/unknown JSON! log=%s", string(rawLog))
	}

	// 3. Worktree pointing to 'wrong-branch' (instead of 'owned-branch') -> 400 with ZERO mutating git calls!
	cur, _ := mgr.GetSession(ctx, sess.ID)
	wrongBranchRec := httptest.NewRecorder()
	mux.ServeHTTP(wrongBranchRec, httptest.NewRequest("POST", "/api/sessions/"+sess.ID+"/merge", strings.NewReader(fmt.Sprintf(`{"expected_session_revision":%d}`, cur.Revision))))
	if wrongBranchRec.Code != http.StatusBadRequest {
		t.Fatalf("P0-02: mismatched worktree branch MUST return 400, got %d: %s", wrongBranchRec.Code, wrongBranchRec.Body.String())
	}
	if rawLog, _ := os.ReadFile(gitLogFile); strings.Contains(string(rawLog), "merge") || strings.Contains(string(rawLog), "worktree remove") {
		t.Fatalf("P0-02: mutating git command executed despite wrong worktree branch! log:\n%s", string(rawLog))
	}
}

func TestR4_P0_03_P1_01_ApprovalExactACPScopeAndCanonicalAnswersRetry(t *testing.T) {
	ctx := context.Background()
	ambigLog := filepath.Join(t.TempDir(), "r4-ambig.log")
	t.Setenv("GIAN_TEST_AMBIG_FILE", ambigLog)

	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r4-p003", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	rec, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess.ID, Text: "hold:acp", Busy: "fail"})
	if err != nil {
		t.Fatalf("SendMessage hold: %v", err)
	}
	ls := mgr.getLiveSession(sess.ID)
	// Inject interaction with explicit ACP permissionOptionKinds: opt-always -> allow_always!
	mgr.handleProxyNotification(&proxy.Notification{
		Client:    ls.client,
		Method:    proxy.NotifyInteractionRequested,
		FrameType: proxy.FrameInteractionRequested,
		Scope:     proxy.ScopeTurn,
		EventID:   "ev-acp-1",
		SessionID: sess.ID,
		StreamID:  ls.streamID,
		TurnID:    rec.TurnID,
		Sequence:  50,
		EmittedAt: time.Now().UTC().Format(time.RFC3339),
		Data: proxy.InteractionRequestedData{
			InteractionID: "inter-ambig",
			Title:         "Scope check",
			Presentation:  proxy.InteractionPresentation{Kind: "permission", Tone: "warning"},
			Actions: []proxy.InteractionAction{
				{ID: "opt-always", Label: "Allow Always", Style: "primary"},
				{ID: "opt-once", Label: "Allow Once", Style: "secondary"},
			},
			Context: map[string]any{
				"permissionOptionKinds": map[string]any{
					"opt-always": "allow_always",
					"opt-once":   "allow_once",
				},
			},
		},
	})

	// P0-03: decision="allow_once" paired with native option kind="allow_always" MUST be REJECTED (scope escalation)!
	if _, err := mgr.RespondInteraction(ctx, RespondInteractionInput{
		SessionID:      sess.ID,
		InteractionID:  "inter-ambig",
		Decision:       "allow_once",
		NativeOptionID: "opt-always",
	}); !errors.Is(err, ErrInvalidArgument) {
		t.Fatalf("P0-03: allow_once + allow_always scope escalation MUST return ErrInvalidArgument, got %v", err)
	}

	// P1-01: First attempt with answers={"note":"first"} times out -> status stays 'resolving'!
	shortCtx, cancel := context.WithTimeout(ctx, 40*time.Millisecond)
	_, err = mgr.RespondInteraction(shortCtx, RespondInteractionInput{
		SessionID:      sess.ID,
		InteractionID:  "inter-ambig",
		Decision:       "allow_once",
		NativeOptionID: "opt-once",
		Answers:        map[string]any{"note": "first"},
	})
	cancel()
	if err == nil {
		t.Fatal("P1-01: expected timeout on first ambiguous attempt")
	}
	// Retry with CHANGED answers={"note":"changed"} MUST be REJECTED with ErrConflict!
	if _, err := mgr.RespondInteraction(ctx, RespondInteractionInput{
		SessionID:      sess.ID,
		InteractionID:  "inter-ambig",
		Decision:       "allow_once",
		NativeOptionID: "opt-once",
		Answers:        map[string]any{"note": "changed"},
	}); !errors.Is(err, ErrConflict) {
		t.Fatalf("P1-01: ambiguous retry with changed answers MUST fail with ErrConflict, got %v", err)
	}
	// Retry with IDENTICAL answers={"note":"first"} succeeds cleanly reusing original response_id!
	resolved, err := mgr.RespondInteraction(ctx, RespondInteractionInput{
		SessionID:      sess.ID,
		InteractionID:  "inter-ambig",
		Decision:       "allow_once",
		NativeOptionID: "opt-once",
		Answers:        map[string]any{"note": "first"},
	})
	if err != nil || resolved.Status != "resolved" {
		t.Fatalf("P1-01: retry with identical canonical answers failed: %+v err=%v", resolved, err)
	}
}

func TestR4_P0_04_CrossAgentIsolationNoPluginFallback(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r4-p004", Path: t.TempDir()})
	agA, _ := db.Agents().Create(ctx, storage.Agent{ID: "ag-A", Name: "Agent A", PluginID: "codex", Executor: "codex", HomePath: t.TempDir(), Enabled: true})
	agB, _ := db.Agents().Create(ctx, storage.Agent{ID: "ag-B", Name: "Agent B", PluginID: "codex", Executor: "codex", HomePath: t.TempDir(), Enabled: true})

	// Connect ONLY Agent A (by creating a session bound to ag-A); Agent B has NO connected proxy!
	if _, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, AgentID: &agA.ID, Executor: "codex"}); err != nil {
		t.Fatalf("CreateSession agA: %v", err)
	}

	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)

	// Agent A customizations -> status="ok" with items
	recA := httptest.NewRecorder()
	mux.ServeHTTP(recA, httptest.NewRequest("GET", "/api/agents/"+agA.ID+"/customizations?kinds=skill", nil))
	var bodyA map[string]any
	_ = json.Unmarshal(recA.Body.Bytes(), &bodyA)
	skillA := bodyA["kinds"].(map[string]any)["skill"].(map[string]any)
	if skillA["status"] != "ok" {
		t.Fatalf("expected Agent A skill status=ok, got %s", recA.Body.String())
	}

	// Agent B customizations -> MUST NOT return Agent A's inventory! Must report unavailable with declared diagnostic code!
	recB := httptest.NewRecorder()
	mux.ServeHTTP(recB, httptest.NewRequest("GET", "/api/agents/"+agB.ID+"/customizations?kinds=skill", nil))
	var bodyB map[string]any
	_ = json.Unmarshal(recB.Body.Bytes(), &bodyB)
	skillB := bodyB["kinds"].(map[string]any)["skill"].(map[string]any)
	if skillB["status"] != "unavailable" || len(skillB["items"].([]any)) != 0 {
		t.Fatalf("P0-04: cross-agent substitution! Agent B received Agent A's inventory: %s", recB.Body.String())
	}
	diagsB := skillB["diagnostics"].([]any)
	if len(diagsB) == 0 || diagsB[0].(map[string]any)["code"] != "PROVIDER_INSPECTION_FAILED" {
		t.Fatalf("P2-01: expected declared PROVIDER_INSPECTION_FAILED diagnostic code, got %+v", diagsB)
	}

	// Agent B customization detail -> MUST fail closed (503), NEVER returning Agent A's item!
	detRecB := httptest.NewRecorder()
	mux.ServeHTTP(detRecB, httptest.NewRequest("GET", "/api/agents/"+agB.ID+"/customizations/skill/items/item-1", nil))
	if detRecB.Code != http.StatusServiceUnavailable {
		t.Fatalf("P0-04: unconnected Agent B customization detail MUST return 503, got %d: %s", detRecB.Code, detRecB.Body.String())
	}

	// Agent B quota refresh -> MUST fail closed (503), NEVER returning Agent A's quota!
	qRecB := httptest.NewRecorder()
	mux.ServeHTTP(qRecB, httptest.NewRequest("POST", "/api/agents/"+agB.ID+"/official-quota/refresh", nil))
	if qRecB.Code != http.StatusServiceUnavailable {
		t.Fatalf("P0-04: unconnected Agent B quota refresh MUST return 503, got %d: %s", qRecB.Code, qRecB.Body.String())
	}

	// Agent B models lookup -> MUST fail closed (503), NEVER falling back to Agent A's client!
	mRecB := httptest.NewRecorder()
	mux.ServeHTTP(mRecB, httptest.NewRequest("GET", "/api/proxy/codex/models?agent="+agB.ID, nil))
	if mRecB.Code != http.StatusServiceUnavailable {
		t.Fatalf("P0-04: unconnected Agent B models lookup MUST return 503, got %d: %s", mRecB.Code, mRecB.Body.String())
	}
}

func TestR4_P1_02_P1_03_P1_04_P1_05_P1_11_SessionCoreAndNativeConfigTSGuards(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, dataDir := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r4-core", Path: t.TempDir()})
	sessA, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession A: %v", err)
	}
	sessB, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession B: %v", err)
	}

	// ---- P1-03: Replaying TWO sessions sharing the SAME provider sourceTurnId="replay-turn-1" MUST succeed! ----
	if _, err := mgr.ReplaySession(ctx, sessA.ID, nil, 50); err != nil {
		t.Fatalf("P1-03: ReplaySession A failed: %v", err)
	}
	if _, err := mgr.ReplaySession(ctx, sessB.ID, nil, 50); err != nil {
		t.Fatalf("P1-03: ReplaySession B with shared provider sourceTurnId failed: %v", err)
	}

	// ---- P1-04: Mutating an actively claimed queue entry MUST fail with ErrConflict! ----
	qEntry, _, qRev, err := mgr.AddQueue(ctx, sessA.ID, "claimed-text", nil, nil, nil, "")
	if err != nil {
		t.Fatalf("AddQueue: %v", err)
	}
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO tool_deliveries (id, session_id, state) VALUES ('ambig-del-1', ?, 'running')`, sessA.ID)
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO queue_entry_claims (queue_id, session_id, delivery_id) VALUES (?, ?, 'ambig-del-1')`, qEntry.ID, sessA.ID)
	if _, _, _, err := mgr.UpdateQueue(ctx, sessA.ID, qEntry.ID, "edited-while-claimed", &qRev); !errors.Is(err, ErrConflict) {
		t.Fatalf("P1-04: UpdateQueue on claimed entry MUST fail ErrConflict, got %v", err)
	}
	if _, _, err := mgr.RemoveQueue(ctx, sessA.ID, qEntry.ID, &qRev); !errors.Is(err, ErrConflict) {
		t.Fatalf("P1-04: RemoveQueue on claimed entry MUST fail ErrConflict, got %v", err)
	}
	if _, _, err := mgr.ClearQueue(ctx, sessA.ID, &qRev); !errors.Is(err, ErrConflict) {
		t.Fatalf("P1-04: ClearQueue with active claim MUST fail ErrConflict, got %v", err)
	}

	// ---- P1-05: Async stop reconciliation executes COMPLETE terminal tx (turn + delivery + interaction + inbox)! ----
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sessB.ID, Text: "approval:p105", Busy: "fail"}); err != nil {
		t.Fatalf("SendMessage approval: %v", err)
	}
	waitUntil(t, 3*time.Second, func() bool {
		_, err := mgr.GetInteraction(ctx, "inter-p105")
		return err == nil
	}, "inter-p105 persisted")
	_, _ = db.Writer().ExecContext(ctx, `
		CREATE TRIGGER fail_turns_p105 BEFORE UPDATE ON turns
		BEGIN SELECT RAISE(ABORT, 'injected_p105_stop_fail'); END;
	`)
	if _, stopErr := mgr.StopSession(ctx, sessB.ID, nil); stopErr == nil {
		t.Fatal("P1-05: expected injected SQL error from StopSession")
	}
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER fail_turns_p105;`)
	waitUntil(t, 3*time.Second, func() bool {
		var tSt, dSt, iSt, inboxSt string
		_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM turns WHERE session_id = ? ORDER BY turn_number DESC LIMIT 1`, sessB.ID).Scan(&tSt)
		_ = db.Reader().QueryRowContext(ctx, `SELECT state FROM tool_deliveries WHERE session_id = ? ORDER BY created_at DESC LIMIT 1`, sessB.ID).Scan(&dSt)
		_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = 'inter-p105'`).Scan(&iSt)
		_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM inbox_items WHERE id = 'approval:inter-p105'`).Scan(&inboxSt)
		return tSt == "stopped" && dSt == "stopped" && iSt == "cancelled" && inboxSt != "" && inboxSt != "pending"
	}, "P1-05 full async reconciliation (turn+delivery+interaction+inbox)")

	// ---- P1-11: GET /api/sessions/:id/native-config returns shared ExecutorConfigState + NativeConfigOption DTOs ----
	lsA := mgr.getLiveSession(sessA.ID)
	mgr.handleProxyNotification(&proxy.Notification{
		Client: lsA.client, Method: proxy.NotifySessionUpdated, FrameType: proxy.FrameSessionUpdated,
		Scope: proxy.ScopeSession, EventID: "nc-1", SessionID: sessA.ID, StreamID: lsA.streamID, Sequence: 50,
		EmittedAt: time.Now().UTC().Format(time.RFC3339),
		Data: proxy.SessionUpdatedData{
			TurnConfigRevision: "r1",
			TurnConfigOptions: []proxy.ConfigOption{{
				ID: "thinking", DisplayName: "Thinking", Binding: "turn", Control: "select", DefaultValue: "high",
				Choices: []proxy.ConfigChoice{{Value: "high", DisplayName: "High"}},
			}},
		},
	})
	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)
	ncRec := httptest.NewRecorder()
	mux.ServeHTTP(ncRec, httptest.NewRequest("GET", "/api/sessions/"+sessA.ID+"/native-config", nil))
	var ncBody map[string]any
	if err := json.Unmarshal(ncRec.Body.Bytes(), &ncBody); err != nil {
		t.Fatalf("P1-11: parse native-config: %v", err)
	}
	stateObj, _ := ncBody["state"].(map[string]any)
	optsArr, _ := ncBody["options"].([]any)
	if stateObj == nil || stateObj["schemaVersion"] != float64(1) || len(optsArr) != 1 || optsArr[0].(map[string]any)["name"] != "Thinking" {
		t.Fatalf("P1-11: /native-config must return schemaVersion=1 state and converted NativeConfigOption, got: %s", ncRec.Body.String())
	}
	// Validate /native-config directly against real Node 24 @gian/shared runtime guards!
	if _, err := exec.LookPath("node"); err == nil {
		sharedDir, _ := filepath.Abs(filepath.Join("..", "..", "..", "shared"))
		rcPath := filepath.Join(sharedDir, "src", "runtime-contracts.ts")
		if _, statErr := os.Stat(rcPath); statErr == nil {
			sWire := mgr.sessionToWire(ctx, sessA)
			sWire.ExecutorConfig.SchemaVersion = int(stateObj["schemaVersion"].(float64))
			sWire.NativeConfigOptions = optsArr
			bWire, _ := json.Marshal(sWire)
			f := filepath.Join(t.TempDir(), "nc-session.json")
			_ = os.WriteFile(f, bWire, 0o600)
			script := fmt.Sprintf(`
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
registerHooks({ resolve(s, c, n) { if (s.startsWith('.') && s.endsWith('.js')) { try { return n(s.slice(0,-3)+'.ts', c); } catch {} } return n(s, c); } });
const rc = await import(pathToFileURL(%q).href);
const s = JSON.parse(readFileSync(%q, 'utf8'));
if (!rc.isSession(s)) { console.error('native-config isSession FAILED:', JSON.stringify(s, null, 2)); process.exit(1); }
console.log('P1-11 native-config HTTP DTO @gian/shared isSession PASSED');
`, rcPath, f)
			out, runErr := exec.Command("node", "--input-type=module", "-e", script).CombinedOutput()
			if runErr != nil {
				t.Fatalf("P1-11 TS guard failed: %v\n%s", runErr, string(out))
			}
			t.Logf("%s", strings.TrimSpace(string(out)))
		}
	}

	// ---- P1-02 + P1-04: Scoped startup reconciliation preserves unrelated catalog_update inbox + ambiguous delivery claim, while reconciling orphaned delivery & SideChat! ----
	_, _ = db.Writer().ExecContext(ctx, `
		INSERT INTO inbox_items (id, generation, revision, source_kind, status, unread, target_json, display_json)
		VALUES ('catalog_update:v2', 1, 1, 'product.update', 'pending', 1, '{}', '{}')
	`)
	_, _ = db.Writer().ExecContext(ctx, `
		INSERT INTO sidechat_transients (id, parent_session_id, stream_id, resume_ref_id, state)
		VALUES ('orphan-sc', ?, 'sc-st', 'ref-1', 'running')
	`, sessA.ID)
	mgrRestarted, err := NewManager(ctx, ManagerOptions{DB: db, DataDir: dataDir})
	if err != nil {
		t.Fatalf("P1-02: NewManager restart failed: %v", err)
	}
	defer func() { _ = mgrRestarted.Close(ctx) }()

	var catInboxStatus string
	var catInboxUnread int
	_ = db.Reader().QueryRowContext(ctx, `SELECT status, unread FROM inbox_items WHERE id = 'catalog_update:v2'`).Scan(&catInboxStatus, &catInboxUnread)
	if catInboxStatus != "pending" || catInboxUnread != 1 {
		t.Fatalf("P1-02: startup reconciliation damaged unrelated catalog_update inbox item! status=%q unread=%d", catInboxStatus, catInboxUnread)
	}
	var delState, scState string
	var remainingClaims, remainingQueued int
	_ = db.Reader().QueryRowContext(ctx, `SELECT state FROM tool_deliveries WHERE id = 'ambig-del-1'`).Scan(&delState)
	_ = db.Reader().QueryRowContext(ctx, `SELECT state FROM sidechat_transients WHERE id = 'orphan-sc'`).Scan(&scState)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM queue_entry_claims WHERE delivery_id = 'ambig-del-1'`).Scan(&remainingClaims)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM queue_entries WHERE id = ?`, qEntry.ID).Scan(&remainingQueued)
	if delState != "failed" || scState != "error" || remainingClaims != 0 || remainingQueued != 0 {
		t.Fatalf("P1-02/P1-04: expected delivery=failed, sidechat=error, already-dispatched queued=0 claims=0; got del=%q sc=%q claims=%d queued=%d", delState, scState, remainingClaims, remainingQueued)
	}
}

func TestR5_P0_01_ApprovalOmittedNativeOptionAndPlanCategoryEnforcement(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r5-p001", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	ls := mgr.getLiveSession(sess.ID)
	ls.activeTurnID = "turn-r5-p001"
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO turns (id, session_id, turn_number, status, input_json) VALUES ('turn-r5-p001', ?, 1, 'running', '[]')`, sess.ID)
	// Advertise {optionId: "allow", kind: "allow_always"} on a "command" interaction!
	_, _ = db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, turn_id, turn_number, category, description, subject_json, native_options_json, status, revision)
		VALUES ('inter-r5-esc', ?, 'turn-r5-p001', 1, 'command', 'Run command', '{}',
		        '[{"optionId":"allow","label":"Always allow","kind":"allow_always"},{"optionId":"deny","label":"Reject","kind":"reject_once"}]',
		        'pending', 1)
	`, sess.ID)

	// 1. Omitting native_option_id with decision="allow_once" MUST NOT escalate to allow_always!
	if _, err := mgr.RespondInteraction(ctx, RespondInteractionInput{
		SessionID:     sess.ID,
		InteractionID: "inter-r5-esc",
		Decision:      "allow_once",
	}); !errors.Is(err, ErrInvalidArgument) {
		t.Fatalf("P0-01: omitted native_option_id with allow_once against allow_always MUST fail with ErrInvalidArgument, got %v", err)
	}
	// 2. Plan decisions on a non-plan ("command") interaction MUST be rejected!
	for _, planDec := range []string{"accept_with_auto", "accept_with_ask", "keep_planning"} {
		if _, err := mgr.RespondInteraction(ctx, RespondInteractionInput{
			SessionID:     sess.ID,
			InteractionID: "inter-r5-esc",
			Decision:      planDec,
		}); !errors.Is(err, ErrInvalidArgument) {
			t.Fatalf("P0-01: plan decision %q on command category MUST fail with ErrInvalidArgument, got %v", planDec, err)
		}
	}
	// 3. Exact matching decision="allow_session" succeeds cleanly!
	resolved, err := mgr.RespondInteraction(ctx, RespondInteractionInput{
		SessionID:     sess.ID,
		InteractionID: "inter-r5-esc",
		Decision:      "allow_session",
	})
	if err != nil || resolved.Status != "resolved" {
		t.Fatalf("P0-01: matching decision=allow_session should resolve cleanly, got %+v err=%v", resolved, err)
	}
}

func TestR5_P0_02_CrossAgentSupervisorNamespaceAndExecutorRouteValidation(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r5-p002", Path: t.TempDir()})

	// 1. Create an AGENTLESS Codex session (registers under executor:codex, NOT bare "codex"!).
	if _, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"}); err != nil {
		t.Fatalf("CreateSession agentless codex: %v", err)
	}
	// 2. Create an Agent whose ID literally equals "codex" with a DIFFERENT HOME (NOT connected!).
	agCodexID, _ := db.Agents().Create(ctx, storage.Agent{
		ID: "codex", Name: "Agent Named Codex", PluginID: "codex", Executor: "codex", HomePath: t.TempDir(), Enabled: true,
	})
	// 3. Create a connected Codex agent "agent1" with its own HOME.
	ag1, _ := db.Agents().Create(ctx, storage.Agent{
		ID: "agent1", Name: "Agent 1", PluginID: "codex", Executor: "codex", HomePath: t.TempDir(), Enabled: true,
	})
	if _, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, AgentID: &ag1.ID, Executor: "codex"}); err != nil {
		t.Fatalf("CreateSession agent1: %v", err)
	}

	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)

	// Agent id="codex" MUST NOT collide with agentless executor:codex client!
	recCust := httptest.NewRecorder()
	mux.ServeHTTP(recCust, httptest.NewRequest("GET", "/api/agents/"+agCodexID.ID+"/customizations?kinds=skill", nil))
	var bodyCust map[string]any
	_ = json.Unmarshal(recCust.Body.Bytes(), &bodyCust)
	skill := bodyCust["kinds"].(map[string]any)["skill"].(map[string]any)
	if skill["status"] != "unavailable" || len(skill["items"].([]any)) != 0 {
		t.Fatalf("P0-02: agent id='codex' collided with agentless codex session! body=%s", recCust.Body.String())
	}

	// Cross-executor route mismatch: /api/proxy/kimi/*?agent=agent1 (where agent1 is Codex) MUST fail with 400!
	for _, tc := range []struct {
		method string
		path   string
	}{
		{"GET", "/api/proxy/kimi/models?agent=" + ag1.ID},
		{"GET", "/api/proxy/kimi/capabilities?agent=" + ag1.ID},
		{"POST", "/api/proxy/kimi/catalog/resolve?agent=" + ag1.ID},
		{"GET", "/api/proxy/kimi/slash?agent=" + ag1.ID},
	} {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, nil))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("P0-02: %s %s MUST fail closed with 400 on executor mismatch, got %d: %s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}

	// Matching /api/proxy/codex/models?agent=agent1 succeeds with 200!
	recOK := httptest.NewRecorder()
	mux.ServeHTTP(recOK, httptest.NewRequest("GET", "/api/proxy/codex/models?agent="+ag1.ID, nil))
	if recOK.Code != http.StatusOK {
		t.Fatalf("P0-02: matching /api/proxy/codex/models?agent=agent1 expected 200, got %d: %s", recOK.Code, recOK.Body.String())
	}
}

func TestR5_P1_01_ConcurrentRenameSerializedWithGitDropAndRejectNullJSON(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsDir := t.TempDir()
	wtDir := t.TempDir()
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r5-p101", Path: wsDir})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	_, _ = db.Writer().ExecContext(ctx, `
		UPDATE sessions SET worktree_path = ?, worktree_branch = 'feat/r5-drop', base_branch = 'main', revision = 1 WHERE id = ?
	`, wtDir, sess.ID)

	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)

	// 1. JSON `null` request bodies MUST be rejected with 400 on both merge and drop!
	for _, ep := range []string{"/merge", "/drop"} {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest("POST", "/api/sessions/"+sess.ID+ep, strings.NewReader("null")))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("P1-01: JSON null on %s MUST return 400, got %d: %s", ep, rec.Code, rec.Body.String())
		}
	}

	// 2. Concurrent RenameSession while a slow git worktree remove is running MUST serialize cleanly!
	fakeBin := t.TempDir()
	startedFile := filepath.Join(t.TempDir(), "git-started")
	realWT, _ := filepath.EvalSymlinks(wtDir)
	fakeGit := fmt.Sprintf(`#!/bin/sh
case "$*" in
  *"worktree list --porcelain"*)
    printf 'worktree %%s\nworktree %%s\nbranch refs/heads/feat/r5-drop\n' %q %q
    exit 0
    ;;
  *"rev-parse --abbrev-ref HEAD"*)
    echo "feat/r5-drop"
    exit 0
    ;;
  *"worktree remove"*)
    touch %q
    sleep 0.25
    exit 0
    ;;
  *"status --porcelain"*|*"rev-parse --is-inside-work-tree"*)
    exit 0
    ;;
esac
exit 0
`, wsDir, realWT, startedFile)
	_ = os.WriteFile(filepath.Join(fakeBin, "git"), []byte(fakeGit), 0o755)
	t.Setenv("PATH", fakeBin+string(os.PathListSeparator)+os.Getenv("PATH"))

	dropDone := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest("POST", "/api/sessions/"+sess.ID+"/drop", strings.NewReader(`{"expected_session_revision":1}`)))
		dropDone <- rec
	}()

	// Wait until git worktree remove has started, then fire concurrent RenameSession!
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, statErr := os.Stat(startedFile); statErr == nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	renameErrCh := make(chan error, 1)
	go func() {
		_, rErr := mgr.RenameSession(ctx, sess.ID, "renamed-after-drop", nil)
		renameErrCh <- rErr
	}()

	dropRec := <-dropDone
	renameErr := <-renameErrCh
	if dropRec.Code != http.StatusOK {
		t.Fatalf("P1-01: drop MUST succeed (serialized, no 409 divergence!), got %d: %s", dropRec.Code, dropRec.Body.String())
	}
	if renameErr != nil {
		t.Fatalf("P1-01: serialized RenameSession after drop failed: %v", renameErr)
	}
	var outcome sql.NullString
	var finalName sql.NullString
	_ = db.Reader().QueryRowContext(ctx, `SELECT worktree_outcome, name FROM sessions WHERE id = ?`, sess.ID).Scan(&outcome, &finalName)
	if !outcome.Valid || outcome.String != "discarded" || !finalName.Valid || finalName.String != "renamed-after-drop" {
		t.Fatalf("P1-01: expected persisted outcome=discarded and name=renamed-after-drop, got outcome=%+v name=%+v", outcome, finalName)
	}
}

func TestR5_P1_02_AgentHomePatchAndDeleteStopsRealNodeSessionScopedClients(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not available")
	}
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "r5-p102.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	// Write a REAL temporary Node session-scoped proxy script!
	scriptPath := filepath.Join(t.TempDir(), "session-scoped-proxy.mjs")
	nodeScript := `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: req.id,
      result: {
        protocol: { name: 'gian.proxy', version: '2.2' },
        plugin: { id: 'codex', version: '1.0.0', displayName: 'Codex' },
        process: { scope: 'session' },
        capabilities: {},
        auth: { state: 'authenticated' }
      }
    }) + '\n');
  } else if (req.method === 'catalog.list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { catalogRevision: 'rev1', configOptions: [], slashCommands: [] } }) + '\n');
  } else if (req.method === 'session.create') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: req.id,
      result: { session: { id: req.params.sessionId, streamId: 'st-' + req.params.sessionId, state: 'idle' } }
    }) + '\n');
  } else if (req.method === 'turn.start') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { accepted: true, turnId: req.params.turnId } }) + '\n');
  }
});
`
	if err := os.WriteFile(scriptPath, []byte(nodeScript), 0o755); err != nil {
		t.Fatalf("write node proxy: %v", err)
	}

	mgr, err := NewManager(ctx, ManagerOptions{
		DB:      db,
		DataDir: dataDir,
		ProxySpawner: func(ctx context.Context, sess storage.Session, wsPath string) (proxy.SpawnSpec, error) {
			var agHome string
			if sess.AgentID != nil && *sess.AgentID != "" {
				if ag, aErr := db.Agents().Get(ctx, *sess.AgentID); aErr == nil {
					agHome = ag.HomePath
				}
			}
			return proxy.SpawnSpec{
				Command:     nodeBin,
				Args:        []string{scriptPath},
				WorkDir:     wsPath,
				HostVersion: "0.8.0-test",
				EnvOptions:  proxy.ProxyEnvOptions{PluginID: "codex", PluginDataDir: filepath.Join(dataDir, "pd"), AgentHome: agHome},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r5-p102", Path: t.TempDir()})
	home1 := t.TempDir()
	home2 := t.TempDir()
	ag, _ := db.Agents().Create(ctx, storage.Agent{
		ID: "ag-node-sess", Name: "Node Session Agent", PluginID: "codex", Executor: "codex", HomeMode: "custom", HomePath: home1, Enabled: true,
	})

	sess1, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, AgentID: &ag.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession sess1: %v", err)
	}
	ls1 := mgr.getLiveSession(sess1.ID)
	if ls1 == nil || !ls1.sessionScoped || ls1.client == nil || ls1.client.IsClosed() {
		t.Fatalf("expected live session-scoped Node client for sess1, got %+v", ls1)
	}

	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)

	// 1. PATCH Agent HOME -> MUST stop & close the stale session:<sess1.ID> Node client!
	patchBody := fmt.Sprintf(`{"home_mode":"custom","home_path":%q}`, home2)
	pRec := httptest.NewRecorder()
	mux.ServeHTTP(pRec, httptest.NewRequest("PATCH", "/api/agents/"+ag.ID, strings.NewReader(patchBody)))
	if pRec.Code != http.StatusOK {
		t.Fatalf("PATCH agent home expected 200, got %d: %s", pRec.Code, pRec.Body.String())
	}
	if !ls1.client.IsClosed() {
		t.Fatal("P1-02: PATCH agent HOME leaked session-scoped Node client (still open)!")
	}
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess1.ID, Text: "after-patch"}); !errors.Is(err, ErrProxyNotReady) {
		t.Fatalf("P1-02: SendMessage after agent HOME PATCH MUST fail with ErrProxyNotReady, got %v", err)
	}

	// 2. Create sess2 under ag, then DELETE agent -> MUST stop & close session:<sess2.ID> so SendMessage fails closed!
	sess2, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, AgentID: &ag.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession sess2: %v", err)
	}
	ls2 := mgr.getLiveSession(sess2.ID)
	if ls2 == nil || ls2.client == nil || ls2.client.IsClosed() {
		t.Fatalf("expected live session-scoped Node client for sess2")
	}
	dRec := httptest.NewRecorder()
	mux.ServeHTTP(dRec, httptest.NewRequest("DELETE", "/api/agents/"+ag.ID, nil))
	if dRec.Code != http.StatusOK {
		t.Fatalf("DELETE agent expected 200, got %d: %s", dRec.Code, dRec.Body.String())
	}
	if !ls2.client.IsClosed() {
		t.Fatal("P1-02: DELETE agent leaked session-scoped Node client (still open)!")
	}
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess2.ID, Text: "after-delete"}); !errors.Is(err, ErrProxyNotReady) {
		t.Fatalf("P1-02: SendMessage after agent DELETE MUST fail with ErrProxyNotReady, got %v", err)
	}
}

func TestR5_P1_03_P1_04_P1_07_P1_08_PostAckTriggerQueueLinkRedactionAndDuplicateTerminal(t *testing.T) {
	ctx := context.Background()
	mgr, db, evBus, _, dataDir := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r5-core", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	// ---- P1-07 via runner:updated broadcast: log-prefixed nested JSON & GIAN_*_KEY redacted! ----
	runnerCh, unsub := evBus.Subscribe("runner:updated", 4)
	defer unsub()
	mgr.handleProxyNotification(&proxy.Notification{
		Method:    proxy.NotifyRuntimeError,
		FrameType: proxy.FrameProcessRuntimeError,
		Data: proxy.RuntimeErrorData{
			DomainCode: "INTERNAL",
			Message:    `[proxy] err: {"GIAN_CUSTOM_KEY":"SECRET_RUNNER_1","nested":"{\"GIAN_SIGNING_KEY\":\"SECRET_RUNNER_2\"}"}`,
			Details: map[string]any{
				"GIAN_EXTRA_KEY": "SECRET_RUNNER_3",
				"log":            `[node] fatal: {"GIAN_INNER_KEY":"SECRET_RUNNER_4"}`,
			},
		},
	})
	select {
	case ev := <-runnerCh:
		rawEv, _ := json.Marshal(ev.Payload)
		for _, marker := range []string{"SECRET_RUNNER_1", "SECRET_RUNNER_2", "SECRET_RUNNER_3", "SECRET_RUNNER_4"} {
			if strings.Contains(string(rawEv), marker) {
				t.Fatalf("P1-07: runner:updated leaked secret %q in: %s", marker, string(rawEv))
			}
		}
	case <-time.After(time.Second):
		t.Fatal("P1-07: expected runner:updated event on bus")
	}

	// ---- P1-03: SQLite trigger rejecting post-ACK resolved update MUST propagate error (never return resolving, nil)! ----
	ls := mgr.getLiveSession(sess.ID)
	ls.activeTurnID = "turn-r5-p103"
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO turns (id, session_id, turn_number, status, input_json) VALUES ('turn-r5-p103', ?, 1, 'running', '[]')`, sess.ID)
	_, _ = db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, turn_id, turn_number, category, description, subject_json, native_options_json, status, revision)
		VALUES ('inter-r5-p103', ?, 'turn-r5-p103', 1, 'command', 'Run', '{}', '[{"optionId":"allow_once","label":"Once","kind":"allow_once"}]', 'pending', 1)
	`, sess.ID)
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER block_resolved_update BEFORE UPDATE ON proxy_interactions
		WHEN NEW.status = 'resolved'
		BEGIN
			SELECT RAISE(ABORT, 'injected post-ack SQL failure');
		END
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}
	if _, err := mgr.RespondInteraction(ctx, RespondInteractionInput{
		SessionID: sess.ID, InteractionID: "inter-r5-p103", Decision: "allow_once", NativeOptionID: "allow_once",
	}); err == nil {
		t.Fatal("P1-03: post-ACK SQL failure MUST return non-nil error instead of (resolving, nil)!")
	}
	// Verify durable resolving state preserved, then drop trigger and retry cleanly!
	interCheck, _ := mgr.GetInteraction(ctx, "inter-r5-p103")
	if interCheck.Status != "resolving" {
		t.Fatalf("P1-03: expected durable status=resolving after failed finalize, got %q", interCheck.Status)
	}
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER block_resolved_update`)
	resolved, err := mgr.RespondInteraction(ctx, RespondInteractionInput{
		SessionID: sess.ID, InteractionID: "inter-r5-p103", Decision: "allow_once", NativeOptionID: "allow_once",
	})
	if err != nil || resolved.Status != "resolved" {
		t.Fatalf("P1-03: retry after SQL recovery failed: %+v err=%v", resolved, err)
	}

	// ---- P1-08: Duplicate terminal transition on an already-terminal turn MUST return nil (idempotent)! ----
	if err := mgr.finishTurnTransactionInternal(ctx, sess.ID, "turn-r5-p103", "done", "completed", "", "", false); err != nil {
		t.Fatalf("P1-08: first terminal transition failed: %v", err)
	}
	if err := mgr.finishTurnTransactionInternal(ctx, sess.ID, "turn-r5-p103", "done", "completed", "", "", false); err != nil {
		t.Fatalf("P1-08: second (duplicate) terminal transition MUST return nil, got %v", err)
	}

	// ---- P1-04: Queue claim & tool_deliveries share ONE deliveryID; post-ACK delete failure NEVER duplicates after restart! ----
	qEntry, _, _, err := mgr.AddQueue(ctx, sess.ID, "deliver-once-only", nil, nil, nil, "")
	if err != nil {
		t.Fatalf("AddQueue: %v", err)
	}
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER block_queue_delete BEFORE DELETE ON queue_entries
		BEGIN
			SELECT RAISE(ABORT, 'injected post-ack queue delete failure');
		END
	`); err != nil {
		t.Fatalf("create queue delete trigger: %v", err)
	}
	if _, _, _, err := mgr.SendQueueNow(ctx, sess.ID, nil); err == nil {
		t.Fatal("P1-04: expected SendQueueNow to surface post-ACK queue delete error")
	}
	var claimCount, joinedDeliveryCount int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM queue_entry_claims WHERE queue_id = ?`, qEntry.ID).Scan(&claimCount)
	_ = db.Reader().QueryRowContext(ctx, `
		SELECT COUNT(*) FROM queue_entry_claims qec
		INNER JOIN tool_deliveries td ON td.id = qec.delivery_id AND td.queue_id = qec.queue_id
		WHERE qec.queue_id = ?
	`, qEntry.ID).Scan(&joinedDeliveryCount)
	if claimCount != 1 || joinedDeliveryCount != 1 {
		t.Fatalf("P1-04: queue claim MUST share exact delivery_id with tool_deliveries! claims=%d joined=%d", claimCount, joinedDeliveryCount)
	}

	// Drop trigger and restart Manager: startup reconciliation MUST retire the already-dispatched queue entry (claims=0, queued=0)!
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER block_queue_delete`)
	restarted, err := NewManager(ctx, ManagerOptions{DB: db, DataDir: dataDir})
	if err != nil {
		t.Fatalf("P1-04: NewManager restart failed: %v", err)
	}
	defer func() { _ = restarted.Close(ctx) }()

	var afterClaims, afterQueued int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM queue_entry_claims WHERE queue_id = ?`, qEntry.ID).Scan(&afterClaims)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM queue_entries WHERE id = ?`, qEntry.ID).Scan(&afterQueued)
	if afterClaims != 0 || afterQueued != 0 {
		t.Fatalf("P1-04: ACKed queue item reverted to queued after restart! claims=%d queued=%d", afterClaims, afterQueued)
	}
}

func TestR6_P0_01_LegacyBareACPActionIDScopeEscalationRejected(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r6-p001", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	ls := mgr.getLiveSession(sess.ID)
	ls.activeTurnID = "turn-r6-p001"
	ls.activeTurnNumber = 1
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO turns (id, session_id, turn_number, status, input_json) VALUES ('turn-r6-p001', ?, 1, 'running', '[]')`, sess.ID)

	// 1. Live provider notification advertising bare action ID "allow_always" WITHOUT permissionOptionKinds!
	ok, err := mgr.handleInteractionRequested(ctx, sess, &proxy.Notification{
		SessionID: sess.ID,
		StreamID:  ls.streamID,
		TurnID:    "turn-r6-p001",
	}, proxy.InteractionRequestedData{
		InteractionID: "inter-r6-bare",
		Presentation:  proxy.InteractionPresentation{Kind: "approval"},
		Title:         "Run tool",
		Actions: []proxy.InteractionAction{
			{ID: "allow_always", Label: "Always allow"},
			{ID: "reject_once", Label: "Reject"},
		},
		Context: map[string]any{}, // NO permissionOptionKinds!
	}, ls.kindReg)
	if err != nil || !ok {
		t.Fatalf("expected handleInteractionRequested to persist inter-r6-bare: %v", err)
	}
	inter, err := mgr.GetInteraction(ctx, "inter-r6-bare")
	if err != nil {
		t.Fatalf("GetInteraction: %v", err)
	}
	if len(inter.NativeOptions) < 1 || inter.NativeOptions[0].Kind != "allow_always" {
		t.Fatalf("P0-01 (R6): expected bare action ID allow_always normalized to kind=allow_always, got %+v", inter.NativeOptions)
	}
	// Attempting allow_once (with OR without native_option_id) MUST be rejected!
	if _, err := mgr.RespondInteraction(ctx, RespondInteractionInput{
		SessionID: sess.ID, InteractionID: "inter-r6-bare", Decision: "allow_once", NativeOptionID: "allow_always",
	}); !errors.Is(err, ErrInvalidArgument) {
		t.Fatalf("P0-01 (R6): allow_once + bare allow_always MUST fail with ErrInvalidArgument, got %v", err)
	}
	if _, err := mgr.RespondInteraction(ctx, RespondInteractionInput{
		SessionID: sess.ID, InteractionID: "inter-r6-bare", Decision: "allow_once",
	}); !errors.Is(err, ErrInvalidArgument) {
		t.Fatalf("P0-01 (R6): allow_once (omitted native_option_id) against bare allow_always MUST fail with ErrInvalidArgument, got %v", err)
	}

	// 2. Even a legacy pre-existing DB row storing kind="other" with optionId="allow_always" MUST reject allow_once!
	_, _ = db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, turn_id, turn_number, category, description, subject_json, native_options_json, status, revision)
		VALUES ('inter-r6-legacy', ?, 'turn-r6-p001', 1, 'command', 'Legacy', '{}',
		        '[{"optionId":"allow_always","label":"Always","kind":"other"}]', 'pending', 1)
	`, sess.ID)
	if _, err := mgr.RespondInteraction(ctx, RespondInteractionInput{
		SessionID: sess.ID, InteractionID: "inter-r6-legacy", Decision: "allow_once", NativeOptionID: "allow_always",
	}); !errors.Is(err, ErrInvalidArgument) {
		t.Fatalf("P0-01 (R6): legacy kind=other + optionId=allow_always with allow_once MUST fail, got %v", err)
	}
	// Exact matching allow_session succeeds cleanly!
	res, err := mgr.RespondInteraction(ctx, RespondInteractionInput{
		SessionID: sess.ID, InteractionID: "inter-r6-legacy", Decision: "allow_session", NativeOptionID: "allow_always",
	})
	if err != nil || res.Status != "resolved" {
		t.Fatalf("P0-01 (R6): matching allow_session should succeed, got %+v err=%v", res, err)
	}
}

func TestR6_P0_02_AgentTupleValidationAndAtomicSessionRebind(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r6-p002", Path: t.TempDir()})
	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)

	// Repro 2: Creating an agent with conflicting (plugin=codex, executor=kimi) MUST fail with 400!
	badCreate := httptest.NewRecorder()
	mux.ServeHTTP(badCreate, httptest.NewRequest("POST", "/api/agents", strings.NewReader(
		fmt.Sprintf(`{"name":"Mismatch","plugin_id":"codex","executor":"kimi","home_mode":"custom","home_path":%q}`, t.TempDir()),
	)))
	if badCreate.Code != http.StatusBadRequest {
		t.Fatalf("P0-02 (R6): conflicting (plugin=codex, executor=kimi) create MUST return 400, got %d: %s", badCreate.Code, badCreate.Body.String())
	}

	agA, _ := db.Agents().Create(ctx, storage.Agent{ID: "r6-agA", Name: "A", PluginID: "codex", Executor: "codex", HomeMode: "custom", HomePath: t.TempDir(), Enabled: true})
	agB, _ := db.Agents().Create(ctx, storage.Agent{ID: "r6-agB", Name: "B", PluginID: "codex", Executor: "codex", HomeMode: "custom", HomePath: t.TempDir(), Enabled: true})

	// Updating an existing codex agent to executor=kimi MUST fail with 400!
	badPatch := httptest.NewRecorder()
	mux.ServeHTTP(badPatch, httptest.NewRequest("PATCH", "/api/agents/"+agA.ID, strings.NewReader(`{"executor":"kimi"}`)))
	if badPatch.Code != http.StatusBadRequest {
		t.Fatalf("P0-02 (R6): conflicting executor update MUST return 400, got %d: %s", badPatch.Code, badPatch.Body.String())
	}

	// Repro 1: Attach live session on Agent A -> rebind while turn active MUST fail -> rebind when idle MUST detach Agent A!
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, AgentID: &agA.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession agA: %v", err)
	}
	ls := mgr.getLiveSession(sess.ID)
	ls.activeTurnID = "active-t1"
	busyRebind := httptest.NewRecorder()
	mux.ServeHTTP(busyRebind, httptest.NewRequest("POST", "/api/sessions/"+sess.ID+"/rebind-agent", strings.NewReader(`{"agent_id":"`+agB.ID+`"}`)))
	if busyRebind.Code != http.StatusConflict {
		t.Fatalf("P0-02 (R6): rebind while turn active MUST return 409, got %d: %s", busyRebind.Code, busyRebind.Body.String())
	}
	ls.activeTurnID = ""

	okRebind := httptest.NewRecorder()
	mux.ServeHTTP(okRebind, httptest.NewRequest("POST", "/api/sessions/"+sess.ID+"/rebind-agent", strings.NewReader(`{"agent_id":"`+agB.ID+`"}`)))
	if okRebind.Code != http.StatusOK {
		t.Fatalf("P0-02 (R6): idle rebind expected 200, got %d: %s", okRebind.Code, okRebind.Body.String())
	}
	if mgr.getLiveSession(sess.ID) != nil {
		t.Fatal("P0-02 (R6): rebind retained stale live Agent A handle!")
	}
	// Subsequent SendMessage MUST NOT execute on stale Agent A (must fail closed with ErrProxyNotReady)!
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess.ID, Text: "must-not-run-on-agA"}); !errors.Is(err, ErrProxyNotReady) {
		t.Fatalf("P0-02 (R6): SendMessage after rebind MUST fail with ErrProxyNotReady instead of running on stale Agent A, got %v", err)
	}
}

func TestR6_P1_01_TurnSendSerializedAgainstDestructiveGitDrop(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsDir := t.TempDir()
	wtDir := t.TempDir()
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r6-p101", Path: wsDir})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	_, _ = db.Writer().ExecContext(ctx, `
		UPDATE sessions SET worktree_path = ?, worktree_branch = 'feat/r6-wt', base_branch = 'main', revision = 1 WHERE id = ?
	`, wtDir, sess.ID)

	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)

	fakeBin := t.TempDir()
	startedFile := filepath.Join(t.TempDir(), "r6-drop-started")
	realWT, _ := filepath.EvalSymlinks(wtDir)
	fakeGit := fmt.Sprintf(`#!/bin/sh
case "$*" in
  *"worktree list --porcelain"*)
    printf 'worktree %%s\nworktree %%s\nbranch refs/heads/feat/r6-wt\n' %q %q
    exit 0
    ;;
  *"rev-parse --abbrev-ref HEAD"*)
    echo "feat/r6-wt"
    exit 0
    ;;
  *"worktree remove"*)
    touch %q
    sleep 0.25
    exit 0
    ;;
  *)
    exit 0
    ;;
esac
`, wsDir, realWT, startedFile)
	_ = os.WriteFile(filepath.Join(fakeBin, "git"), []byte(fakeGit), 0o755)
	t.Setenv("PATH", fakeBin+string(os.PathListSeparator)+os.Getenv("PATH"))

	// Case A: Start slow git drop, fire concurrent SendMessage -> drop completes first, SendMessage sees discarded & fails!
	dropDone := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest("POST", "/api/sessions/"+sess.ID+"/drop", strings.NewReader(`{"expected_session_revision":1}`)))
		dropDone <- rec
	}()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(startedFile); err == nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	sendErrCh := make(chan error, 1)
	go func() {
		_, sErr := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess.ID, Text: "race-during-drop", Busy: "fail"})
		sendErrCh <- sErr
	}()

	dropRec := <-dropDone
	sendErr := <-sendErrCh
	if dropRec.Code != http.StatusOK {
		t.Fatalf("P1-01 (R6): drop expected 200, got %d: %s", dropRec.Code, dropRec.Body.String())
	}
	if !errors.Is(sendErr, ErrConflict) {
		t.Fatalf("P1-01 (R6): concurrent SendMessage during/after drop MUST fail with ErrConflict, got %v", sendErr)
	}
	fresh, _ := mgr.GetSession(ctx, sess.ID)
	if fresh.Status == "running" {
		t.Fatalf("P1-01 (R6): session must NOT remain running after discarded drop! status=%q", fresh.Status)
	}

	// Case B: Active turn on another session MUST reject drop with 409!
	sess2, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession sess2: %v", err)
	}
	_, _ = db.Writer().ExecContext(ctx, `UPDATE sessions SET worktree_path = ?, worktree_branch = 'feat/r6-wt' WHERE id = ?`, wtDir, sess2.ID)
	mgr.getLiveSession(sess2.ID).activeTurnID = "turn-busy"
	recBusy := httptest.NewRecorder()
	mux.ServeHTTP(recBusy, httptest.NewRequest("POST", "/api/sessions/"+sess2.ID+"/drop", strings.NewReader(`{}`)))
	if recBusy.Code != http.StatusConflict {
		t.Fatalf("P1-01 (R6): drop while turn active MUST return 409, got %d: %s", recBusy.Code, recBusy.Body.String())
	}
}

func TestR6_P1_02_HomeChangeReconcileDisabledAgentAndIdleClientUninstall(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r6-p102", Path: t.TempDir()})
	ag1, _ := db.Agents().Create(ctx, storage.Agent{ID: "r6-ag1", Name: "Ag1", PluginID: "codex", Executor: "codex", HomeMode: "custom", HomePath: t.TempDir(), Enabled: true})
	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)

	// Repro 1: Start an active turn on ag1, then PATCH HOME -> active session/turn/delivery MUST reconcile cleanly!
	sess1, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, AgentID: &ag1.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession sess1: %v", err)
	}
	recTurn, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess1.ID, Text: "running-before-home-change", Busy: "fail"})
	if err != nil || recTurn.State != "started" {
		t.Fatalf("SendMessage: %+v err=%v", recTurn, err)
	}
	patchHome := httptest.NewRecorder()
	mux.ServeHTTP(patchHome, httptest.NewRequest("PATCH", "/api/agents/"+ag1.ID, strings.NewReader(
		fmt.Sprintf(`{"home_mode":"custom","home_path":%q}`, t.TempDir()),
	)))
	if patchHome.Code != http.StatusOK {
		t.Fatalf("PATCH HOME expected 200, got %d: %s", patchHome.Code, patchHome.Body.String())
	}
	var sSt, tSt, dSt string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM sessions WHERE id = ?`, sess1.ID).Scan(&sSt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM turns WHERE id = ?`, recTurn.TurnID).Scan(&tSt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT state FROM tool_deliveries WHERE id = ?`, recTurn.DeliveryID).Scan(&dSt)
	if sSt == "running" || tSt == "running" || dSt == "running" {
		t.Fatalf("P1-02 (R6): HOME change left running rows! session=%q turn=%q delivery=%q", sSt, tSt, dSt)
	}

	// Repro 2: Disable ag1 -> CreateSession, RecoverSession, SendMessage, and models route MUST all fail closed!
	disableRec := httptest.NewRecorder()
	mux.ServeHTTP(disableRec, httptest.NewRequest("PATCH", "/api/agents/"+ag1.ID, strings.NewReader(`{"enabled":false}`)))
	if disableRec.Code != http.StatusOK {
		t.Fatalf("disable agent expected 200, got %d", disableRec.Code)
	}
	if _, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, AgentID: &ag1.ID, Executor: "codex"}); !errors.Is(err, ErrInvalidArgument) {
		t.Fatalf("P1-02 (R6): CreateSession on disabled agent MUST fail with ErrInvalidArgument, got %v", err)
	}
	if _, err := mgr.RecoverSession(ctx, sess1.ID); !errors.Is(err, ErrInvalidArgument) {
		t.Fatalf("P1-02 (R6): RecoverSession on disabled agent MUST fail with ErrInvalidArgument, got %v", err)
	}
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess1.ID, Text: "blocked"}); !errors.Is(err, ErrInvalidArgument) {
		t.Fatalf("P1-02 (R6): SendMessage on disabled agent MUST fail with ErrInvalidArgument, got %v", err)
	}
	modRec := httptest.NewRecorder()
	mux.ServeHTTP(modRec, httptest.NewRequest("GET", "/api/proxy/codex/models?agent="+ag1.ID, nil))
	if modRec.Code != http.StatusForbidden {
		t.Fatalf("P1-02 (R6): models on disabled agent MUST return 403, got %d: %s", modRec.Code, modRec.Body.String())
	}

	// Repro 3: Delete last shared session -> idle cached shared client MUST still be closed by StopPluginClients / uninstall!
	ag2, _ := db.Agents().Create(ctx, storage.Agent{ID: "r6-ag2", Name: "Ag2", PluginID: "codex", Executor: "codex", HomeMode: "custom", HomePath: t.TempDir(), Enabled: true})
	sess2, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, AgentID: &ag2.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession sess2: %v", err)
	}
	cachedClient, ok := mgr.supervisor.Get(agentSupervisorKey(ag2.ID))
	if !ok || cachedClient.IsClosed() {
		t.Fatal("expected cached shared client under agent:r6-ag2")
	}
	if err := mgr.DeleteSession(ctx, sess2.ID, nil); err != nil {
		t.Fatalf("DeleteSession sess2: %v", err)
	}
	// Now m.live has ZERO sessions for ag2, while cachedClient is still alive in supervisor!
	mgr.StopPluginClients(ctx, "codex")
	if !cachedClient.IsClosed() {
		t.Fatal("P1-02 (R6): StopPluginClients left idle cached shared client alive after last session deletion!")
	}
	if _, stillPresent := mgr.supervisor.Get(agentSupervisorKey(ag2.ID)); stillPresent {
		t.Fatal("P1-02 (R6): idle cached shared client still registered in supervisor after plugin stop!")
	}
}

func TestR6_P1_03_InteractionResolvedNotificationAtomicRollback(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r6-p103", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	ls := mgr.getLiveSession(sess.ID)
	ls.activeTurnID = "turn-r6-p103"
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO turns (id, session_id, turn_number, status, input_json) VALUES ('turn-r6-p103', ?, 1, 'running', '[]')`, sess.ID)
	_, _ = db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'pending' WHERE id = ?`, sess.ID)
	_, _ = db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, turn_id, turn_number, category, description, subject_json, native_options_json, status, revision)
		VALUES ('inter-r6-notif', ?, 'turn-r6-p103', 1, 'command', 'Run', '{}', '[{"optionId":"allow_once","label":"Once","kind":"allow_once"}]', 'pending', 1)
	`, sess.ID)
	_, _ = db.Writer().ExecContext(ctx, `
		INSERT INTO inbox_items (id, generation, revision, source_kind, status, unread, target_json, display_json)
		VALUES ('approval:inter-r6-notif', 1, 1, 'session.approval', 'pending', 1, '{}', '{}')
	`)
	// Inject trigger blocking inbox_items update!
	_, _ = db.Writer().ExecContext(ctx, `
		CREATE TRIGGER block_r6_inbox_update BEFORE UPDATE ON inbox_items
		BEGIN
			SELECT RAISE(ABORT, 'injected inbox failure');
		END
	`)

	// Fire provider interaction.resolved notification -> ENTIRE tx MUST roll back (not resolved:pending:running)!
	mgr.handleProxyNotification(&proxy.Notification{
		Client:    ls.client,
		Method:    proxy.NotifyInteractionResolved,
		FrameType: proxy.FrameInteractionResolved,
		Scope:     proxy.ScopeTurn,
		SessionID: sess.ID,
		StreamID:  ls.streamID,
		TurnID:    "turn-r6-p103",
		Data:      proxy.InteractionResolvedData{InteractionID: "inter-r6-notif", Outcome: "responded", ActionID: "allow_once"},
	})
	var interSt, inboxSt, sessSt string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = 'inter-r6-notif'`).Scan(&interSt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM inbox_items WHERE id = 'approval:inter-r6-notif'`).Scan(&inboxSt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM sessions WHERE id = ?`, sess.ID).Scan(&sessSt)
	if interSt != "pending" || inboxSt != "pending" || sessSt != "pending" {
		t.Fatalf("P1-03 (R6): interaction.resolved partial commit! inter=%q inbox=%q sess=%q (expected all pending)", interSt, inboxSt, sessSt)
	}

	// Drop trigger -> retrying RespondInteraction MUST succeed (NOT ErrAlreadyResolved)!
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER block_r6_inbox_update`)
	resolved, err := mgr.RespondInteraction(ctx, RespondInteractionInput{
		SessionID: sess.ID, InteractionID: "inter-r6-notif", Decision: "allow_once", NativeOptionID: "allow_once",
	})
	if err != nil || resolved.Status != "resolved" {
		t.Fatalf("P1-03 (R6): retry after inbox trigger dropped failed: %+v err=%v", resolved, err)
	}
}

func TestR6_P1_04_AmbiguousSteerWithheldAckNotResentAfterRestart(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not available")
	}
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "r6-p104.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	markerFile := filepath.Join(t.TempDir(), "steer-received.marker")
	scriptPath := filepath.Join(t.TempDir(), "steer-no-ack.mjs")
	script := fmt.Sprintf(`
import fs from 'node:fs';
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: req.id,
      result: {
        protocol: { name: 'gian.proxy', version: '2.2' },
        plugin: { id: 'codex', version: '1.0.0', displayName: 'Codex' },
        process: { scope: 'shared' },
        capabilities: { 'turn.steer': 1 },
        auth: { state: 'authenticated' }
      }
    }) + '\n');
  } else if (req.method === 'catalog.list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { catalogRevision: 'rev1', configOptions: [], slashCommands: [] } }) + '\n');
  } else if (req.method === 'session.create') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: req.id,
      result: { session: { id: req.params.sessionId, streamId: 'st-' + req.params.sessionId, state: 'idle' } }
    }) + '\n');
  } else if (req.method === 'turn.start') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { accepted: true, turnId: req.params.turnId } }) + '\n');
  } else if (req.method === 'turn.steer') {
    fs.writeFileSync(%q, 'received');
    // Deliberately withhold ACK so Host times out with ambiguous steer outcome!
  }
});
`, markerFile)
	_ = os.WriteFile(scriptPath, []byte(script), 0o755)

	mgr, err := NewManager(ctx, ManagerOptions{
		DB: db, DataDir: dataDir,
		ProxySpawner: func(_ context.Context, _ storage.Session, wsPath string) (proxy.SpawnSpec, error) {
			return proxy.SpawnSpec{
				Command: nodeBin, Args: []string{scriptPath}, WorkDir: wsPath, HostVersion: "0.8.0-test",
				EnvOptions: proxy.ProxyEnvOptions{PluginID: "codex", PluginDataDir: filepath.Join(dataDir, "pd")},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r6-p104", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess.ID, Text: "turn-1", Busy: "fail"}); err != nil {
		t.Fatalf("SendMessage turn-1: %v", err)
	}
	qEntry, _, _, err := mgr.AddQueue(ctx, sess.ID, "steer-once-only", nil, nil, nil, "")
	if err != nil {
		t.Fatalf("AddQueue: %v", err)
	}

	tCtx, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
	defer cancel()
	if _, _, _, err := mgr.SendQueueNow(tCtx, sess.ID, nil); err == nil {
		t.Fatal("P1-04 (R6): expected steer timeout error when proxy withholds ACK")
	}
	if _, err := os.Stat(markerFile); err != nil {
		t.Fatalf("P1-04 (R6): expected real Node proxy to have received turn.steer marker: %v", err)
	}
	var claims, matchedDel int
	var delState string
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM queue_entry_claims WHERE queue_id = ?`, qEntry.ID).Scan(&claims)
	_ = db.Reader().QueryRowContext(ctx, `
		SELECT COUNT(*), COALESCE(MAX(td.state), '')
		FROM queue_entry_claims qec INNER JOIN tool_deliveries td ON td.id = qec.delivery_id
		WHERE qec.queue_id = ?
	`, qEntry.ID).Scan(&matchedDel, &delState)
	if claims != 1 || matchedDel != 1 || delState != "ambiguous" {
		t.Fatalf("P1-04 (R6): expected claims=1 matchedDel=1 state=ambiguous, got claims=%d matchedDel=%d state=%q", claims, matchedDel, delState)
	}

	// Restart reconciliation MUST NOT revert the ambiguous steer back to queued for duplicate redelivery!
	restarted, err := NewManager(ctx, ManagerOptions{DB: db, DataDir: dataDir})
	if err != nil {
		t.Fatalf("restart NewManager: %v", err)
	}
	defer func() { _ = restarted.Close(ctx) }()
	var afterClaims, afterQueued int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM queue_entry_claims WHERE queue_id = ?`, qEntry.ID).Scan(&afterClaims)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM queue_entries WHERE id = ?`, qEntry.ID).Scan(&afterQueued)
	if afterClaims != 0 || afterQueued != 0 {
		t.Fatalf("P1-04 (R6): ambiguous steer reverted to queued after restart! claims=%d queued=%d", afterClaims, afterQueued)
	}
}

func TestR6_P1_05_PreDispatchInputSkillCapabilityPreservesUnsentQueueItem(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not available")
	}
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "r6-p105.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	// Real Node proxy that does NOT advertise input.skill capability!
	scriptPath := filepath.Join(t.TempDir(), "no-skill-proxy.mjs")
	script := `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: req.id,
      result: {
        protocol: { name: 'gian.proxy', version: '2.2' },
        plugin: { id: 'codex', version: '1.0.0', displayName: 'Codex' },
        process: { scope: 'shared' },
        capabilities: {},
        auth: { state: 'authenticated' }
      }
    }) + '\n');
  } else if (req.method === 'catalog.list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { catalogRevision: 'rev1', configOptions: [], slashCommands: [] } }) + '\n');
  } else if (req.method === 'session.create') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: req.id,
      result: { session: { id: req.params.sessionId, streamId: 'st-' + req.params.sessionId, state: 'idle' } }
    }) + '\n');
  }
});
`
	_ = os.WriteFile(scriptPath, []byte(script), 0o755)
	mgr, err := NewManager(ctx, ManagerOptions{
		DB: db, DataDir: dataDir,
		ProxySpawner: func(_ context.Context, _ storage.Session, wsPath string) (proxy.SpawnSpec, error) {
			return proxy.SpawnSpec{
				Command: nodeBin, Args: []string{scriptPath}, WorkDir: wsPath, HostVersion: "0.8.0-test",
				EnvOptions: proxy.ProxyEnvOptions{PluginID: "codex", PluginDataDir: filepath.Join(dataDir, "pd")},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	// It stays open next to the restarted one below. Creating a session starts the queue already.
	StopQueueRunner(mgr)
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r6-p105", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	qEntry, _, _, err := mgr.AddQueue(ctx, sess.ID, "use skill", []proxy.InputItem{{Type: "skill", Name: "my-skill"}}, nil, nil, "")
	if err != nil {
		t.Fatalf("AddQueue: %v", err)
	}
	if _, _, _, err := mgr.SendQueueNow(ctx, sess.ID, nil); !errors.Is(err, proxy.ErrPreDispatch) || !errors.Is(err, proxy.ErrCapabilityNotSupported) {
		t.Fatalf("P1-05 (R6): expected proxy.ErrPreDispatch + proxy.ErrCapabilityNotSupported, got %v", err)
	}
	var delState string
	var claims int
	_ = db.Reader().QueryRowContext(ctx, `SELECT state FROM tool_deliveries WHERE queue_id = ? ORDER BY created_at DESC LIMIT 1`, qEntry.ID).Scan(&delState)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM queue_entry_claims WHERE queue_id = ?`, qEntry.ID).Scan(&claims)
	if delState != "pre_dispatch_failed" || claims != 0 {
		t.Fatalf("P1-05 (R6): expected delivery=pre_dispatch_failed and claims=0, got state=%q claims=%d", delState, claims)
	}
	// Startup reconciliation MUST preserve the unsent queued prompt (queued == 1)!
	restarted, err := NewManager(ctx, ManagerOptions{DB: db, DataDir: dataDir})
	if err != nil {
		t.Fatalf("restart NewManager: %v", err)
	}
	defer func() { _ = restarted.Close(ctx) }()
	var queuedAfter int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM queue_entries WHERE id = ?`, qEntry.ID).Scan(&queuedAfter)
	if queuedAfter != 1 {
		t.Fatalf("P1-05 (R6): unsent queue item deleted by startup recovery! queued=%d", queuedAfter)
	}
}

func TestR6_P1_07_RunnerUpdatedGenericSensitiveKeysRedacted(t *testing.T) {
	_, _, evBus, _, _ := newTestSessionEnv(t, "")
	mgr, _, bus2, _, _ := newTestSessionEnv(t, "")
	_ = evBus
	ch, unsub := bus2.Subscribe("runner:updated", 4)
	defer unsub()
	mgr.handleProxyNotification(&proxy.Notification{
		Method:    proxy.NotifyRuntimeError,
		FrameType: proxy.FrameProcessRuntimeError,
		Data: proxy.RuntimeErrorData{
			DomainCode: "INTERNAL",
			Message:    `[proxy] auth fail TENANT_KEY=SECRET_R6_TENANT DECRYPTION_KEY=SECRET_R6_DECRYPT`,
			Details: map[string]any{
				"TENANT_KEY":     "SECRET_R6_STRUCT_TENANT",
				"DECRYPTION_KEY": "SECRET_R6_STRUCT_DECRYPT",
				"safeHint":       "visible",
			},
		},
	})
	select {
	case ev := <-ch:
		raw, _ := json.Marshal(ev.Payload)
		for _, m := range []string{"SECRET_R6_TENANT", "SECRET_R6_DECRYPT", "SECRET_R6_STRUCT_TENANT", "SECRET_R6_STRUCT_DECRYPT"} {
			if strings.Contains(string(raw), m) {
				t.Fatalf("P1-07 (R6): runner:updated leaked %q in: %s", m, string(raw))
			}
		}
		if !strings.Contains(string(raw), "visible") {
			t.Fatalf("P1-07 (R6): safeHint unexpectedly stripped: %s", string(raw))
		}
	case <-time.After(time.Second):
		t.Fatal("P1-07 (R6): expected runner:updated event")
	}
}

func TestR7_P0_01_ConcurrentHomeUpdateRejectsStaleAttach(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "r7-p001.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r7-p001", Path: t.TempDir()})
	home1 := t.TempDir()
	home2 := t.TempDir()
	ag, _ := db.Agents().Create(ctx, storage.Agent{
		ID: "r7-ag-race", Name: "Race Agent", PluginID: "codex", Executor: "codex", HomeMode: "custom", HomePath: home1, Enabled: true,
	})

	resolvedHomeCh := make(chan struct{})
	resumeAttachCh := make(chan struct{})
	mgr, err := NewManager(ctx, ManagerOptions{
		DB: db, DataDir: dataDir,
		ProxySpawner: func(sCtx context.Context, sess storage.Session, wsPath string) (proxy.SpawnSpec, error) {
			var agHome string
			if sess.AgentID != nil && *sess.AgentID != "" {
				if a, aErr := db.Agents().Get(sCtx, *sess.AgentID); aErr == nil {
					agHome = a.HomePath
				}
			}
			// Pause right after resolving original HOME1!
			close(resolvedHomeCh)
			<-resumeAttachCh
			return proxy.SpawnSpec{
				Command: os.Args[0], Args: []string{"-test.run=^TestSessionProxyHelperProcess$"},
				WorkDir: wsPath, HostVersion: "0.8.0-test",
				EnvOptions: proxy.ProxyEnvOptions{
					PluginID: "codex", PluginDataDir: filepath.Join(dataDir, "pd"), AgentHome: agHome,
					ExtraOverrides: map[string]string{"GIAN_TEST_SESSION_PROXY": "1"},
				},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)

	createErrCh := make(chan error, 1)
	go func() {
		_, cErr := mgr.CreateSession(ctx, CreateSessionInput{
			ID: "r7-stale-sess", WorkspaceID: &wsRow.ID, AgentID: &ag.ID, Executor: "codex",
		})
		createErrCh <- cErr
	}()

	// Wait until attach resolved HOME1, then complete HOME PATCH to HOME2!
	<-resolvedHomeCh
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("PATCH", "/api/agents/"+ag.ID, strings.NewReader(
		fmt.Sprintf(`{"home_mode":"custom","home_path":%q}`, home2),
	)))
	if rec.Code != http.StatusOK {
		t.Fatalf("HOME PATCH expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	// Resume the paused attach!
	close(resumeAttachCh)

	cErr := <-createErrCh
	if !errors.Is(cErr, ErrConflict) {
		t.Fatalf("P0-01 (R7): stale attach after concurrent HOME PATCH MUST fail with ErrConflict, got %v", cErr)
	}
	if mgr.getLiveSession("r7-stale-sess") != nil {
		t.Fatal("P0-01 (R7): stale HOME1 proxy was published into m.live!")
	}
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: "r7-stale-sess", Text: "must-fail"}); err == nil {
		t.Fatal("P0-01 (R7): SendMessage MUST NOT succeed on stale-HOME session!")
	}
}

func TestR7_P0_02_ParentRebindClosesSidechatAndBlocksStaleAgentSend(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r7-p002", Path: t.TempDir()})
	agA, _ := db.Agents().Create(ctx, storage.Agent{ID: "r7-sc-agA", Name: "A", PluginID: "codex", Executor: "codex", HomeMode: "custom", HomePath: t.TempDir(), Enabled: true})
	agB, _ := db.Agents().Create(ctx, storage.Agent{ID: "r7-sc-agB", Name: "B", PluginID: "codex", Executor: "codex", HomeMode: "custom", HomePath: t.TempDir(), Enabled: true})

	parent, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, AgentID: &agA.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession parent: %v", err)
	}
	sc, err := mgr.CreateSidechat(ctx, parent.ID, "r7-sc-1")
	if err != nil {
		t.Fatalf("CreateSidechat: %v", err)
	}

	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)

	// Rebind idle parent session from Agent A -> Agent B (200).
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("POST", "/api/sessions/"+parent.ID+"/rebind-agent", strings.NewReader(`{"agent_id":"`+agB.ID+`"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("P0-02 (R7): parent rebind expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	// Dependent SideChat MUST be closed in SQLite and detached from m.live!
	if mgr.getLiveSession(sc.ID) != nil {
		t.Fatal("P0-02 (R7): SideChat retained stale Agent A live route after parent rebind!")
	}
	// Sending through SideChat MUST fail closed (never execute on retained Agent A client)!
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sc.ID, Text: "must-fail-stale-agent"}); err == nil {
		t.Fatal("P0-02 (R7): SideChat send MUST fail after parent session rebound to Agent B!")
	}
}

func TestR7_P1_01_GitMergeDropVsConcurrentTerminalTransitionRaceFree(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r7-race", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)

	var wg sync.WaitGroup
	for i := 0; i < 30; i++ {
		tid := fmt.Sprintf("race-turn-%d", i)
		_, _ = db.Writer().ExecContext(ctx, `
			INSERT INTO turns (id, session_id, turn_number, status, input_json) VALUES (?, ?, ?, 'running', '[]')
		`, tid, sess.ID, i+1)
		mgr.liveMu.Lock()
		if ls := mgr.live[sess.ID]; ls != nil {
			ls.activeTurnID = tid
		}
		mgr.liveMu.Unlock()

		wg.Add(3)
		go func(turnID string) {
			defer wg.Done()
			_ = mgr.finishTurnTransactionInternal(ctx, sess.ID, turnID, "completed", "completed", "", "", false)
		}(tid)
		go func() {
			defer wg.Done()
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, httptest.NewRequest("POST", "/api/sessions/"+sess.ID+"/drop", strings.NewReader(`{}`)))
		}()
		go func() {
			defer wg.Done()
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, httptest.NewRequest("POST", "/api/sessions/"+sess.ID+"/merge", strings.NewReader(`{}`)))
		}()
		wg.Wait()
	}
}

func TestR7_P1_02_IntentionalStopReconciliationErrorPropagatedAndRetryable(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r7-p102", Path: t.TempDir()})
	ag, _ := db.Agents().Create(ctx, storage.Agent{ID: "r7-ag-trig", Name: "Trig", PluginID: "codex", Executor: "codex", HomeMode: "custom", HomePath: t.TempDir(), Enabled: true})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, AgentID: &ag.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	recTurn, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess.ID, Text: "hold:active-turn", Busy: "fail"})
	if err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	// Inject SQLite fault rejecting terminal turn update!
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER block_r7_turn_stop BEFORE UPDATE ON turns
		WHEN NEW.status = 'stopped'
		BEGIN
			SELECT RAISE(ABORT, 'injected turn stop failure');
		END
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}

	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)
	newHome := t.TempDir()
	patchBody := fmt.Sprintf(`{"home_mode":"custom","home_path":%q}`, newHome)

	// 1. HOME PATCH MUST propagate error (NOT return 200!) and roll back atomically (no partial session=done / turn=running)!
	failRec := httptest.NewRecorder()
	mux.ServeHTTP(failRec, httptest.NewRequest("PATCH", "/api/agents/"+ag.ID, strings.NewReader(patchBody)))
	if failRec.Code == http.StatusOK {
		t.Fatalf("P1-02 (R7): HOME PATCH MUST NOT return 200 when turn reconciliation fails! body=%s", failRec.Body.String())
	}
	var sSt, tSt, dSt string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM sessions WHERE id = ?`, sess.ID).Scan(&sSt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM turns WHERE id = ?`, recTurn.TurnID).Scan(&tSt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT state FROM tool_deliveries WHERE id = ?`, recTurn.DeliveryID).Scan(&dSt)
	if sSt != "running" || tSt != "running" || dSt != "running" {
		t.Fatalf("P1-02 (R7): partial reconciliation leaked on rollback! session=%q turn=%q delivery=%q", sSt, tSt, dSt)
	}

	// 2. Drop fault trigger and retry exact same HOME PATCH -> MUST succeed 200 and reconcile ALL rows atomically!
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER block_r7_turn_stop`)
	okRec := httptest.NewRecorder()
	mux.ServeHTTP(okRec, httptest.NewRequest("PATCH", "/api/agents/"+ag.ID, strings.NewReader(patchBody)))
	if okRec.Code != http.StatusOK {
		t.Fatalf("P1-02 (R7): retry HOME PATCH after fault removal expected 200, got %d: %s", okRec.Code, okRec.Body.String())
	}
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM sessions WHERE id = ?`, sess.ID).Scan(&sSt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM turns WHERE id = ?`, recTurn.TurnID).Scan(&tSt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT state FROM tool_deliveries WHERE id = ?`, recTurn.DeliveryID).Scan(&dSt)
	if sSt != "done" || tSt != "stopped" || dSt != "stopped" {
		t.Fatalf("P1-02 (R7): retry reconciliation incomplete! session=%q turn=%q delivery=%q", sSt, tSt, dSt)
	}
}

func TestR7_P1_03_InteractionResolvedRollbackDoesNotRecordTranscriptEvent(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r7-p103", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	mgr.liveMu.Lock()
	ls := mgr.live[sess.ID]
	ls.activeTurnID = "turn-r7-p103"
	client := ls.client
	streamID := ls.streamID
	mgr.liveMu.Unlock()

	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO turns (id, session_id, turn_number, status, input_json) VALUES ('turn-r7-p103', ?, 1, 'running', '[]')`, sess.ID)
	_, _ = db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'pending' WHERE id = ?`, sess.ID)
	_, _ = db.Writer().ExecContext(ctx, `
		INSERT INTO proxy_interactions (id, session_id, turn_id, turn_number, category, description, subject_json, native_options_json, status, revision)
		VALUES ('inter-r7-ev', ?, 'turn-r7-p103', 1, 'command', 'Run', '{}', '[{"optionId":"allow_once","label":"Once","kind":"allow_once"}]', 'resolving', 2)
	`, sess.ID)
	_, _ = db.Writer().ExecContext(ctx, `
		INSERT INTO inbox_items (id, generation, revision, source_kind, status, unread, target_json, display_json)
		VALUES ('approval:inter-r7-ev', 1, 1, 'session.approval', 'pending', 1, '{}', '{}')
	`)
	_, _ = db.Writer().ExecContext(ctx, `
		CREATE TRIGGER block_r7_inbox_ev BEFORE UPDATE ON inbox_items
		BEGIN
			SELECT RAISE(ABORT, 'injected inbox rollback');
		END
	`)

	mgr.handleProxyNotification(&proxy.Notification{
		Client:    client,
		Method:    proxy.NotifyInteractionResolved,
		FrameType: proxy.FrameInteractionResolved,
		Scope:     proxy.ScopeTurn,
		SessionID: sess.ID,
		StreamID:  streamID,
		TurnID:    "turn-r7-p103",
		Data:      proxy.InteractionResolvedData{InteractionID: "inter-r7-ev", Outcome: "responded", ActionID: "allow_once"},
	})

	var evCount int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM events WHERE session_id = ? AND turn_id = 'turn-r7-p103'`, sess.ID).Scan(&evCount)
	if evCount != 0 {
		t.Fatalf("P1-03 (R7): interaction.resolved recorded %d transcript events despite SQL rollback!", evCount)
	}
}

func TestR7_P1_04_OversizedFramePreDispatchPreservesUnsentQueuePrompt(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "r7-p104.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	mgr, err := NewManager(ctx, ManagerOptions{
		DB: db, DataDir: dataDir,
		ProxySpawner: func(_ context.Context, _ storage.Session, wsPath string) (proxy.SpawnSpec, error) {
			return proxy.SpawnSpec{
				Command: os.Args[0], Args: []string{"-test.run=^TestSessionProxyHelperProcess$"},
				WorkDir: wsPath, HostVersion: "0.8.0-test",
				MaxLineBytes: 2048,
				EnvOptions: proxy.ProxyEnvOptions{
					PluginID: "codex", PluginDataDir: filepath.Join(dataDir, "pd"),
					ExtraOverrides: map[string]string{"GIAN_TEST_SESSION_PROXY": "1"},
				},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	// It stays open next to the restarted one below. Creating a session starts the queue already.
	StopQueueRunner(mgr)
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r7-p104", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	bigPrompt := strings.Repeat("A", 2200)
	qEntry, _, _, err := mgr.AddQueue(ctx, sess.ID, bigPrompt, nil, nil, nil, "")
	if err != nil {
		t.Fatalf("AddQueue: %v", err)
	}
	if _, _, _, err := mgr.SendQueueNow(ctx, sess.ID, nil); !errors.Is(err, proxy.ErrPreDispatch) {
		t.Fatalf("P1-04 (R7): oversized prompt MUST fail with proxy.ErrPreDispatch, got %v", err)
	}
	var delState string
	var claims int
	_ = db.Reader().QueryRowContext(ctx, `SELECT state FROM tool_deliveries WHERE queue_id = ? ORDER BY created_at DESC LIMIT 1`, qEntry.ID).Scan(&delState)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM queue_entry_claims WHERE queue_id = ?`, qEntry.ID).Scan(&claims)
	if delState != "pre_dispatch_failed" || claims != 0 {
		t.Fatalf("P1-04 (R7): expected state=pre_dispatch_failed and claims=0, got state=%q claims=%d", delState, claims)
	}
	// A crash between the refusal and the release leaves the claim behind.
	if _, err := db.Writer().ExecContext(ctx, `
		INSERT INTO queue_entry_claims (queue_id, session_id, delivery_id)
		SELECT queue_id, session_id, id FROM tool_deliveries WHERE queue_id = ? AND state = 'pre_dispatch_failed'
	`, qEntry.ID); err != nil {
		t.Fatalf("leave the claim behind: %v", err)
	}
	// Startup recovery MUST preserve the unsent oversized queued prompt (postboot queued == 1), free to be sent!
	restarted, err := NewManager(ctx, ManagerOptions{DB: db, DataDir: dataDir})
	if err != nil {
		t.Fatalf("restart NewManager: %v", err)
	}
	defer func() { _ = restarted.Close(ctx) }()
	var postbootQueued int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM queue_entries WHERE id = ?`, qEntry.ID).Scan(&postbootQueued)
	if postbootQueued != 1 {
		t.Fatalf("P1-04 (R7): unsent oversized prompt was deleted by startup recovery! postboot queued=%d", postbootQueued)
	}
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM queue_entry_claims WHERE queue_id = ?`, qEntry.ID).Scan(&claims)
	if claims != 0 {
		t.Fatalf("P1-04 (R7): startup recovery kept %d claims, so the prompt can never be sent", claims)
	}
}

// ============================================================================
// Codex Round 8 Permanent Regression Tests (P1-01..P1-06, P2-01)
// ============================================================================

func TestR8_P1_01_RecoverSessionPausedDuringRebindDoesNotPublishStaleAgent(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "r8-p101.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r8-p101", Path: t.TempDir()})
	agA, _ := db.Agents().Create(ctx, storage.Agent{ID: "r8-ag-a", Name: "A", PluginID: "codex", Executor: "codex", HomeMode: "custom", HomePath: t.TempDir(), Enabled: true})
	agB, _ := db.Agents().Create(ctx, storage.Agent{ID: "r8-ag-b", Name: "B", PluginID: "codex", Executor: "codex", HomeMode: "custom", HomePath: t.TempDir(), Enabled: true})

	var pauseNext atomic.Bool
	entered := make(chan struct{})
	release := make(chan struct{})
	var enteredOnce sync.Once

	mgr, err := NewManager(ctx, ManagerOptions{
		DB: db, DataDir: dataDir,
		ProxySpawner: func(_ context.Context, s storage.Session, wsPath string) (proxy.SpawnSpec, error) {
			home := ""
			if s.AgentID != nil && *s.AgentID != "" {
				if ag, gErr := db.Agents().Get(context.Background(), *s.AgentID); gErr == nil {
					home = ag.HomePath
				}
			}
			if pauseNext.CompareAndSwap(true, false) {
				enteredOnce.Do(func() { close(entered) })
				<-release
			}
			return proxy.SpawnSpec{
				Command: os.Args[0], Args: []string{"-test.run=^TestSessionProxyHelperProcess$"},
				WorkDir: wsPath, HostVersion: "0.8.0-test",
				EnvOptions: proxy.ProxyEnvOptions{
					PluginID: "codex", PluginDataDir: filepath.Join(dataDir, "pd"),
					AgentHome: home,
					ExtraOverrides: map[string]string{
						"GIAN_TEST_SESSION_PROXY":      "1",
						"GIAN_TEST_PROXY_DISABLE_CAPS": "session.replay,session.fork,session.fork.atTurn",
					},
				},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, AgentID: &agA.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	// Detach live handle so RecoverSession must spawn a fresh proxy attach.
	if oldLS := mgr.takeLiveSession(sess.ID); oldLS != nil && oldLS.client != nil {
		_ = oldLS.client.Close(ctx)
	}

	pauseNext.Store(true)
	recErrCh := make(chan error, 1)
	go func() {
		_, rErr := mgr.RecoverSession(ctx, sess.ID)
		recErrCh <- rErr
	}()

	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("P1-01 (R8): RecoverSession did not enter spawner pause gate")
	}

	// Rebind session A -> B while RecoverSession is mid-spawn!
	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)
	rebindReq := httptest.NewRequest("POST", "/api/sessions/"+sess.ID+"/rebind-agent", strings.NewReader(fmt.Sprintf(`{"agent_id":%q}`, agB.ID)))
	rebindRec := httptest.NewRecorder()
	mux.ServeHTTP(rebindRec, rebindReq)
	if rebindRec.Code != http.StatusOK {
		t.Fatalf("P1-01 (R8): rebind A->B expected 200, got %d: %s", rebindRec.Code, rebindRec.Body.String())
	}

	close(release)
	recErr := <-recErrCh
	if recErr == nil || !errors.Is(recErr, ErrConflict) {
		t.Fatalf("P1-01 (R8): paused RecoverSession MUST fail with ErrConflict after concurrent rebind, got: %v", recErr)
	}

	// Live route MUST NOT hold stale Agent A!
	if ls := mgr.getLiveSession(sess.ID); ls != nil {
		t.Fatalf("P1-01 (R8): stale live session published after concurrent rebind! agentID=%q", ls.agentID)
	}

	// Fresh RecoverSession MUST attach cleanly to Agent B and allow SendMessage!
	recovered, err := mgr.RecoverSession(ctx, sess.ID)
	if err != nil {
		t.Fatalf("P1-01 (R8): subsequent RecoverSession on Agent B failed: %v", err)
	}
	if recovered.AgentID == nil || *recovered.AgentID != agB.ID {
		t.Fatalf("P1-01 (R8): expected persisted agent %q, got %v", agB.ID, recovered.AgentID)
	}
	lsB := mgr.getLiveSession(sess.ID)
	if lsB == nil || lsB.agentID != agB.ID {
		t.Fatalf("P1-01 (R8): expected live session bound to Agent B %q, got %+v", agB.ID, lsB)
	}
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess.ID, Text: "hello-b", Busy: "fail"}); err != nil {
		t.Fatalf("P1-01 (R8): SendMessage after clean recovery on Agent B failed: %v", err)
	}
}

func TestR8_P1_02_InFlightSidechatCreateAndResumeAbortedOnParentRebind(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "r8-p102.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	gateDir := t.TempDir()
	createEntered := filepath.Join(gateDir, "create.entered")
	createGate := filepath.Join(gateDir, "create.gate")
	resumeEntered := filepath.Join(gateDir, "resume.entered")
	resumeGate := filepath.Join(gateDir, "resume.gate")
	closeLog := filepath.Join(gateDir, "close.log")

	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r8-p102", Path: t.TempDir()})
	agA, _ := db.Agents().Create(ctx, storage.Agent{ID: "r8-sc-a", Name: "A", PluginID: "codex", Executor: "codex", HomeMode: "custom", HomePath: t.TempDir(), Enabled: true})
	agB, _ := db.Agents().Create(ctx, storage.Agent{ID: "r8-sc-b", Name: "B", PluginID: "codex", Executor: "codex", HomeMode: "custom", HomePath: t.TempDir(), Enabled: true})

	mgr, err := NewManager(ctx, ManagerOptions{
		DB: db, DataDir: dataDir,
		ProxySpawner: func(_ context.Context, s storage.Session, wsPath string) (proxy.SpawnSpec, error) {
			home := ""
			if s.AgentID != nil && *s.AgentID != "" {
				if ag, gErr := db.Agents().Get(context.Background(), *s.AgentID); gErr == nil {
					home = ag.HomePath
				}
			}
			return proxy.SpawnSpec{
				Command: os.Args[0], Args: []string{"-test.run=^TestSessionProxyHelperProcess$"},
				WorkDir: wsPath, HostVersion: "0.8.0-test",
				EnvOptions: proxy.ProxyEnvOptions{
					PluginID: "codex", PluginDataDir: filepath.Join(dataDir, "pd"),
					AgentHome: home,
					ExtraOverrides: map[string]string{
						"GIAN_TEST_SESSION_PROXY":           "1",
						"GIAN_TEST_SIDECHAT_CREATE_ENTERED": createEntered,
						"GIAN_TEST_SIDECHAT_CREATE_GATE":    createGate,
						"GIAN_TEST_SIDECHAT_RESUME_ENTERED": resumeEntered,
						"GIAN_TEST_SIDECHAT_RESUME_GATE":    resumeGate,
						"GIAN_TEST_SIDECHAT_CLOSE_LOG":      closeLog,
					},
				},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	// ---- Subtest 1: In-flight CreateSidechat aborted when parent rebinds A -> B ----
	parent1, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, AgentID: &agA.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession parent1: %v", err)
	}
	createErrCh := make(chan error, 1)
	go func() {
		_, cErr := mgr.CreateSidechat(ctx, parent1.ID, "sc-delay-create")
		createErrCh <- cErr
	}()

	waitFile := func(path string) {
		deadline := time.Now().Add(4 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := os.Stat(path); err == nil {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for marker file %s", path)
	}
	waitFile(createEntered)

	// Rebind parent1 A -> B while sidechat.create is in flight!
	if _, err := mgr.PatchSession(ctx, parent1.ID, SessionPatch{AgentID: &agB.ID}); err != nil {
		t.Fatalf("P1-02 (R8): parent1 rebind A->B failed: %v", err)
	}
	// Release delayed sidechat.create response.
	_ = os.WriteFile(createGate, []byte("go"), 0o600)

	cErr := <-createErrCh
	if cErr == nil || !errors.Is(cErr, ErrConflict) {
		t.Fatalf("P1-02 (R8): in-flight CreateSidechat MUST fail with ErrConflict after parent rebind, got: %v", cErr)
	}
	var scCount int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM sidechat_transients WHERE id = 'sc-delay-create'`).Scan(&scCount)
	if scCount != 0 {
		t.Fatalf("P1-02 (R8): aborted SideChat persisted %d row(s) in sidechat_transients!", scCount)
	}
	if ls := mgr.getLiveSession("sc-delay-create"); ls != nil {
		t.Fatalf("P1-02 (R8): aborted SideChat published stale live route!")
	}
	closeLogBytes, _ := os.ReadFile(closeLog)
	if !strings.Contains(string(closeLogBytes), "sc-delay-create|") {
		t.Fatalf("P1-02 (R8): aborted SideChat did not issue provider sidechat.close cleanup; closeLog=%q", string(closeLogBytes))
	}

	// ---- Subtest 2: In-flight ResumeSidechat aborted when parent rebinds A -> B ----
	parent2, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, AgentID: &agA.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession parent2: %v", err)
	}
	// Create and close a normal SideChat (ID contains "delay" only for resume, so first create immediately without create gate blocking — createGate already exists).
	if _, err := mgr.CreateSidechat(ctx, parent2.ID, "sc-delay-resume"); err != nil {
		t.Fatalf("CreateSidechat for resume test: %v", err)
	}
	if _, _, err := mgr.CloseSidechat(ctx, "sc-delay-resume"); err != nil {
		t.Fatalf("CloseSidechat: %v", err)
	}

	resumeErrCh := make(chan error, 1)
	go func() {
		_, rErr := mgr.ResumeSidechat(ctx, "sc-delay-resume", parent2.ID)
		resumeErrCh <- rErr
	}()
	waitFile(resumeEntered)

	if _, err := mgr.PatchSession(ctx, parent2.ID, SessionPatch{AgentID: &agB.ID}); err != nil {
		t.Fatalf("P1-02 (R8): parent2 rebind A->B failed: %v", err)
	}
	_ = os.WriteFile(resumeGate, []byte("go"), 0o600)

	rErr := <-resumeErrCh
	if rErr == nil || !errors.Is(rErr, ErrConflict) {
		t.Fatalf("P1-02 (R8): in-flight ResumeSidechat MUST fail with ErrConflict after parent rebind, got: %v", rErr)
	}
	var st string
	var streamID sql.NullString
	_ = db.Reader().QueryRowContext(ctx, `SELECT state, stream_id FROM sidechat_transients WHERE id = 'sc-delay-resume'`).Scan(&st, &streamID)
	if st != "closed" || streamID.Valid {
		t.Fatalf("P1-02 (R8): aborted ResumeSidechat mutated DB row! state=%q stream_id=%v", st, streamID)
	}
	if ls := mgr.getLiveSession("sc-delay-resume"); ls != nil {
		t.Fatalf("P1-02 (R8): aborted ResumeSidechat published stale live route!")
	}
}

func TestR8_P1_03_PluginUninstallRetryReconcilesOrphanedSidechats(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r8-p103", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	// Create TWO SideChats under the same parent: one becomes 'running', the other stays 'idle' with non-null stream_id!
	scRunning, err := mgr.CreateSidechat(ctx, sess.ID, "sc-r8-running")
	if err != nil {
		t.Fatalf("CreateSidechat running: %v", err)
	}
	scIdle, err := mgr.CreateSidechat(ctx, sess.ID, "sc-r8-idle")
	if err != nil {
		t.Fatalf("CreateSidechat idle: %v", err)
	}
	_, _ = db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'done' WHERE id = ?`, sess.ID)
	_, _ = db.Writer().ExecContext(ctx, `UPDATE sidechat_transients SET state = 'running' WHERE id = ?`, scRunning.ID)
	_, _ = db.Writer().ExecContext(ctx, `UPDATE sidechat_transients SET state = 'idle' WHERE id = ?`, scIdle.ID)

	// Inject SQLite fault rejecting sidechat_transients update during plugin uninstall!
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER block_r8_sc_close BEFORE UPDATE ON sidechat_transients
		WHEN NEW.state = 'closed'
		BEGIN
			SELECT RAISE(ABORT, 'injected sidechat close failure');
		END
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}

	mux := http.NewServeMux()
	mgr.RegisterRoutes(mux)

	// 1. First plugin uninstall MUST fail 500 (not 200!).
	rec1 := httptest.NewRecorder()
	mux.ServeHTTP(rec1, httptest.NewRequest("POST", "/api/proxies/codex/uninstall", nil))
	if rec1.Code != http.StatusInternalServerError {
		t.Fatalf("P1-03 (R8): first uninstall with sidechat fault expected 500, got %d: %s", rec1.Code, rec1.Body.String())
	}

	// 2. Drop fault trigger and retry POST /api/proxies/codex/uninstall!
	// Even though m.live was cleared on attempt 1 and parent session is 'done', durable retry discovery
	// MUST find BOTH the running AND idle orphaned SideChats and close them atomically!
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER block_r8_sc_close`)
	rec2 := httptest.NewRecorder()
	mux.ServeHTTP(rec2, httptest.NewRequest("POST", "/api/proxies/codex/uninstall", nil))
	if rec2.Code != http.StatusOK {
		t.Fatalf("P1-03 (R8): retry uninstall expected 200, got %d: %s", rec2.Code, rec2.Body.String())
	}

	for _, scID := range []string{scRunning.ID, scIdle.ID} {
		var st string
		var streamID sql.NullString
		if err := db.Reader().QueryRowContext(ctx, `SELECT state, stream_id FROM sidechat_transients WHERE id = ?`, scID).Scan(&st, &streamID); err != nil {
			t.Fatalf("query sidechat %s: %v", scID, err)
		}
		if st != "closed" || streamID.Valid {
			t.Fatalf("P1-03 (R8): plugin uninstall retry missed orphaned sidechat %s! state=%q stream_id=%v", scID, st, streamID)
		}
	}
}

func TestR8_P1_04_BlockedPipePreWriteExpiredPromptPreservedAcrossRestart(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "r8-p104.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	mgr, err := NewManager(ctx, ManagerOptions{DB: db, DataDir: dataDir})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	// It stays open next to the restarted one below. Creating a session starts the queue already.
	StopQueueRunner(mgr)
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r8-p104", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	// Build a real blocked-stdin subprocess (cat /dev/null or a sleeping helper that never reads stdin)
	// and fill its stdin pipe with a large blocker write so SendQueueNow's turn.start expires while queued pre-write!
	sleepCmd := proxy.SpawnSpec{
		Command: "/bin/sh",
		Args:    []string{"-c", "sleep 30"},
		WorkDir: wsRow.Path,
		// Custom write timeout generous enough that caller ctx expires first while queued behind blocker.
		WriteTimeout: 5 * time.Second,
		HostVersion:  "0.8.0-test",
		EnvOptions:   proxy.ProxyEnvOptions{PluginID: "codex", PluginDataDir: filepath.Join(dataDir, "pd")},
	}
	client, err := proxy.Spawn(ctx, sleepCmd)
	if err != nil {
		t.Fatalf("proxy.Spawn sleep helper: %v", err)
	}
	t.Cleanup(func() { _ = client.Close(context.Background()) })

	// Inject live session bound to the blocked client, first saturating stdin with a background call.
	mgr.liveMu.Lock()
	mgr.live[sess.ID] = &liveSession{
		client:        client,
		supervisorKey: sessionSupervisorKey(sess.ID),
		sessionScoped: true,
		executor:      "codex",
		streamID:      "stream-blocked",
		workspacePath: wsRow.Path,
		kindReg:       NewInteractionKindRegistry(),
	}
	mgr.liveMu.Unlock()

	// Fire a 2 MiB raw Call in background so writeLoop starts writing and blocks on the unread OS pipe.
	blockerCtx, blockerCancel := context.WithTimeout(ctx, 2*time.Second)
	defer blockerCancel()
	go func() {
		var out any
		_ = client.Call(blockerCtx, "session.create", map[string]any{"pad": strings.Repeat("P", 2*1024*1024)}, &out)
	}()
	// Give writeLoop a brief moment to enter stdinFile.Write on the blocker frame.
	time.Sleep(40 * time.Millisecond)

	qEntry, _, _, err := mgr.AddQueue(ctx, sess.ID, "unsent-queued-prompt-r8", nil, nil, nil, "")
	if err != nil {
		t.Fatalf("AddQueue: %v", err)
	}

	shortCtx, shortCancel := context.WithTimeout(ctx, 60*time.Millisecond)
	defer shortCancel()
	_, _, _, sendErr := mgr.SendQueueNow(shortCtx, sess.ID, nil)
	if sendErr == nil {
		t.Fatal("P1-04 (R8): expected timeout error on blocked writer")
	}
	if !errors.Is(sendErr, proxy.ErrPreDispatch) {
		t.Fatalf("P1-04 (R8): queued pre-write expiration MUST classify as proxy.ErrPreDispatch, got: %v", sendErr)
	}

	var delState string
	var claims int
	_ = db.Reader().QueryRowContext(ctx, `SELECT state FROM tool_deliveries WHERE queue_id = ? ORDER BY created_at DESC LIMIT 1`, qEntry.ID).Scan(&delState)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM queue_entry_claims WHERE queue_id = ?`, qEntry.ID).Scan(&claims)
	if delState != "pre_dispatch_failed" || claims != 0 {
		t.Fatalf("P1-04 (R8): expected pre_dispatch_failed + 0 claims, got state=%q claims=%d", delState, claims)
	}

	// Restart recovery MUST preserve the definitely-unsent prompt in queue_entries!
	restarted, err := NewManager(ctx, ManagerOptions{DB: db, DataDir: dataDir})
	if err != nil {
		t.Fatalf("restart NewManager: %v", err)
	}
	defer func() { _ = restarted.Close(context.Background()) }()
	var queued int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM queue_entries WHERE id = ?`, qEntry.ID).Scan(&queued)
	if queued != 1 {
		t.Fatalf("P1-04 (R8): definitely-unsent queued prompt was lost across restart! queued=%d", queued)
	}
}

func TestR8_P1_06_PrefixedTextualSecretRedactedInRunnerUpdated(t *testing.T) {
	mgr, _, b, _, _ := newTestSessionEnv(t, "")
	ch, unsub := b.Subscribe("runner:updated", 16)
	defer unsub()

	mgr.handleProxyNotification(&proxy.Notification{
		Method:    "process.runtimeError",
		FrameType: proxy.FrameProcessRuntimeError,
		Scope:     proxy.ScopeProcess,
		EventID:   "r8-proc-err-1",
		EmittedAt: time.Now().UTC().Format(time.RFC3339),
		Data: proxy.RuntimeErrorData{
			DomainCode: "INTERNAL",
			Message:    "runner failed: apiKey=SYNTH_RU_1 stderr: accessToken=SYNTH_RU_2 diag: clientSecret: SYNTH_RU_3",
			Details: map[string]any{
				"rawStderr": "prefix: tenantKey=SYNTH_RU_4 error: serviceAuth='SYNTH_RU_5'",
			},
		},
	})

	select {
	case ev := <-ch:
		raw, _ := json.Marshal(ev.Payload)
		for _, m := range []string{"SYNTH_RU_1", "SYNTH_RU_2", "SYNTH_RU_3", "SYNTH_RU_4", "SYNTH_RU_5"} {
			if strings.Contains(string(raw), m) {
				t.Fatalf("P1-06 (R8): runner:updated leaked prefixed secret %q in %s", m, string(raw))
			}
		}
	case <-time.After(2 * time.Second):
		t.Fatal("P1-06 (R8): did not receive runner:updated event")
	}
}

func TestR8_P2_01_InteractionResolvedRollbackPreservesExpiryTimer(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "r8-p201.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	mgr, err := NewManager(ctx, ManagerOptions{
		DB:                 db,
		DataDir:            dataDir,
		InteractionTimeout: 300 * time.Millisecond,
		ProxySpawner: func(_ context.Context, _ storage.Session, wsPath string) (proxy.SpawnSpec, error) {
			return proxy.SpawnSpec{
				Command: os.Args[0], Args: []string{"-test.run=^TestSessionProxyHelperProcess$"},
				WorkDir: wsPath, HostVersion: "0.8.0-test",
				EnvOptions: proxy.ProxyEnvOptions{
					PluginID: "codex", PluginDataDir: filepath.Join(dataDir, "pd"),
					ExtraOverrides: map[string]string{"GIAN_TEST_SESSION_PROXY": "1"},
				},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r8-p201", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	mgr.liveMu.Lock()
	ls := mgr.live[sess.ID]
	ls.activeTurnID = "turn-r8-p201"
	ls.activeTurnNumber = 1
	client := ls.client
	streamID := ls.streamID
	mgr.liveMu.Unlock()

	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO turns (id, session_id, turn_number, status, input_json) VALUES ('turn-r8-p201', ?, 1, 'running', '[]')`, sess.ID)
	_, _ = db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'running' WHERE id = ?`, sess.ID)

	interID := "inter-r8-timer"
	// 1. Deliver interaction.requested so a 300ms expiry timer is armed in mgr.timers!
	mgr.handleProxyNotification(&proxy.Notification{
		Client:    client,
		Method:    proxy.NotifyInteractionRequested,
		FrameType: proxy.FrameInteractionRequested,
		Scope:     proxy.ScopeTurn,
		SessionID: sess.ID,
		StreamID:  streamID,
		TurnID:    "turn-r8-p201",
		Data: proxy.InteractionRequestedData{
			InteractionID: interID,
			Title:         "Run command",
			Description:   "Run command",
			Presentation:  proxy.InteractionPresentation{Kind: "approval"},
			Actions: []proxy.InteractionAction{
				{ID: "allow_once", Label: "Allow Once"},
			},
		},
	})
	mgr.liveMu.RLock()
	_, timerBefore := mgr.timers[interID]
	mgr.liveMu.RUnlock()
	if !timerBefore {
		t.Fatal("P2-01 (R8): expected pending interaction expiry timer to be armed")
	}

	// 2. Inject inbox SQL failure and deliver interaction.resolved -> transaction rolls back!
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER block_r8_inbox_timer BEFORE UPDATE ON inbox_items
		BEGIN
			SELECT RAISE(ABORT, 'injected inbox failure');
		END
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}

	mgr.handleProxyNotification(&proxy.Notification{
		Client:    client,
		Method:    proxy.NotifyInteractionResolved,
		FrameType: proxy.FrameInteractionResolved,
		Scope:     proxy.ScopeTurn,
		SessionID: sess.ID,
		StreamID:  streamID,
		TurnID:    "turn-r8-p201",
		Data:      proxy.InteractionResolvedData{InteractionID: interID, Outcome: "responded", ActionID: "allow_once"},
	})

	// Timer MUST still be present immediately after rollback!
	mgr.liveMu.RLock()
	_, timerAfterRollback := mgr.timers[interID]
	mgr.liveMu.RUnlock()
	if !timerAfterRollback {
		t.Fatal("P2-01 (R8): resolution rollback cancelled the pending interaction expiry timer!")
	}

	// 3. Remove trigger and wait for the 300ms timer to expire on schedule (520ms)!
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER block_r8_inbox_timer`)
	time.Sleep(520 * time.Millisecond)

	var interStatus, inboxStatus, sessStatus string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = ?`, interID).Scan(&interStatus)
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM inbox_items WHERE id = ?`, "approval:"+interID).Scan(&inboxStatus)
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM sessions WHERE id = ?`, sess.ID).Scan(&sessStatus)
	if interStatus != "expired" || inboxStatus == "" || inboxStatus == "pending" || sessStatus != "running" {
		t.Fatalf("P2-01 (R8): expected timer expiry to transition interaction=expired inbox=terminal session=running, got inter=%q inbox=%q sess=%q", interStatus, inboxStatus, sessStatus)
	}
}

// ============================================================================
// Codex Round 9 Permanent Regression Tests (P0-01, P1-01..P1-06, P2-01)
// ============================================================================

func TestR9_P0_01_PausedCreateVsConcurrentRecoverAndSendNeverLosesData(t *testing.T) {
	// Run 3 deterministic iterations under -race reproducing BOTH Layer 1 (in-flight creation guard)
	// AND Layer 2 (strictly conditional cleanupFailedSessionCreate preserving 1:1:1:1 intact).
	for iter := 1; iter <= 3; iter++ {
		t.Run(fmt.Sprintf("iter-%d", iter), func(t *testing.T) {
			ctx := context.Background()
			dataDir := t.TempDir()
			db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "r9-p001.db")})
			if err != nil {
				t.Fatalf("sqlite.Open: %v", err)
			}
			t.Cleanup(func() { _ = db.Close() })

			wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r9-p001", Path: t.TempDir()})

			entered := make(chan string, 1)
			release := make(chan struct{})
			var pauseOnce sync.Once
			mgr, err := NewManager(ctx, ManagerOptions{
				DB: db, DataDir: dataDir,
				ProxySpawner: func(_ context.Context, s storage.Session, wsPath string) (proxy.SpawnSpec, error) {
					pauseOnce.Do(func() {
						entered <- s.ID
						<-release
					})
					return proxy.SpawnSpec{
						Command: os.Args[0], Args: []string{"-test.run=^TestSessionProxyHelperProcess$"},
						WorkDir: wsPath, HostVersion: "0.8.0-test",
						EnvOptions: proxy.ProxyEnvOptions{
							PluginID: "codex", PluginDataDir: filepath.Join(dataDir, "pd"),
							ExtraOverrides: map[string]string{
								"GIAN_TEST_SESSION_PROXY":      "1",
								"GIAN_TEST_PROXY_DISABLE_CAPS": "session.replay,session.fork,session.fork.atTurn",
							},
						},
					}, nil
				},
			})
			if err != nil {
				t.Fatalf("NewManager: %v", err)
			}
			t.Cleanup(func() { _ = mgr.Close(context.Background()) })

			// Layer 1: Pause CreateSession after DB insert, attempt concurrent RecoverSession & SendMessage -> MUST reject ErrConflict!
			createDone := make(chan error, 1)
			var createdSess storage.Session
			go func() {
				s, cErr := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
				createdSess = s
				createDone <- cErr
			}()

			var sessID string
			select {
			case sessID = <-entered:
			case <-time.After(3 * time.Second):
				t.Fatal("P0-01 (R9): CreateSession did not enter spawner pause gate")
			}

			if _, recErr := mgr.RecoverSession(ctx, sessID); !errors.Is(recErr, ErrConflict) {
				t.Fatalf("P0-01 (R9): RecoverSession during in-flight CreateSession MUST return ErrConflict, got %v", recErr)
			}
			if _, sendErr := mgr.SendMessage(ctx, SendMessageInput{SessionID: sessID, Text: "race-send", Busy: "fail"}); !errors.Is(sendErr, ErrConflict) {
				t.Fatalf("P0-01 (R9): SendMessage during in-flight CreateSession MUST return ErrConflict, got %v", sendErr)
			}

			close(release)
			if err := <-createDone; err != nil {
				t.Fatalf("P0-01 (R9): resumed CreateSession should succeed cleanly, got %v", err)
			}

			// Layer 2: Start a real turn producing sessions:turns:events:deliveries == 1:1:1+:1,
			// then invoke cleanupFailedSessionCreate directly (simulating a late compensating delete at rev 1)
			// -> MUST delete 0 rows and preserve 1:1:>=1:1 + live handle intact!
			if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: createdSess.ID, Text: "hold:keep-data", Busy: "fail"}); err != nil {
				t.Fatalf("SendMessage: %v", err)
			}
			mgr.cleanupFailedSessionCreate(ctx, createdSess.ID, 1)

			var sCnt, tCnt, eCnt, dCnt int
			_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM sessions WHERE id = ?`, createdSess.ID).Scan(&sCnt)
			_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM turns WHERE session_id = ?`, createdSess.ID).Scan(&tCnt)
			_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM events WHERE session_id = ?`, createdSess.ID).Scan(&eCnt)
			_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM tool_deliveries WHERE session_id = ?`, createdSess.ID).Scan(&dCnt)
			if sCnt != 1 || tCnt != 1 || eCnt < 1 || dCnt != 1 {
				t.Fatalf("P0-01 (R9): conditional compensation deleted live session data! sessions=%d turns=%d events=%d deliveries=%d", sCnt, tCnt, eCnt, dCnt)
			}
			if mgr.getLiveSession(createdSess.ID) == nil {
				t.Fatal("P0-01 (R9): live session handle lost")
			}

			// Also verify that even if live handle were nil, a mutated/non-new row with turns is NEVER deleted by cleanupFailedSessionCreate!
			savedLS := mgr.takeLiveSession(createdSess.ID)
			mgr.cleanupFailedSessionCreate(ctx, createdSess.ID, 1)
			mgr.liveMu.Lock()
			mgr.live[createdSess.ID] = savedLS
			mgr.liveMu.Unlock()
			_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM sessions WHERE id = ?`, createdSess.ID).Scan(&sCnt)
			if sCnt != 1 {
				t.Fatalf("P0-01 (R9): conditional compensation deleted adopted session with turns! sessions=%d", sCnt)
			}
		})
	}
}

func TestR9_P1_01_ConcurrentSessionScopedRecoveryIdentitySafe(t *testing.T) {
	for iter := 1; iter <= 3; iter++ {
		t.Run(fmt.Sprintf("iter-%d", iter), func(t *testing.T) {
			ctx := context.Background()
			dataDir := t.TempDir()
			db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "r9-p101.db")})
			if err != nil {
				t.Fatalf("sqlite.Open: %v", err)
			}
			t.Cleanup(func() { _ = db.Close() })

			wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r9-p101", Path: t.TempDir()})
			mgr, err := NewManager(ctx, ManagerOptions{
				DB: db, DataDir: dataDir,
				ProxySpawner: func(_ context.Context, _ storage.Session, wsPath string) (proxy.SpawnSpec, error) {
					return proxy.SpawnSpec{
						Command: os.Args[0], Args: []string{"-test.run=^TestSessionProxyHelperProcess$"},
						WorkDir: wsPath, HostVersion: "0.8.0-test",
						EnvOptions: proxy.ProxyEnvOptions{
							PluginID: "codex", PluginDataDir: filepath.Join(dataDir, "pd"),
							ExtraOverrides: map[string]string{
								"GIAN_TEST_SESSION_PROXY":      "1",
								"GIAN_TEST_PROXY_SCOPE":        "session",
								"GIAN_TEST_PROXY_DISABLE_CAPS": "session.replay,session.fork,session.fork.atTurn",
							},
						},
					}, nil
				},
			})
			if err != nil {
				t.Fatalf("NewManager: %v", err)
			}
			t.Cleanup(func() { _ = mgr.Close(context.Background()) })

			sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
			if err != nil {
				t.Fatalf("CreateSession: %v", err)
			}
			// Detach and close the initial session-scoped proxy so concurrent recoveries must spawn fresh.
			if oldLS := mgr.takeLiveSession(sess.ID); oldLS != nil && oldLS.client != nil {
				_ = mgr.supervisor.StopClient(ctx, oldLS.supervisorKey, oldLS.client)
			}

			// Launch two concurrent session-scoped recoveries simultaneously!
			start := make(chan struct{})
			errs := make([]error, 2)
			var wg sync.WaitGroup
			for i := 0; i < 2; i++ {
				wg.Add(1)
				go func(idx int) {
					defer wg.Done()
					<-start
					_, errs[idx] = mgr.RecoverSession(ctx, sess.ID)
				}(i)
			}
			close(start)
			wg.Wait()

			if errs[0] != nil || errs[1] != nil {
				t.Fatalf("P1-01 (R9): concurrent session-scoped recoveries failed: err0=%v err1=%v", errs[0], errs[1])
			}
			ls := mgr.getLiveSession(sess.ID)
			if ls == nil || ls.client == nil || ls.client.IsClosed() {
				t.Fatalf("P1-01 (R9): live client missing or closed after concurrent session-scoped recovery: %+v", ls)
			}
			rec, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess.ID, Text: "after-concurrent-recover", Busy: "fail"})
			if err != nil || rec.State != "started" {
				t.Fatalf("P1-01 (R9): SendMessage after concurrent session-scoped recovery failed: rec=%+v err=%v", rec, err)
			}
		})
	}
}

func TestR9_P1_02_NativeSessionIDUpdateFailureFailsClosedAndRetriesCleanly(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "r9-p102.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r9-p102", Path: t.TempDir()})
	mgr, err := NewManager(ctx, ManagerOptions{
		DB: db, DataDir: dataDir,
		ProxySpawner: func(_ context.Context, _ storage.Session, wsPath string) (proxy.SpawnSpec, error) {
			return proxy.SpawnSpec{
				Command: os.Args[0], Args: []string{"-test.run=^TestSessionProxyHelperProcess$"},
				WorkDir: wsPath, HostVersion: "0.8.0-test",
				EnvOptions: proxy.ProxyEnvOptions{
					PluginID: "codex", PluginDataDir: filepath.Join(dataDir, "pd"),
					ExtraOverrides: map[string]string{
						"GIAN_TEST_SESSION_PROXY":      "1",
						"GIAN_TEST_PROXY_DISABLE_CAPS": "session.replay,session.fork,session.fork.atTurn",
					},
				},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	// Create session row directly with NULL native_session_id (simulating detached session needing recovery).
	sess, err := db.Sessions().Create(ctx, storage.Session{
		ID:          "sess-r9-p102",
		WorkspaceID: &wsRow.ID,
		Executor:    "codex",
		Status:      "error",
	})
	if err != nil {
		t.Fatalf("create session row: %v", err)
	}

	// Inject SQLite fault rejecting native_session_id UPDATE!
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER block_r9_native_id BEFORE UPDATE OF native_session_id ON sessions
		WHEN NEW.native_session_id IS NOT NULL
		BEGIN
			SELECT RAISE(ABORT, 'injected native_session_id failure');
		END
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}

	// 1. Recovery MUST fail and MUST NOT publish a live handle!
	if _, recErr := mgr.RecoverSession(ctx, sess.ID); recErr == nil {
		t.Fatal("P1-02 (R9): RecoverSession MUST fail when native_session_id SQL UPDATE fails")
	}
	if ls := mgr.getLiveSession(sess.ID); ls != nil {
		t.Fatalf("P1-02 (R9): RecoverSession published live handle despite native_session_id SQL failure!")
	}
	var nativeAfterFail sql.NullString
	_ = db.Reader().QueryRowContext(ctx, `SELECT native_session_id FROM sessions WHERE id = ?`, sess.ID).Scan(&nativeAfterFail)
	if nativeAfterFail.Valid {
		t.Fatalf("P1-02 (R9): expected NULL native_session_id after failure, got %q", nativeAfterFail.String)
	}

	// 2. Remove trigger and retry RecoverSession -> MUST succeed, publish live handle, and persist native_session_id!
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER block_r9_native_id`)
	if _, recErr := mgr.RecoverSession(ctx, sess.ID); recErr != nil {
		t.Fatalf("P1-02 (R9): retry RecoverSession after fault removal failed: %v", recErr)
	}
	var nativeAfterRetry sql.NullString
	_ = db.Reader().QueryRowContext(ctx, `SELECT native_session_id FROM sessions WHERE id = ?`, sess.ID).Scan(&nativeAfterRetry)
	if !nativeAfterRetry.Valid || nativeAfterRetry.String != "native-"+sess.ID {
		t.Fatalf("P1-02 (R9): retry RecoverSession did not persist native_session_id! got %+v", nativeAfterRetry)
	}
	if ls := mgr.getLiveSession(sess.ID); ls == nil || ls.client == nil || ls.client.IsClosed() {
		t.Fatal("P1-02 (R9): expected healthy live handle after retry RecoverSession")
	}
}

func TestR9_P1_03_RecoverActiveRunningOrPendingSessionRejectedAndPreserved(t *testing.T) {
	ctx := context.Background()
	mgr, db, _, _, _ := newTestSessionEnv(t, "")
	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r9-p103", Path: t.TempDir()})

	// Subtest 1: Already-live 'running' session with active turn MUST reject RecoverSession with ErrSessionBusy
	// and preserve running:running:running + hasActiveTurn == true!
	sessRun, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession running: %v", err)
	}
	recRun, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sessRun.ID, Text: "hold:keep-running", Busy: "fail"})
	if err != nil {
		t.Fatalf("SendMessage running: %v", err)
	}
	if _, recErr := mgr.RecoverSession(ctx, sessRun.ID); !errors.Is(recErr, ErrSessionBusy) {
		t.Fatalf("P1-03 (R9): RecoverSession on live running session MUST fail with ErrSessionBusy, got %v", recErr)
	}
	var sSt, tSt, dSt string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM sessions WHERE id = ?`, sessRun.ID).Scan(&sSt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM turns WHERE id = ?`, recRun.TurnID).Scan(&tSt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT state FROM tool_deliveries WHERE id = ?`, recRun.DeliveryID).Scan(&dSt)
	if sSt != "running" || tSt != "running" || dSt != "running" || !mgr.hasActiveTurn(sessRun.ID) {
		t.Fatalf("P1-03 (R9): running session corrupted by RecoverSession! %s:%s:%s hasActiveTurn=%v", sSt, tSt, dSt, mgr.hasActiveTurn(sessRun.ID))
	}

	// Subtest 2: Already-live 'pending' session waiting on approval MUST reject RecoverSession with ErrSessionBusy
	// and preserve pending:running:running + hasActiveTurn == true!
	sessPend, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession pending: %v", err)
	}
	recPend, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sessPend.ID, Text: "approval:r9p103", Busy: "fail"})
	if err != nil {
		t.Fatalf("SendMessage approval: %v", err)
	}
	// Wait briefly for interaction.requested notification to transition session to 'pending'.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM sessions WHERE id = ?`, sessPend.ID).Scan(&sSt)
		if sSt == "pending" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if sSt != "pending" {
		t.Fatalf("expected pending session before recovery probe, got %q", sSt)
	}
	if _, recErr := mgr.RecoverSession(ctx, sessPend.ID); !errors.Is(recErr, ErrSessionBusy) {
		t.Fatalf("P1-03 (R9): RecoverSession on live pending session MUST fail with ErrSessionBusy, got %v", recErr)
	}
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM sessions WHERE id = ?`, sessPend.ID).Scan(&sSt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM turns WHERE id = ?`, recPend.TurnID).Scan(&tSt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT state FROM tool_deliveries WHERE id = ?`, recPend.DeliveryID).Scan(&dSt)
	if sSt != "pending" || tSt != "running" || dSt != "running" || !mgr.hasActiveTurn(sessPend.ID) {
		t.Fatalf("P1-03 (R9): pending session corrupted by RecoverSession! %s:%s:%s hasActiveTurn=%v", sSt, tSt, dSt, mgr.hasActiveTurn(sessPend.ID))
	}
}

func TestR9_P1_05_DefinitiveInteractionRejectionAtomicRollbackAndRetry(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "r9-p105.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	rejFile := filepath.Join(t.TempDir(), "reject-once.flag")
	if err := os.WriteFile(rejFile, []byte("1"), 0o600); err != nil {
		t.Fatalf("write reject flag: %v", err)
	}

	mgr, err := NewManager(ctx, ManagerOptions{
		DB: db, DataDir: dataDir,
		ProxySpawner: func(_ context.Context, _ storage.Session, wsPath string) (proxy.SpawnSpec, error) {
			return proxy.SpawnSpec{
				Command: os.Args[0], Args: []string{"-test.run=^TestSessionProxyHelperProcess$"},
				WorkDir: wsPath, HostVersion: "0.8.0-test",
				EnvOptions: proxy.ProxyEnvOptions{
					PluginID: "codex", PluginDataDir: filepath.Join(dataDir, "pd"),
					ExtraOverrides: map[string]string{
						"GIAN_TEST_SESSION_PROXY":           "1",
						"GIAN_TEST_REJECT_INTERACTION_FILE": rejFile,
					},
				},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r9-p105", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess.ID, Text: "approval:r9p105", Busy: "fail"}); err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	interID := "inter-r9p105"
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if _, gErr := mgr.GetInteraction(ctx, interID); gErr == nil {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}

	// Inject SQLite fault blocking UPDATE proxy_interactions SET status='pending' during definitive rejection rollback!
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER block_r9_pending_restore BEFORE UPDATE ON proxy_interactions
		WHEN NEW.status = 'pending' AND OLD.status = 'resolving'
		BEGIN
			SELECT RAISE(ABORT, 'injected pending restore failure');
		END
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}

	// 1. First respond hits definitive proxy RPC error, rollback tx fails atomically (MUST NOT delete proxy_interaction_responses!).
	_, err1 := mgr.RespondInteraction(ctx, RespondInteractionInput{
		SessionID:     sess.ID,
		InteractionID: interID,
		Decision:      "allow_once",
	})
	if err1 == nil {
		t.Fatal("P1-05 (R9): expected error on definitive rejection + rollback fault")
	}
	var status string
	var respCount int
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = ?`, interID).Scan(&status)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM proxy_interaction_responses WHERE interaction_id = ?`, interID).Scan(&respCount)
	if status != "resolving" || respCount != 1 {
		t.Fatalf("P1-05 (R9): rollback was non-atomic! status=%q response_rows=%d (expected resolving + 1)", status, respCount)
	}

	// 2. Drop fault trigger and retry exact same RespondInteraction -> MUST succeed (NOT 'interaction already resolved')!
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER block_r9_pending_restore`)
	resolved, err2 := mgr.RespondInteraction(ctx, RespondInteractionInput{
		SessionID:     sess.ID,
		InteractionID: interID,
		Decision:      "allow_once",
	})
	if err2 != nil || resolved.Status != "resolved" {
		t.Fatalf("P1-05 (R9): retry after atomic rollback fault failed! resolved=%+v err=%v", resolved, err2)
	}
}

func TestR9_P1_06_ExpiryInboxSQLFailureSuppressesBroadcastAndRetries(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "r9-p106.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	b := bus.New()
	approvalCh, unsub := b.Subscribe("approval:updated", 16)
	defer unsub()

	mgr, err := NewManager(ctx, ManagerOptions{
		DB:                 db,
		Bus:                b,
		DataDir:            dataDir,
		InteractionTimeout: 120 * time.Millisecond,
		ProxySpawner: func(_ context.Context, _ storage.Session, wsPath string) (proxy.SpawnSpec, error) {
			return proxy.SpawnSpec{
				Command: os.Args[0], Args: []string{"-test.run=^TestSessionProxyHelperProcess$"},
				WorkDir: wsPath, HostVersion: "0.8.0-test",
				EnvOptions: proxy.ProxyEnvOptions{
					PluginID: "codex", PluginDataDir: filepath.Join(dataDir, "pd"),
					ExtraOverrides: map[string]string{"GIAN_TEST_SESSION_PROXY": "1"},
				},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r9-p106", Path: t.TempDir()})
	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	mgr.liveMu.Lock()
	ls := mgr.live[sess.ID]
	ls.activeTurnID = "turn-r9-p106"
	ls.activeTurnNumber = 1
	client := ls.client
	streamID := ls.streamID
	mgr.liveMu.Unlock()

	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO turns (id, session_id, turn_number, status, input_json) VALUES ('turn-r9-p106', ?, 1, 'running', '[]')`, sess.ID)
	_, _ = db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'running' WHERE id = ?`, sess.ID)

	// Inject persistent inbox SQL failure BEFORE arming the expiry timer!
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER block_r9_expiry_inbox BEFORE UPDATE ON inbox_items
		BEGIN
			SELECT RAISE(ABORT, 'injected expiry inbox failure');
		END
	`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}

	interID := "inter-r9-exp"
	mgr.handleProxyNotification(&proxy.Notification{
		Client:    client,
		Method:    proxy.NotifyInteractionRequested,
		FrameType: proxy.FrameInteractionRequested,
		Scope:     proxy.ScopeTurn,
		SessionID: sess.ID,
		StreamID:  streamID,
		TurnID:    "turn-r9-p106",
		Data: proxy.InteractionRequestedData{
			InteractionID: interID,
			Title:         "Approve",
			Description:   "Approve",
			Presentation:  proxy.InteractionPresentation{Kind: "approval"},
			Actions:       []proxy.InteractionAction{{ID: "allow_once", Label: "Allow Once"}},
		},
	})

	// Wait past the 120ms expiry deadline while inbox fault remains active!
	time.Sleep(240 * time.Millisecond)

	// 1. ZERO approval:updated broadcast may be emitted, and DB MUST remain atomically pending:pending:pending!
	select {
	case ev := <-approvalCh:
		t.Fatalf("P1-06 (R9): emitted approval:updated broadcast despite expiry inbox SQL failure! ev=%+v", ev)
	default:
	}
	var interSt, inboxSt, sessSt string
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = ?`, interID).Scan(&interSt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM inbox_items WHERE id = ?`, "approval:"+interID).Scan(&inboxSt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM sessions WHERE id = ?`, sess.ID).Scan(&sessSt)
	if interSt != "pending" || inboxSt != "pending" || sessSt != "pending" {
		t.Fatalf("P1-06 (R9): partial expiry committed on inbox SQL failure! inter=%q inbox=%q sess=%q", interSt, inboxSt, sessSt)
	}

	// 2. Remove inbox fault trigger -> scheduled expiry retry MUST commit atomically and emit approval:updated!
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER block_r9_expiry_inbox`)
	select {
	case <-approvalCh:
	case <-time.After(2 * time.Second):
		t.Fatal("P1-06 (R9): rescheduled expiry retry did not complete and broadcast after fault removal")
	}
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = ?`, interID).Scan(&interSt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM inbox_items WHERE id = ?`, "approval:"+interID).Scan(&inboxSt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM sessions WHERE id = ?`, sess.ID).Scan(&sessSt)
	if interSt != "expired" || inboxSt != "resolved" || sessSt != "running" {
		t.Fatalf("P1-06 (R9): retry expiry state mismatch! inter=%q inbox=%q sess=%q", interSt, inboxSt, sessSt)
	}
}

func TestR9_P2_01_SharedClientOwnershipRetirementAndAdoption(t *testing.T) {
	// Subtest A: Stale shared attach rejected when NO other session adopted the newly registered shared
	// client -> MUST retire the cached shared process AND clean clientMeta!
	t.Run("retires-unused-newly-registered-shared-client", func(t *testing.T) {
		ctx := context.Background()
		dataDir := t.TempDir()
		db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "r9-p201a.db")})
		if err != nil {
			t.Fatalf("sqlite.Open: %v", err)
		}
		t.Cleanup(func() { _ = db.Close() })

		gateDir := t.TempDir()
		enteredFile := filepath.Join(gateDir, "sess.entered")
		gateFile := filepath.Join(gateDir, "sess.gate")

		wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r9-p201a", Path: t.TempDir()})
		agA, _ := db.Agents().Create(ctx, storage.Agent{ID: "r9-sh-a", Name: "A", PluginID: "codex", Executor: "codex", HomeMode: "custom", HomePath: t.TempDir(), Enabled: true})
		agB, _ := db.Agents().Create(ctx, storage.Agent{ID: "r9-sh-b", Name: "B", PluginID: "codex", Executor: "codex", HomeMode: "custom", HomePath: t.TempDir(), Enabled: true})

		mgr, err := NewManager(ctx, ManagerOptions{
			DB: db, DataDir: dataDir,
			ProxySpawner: func(_ context.Context, s storage.Session, wsPath string) (proxy.SpawnSpec, error) {
				home := agA.HomePath
				if s.AgentID != nil && *s.AgentID == agB.ID {
					home = agB.HomePath
				}
				return proxy.SpawnSpec{
					Command: os.Args[0], Args: []string{"-test.run=^TestSessionProxyHelperProcess$"},
					WorkDir: wsPath, HostVersion: "0.8.0-test",
					EnvOptions: proxy.ProxyEnvOptions{
						PluginID: "codex", PluginDataDir: filepath.Join(dataDir, "pd"),
						AgentHome: home,
						ExtraOverrides: map[string]string{
							"GIAN_TEST_SESSION_PROXY":       "1",
							"GIAN_TEST_SESS_CREATE_ENTERED": enteredFile,
							"GIAN_TEST_SESS_CREATE_GATE":    gateFile,
							"GIAN_TEST_PROXY_DISABLE_CAPS":  "session.replay,session.fork,session.fork.atTurn",
						},
					},
				}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewManager: %v", err)
		}
		t.Cleanup(func() { _ = mgr.Close(context.Background()) })

		// Insert detached session bound to agA with "delay" in ID so session.create pauses AFTER RegisterOrAdopt!
		sess, err := db.Sessions().Create(ctx, storage.Session{
			ID: "sess-r9-delay-retire", WorkspaceID: &wsRow.ID, AgentID: &agA.ID, Executor: "codex", Status: "error",
		})
		if err != nil {
			t.Fatalf("create session row: %v", err)
		}

		recErrCh := make(chan error, 1)
		go func() {
			_, rErr := mgr.RecoverSession(ctx, sess.ID)
			recErrCh <- rErr
		}()
		deadline := time.Now().Add(4 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := os.Stat(enteredFile); err == nil {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		// Rebind sess A -> B while session.create on newly registered shared client for agA is in flight!
		if _, err := mgr.PatchSession(ctx, sess.ID, SessionPatch{AgentID: &agB.ID}); err != nil {
			t.Fatalf("rebind A->B: %v", err)
		}
		_ = os.WriteFile(gateFile, []byte("go"), 0o600)

		if rErr := <-recErrCh; !errors.Is(rErr, ErrConflict) {
			t.Fatalf("P2-01 (R9): expected ErrConflict on stale shared attach, got %v", rErr)
		}
		// Unused newly-registered shared client for agA MUST be retired from supervisor AND clientMeta!
		if _, stillCached := mgr.supervisor.Get(agentSupervisorKey(agA.ID)); stillCached {
			t.Fatal("P2-01 (R9): stale newly-registered shared client leaked in supervisor cache with zero live sessions!")
		}
		mgr.liveMu.RLock()
		metaCount := len(mgr.clientMeta)
		liveCount := len(mgr.live)
		mgr.liveMu.RUnlock()
		if metaCount != 0 || liveCount != 0 {
			t.Fatalf("P2-01 (R9): expected clientMeta=0 live=0 after retiring unused shared client, got meta=%d live=%d", metaCount, liveCount)
		}
	})

	// Subtest B: Shared client ALREADY adopted by another live session MUST NOT be terminated when a
	// second session's attach is rejected!
	t.Run("preserves-shared-client-adopted-by-other-live-session", func(t *testing.T) {
		ctx := context.Background()
		dataDir := t.TempDir()
		db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "r9-p201b.db")})
		if err != nil {
			t.Fatalf("sqlite.Open: %v", err)
		}
		t.Cleanup(func() { _ = db.Close() })

		gateDir := t.TempDir()
		enteredFile := filepath.Join(gateDir, "sess2.entered")
		gateFile := filepath.Join(gateDir, "sess2.gate")

		wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r9-p201b", Path: t.TempDir()})
		agA, _ := db.Agents().Create(ctx, storage.Agent{ID: "r9-adopt-a", Name: "A", PluginID: "codex", Executor: "codex", HomeMode: "custom", HomePath: t.TempDir(), Enabled: true})
		agB, _ := db.Agents().Create(ctx, storage.Agent{ID: "r9-adopt-b", Name: "B", PluginID: "codex", Executor: "codex", HomeMode: "custom", HomePath: t.TempDir(), Enabled: true})

		mgr, err := NewManager(ctx, ManagerOptions{
			DB: db, DataDir: dataDir,
			ProxySpawner: func(_ context.Context, s storage.Session, wsPath string) (proxy.SpawnSpec, error) {
				home := agA.HomePath
				if s.AgentID != nil && *s.AgentID == agB.ID {
					home = agB.HomePath
				}
				return proxy.SpawnSpec{
					Command: os.Args[0], Args: []string{"-test.run=^TestSessionProxyHelperProcess$"},
					WorkDir: wsPath, HostVersion: "0.8.0-test",
					EnvOptions: proxy.ProxyEnvOptions{
						PluginID: "codex", PluginDataDir: filepath.Join(dataDir, "pd"),
						AgentHome: home,
						ExtraOverrides: map[string]string{
							"GIAN_TEST_SESSION_PROXY":       "1",
							"GIAN_TEST_SESS_CREATE_ENTERED": enteredFile,
							"GIAN_TEST_SESS_CREATE_GATE":    gateFile,
							"GIAN_TEST_PROXY_DISABLE_CAPS":  "session.replay,session.fork,session.fork.atTurn",
						},
					},
				}, nil
			},
		})
		if err != nil {
			t.Fatalf("NewManager: %v", err)
		}
		t.Cleanup(func() { _ = mgr.Close(context.Background()) })

		// Session 1 creates and owns the shared client for agA.
		sess1, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, AgentID: &agA.ID, Executor: "codex"})
		if err != nil {
			t.Fatalf("CreateSession sess1: %v", err)
		}
		// Session 2 adopts agA's shared client, pauses in session.create, then gets rebound A -> B and fails!
		sess2, err := db.Sessions().Create(ctx, storage.Session{
			ID: "sess-r9-delay-adopt", WorkspaceID: &wsRow.ID, AgentID: &agA.ID, Executor: "codex", Status: "error",
		})
		if err != nil {
			t.Fatalf("create sess2 row: %v", err)
		}
		recErrCh := make(chan error, 1)
		go func() {
			_, rErr := mgr.RecoverSession(ctx, sess2.ID)
			recErrCh <- rErr
		}()
		deadline := time.Now().Add(4 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := os.Stat(enteredFile); err == nil {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		if _, err := mgr.PatchSession(ctx, sess2.ID, SessionPatch{AgentID: &agB.ID}); err != nil {
			t.Fatalf("rebind sess2 A->B: %v", err)
		}
		_ = os.WriteFile(gateFile, []byte("go"), 0o600)

		if rErr := <-recErrCh; !errors.Is(rErr, ErrConflict) {
			t.Fatalf("P2-01 (R9): expected ErrConflict on stale adopted attach, got %v", rErr)
		}

		// Session 1's shared client MUST STILL BE ALIVE AND USABLE!
		if _, ok := mgr.supervisor.Get(agentSupervisorKey(agA.ID)); !ok {
			t.Fatal("P2-01 (R9): failed second attach terminated shared client still used by live sess1!")
		}
		if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess1.ID, Text: "still-alive", Busy: "fail"}); err != nil {
			t.Fatalf("P2-01 (R9): SendMessage on sess1 failed after sess2 attach rejection: %v", err)
		}
	})
}

// ============================================================================
// Codex Round 10 Permanent Regression Tests (P0-01..P0-03, P1-01..P1-04, P2-01)
// ============================================================================

func TestR10_P0_01_StaleRecoveryDoesNotPublishIntoRecreatedOtherWorkspace(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "r10-p001.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	wsA, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "ws-a", Path: t.TempDir()})
	wsB, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "ws-b", Path: t.TempDir()})

	var pauseNext atomic.Bool
	entered := make(chan struct{})
	release := make(chan struct{})
	var enteredOnce sync.Once

	mgr, err := NewManager(ctx, ManagerOptions{
		DB: db, DataDir: dataDir,
		ProxySpawner: func(_ context.Context, _ storage.Session, wsPath string) (proxy.SpawnSpec, error) {
			if pauseNext.CompareAndSwap(true, false) {
				enteredOnce.Do(func() { close(entered) })
				<-release
			}
			return proxy.SpawnSpec{
				Command: os.Args[0], Args: []string{"-test.run=^TestSessionProxyHelperProcess$"},
				WorkDir: wsPath, HostVersion: "0.8.0-test",
				EnvOptions: proxy.ProxyEnvOptions{
					PluginID: "codex", PluginDataDir: filepath.Join(dataDir, "pd"),
					ExtraOverrides: map[string]string{
						"GIAN_TEST_SESSION_PROXY":      "1",
						"GIAN_TEST_PROXY_DISABLE_CAPS": "session.replay,session.fork,session.fork.atTurn",
					},
				},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	// 1. Create session S in workspace A and detach live handle.
	sessA, err := mgr.CreateSession(ctx, CreateSessionInput{ID: "sess-r10-incarn", WorkspaceID: &wsA.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession A: %v", err)
	}
	if oldLS := mgr.takeLiveSession(sessA.ID); oldLS != nil {
		mgr.releaseLiveSessionClient(ctx, oldLS)
	}

	// 2. Start RecoverSession(S) in workspace A and pause mid-spawn!
	pauseNext.Store(true)
	recErrCh := make(chan error, 1)
	go func() {
		_, rErr := mgr.RecoverSession(ctx, sessA.ID)
		recErrCh <- rErr
	}()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("R10-P0-01: paused recovery did not enter spawner")
	}

	// 3. Delete S and recreate the EXACT same ID S in workspace B while A's recovery is paused!
	if err := mgr.DeleteSession(ctx, sessA.ID, nil); err != nil {
		t.Fatalf("DeleteSession S: %v", err)
	}
	createBDone := make(chan error, 1)
	go func() {
		_, cErr := mgr.CreateSession(ctx, CreateSessionInput{ID: sessA.ID, WorkspaceID: &wsB.ID, Executor: "codex"})
		createBDone <- cErr
	}()
	// Wait briefly so CreateSession(S, wsB) inserts B's row and enters attach wait.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if s, gErr := db.Sessions().Get(ctx, sessA.ID); gErr == nil && s.WorkspaceID != nil && *s.WorkspaceID == wsB.ID {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	// 4. Resume A's paused recovery -> MUST abort with ErrConflict and NEVER publish workspace A's live route!
	close(release)
	if rErr := <-recErrCh; !errors.Is(rErr, ErrConflict) {
		t.Fatalf("R10-P0-01: stale recovery MUST fail with ErrConflict after delete+recreate, got %v", rErr)
	}
	if cErr := <-createBDone; cErr != nil {
		t.Fatalf("R10-P0-01: recreated session in workspace B should attach cleanly, got %v", cErr)
	}
	ls := mgr.getLiveSession(sessA.ID)
	if ls == nil || ls.workspacePath != wsB.Path {
		t.Fatalf("R10-P0-01: cross-workspace misrouting! expected workspacePath=%q, got %+v", wsB.Path, ls)
	}
}

func TestR10_P0_02_AddQueueDuringPausedCreateRejectedAndCompensatedSafely(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "r10-p002.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r10-p002", Path: t.TempDir()})
	entered := make(chan string, 1)
	release := make(chan struct{})
	var once sync.Once

	mgr, err := NewManager(ctx, ManagerOptions{
		DB: db, DataDir: dataDir,
		ProxySpawner: func(_ context.Context, s storage.Session, _ string) (proxy.SpawnSpec, error) {
			once.Do(func() {
				entered <- s.ID
				<-release
			})
			return proxy.SpawnSpec{}, fmt.Errorf("forced create spawn failure")
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	createDone := make(chan error, 1)
	go func() {
		_, cErr := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
		createDone <- cErr
	}()

	var sessID string
	select {
	case sessID = <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("R10-P0-02: CreateSession did not reach spawner")
	}

	// AddQueue (and sibling queue/config mutations) MUST fail with ErrConflict during paused CreateSession!
	if _, _, _, qErr := mgr.AddQueue(ctx, sessID, "must-reject", nil, nil, nil, ""); !errors.Is(qErr, ErrConflict) {
		t.Fatalf("R10-P0-02: AddQueue during paused CreateSession MUST return ErrConflict, got %v", qErr)
	}
	if _, _, _, uErr := mgr.UpdateQueue(ctx, sessID, "q1", "edit", nil); !errors.Is(uErr, ErrConflict) {
		t.Fatalf("R10-P0-02: UpdateQueue during paused CreateSession MUST return ErrConflict, got %v", uErr)
	}
	if _, _, cErr := mgr.ClearQueue(ctx, sessID, nil); !errors.Is(cErr, ErrConflict) {
		t.Fatalf("R10-P0-02: ClearQueue during paused CreateSession MUST return ErrConflict, got %v", cErr)
	}
	if mErr := mgr.mergeSessionJSONFields(ctx, sessID, map[string]any{"k": "v"}, nil, nil, nil); !errors.Is(mErr, ErrConflict) {
		t.Fatalf("R10-P0-02: mergeSessionJSONFields during paused CreateSession MUST return ErrConflict, got %v", mErr)
	}

	close(release)
	if cErr := <-createDone; cErr == nil {
		t.Fatal("expected forced create failure")
	}

	// Defense-in-depth: conditional compensation MUST refuse to delete a session that already has a queue entry!
	stub, err := db.Sessions().Create(ctx, storage.Session{ID: "sess-r10-qguard", WorkspaceID: &wsRow.ID, Executor: "codex", Status: "new"})
	if err != nil {
		t.Fatalf("create stub: %v", err)
	}
	if _, _, _, err := mgr.AddQueue(ctx, stub.ID, "keep-me", nil, nil, nil, ""); err != nil {
		t.Fatalf("AddQueue on stub: %v", err)
	}
	mgr.cleanupFailedSessionCreate(ctx, stub.ID, stub.Revision)
	var sCnt, qCnt int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM sessions WHERE id = ?`, stub.ID).Scan(&sCnt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM queue_entries WHERE session_id = ?`, stub.ID).Scan(&qCnt)
	if sCnt != 1 || qCnt != 1 {
		t.Fatalf("R10-P0-02: conditional compensation deleted session with acknowledged queue entry! sessions=%d queues=%d", sCnt, qCnt)
	}
}

func TestR10_P0_03_ForkSessionCreationOwnershipAndConditionalCompensation(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "r10-p003.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	gateDir := t.TempDir()
	enteredFile := filepath.Join(gateDir, "fork.entered")
	gateFile := filepath.Join(gateDir, "fork.gate")

	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r10-p003", Path: t.TempDir()})
	mgr, err := NewManager(ctx, ManagerOptions{
		DB: db, DataDir: dataDir,
		ProxySpawner: func(_ context.Context, _ storage.Session, wsPath string) (proxy.SpawnSpec, error) {
			return proxy.SpawnSpec{
				Command: os.Args[0], Args: []string{"-test.run=^TestSessionProxyHelperProcess$"},
				WorkDir: wsPath, HostVersion: "0.8.0-test",
				EnvOptions: proxy.ProxyEnvOptions{
					PluginID: "codex", PluginDataDir: filepath.Join(dataDir, "pd"),
					ExtraOverrides: map[string]string{
						"GIAN_TEST_SESSION_PROXY": "1",
						"GIAN_TEST_FORK_ENTERED":  enteredFile,
						"GIAN_TEST_FORK_GATE":     gateFile,
					},
				},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	src, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession src: %v", err)
	}

	dstID := "fork-delay-r10"
	forkErrCh := make(chan error, 1)
	var forked storage.Session
	go func() {
		f, _, fErr := mgr.ForkSession(ctx, ForkSessionInput{
			SourceSessionID: src.ID,
			NewSessionID:    dstID,
			Anchor:          ForkAnchorInput{Type: "head"},
		})
		forked = f
		forkErrCh <- fErr
	}()

	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(enteredFile); err == nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	// While ForkSession is in flight, RecoverSession, SendMessage, and AddQueue MUST reject dstID!
	if _, err := mgr.RecoverSession(ctx, dstID); !errors.Is(err, ErrConflict) {
		t.Fatalf("R10-P0-03: RecoverSession on in-flight ForkSession dst MUST fail with ErrConflict, got %v", err)
	}
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: dstID, Text: "hijack", Busy: "fail"}); !errors.Is(err, ErrConflict) {
		t.Fatalf("R10-P0-03: SendMessage on in-flight ForkSession dst MUST fail with ErrConflict, got %v", err)
	}
	if _, _, _, err := mgr.AddQueue(ctx, dstID, "hijack-q", nil, nil, nil, ""); !errors.Is(err, ErrConflict) {
		t.Fatalf("R10-P0-03: AddQueue on in-flight ForkSession dst MUST fail with ErrConflict, got %v", err)
	}

	_ = os.WriteFile(gateFile, []byte("go"), 0o600)
	if err := <-forkErrCh; err != nil {
		t.Fatalf("ForkSession failed: %v", err)
	}

	// Start a live turn on the forked session and prove cleanupFailedForkCreate NEVER deletes it!
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: forked.ID, Text: "hold:fork-turn", Busy: "fail"}); err != nil {
		t.Fatalf("SendMessage on fork: %v", err)
	}
	mgr.cleanupFailedForkCreate(ctx, forked.ID, forked.Revision, 0)
	savedLS := mgr.takeLiveSession(forked.ID)
	mgr.cleanupFailedForkCreate(ctx, forked.ID, forked.Revision, 0)
	mgr.liveMu.Lock()
	mgr.live[forked.ID] = savedLS
	mgr.liveMu.Unlock()

	var sCnt, tCnt int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM sessions WHERE id = ?`, forked.ID).Scan(&sCnt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM turns WHERE session_id = ?`, forked.ID).Scan(&tCnt)
	if sCnt != 1 || tCnt != 1 {
		t.Fatalf("R10-P0-03: fork conditional compensation destroyed live forked turns! sessions=%d turns=%d", sCnt, tCnt)
	}
}

func TestR10_P1_01_RebindTeardownIdentityCheckedDoesNotKillReplacement(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "r10-p101.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r10-p101", Path: t.TempDir()})
	agA, _ := db.Agents().Create(ctx, storage.Agent{ID: "r10-rb-a", Name: "A", PluginID: "codex", Executor: "codex", HomeMode: "custom", HomePath: t.TempDir(), Enabled: true})
	agB, _ := db.Agents().Create(ctx, storage.Agent{ID: "r10-rb-b", Name: "B", PluginID: "codex", Executor: "codex", HomeMode: "custom", HomePath: t.TempDir(), Enabled: true})

	mgr, err := NewManager(ctx, ManagerOptions{
		DB: db, DataDir: dataDir,
		ProxySpawner: func(_ context.Context, s storage.Session, wsPath string) (proxy.SpawnSpec, error) {
			home := agA.HomePath
			closeDelay := "250"
			if s.AgentID != nil && *s.AgentID == agB.ID {
				home = agB.HomePath
				closeDelay = "0"
			}
			return proxy.SpawnSpec{
				Command: os.Args[0], Args: []string{"-test.run=^TestSessionProxyHelperProcess$"},
				WorkDir: wsPath, HostVersion: "0.8.0-test",
				EnvOptions: proxy.ProxyEnvOptions{
					PluginID: "codex", PluginDataDir: filepath.Join(dataDir, "pd"),
					AgentHome: home,
					ExtraOverrides: map[string]string{
						"GIAN_TEST_SESSION_PROXY":       "1",
						"GIAN_TEST_PROXY_SCOPE":         "session",
						"GIAN_TEST_SESS_CLOSE_DELAY_MS": closeDelay,
						"GIAN_TEST_PROXY_DISABLE_CAPS":  "session.replay,session.fork,session.fork.atTurn",
					},
				},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, AgentID: &agA.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	// Rebind A -> B (old client delays session.close by 250ms) and concurrently run RecoverSession!
	rebindDone := make(chan error, 1)
	go func() {
		_, pErr := mgr.PatchSession(ctx, sess.ID, SessionPatch{AgentID: &agB.ID})
		rebindDone <- pErr
	}()
	// Wait until DB agent_id flips to agB while old client's session.close is still in flight.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if cur, gErr := db.Sessions().Get(ctx, sess.ID); gErr == nil && cur.AgentID != nil && *cur.AgentID == agB.ID {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	recDone := make(chan error, 1)
	go func() {
		_, rErr := mgr.RecoverSession(ctx, sess.ID)
		recDone <- rErr
	}()

	if err := <-rebindDone; err != nil {
		t.Fatalf("R10-P1-01: rebind failed: %v", err)
	}
	if err := <-recDone; err != nil {
		t.Fatalf("R10-P1-01: concurrent recovery during delayed rebind teardown failed: %v", err)
	}
	ls := mgr.getLiveSession(sess.ID)
	if ls == nil || ls.client == nil || ls.client.IsClosed() || ls.agentID != agB.ID {
		t.Fatalf("R10-P1-01: replacement client was closed or missing after delayed rebind teardown! ls=%+v", ls)
	}
	if _, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: sess.ID, Text: "after-rebind-recover", Busy: "fail"}); err != nil {
		t.Fatalf("R10-P1-01: SendMessage on replacement client failed: %v", err)
	}
}

func TestR10_P1_02_StopPluginClientsFencesBlockedPublication(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "r10-p102.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r10-p102", Path: t.TempDir()})
	spawnerDone := make(chan struct{})
	var once sync.Once
	mgr, err := NewManager(ctx, ManagerOptions{
		DB: db, DataDir: dataDir,
		ProxySpawner: func(_ context.Context, _ storage.Session, wsPath string) (proxy.SpawnSpec, error) {
			once.Do(func() { close(spawnerDone) })
			return proxy.SpawnSpec{
				Command: os.Args[0], Args: []string{"-test.run=^TestSessionProxyHelperProcess$"},
				WorkDir: wsPath, HostVersion: "0.8.0-test",
				EnvOptions: proxy.ProxyEnvOptions{
					PluginID: "codex", PluginDataDir: filepath.Join(dataDir, "pd"),
					ExtraOverrides: map[string]string{
						"GIAN_TEST_SESSION_PROXY":      "1",
						"GIAN_TEST_PROXY_DISABLE_CAPS": "session.replay,session.fork,session.fork.atTurn",
					},
				},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	sessID := "sess-r10-plugin-fence"
	// Hold lockSessionOp(sessID) so CreateSession's publication blocks right at lockSessionOp!
	unlockSess := mgr.lockSessionOp(sessID)

	createErrCh := make(chan error, 1)
	go func() {
		_, cErr := mgr.CreateSession(ctx, CreateSessionInput{ID: sessID, WorkspaceID: &wsRow.ID, Executor: "codex"})
		createErrCh <- cErr
	}()

	select {
	case <-spawnerDone:
	case <-time.After(3 * time.Second):
		unlockSess()
		t.Fatal("R10-P1-02: CreateSession did not reach spawner")
	}
	// Wait until supervisor has the spawned client registered (meaning SessionCreate completed or is running and publication is blocked on lockSessionOp).
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		if _, ok := mgr.supervisor.Get(executorSupervisorKey("codex")); ok {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	time.Sleep(80 * time.Millisecond)

	// Complete StopPluginClients while publication is blocked!
	if err := mgr.StopPluginClients(ctx, "codex"); err != nil {
		unlockSess()
		t.Fatalf("StopPluginClients: %v", err)
	}
	// Now release publication lock -> blocked CreateSession MUST detect pluginGen fence / closed client and fail!
	unlockSess()

	cErr := <-createErrCh
	if !errors.Is(cErr, ErrConflict) {
		t.Fatalf("R10-P1-02: blocked publication after StopPluginClients MUST fail with ErrConflict, got %v", cErr)
	}
	if ls := mgr.getLiveSession(sessID); ls != nil {
		t.Fatalf("R10-P1-02: closed client leaked into m.live after StopPluginClients! closed=%v", ls.client != nil && ls.client.IsClosed())
	}
}

func TestR10_P1_03_DeleteParentOfSessionScopedForkKeepsChildAlive(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "r10-p103.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r10-p103", Path: t.TempDir()})
	mgr, err := NewManager(ctx, ManagerOptions{
		DB: db, DataDir: dataDir,
		ProxySpawner: func(_ context.Context, _ storage.Session, wsPath string) (proxy.SpawnSpec, error) {
			return proxy.SpawnSpec{
				Command: os.Args[0], Args: []string{"-test.run=^TestSessionProxyHelperProcess$"},
				WorkDir: wsPath, HostVersion: "0.8.0-test",
				EnvOptions: proxy.ProxyEnvOptions{
					PluginID: "codex", PluginDataDir: filepath.Join(dataDir, "pd"),
					ExtraOverrides: map[string]string{
						"GIAN_TEST_SESSION_PROXY": "1",
						"GIAN_TEST_PROXY_SCOPE":   "session",
					},
				},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	parent, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
	if err != nil {
		t.Fatalf("CreateSession parent: %v", err)
	}
	child, _, err := mgr.ForkSession(ctx, ForkSessionInput{
		SourceSessionID: parent.ID,
		Anchor:          ForkAnchorInput{Type: "head"},
	})
	if err != nil {
		t.Fatalf("ForkSession: %v", err)
	}

	// Deleting parent MUST NOT kill the shared dedicated client while forked child is still live!
	if err := mgr.DeleteSession(ctx, parent.ID, nil); err != nil {
		t.Fatalf("DeleteSession parent: %v", err)
	}
	rec, err := mgr.SendMessage(ctx, SendMessageInput{SessionID: child.ID, Text: "child-still-works", Busy: "fail"})
	if err != nil || rec.State != "started" {
		t.Fatalf("R10-P1-03: SendMessage to forked child failed after deleting parent! rec=%+v err=%v", rec, err)
	}

	// Wait briefly for child's turn to complete, then delete child -> dedicated client & clientMeta MUST be cleaned!
	time.Sleep(100 * time.Millisecond)
	if err := mgr.DeleteSession(ctx, child.ID, nil); err != nil {
		t.Fatalf("DeleteSession child: %v", err)
	}
	mgr.liveMu.RLock()
	liveCnt := len(mgr.live)
	metaCnt := len(mgr.clientMeta)
	mgr.liveMu.RUnlock()
	if liveCnt != 0 || metaCnt != 0 {
		t.Fatalf("R10-P1-03: expected live=0 meta=0 after deleting last forked descendant, got live=%d meta=%d", liveCnt, metaCnt)
	}
}

func TestR10_P1_04_InteractionExpiryAndResolutionRejectRaiseIgnore(t *testing.T) {
	for _, tc := range []struct {
		name        string
		triggerName string
		triggerSQL  string
	}{
		{
			name:        "raise-ignore-on-inbox-items",
			triggerName: "ignore_r10_inbox",
			triggerSQL:  `CREATE TRIGGER ignore_r10_inbox BEFORE UPDATE ON inbox_items BEGIN SELECT RAISE(IGNORE); END`,
		},
		{
			name:        "raise-ignore-on-sessions",
			triggerName: "ignore_r10_sessions",
			triggerSQL:  `CREATE TRIGGER ignore_r10_sessions BEFORE UPDATE ON sessions WHEN OLD.status = 'pending' BEGIN SELECT RAISE(IGNORE); END`,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			dataDir := t.TempDir()
			db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "r10-p104.db")})
			if err != nil {
				t.Fatalf("sqlite.Open: %v", err)
			}
			t.Cleanup(func() { _ = db.Close() })

			b := bus.New()
			approvalCh, unsub := b.Subscribe("approval:updated", 16)
			defer unsub()

			mgr, err := NewManager(ctx, ManagerOptions{
				DB:                 db,
				Bus:                b,
				DataDir:            dataDir,
				InteractionTimeout: 120 * time.Millisecond,
				ProxySpawner: func(_ context.Context, _ storage.Session, wsPath string) (proxy.SpawnSpec, error) {
					return proxy.SpawnSpec{
						Command: os.Args[0], Args: []string{"-test.run=^TestSessionProxyHelperProcess$"},
						WorkDir: wsPath, HostVersion: "0.8.0-test",
						EnvOptions: proxy.ProxyEnvOptions{
							PluginID: "codex", PluginDataDir: filepath.Join(dataDir, "pd"),
							ExtraOverrides: map[string]string{"GIAN_TEST_SESSION_PROXY": "1"},
						},
					}, nil
				},
			})
			if err != nil {
				t.Fatalf("NewManager: %v", err)
			}
			t.Cleanup(func() { _ = mgr.Close(context.Background()) })

			wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r10-p104", Path: t.TempDir()})
			sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
			if err != nil {
				t.Fatalf("CreateSession: %v", err)
			}
			mgr.liveMu.Lock()
			ls := mgr.live[sess.ID]
			ls.activeTurnID = "turn-r10-p104"
			ls.activeTurnNumber = 1
			client := ls.client
			streamID := ls.streamID
			mgr.liveMu.Unlock()

			_, _ = db.Writer().ExecContext(ctx, `INSERT INTO turns (id, session_id, turn_number, status, input_json) VALUES ('turn-r10-p104', ?, 1, 'running', '[]')`, sess.ID)
			_, _ = db.Writer().ExecContext(ctx, `UPDATE sessions SET status = 'running' WHERE id = ?`, sess.ID)

			interID := "inter-r10-ign"
			mgr.handleProxyNotification(&proxy.Notification{
				Client:    client,
				Method:    proxy.NotifyInteractionRequested,
				FrameType: proxy.FrameInteractionRequested,
				Scope:     proxy.ScopeTurn,
				SessionID: sess.ID,
				StreamID:  streamID,
				TurnID:    "turn-r10-p104",
				Data: proxy.InteractionRequestedData{
					InteractionID: interID,
					Title:         "Approve",
					Description:   "Approve",
					Presentation:  proxy.InteractionPresentation{Kind: "approval"},
					Actions:       []proxy.InteractionAction{{ID: "allow_once", Label: "Allow Once"}},
				},
			})

			// Install RAISE(IGNORE) trigger AFTER interaction.requested set session='pending' & inbox='pending'.
			if _, err := db.Writer().ExecContext(ctx, tc.triggerSQL); err != nil {
				t.Fatalf("create trigger: %v", err)
			}

			// Also probe handleInteractionResolved under RAISE(IGNORE) -> MUST roll back cleanly!
			mgr.handleProxyNotification(&proxy.Notification{
				Client:    client,
				Method:    proxy.NotifyInteractionResolved,
				FrameType: proxy.FrameInteractionResolved,
				Scope:     proxy.ScopeTurn,
				SessionID: sess.ID,
				StreamID:  streamID,
				TurnID:    "turn-r10-p104",
				Data:      proxy.InteractionResolvedData{InteractionID: interID, Outcome: "responded", ActionID: "allow_once"},
			})

			// Wait past expiry deadline while RAISE(IGNORE) trigger stays active!
			time.Sleep(240 * time.Millisecond)

			select {
			case ev := <-approvalCh:
				t.Fatalf("R10-P1-04 (%s): emitted approval:updated despite RAISE(IGNORE)! ev=%+v", tc.name, ev)
			default:
			}
			var interSt, inboxSt, sessSt string
			_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = ?`, interID).Scan(&interSt)
			_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM inbox_items WHERE id = ?`, "approval:"+interID).Scan(&inboxSt)
			_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM sessions WHERE id = ?`, sess.ID).Scan(&sessSt)
			if interSt != "pending" || inboxSt != "pending" || sessSt != "pending" {
				t.Fatalf("R10-P1-04 (%s): split state committed under RAISE(IGNORE)! inter=%q inbox=%q sess=%q", tc.name, interSt, inboxSt, sessSt)
			}

			// Drop trigger -> rescheduled expiry retry MUST commit atomically and emit approval:updated!
			_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER `+tc.triggerName)
			select {
			case <-approvalCh:
			case <-time.After(2 * time.Second):
				t.Fatalf("R10-P1-04 (%s): expiry retry did not complete after dropping RAISE(IGNORE) trigger", tc.name)
			}
			_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM proxy_interactions WHERE id = ?`, interID).Scan(&interSt)
			_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM inbox_items WHERE id = ?`, "approval:"+interID).Scan(&inboxSt)
			_ = db.Reader().QueryRowContext(ctx, `SELECT status FROM sessions WHERE id = ?`, sess.ID).Scan(&sessSt)
			if interSt != "expired" || inboxSt != "resolved" || sessSt != "running" {
				t.Fatalf("R10-P1-04 (%s): post-retry state mismatch! inter=%q inbox=%q sess=%q", tc.name, interSt, inboxSt, sessSt)
			}
		})
	}
}

func TestR10_P2_01_DedicatedCreateDeleteCyclesZeroClientMetaLeak(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dataDir, "r10-p201.db")})
	if err != nil {
		t.Fatalf("sqlite.Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	wsRow, _ := db.Workspaces().Create(ctx, storage.Workspace{Name: "r10-p201", Path: t.TempDir()})
	mgr, err := NewManager(ctx, ManagerOptions{
		DB: db, DataDir: dataDir,
		ProxySpawner: func(_ context.Context, _ storage.Session, wsPath string) (proxy.SpawnSpec, error) {
			return proxy.SpawnSpec{
				Command: os.Args[0], Args: []string{"-test.run=^TestSessionProxyHelperProcess$"},
				WorkDir: wsPath, HostVersion: "0.8.0-test",
				EnvOptions: proxy.ProxyEnvOptions{
					PluginID: "codex", PluginDataDir: filepath.Join(dataDir, "pd"),
					ExtraOverrides: map[string]string{
						"GIAN_TEST_SESSION_PROXY":      "1",
						"GIAN_TEST_PROXY_SCOPE":        "session",
						"GIAN_TEST_PROXY_DISABLE_CAPS": "session.replay,session.fork,session.fork.atTurn",
					},
				},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	for i := 0; i < 3; i++ {
		sess, err := mgr.CreateSession(ctx, CreateSessionInput{WorkspaceID: &wsRow.ID, Executor: "codex"})
		if err != nil {
			t.Fatalf("cycle %d CreateSession: %v", i, err)
		}
		if err := mgr.DeleteSession(ctx, sess.ID, nil); err != nil {
			t.Fatalf("cycle %d DeleteSession: %v", i, err)
		}
	}

	mgr.liveMu.RLock()
	liveCnt := len(mgr.live)
	metaCnt := len(mgr.clientMeta)
	refCnt := len(mgr.clientAttachRefs)
	retireCnt := len(mgr.clientRetireOnZero)
	mgr.liveMu.RUnlock()
	if liveCnt != 0 || metaCnt != 0 || refCnt != 0 || retireCnt != 0 {
		t.Fatalf("R10-P2-01: closed dedicated clients leaked! live=%d clientMeta=%d attachRefs=%d retireOnZero=%d", liveCnt, metaCnt, refCnt, retireCnt)
	}
}
