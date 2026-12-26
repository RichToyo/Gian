package slackbridge

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	c "github.com/RichToyo/Gian-IM/pkg/contract"
)

func (f *outboundFixture) waiting() []outboundEvent {
	f.t.Helper()
	rows, err := f.m.store.db.Query(`SELECT ` + outboundColumns + ` FROM outbound_events ORDER BY seq`)
	if err != nil {
		f.t.Fatal(err)
	}
	defer rows.Close()
	var out []outboundEvent
	for rows.Next() {
		e, _, err := scanOutbound(rows)
		if err != nil {
			f.t.Fatal(err)
		}
		out = append(out, e)
	}
	return out
}

func (f *outboundFixture) idle() bool { return len(f.waiting()) == 0 }

func (f *outboundFixture) localMessages(conv string) []c.Message {
	f.t.Helper()
	msgs, err := f.host.client.ListMessages(f.t.Context(), conv, "")
	if err != nil {
		f.t.Fatal(err)
	}
	return msgs
}

func alwaysFail(method string, trouble simTrouble) func(simCall) simTrouble {
	return failFirst(method, 0, 1<<30, trouble)
}

func TestRetryAfterIsRespected(t *testing.T) {
	f := newOutboundFixture(t)
	f.start()
	conv := f.room("C_A")
	f.sim.fail(failFirst("chat.postMessage", 0, 2, simTrouble{Status: http.StatusTooManyRequests, RetryAfter: "47"}))
	start := f.clock.Now()
	f.say(conv, "patience")
	f.later("the message", f.shows("C_A", "patience"))
	if took := f.clock.Now().Sub(start).Round(time.Second); took != 94*time.Second {
		t.Fatalf("two limited requests delayed the message by %s", took)
	}
}

func TestRefusedMessageIsReportedOnce(t *testing.T) {
	for _, code := range []string{"is_archived", "not_in_channel", "invalid_auth", "msg_too_long", "restricted_action"} {
		t.Run(code, func(t *testing.T) {
			f := newOutboundFixture(t)
			f.start()
			conv := f.room("C_A")
			f.sim.fail(func(call simCall) simTrouble {
				if call.Method == "chat.postMessage" && strings.Contains(call.Text, "secret") {
					return simTrouble{Code: code}
				}
				return simTrouble{}
			})
			f.say(conv, "a secret message")
			f.say(conv, "the next one")
			f.eventually("the next message", f.shows("C_A", "the next one"))
			f.eventually("an empty queue", f.idle)
			if waits := f.clock.recordedWaits(); len(waits) != 0 {
				t.Fatalf("a refused message was planned again: %v", waits)
			}
			if got := f.m.Status(t.Context()).UndeliveredReplies; len(got) != 1 || got[0].GianConvID != conv || got[0].Name != "c_a" || got[0].Count != 1 {
				t.Fatalf("the status doesn't name the lost message: %+v", got)
			}
			if log := f.logs.String(); !strings.Contains(log, "did not reach Slack") || !strings.Contains(log, "level=ERROR") || strings.Contains(log, "secret") {
				t.Fatalf("log:\n%s", log)
			}
			f.stop()
			f.open()
			if len(f.m.Status(t.Context()).UndeliveredReplies) != 1 {
				t.Fatal("a restart hides the lost message")
			}
			f.clock.advance(25 * time.Hour)
			if got := f.m.Status(t.Context()); len(got.UndeliveredReplies) != 0 || got.SyncErrorCode != "" {
				t.Fatalf("status after a day: %+v, %q", got.UndeliveredReplies, got.SyncErrorCode)
			}
		})
	}
}

func TestSyncRequestClearsTheReport(t *testing.T) {
	f := newOutboundFixture(t)
	m := f.open()
	m.running = true
	m.noteUndelivered(f.room("C_A"), reasonArchived, ErrCodeChannelNotFound)
	mux := http.NewServeMux()
	m.RegisterRoutes(mux)
	res := httptest.NewRecorder()
	mux.ServeHTTP(res, httptest.NewRequest(http.MethodPost, "/api/slack-bridge/sync", nil))
	if got := m.Status(t.Context()); res.Code != http.StatusAccepted || len(got.UndeliveredReplies) != 0 || got.SyncErrorCode != "" {
		t.Fatalf("sync: %d, report %+v %q", res.Code, got.UndeliveredReplies, got.SyncErrorCode)
	}
}

