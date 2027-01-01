package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/connector"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest/requesttest"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/schedule"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

var question = regexp.MustCompile(`q-[a-z0-9-]+`)

// TestIMStubAgent is not a test: it is the agent of imHost, started as its own process. It answers
// a message that contains q-something with "answer q-something". A q-hold turn stays open, and a
// q-hang turn isn't even accepted, until the file "release" exists. A q-silent turn has no text,
// and a q-fails turn ends with an error. Every message it gets is one line in the file "messages".
// A message that is added to a turn gets its reply only when the file "steered" exists, if it is
// q-late (the turn was over) or q-slow (the turn has it).
// q-lost gets an ambiguous steer receipt. The file "asleep" blocks initialization.
func TestIMStubAgent(t *testing.T) {
	dir := os.Getenv("GIAN_TEST_IM_STUB")
	if dir == "" {
		return
	}
	released := func() bool { _, err := os.Stat(filepath.Join(dir, "release")); return err == nil }
	wait := func() {
		for !released() {
			time.Sleep(5 * time.Millisecond)
		}
	}
	out := proxy.NewNDJSONWriter(os.Stdout, proxy.MaxNDJSONLineBytes)
	reply := func(id string, result any) {
		_ = out.WriteFrame(map[string]any{"jsonrpc": "2.0", "id": id, "result": result})
	}
	turnNotFound := func(id string) {
		_ = out.WriteFrame(map[string]any{"jsonrpc": "2.0", "id": id, "error": map[string]any{
			"code": -32000, "message": "turn not found", "data": map[string]any{"domainCode": proxy.DomainTurnNotFound, "retryable": false, "details": map[string]any{}}}})
	}
	var mu sync.Mutex
	seq := map[string]int{}        // by stream
	asked := map[string][]string{} // by turn
	ended := map[string]bool{}
	notify := func(method, sessionID, streamID, turnID string, data map[string]any) {
		mu.Lock()
		defer mu.Unlock()
		seq[streamID]++
		_ = out.WriteFrame(map[string]any{"jsonrpc": "2.0", "method": method, "params": map[string]any{
			"eventId": fmt.Sprintf("ev-%d-%s-%d", os.Getpid(), streamID, seq[streamID]), "sessionId": sessionID, "streamId": streamID, "turnId": turnID,
			"sourceTurnId": turnID, "sequence": seq[streamID], "emittedAt": time.Now().UTC().Format(time.RFC3339Nano), "data": data,
		}})
	}
	got := func(kind, turnID string, input []proxy.InputItem) string {
		var text strings.Builder
		for _, item := range input {
			// A fresh agent gets a separate history primer. Questions in
			// that history are not new turn inputs or stub commands.
			if strings.HasSuffix(item.Text, "[End Gian context]") || strings.Contains(item.Text, "Your memory directory is ") {
				continue
			}
			text.WriteString(item.Text + "\n")
		}
		questions := question.FindAllString(text.String(), -1)
		mu.Lock()
		defer mu.Unlock()
		asked[turnID] = append(asked[turnID], questions...)
		f, err := os.OpenFile(filepath.Join(dir, "messages"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			os.Exit(2)
		}
		fmt.Fprintln(f, kind, strings.Join(questions, " "))
		_ = f.Close()
		return text.String()
	}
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
			provider := os.Getenv("GIAN_TEST_IM_PROVIDER")
			if provider == "" {
				provider = "claude"
			}
			caps := map[string]int{proxy.CapTurnSteer: 1, proxy.CapIntegrationMCPStreamHTTP: 1, proxy.CapInputLocalFile: 1, proxy.CapInputLocalImage: 1}
			if _, err := os.Stat(filepath.Join(dir, "queue-only")); err == nil {
				delete(caps, proxy.CapTurnSteer)
			}
			for _, err := os.Stat(filepath.Join(dir, "asleep")); err == nil; _, err = os.Stat(filepath.Join(dir, "asleep")) {
				time.Sleep(5 * time.Millisecond)
			}
			reply(req.ID, proxy.InitializeResult{
				Protocol:     proxy.InitializeProtocolRes{Name: proxy.ProtocolName, Version: "2.3"},
				Plugin:       proxy.InitializePluginRes{ID: provider, Name: "Stub", Version: "1.0.0"},
				Process:      proxy.InitializeProcessRes{Scope: proxy.ProcessScopeShared},
				Capabilities: caps,
			})
		case "catalog.list":
			reply(req.ID, proxy.CatalogResult{CatalogRevision: "r1", Input: []proxy.InputDesc{{Type: "text"}}, ConfigOptions: []proxy.ConfigOption{}, SlashCommands: []proxy.SlashCommand{}})
		case "session.create":
			var p proxy.SessionCreateParams
			_ = json.Unmarshal(req.Params, &p)
			now := time.Now().UTC().Format(time.RFC3339)
			reply(req.ID, proxy.SessionResult{Session: proxy.WireSession{
				ID: p.SessionID, NativeSession: &proxy.NativeSessionRef{ID: "native-" + p.SessionID}, StreamID: "stream-" + p.SessionID,
				State: "idle", SessionConfig: proxy.ConfigMap{}, CreatedAt: now, UpdatedAt: now,
			}})
		case "turn.start":
			var p proxy.TurnStartParams
			_ = json.Unmarshal(req.Params, &p)
			text := got("turn", p.TurnID, p.Input)
			write := func(contentID, answer string) {
				if strings.Contains(text, "q-silent") {
					return
				}
				notify("content.delta", p.SessionID, p.StreamID, p.TurnID, map[string]any{"contentId": contentID, "kind": "text", "delta": answer})
				notify("content.completed", p.SessionID, p.StreamID, p.TurnID, map[string]any{"contentId": contentID, "kind": "text", "content": answer})
			}
			go func() {
				if strings.Contains(text, "q-hang") {
					wait()
				}
				reply(req.ID, proxy.TurnAcceptedResult{Accepted: true, TurnID: p.TurnID})
				notify("turn.started", p.SessionID, p.StreamID, p.TurnID, map[string]any{})
				switch {
				case strings.Contains(text, "q-storm-fast-"):
					time.Sleep(10 * time.Millisecond)
				case strings.Contains(text, "q-storm-slow-"):
					time.Sleep(300 * time.Millisecond)
				}
				if strings.Contains(text, "q-hold") {
					write("c0", "Let me look.")
					wait()
				}
				mu.Lock()
				answer := "answer " + strings.Join(asked[p.TurnID], " ")
				ended[p.TurnID] = true
				mu.Unlock()
				if strings.Contains(text, "q-fails") {
					notify("turn.failed", p.SessionID, p.StreamID, p.TurnID, map[string]any{
						"error": map[string]any{"domainCode": proxy.DomainRuntimeError, "message": "the agent broke down"}})
					return
				}
				write("c1", answer)
				notify("turn.completed", p.SessionID, p.StreamID, p.TurnID, map[string]any{"stopReason": "completed"})
			}()
		case "turn.steer":
			var p proxy.TurnSteerParams
			_ = json.Unmarshal(req.Params, &p)
			mu.Lock()
			late := ended[p.TurnID]
			mu.Unlock()
			if held := strings.Contains(string(req.Params), "q-late"); held || strings.Contains(string(req.Params), "q-slow") {
				if !held {
					got("steer", p.TurnID, p.Input)
				}
				go func() {
					for _, err := os.Stat(filepath.Join(dir, "steered")); err != nil; _, err = os.Stat(filepath.Join(dir, "steered")) {
						time.Sleep(5 * time.Millisecond)
					}
					if held {
						turnNotFound(req.ID)
						return
					}
					reply(req.ID, proxy.TurnAcceptedResult{Accepted: true, TurnID: p.TurnID})
				}()
				continue
			}
			if late {
				turnNotFound(req.ID)
				continue
			}
			text := got("steer", p.TurnID, p.Input)
			reply(req.ID, proxy.TurnAcceptedResult{Accepted: !strings.Contains(text, "q-lost"), TurnID: p.TurnID})
		case "turn.interrupt":
			var p proxy.TurnInterruptParams
			_ = json.Unmarshal(req.Params, &p)
			reply(req.ID, proxy.TurnAcceptedResult{Accepted: true, TurnID: p.TurnID})
			notify("turn.completed", p.SessionID, p.StreamID, p.TurnID, map[string]any{"stopReason": "interrupted"})
		default:
			reply(req.ID, proxy.OKResult{OK: true})
		}
	}
}

