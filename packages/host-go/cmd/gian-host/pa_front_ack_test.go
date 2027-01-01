package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pafront"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/slackbridge"
	"github.com/RichToyo/Gian-IM/pkg/contract"
)

const ackHint = "[The owner already received a short acknowledgement. Do not send another. Still deliver the answer.]"

var (
	antigravityRelayURLRe    = regexp.MustCompile(`^http://(127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})/internal/mcp$`)
	antigravityRelayBearerRe = regexp.MustCompile(`^Bearer gian_mcp_v1\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.[A-Za-z0-9_-]{43}$`)
)

// TestAckProxy is the isolated child used by TestPAFrontWire. Only the
// restricted process gets this stub. The regular agent remains TestIMStubAgent.
func TestAckProxy(t *testing.T) {
	if os.Getenv("GIAN_ACK_STUB") == "" {
		return
	}
	out := proxy.NewNDJSONWriter(os.Stdout, proxy.MaxNDJSONLineBytes)
	in := proxy.NewNDJSONReader(os.Stdin, proxy.MaxNDJSONLineBytes)
	provider, model, effort, tier := "claude", "haiku", "low", proxy.CapHostOnlyStrict
	if family := os.Getenv("GIAN_TEST_IM_PROVIDER"); family != "" {
		provider, model = family, os.Getenv("GIAN_TEST_FRONT_MODEL")
		if family == "claude" {
			tier = proxy.CapHostOnlyStrict
		} else {
			tier = proxy.CapHostOnlyBestEffort
		}
		if e := os.Getenv("GIAN_TEST_FRONT_EFFORT"); e != "" {
			effort = e
		}
	}
	effortKey := defaultFrontEffortKey(provider)
	otherEffortKey := "thinking"
	if effortKey == "thinking" {
		otherEffortKey = "effort"
	}
	expectOmitEffort := os.Getenv("GIAN_TEST_FRONT_OMIT_EFFORT") == "1"
	resolveScenario := os.Getenv("GIAN_TEST_FRONT_RESOLVE_SCENARIO")
	var sess proxy.WireSession
	var transport proxy.HostServiceTransport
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
		reply := func(result any) { _ = out.WriteFrame(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": result}) }
		if control := os.Getenv("GIAN_WARM_POOL_STUB"); control != "" {
			warmPoolProxyControl(t, control, req.Method, out, sess, transport)
		}
		switch req.Method {
		case "initialize":
			caps := map[string]int{proxy.CapToolProfile: 1, tier: 1, proxy.CapIntegrationMCPStreamHTTP: 1}
			if resolveScenario != "" {
				caps[proxy.CapCatalogResolve] = 1
			}
			reply(proxy.InitializeResult{Protocol: proxy.InitializeProtocolRes{Name: proxy.ProtocolName, Version: "2.3"},
				Plugin: proxy.InitializePluginRes{ID: provider, Name: "Stub", Version: "1.0.0"}, Process: proxy.InitializeProcessRes{Scope: proxy.ProcessScopeShared},
				Capabilities: caps})
		case "session.create":
			var p proxy.SessionCreateParams
			if json.Unmarshal(req.Params, &p) != nil || !strings.Contains(string(req.Params), `"toolProfile":"host_only"`) || p.NativeSession != nil || len(p.HostServices) != 1 || p.HostServices[0].ID != "gian" {
				os.Exit(2)
			}
			transport = p.HostServices[0].Transport
			if !antigravityRelayURLRe.MatchString(transport.URL) || !antigravityRelayBearerRe.MatchString(transport.Headers["Authorization"]) {
				os.Exit(6)
			}
			if recordPath := os.Getenv("GIAN_TEST_FRONT_RECORD_TRANSPORT"); recordPath != "" {
				if raw, err := json.Marshal(transport); err == nil {
					_ = os.WriteFile(recordPath, raw, 0600)
				}
			}
			sess = proxy.WireSession{ID: p.SessionID, StreamID: "front", State: "idle", ToolProfile: p.ToolProfile}
			if resolveScenario != "" {
				sess.TurnConfigRevision = "rev-stub-1"
				sess.TurnConfigOptions = []proxy.ConfigOption{
					{ID: "model", Binding: "turn", Control: "select", DefaultValue: "gemini-4-neon", Choices: []proxy.ConfigChoice{{Value: "gemini-4-neon"}, {Value: "gemini-3-flash"}}},
					{ID: "thinking", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "low"}, {Value: "medium"}, {Value: "high"}}},
				}
			}
			reply(proxy.SessionResult{Session: sess})
		case "catalog.resolve":
			var p proxy.CatalogResolveParams
			if json.Unmarshal(req.Params, &p) != nil || p.CatalogRevision == "" {
				os.Exit(5)
			}
			switch resolveScenario {
			case "agy_flash_medium":
				if p.TurnConfig["model"] != "gemini-3-flash" {
					os.Exit(5)
				}
				reply(proxy.CatalogResolveResult{
					CatalogResult: proxy.CatalogResult{
						CatalogRevision: p.CatalogRevision,
						ConfigOptions: []proxy.ConfigOption{
							{ID: "model", Binding: "turn", Control: "select", DefaultValue: "gemini-3-flash"},
							{ID: "thinking", Binding: "turn", Control: "select", Choices: []proxy.ConfigChoice{{Value: "medium"}, {Value: "high"}}},
						},
					},
				})
			default:
				reply(proxy.CatalogResolveResult{CatalogResult: proxy.CatalogResult{CatalogRevision: p.CatalogRevision}})
			}
		case "turn.start":
			var p proxy.TurnStartParams
			if json.Unmarshal(req.Params, &p) != nil || len(p.Input) != 1 || !strings.HasPrefix(p.Input[0].Text, ackSystemPrompt+"\n") {
				os.Exit(3)
			}
			if model == "" {
				if _, hasModel := p.Config["model"]; hasModel {
					os.Exit(3)
				}
			} else if p.Config["model"] != model {
				os.Exit(3)
			}
			if expectOmitEffort {
				if _, hasEffort := p.Config[effortKey]; hasEffort {
					os.Exit(3)
				}
			} else if p.Config[effortKey] != effort {
				os.Exit(3)
			}
			if _, hasWrongKey := p.Config[otherEffortKey]; hasWrongKey {
				os.Exit(3)
			}
			sess.State = "running"
			if tier == proxy.CapHostOnlyStrict {
				sess.ReportedTools = &[]string{"mcp__gian__pa_front_respond"}
			}
			reply(proxy.TurnAcceptedResult{Accepted: true, TurnID: p.TurnID})
			switch text := string(req.Params); {
			case strings.Contains(text, "q-expired"):
				f, err := os.OpenFile(os.Getenv("GIAN_ACK_STUB"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
				if err != nil {
					os.Exit(4)
				}
				_, _ = f.WriteString("started\n")
				_ = f.Close()
				continue
			case strings.Contains(text, "q-hold-wire-eof"):
				os.Exit(0)
			}
			go func() {
				body := `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"pa_front_respond","arguments":{"kind":"ack","text":"On it."}}}`
				r, _ := http.NewRequest(http.MethodPost, transport.URL, strings.NewReader(body))
				r.Header.Set("Content-Type", "application/json")
				r.Header.Set("Authorization", transport.Headers["Authorization"])
				if res, err := http.DefaultClient.Do(r); err == nil {
					res.Body.Close()
				}
			}()
		case "session.get":
			reply(proxy.SessionResult{Session: sess})
		default:
			reply(proxy.OKResult{OK: true})
		}
	}
}

func TestPAFrontWire(t *testing.T) {
	h := ackFixture(t, nil)
	installAckProxy(h)
	h.start()
	m := h.say(h.dm, "q-hold", "")
	h.agentGets("turn q-hold")
	h.eventually("MCP call", func() bool { return h.request(h.botPA, m).Ack != parequest.AckOpen })
	h.release()
	h.done(m, parequest.AckSent)
	h.check(h.dm, 0, "On it.", "answer q-hold")
	if got := newRequestAPI(h.imHost).expect("GET", "/api/pa/bots/"+h.botPA.ID, "", 200); !strings.Contains(got, `"enforcement":"strict"`) {
		t.Fatal(got)
	}
}

func installAckProxy(h *ackHost) {
	t := h.T
	h.exec(`INSERT OR REPLACE INTO config (key,value) VALUES ('pa_front_model','haiku'),('pa_front_effort','low')`)
	h.quit()
	path := filepath.Join(h.root, "proxies", "cc-proxy")
	stub, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	script := fmt.Sprintf("#!/bin/sh\ncase \"$PWD\" in */gian-pa-front-*) GIAN_ACK_STUB='%s' exec '%s' -test.run='^TestAckProxy$';; esac\n", filepath.Join(h.root, "hanging-turns"), os.Args[0])
	if err := os.WriteFile(path, append([]byte(script), stub...), 0755); err != nil {
		t.Fatal(err)
	}
}

func TestPAFrontRefusesWeakProof(t *testing.T) {
	if proxy.InspectFront("claude", map[string]int{proxy.CapToolProfile: 1, proxy.CapHostOnlyBestEffort: 1, proxy.CapIntegrationMCPStreamHTTP: 1}).Eligible {
		t.Fatal("best effort")
	}
	for _, tools := range [][]string{nil, {}, {"Bash"}, {"mcp__gian__pa.front.respond"}, {"mcp__gian__pa_front_respond", "Bash"}} {
		if frontProof(proxy.WireSession{ToolProfile: hostOnly, StreamID: "s", State: "running", ReportedTools: &tools}, "s") {
			t.Fatalf("accepted %q", tools)
		}
	}
}

type ackHost struct {
	*imHost
	botPA pa.Bot
	dm    string
	calls atomic.Int32
}

func ackFixture(t *testing.T, run func(context.Context, pafront.Grant) error) *ackHost {
	h := &ackHost{imHost: newRequestHost(t)}
	h.botPA, h.dm = h.assistant("Ada")
	if err := h.db.Settings().SetRaw(t.Context(), "pa_front_mode:"+h.botPA.ID, "ack"); err != nil {
		t.Fatal(err)
	}
	h.quit()
	h.start()
	f := h.m45.imFlow.(*imRequestFlow).front
	if f == nil {
		t.Fatal("front disabled")
	}
	if run != nil {
		f.run = func(ctx context.Context, r parequest.Request, _ string, g pafront.Grant) error {
			h.calls.Add(1)
			if deadline, ok := ctx.Deadline(); !ok || !deadline.Equal(r.Sent.Add(10*time.Second)) {
				t.Error("wrong deadline")
			}
			return run(ctx, g)
		}
	}
	return h
}

func (h *ackHost) check(conv string, calls int32, want ...string) {
	h.Helper()
	list, err := h.m45.IMV2.LocalClient().ListMessages(h.Context(), conv, "")
	if err != nil {
		h.Fatal(err)
	}
	var got []string
	for _, m := range list {
		if m.Sender.Kind == contract.Bot {
			if strings.HasPrefix(m.ClientMsgID, parequest.OwnPrefix) && !strings.HasSuffix(m.ClientMsgID, ":ack") {
				h.Fatalf("unexpected notice: %s", m.Body)
			}
			got = append(got, strings.TrimPrefix(m.Body, "Let me look.\n\n"))
		}
	}
	if !slices.Equal(got, want) || h.calls.Load() != calls {
		h.Fatalf("posts=%q calls=%d, want %q calls=%d", got, h.calls.Load(), want, calls)
	}
}

func (h *ackHost) done(m contract.Message, ack string) {
	h.Helper()
	if r := h.becomes(h.botPA, m, parequest.Done, ""); r.Ack != ack {
		h.Fatalf("slot %q, want %q", r.Ack, ack)
	}
}

func TestPAFrontOff(t *testing.T) {
	h := newRequestHost(t)
	bot, dm := h.assistant("Ada")
	if h.m45.imFlow.(*imRequestFlow).front.bind(t.Context(), bot.ID) != nil {
		t.Fatal("front enabled by default")
	}
	m := h.say(dm, "q-off", "")
	a := &ackHost{imHost: h, botPA: bot}
	a.done(m, parequest.AckSkipped)
	a.check(dm, 0, "answer q-off")
	if strings.Contains(h.told("q-off"), ackHint) {
		t.Fatal("changed legacy prompt")
	}
}

func TestPAFrontConfig(t *testing.T) {
	h := newRequestHost(t)
	bot, _ := h.assistant("Ada")
	f := h.m45.imFlow.(*imRequestFlow).front
	h.exec("INSERT OR REPLACE INTO config (key,value) VALUES ('pa_front_mode','ack'),('pa_front_model','haiku'),('pa_front_effort','low')")
	if f.bind(t.Context(), bot.ID) == nil {
		t.Fatal("missing global defaults")
	}
	for _, tc := range []struct{ key, value string }{{"mode", "off"}, {"mode", "answer"}, {"model", "-bad"}, {"effort", "bogus"}} {
		key := "pa_front_" + tc.key + ":" + bot.ID
		h.exec("INSERT OR REPLACE INTO config (key,value) VALUES (?,?)", key, tc.value)
		if f.bind(t.Context(), bot.ID) != nil {
			t.Fatalf("accepted %s=%s", key, tc.value)
		}
		h.exec("DELETE FROM config WHERE key=?", key)
	}
}

func ackNow(ctx context.Context, g pafront.Grant) error { return g.CommitAck(ctx, "Got it.") }

func TestPAFrontParallel(t *testing.T) {
	posted := make(chan error, 1)
	h := ackFixture(t, func(ctx context.Context, g pafront.Grant) error {
		err := ackNow(ctx, g)
		posted <- err
		return err
	})
	start := time.Now()
	m := h.say(h.dm, "q-hold", "")
	select {
	case err := <-posted:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("no acknowledgement")
	}
	if elapsed := time.Since(start); elapsed >= 100*time.Millisecond {
		t.Fatalf("ack took %v", elapsed)
	}
	h.agentGets("turn q-hold")
	// S2 can start on either side of the IM commit. The burst test below
	// checks the hint with a guaranteed prior delivery.
	h.check(h.dm, 1, "Got it.")
	time.Sleep(500 * time.Millisecond)
	h.release()
	h.done(m, parequest.AckSent)
	h.check(h.dm, 1, "Got it.", "answer q-hold")
}

func TestPAFrontFastS2(t *testing.T) {
	release := make(chan struct{})
	result := make(chan error, 1)
	h := ackFixture(t, func(ctx context.Context, g pafront.Grant) error {
		select {
		case <-release:
		case <-ctx.Done():
			return ctx.Err()
		}
		result <- ackNow(ctx, g)
		return nil
	})
	var answers []string
	for i := range 30 {
		text := fmt.Sprintf("q-fast-%d", i)
		m := h.say(h.dm, text, "")
		h.done(m, parequest.AckSkipped)
		if strings.Contains(h.told(text), ackHint) {
			t.Fatal("suppressed S2 while S1 was still waiting")
		}
		select {
		case release <- struct{}{}:
		case <-time.After(time.Second):
			t.Fatalf("S1 not started on %d", i)
		}
		if err := <-result; !errors.Is(err, pafront.ErrLate) {
			t.Fatalf("late call: %v", err)
		}
		answers = append(answers, "answer "+text)
		h.check(h.dm, int32(i+1), answers...)
	}
}

func TestPAFrontBurst(t *testing.T) {
	h := ackFixture(t, ackNow)
	first := h.say(h.dm, "q-first", "")
	h.done(first, parequest.AckSent)
	second := h.say(h.dm, "q-second", "")
	h.done(second, parequest.AckSkipped)
	if second.CreatedAt.Sub(first.CreatedAt) >= 30*time.Second || !strings.Contains(h.told("q-second"), ackHint) {
		t.Fatal("dedup window or hint")
	}
	h.check(h.dm, 1, "Got it.", "answer q-first", "answer q-second")
}

func (h *ackHost) private(name string) string {
	conv, _, err := h.m45.IMV2.CreateLocalChannel(h.Context(), name, "", []string{"bot_" + h.botPA.ID}, false)
	if err != nil {
		h.Fatal(err)
	}
	return conv.ID
}

func (h *ackHost) join(conv string, who contract.Actor) {
	rt := h.m45.IMV2
	if err := rt.LocalClient().UpsertMember(h.Context(), contract.UpsertMemberCmd{OpID: "join-" + conv, Actor: rt.LocalOwner(), ConversationID: conv,
		Member: contract.Member{Actor: who, HostID: who.HostID, Role: contract.Participant}}); err != nil {
		h.Fatal(err)
	}
}

func TestPAFrontIneligible(t *testing.T) {
	h := ackFixture(t, ackNow)
	other, _ := h.assistant("Ben")
	for i, actor := range []contract.Actor{{Kind: contract.Human, ID: "guest"}, h.bot(other.ID)} {
		conv := h.private(fmt.Sprintf("room-%d", i))
		h.join(conv, actor)
		rt := h.m45.IMV2
		m, err := rt.LocalClient().SendMessage(t.Context(), contract.SendMessageCmd{ClientMsgID: "msg-" + conv, Actor: rt.LocalOwner(), ConversationID: conv,
			Body: "q-many", Mentions: []contract.Actor{h.bot(h.botPA.ID)}})
		if err != nil {
			t.Fatal(err)
		}
		h.done(m, parequest.AckSkipped)
		h.check(conv, 0, "answer q-many")
	}
	m := h.say(h.dm, " /q-command", "")
	h.done(m, parequest.AckSkipped)
	h.check(h.dm, 0, "answer q-command")
}

func TestPAFrontJoin(t *testing.T) {
	release := make(chan struct{})
	result := make(chan error, 1)
	h := ackFixture(t, func(ctx context.Context, g pafront.Grant) error {
		select {
		case <-release:
		case <-ctx.Done():
			return ctx.Err()
		}
		result <- ackNow(ctx, g)
		return nil
	})
	conv := h.private("solo")
	m := h.say(conv, "q-hold", "")
	h.agentGets("turn q-hold")
	h.eventually("S1", func() bool { return h.calls.Load() == 1 })
	h.join(conv, contract.Actor{Kind: contract.Human, ID: "guest"})
	close(release)
	if err := <-result; !errors.Is(err, pafront.ErrIneligible) {
		t.Fatalf("join: %v", err)
	}
	h.release()
	h.done(m, parequest.AckSkipped)
	h.check(conv, 1, "answer q-hold")
}

func TestPAFrontFailures(t *testing.T) {
	for name, run := range map[string]func(context.Context, pafront.Grant) error{
		"crash":   func(context.Context, pafront.Grant) error { panic("crash") },
		"error":   func(context.Context, pafront.Grant) error { return errors.New("no proxy") },
		"timeout": func(ctx context.Context, g pafront.Grant) error { <-ctx.Done(); return ackNow(ctx, g) },
	} {
		t.Run(name, func(t *testing.T) {
			h := ackFixture(t, run)
			m := h.say(h.dm, "q-hold", "")
			h.agentGets("turn q-hold")
			h.eventually("skipped slot", func() bool { return h.calls.Load() == 1 && h.request(h.botPA, m).Ack == parequest.AckSkipped })
			if got := h.told("q-hold"); got == "" || strings.Contains(got, ackHint) || strings.Contains(got, "Do not send one.") {
				t.Fatalf("S2 must remain free to acknowledge after %s: %q", name, got)
			}
			if name == "timeout" && time.Since(m.CreatedAt) < 10*time.Second {
				t.Fatal("early timeout")
			}
			h.release()
			h.done(m, parequest.AckSkipped)
			h.check(h.dm, 1, "answer q-hold")
		})
	}
}

func TestPAFrontSameAgentWire(t *testing.T) {
	for _, tc := range []struct {
		provider, binary, enforcement, model, effort, wantWireEffort string
	}{
		{"claude", "cc-proxy", "strict", "claude-opus-4-6", "high", "high"},
		{"claude", "cc-proxy", "strict", "", "", "low"},
		{"codex", "codex-proxy", "best_effort", "gpt-6.3-astra", "high", "high"},
		{"io.gian.antigravity", "antigravity-proxy", "best_effort", "gemini-4-neon", "high", "high"},
		{"kimi", "kimi-proxy", "best_effort", "kimi-code/k3.1-pro", "medium", "medium"},
		{"io.gian.antigravity", "antigravity-proxy", "best_effort", "", "", "low"},
	} {
		name := tc.provider
		if tc.model == "" {
			name += "_default_option_a"
		}
		t.Run(name, func(t *testing.T) {
			h := ackFixture(t, nil)
			var models []string
			switch tc.provider {
			case "claude":
				models = []string{"claude-opus-4-6", "claude-sonnet-4-6"}
			case "codex":
				models = []string{"heavy", "gpt-6.3-astra", "gpt-5-mini"}
			case "io.gian.antigravity":
				models = []string{"heavy", "gemini-4-neon", "gemini-helium", "gemini-3-flash"}
			case "kimi":
				models = []string{"heavy", "kimi-code/k3.1-pro", "kimi-k2-turbo"}
			}
			cfgJSON, _ := json.Marshal(map[string]any{"models": models})
			h.exec("UPDATE agents SET executor=?,plugin_id=?,config_json=? WHERE id='agent-1'", tc.provider, tc.provider, string(cfgJSON))
			h.exec("UPDATE sessions SET executor=? WHERE agent_id='agent-1'", tc.provider)
			h.quit()
			script := fmt.Sprintf(`#!/bin/sh
export GIAN_TEST_IM_PROVIDER='%s'
case "$PWD" in
*/gian-pa-front-*) GIAN_TEST_FRONT_MODEL='%s' GIAN_TEST_FRONT_EFFORT='%s' GIAN_ACK_STUB='wire' exec '%s' -test.run='^TestAckProxy$' ;;
*) GIAN_TEST_IM_STUB='%s' exec '%s' -test.run='^TestIMStubAgent$' ;;
esac
`, tc.provider, tc.model, tc.wantWireEffort, os.Args[0], filepath.Join(h.root, "agent"), os.Args[0])
			if err := os.WriteFile(filepath.Join(h.root, "proxies", tc.binary), []byte(script), 0755); err != nil {
				t.Fatal(err)
			}
			h.start()
			api := newRequestAPI(h.imHost)
			path := "/api/pa/bots/" + h.botPA.ID
			patchFront := map[string]any{"mode": "ack", "agentId": "agent-1", "model": tc.model, "effort": tc.effort}
			patchBody, _ := json.Marshal(map[string]any{"front": patchFront})
			api.expect("PATCH", path, string(patchBody), 200)
			api.expect("PATCH", path, `{"front":{"mode":"ack","agentId":"other"}}`, 409)
			if tc.provider != "claude" {
				api.expect("PATCH", path, `{"front":{"mode":"ack","model":"haiku"}}`, 409)
			} else {
				api.expect("PATCH", path, `{"front":{"mode":"ack","model":"gpt-6.3-astra"}}`, 409)
			}
			api.expect("PATCH", path, `{"front":{"mode":"ack","effort":"bogus"}}`, 400)
			api.expect("PATCH", path, `{"front":{"mode":"answer"}}`, 400)
			m := h.say(h.dm, "q-hold", "")
			h.agentGets("turn q-hold")
			h.eventually("isolated ack", func() bool { return h.request(h.botPA, m).Ack != parequest.AckOpen })
			h.release()
			h.done(m, parequest.AckSent)
			h.check(h.dm, 0, "On it.", "answer q-hold")
			var detail pa.BotDetail
			if err := json.Unmarshal([]byte(api.expect("GET", path, "", 200)), &detail); err != nil {
				t.Fatal(err)
			}
			f := detail.Bot.Front
			if f.Enforcement != tc.enforcement || !f.Eligible || !detail.Capabilities["paFrontEligible"] || f.Provider != tc.provider || f.Model != tc.model || f.Effort != tc.effort {
				t.Fatalf("wrong capability: %+v (want enforcement=%q model=%q effort=%q)", f, tc.enforcement, tc.model, tc.effort)
			}
			if got := api.expect("GET", "/api/im/conversations/"+h.dm+"/requests", "", 200); !strings.Contains(got, `"enforcement":"`+tc.enforcement+`"`) {
				t.Fatal(got)
			}
		})
	}
}

func TestPAFrontAgentDenylist(t *testing.T) {
	h := ackFixture(t, nil)
	api := newRequestAPI(h.imHost)
	path := "/api/pa/bots/" + h.botPA.ID
	f := h.m45.imFlow.(*imRequestFlow).front
	for _, family := range []string{"grok", "ai.deepseek.harness", "com.zhipu.zcode", "minimax", "pi", "unknown"} {
		h.exec("UPDATE agents SET executor=?,plugin_id=? WHERE id='agent-1'", family, family)
		h.exec("UPDATE sessions SET executor=? WHERE agent_id='agent-1'", family)
		api.expect("PATCH", path, `{"pa_front_mode":"ack"}`, 409)
		if f.bind(t.Context(), h.botPA.ID) != nil {
			t.Fatalf("allowed %s", family)
		}
	}
	h.exec("UPDATE agents SET executor='codex',plugin_id='claude' WHERE id='agent-1'")
	if f.bind(t.Context(), h.botPA.ID) != nil {
		t.Fatal("mixed plugin and executor")
	}
	h.exec("UPDATE agents SET plugin_id='codex' WHERE id='agent-1'")
	if f.bind(t.Context(), h.botPA.ID) != nil {
		t.Fatal("wrong S2 executor")
	}
	api.expect("PATCH", path, `{"pa_front_mode":"off"}`, 200)
}

func TestPAFrontProofTiers(t *testing.T) {
	s := proxy.WireSession{ID: "sid", StreamID: "s", ToolProfile: hostOnly, State: "running"}
	if frontSessionProof(s, "sid", "s", "strict") || !frontSessionProof(s, "sid", "s", "best_effort") {
		t.Fatal("inventory requirements")
	}
	for _, tier := range []string{"strict", "best_effort"} {
		if frontSessionProof(s, "other", "s", tier) || frontSessionProof(s, "sid", "other", tier) {
			t.Fatal("wrong session")
		}
		s.ReportedTools = &[]string{"Bash"}
		if frontSessionProof(s, "sid", "s", tier) {
			t.Fatal("unexpected tools")
		}
	}
}

func TestPAFrontOwnerChannelScope(t *testing.T) {
	for _, tc := range []struct {
		name                             string
		public, slack, approved, revoked bool
	}{
		{name: "private"},
		{name: "discoverable", public: true},
		{name: "verified Slack", slack: true, approved: true},
		{name: "unverified Slack", slack: true},
		{name: "Slack membership changed", slack: true, approved: true, revoked: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := ackFixture(t, ackNow)
			rt := h.m45.IMV2
			c, _, err := rt.CreateLocalChannel(t.Context(), "room", "", []string{"bot_" + h.botPA.ID}, tc.public)
			if err != nil {
				t.Fatal(err)
			}
			var checks atomic.Int32
			if tc.slack {
				f := h.m45.imFlow.(*imRequestFlow).front
				if err := f.slack.UpsertBotBinding(slackbridge.BotBinding{BotID: h.botPA.ID, SlackDMChannelID: "D1"}); err != nil {
					t.Fatal(err)
				}
				if err := f.slack.SetChannelMap(c.ID, "C1"); err != nil {
					t.Fatal(err)
				}
				f.verifySlack = func(ctx context.Context, channel, bot string, age time.Duration) (bool, error) {
					if channel != "C1" || bot != h.botPA.ID {
						return false, errors.New("wrong mapping")
					}
					checks.Add(1)
					return tc.approved && (age > 0 || !tc.revoked), nil
				}
			}
			m, err := rt.LocalClient().SendMessage(t.Context(), contract.SendMessageCmd{ClientMsgID: "owner", Actor: rt.LocalOwner(), ConversationID: c.ID,
				Body: "q-hold", Mentions: []contract.Actor{h.bot(h.botPA.ID)}})
			if err != nil {
				t.Fatal(err)
			}
			h.agentGets("turn q-hold")
			h.eventually("scope decision", func() bool { return h.request(h.botPA, m).Ack != parequest.AckOpen })
			h.release()
			if tc.public || tc.slack && (!tc.approved || tc.revoked) {
				h.done(m, parequest.AckSkipped)
				if !tc.revoked && h.calls.Load() != 0 {
					t.Fatal("started ineligible S1")
				}
			} else {
				h.done(m, parequest.AckSent)
				h.check(c.ID, 1, "Got it.", "answer q-hold")
			}
			if tc.approved && checks.Load() < 2 {
				t.Fatal("no fresh pre-post verification")
			}
		})
	}
}