func TestRetriesEnd(t *testing.T) {
	for name, tc := range map[string]struct {
		trouble  simTrouble
		requests int
		atMost   time.Duration
	}{
		"rate limited":          {simTrouble{Status: http.StatusTooManyRequests}, outboundMaxAttempts, 2 * time.Hour},
		"rate limited for long": {simTrouble{Status: http.StatusTooManyRequests, RetryAfter: "20000"}, 6, 28 * time.Hour},
		"server error":          {simTrouble{Status: http.StatusServiceUnavailable}, outboundMaxAttempts, 2 * time.Hour},
	} {
		t.Run(name, func(t *testing.T) {
			f := newOutboundFixture(t)
			f.start()
			conv := f.room("C_A")
			start := f.clock.Now()
			f.sim.fail(alwaysFail("chat.postMessage", tc.trouble))
			f.say(conv, "lost")
			f.later("an empty queue", func() bool { return len(f.sim.requests("chat.postMessage")) > 0 && f.idle() })
			if got := len(f.sim.requests("chat.postMessage")); got != tc.requests {
				t.Fatalf("%d requests, want %d", got, tc.requests)
			}
			if took := f.clock.Now().Sub(start); took > tc.atMost {
				t.Fatalf("gave up after %s", took)
			}
			if len(f.m.Status(t.Context()).UndeliveredReplies) != 1 {
				t.Fatal("the status doesn't show the lost message")
			}
			f.sim.fail(nil)
			f.settled(conv, "C_A")
		})
	}
}

// Without a network, the attempts don't run out, and the reconnection ends the wait.
func TestOfflineMessagesWaitForTheConnection(t *testing.T) {
	f := newOutboundFixture(t)
	f.start()
	conv, other := f.room("C_A"), f.room("C_B")
	f.offline.Store(true)
	f.say(conv, "offline")
	f.say(other, "offline too")
	f.later("many tries", func() bool {
		w := f.waiting()
		return len(w) == 2 && w[0].Tries > outboundMaxAttempts && w[1].Tries > outboundMaxAttempts
	})
	f.eventually("both lanes asleep", func() bool { return f.clock.sleeping() == 2 })
	if e := f.waiting()[0]; e.Attempts != 0 || e.WaitingFor != "offline" || e.State.Unclear {
		t.Fatalf("offline event: %+v", e)
	}
	f.offline.Store(false)
	f.m.retryOffline()
	f.eventually("both messages", func() bool { return f.shows("C_A", "offline")() && f.shows("C_B", "offline too")() })
	if len(f.sim.requests("conversations.history")) != 0 {
		t.Fatal("looked for a message that never left")
	}
}