// imHost is a whole Host with a stub agent and its messenger. It can end properly or in the middle
// of everything, and start again on the same data.
type imHost struct {
	*testing.T
	root string
	db   *sqlite.DB
	m2   *m2Runtime
	m45  *m4m5Runtime
	bus  *bus.Bus
	hub  *ws.Hub
	log  *bytes.Buffer

	disableRequests bool
}

// Keep legacy wake coverage in the shared suite. Request-specific tests
// exercise the real startup default without mutating process-wide settings.
func newIMHost(t *testing.T) *imHost {
	t.Helper()
	return startIMHost(t, !requesttest.On())
}

func startIMHost(t *testing.T, disableRequests bool) *imHost {
	t.Helper()
	h := &imHost{T: t, root: t.TempDir(), disableRequests: disableRequests}
	for _, dir := range []string{"proxies", "agent", "data"} {
		if err := os.MkdirAll(filepath.Join(h.root, dir), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	script := fmt.Sprintf("#!/bin/sh\nGIAN_TEST_IM_STUB='%s' exec '%s' -test.run='^TestIMStubAgent$'\n", filepath.Join(h.root, "agent"), os.Args[0])
	if err := os.WriteFile(filepath.Join(h.root, "proxies", "cc-proxy"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".local", "bin"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".local", "bin", "claude"), []byte("#!/bin/sh\necho 1.0.0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	t.Setenv("PATH", "/usr/bin:/bin")
	h.start()
	t.Cleanup(func() {
		h.release()
		h.quit()
		if t.Failed() {
			t.Log(h.log.String())
		}
	})
	if _, err := h.db.Workspaces().Create(t.Context(), storage.Workspace{ID: "ws-1", Name: "Main", Path: t.TempDir()}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.db.Agents().Create(t.Context(), storage.Agent{ID: "agent-1", Name: "claude", PluginID: "claude", Executor: "claude", Enabled: true,
		ConfigJSON: `{"model":"m-1","models":["m-1"],"efforts":["medium"]}`}); err != nil {
		t.Fatal(err)
	}
	return h
}

func (h *imHost) start() {
	h.Helper()
	ctx := context.Background()
	h.log = &bytes.Buffer{}
	logger := slog.New(slog.NewTextHandler(&lockedWriter{w: h.log}, &slog.HandlerOptions{Level: slog.LevelWarn}))
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(h.root, "data", "gian-v2.db"), LogWriter: io.Discard})
	if err != nil {
		h.Fatal(err)
	}
	evBus, hub := bus.New(), ws.NewHub(ws.HubOptions{Logger: logger})
	cfg := config.Config{DataDir: filepath.Join(h.root, "data"), ReleaseVersion: "0.8.4", InstanceID: "im-host",
		BundledProxiesDir: filepath.Join(h.root, "proxies"), IMV2Enabled: true, PARequestPathDisabled: h.disableRequests}
	m2, err := newM2Runtime(ctx, cfg, db, evBus, hub, nil, logger)
	if err != nil {
		h.Fatal(err)
	}
	m45, err := newM4M5Runtime(ctx, cfg, cfg.DesktopOrigin(), db, evBus, hub, m2.Sessions, nil, logger)
	if err != nil {
		h.Fatal(err)
	}
	h.db, h.m2, h.m45, h.bus, h.hub = db, m2, m45, evBus, hub
	m2.Sessions.ResumeQueues()
}

type lockedWriter struct {
	mu sync.Mutex
	w  io.Writer
}

func (w *lockedWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.w.Write(p)
}

// quit ends the Host in the order main does.
func (h *imHost) quit() {
	if h.db == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	_ = h.m45.Stop(ctx)
	_ = h.m2.Close(ctx)
	_ = h.m45.Close(ctx)
	h.bus.Close()
	_ = h.db.Close()
	h.db = nil
}

// crash ends the Host without any goodbye: the next one finds the databases as they are now.
func (h *imHost) crash() {
	h.Helper()
	data, saved := filepath.Join(h.root, "data"), h.TempDir()
	files, err := filepath.Glob(filepath.Join(data, "*.db"))
	if err != nil || len(files) < 2 {
		h.Fatalf("databases: %v %v", files, err)
	}
	for _, file := range files {
		db, err := sql.Open("sqlite3", file)
		if err != nil {
			h.Fatal(err)
		}
		if _, err := db.Exec(`VACUUM INTO ?`, filepath.Join(saved, filepath.Base(file))); err != nil {
			h.Fatal(err)
		}
		_ = db.Close()
	}
	messages := filepath.Join(h.root, "agent", "messages")
	got, _ := os.ReadFile(messages)
	h.release()
	h.quit()
	for _, file := range files {
		for _, rest := range []string{"-wal", "-shm"} {
			_ = os.Remove(file + rest)
		}
		if err := os.Rename(filepath.Join(saved, filepath.Base(file)), file); err != nil {
			h.Fatal(err)
		}
	}
	_ = os.Remove(filepath.Join(h.root, "agent", "release"))
	if err := os.WriteFile(messages, got, 0o600); err != nil {
		h.Fatal(err)
	}
}

func (h *imHost) release() {
	_ = os.WriteFile(filepath.Join(h.root, "agent", "release"), nil, 0o600)
}

// got is what the agent got so far, one line each.
func (h *imHost) got() string {
	raw, _ := os.ReadFile(filepath.Join(h.root, "agent", "messages"))
	return strings.TrimSpace(string(raw))
}

func (h *imHost) eventually(what string, ok func() bool) {
	h.Helper()
	for deadline := time.Now().Add(20 * time.Second); !ok(); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			h.Fatalf("still waiting for %s; the agent got:\n%s", what, h.got())
		}
	}
}

func (h *imHost) agentGets(want ...string) {
	h.Helper()
	h.eventually("the agent to get "+strings.Join(want, ", "), func() bool { return h.got() == strings.Join(want, "\n") })
}

// nothingMore waits long enough for something wrong to happen, and expects nothing.
func (h *imHost) nothingMore(want ...string) {
	h.Helper()
	time.Sleep(700 * time.Millisecond)
	if got := h.got(); got != strings.Join(want, "\n") {
		h.Fatalf("the agent got:\n%s\nwant:\n%s", got, strings.Join(want, "\n"))
	}
}

func (h *imHost) assistant(name string) (pa.Bot, string) {
	h.Helper()
	bot, err := h.m45.PA.CreateBot(h.Context(), pa.CreateBotRequest{Name: name, AgentID: "agent-1", WorkspaceID: "ws-1"})
	if err != nil {
		h.Fatal(err)
	}
	h.eventually("the messenger to know "+name, func() bool { _, ok := h.m45.IMV2.LookupLocalBot(bot.ID); return ok })
	var conv contract.Conversation
	h.eventually("a conversation with "+name, func() bool {
		conv, _, err = h.m45.IMV2.OpenLocalDM(h.Context(), bot.ID)
		return err == nil
	})
	return bot, conv.ID
}

// channel has the owner and some assistants. A message without a mention is for the only one. It is
// made in the way of the app, after which the messenger knows at once who is in it.
func (h *imHost) channel(name string, bots ...pa.Bot) string {
	h.Helper()
	var members []string
	for _, b := range bots {
		members = append(members, "bot_"+b.ID)
	}
	conv, _, err := h.m45.IMV2.CreateLocalChannel(h.Context(), name, "", members, true)
	if err != nil {
		h.Fatal(err)
	}
	return conv.ID
}

func (h *imHost) say(conv, body, root string) contract.Message {
	h.Helper()
	m, err := h.m45.IMV2.LocalClient().SendMessage(h.Context(), contract.SendMessageCmd{
		ClientMsgID: fmt.Sprintf("test-%d", time.Now().UnixNano()), Actor: h.m45.IMV2.LocalOwner(), ConversationID: conv, Body: body, RootID: root,
	})
	if err != nil {
		h.Fatal(err)
	}
	return m
}

// answers are what assistants wrote to a conversation, oldest first.
func (h *imHost) answers(conv, root string) []string {
	h.Helper()
	msgs, err := h.m45.IMV2.LocalClient().ListMessages(context.Background(), conv, root)
	if err != nil {
		h.Fatal(err)
	}
	var out []string
	for _, m := range msgs {
		if m.Sender.Kind == contract.Bot && m.RootID == root && !strings.HasPrefix(m.ClientMsgID, parequest.OwnPrefix) {
			out = append(out, strings.TrimPrefix(m.Body, "Let me look.\n\n"))
		}
	}
	return out
}

func (h *imHost) answered(conv, root string, want ...string) {
	h.Helper()
	h.eventually(fmt.Sprintf("the answers %q", want), func() bool { return slices.Equal(h.answers(conv, root), want) })
}

func (h *imHost) mark(m contract.Message) string {
	for _, r := range h.m45.IMV2.ListReceipts(m.ConversationID) {
		if r.MessageID == m.ID && r.Phase != nil {
			return strings.TrimSpace(string(*r.Phase) + " " + r.StatusDetail)
		}
	}
	return ""
}

func (h *imHost) marked(m contract.Message, want string) {
	h.Helper()
	h.eventually(fmt.Sprintf("the mark %q", want), func() bool { return strings.Contains(h.mark(m), want) })
}

func (h *imHost) exec(query string, args ...any) {
	h.Helper()
	if _, err := h.db.Writer().Exec(query, args...); err != nil {
		h.Fatal(err)
	}
}

// A nightly memory review comes while the assistant works for a channel. It starts after the turn,
// and what arrived behind it follows.
func TestScheduledReviewStartsAfterTheTurn(t *testing.T) {
	h := newIMHost(t)
	bot, _ := h.assistant("Ada")
	h.say(h.channel("work", bot), "q-hold", "")
	h.agentGets("turn q-hold")
	// Keep test slots ahead of the Host's background ticker. Drive the same
	// dispatch path with a manual clock so only our Tick can claim each slot.
	now := time.Now().UTC().Truncate(time.Minute).Add(2 * time.Minute)
	sched, err := schedule.NewEngine(schedule.EngineOptions{
		DB: h.db, Bus: h.bus, Clock: func() time.Time { return now },
		Dispatcher: &scheduleTriggerAdapter{pa: h.m45.PA, sessMgr: h.m2.Sessions, store: h.db},
	})
	if err != nil {
		t.Fatal(err)
	}
	nonIsolated := false
	id, err := (&memoryReviewScheduler{schedules: sched}).EnsureMemoryReview(t.Context(), pa.MemoryReviewRequest{
		BotID: bot.ID, SessionID: bot.SessionID, MemoryDir: "q-review", Timezone: "UTC", IsolatedSession: &nonIsolated})
	if err != nil {
		t.Fatal(err)
	}
	h.exec(`UPDATE schedules SET next_run_at = ? WHERE id = ?`, now.Add(-time.Second).Format("2006-01-02T15:04:05.000Z"), id)
	if sum, err := sched.Tick(t.Context()); err != nil || sum.FiredRuns != 1 {
		t.Fatalf("tick: %+v %v", sum, err)
	}
	for _, target := range []schedule.ScheduleTarget{{Kind: "bot", BotID: bot.ID}, {Kind: "session", SessionID: bot.SessionID}} {
		due := now.Add(time.Second)
		if _, err := sched.Create(t.Context(), schedule.CreateScheduleRequest{
			Target: &target, Name: "Reminder", Prompt: "q-reminder-" + target.Kind, Timezone: "UTC",
			Trigger: schedule.ScheduleTrigger{Kind: schedule.TriggerKindOnce, At: due.Format(time.RFC3339Nano)},
		}); err != nil {
			t.Fatal(err)
		}
		now = due
		if sum, err := sched.Tick(t.Context()); err != nil || sum.FiredRuns != 1 {
			t.Fatalf("tick: %+v %v", sum, err)
		}
	}
	admin, err := h.m45.Creds.IssueExternalCredential(t.Context(), "admin", mcp.RoleAdmin, nil, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	actor, err := h.m45.Creds.AuthenticateBearer(t.Context(), "Bearer "+admin.Token)
	if err != nil {
		t.Fatal(err)
	}
	if res := h.m45.Dispatcher.Dispatch(t.Context(), actor, "r-1", "session.send", map[string]any{"session_id": bot.SessionID, "text": "q-tool"}, "k-1"); !res.OK {
		t.Fatalf("session.send: %+v", res.Error)
	}
	if err := (&connectorBotWakerAdapter{pa: h.m45.PA}).HandleConnectorEvent(t.Context(), connector.IngestedEvent{BotID: bot.ID, Kind: "test", EventID: "q-event", Wake: true}); err != nil {
		t.Fatal(err)
	}
	h.nothingMore("turn q-hold")
	queue, _, err := h.m2.Sessions.ListQueue(t.Context(), bot.SessionID)
	if err != nil || len(queue) != 5 {
		t.Fatalf("waiting: %+v %v", queue, err)
	}
	for _, e := range queue {
		var placed bool
		_ = h.db.Reader().QueryRow(`SELECT json_extract(config_snapshot_json, '$.turn_origin.scope') = 'dm' FROM tool_deliveries WHERE queue_id = ?`, e.ID).Scan(&placed)
		if e.HoldReason != "" || !placed {
			t.Fatalf("%q has no origin, or is set aside: %s", e.Text, e.HoldReason)
		}
	}
	h.release()
	h.agentGets("turn q-hold", "turn q-review", "turn q-reminder-bot", "turn q-reminder-session", "turn q-tool", "turn q-event")
}

// The message is stored, but Gian ends before anybody looks at it.
func TestMessageNobodySawIsHandedOverOnce(t *testing.T) {
	h := newIMHost(t)
	_, conv := h.assistant("Ada")
	h.say(conv, "q-1", "")
	h.answered(conv, "", "answer q-1")
	if err := h.m45.IMV2.StopEvents(t.Context()); err != nil {
		t.Fatal(err)
	}
	m := h.say(conv, "q-2", "")
	h.crash()
	h.start()
	h.answered(conv, "", "answer q-1", "answer q-2")
	h.marked(m, "done")
	for range 2 {
		h.quit()
		h.start()
	}
	h.nothingMore("turn q-1", "turn q-2")
	h.say(conv, "q-3", "")
	h.answered(conv, "", "answer q-1", "answer q-2", "answer q-3")
}

// Gian ends while one message is with an agent that doesn't answer and others wait behind it.
func TestMessagesBehindAHungAgentSurviveACrash(t *testing.T) {
	h := newIMHost(t)
	_, conv := h.assistant("Ada")
	hung := h.say(conv, "q-hang", "")
	h.agentGets("turn q-hang")
	second, third := h.say(conv, "q-2", ""), h.say(conv, "q-3", "")
	h.eventually("both to be stored", func() bool { return h.state(second) == "open" && h.state(third) == "open" })
	h.crash()
	h.start()
	h.eventually("both messages to be handed over", func() bool {
		return strings.Count(h.got(), "q-2") == 1 && strings.Count(h.got(), "q-3") == 1
	})
	h.marked(second, "done")
	h.marked(third, "done")
	h.marked(hung, "failed Gian was closed while the assistant was working on this") // it may have arrived
	got := h.got()
	h.quit()
	h.start()
	h.nothingMore(strings.Split(got, "\n")...)
	if n := strings.Count(strings.Join(h.answers(conv, ""), " "), "q-2"); n != 1 {
		t.Fatalf("answers: %q", h.answers(conv, ""))
	}
}

// The turn ends while Gian closes: the messenger is still there to take the answer.
func TestAnswerDuringShutdownIsPosted(t *testing.T) {
	h := newIMHost(t)
	_, conv := h.assistant("Ada")
	m := h.say(conv, "q-hold", "")
	h.agentGets("turn q-hold")
	h.eventually("the turn to have it", func() bool { return h.state(m) == "accepted" })
	if err := h.m45.Stop(t.Context()); err != nil {
		t.Fatal(err)
	}
	h.release()
	h.answered(conv, "", "answer q-hold")
	h.quit()
	h.start()
	h.nothingMore("turn q-hold")
	if got := h.answers(conv, ""); len(got) != 1 || h.state(m) != "done" {
		t.Fatalf("answers=%q state=%s", got, h.state(m))
	}
}

// The turn ended, but its answer was never posted.
func TestUnpostedAnswerIsPostedByTheNextStart(t *testing.T) {
	h := newIMHost(t)
	bot, conv := h.assistant("Ada")
	m := h.say(conv, "q-hold", "")
	h.agentGets("turn q-hold")
	h.eventually("the turn to have it", func() bool { return h.state(m) == "accepted" })
	h.stopReplies()
	h.release()
	h.eventually("the turn to end", func() bool {
		var n int
		_ = h.db.Reader().QueryRow(`SELECT COUNT(*) FROM turns WHERE session_id = ? AND status = 'completed'`, bot.SessionID).Scan(&n)
		return n == 1
	})
	h.crash()
	for range 3 {
		h.start()
		h.answered(conv, "", "answer q-hold")
		h.nothingMore("turn q-hold")
		h.quit()
	}
	h.start()
	h.answered(conv, "", "answer q-hold")
	if h.state(m) != "done" {
		t.Fatalf("state %s", h.state(m))
	}
}

// Gian ends after an answer was posted, but before that was noted down.
func TestPostedAnswerIsNotPostedAgain(t *testing.T) {
	h := newIMHost(t)
	_, conv := h.assistant("Ada")
	m := h.say(conv, "q-1", "")
	h.answered(conv, "", "answer q-1")
	h.eventually("the message to be done", func() bool { return h.state(m) == "done" })
	h.forgetTheEnd()
	h.crash()
	h.start()
	h.eventually("the message to be done", func() bool { return h.state(m) == "done" })
	h.nothingMore("turn q-1")
	h.answered(conv, "", "answer q-1")
	h.marked(m, "done")
}

// What an assistant had said before Gian ended isn't an answer.
func TestInterruptedTurnIsMarked(t *testing.T) {
	const closed = "failed Gian was closed while the assistant was working on this"
	for name, c := range map[string]struct {
		question string
		end      func(*imHost)
		mark     string
	}{
		"crash": {"q-hold", (*imHost).crash, closed},
		"quit":  {"q-hold", (*imHost).quit, closed},
		"it fails meanwhile": {"q-hold q-fails", func(h *imHost) {
			_ = h.m45.Stop(h.Context())
			h.release()
			h.eventually("the turn to fail", func() bool {
				var n int
				_ = h.db.Reader().QueryRow(`SELECT COUNT(*) FROM turns WHERE status = 'failed'`).Scan(&n)
				return n == 1
			})
			h.quit()
		}, "failed the agent broke down"},
	} {
		t.Run(name, func(t *testing.T) {
			h := newIMHost(t)
			_, conv := h.assistant("Ada")
			m := h.say(conv, c.question, "")
			h.agentGets("turn " + c.question)
			h.eventually("the turn to have it", func() bool { return h.state(m) == "accepted" })
			c.end(h)
			h.start()
			h.marked(m, c.mark)
			h.nothingMore("turn " + c.question)
			if got := h.answers(conv, ""); len(got) != 0 {
				t.Fatalf("posted %q", got)
			}
			h.release()
			h.say(conv, "q-2", "")
			h.answered(conv, "", "answer q-2")
		})
	}
}

func TestIMPendingAgentSwitch(t *testing.T) {
	for _, scenario := range []string{"finish", "failed turn", "switch back", "restart"} {
		t.Run(scenario, func(t *testing.T) {
			h := newIMHost(t)
			ctx := t.Context()
			if _, err := h.db.Agents().Create(ctx, storage.Agent{ID: "agent-2", Name: "Second", PluginID: "claude", Executor: "claude", Enabled: true,
				ConfigJSON: `{"model":"m-1","models":["m-1"],"efforts":["medium"]}`}); err != nil {
				t.Fatal(err)
			}
			bot, dm := h.assistant("Ada")
			work := h.channel("work", bot)
			first := "q-hold"
			if scenario == "failed turn" {
				first += " q-fails q-silent"
			}
			old := h.say(dm, first, "")
			h.agentGets("turn " + first)
			h.eventually("old turn accepted", func() bool { return h.state(old) == "accepted" })

			mux := http.NewServeMux()
			h.m45.PA.RegisterRoutes(mux)
			patch := func(agent, pending string) {
				t.Helper()
				rec := httptest.NewRecorder()
				mux.ServeHTTP(rec, httptest.NewRequest("PATCH", "/api/pa/bots/"+bot.ID, strings.NewReader(`{"agentId":"`+agent+`"}`)))
				b, err := h.m45.PA.GetBot(ctx, bot.ID)
				if rec.Code != 200 || err != nil || b.SessionID != bot.SessionID || b.PendingAgentID != pending {
					t.Fatalf("PATCH %d: %s, bot %+v: %v", rec.Code, rec.Body, b, err)
				}
			}
			patch("agent-2", "agent-2")
			// Use the local IM reader, callAssistant and the real PA wake adapter.
			held := func(conv, text string) contract.Message {
				t.Helper()
				m := h.say(conv, text, "")
				h.marked(m, "picked_up")
				if state := h.state(m); state != "accepted" {
					t.Fatalf("%s: wake %s", text, state)
				}
				var n int
				err := h.db.Reader().QueryRow(`SELECT COUNT(*) FROM im_wakes w JOIN pa_events e
					ON e.bot_id=w.bot_id AND json_extract(e.payload_json,'$.delivery_id')=w.delivery_id
					WHERE w.message_id=? AND w.attempts=1 AND json_extract(e.payload_json,'$.delivery_state')='held_retry'
					AND NOT EXISTS (SELECT 1 FROM tool_deliveries WHERE id=w.delivery_id)`, m.ID).Scan(&n)
				if err != nil || n != 1 {
					t.Fatalf("%s: held %d times: %v", text, n, err)
				}
				return m
			}
			one := held(dm, "q-one")
			two := held(work, "q-two")
			wantAgent := "agent-2"
			if scenario == "switch back" {
				wantAgent = "agent-1"
				patch(wantAgent, "")
			}
			three := held(dm, "q-three")
			if got := h.got(); got != "turn "+first {
				t.Fatalf("old turn received a held message: %s", got)
			}
			if scenario == "restart" {
				h.crash()
				h.start()
				h.marked(old, "failed Gian was closed")
			} else {
				h.release()
			}
			h.agentGets("turn "+first, "turn q-one", "turn q-two", "turn q-three")
			for _, m := range []contract.Message{one, two, three} {
				h.marked(m, "done")
				var agent string
				err := h.db.Reader().QueryRow(`SELECT s.agent_id FROM im_wakes w
					JOIN tool_deliveries d ON d.id=w.delivery_id JOIN sessions s ON s.id=d.session_id
					JOIN turns t ON t.id=d.turn_id AND t.trigger_msg_id=w.message_id
					WHERE w.message_id=? AND w.attempts=1`, m.ID).Scan(&agent)
				if err != nil || agent != wantAgent {
					t.Fatalf("%s: agent %s, want %s: %v", m.ID, agent, wantAgent, err)
				}
			}
			b, err := h.m45.PA.GetBot(ctx, bot.ID)
			if err != nil || b.PendingAgentID != "" || b.AgentID != wantAgent || (b.SessionID == bot.SessionID) != (scenario == "switch back") {
				t.Fatalf("final binding %+v: %v", b, err)
			}
			want := []string{"answer q-one", "answer q-three"}
			if scenario == "finish" || scenario == "switch back" {
				want = append([]string{"answer q-hold"}, want...)
			} else if scenario == "failed turn" {
				h.marked(old, "failed the agent broke down")
			}
			h.answered(dm, "", want...)
			h.answered(work, "", "answer q-two")
			h.nothingMore("turn "+first, "turn q-one", "turn q-two", "turn q-three")
		})
	}
}

// A message waits in the queue because the assistant works for another conversation. Its answer
// goes where the question came from, also when Gian ended in between.
func TestQueuedMessageIsAnsweredAfterARestart(t *testing.T) {
	h := newIMHost(t)
	bot, conv := h.assistant("Ada")
	work := h.channel("work", bot)
	cut := h.say(work, "q-hold", "")
	h.agentGets("turn q-hold")
	m := h.say(conv, "q-2", "")
	h.marked(m, "picked_up")
	h.eventually("the message to be queued", func() bool { return h.state(m) == "accepted" })
	h.crash()
	h.start()
	h.answered(conv, "", "answer q-2")
	h.marked(m, "done")
	h.marked(cut, "failed Gian was closed")
	h.nothingMore("turn q-hold", "turn q-2")
	if got := h.answers(work, ""); len(got) != 0 {
		t.Fatalf("answers in the channel: %q", got)
	}
}

// Data of a version that kept no records: nothing old is answered, what is new is.
func TestFirstStartAfterTheUpdateAnswersNothingOld(t *testing.T) {
	h := newIMHost(t)
	_, conv := h.assistant("Ada")
	h.say(conv, "q-1", "")
	h.answered(conv, "", "answer q-1")
	_ = h.m45.IMV2.StopEvents(t.Context())
	for i := range 40 {
		h.say(conv, fmt.Sprintf("q-lost-%d", i), "")
	}
	h.keepNoRecords()
	h.crash()
	h.start()
	h.nothingMore("turn q-1")
	h.say(conv, "q-new", "")
	h.answered(conv, "", "answer q-1", "answer q-new")
	h.nothingMore("turn q-1", "turn q-new")
}

// An older version runs in between. It answers its messages without keeping these records, so
// afterwards they are as they were before.
func TestOlderVersionInBetweenRepeatsNothing(t *testing.T) {
	h := newIMHost(t)
	bot, conv := h.assistant("Ada")
	work := h.channel("work", bot)
	h.say(conv, "q-1", "")
	h.answered(conv, "", "answer q-1")
	h.say(work, "q-hold", "")
	h.agentGets("turn q-1", "turn q-hold")
	queued := h.say(conv, "q-queued", "")
	h.eventually("the message to be queued", func() bool { return h.state(queued) == "accepted" })
	restore := h.saveRecords()
	h.crash()

	h.start() // the older version from here on
	h.release()
	h.eventually("the answer to the waiting message", func() bool { // one that is sent right when its turn ends would get none
		return strings.Contains(strings.Join(h.answers(conv, ""), " "), "q-queued")
	})
	for i := range 3 {
		h.say(conv, fmt.Sprintf("q-old-%d", i), "")
		h.eventually("an answer", func() bool {
			return strings.Contains(strings.Join(h.answers(conv, ""), " "), fmt.Sprintf("q-old-%d", i))
		})
	}
	got, answers := h.got(), h.answers(conv, "")
	h.quit()
	restore()

	h.start()
	h.nothingMore(strings.Split(got, "\n")...)
	if now := h.answers(conv, ""); !slices.Equal(now, answers) {
		t.Fatalf("answers before %q, now %q", answers, now)
	}
	h.say(conv, "q-new", "")
	h.answered(conv, "", append(answers, "answer q-new")...)
}

// What waited too long, or was tried too often, is marked and not sent.
func TestOldAndRepeatedMessagesAreMarkedOnly(t *testing.T) {
	h := newIMHost(t)
	_, conv := h.assistant("Ada")
	h.say(conv, "q-hang", "")
	h.agentGets("turn q-hang")
	old, crashes, recent := h.say(conv, "q-old", ""), h.say(conv, "q-crash", ""), h.say(conv, "q-recent", "")
	h.eventually("them to be stored", func() bool { return h.state(recent) == "open" })
	h.age(old, 61*time.Minute)
	h.age(recent, 59*time.Minute)
	h.triedThreeTimes(crashes)
	h.crash()
	h.start()
	h.answered(conv, "", "answer q-recent")
	h.marked(old, "failed this message didn't reach the assistant")
	h.marked(crashes, "failed Gian stopped several times")
	h.nothingMore("turn q-hang", "turn q-recent")
	if h.state(old) != "missed" || h.state(crashes) != "failed" {
		t.Fatalf("states %s %s", h.state(old), h.state(crashes))
	}
}

// The messenger's database refuses an answer for a while.
func TestFailedPostIsTriedAgain(t *testing.T) {
	delays := []time.Duration{50 * time.Millisecond, 50 * time.Millisecond, 50 * time.Millisecond}
	defer func(today, store []time.Duration) { imReplyRetryDelays, parequest.PostRetries = today, store }(imReplyRetryDelays, parequest.PostRetries)
	imReplyRetryDelays, parequest.PostRetries = delays, delays
	h := newIMHost(t)
	_, conv := h.assistant("Ada")
	broken := func(on bool) {
		db, err := sql.Open("sqlite3", filepath.Join(h.root, "data", "im-v2.db"))
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		stmt := `DROP TRIGGER broken`
		if on {
			stmt = `CREATE TRIGGER broken BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'disk full'); END`
		}
		if _, err := db.Exec(stmt); err != nil {
			t.Fatal(err)
		}
	}
	first := h.say(conv, "q-hold", "")
	h.agentGets("turn q-hold")
	broken(true)
	h.release()
	h.marked(first, "failed")
	if h.state(first) != "accepted" {
		t.Fatalf("state %s", h.state(first))
	}
	broken(false)
	h.quit()
	h.start()
	h.answered(conv, "", "answer q-hold")
	h.marked(first, "done")

	delays[2] = 5 * time.Second
	_ = os.Remove(filepath.Join(h.root, "agent", "release"))
	second := h.say(conv, "q-hold-2", "")
	h.agentGets("turn q-hold", "turn q-hold-2")
	broken(true)
	h.release()
	time.Sleep(time.Second)
	broken(false)
	h.answered(conv, "", "answer q-hold", "answer q-hold-2")
	h.marked(second, "done")
	h.nothingMore("turn q-hold", "turn q-hold-2")
}

// An assistant that answered in the conversation itself has said it all.
func TestAnswerTheAssistantPostedIsNotPostedAgain(t *testing.T) {
	h := newIMHost(t)
	bot, conv := h.assistant("Ada")
	m := h.say(conv, "q-hold", "")
	h.agentGets("turn q-hold")
	h.eventually("the turn to have it", func() bool { return h.state(m) == "accepted" })
	h.countAnAnswer(bot, conv)
	h.stopReplies()
	h.release()
	h.eventually("the turn to end", func() bool {
		var n int
		_ = h.db.Reader().QueryRow(`SELECT COUNT(*) FROM turns WHERE session_id = ? AND status = 'completed'`, bot.SessionID).Scan(&n)
		return n == 1
	})
	h.crash()
	h.start()
	h.marked(m, "done")
	h.nothingMore("turn q-hold")
	if got := h.answers(conv, ""); len(got) != 0 {
		t.Fatalf("posted %q", got)
	}
}