func TestPAFrontAckSystemPrompt(t *testing.T) {
	for name, phrases := range map[string][]string{
		"no premature negatives": {"Never answer", "cannot see, verify, or find files, history, channels, or current state", "Leave all investigation and answers to System 2"},
		"no action claims":       {"Never act or claim", "stopped, cancelled, dispatched, or completed", `even if the message says "stop"`, "Acknowledge receipt only"},
		"natural acknowledgment": {"one concise, natural sentence", "in the owner's language", "Avoid boilerplate", "do not repeat or paraphrase the request at length"},
	} {
		t.Run(name, func(t *testing.T) {
			for _, phrase := range phrases {
				if !strings.Contains(ackSystemPrompt, phrase) {
					t.Errorf("missing %q", phrase)
				}
			}
		})
	}
}

func TestPAFrontColdStartTriggersS1AndResolvesSelectedModel(t *testing.T) {
	h := ackFixture(t, nil)
	// Empty ConfigJSON simulates a model that only exists in the live catalog
	// (unwarmed after a Host cold restart).
	h.exec("UPDATE agents SET executor=?,plugin_id=?,config_json='{}' WHERE id='agent-1'", "io.gian.antigravity", "io.gian.antigravity")
	h.exec("UPDATE sessions SET executor=? WHERE agent_id='agent-1'", "io.gian.antigravity")
	if err := h.db.Settings().SetRaw(t.Context(), "pa_front_mode:"+h.botPA.ID, "ack"); err != nil {
		t.Fatal(err)
	}
	if err := h.db.Settings().SetRaw(t.Context(), "pa_front_model:"+h.botPA.ID, "gemini-3-flash"); err != nil {
		t.Fatal(err)
	}
	h.quit()

	script := fmt.Sprintf(`#!/bin/sh
export GIAN_TEST_IM_PROVIDER='io.gian.antigravity'
case "$PWD" in
*/gian-pa-front-*) GIAN_TEST_FRONT_MODEL='gemini-3-flash' GIAN_TEST_FRONT_EFFORT='medium' GIAN_TEST_FRONT_RESOLVE_SCENARIO='agy_flash_medium' GIAN_ACK_STUB='wire' exec '%s' -test.run='^TestAckProxy$' ;;
*) GIAN_TEST_IM_STUB='%s' exec '%s' -test.run='^TestIMStubAgent$' ;;
esac
`, os.Args[0], filepath.Join(h.root, "agent"), os.Args[0])
	if err := os.WriteFile(filepath.Join(h.root, "proxies", "antigravity-proxy"), []byte(script), 0755); err != nil {
		t.Fatal(err)
	}
	// Simulated Host cold restart: no live proxy or catalog has been fetched yet.
	h.start()

	api := newRequestAPI(h.imHost)
	var before pa.BotDetail
	if err := json.Unmarshal([]byte(api.expect("GET", "/api/pa/bots/"+h.botPA.ID, "", 200)), &before); err != nil {
		t.Fatal(err)
	}
	if before.Bot.Front.StateReason != "unverified" {
		t.Fatalf("cold restart with saved valid model must report unverified (not invalid_settings), got %+v", before.Bot.Front)
	}
	if before.Bot.Front.Model != "gemini-3-flash" {
		t.Fatalf("expected saved model gemini-3-flash, got %+v", before.Bot.Front)
	}
	if h.m45.imFlow.(*imRequestFlow).front.bind(t.Context(), h.botPA.ID) == nil {
		t.Fatal("cold restart bot with unverified saved model must still bind S1")
	}

	// Sending a message must still trigger S1 on-demand; TestAckProxy enforces that
	// catalog.resolve resolved gemini-3-flash to thinking=medium (not default low).
	m := h.say(h.dm, "q-hold", "")
	h.agentGets("turn q-hold")
	h.eventually("cold-start isolated ack", func() bool { return h.request(h.botPA, m).Ack != parequest.AckOpen })
	h.release()
	h.done(m, parequest.AckSent)
	h.check(h.dm, 0, "On it.", "answer q-hold")
}