// The same with a running bridge: the clock stands still, only the connection returns.
func TestReconnectionSendsWaitingMessages(t *testing.T) {
	ctx := t.Context()
	host := newTestHostAdapter(t, LocalBotInfo{ID: "alpha", DisplayName: "Alpha"})
	slack := newMockSlackServer(t)
	var offline atomic.Bool
	dialer := &net.Dialer{}
	m, err := NewManager(ManagerOptions{DataDir: t.TempDir(), Host: host, KeyVault: newTestVault(t), SlackAPIBaseURL: slack.srv.URL + "/api",
		Logger: slog.New(slog.DiscardHandler),
		HTTPClient: &http.Client{Transport: &http.Transport{DisableKeepAlives: true, DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
			if offline.Load() {
				return nil, errors.New("network is unreachable")
			}
			return dialer.DialContext(ctx, network, address)
		}}}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = m.Close(context.Background()) })
	clock := newTestClock()
	clock.use(m)
	m.Start(ctx)
	owner, on, botToken, appToken := "U_OWNER", true, "xoxb-alpha", "xapp-alpha"
	if _, err := m.UpdateConfig(ctx, ConfigUpdateRequest{OwnerSlackUserID: &owner, Enabled: &on}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := m.UpsertBot(ctx, "alpha", BotUpsertRequest{BotToken: &botToken, AppToken: &appToken, Verify: true}); err != nil {
		t.Fatal(err)
	}
	conv, err := host.OpenLocalDM(ctx, "alpha")
	if err != nil {
		t.Fatal(err)
	}
	say := func(body string) {
		if _, err := host.client.SendMessage(ctx, c.SendMessageCmd{ClientMsgID: body, Actor: c.Actor{Kind: c.Bot, ID: "bot_alpha", HostID: "host-test"}, ConversationID: conv.ID, Body: body}); err != nil {
			t.Fatal(err)
		}
	}
	wait := func(what string, ok func() bool) {
		t.Helper()
		for end := time.Now().Add(15 * time.Second); !ok(); time.Sleep(5 * time.Millisecond) {
			if time.Now().After(end) {
				t.Fatalf("missing: %s", what)
			}
		}
	}
	posted := func(body string) func() bool {
		return func() bool {
			return slices.ContainsFunc(slack.snapshotCalls(), func(call mockSlackCall) bool {
				return call.Method == "chat.postMessage" && call.Payload["text"] == body
			})
		}
	}
	connected := func() bool {
		slack.mu.Lock()
		defer slack.mu.Unlock()
		return len(slack.wsConns) > 0
	}
	wait("a connection", connected)
	say("before")
	wait("the first message", posted("before"))
	offline.Store(true)
	slack.mu.Lock()
	for _, conn := range slack.wsConns {
		_ = conn.Close()
	}
	slack.mu.Unlock()
	say("while offline")
	wait("the waiting message", func() bool {
		e, ok, err := m.store.NextOutbound(conv.ID)
		return err == nil && ok && e.WaitingFor == "offline" && clock.sleeping() == 1
	})
	offline.Store(false)
	wait("the message after the reconnection", posted("while offline"))
}

// Which apps are in a channel is only known after the first look at the workspace.
func TestMessageWaitsForTheChannelsApps(t *testing.T) {
	f := newOutboundFixture(t)
	f.start()
	conv := f.room("C_A")
	apps := func(synced bool, members ...string) {
		f.m.workspace.Lock()
		defer f.m.workspace.Unlock()
		f.m.workspace.synced, f.m.workspace.channels = synced, map[string][]string{"C_A": members}
	}
	apps(false)
	f.send(c.SendMessageCmd{Actor: f.host.owner, ConversationID: conv, Body: "early"})
	f.eventually("a waiting message", func() bool { return f.clock.sleeping() == 1 })
	apps(true, "bot_one")
	f.later("the message", f.shows("C_A", "early"))
	apps(true)
	f.send(c.SendMessageCmd{Actor: f.host.owner, ConversationID: conv, Body: "nobody can post this"})
	f.eventually("the refusal", func() bool { return strings.Contains(f.logs.String(), "did not reach Slack") })
}

func TestUnreadableHistoryAllowsOneMoreAttempt(t *testing.T) {
	f := newOutboundFixture(t)
	f.start()
	conv := f.room("C_A")
	posts := alwaysFail("chat.postMessage", simTrouble{Status: http.StatusBadGateway})
	f.sim.fail(func(call simCall) simTrouble {
		if call.Method == "conversations.history" {
			return simTrouble{Code: "missing_scope"}
		}
		return posts(call)
	})
	f.say(conv, "unclear")
	f.later("an empty queue", func() bool { return len(f.sim.requests("chat.postMessage")) > 0 && f.idle() })
	if got := len(f.sim.requests("chat.postMessage")); got != 2 {
		t.Fatalf("%d requests, want 2", got)
	}
	if !strings.Contains(f.logs.String(), "did not reach Slack") {
		t.Fatal("the log doesn't show the lost message")
	}
}

