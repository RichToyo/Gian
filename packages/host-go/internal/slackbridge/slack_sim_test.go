package slackbridge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	c "github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

// slackSim is a small Slack. It keeps what its channels show, so that a test
// can check what a reader sees, and it fails on demand.
type slackSim struct {
	srv *httptest.Server
	now func() time.Time

	mu       sync.Mutex
	messages []simMessage
	files    map[string]string // file ID to name
	calls    []simCall
	count    int
	trouble  func(simCall) simTrouble
}

type simMessage struct {
	Channel, TS, Thread, Text, User string
	Metadata                        *SlackMessageMetadata
	Files                           []SlackFile
	Reactions                       []string
	Deleted                         bool
}

type simCall struct {
	Method, User, Channel, Text, TS string
}

// simTrouble is how a request fails.
type simTrouble struct {
	Status     int    // HTTP status without a Slack answer
	Code       string // Slack's error code
	RetryAfter string
	Drop       bool // the connection breaks
	Hang       bool // no answer until the caller gives up
	Applied    bool // Slack does what was asked all the same
}

func newSlackSim(t *testing.T, now func() time.Time) *slackSim {
	t.Helper()
	s := &slackSim{now: now, files: make(map[string]string)}
	s.srv = httptest.NewServer(http.HandlerFunc(s.serve))
	t.Cleanup(s.srv.Close)
	return s
}

func (s *slackSim) fail(trouble func(simCall) simTrouble) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.trouble = trouble
}

func (s *slackSim) serve(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	if strings.HasPrefix(r.URL.Path, "/upload/") {
		return
	}
	method := strings.TrimPrefix(r.URL.Path, "/api/")
	arg := map[string]any{}
	if json.Unmarshal(raw, &arg) != nil {
		r.Body = io.NopCloser(bytes.NewReader(raw))
		_ = r.ParseForm()
		for key := range r.Form {
			arg[key] = r.Form.Get(key)
		}
	}
	str := func(key string) string { v, _ := arg[key].(string); return v }
	user := map[string]string{"xoxb-one": "U_one", "xoxb-two": "U_two", "xoxp-owner": "U_OWNER"}[strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")]
	call := simCall{Method: method, User: user, Channel: str("channel") + str("channel_id"), Text: str("text") + str("initial_comment"), TS: str("ts") + str("timestamp")}

	s.mu.Lock()
	s.calls = append(s.calls, call)
	decide := s.trouble
	s.mu.Unlock()
	var trouble simTrouble
	if decide != nil {
		trouble = decide(call)
	}
	answer := map[string]any{"ok": true}
	if trouble == (simTrouble{}) || trouble.Applied {
		answer = s.apply(call, arg, r.Host)
	}
	if trouble.RetryAfter != "" {
		w.Header().Set("Retry-After", trouble.RetryAfter)
	}
	switch {
	case trouble.Hang:
		<-r.Context().Done()
		return
	case trouble.Drop:
		conn, _, err := w.(http.Hijacker).Hijack()
		if err == nil {
			_ = conn.Close()
		}
		return
	case trouble.Status != 0:
		w.WriteHeader(trouble.Status)
		return
	case trouble.Code != "":
		answer = map[string]any{"ok": false, "error": trouble.Code}
	}
	_ = json.NewEncoder(w).Encode(answer)
}

func (s *slackSim) apply(call simCall, arg map[string]any, host string) map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	str := func(key string) string { v, _ := arg[key].(string); return v }
	ok := map[string]any{"ok": true}
	at := func() *simMessage {
		for i := range s.messages {
			if m := &s.messages[i]; m.Channel == call.Channel && m.TS == call.TS && !m.Deleted {
				return m
			}
		}
		return nil
	}
	switch call.Method {
	case "chat.postMessage", "files.completeUploadExternal":
		s.count++
		msg := simMessage{Channel: call.Channel, TS: fmt.Sprintf("%d.%06d", s.now().Unix(), s.count), Thread: str("thread_ts"), Text: call.Text, User: call.User}
		if raw, err := json.Marshal(arg["metadata"]); err == nil && arg["metadata"] != nil {
			_ = json.Unmarshal(raw, &msg.Metadata)
		}
		files, _ := arg["files"].([]any)
		for _, f := range files {
			id, _ := f.(map[string]any)["id"].(string)
			msg.Files = append(msg.Files, SlackFile{ID: id, Name: s.files[id]})
		}
		s.messages = append(s.messages, msg)
		if len(files) > 0 {
			return ok // Slack tells the message of a file only with an event.
		}
		return map[string]any{"ok": true, "ts": msg.TS}
	case "files.getUploadURLExternal":
		s.count++
		id := fmt.Sprintf("F%d", s.count)
		s.files[id] = str("filename")
		return map[string]any{"ok": true, "file_id": id, "upload_url": "http://" + host + "/upload/" + id}
	case "chat.update":
		if m := at(); m != nil {
			m.Text = call.Text
			return ok
		}
		return map[string]any{"ok": false, "error": "message_not_found"}
	case "chat.delete":
		if m := at(); m != nil {
			m.Deleted = true
			return ok
		}
		return map[string]any{"ok": false, "error": "message_not_found"}
	case "reactions.add":
		if m := at(); m != nil {
			m.Reactions = append(m.Reactions, str("name"))
			return ok
		}
		return map[string]any{"ok": false, "error": "message_not_found"}
	case "conversations.history", "conversations.replies":
		var found []SlackEvent
		oldest, _ := strconv.ParseFloat(str("oldest"), 64)
		latest, _ := strconv.ParseFloat(str("latest"), 64)
		for _, m := range s.messages {
			ts, _ := strconv.ParseFloat(m.TS, 64)
			thread := ""
			if call.Method == "conversations.replies" {
				thread = call.TS
			}
			if m.Channel == call.Channel && !m.Deleted && m.Thread == thread && ts >= oldest && (latest == 0 || ts <= latest) {
				found = append(found, m.event())
			}
		}
		slices.Reverse(found)
		return map[string]any{"ok": true, "messages": found}
	case "conversations.members":
		return map[string]any{"ok": true, "members": []string{"U_one", "U_two", "U_OWNER"}}
	}
	return ok
}