func TestPAFrontOpus1mBracketWire(t *testing.T) {
	h := ackFixture(t, nil)
	h.exec(`UPDATE agents SET executor='claude',plugin_id='claude',config_json='{"models":["opus[1m]","claude-sonnet-4-6"]}' WHERE id='agent-1'`)
	h.exec("UPDATE sessions SET executor='claude' WHERE agent_id='agent-1'")
	h.quit()

	script := fmt.Sprintf(`#!/bin/sh
export GIAN_TEST_IM_PROVIDER='claude'
case "$PWD" in
*/gian-pa-front-*) GIAN_TEST_FRONT_MODEL='opus[1m]' GIAN_TEST_FRONT_EFFORT='high' GIAN_ACK_STUB='wire' exec '%s' -test.run='^TestAckProxy$' ;;
*) GIAN_TEST_IM_STUB='%s' exec '%s' -test.run='^TestIMStubAgent$' ;;
esac
`, os.Args[0], filepath.Join(h.root, "agent"), os.Args[0])
	if err := os.WriteFile(filepath.Join(h.root, "proxies", "cc-proxy"), []byte(script), 0755); err != nil {
		t.Fatal(err)
	}
	h.start()

	api := newRequestAPI(h.imHost)
	path := "/api/pa/bots/" + h.botPA.ID
	api.expect("PATCH", path, `{"front":{"mode":"ack","model":"opus[1m]","effort":"high"}}`, 200)
	api.expect("PATCH", path, `{"front":{"mode":"ack","model":"../opus[1m]"}}`, 409)

	m := h.say(h.dm, "q-hold", "")
	h.agentGets("turn q-hold")
	h.eventually("opus[1m] isolated ack", func() bool { return h.request(h.botPA, m).Ack != parequest.AckOpen })
	h.release()
	h.done(m, parequest.AckSent)
	h.check(h.dm, 0, "On it.", "answer q-hold")

	var detail pa.BotDetail
	if err := json.Unmarshal([]byte(api.expect("GET", path, "", 200)), &detail); err != nil {
		t.Fatal(err)
	}
	if detail.Bot.Front.Model != "opus[1m]" || detail.Bot.Front.Effort != "high" || !detail.Bot.Front.Eligible {
		t.Fatalf("unexpected opus[1m] front detail: %+v", detail.Bot.Front)
	}
}