func TestLookupFailureDoesNotSendAgain(t *testing.T) {
	f := newOutboundFixture(t)
	f.start()
	conv := f.room("C_A")
	posts := failFirst("chat.postMessage", 0, 1, simTrouble{Drop: true, Applied: true})
	lookups := failFirst("conversations.history", 0, 3, simTrouble{Status: http.StatusServiceUnavailable})
	f.sim.fail(func(call simCall) simTrouble {
		if call.Method == "conversations.history" {
			return lookups(call)
		}
		return posts(call)
	})
	f.say(conv, "unclear")
	f.later("an empty queue", func() bool { return len(f.sim.requests("conversations.history")) == 4 && f.idle() })
	if got := len(f.sim.requests("chat.postMessage")); got != 1 {
		t.Fatalf("%d requests, want 1", got)
	}
}

// Two equal texts: the first one in the channel must not pass for the second.
func TestEqualTextsAreToldApart(t *testing.T) {
	for _, owner := range []string{"", "xoxp-owner"} {
		f := newOutboundFixture(t)
		f.owner = owner
		f.start()
		conv := f.room("C_A")
		actor := f.bot("one")
		if owner != "" {
			actor = f.host.owner
		}
		f.sim.fail(failFirst("chat.postMessage", 1, 1, simTrouble{Drop: true}))
		f.send(c.SendMessageCmd{Actor: actor, ConversationID: conv, Body: "ok"})
		f.send(c.SendMessageCmd{Actor: actor, ConversationID: conv, Body: "ok"})
		f.settled(conv, "C_A", "ok", "ok")
	}
}

// The owner wrote the same words in Slack shortly before.
func TestEqualTextFromSlackIsNotOurs(t *testing.T) {
	f := newOutboundFixture(t)
	f.owner = "xoxp-owner"
	f.start()
	conv := f.room("C_A")
	earlier := f.sim.write("C_A", "U_OWNER", "ok")
	f.m.HandleSlackEvent(t.Context(), earlier.event())
	if got := f.localMessages(conv); len(got) != 1 {
		t.Fatalf("%d messages after the import", len(got))
	}
	f.clock.advance(time.Minute)
	f.sim.fail(failFirst("chat.postMessage", 0, 1, simTrouble{Status: http.StatusBadGateway}))
	f.send(c.SendMessageCmd{Actor: f.host.owner, ConversationID: conv, Body: "ok"})
	f.settled(conv, "C_A", "ok", "ok")
}

// News from Slack ends a wait, but not the one that a rate limit asked for.
func TestRateLimitOutlastsSlackEvents(t *testing.T) {
	f := newOutboundFixture(t)
	f.start()
	conv := f.room("C_A")
	f.sim.fail(failFirst("chat.postMessage", 0, 1, simTrouble{Status: http.StatusTooManyRequests, RetryAfter: "60"}))
	f.say(conv, "patience")
	f.eventually("the rate limit", func() bool { w := f.waiting(); return len(w) == 1 && w[0].WaitingFor == "rate_limited" })
	before := f.waiting()[0].NextTry
	f.m.retryConversation(conv)
	if got := f.waiting()[0].NextTry; !got.Equal(before) {
		t.Fatalf("the wait ends at %v instead of %v", got, before)
	}
	f.settled(conv, "C_A", "patience")
}

// Slack's own event for the message can arrive before the next attempt.
func TestSlackEventSettlesAnUnclearMessage(t *testing.T) {
	for name, tc := range map[string]struct {
		body  string
		files []string
		want  []string
	}{
		"text":           {"hello", nil, []string{"hello"}},
		"text and files": {"hello", []string{"a"}, []string{"hello [a]"}},
		"files only":     {"", []string{"a", "b"}, []string{"[a]", "[b]"}},
	} {
		t.Run(name, func(t *testing.T) {
			f := newOutboundFixture(t)
			f.start()
			conv := f.room("C_A")
			method := "chat.postMessage"
			if len(tc.files) > 0 {
				method = "files.completeUploadExternal"
			}
			f.sim.fail(failFirst(method, 0, 1, simTrouble{Status: http.StatusBadGateway, Applied: true}))
			var refs []c.AttachmentRef
			for _, file := range tc.files {
				refs = append(refs, f.file(conv, file))
			}
			msg := f.send(c.SendMessageCmd{Actor: f.bot("one"), ConversationID: conv, Body: tc.body, Attachments: refs})
			f.eventually("the unclear result", func() bool { return f.clock.sleeping() == 1 })
			shown := f.sim.visible("C_A")[0]
			f.m.HandleSlackEvent(t.Context(), shown.event())
			f.eventually("an empty queue, without waiting", f.idle)
			f.m.HandleSlackEvent(t.Context(), shown.event())
			if got := f.localMessages(conv); len(got) != 1 {
				t.Fatalf("the bridge imported its own message: %d messages", len(got))
			}
			if got := len(f.sim.requests("conversations.history")); got != 0 {
				t.Fatalf("%d lookups for a settled message", got)
			}
			mapping, ok, err := f.m.store.GetMessageByGianID(msg.ID)
			if err != nil || !ok || mapping.SlackTS != shown.TS {
				t.Fatalf("mapping %+v, want %s (%v)", mapping, shown.TS, err)
			}
			f.settled(conv, "C_A", tc.want...)
		})
	}
}