// write puts a message into a channel, as somebody in Slack does.
func (s *slackSim) write(channel, user, text string) simMessage {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.count++
	msg := simMessage{Channel: channel, TS: fmt.Sprintf("%d.%06d", s.now().Unix(), s.count), Text: text, User: user}
	s.messages = append(s.messages, msg)
	return msg
}

// event is Slack's own event for a message.
func (m simMessage) event() SlackEvent {
	ev := SlackEvent{Type: "message", Channel: m.Channel, ChannelType: "channel", User: m.User, Text: m.Text, TS: m.TS,
		ThreadTS: m.Thread, Files: m.Files, Metadata: m.Metadata}
	if m.User != "U_OWNER" {
		ev.BotID = "B_" + m.User
	}
	if len(m.Files) > 0 {
		ev.Subtype = "file_share"
	}
	return ev
}

// shown lists the texts and files that a channel shows, in order.
func (s *slackSim) shown(channel string) []string {
	var out []string
	for _, m := range s.visible(channel) {
		line := m.Text
		for _, f := range m.Files {
			line = strings.TrimSpace(line + " [" + f.Name + "]")
		}
		out = append(out, line)
	}
	return out
}

func (s *slackSim) visible(channel string) []simMessage {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []simMessage
	for _, m := range s.messages {
		if m.Channel == channel && !m.Deleted {
			out = append(out, m)
		}
	}
	return out
}

func (s *slackSim) requests(method string) []simCall {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []simCall
	for _, call := range s.calls {
		if call.Method == method {
			out = append(out, call)
		}
	}
	return out
}

// outboundFixture is a bridge between a local Gian and the slackSim. It can be
// stopped and started again on the same data.
type outboundFixture struct {
	t       *testing.T
	sim     *slackSim
	clock   *testClock
	host    *testHostAdapter
	dir     string
	vault   im.KeyVault
	timeout time.Duration
	offline atomic.Bool
	owner   string // the owner's Slack token
	m       *Manager
	logs    lockedBuffer
	sent    int
	ends    int
}

type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func newOutboundFixture(t *testing.T) *outboundFixture {
	t.Helper()
	clock := newTestClock()
	return &outboundFixture{
		t: t, clock: clock, sim: newSlackSim(t, clock.Now), dir: t.TempDir(), vault: newTestVault(t), timeout: 10 * time.Second,
		host: newTestHostAdapter(t, LocalBotInfo{ID: "one", DisplayName: "One"}, LocalBotInfo{ID: "two", DisplayName: "Two"}),
	}
}

// open loads the bridge without starting it.
func (f *outboundFixture) open() *Manager {
	f.t.Helper()
	m, err := NewManager(ManagerOptions{DataDir: f.dir, Host: f.host, KeyVault: f.vault, SlackAPIBaseURL: f.sim.srv.URL + "/api",
		Logger: slog.New(slog.NewTextHandler(&f.logs, nil))})
	if err != nil {
		f.t.Fatal(err)
	}
	f.clock.use(m)
	client := func(bot, user string) *SlackClient {
		return NewSlackClient(m.apiBaseURL, bot, "", user, &http.Client{Timeout: f.timeout, Transport: &http.Transport{DisableKeepAlives: true, DialContext: f.dial}})
	}
	m.cfg.Enabled = true
	m.cfg.OwnerSlackUserID = "U_OWNER"
	m.primary = client("", f.owner)
	for _, id := range []string{"one", "two"} {
		m.botAppsByBotID[id] = &botAppRuntime{
			cfg:    BotAppConfig{BotID: id, GianMemberID: "bot_" + id, SlackBotUserID: "U_" + id},
			client: client("xoxb-"+id, ""),
			status: liveConnStatus{state: ConnStateConnected},
		}
	}
	m.rebuildBotAppIndexesLocked()
	m.workspace.channels = map[string][]string{"C_A": {"bot_one", "bot_two"}, "C_B": {"bot_one", "bot_two"}}
	f.m = m
	f.t.Cleanup(func() { f.close(m) })
	return m
}