func TestPAFrontWireAntigravityMCPPathAndToken(t *testing.T) {
	h := ackFixture(t, nil)
	h.exec(`UPDATE agents SET executor='io.gian.antigravity',plugin_id='io.gian.antigravity',config_json='{"models":["gemini-4-neon"]}' WHERE id='agent-1'`)
	h.exec("UPDATE sessions SET executor='io.gian.antigravity' WHERE agent_id='agent-1'")
	h.quit()

	recordPath := filepath.Join(h.root, "front-transport.json")
	script := fmt.Sprintf(`#!/bin/sh
export GIAN_TEST_IM_PROVIDER='io.gian.antigravity'
case "$PWD" in
*/gian-pa-front-*) GIAN_TEST_FRONT_RECORD_TRANSPORT='%s' GIAN_TEST_FRONT_MODEL='gemini-4-neon' GIAN_TEST_FRONT_EFFORT='low' GIAN_ACK_STUB='wire' exec '%s' -test.run='^TestAckProxy$' ;;
*) GIAN_TEST_IM_STUB='%s' exec '%s' -test.run='^TestIMStubAgent$' ;;
esac
`, recordPath, os.Args[0], filepath.Join(h.root, "agent"), os.Args[0])
	if err := os.WriteFile(filepath.Join(h.root, "proxies", "antigravity-proxy"), []byte(script), 0755); err != nil {
		t.Fatal(err)
	}
	h.start()

	api := newRequestAPI(h.imHost)
	api.expect("PATCH", "/api/pa/bots/"+h.botPA.ID, `{"front":{"mode":"ack","agentId":"agent-1","model":"gemini-4-neon","effort":"low"}}`, 200)

	m := h.say(h.dm, "q-hold", "")
	h.agentGets("turn q-hold")
	h.eventually("antigravity front ack", func() bool { return h.request(h.botPA, m).Ack != parequest.AckOpen })
	h.release()
	h.done(m, parequest.AckSent)
	h.check(h.dm, 0, "On it.", "answer q-hold")

	raw, err := os.ReadFile(recordPath)
	if err != nil {
		t.Fatalf("read recorded front transport: %v", err)
	}
	var got proxy.HostServiceTransport
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatalf("unmarshal recorded front transport: %v", err)
	}
	if !antigravityRelayURLRe.MatchString(got.URL) {
		t.Fatalf("front MCP URL %q does not match Antigravity relay /internal/mcp regex", got.URL)
	}
	auth := got.Headers["Authorization"]
	if !antigravityRelayBearerRe.MatchString(auth) {
		t.Fatalf("front Authorization header does not match Antigravity relay bearer regex")
	}
}