// Somebody else's message isn't mistaken for the unclear one.
func TestForeignEventStaysForeign(t *testing.T) {
	f := newOutboundFixture(t)
	f.start()
	conv := f.room("C_A")
	f.sim.fail(failFirst("chat.postMessage", 0, 1, simTrouble{Status: http.StatusBadGateway}))
	f.say(conv, "hello")
	f.eventually("the unclear result", func() bool { return f.clock.sleeping() == 1 })
	f.m.HandleSlackEvent(t.Context(), SlackEvent{Type: "message", Channel: "C_A", ChannelType: "channel", User: "U_OTHER", Text: "hello", TS: "1700000000.000001"})
	if got := f.localMessages(conv); len(got) != 2 {
		t.Fatalf("%d messages, want the colleague's too", len(got))
	}
	f.settled(conv, "C_A", "hello")
}

func TestDeletedWhileUnclear(t *testing.T) {
	for name, applied := range map[string]bool{"posted": true, "not posted": false} {
		t.Run(name, func(t *testing.T) {
			f := newOutboundFixture(t)
			f.start()
			conv := f.room("C_A")
			f.sim.fail(failFirst("chat.postMessage", 0, 1, simTrouble{Status: http.StatusBadGateway, Applied: applied}))
			msg := f.say(conv, "a mistake")
			f.eventually("the unclear result", func() bool { return f.clock.sleeping() == 1 })
			if err := f.host.client.DeleteMessage(t.Context(), c.DeleteMessageCmd{OpID: "delete", Actor: f.bot("one"), ConversationID: conv, MessageID: msg.ID}); err != nil {
				t.Fatal(err)
			}
			f.settled(conv, "C_A")
			if got := len(f.sim.requests("chat.postMessage")); got != 2 {
				t.Fatalf("%d posts, want the unclear one and the last one", got)
			}
		})
	}
}

func TestEditedWhileUnclear(t *testing.T) {
	f := newOutboundFixture(t)
	f.start()
	conv := f.room("C_A")
	f.sim.fail(failFirst("chat.postMessage", 0, 1, simTrouble{Status: http.StatusBadGateway, Applied: true}))
	msg := f.say(conv, "draft")
	f.eventually("the unclear result", func() bool { return f.clock.sleeping() == 1 })
	if err := f.host.client.EditMessage(t.Context(), c.EditMessageCmd{OpID: "edit", Actor: f.bot("one"), ConversationID: conv, MessageID: msg.ID, Body: "final"}); err != nil {
		t.Fatal(err)
	}
	f.settled(conv, "C_A", "final")
}

// legacy turns the bridge's data into what an earlier version leaves behind.
func (f *outboundFixture) legacy(position int64) {
	f.t.Helper()
	for _, statement := range []string{"DROP TABLE outbound_events", "DELETE FROM sync_state WHERE key LIKE 'outbound_%'"} {
		if _, err := f.m.store.db.Exec(statement); err != nil {
			f.t.Fatal(err)
		}
	}
	if err := f.m.store.SetLastEventSeq(position); err != nil {
		f.t.Fatal(err)
	}
}