func (f *outboundFixture) dial(ctx context.Context, network, address string) (net.Conn, error) {
	if f.offline.Load() {
		return nil, errors.New("network is unreachable")
	}
	return (&net.Dialer{}).DialContext(ctx, network, address)
}

func (f *outboundFixture) close(m *Manager) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = m.Close(ctx)
}

// start opens the bridge and follows the local events, as a Host start does.
func (f *outboundFixture) start() {
	f.t.Helper()
	m := f.open()
	seq, err := f.host.client.LatestSeq(f.t.Context(), "local")
	if err != nil {
		f.t.Fatal(err)
	}
	run, cancel := context.WithCancel(context.Background())
	m.runCancel, m.running = cancel, true
	m.runWG.Add(1)
	go func() { defer m.runWG.Done(); m.runLocalIMLoop(run, seq) }()
}

func (f *outboundFixture) stop() { f.close(f.m) }

func (f *outboundFixture) restart() {
	f.stop()
	f.start()
}

// room makes a conversation that is linked to a Slack channel.
func (f *outboundFixture) room(channel string) string {
	f.t.Helper()
	conv := localRoom(f.t, f.m, strings.ToLower(channel), "one", "two")
	if err := f.m.store.SetChannelMap(conv.ID, channel); err != nil {
		f.t.Fatal(err)
	}
	return conv.ID
}

func (f *outboundFixture) bot(id string) c.Actor {
	return c.Actor{Kind: c.Bot, ID: "bot_" + id, HostID: "host-test"}
}

func (f *outboundFixture) say(conv, body string) c.Message {
	return f.send(c.SendMessageCmd{Actor: f.bot("one"), ConversationID: conv, Body: body})
}

func (f *outboundFixture) send(cmd c.SendMessageCmd) c.Message {
	f.t.Helper()
	if cmd.ClientMsgID == "" {
		f.sent++
		cmd.ClientMsgID = fmt.Sprintf("turn-reply-%d", f.sent)
	}
	msg, err := f.host.SendLocalMessageAt(context.Background(), cmd, f.clock.Now())
	if err != nil {
		f.t.Fatal(err)
	}
	return msg
}

func (f *outboundFixture) file(conv, name string) c.AttachmentRef {
	f.t.Helper()
	ref, err := f.host.client.UploadAttachment(context.Background(), conv, name, strings.NewReader("contents of "+name))
	if err != nil {
		f.t.Fatal(err)
	}
	return ref
}

// eventually waits without moving the clock.
func (f *outboundFixture) eventually(what string, ok func() bool) {
	f.t.Helper()
	f.await(what, ok, func() {})
}

// later waits and moves the clock from one planned attempt to the next.
func (f *outboundFixture) later(what string, ok func() bool) {
	f.t.Helper()
	f.await(what, ok, f.clock.step)
}

func (f *outboundFixture) await(what string, ok func() bool, step func()) {
	f.t.Helper()
	for end := time.Now().Add(8 * time.Second); time.Now().Before(end); time.Sleep(2 * time.Millisecond) {
		if ok() {
			return
		}
		step()
	}
	f.t.Fatalf("missing: %s\nC_A shows %q\nC_B shows %q\nlog:\n%s", what, f.sim.shown("C_A"), f.sim.shown("C_B"), f.logs.String())
}

func (f *outboundFixture) shows(channel string, want ...string) func() bool {
	return func() bool { return slices.Equal(f.sim.shown(channel), want) }
}

// settled waits until a later message has gone out too, so that nothing of the
// earlier ones is still on its way, and checks what the channel shows then.
func (f *outboundFixture) settled(conv, channel string, want ...string) {
	f.t.Helper()
	f.ends++
	last := fmt.Sprintf("the end %d", f.ends)
	f.say(conv, last)
	f.later("the end of "+channel, func() bool { return slices.Contains(f.sim.shown(channel), last) })
	got := slices.DeleteFunc(f.sim.shown(channel), func(text string) bool { return strings.HasPrefix(text, "the end ") })
	if !slices.Equal(got, want) {
		f.t.Fatalf("%s shows %q, want %q\nlog:\n%s", channel, got, want, f.logs.String())
	}
}

// failFirst lets the first n requests of a method fail, after skipping some.
func failFirst(method string, skip, n int, trouble simTrouble) func(simCall) simTrouble {
	var mu sync.Mutex
	seen := 0
	return func(call simCall) simTrouble {
		if call.Method != method {
			return simTrouble{}
		}
		mu.Lock()
		defer mu.Unlock()
		seen++
		if seen <= skip || seen > skip+n {
			return simTrouble{}
		}
		return trouble
	}
}