// TestAgentBoundSessionCatalogStub emulates a per-session (ProcessScopeSession)
// Claude Code proxy that advertises a live-only model catalog while holding a
// running Bot session open.
func TestAgentBoundSessionCatalogStub(t *testing.T) {
	if os.Getenv("GIAN_TEST_AGENT_BOUND_BOT_STUB") == "" {
		return
	}
	out := proxy.NewNDJSONWriter(os.Stdout, proxy.MaxNDJSONLineBytes)
	in := proxy.NewNDJSONReader(os.Stdin, proxy.MaxNDJSONLineBytes)
	reply := func(id string, result any) {
		_ = out.WriteFrame(map[string]any{"jsonrpc": "2.0", "id": id, "result": result})
	}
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
			continue
		}
		switch req.Method {
		case "initialize":
			reply(req.ID, proxy.InitializeResult{
				Protocol: proxy.InitializeProtocolRes{Name: proxy.ProtocolName, Version: "2.3"},
				Plugin:   proxy.InitializePluginRes{ID: "claude", Name: "SessionScopedClaude", Version: "1.0.0"},
				Process:  proxy.InitializeProcessRes{Scope: proxy.ProcessScopeSession},
				Capabilities: map[string]int{
					proxy.CapToolProfile:              1,
					proxy.CapHostOnlyStrict:           1,
					proxy.CapIntegrationMCPStreamHTTP: 1,
					proxy.CapCatalogResolve:           1,
				},
			})
		case "catalog.list":
			reply(req.ID, proxy.CatalogResult{
				CatalogRevision: "rev-live-bot-1",
				Input:           []proxy.InputDesc{{Type: "text"}},
				ConfigOptions: []proxy.ConfigOption{
					{
						ID:           "model",
						Role:         "model",
						Binding:      "turn",
						Control:      "select",
						DefaultValue: "claude-live-session-model",
						Choices: []proxy.ConfigChoice{
							{Value: "claude-live-session-model", DisplayName: "Claude Live Session Model"},
						},
					},
					{
						ID:      "effort",
						Role:    "effort",
						Binding: "turn",
						Control: "select",
						Choices: []proxy.ConfigChoice{{Value: "low"}, {Value: "medium"}, {Value: "high"}},
					},
				},
			})
		case "catalog.resolve":
			var p proxy.CatalogResolveParams
			_ = json.Unmarshal(req.Params, &p)
			reply(req.ID, proxy.CatalogResolveResult{
				CatalogResult: proxy.CatalogResult{
					CatalogRevision: p.CatalogRevision,
					ConfigOptions: []proxy.ConfigOption{
						{
							ID:           "model",
							Role:         "model",
							Binding:      "turn",
							Control:      "select",
							DefaultValue: "claude-live-session-model",
							Choices: []proxy.ConfigChoice{
								{Value: "claude-live-session-model", DisplayName: "Claude Live Session Model"},
							},
						},
						{
							ID:      "effort",
							Role:    "effort",
							Binding: "turn",
							Control: "select",
							Choices: []proxy.ConfigChoice{{Value: "low"}, {Value: "medium"}, {Value: "high"}},
						},
					},
				},
			})
		case "session.create":
			var p proxy.SessionCreateParams
			_ = json.Unmarshal(req.Params, &p)
			reply(req.ID, proxy.SessionResult{Session: proxy.WireSession{
				ID:          p.SessionID,
				StreamID:    "stream-bot-live",
				State:       "idle",
				ToolProfile: p.ToolProfile,
			}})
		case "turn.start":
			var p proxy.TurnStartParams
			_ = json.Unmarshal(req.Params, &p)
			reply(req.ID, proxy.TurnAcceptedResult{Accepted: true, TurnID: p.TurnID})
			// Keep session open until test finishes.
		default:
			reply(req.ID, proxy.OKResult{OK: true})
		}
	}
}

