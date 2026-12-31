package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

// TestStubAgentProcess is not a test: it is the agent of workerHost, started as its own
// process. It answers a message at once, unless the text says what else to do:
//
//	STUB-HOLD   keep the turn open until a message with STUB-RELEASE is steered in
//	STUB-ASK    ask for an approval and end the turn when it is answered
//	STUB-ASK-WITH {...}   the same with the question of a stubAsk
//
// It ends, and doesn't start, while the file "down" exists in its folder. Every message it gets is one
// line in the file "messages".
func TestStubAgentProcess(t *testing.T) {
	dir := os.Getenv("GIAN_TEST_STUB_AGENT")
	if dir == "" {
		return
	}
	exitIfDown := func() {
		if _, err := os.Stat(filepath.Join(dir, "down")); err == nil {
			os.Exit(1)
		}
	}
	exitIfDown()
	go func() {
		for range time.Tick(10 * time.Millisecond) {
			exitIfDown()
		}
	}()
	out := proxy.NewNDJSONWriter(os.Stdout, proxy.MaxNDJSONLineBytes)
	reply := func(id string, result any) {
		_ = out.WriteFrame(map[string]any{"jsonrpc": "2.0", "id": id, "result": result})
	}
	seq := map[string]int{}
	notify := func(method, sessionID, streamID, turnID string, data map[string]any) {
		seq[streamID]++
		_ = out.WriteFrame(map[string]any{"jsonrpc": "2.0", "method": method, "params": map[string]any{
			"eventId": fmt.Sprintf("ev-%s-%s-%d", streamID, turnID, seq[streamID]), "sessionId": sessionID, "streamId": streamID, "turnId": turnID,
			"sourceTurnId": turnID, "sequence": seq[streamID], "emittedAt": time.Now().UTC().Format(time.RFC3339Nano), "data": data,
		}})
	}
	got := func(kind, sessionID string, input []proxy.InputItem) string {
		var text []string
		for _, item := range input {
			text = append(text, item.Text)
		}
		line, _ := json.Marshal(stubMessage{Kind: kind, SessionID: sessionID, Text: strings.Join(text, "\n")})
		f, err := os.OpenFile(filepath.Join(dir, "messages"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			os.Exit(2)
		}
		_, _ = f.Write(append(line, '\n'))
		_ = f.Close()
		return strings.Join(text, "\n")
	}
	end := func(sessionID, streamID, turnID, text, reason string) {
		notify("content.delta", sessionID, streamID, turnID, map[string]any{"contentId": "c1", "kind": "text", "delta": text})
		notify("content.completed", sessionID, streamID, turnID, map[string]any{"contentId": "c1", "kind": "text", "content": text})
		notify("turn.completed", sessionID, streamID, turnID, map[string]any{"stopReason": reason})
	}

	asked := map[string]stubAsk{}
	in := proxy.NewNDJSONReader(os.Stdin, proxy.MaxNDJSONLineBytes)
	for {
		line, err := in.ReadLine()
		if err != nil {
			os.Exit(0)
		}
		var req struct {
			ID     string          `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
		}
		if json.Unmarshal(line, &req) != nil {
			continue
		}
		switch req.Method {
		case "initialize":
			caps := map[string]int{}
			for _, c := range []string{proxy.CapTurnSteer, proxy.CapInteraction, proxy.CapIntegrationMCPStreamHTTP, proxy.CapEventUsage} {
				caps[c] = 1
			}
			plugin := os.Getenv("GIAN_TEST_STUB_PLUGIN")
			reply(req.ID, proxy.InitializeResult{
				Protocol:     proxy.InitializeProtocolRes{Name: proxy.ProtocolName, Version: "2.3"},
				Plugin:       proxy.InitializePluginRes{ID: plugin, Name: "Stub", Version: "1.0.0"},
				Process:      proxy.InitializeProcessRes{Scope: proxy.ProcessScopeShared},
				Capabilities: caps,
			})
		case "catalog.list":
			reply(req.ID, proxy.CatalogResult{CatalogRevision: "r1", Input: []proxy.InputDesc{{Type: "text"}}, ConfigOptions: []proxy.ConfigOption{}, SlashCommands: []proxy.SlashCommand{}})
		case "session.create":
			var p proxy.SessionCreateParams
			_ = json.Unmarshal(req.Params, &p)
			native := p.NativeSession
			if native == nil {
				native = &proxy.NativeSessionRef{ID: uuid.NewString()}
			}
			now := time.Now().UTC().Format(time.RFC3339)
			reply(req.ID, proxy.SessionResult{Session: proxy.WireSession{
				ID: p.SessionID, NativeSession: native, StreamID: "stream-" + native.ID,
				State: "idle", SessionConfig: proxy.ConfigMap{}, CreatedAt: now, UpdatedAt: now,
			}})
		case "turn.start":
			var p proxy.TurnStartParams
			_ = json.Unmarshal(req.Params, &p)
			text := got("turn", p.SessionID, p.Input)
			reply(req.ID, proxy.TurnAcceptedResult{Accepted: true, TurnID: p.TurnID})
			notify("turn.started", p.SessionID, p.StreamID, p.TurnID, map[string]any{})
			if strings.HasPrefix(text, "STUB-CONTEXT") {
				notify("usage.updated", p.SessionID, p.StreamID, p.TurnID, map[string]any{
					"context": map[string]any{"used": 875, "window": 1000},
				})
			}
			switch {
			case strings.Contains(text, "STUB-HOLD"):
			case strings.Contains(text, "STUB-ASK-WITH"):
				_, spec, _ := strings.Cut(text, "STUB-ASK-WITH")
				var ask stubAsk
				if err := json.NewDecoder(strings.NewReader(spec)).Decode(&ask); err != nil {
					os.Exit(3)
				}
				asked["inter-"+p.TurnID] = ask
				actions := []map[string]any{}
				for _, id := range ask.Actions {
					actions = append(actions, map[string]any{"id": id, "label": id, "style": "secondary"})
				}
				notify("interaction.requested", p.SessionID, p.StreamID, p.TurnID, map[string]any{
					"interactionId": "inter-" + p.TurnID, "title": "Question", "description": "what now",
					"presentation": map[string]any{"kind": ask.Kind, "tone": "neutral"}, "inputs": append([]map[string]any{}, ask.Inputs...), "actions": actions,
				})
			case strings.Contains(text, "STUB-ASK"):
				inputs := []any{}
				if strings.Contains(text, "STUB-ASK-FIELDS") {
					inputs = append(inputs, map[string]any{"id": "dryRun", "label": "Dry run", "type": "boolean", "required": true})
				}
				notify("interaction.requested", p.SessionID, p.StreamID, p.TurnID, map[string]any{
					"interactionId": "inter-" + p.TurnID, "title": "Run command", "description": "run the tests",
					"presentation": map[string]any{"kind": "approval", "tone": "warning"}, "inputs": inputs, "context": map[string]any{"category": "command"},
					"actions": []map[string]any{{"id": "allow", "label": "Allow once", "style": "primary"}, {"id": "deny", "label": "Decline", "style": "danger"}},
				})
			default:
				end(p.SessionID, p.StreamID, p.TurnID, "Done.", "completed")
			}
		case "turn.steer":
			var p proxy.TurnSteerParams
			_ = json.Unmarshal(req.Params, &p)
			text := got("steer", p.SessionID, p.Input)
			reply(req.ID, proxy.TurnAcceptedResult{Accepted: true, TurnID: p.TurnID})
			if strings.Contains(text, "STUB-RELEASE") {
				end(p.SessionID, p.StreamID, p.TurnID, "All green.", "completed")
			}
		case "turn.interrupt":
			var p proxy.TurnInterruptParams
			_ = json.Unmarshal(req.Params, &p)
			reply(req.ID, proxy.TurnAcceptedResult{Accepted: true, TurnID: p.TurnID})
			notify("turn.completed", p.SessionID, p.StreamID, p.TurnID, map[string]any{"stopReason": "interrupted"})
		case "interaction.respond":
			var p proxy.InteractionRespondParams
			_ = json.Unmarshal(req.Params, &p)
			if p.Values["dryRun"] == true {
				got("approval", p.SessionID, []proxy.InputItem{{Text: p.ActionID}})
			}
			reply(req.ID, proxy.InteractionRespondResult{Accepted: true, InteractionID: p.InteractionID, ResponseID: p.ResponseID})
			ask := asked[p.InteractionID]
			for ask.Held && os.Remove(filepath.Join(dir, "event")) != nil {
				time.Sleep(time.Millisecond)
			}
			// Right behind the reply, like every connector. A turn that ends without it cancels the answer.
			resolved := map[string]any{"interactionId": p.InteractionID, "outcome": "submitted", "actionId": p.ActionID}
			if slices.Contains(ask.Cancels, p.ActionID) {
				resolved = map[string]any{"interactionId": p.InteractionID, "outcome": "cancelled"}
			}
			notify("interaction.resolved", p.SessionID, p.StreamID, p.TurnID, resolved)
			end(p.SessionID, p.StreamID, p.TurnID, "Approved and done.", "completed")
		default:
			reply(req.ID, proxy.OKResult{OK: true})
		}
	}
}

type stubMessage struct {
	Kind      string `json:"kind"`
	SessionID string `json:"session_id"`
	Text      string `json:"text"`
}

// workerHost is a whole Host with stub agents: "claude" for assistants and "codex" for
// Workers. It can be stopped and started again on the same data.
type workerHost struct {
	*testing.T
	root string
	db   *sqlite.DB
	m2   *m2Runtime
	m45  *m4m5Runtime
	bus  *bus.Bus
	hub  *ws.Hub
}

func newWorkerHost(t *testing.T) *workerHost {
	t.Helper()
	h := &workerHost{T: t, root: t.TempDir()}
	home, proxies := filepath.Join(h.root, "home"), filepath.Join(h.root, "proxies")
	for _, dir := range []string{proxies, filepath.Join(home, ".local", "bin"), h.agentDir("claude"), h.agentDir("codex")} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for name, plugin := range map[string]string{"cc-proxy": "claude", "codex-proxy": "codex"} {
		script := fmt.Sprintf("#!/bin/sh\nGIAN_TEST_STUB_AGENT='%s' GIAN_TEST_STUB_PLUGIN='%s' exec '%s' -test.run='^TestStubAgentProcess$'\n", h.agentDir(plugin), plugin, os.Args[0])
		if err := os.WriteFile(filepath.Join(proxies, name), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(home, ".local", "bin", plugin), []byte("#!/bin/sh\necho 1.0.0\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("HOME", home)
	t.Setenv("PATH", "/usr/bin:/bin")
	h.start()
	t.Cleanup(h.stop)
	ctx := context.Background()
	if _, err := h.db.Workspaces().Create(ctx, storage.Workspace{ID: "ws-1", Name: "Main", Path: t.TempDir()}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"claude", "codex"} {
		if _, err := h.db.Agents().Create(ctx, storage.Agent{ID: "agent-" + id, Name: id, PluginID: id, Executor: id, Enabled: true,
			ConfigJSON: `{"model":"m-1","models":["m-1"],"efforts":["medium"]}`}); err != nil {
			t.Fatal(err)
		}
	}
	return h
}

func (h *workerHost) dbPath() string { return filepath.Join(h.root, "data", "gian-v2.db") }

func (h *workerHost) agentDir(plugin string) string { return filepath.Join(h.root, "stub-"+plugin) }

func (h *workerHost) start() {
	h.Helper()
	ctx := context.Background()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: h.dbPath(), LogWriter: io.Discard})
	if err != nil {
		h.Fatal(err)
	}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	evBus, hub := bus.New(), ws.NewHub(ws.HubOptions{Logger: logger})
	cfg := config.Config{DataDir: filepath.Join(h.root, "data"), ReleaseVersion: "0.8.4", InstanceID: "worker-host",
		BundledProxiesDir: filepath.Join(h.root, "proxies"), IMV2Enabled: true}
	m2, err := newM2Runtime(ctx, cfg, db, evBus, hub, nil, logger)
	if err != nil {
		h.Fatal(err)
	}
	m45, err := newM4M5Runtime(ctx, cfg, cfg.DesktopOrigin(), db, evBus, hub, m2.Sessions, nil, logger)
	if err != nil {
		h.Fatal(err)
	}
	h.db, h.m2, h.m45, h.bus = db, m2, m45, evBus
	h.hub = hub
}

func (h *workerHost) stop() {
	if h.db == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	_ = h.m45.Close(ctx)
	_ = h.m2.Close(ctx)
	h.bus.Close()
	_ = h.db.Close()
	h.db = nil
}

// agentStops ends an agent's process and keeps it from starting again until agentWorks.
func (h *workerHost) agentStops(plugin string) {
	h.Helper()
	if err := os.WriteFile(filepath.Join(h.agentDir(plugin), "down"), nil, 0o600); err != nil {
		h.Fatal(err)
	}
	h.eventually("the agent to stop", func() bool {
		live, err := h.m2.Sessions.ActiveAgentSessionIDs(context.Background(), "agent-"+plugin)
		return err == nil && len(live) == 0
	})
}

func (h *workerHost) agentWorks(plugin string) {
	h.Helper()
	if err := os.Remove(filepath.Join(h.agentDir(plugin), "down")); err != nil {
		h.Fatal(err)
	}
}

// reconnect is the owner's Reconnect. The conversation is busy while Gian itself tries to deliver
// something in it.
func (h *workerHost) reconnect(bot pa.Bot) {
	h.Helper()
	h.eventually("the reconnect", func() bool {
		_, err := h.m2.Sessions.RecoverSession(context.Background(), bot.SessionID)
		if err != nil && !errors.Is(err, session.ErrSessionBusy) {
			h.Fatal(err)
		}
		return err == nil
	})
}

// messages are the ones a stub agent got for a session, oldest first.
func (h *workerHost) messages(plugin, sessionID string) []stubMessage {
	h.Helper()
	f, err := os.Open(filepath.Join(h.agentDir(plugin), "messages"))
	if err != nil {
		return nil
	}
	defer f.Close()
	var out []stubMessage
	for scan := bufio.NewReader(f); ; {
		line, err := scan.ReadBytes('\n')
		var m stubMessage
		if json.Unmarshal(line, &m) == nil && (sessionID == "" || m.SessionID == sessionID) {
			out = append(out, m)
		}
		if err != nil {
			return out
		}
	}
}

func (h *workerHost) assistant(name string) pa.Bot {
	h.Helper()
	bot, err := h.m45.PA.CreateBot(context.Background(), pa.CreateBotRequest{Name: name, AgentID: "agent-claude", WorkspaceID: "ws-1"})
	if err != nil {
		h.Fatal(err)
	}
	return bot
}

func (h *workerHost) delegate(bot pa.Bot, spec string) pa.DelegateResult {
	h.Helper()
	worker, err := h.m45.PA.Delegate(context.Background(), bot.ID, pa.DelegateRequest{
		RouteRequest: pa.RouteRequest{Difficulty: "standard", AgentID: "agent-codex"}, Title: "Worker", Spec: spec, Reason: "test",
	})
	if err != nil {
		h.Fatal(err)
	}
	return worker
}

// asAssistant and asAdmin are callers of the tool server.
func (h *workerHost) asAssistant(bot pa.Bot) mcp.Actor {
	h.Helper()
	return h.actor(h.m45.Creds.IssueInternalSessionCredential(context.Background(), mcp.InternalCredentialOptions{
		SessionID: bot.SessionID, Role: mcp.RolePABot, BotID: bot.ID,
	}))
}

func (h *workerHost) asAdmin() mcp.Actor {
	h.Helper()
	return h.actor(h.m45.Creds.IssueExternalCredential(context.Background(), "admin", mcp.RoleAdmin, nil, time.Hour))
}

func (h *workerHost) actor(cred mcp.IssuedCredential, err error) mcp.Actor {
	h.Helper()
	if err != nil {
		h.Fatal(err)
	}
	actor, err := h.m45.Creds.AuthenticateBearer(context.Background(), "Bearer "+cred.Token)
	if err != nil {
		h.Fatal(err)
	}
	return actor
}

func (h *workerHost) call(actor mcp.Actor, method string, params map[string]any) map[string]any {
	h.Helper()
	res := h.m45.Dispatcher.Dispatch(context.Background(), actor, uuid.NewString(), method, params, uuid.NewString())
	if !res.OK {
		h.Fatalf("%s: %+v", method, res.Error)
	}
	out, _ := res.Data.(map[string]any)
	return out
}

func (h *workerHost) eventually(what string, ok func() bool) {
	h.Helper()
	for deadline := time.Now().Add(40 * time.Second); !ok(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			h.Fatalf("gave up waiting for %s", what)
		}
	}
}

func (h *workerHost) str(query string, args ...any) string {
	var out string
	_ = h.db.Reader().QueryRowContext(context.Background(), query, args...).Scan(&out)
	return out
}

func (h *workerHost) exec(query string, args ...any) {
	h.Helper()
	if _, err := h.db.Writer().ExecContext(context.Background(), query, args...); err != nil {
		h.Fatalf("%s: %v", query, err)
	}
}

// reports are the messages with a Worker's news that an assistant got.
func (h *workerHost) reports(bot pa.Bot, contains string) []stubMessage {
	h.Helper()
	return slices.DeleteFunc(h.messages("claude", bot.SessionID), func(m stubMessage) bool { return !strings.Contains(m.Text, contains) })
}

func (h *workerHost) open() string {
	return h.str(`SELECT COUNT(*) FROM pa_assignments WHERE status IN ('running', 'active')`)
}

// The whole way: a report waits for an assistant whose agent doesn't start, and arrives when
// the owner reconnects it.
func TestHostDeliversAReportWhenTheAssistantIsBack(t *testing.T) {
	h := newWorkerHost(t)
	bot := h.assistant("Ada")
	h.agentStops("claude")
	h.delegate(bot, "STUB-NOW build it")
	h.eventually("the first failed attempt", func() bool {
		return h.str(`SELECT json_extract(payload_json, '$.delivery_state') FROM pa_events
			WHERE kind = 'worker.completed' AND json_extract(payload_json, '$.delivery_error') IS NOT NULL`) == "held_retry"
	})
	if h.open() != "0" || len(h.reports(bot, "")) != 0 {
		t.Fatalf("open assignments %s, messages %+v", h.open(), h.reports(bot, ""))
	}
	h.agentWorks("claude")
	h.reconnect(bot)
	h.eventually("the report", func() bool { return len(h.reports(bot, "worker.completed")) == 1 })
}

// Messages steered into a running turn: one turn, one report, no assignment left.
func TestHostEndsEveryAssignmentOfASteeredTurn(t *testing.T) {
	ctx := context.Background()
	h := newWorkerHost(t)
	bot := h.assistant("Ada")
	worker := h.delegate(bot, "STUB-HOLD build it")
	h.eventually("the Worker's turn", func() bool { return len(h.messages("codex", worker.SessionID)) == 1 })
	for _, text := range []string{"Also run the linter", "STUB-RELEASE and finish"} {
		target, err := h.db.Sessions().Get(ctx, worker.SessionID)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := h.m45.PA.SendWorkerFollowup(ctx, bot.SessionID, target, pa.SendMessageRequest{Text: text, Busy: "steer"}); err != nil {
			t.Fatal(err)
		}
	}
	h.eventually("the report", func() bool { return len(h.reports(bot, "All green.")) == 1 })
	h.eventually("the end of all assignments", func() bool { return h.open() == "0" })
	if got := h.str(`SELECT COUNT(*) FROM pa_assignments WHERE status = 'completed'`); got != "3" {
		t.Fatalf("%s of 3 assignments are completed", got)
	}
	if got := h.str(`SELECT COUNT(*) FROM turns WHERE session_id = ?`, worker.SessionID); got != "1" {
		t.Fatalf("the Worker had %s turns, want 1: the messages must be steered", got)
	}
	h.stop() // everything that was under way is done after this
	if got := h.reports(bot, "worker.completed"); len(got) != 1 {
		t.Fatalf("the assistant got %d reports, want 1", len(got))
	}
}

// A message taken out of a Worker's queue leaves no assignment behind, however it is taken out.
func TestHostEndsTheAssignmentOfAWithdrawnMessage(t *testing.T) {
	ctx := context.Background()
	h := newWorkerHost(t)
	bot := h.assistant("Ada")
	worker := h.delegate(bot, "STUB-HOLD build it")
	h.eventually("the Worker's turn", func() bool { return len(h.messages("codex", worker.SessionID)) == 1 })
	followup := func() pa.DeliveryResult {
		target, err := h.db.Sessions().Get(ctx, worker.SessionID)
		if err != nil {
			t.Fatal(err)
		}
		sent, err := h.m45.PA.SendWorkerFollowup(ctx, bot.SessionID, target, pa.SendMessageRequest{Text: "Then write the notes", Busy: "queue"})
		if err != nil || h.open() != "2" {
			t.Fatalf("queue: %+v, %v, %s assignments open", sent, err, h.open())
		}
		return sent
	}
	withdrawn := func(actor mcp.Actor, method string, params map[string]any) {
		if method != "session.cancel_delivery" {
			params["session_id"] = worker.SessionID
			params["expected_queue_revision"] = h.call(actor, "session.get", map[string]any{"session_id": worker.SessionID})["queue_revision"]
		}
		h.call(actor, method, params)
		if h.open() != "1" {
			t.Fatalf("%s: %s assignments are open, want only the running one", method, h.open())
		}
	}
	withdrawn(h.asAssistant(bot), "queue.remove", map[string]any{"queue_id": followup().QueueID})
	followup()
	withdrawn(h.asAssistant(bot), "queue.clear", map[string]any{})
	withdrawn(h.asAdmin(), "session.cancel_delivery", map[string]any{"delivery_id": followup().DeliveryID})
}

// A Worker's request goes to the owner while the assistant can't be reached, and to the
// assistant once it can. After the answer nobody is asked any more.
func TestHostShowsAWorkersRequestToTheOwnerMeanwhile(t *testing.T) {
	ctx := context.Background()
	h := newWorkerHost(t)
	bot := h.assistant("Ada")
	h.agentStops("claude")
	worker := h.delegate(bot, "STUB-ASK first")
	inbox := func() string { return h.str(`SELECT status FROM inbox_items WHERE id LIKE 'approval:%'`) }
	h.eventually("the owner's copy", func() bool { return inbox() == "pending" })
	view, err := h.m45.PA.GetBotActivityView(ctx, bot.ID, "", 20)
	if err != nil || len(view.NeedsYou) != 1 || *view.NeedsYou[0].SessionID != worker.SessionID {
		t.Fatalf("activity = %+v, %v, want the Worker's request", view.NeedsYou, err)
	}
	h.agentWorks("claude")
	h.reconnect(bot)
	h.eventually("the assistant's copy", func() bool { return len(h.reports(bot, "inter-")) == 1 })
	if inbox() != "pending" {
		t.Fatalf("inbox = %q, want the owner's copy open until somebody answers", inbox())
	}
	id := h.str(`SELECT id FROM proxy_interactions`)
	if _, err := h.m45.PA.AskOwner(ctx, bot.ID, pa.AskRequest{Question: "May it?", SessionID: worker.SessionID, InteractionID: id}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.m2.Sessions.RespondInteraction(ctx, session.RespondInteractionInput{SessionID: worker.SessionID, InteractionID: id, Decision: "allow_once"}); err != nil {
		t.Fatal(err)
	}
	if inbox() != "resolved" {
		t.Fatalf("inbox = %q after the answer, want resolved", inbox())
	}
	h.eventually("the assistant's question to close", func() bool { return h.str(`SELECT status FROM pa_asks`) == "cancelled" })
	h.eventually("the report", func() bool { return len(h.reports(bot, "Approved and done.")) == 1 })
}

// Both have the request and the assistant answers: the owner's copy closes, and the owner's
// answer comes too late.
func TestHostClosesTheOwnersCopyWhenTheAssistantAnswers(t *testing.T) {
	ctx := context.Background()
	h := newWorkerHost(t)
	bot := h.assistant("Ada")
	h.agentStops("claude")
	worker := h.delegate(bot, "STUB-ASK first")
	inbox := func() string { return h.str(`SELECT status FROM inbox_items WHERE id LIKE 'approval:%'`) }
	h.eventually("the owner's copy", func() bool { return inbox() == "pending" })
	id := h.str(`SELECT id FROM proxy_interactions`)
	h.call(h.asAssistant(bot), "interaction.respond", map[string]any{
		"session_id": worker.SessionID, "interaction_id": id, "expected_interaction_revision": "1", "native_option_id": "allow",
	})
	h.eventually("the owner's copy to close", func() bool { return inbox() == "resolved" })
	if _, err := h.m2.Sessions.RespondInteraction(ctx, session.RespondInteractionInput{SessionID: worker.SessionID, InteractionID: id, Decision: "decline"}); err == nil {
		t.Fatal("the request was answered twice")
	}
	h.agentWorks("claude")
	h.reconnect(bot)
	h.eventually("the report", func() bool { return len(h.reports(bot, "Approved and done.")) == 1 })
	if got := h.reports(bot, id); len(got) != 0 {
		t.Fatalf("the assistant is still asked: %+v", got)
	}
}

// The update meets the database of the version before it: no delivery_id column, dozens of old
// leftovers, and two Workers that the update's restart cut off.
func TestHostStartsQuietlyOnAnOldDatabase(t *testing.T) {
	ctx := context.Background()
	h := newWorkerHost(t)
	bots := []pa.Bot{h.assistant("Ada"), h.assistant("Ben"), h.assistant("Cleo")}
	job, err := h.m45.PA.OpenWork(ctx, bots[0].ID, "Release", "goal")
	if err != nil {
		t.Fatal(err)
	}
	cut := []pa.DelegateResult{h.delegate(bots[0], "STUB-HOLD one"), h.delegate(bots[0], "STUB-HOLD two")}
	h.eventually("both Workers to run", func() bool { return len(h.messages("codex", "")) == 2 })
	old := time.Now().UTC().Add(-30 * 24 * time.Hour).Format(time.RFC3339)
	for b, bot := range bots {
		for i := range 20 {
			id := fmt.Sprintf("old-%d-%d", b, i)
			h.exec(`INSERT INTO sessions (id, executor, status, session_type, quiet_for_owner, workspace_id, agent_id, created_by_actor_kind, created_by_actor_id) VALUES (?, 'codex', 'done', 'subtask', 1, 'ws-1', 'agent-codex', 'internal_session', ?)`, id, bot.SessionID)
			h.exec(`INSERT INTO turns (id, session_id, turn_number, status, input_json, error_json, started_at, completed_at) VALUES (?1, ?1, 1, 'failed', '[]', ?2, ?3, ?3)`,
				id, `{"message":"`+session.InterruptedTurnMessage+`"}`, old)
			h.exec(`INSERT INTO pa_assignments (id, bot_id, session_id, title, spec, status, created_at, updated_at) VALUES (?1, ?2, ?1, 'old', '', 'running', ?3, ?3)`, id, bot.ID, old)
		}
	}
	messagesBefore := len(h.messages("claude", ""))
	h.stop()

	// Take the update back, as if the older version had written all this.
	raw, err := sqlite.Open(ctx, sqlite.Options{Path: h.dbPath(), LogWriter: io.Discard})
	if err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		`ALTER TABLE pa_assignments DROP COLUMN delivery_id`,
		`DELETE FROM host_schema_migrations WHERE filename LIKE '0010%'`,
	} {
		if _, err := raw.Writer().ExecContext(ctx, q); err != nil {
			t.Fatalf("%s: %v", q, err)
		}
	}
	_ = raw.Close()

	h.start()
	h.eventually("the report on the interrupted Workers", func() bool { return len(h.reports(bots[0], "Gian restarted while this Worker was working")) == 1 })
	if h.open() != "0" {
		t.Fatalf("%s assignments are open after the start", h.open())
	}
	got := h.reports(bots[0], "Gian restarted")[0].Text
	for _, worker := range cut {
		if strings.Count(got, worker.AssignmentID) == 0 {
			t.Fatalf("the message does not name assignment %s: %s", worker.AssignmentID, got)
		}
	}
	h.eventually("the assistant to finish its turn", func() bool {
		return h.str(`SELECT COUNT(*) FROM turns WHERE session_id = ? AND status = 'running'`, bots[0].SessionID) == "0"
	})
	if _, err := h.m45.PA.FinishWork(ctx, bots[0].ID, job.ID, "stopped", "failed"); err != nil {
		t.Fatalf("FinishWork: %v", err)
	}
	h.stop()
	h.start()
	h.stop() // everything that was under way is done after this
	if got := len(h.messages("claude", "")); got != messagesBefore+1 {
		t.Fatalf("two starts sent %d messages to assistants, want 1", got-messagesBefore)
	}
	if got := h.messages("codex", ""); len(got) != 2 {
		t.Fatalf("a Worker was started again: %+v", got)
	}
}