func TestFirstStartPostsNothingFromThePast(t *testing.T) {
	f := newOutboundFixture(t)
	f.open()
	conv := f.room("C_A")
	position, err := f.host.client.LatestSeq(t.Context(), "local")
	if err != nil {
		t.Fatal(err)
	}
	old := f.say(conv, "lost by the earlier version")
	f.say(conv, "written while the earlier version was off")
	f.legacy(position)
	f.stop()

	f.start()
	f.settled(conv, "C_A")
	f.restart()
	f.settled(conv, "C_A")
	if got := len(f.sim.requests("chat.postMessage")); got != 2 {
		t.Fatalf("%d posts", got)
	}
	// A change of an old message doesn't bring it back either.
	if err := f.host.client.EditMessage(t.Context(), c.EditMessageCmd{OpID: "edit", Actor: f.bot("one"), ConversationID: conv, MessageID: old.ID, Body: "edited"}); err != nil {
		t.Fatal(err)
	}
	f.settled(conv, "C_A")
}

// An earlier version ignores the new table: it goes on from the last position
// and leaves the waiting events where they are.
func TestReturnFromAnEarlierVersionRepeatsNothing(t *testing.T) {
	f := newOutboundFixture(t)
	f.start()
	conv := f.room("C_A")
	f.sim.fail(failFirst("chat.postMessage", 0, 1, simTrouble{Status: http.StatusBadGateway, Applied: true}))
	f.say(conv, "unclear")
	f.say(conv, "waiting")
	f.eventually("both events stored", func() bool { return f.clock.sleeping() == 1 && len(f.waiting()) == 2 })
	f.stop()

	f.open()
	during := f.say(conv, "sent by the earlier version")
	if err := f.m.mirrorGianMessage(t.Context(), during, false); err != nil {
		t.Fatal(err)
	}
	latest, err := f.host.client.LatestSeq(t.Context(), "local")
	if err != nil {
		t.Fatal(err)
	}
	if err := f.m.store.SetLastEventSeq(latest); err != nil {
		t.Fatal(err)
	}
	f.stop()

	f.start()
	f.settled(conv, "C_A", "unclear", "sent by the earlier version", "waiting")
}

func TestOldMessagesStayOutAfterALongPause(t *testing.T) {
	f := newOutboundFixture(t)
	f.start()
	conv := f.room("C_A")
	f.say(conv, "first")
	f.eventually("the first message", f.shows("C_A", "first"))
	f.eventually("an empty queue", f.idle)
	f.stop()
	f.say(conv, "days ago")
	f.clock.advance(25 * time.Hour)
	f.start()
	f.settled(conv, "C_A", "first")
	if !strings.Contains(f.logs.String(), "left older messages out") {
		t.Fatal("the log doesn't mention the older message")
	}
}

func TestStoredEventsHoldNoText(t *testing.T) {
	f := newOutboundFixture(t)
	f.start()
	conv := f.room("C_A")
	f.sim.fail(alwaysFail("chat.postMessage", simTrouble{Drop: true}))
	f.say(conv, "a confidential sentence")
	f.eventually("a waiting event", func() bool { return f.clock.sleeping() == 1 })
	var row string
	if err := f.m.store.db.QueryRow(`SELECT payload || send_state FROM outbound_events`).Scan(&row); err != nil {
		t.Fatal(err)
	}
	if row == "" || strings.Contains(row, "confidential") || strings.Contains(f.logs.String(), "confidential") {
		t.Fatalf("stored: %s\nlog: %s", row, f.logs.String())
	}
}

func TestUnavailableQueueIsReadAgain(t *testing.T) {
	f := newOutboundFixture(t)
	f.start()
	conv := f.room("C_A")
	f.eventually("the room", func() bool { return f.m.currentOutbound() != nil })
	if _, err := f.m.store.db.Exec("ALTER TABLE outbound_events RENAME TO hidden"); err != nil {
		t.Fatal(err)
	}
	before, err := f.m.store.GetLastEventSeq()
	if err != nil {
		t.Fatal(err)
	}
	f.say(conv, "not storable yet")
	f.eventually("the failure", func() bool { return strings.Contains(f.logs.String(), "events interrupted") })
	if seq, err := f.m.store.GetLastEventSeq(); err != nil || seq != before {
		t.Fatalf("the position moved from %d to %d (%v)", before, seq, err)
	}
	if _, err := f.m.store.db.Exec("ALTER TABLE hidden RENAME TO outbound_events"); err != nil {
		t.Fatal(err)
	}
	f.later("the message", f.shows("C_A", "not storable yet"))
}