func TestPAFrontPatchModelUsesRunningAgentBoundBotSession(t *testing.T) {
	h := ackFixture(t, nil)
	// Empty config_json guarantees static agent config has NO model list:
	// saving S1 model settings MUST look up the running Bot session's
	// agent-bound live proxy client (no generic executor:claude proxy exists).
	h.exec(`UPDATE agents SET executor='claude',plugin_id='claude',config_json='{}' WHERE id='agent-1'`)
	h.exec(`UPDATE sessions SET executor='claude' WHERE agent_id='agent-1'`)
	h.quit()

	script := fmt.Sprintf("#!/bin/sh\nGIAN_TEST_AGENT_BOUND_BOT_STUB=1 exec '%s' -test.run='^TestAgentBoundSessionCatalogStub$'\n", os.Args[0])
	if err := os.WriteFile(filepath.Join(h.root, "proxies", "cc-proxy"), []byte(script), 0755); err != nil {
		t.Fatal(err)
	}
	h.start()

	// Trigger the Bot's S2 session so its per-session (ProcessScopeSession)
	// agent-bound proxy client is live in session.Manager.
	h.say(h.dm, "q-warm-agent-bound", "")
	h.eventually("live agent-bound bot catalog", func() bool {
		opts, err := h.m2.Sessions.CatalogConfigOptionsForAgent(t.Context(), "agent-1", "claude")
		return err == nil && len(opts) > 0
	})

	api := newRequestAPI(h.imHost)
	path := "/api/pa/bots/" + h.botPA.ID
	// Saving a model advertised ONLY by the running agent-bound Bot session MUST succeed (200, not 409).
	api.expect("PATCH", path, `{"front":{"mode":"ack","model":"claude-live-session-model","effort":"low"}}`, 200)
	// Unknown model outside the live catalog must still be rejected with 409.
	api.expect("PATCH", path, `{"front":{"mode":"ack","model":"nonexistent-live-model"}}`, 409)

	var detail pa.BotDetail
	if err := json.Unmarshal([]byte(api.expect("GET", path, "", 200)), &detail); err != nil {
		t.Fatal(err)
	}
	if detail.Bot.Front.Model != "claude-live-session-model" || detail.Bot.Front.Effort != "low" {
		t.Fatalf("unexpected saved front settings: %+v", detail.Bot.Front)
	}
	if !detail.Bot.Front.Eligible || detail.Bot.Front.Enforcement != "strict" {
		t.Fatalf("expected strict eligibility from agent-bound live client capabilities, got %+v", detail.Bot.Front)
	}
}