func TestJudgeDelivery(t *testing.T) {
	request := func(status int, sent bool) error { return &SlackRequestError{Status: status, Sent: sent} }
	for _, tc := range []struct {
		err  error
		want verdictKind
	}{
		{request(429, true), verdictLimited},
		{&SlackAPIError{Code: "ratelimited"}, verdictLimited},
		{&SlackAPIError{Code: "rate_limited"}, verdictLimited},
		{request(0, false), verdictOffline},
		{request(0, true), verdictUnclear},
		{request(200, true), verdictUnclear},
		{request(500, true), verdictUnclear},
		{request(408, true), verdictUnclear},
		{&SlackAPIError{Code: "internal_error"}, verdictUnclear},
		{&SlackAPIError{Code: "fatal_error"}, verdictUnclear},
		{notShown(request(500, true)), verdictNotSent},
		{notShown(request(0, false)), verdictOffline},
		{notShown(request(429, true)), verdictLimited},
		{&SlackAPIError{Code: "request_timeout"}, verdictNotSent},
		{request(403, true), verdictRefused},
		{&SlackAPIError{Code: "is_archived"}, verdictRefused},
		{&SlackAPIError{Code: "not_in_channel"}, verdictRefused},
		{&SlackAPIError{Code: "invalid_auth"}, verdictRefused},
		{&SlackAPIError{Code: "msg_too_long"}, verdictRefused},
		{&attachmentError{errors.New("too large")}, verdictRefused},
		{errUnconfirmed, verdictRefused},
		{errWaitingForShare, verdictNotReady},
		{errors.New("database is locked"), verdictNotReady},
	} {
		if got := judgeDelivery(tc.err).kind; got != tc.want {
			t.Errorf("%T %v: %s, want %s", tc.err, tc.err, got, tc.want)
		}
	}
	now := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	last := outboundEvent{At: now, Attempts: outboundMaxAttempts - 1}
	if !last.spent(verdict{kind: verdictLimited}, now) || last.spent(verdict{kind: verdictOffline}, now) || !last.spent(verdict{kind: verdictOffline}, now.Add(outboundMaxAge)) {
		t.Error("only the age ends the attempts while offline")
	}
	for value, want := range map[string]time.Duration{
		"": 0, "30": 30 * time.Second, "-4": 0, "soon": 0, "9999999": 24 * time.Hour,
		now.Add(time.Minute).Format(http.TimeFormat): time.Minute,
	} {
		if got := parseRetryAfter(value, now); got != want {
			t.Errorf("Retry-After %q: %s, want %s", value, got, want)
		}
	}
}

// Slack stores texts in its own spelling.
func TestTextFingerprint(t *testing.T) {
	same := [][]string{
		{"See https://example.test/a?b=1&c=2", "See <https://example.test/a?b=1&amp;c=2>"},
		{"See <https://example.test|the page>", "See the page", "See <https://example.test|the page>"},
		{"Write to a@example.test", "Write to <mailto:a@example.test|a@example.test>"},
		{"a < b & c", "a &lt; b &amp; c"},
		{"done 🎉", "done :tada:"},
		{"<@U_one> hello", "<@U_one|one> hello"},
	}
	for _, texts := range same {
		for _, text := range texts[1:] {
			if textFingerprint(text) != textFingerprint(texts[0]) {
				t.Errorf("%q and %q should be equal", texts[0], text)
			}
		}
	}
	prints := []string{textFingerprint("yes"), textFingerprint("no"), textFingerprint("yes 2"), textFingerprint("")}
	slices.Sort(prints)
	if len(slices.Compact(prints)) != 4 {
		t.Error("different texts have the same fingerprint")
	}
}
