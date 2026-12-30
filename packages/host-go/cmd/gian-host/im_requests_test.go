package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
)

// These are the tests of what only the way with the request store does. What both ways do is tested
// next to this, on either of them.

func newRequestHost(t *testing.T) *imHost {
	t.Helper()
	return startIMHost(t, false)
}

func (h *imHost) request(bot pa.Bot, m contract.Message) parequest.Request {
	h.Helper()
	r, err := parequest.New(h.db, parequest.Options{}).Find(context.Background(), bot.ID, m.ConversationID, m.ID)
	if err != nil {
		h.Fatal(err)
	}
	return r
}

func (h *imHost) becomes(bot pa.Bot, m contract.Message, state parequest.State, reason string) parequest.Request {
	h.Helper()
	var r parequest.Request
	h.eventually(fmt.Sprintf("the request to be %s %s", state, reason), func() bool {
		r, _ = parequest.New(h.db, parequest.Options{}).Find(context.Background(), bot.ID, m.ConversationID, m.ID)
		return r.State == state && r.Reason == reason
	})
	return r
}

// shown is what the web app knows about the request of a message.
func (h *imHost) shown(m contract.Message) im.RequestInfo {
	h.Helper()
	for _, r := range h.m45.IMV2.ListReceipts(m.ConversationID) {
		if r.MessageID == m.ID && r.Request != nil {
			return *r.Request
		}
	}
	return im.RequestInfo{}
}

// press uses the Retry of a message, with what the message shows.
func (h *imHost) press(shown im.RequestInfo) (status int, now im.RequestInfo) {
	h.Helper()
	mux := http.NewServeMux()
	h.m45.RegisterExtraRoutes(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest("POST", "/api/pa/requests/"+shown.ID+"/retry", strings.NewReader(fmt.Sprintf(`{"epoch":%d}`, shown.Epoch))))
	_ = json.Unmarshal(rec.Body.Bytes(), &now)
	return rec.Code, now
}

func (h *imHost) retried(m contract.Message) {
	h.Helper()
	h.eventually("Retry on the message", func() bool { return h.shown(m).Retry })
	if status, now := h.press(h.shown(m)); status != http.StatusOK || now.Epoch < 2 {
		h.Fatalf("Retry: %d %+v", status, now)
	}
}

func (h *imHost) bot(id string) contract.Actor {
	return contract.Actor{Kind: contract.Bot, ID: "bot_" + id, HostID: h.m45.IMV2.LocalHostID()}
}

func shortSteps(t *testing.T, sends, posts []time.Duration) {
	wasSends, wasPosts := parequest.SendRetries, parequest.PostRetries
	parequest.SendRetries, parequest.PostRetries = sends, posts
	t.Cleanup(func() { parequest.SendRetries, parequest.PostRetries = wasSends, wasPosts })
}

// An agent may need a minute to start. The mark doesn't wait for it.
func TestPickedUpWhileTheAgentStarts(t *testing.T) {
	h := newRequestHost(t)
	bot, conv := h.assistant("Ada")
	h.quit()
	asleep := filepath.Join(h.root, "agent", "asleep")
	if err := os.WriteFile(asleep, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	h.start()
	m := h.say(conv, "q-1", "")
	h.marked(m, "picked_up")
	h.becomes(bot, m, parequest.Queued, "")
	h.nothingMore("")
	if got := h.mark(m); got != "picked_up" {
		t.Fatalf("mark %q", got)
	}
	if err := os.Remove(asleep); err != nil {
		t.Fatal(err)
	}
	h.answered(conv, "", "answer q-1")
	h.marked(m, "done")
}

// An assistant whose agent hangs doesn't hold up the messages for others, not even in the same
// channel.
func TestHungAgentDelaysNobody(t *testing.T) {
	h := newRequestHost(t)
	ada, conv := h.assistant("Ada")
	ben, _ := h.assistant("Ben")
	hung := h.say(conv, "q-hang", "")
	h.agentGets("turn q-hang") // and it accepts nothing for now
	h.marked(hung, "working")
	behind := h.say(conv, "q-behind", "")
	h.marked(behind, "picked_up")
	work := h.channel("work", ada, ben)
	both, err := h.m45.IMV2.LocalClient().SendMessage(t.Context(), contract.SendMessageCmd{ClientMsgID: "both", Actor: h.m45.IMV2.LocalOwner(),
		ConversationID: work, Body: "q-both", Mentions: []contract.Actor{h.bot(ada.ID), h.bot(ben.ID)}})
	if err != nil {
		t.Fatal(err)
	}
	h.answered(work, "", "answer q-both")
	if r := h.request(ada, both); r.State != parequest.Received {
		t.Fatalf("the message for the hung assistant is %s", r.State)
	}
	if got := h.mark(hung) + h.mark(behind); got != "workingpicked_up" {
		t.Fatalf("marks %q", got)
	}
	h.release()
	h.answered(work, "", "answer q-both", "answer q-both")
	for _, m := range []contract.Message{hung, behind, both} {
		h.becomes(ada, m, parequest.Done, "")
	}
	if n := strings.Count(strings.Join(h.answers(conv, ""), " "), "q-behind"); n != 1 {
		t.Fatalf("answers: %q", h.answers(conv, ""))
	}
}

// The start decides by what the session manager recorded about the hand-over, not by what a second
// call would say. That is the table of the RFC, section 3.8.
func TestStartDecidesByTheDelivery(t *testing.T) {
	const cut, unknown = "I couldn't finish this because Gian was closed", "I can't tell whether"
	rows := []struct {
		name, delivery, turn, cause string
		handovers                   int
		state                       parequest.State
		reason, mark                string
		sent                        bool
		answer, notice              string
	}{
		{name: "none", state: parequest.Done, mark: "done", sent: true, answer: "own"},
		{name: "none-third", handovers: 3, state: parequest.Failed, reason: parequest.TooOften, mark: "failed", notice: "I couldn't answer this because Gian closed several times"},
		{name: "refused", delivery: "pre_dispatch_failed", state: parequest.Done, mark: "done", sent: true, answer: "own"},
		{name: "added", delivery: "steered", turn: "completed", state: parequest.Failed, reason: parequest.NoReply, mark: "failed", notice: "I read this while I was working on something else"},
		{name: "added-cut", delivery: "steered", turn: "running", state: parequest.Failed, reason: parequest.TurnFailed, mark: "failed", notice: cut},
		{name: "answered", delivery: "completed", turn: "completed", state: parequest.Done, mark: "done", answer: "turn"},
		{name: "cut", delivery: "running", turn: "running", state: parequest.Failed, reason: parequest.TurnFailed, mark: "failed", notice: cut},
		{name: "broken", delivery: "failed", turn: "failed", cause: "no such model", state: parequest.Failed, reason: parequest.TurnFailed, mark: "failed no such model", notice: "stopped with an error"},
		{name: "sending", delivery: "dispatching", turn: "running", state: parequest.Failed, reason: parequest.UnknownResult, mark: "failed", notice: unknown},
		{name: "unknown", delivery: "ambiguous", state: parequest.Failed, reason: parequest.UnknownResult, mark: "failed", notice: unknown},
		{name: "stopped", delivery: "stopped", state: parequest.Cancelled, mark: "failed"},
	}
	h := newRequestHost(t)
	bots, convs, msgs := map[string]pa.Bot{}, map[string]string{}, map[string]contract.Message{}
	for _, row := range rows {
		bots[row.name], convs[row.name] = h.assistant(row.name)
		if row.turn == "" {
			continue
		}
		// A turn that belongs to no conversation; the message is written into it below.
		if _, err := h.m45.PA.SendBotMessage(t.Context(), bots[row.name].ID, pa.BotMessageRequest{Text: "q-turn-" + row.name}); err != nil {
			t.Fatal(err)
		}
	}
	turns := func(status string) (n int) {
		_ = h.db.Reader().QueryRow(`SELECT COUNT(*) FROM turns WHERE status = ?`, status).Scan(&n)
		return n
	}
	h.eventually("the turns", func() bool { return turns("completed") == 6 })
	if err := h.m45.IMV2.StopEvents(t.Context()); err != nil {
		t.Fatal(err)
	}
	for _, row := range rows {
		m := h.say(convs[row.name], "q-"+row.name, "")
		msgs[row.name] = m
		now := time.Now().UTC().Format("2006-01-02T15:04:05.000000000Z07:00")
		id := "request-" + row.name
		h.exec(`INSERT INTO pa_requests (id, bot_id, conversation_id, message_id, message_key, sender, state, handovers, s2_delivery_id, created_at, active_since, updated_at)
			VALUES (?, ?, ?, ?, ?, 'owner', 'main_queued', ?, ?, ?, ?, ?)`, id, bots[row.name].ID, m.ConversationID, m.ID, m.ID, row.handovers, id+":main:1:1", now, now, now)
		if row.delivery == "" {
			continue
		}
		var turnID any
		if row.turn != "" {
			var turn string
			if err := h.db.Reader().QueryRow(`SELECT id FROM turns WHERE session_id = ?`, bots[row.name].SessionID).Scan(&turn); err != nil {
				t.Fatal(err)
			}
			h.exec(`UPDATE turns SET status = ?1, error_json = CASE WHEN ?2 <> '' THEN json_object('message', ?2) END WHERE id = ?3`, row.turn, row.cause, turn)
			turnID = turn
			if row.delivery != "steered" { // the message started the turn
				h.exec(`DELETE FROM tool_deliveries WHERE turn_id = ?`, turn)
			}
		}
		h.exec(`INSERT INTO tool_deliveries (id, session_id, turn_id, state) VALUES (?, ?, ?, ?)`, id+":main:1:1", bots[row.name].SessionID, turnID, row.delivery)
	}
	h.crash()
	before := h.got()
	h.start()
	for _, row := range rows {
		h.becomes(bots[row.name], msgs[row.name], row.state, row.reason)
	}
	h.nothingMoreThan(before, "turn q-none", "turn q-refused")
	for _, row := range rows {
		want := map[string][]string{"own": {"answer q-" + row.name}, "turn": {"answer q-turn-" + row.name}}[row.answer]
		if got := h.answers(convs[row.name], ""); !slices.Equal(got, want) {
			t.Errorf("%s: answers %q, want %q", row.name, got, want)
		}
		if got := h.mark(msgs[row.name]); !strings.HasPrefix(got, row.mark) {
			t.Errorf("%s: mark %q", row.name, got)
		}
		if got := h.notices(convs[row.name], ""); len(got) > 1 || !strings.Contains(strings.Join(got, ""), row.notice) || row.notice == "" && len(got) > 0 {
			t.Errorf("%s: notices %q, want %q", row.name, got, row.notice)
		}
		if got := h.shown(msgs[row.name]).Retry; got != (row.state == parequest.Failed) {
			t.Errorf("%s: Retry %v", row.name, got)
		}
	}
}

// nothingMoreThan expects these messages after what the agent had before, in any order.
func (h *imHost) nothingMoreThan(before string, more ...string) {
	h.Helper()
	lines := func() []string {
		out := strings.Split(strings.TrimSpace(strings.TrimPrefix(h.got(), before)), "\n")
		slices.Sort(out)
		return out
	}
	slices.Sort(more)
	h.eventually("the agent to get "+strings.Join(more, ", "), func() bool { return len(lines()) >= len(more) })
	time.Sleep(700 * time.Millisecond)
	if got := lines(); !slices.Equal(got, more) {
		h.Fatalf("the agent got %q, want %q", got, more)
	}
}

// The session's queue starts again by itself after a restart, but not what waited in it for too long
// or couldn't be started. Retry takes that out of the queue first, or the agent would get it twice.
func TestMessageThatTheQueueSetAside(t *testing.T) {
	for name, c := range map[string]struct {
		aside  func(h *imHost, m contract.Message)
		state  parequest.State
		reason string
		notice string
	}{
		"too old": {func(h *imHost, m contract.Message) {
			long := time.Now().Add(-61 * time.Minute).UTC()
			h.exec(`UPDATE queue_entries SET created_at = ?`, long.Format(time.DateTime))
			h.age(m, 61*time.Minute)
		}, parequest.Expired, parequest.TooOld, ""},
		"tried too often": {func(h *imHost, m contract.Message) {
			h.exec(`INSERT INTO queue_entry_holds (queue_id, session_id, reason) SELECT id, session_id, 'It could not be started.' FROM queue_entries`)
		}, parequest.Failed, parequest.NotDelivered, "I couldn't answer this because"},
	} {
		t.Run(name, func(t *testing.T) {
			h := newRequestHost(t)
			bot, conv := h.assistant("Ada")
			h.say(h.channel("work", bot), "q-hold", "")
			h.agentGets("turn q-hold")
			m := h.say(conv, "q-aside", "")
			h.eventually("the message to wait in the queue", func() bool { return h.state(m) == "accepted" })
			c.aside(h, m)
			h.crash()
			h.start()
			h.becomes(bot, m, c.state, c.reason)
			h.nothingMore("turn q-hold")
			if got := h.notices(conv, ""); !strings.Contains(strings.Join(got, ""), c.notice) || c.notice == "" && len(got) > 0 {
				t.Fatalf("notices %q", got)
			}
			h.retried(m)
			h.answered(conv, "", "answer q-aside")
			h.nothingMore("turn q-hold", "turn q-aside")
			queue, _, err := h.m2.Sessions.ListQueue(t.Context(), bot.SessionID)
			if err != nil || len(queue) != 0 {
				t.Fatalf("still in the queue: %+v %v", queue, err)
			}
		})
	}
}

// Nobody knows whether the agent took a message into its turn. That message fails, and the turn goes
// on and answers the others.
func TestUnconfirmedMessageFailsAlone(t *testing.T) {
	h := newRequestHost(t)
	bot, conv := h.assistant("Ada")
	first := h.say(conv, "q-hold", "")
	h.agentGets("turn q-hold")
	h.eventually("the turn to have it", func() bool { return h.state(first) == "accepted" })
	lost := h.say(conv, "q-lost", "")
	h.becomes(bot, lost, parequest.Failed, parequest.UnknownResult)
	h.noticed(conv, "", "I can't tell whether Claude Code got this message, so I didn't send it again. Press Retry if you still need an answer.")
	if r := h.request(bot, first); r.State != parequest.Running {
		t.Fatalf("the first message is %s", r.State)
	}
	h.release()
	h.eventually("the answer", func() bool { return len(h.answers(conv, "")) == 1 })
	h.becomes(bot, first, parequest.Done, "")
	h.nothingMore("turn q-hold", "steer q-lost")
	h.retried(lost)
	h.eventually("the other answer", func() bool { return len(h.answers(conv, "")) == 2 })
	h.becomes(bot, lost, parequest.Done, "")
}

// The assistant works on something that no message asked for. The owner's message is added, but the
// turn ends without a word to the owner.
func TestBackgroundTurnWithoutAWordToTheOwner(t *testing.T) {
	h := newRequestHost(t)
	bot, conv := h.assistant("Ada")
	if _, err := h.m45.PA.SendBotMessage(t.Context(), bot.ID, pa.BotMessageRequest{Text: "q-hold"}); err != nil {
		t.Fatal(err)
	}
	h.agentGets("turn q-hold")
	m := h.say(conv, "q-1", "")
	h.agentGets("turn q-hold", "steer q-1")
	h.eventually("the turn to have it", func() bool { return h.state(m) == "accepted" })
	h.eventually("the agent to be told how to answer", func() bool { return strings.Contains(h.told("q-1"), "Answer it with im_send") })
	h.release()
	h.becomes(bot, m, parequest.Failed, parequest.NoReply)
	h.noticed(conv, "", "I read this while I was working on something else and didn't answer it. Press Retry if you still need an answer.")
	h.retried(m)
	h.answered(conv, "", "answer q-1")
	if got := h.told("q-1"); !strings.Contains(got, "[The owner sent this again.") || strings.Contains(got, "im_send. The final text") {
		t.Fatalf("the agent was told: %q", got)
	}
}

// told is the text of the last message with these words, as the agent got it.
func (h *imHost) told(words string) (text string) {
	h.Helper()
	_ = h.db.Reader().QueryRow(`SELECT data FROM events WHERE type IN ('user_message', 'user.steer') AND instr(data, ?) ORDER BY rowid DESC LIMIT 1`, words).Scan(&text)
	return text
}

// The owner pauses the assistant while messages are on their way.
func TestPausedOnTheWay(t *testing.T) {
	h := newRequestHost(t)
	bot, conv := h.assistant("Ada")
	pause := func(on bool) {
		t.Helper()
		if _, err := h.m45.PA.SetBotPaused(t.Context(), bot.ID, on); err != nil {
			t.Fatal(err)
		}
	}
	h.say(conv, "q-hang", "")
	h.agentGets("turn q-hang")
	second := h.say(conv, "q-2", "")
	h.marked(second, "picked_up")
	pause(true)
	h.release()
	h.answered(conv, "", "answer q-hang")
	h.becomes(bot, second, parequest.Held, parequest.Paused)
	third := h.say(conv, "q-3", "")
	h.becomes(bot, third, parequest.Held, parequest.Paused)
	h.crash()
	h.start()
	h.nothingMore("turn q-hang")
	if got := h.mark(second) + h.mark(third); got != "picked_uppicked_up" {
		t.Fatalf("marks %q", got)
	}
	var kept int
	_ = h.db.Reader().QueryRow(`SELECT COUNT(*) FROM pa_events WHERE kind = 'bot.message' AND payload_json LIKE '%held%'`).Scan(&kept)
	if kept != 0 {
		t.Fatalf("the engine keeps %d messages as well", kept)
	}
	pause(false)
	h.becomes(bot, second, parequest.Done, "")
	h.becomes(bot, third, parequest.Done, "")
	h.nothingMore(strings.Split(h.got(), "\n")...)
	for _, q := range []string{"q-2", "q-3"} {
		if n := strings.Count(h.got(), q); n != 1 {
			t.Fatalf("the agent got %s %d times", q, n)
		}
	}
	if got := h.notices(conv, ""); len(got) != 0 {
		t.Fatalf("notices %q", got)
	}
}

// A message can wait in the session's queue when the assistant is paused. If Gian restarts then, it
// goes on after the pause.
func TestQueueGoesOnAfterAPause(t *testing.T) {
	h := newRequestHost(t)
	bot, conv := h.assistant("Ada")
	h.say(conv, "q-hold", "")
	h.agentGets("turn q-hold")
	work := h.channel("work", bot)
	m := h.say(work, "q-1", "")
	h.eventually("the message to wait in the queue", func() bool { return h.state(m) == "accepted" })
	if _, err := h.m45.PA.SetBotPaused(t.Context(), bot.ID, true); err != nil {
		t.Fatal(err)
	}
	h.crash()
	h.start()
	h.nothingMore("turn q-hold")
	if _, err := h.m45.PA.SetBotPaused(t.Context(), bot.ID, false); err != nil {
		t.Fatal(err)
	}
	h.answered(work, "", "answer q-1")
	h.nothingMore("turn q-hold", "turn q-1")
}

// Install one provider before any messages arrive. The send lane can still
// be reading it after a notice, so only replace the immutable snapshot.
func (h *imHost) hasQuota(windows ...session.OfficialQuotaWindow) func(...session.OfficialQuotaWindow) {
	var snapshot atomic.Value
	set := func(next ...session.OfficialQuotaWindow) { snapshot.Store(next) }
	set(windows...)
	h.m45.imFlow.(*imRequestFlow).quota = func(ctx context.Context) (session.OfficialQuotaSnapshot, error) {
		agents, err := h.db.Agents().List(ctx)
		windows := snapshot.Load().([]session.OfficialQuotaWindow)
		a := session.OfficialQuotaAccount{Status: "ready", Freshness: "fresh", Windows: windows}
		for _, agent := range agents {
			a.AgentIDs = append(a.AgentIDs, agent.ID)
		}
		return session.OfficialQuotaSnapshot{Accounts: []session.OfficialQuotaAccount{a}}, err
	}
	return set
}

func quotaWindow(id string, used float64, reset time.Time) session.OfficialQuotaWindow {
	w := session.OfficialQuotaWindow{ID: id, UsedRatio: &used}
	if !reset.IsZero() {
		at := reset.UnixMilli()
		w.ResetAt = &at
	}
	return w
}

// Without quota the owner is told once in a conversation, and everything is answered when there is
// quota again. Here that is before the reset, which the notice has to allow for.
func TestMessagesWaitForQuota(t *testing.T) {
	h := newRequestHost(t)
	bot, conv := h.assistant("Ada")
	reset := time.Now().Add(time.Hour)
	setQuota := h.hasQuota(quotaWindow("five_hour", 1, reset))
	first, second := h.say(conv, "q-1", ""), h.say(conv, "q-2", "")
	h.becomes(bot, first, parequest.Held, parequest.Quota)
	h.becomes(bot, second, parequest.Held, parequest.Quota)
	h.eventually("the notice", func() bool { return len(h.notices(conv, "")) > 0 })
	setQuota(quotaWindow("five_hour", 1, reset.Add(time.Minute))) // announced anew
	flow := h.m45.imFlow.(*imRequestFlow)
	if hold, err := flow.hold(t.Context(), bot.ID); err != nil || hold.Reason != parequest.Quota || time.Until(hold.Until) > time.Minute {
		t.Fatalf("it is only looked at again after %s, %v", time.Until(hold.Until), err)
	}
	flow.requests.Look(bot.ID)
	h.nothingMore("")
	want := "Claude Code is out of quota. I'll answer this when it has quota again, probably " + quotaTime(reset, time.Now()) + "."
	h.noticed(conv, "", want)
	setQuota(quotaWindow("five_hour", 0, reset))
	flow.requests.Look(bot.ID) // as it does every minute
	h.becomes(bot, first, parequest.Done, "")
	h.becomes(bot, second, parequest.Done, "")
	h.noticed(conv, "", want)
	if got := h.got(); strings.Count(got, "q-1") != 1 || strings.Count(got, "q-2") != 1 {
		t.Fatalf("the agent got %q", got)
	}
}

// A limit for other models holds nothing back.
func TestQuotaOfOtherModels(t *testing.T) {
	h := newRequestHost(t)
	_, conv := h.assistant("Ada")
	h.hasQuota(quotaWindow("five_hour", 0.2, time.Time{}), quotaWindow("seven_day_opus", 1, time.Now().Add(time.Hour)))
	h.say(conv, "q-1", "")
	h.answered(conv, "", "answer q-1")
}

func TestUsedUp(t *testing.T) {
	now := time.Now()
	soon, late, past := now.Add(time.Hour), now.Add(48*time.Hour), now.Add(-time.Minute)
	w, unknown := quotaWindow, session.OfficialQuotaWindow{ID: "five_hour", ResetAt: new(int64)}
	for _, tc := range []struct {
		name    string
		windows []session.OfficialQuotaWindow
		model   string
		change  func(*session.OfficialQuotaAccount)
		out     bool
		reset   time.Time
	}{
		{"nothing known", nil, "", nil, false, time.Time{}},
		{"some left", []session.OfficialQuotaWindow{w("five_hour", 0.99, soon), unknown}, "", nil, false, time.Time{}},
		{"used up", []session.OfficialQuotaWindow{w("five_hour", 1, soon), w("seven_day", 0.5, late)}, "", nil, true, soon},
		{"both used up", []session.OfficialQuotaWindow{w("seven_day", 1, late), w("five_hour", 1, soon)}, "", nil, true, late},
		{"reset is over", []session.OfficialQuotaWindow{w("five_hour", 1, past)}, "", nil, false, time.Time{}},
		{"reset unknown", []session.OfficialQuotaWindow{w("five_hour", 1, time.Time{})}, "", nil, true, time.Time{}},
		{"reset unknown, old reading", []session.OfficialQuotaWindow{w("five_hour", 1, time.Time{})}, "",
			func(a *session.OfficialQuotaAccount) { a.Status, a.Freshness = "stale", "stale" }, false, time.Time{}},
		{"old reading", []session.OfficialQuotaWindow{w("five_hour", 1, soon)}, "",
			func(a *session.OfficialQuotaAccount) { a.Status, a.Freshness = "stale", "stale" }, true, soon},
		{"no reading", []session.OfficialQuotaWindow{w("five_hour", 1, soon)}, "",
			func(a *session.OfficialQuotaAccount) { a.Status = "error" }, false, time.Time{}},

		{"Opus for Sonnet", []session.OfficialQuotaWindow{w("seven_day_opus", 1, soon)}, "claude-sonnet-4-5", nil, false, time.Time{}},
		{"Opus for Opus", []session.OfficialQuotaWindow{w("seven_day_opus", 1, soon)}, "claude-opus-4-5[1m]", nil, true, soon},
		{"Sonnet for Sonnet", []session.OfficialQuotaWindow{w("seven_day_sonnet", 1, soon)}, "sonnet", nil, true, soon},
		{"Opus for the default model", []session.OfficialQuotaWindow{w("seven_day_opus", 1, soon)}, "", nil, false, time.Time{}},
		{"Opus for a mix", []session.OfficialQuotaWindow{w("seven_day_opus", 1, soon)}, "opusplan", nil, false, time.Time{}},
		{"other apps and models", []session.OfficialQuotaWindow{w("seven_day_oauth_apps", 1, soon), w("model:0", 1, soon)}, "opus", nil, false, time.Time{}},
		{"no extra usage left", []session.OfficialQuotaWindow{w("five_hour", 0.1, soon), w("extra_usage", 1, time.Time{})}, "", nil, false, time.Time{}},
		{"extra usage left", []session.OfficialQuotaWindow{w("five_hour", 1, soon), w("extra_usage", 0.4, time.Time{})}, "", nil, false, time.Time{}},
		{"money left", []session.OfficialQuotaWindow{w("limit5h", 1, soon)}, "",
			func(a *session.OfficialQuotaAccount) { a.Balances = []session.OfficialQuotaBalance{{Total: "3.20"}} }, false, time.Time{}},
		{"no money left", []session.OfficialQuotaWindow{w("limit5h", 1, soon)}, "",
			func(a *session.OfficialQuotaAccount) { a.Balances = []session.OfficialQuotaBalance{{Total: "0.00"}} }, true, soon},

		{"Codex", []session.OfficialQuotaWindow{w("codex:primary", 1, soon), w("codex:secondary", 0.3, late)}, "", nil, true, soon},
		{"Codex with own limits for a model", []session.OfficialQuotaWindow{w("codex:primary", 1, soon), w("codex_other:primary", 0, soon)}, "", nil, false, time.Time{}},
		{"model groups without names", []session.OfficialQuotaWindow{w("9f2c", 1, soon), w("77ab", 0, soon)}, "", nil, false, time.Time{}},
	} {
		a := session.OfficialQuotaAccount{Status: "ready", Freshness: "fresh", Windows: tc.windows}
		if tc.change != nil {
			tc.change(&a)
		}
		if out, reset := usedUp(a, tc.model, now); out != tc.out || reset.UnixMilli() != tc.reset.UnixMilli() {
			t.Errorf("%s: %v until %v", tc.name, out, reset)
		}
	}
}

// The agent can't be started: Gian tries again by itself, and in the end says so.
func TestAgentThatDoesNotStart(t *testing.T) {
	h := newRequestHost(t)
	bot, conv := h.assistant("Ada")
	program := filepath.Join(h.root, "proxies", "cc-proxy")
	works, err := os.ReadFile(program)
	if err != nil {
		t.Fatal(err)
	}
	install := func(text string) {
		t.Helper()
		h.quit()
		if err := os.WriteFile(program, []byte(text), 0o755); err != nil {
			t.Fatal(err)
		}
		h.start()
	}

	shortSteps(t, []time.Duration{100 * time.Millisecond, time.Hour}, parequest.PostRetries)
	install("#!/bin/sh\nexit 1\n")
	m := h.say(conv, "q-1", "")
	h.becomes(bot, m, parequest.Queued, "")
	h.eventually("two attempts", func() bool { return h.request(bot, m).Attempts == 2 })
	if r := h.request(bot, m); r.State != parequest.Queued || h.mark(m) != "picked_up" || len(h.notices(conv, "")) != 0 {
		t.Fatalf("%+v %q %q", r, h.mark(m), h.notices(conv, ""))
	}
	h.exec(`UPDATE pa_requests SET next_attempt_at = created_at`) // the hour is over
	install(string(works))
	h.answered(conv, "", "answer q-1")
	h.nothingMore("turn q-1")

	shortSteps(t, nil, parequest.PostRetries)
	install("#!/bin/sh\nexit 1\n")
	m = h.say(conv, "q-2", "")
	h.becomes(bot, m, parequest.Failed, parequest.NotDelivered)
	h.marked(m, "failed")
	h.noticed(conv, "", "I couldn't answer this because Claude Code didn't start. Press Retry to try again.")
	install(string(works))
	h.retried(m)
	h.answered(conv, "", "answer q-1", "answer q-2")
	h.marked(m, "done")
}

// Retry is for messages that failed or expired, and for the run that the owner saw.
func TestRetryOverHTTP(t *testing.T) {
	h := newRequestHost(t)
	bot, conv := h.assistant("Ada")
	m := h.say(conv, "q-fails", "")
	h.becomes(bot, m, parequest.Failed, parequest.TurnFailed)
	h.noticed(conv, "", "I couldn't finish this because Claude Code stopped with an error. Press Retry to try again.")
	h.eventually("Retry on the message", func() bool { return h.shown(m).Retry })
	shown := h.shown(m)
	if want := (im.RequestInfo{ID: h.request(bot, m).ID, Epoch: 1, State: "failed", Reason: "turn_failed", Retry: true}); shown != want {
		t.Fatalf("shown %+v, want %+v", shown, want)
	}
	results := make(chan int, 2)
	for range 2 { // two clicks
		go func() { status, _ := h.press(shown); results <- status }()
	}
	if a, b := <-results, <-results; a+b != 200+409 {
		t.Fatalf("two clicks: %d and %d", a, b)
	}
	h.eventually("the second run to fail", func() bool { r := h.request(bot, m); return r.Epoch == 2 && r.State == parequest.Failed })
	h.nothingMore("turn q-fails", "turn q-fails")
	h.eventually("the second notice", func() bool { return len(h.notices(conv, "")) == 2 })

	done := h.say(conv, "q-1", "")
	h.becomes(bot, done, parequest.Done, "")
	h.eventually("the mark", func() bool { return h.shown(done).State == "done" })
	for _, c := range []struct {
		info im.RequestInfo
		want int
	}{{h.shown(done), 409}, {im.RequestInfo{ID: "nobody", Epoch: 1}, 404}, {im.RequestInfo{ID: shown.ID}, 400}, {shown, 409}} {
		if got, _ := h.press(c.info); got != c.want {
			t.Errorf("%+v: %d, want %d", c.info, got, c.want)
		}
	}
	h.nothingMore("turn q-fails", "turn q-fails", "turn q-1")

	// After a restart the button is still there.
	h.quit()
	h.start()
	h.eventually("Retry on the message", func() bool { return h.shown(m).Retry && h.shown(m).Epoch == 2 })
}

// Messages that were answered in one turn are tried again together, whichever has the button.
func TestRetryOfMessagesInOneTurn(t *testing.T) {
	h := newRequestHost(t)
	bot, conv := h.assistant("Ada")
	first := h.say(conv, "q-hold q-fails", "")
	h.agentGets("turn q-hold q-fails")
	h.eventually("the turn to have it", func() bool { return h.state(first) == "accepted" })
	second := h.say(conv, "q-2", "")
	h.agentGets("turn q-hold q-fails", "steer q-2")
	h.eventually("the turn to have both", func() bool { return h.request(bot, second).State == parequest.Running })
	h.release()
	got := []string{"turn q-hold q-fails", "steer q-2"}
	for run := 1; run <= 3; run++ {
		h.eventually("both to fail", func() bool {
			a, b := h.shown(first), h.shown(second)
			return a.Retry && b.Retry && a.Epoch == run && b.Epoch == run
		})
		h.nothingMore(got...)
		h.eventually("one notice for each run", func() bool { return len(h.notices(conv, "")) == run })
		if run < 3 {
			if status, _ := h.press(h.shown([]contract.Message{second, first}[run-1])); status != http.StatusOK {
				t.Fatalf("Retry: %d", status)
			}
			got = append(got, "turn q-hold q-fails q-2")
		}
	}
}

// A message for two assistants is two requests: one answers while the other hangs, and the mark of
// one says nothing about the other.
func TestMessageForTwoAssistants(t *testing.T) {
	h := newRequestHost(t)
	ada, adaDM := h.assistant("Ada")
	ben, _ := h.assistant("Ben")
	work := h.channel("work", ada, ben)
	h.say(adaDM, "q-hang", "")
	h.agentGets("turn q-hang")
	m, err := h.m45.IMV2.LocalClient().SendMessage(t.Context(), contract.SendMessageCmd{ClientMsgID: "both", Actor: h.m45.IMV2.LocalOwner(), ConversationID: work,
		Body: "q-both", Mentions: []contract.Actor{h.bot(ada.ID), h.bot(ben.ID)}})
	if err != nil {
		t.Fatal(err)
	}
	h.becomes(ben, m, parequest.Done, "")
	h.answered(work, "", "answer q-both")
	if r := h.request(ada, m); r.State != parequest.Received && r.State != parequest.Queued {
		t.Fatalf("Ada's is %s", r.State)
	}
	h.release()
	h.becomes(ada, m, parequest.Done, "")
	h.answered(work, "", "answer q-both", "answer q-both")
	h.nothingMore("turn q-hang", "turn q-both", "turn q-both")
}

// A deleted message isn't handed over, and its answer isn't posted.
func TestDeletedMessages(t *testing.T) {
	h := newRequestHost(t)
	bot, conv := h.assistant("Ada")
	remove := func(m contract.Message) {
		t.Helper()
		if err := h.m45.IMV2.LocalClient().DeleteMessage(t.Context(), contract.DeleteMessageCmd{OpID: "del-" + m.ID, Actor: m.Sender, ConversationID: m.ConversationID, MessageID: m.ID}); err != nil {
			t.Fatal(err)
		}
	}
	working := h.say(conv, "q-hold", "")
	h.agentGets("turn q-hold")
	h.eventually("the turn to have it", func() bool { return h.state(working) == "accepted" })
	queued := h.say(h.channel("work", bot), "q-queued", "")
	h.eventually("the message to wait in the queue", func() bool { return h.state(queued) == "accepted" })
	remove(queued)
	h.becomes(bot, queued, parequest.Cancelled, "")
	h.eventually("the queue to be empty", func() bool {
		queue, _, err := h.m2.Sessions.ListQueue(t.Context(), bot.SessionID)
		return err == nil && len(queue) == 0
	})
	remove(working)
	h.becomes(bot, working, parequest.Cancelled, "")
	h.release()
	next := h.say(conv, "q-next", "")
	h.becomes(bot, next, parequest.Done, "")
	h.nothingMore(strings.Split(h.got(), "\n")...)
	if got := h.got(); strings.Contains(got, "q-queued") {
		t.Fatalf("the agent got %q", got)
	}
}

// Whoever writes, and wherever: Slack, another assistant, the owner with a mention or in a thread.
func TestWhoIsAnswered(t *testing.T) {
	h := newRequestHost(t)
	ada, conv := h.assistant("Ada")
	ben, _ := h.assistant("Ben")
	work := h.channel("work", ada, ben)
	send := func(id, body, root string, from contract.Actor, mentions ...contract.Actor) contract.Message {
		t.Helper()
		m, err := h.m45.IMV2.LocalClient().SendMessage(t.Context(), contract.SendMessageCmd{ClientMsgID: id, Actor: from, ConversationID: work, Body: body, RootID: root, Mentions: mentions})
		if err != nil {
			t.Fatal(err)
		}
		return m
	}
	owner := h.m45.IMV2.LocalOwner()
	send("nobody", "q-nobody", "", owner)
	send("slk-history-1", "q-history", "", owner, h.bot(ada.ID))
	slack := send("slk-1", "q-slack", "", owner, h.bot(ada.ID))
	h.answered(work, "", "answer q-slack")
	peer := send("peer", "q-peer q-fails", slack.ID, h.bot(ben.ID), h.bot(ada.ID))
	h.becomes(ada, peer, parequest.Failed, parequest.TurnFailed)
	h.marked(peer, "failed")
	if got := h.notices(work, slack.ID); len(got) != 0 {
		t.Fatalf("another assistant got the notice %q", got)
	}
	inThread := send("thread", "q-thread", slack.ID, owner, h.bot(ben.ID))
	h.answered(work, slack.ID, "q-peer q-fails", "answer q-thread")
	h.becomes(ben, inThread, parequest.Done, "")
	h.say(conv, "q-dm", "")
	h.answered(conv, "", "answer q-dm")
	h.nothingMore("turn q-slack", "turn q-peer q-fails", "turn q-thread", "turn q-dm")
	var requests int
	_ = h.db.Reader().QueryRow(`SELECT COUNT(*) FROM pa_requests`).Scan(&requests)
	if requests != 4 {
		t.Fatalf("%d requests", requests)
	}
}

// An assistant that is deleted meanwhile leaves nothing behind.
func TestAssistantDeletedOnTheWay(t *testing.T) {
	h := newRequestHost(t)
	bot, conv := h.assistant("Ada")
	first := h.say(conv, "q-hang", "")
	h.agentGets("turn q-hang")
	second := h.say(conv, "q-2", "")
	h.marked(second, "picked_up")
	if err := h.m45.PA.DeleteBot(t.Context(), bot.ID); err != nil {
		t.Fatal(err)
	}
	h.release()
	h.eventually("both to be cancelled", func() bool {
		return h.request(bot, first).State == parequest.Cancelled && h.request(bot, second).State == parequest.Cancelled
	})
	h.nothingMore("turn q-hang")
	if a, n := h.answers(conv, ""), h.notices(conv, ""); len(a)+len(n) != 0 {
		t.Fatalf("answers %q, notices %q", a, n)
	}
	if strings.Contains(h.log.String(), "im requests:") {
		t.Fatalf("it is still looked after:\n%s", h.log)
	}
}

// A message that waited over a restart has two deliveries with one turn. Its answer isn't lost when
// the setting is off before it could be posted.
func TestHandedBackAfterWaiting(t *testing.T) {
	h := newRequestHost(t)
	bot, dm := h.assistant("Ada")
	h.say(h.channel("work", bot), "q-hold", "")
	h.agentGets("turn q-hold")
	m := h.say(dm, "q-waited", "")
	h.eventually("the queue to have it", func() bool { return h.state(m) == "accepted" })
	messenger := func(stmt string) {
		t.Helper()
		db := h.file("im-v2.db")
		defer db.Close()
		if _, err := db.Exec(stmt); err != nil {
			t.Fatal(err)
		}
	}
	messenger(`CREATE TRIGGER broken BEFORE INSERT ON messages WHEN instr(CAST(NEW.data AS TEXT), 'answer q-waited') BEGIN SELECT RAISE(ABORT, 'disk full'); END`)
	h.crash()
	h.start()
	h.becomes(bot, m, parequest.Posting, "")
	h.crash()
	messenger(`DROP TRIGGER broken`)
	h.disableRequests = true
	h.start()
	h.answered(dm, "", "answer q-waited")
}

// An absent row enables requests. Existing rows retain their strict boolean semantics.
func TestRequestPathSetting(t *testing.T) {
	h := newRequestHost(t)
	_, conv := h.assistant("Ada")
	for i, value := range []string{"", "false", "1", "true"} {
		if value != "" {
			h.exec(`INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)`, requestPathKey, value)
			h.quit()
			h.start()
		}
		enabled := value == "" || value == "true"
		settings := newRequestAPI(h).expect("GET", "/api/pa/settings", "", 200)
		if !strings.Contains(settings, fmt.Sprintf(`"requestPathEnabled":%t`, enabled)) {
			t.Fatalf("setting %q: %s", value, settings)
		}
		if on := h.onRequests(); on != enabled {
			t.Fatalf("setting %q: on %t", value, on)
		}
		var before, after int
		count := func(into *int) {
			t.Helper()
			if err := h.db.Reader().QueryRow(`SELECT COUNT(*) FROM pa_requests`).Scan(into); err != nil {
				t.Fatal(err)
			}
		}
		count(&before)
		q := fmt.Sprintf("q-%d", i)
		h.say(conv, q, "")
		h.eventually("the answer", func() bool { a := h.answers(conv, ""); return len(a) > 0 && a[len(a)-1] == "answer "+q })
		if count(&after); after-before != 0 && !enabled || after-before != 1 && enabled {
			t.Fatalf("setting %q: %d requests", value, after-before)
		}
	}
}

// The owner turns the setting on, off and on again. Every message is answered once, however far it
// was, and nothing that is over comes back.
func TestSwitchingTheWay(t *testing.T) {
	for name, c := range map[string]struct {
		on  bool // at first
		end func(*imHost)
	}{
		"on, crash": {true, (*imHost).crash}, "on, quit": {true, (*imHost).quit},
		"off, crash": {false, (*imHost).crash}, "off, quit": {false, (*imHost).quit},
	} {
		t.Run(name, func(t *testing.T) {
			h := newRequestHost(t)
			way := c.on
			next := func() {
				h.Helper()
				h.exec(`INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)`, requestPathKey, fmt.Sprint(way))
				c.end(h)
				h.start()
				if h.onRequests() != way {
					t.Fatalf("the messages take the other way than %v", way)
				}
			}
			next()
			answers := map[string][]string{}
			check := func(what string) {
				t.Helper()
				for conv, want := range answers {
					h.eventually(fmt.Sprintf("%s: answers %q instead of %q", what, h.answers(conv, ""), want), func() bool { return slices.Equal(h.answers(conv, ""), want) })
				}
			}

			_, hangDM := h.assistant("Hang")
			hold, holdDM := h.assistant("Hold")
			held, heldDM := h.assistant("Paused")
			_, lostDM := h.assistant("Unposted")
			_, brokenDM := h.assistant("Broken")
			_, doneDM := h.assistant("Done")
			h.say(doneDM, "q-done", "")
			h.say(brokenDM, "q-broken q-fails", "")
			h.say(heldDM, "q-first", "") // the first turn gets the latest messages in addition
			h.answered(doneDM, "", "answer q-done")
			h.answered(heldDM, "", "answer q-first")
			h.eventually("the failed turn", func() bool { return strings.Contains(h.got(), "q-broken") })
			im2, err := sql.Open("sqlite3", filepath.Join(h.root, "data", "im-v2.db"))
			if err != nil {
				t.Fatal(err)
			}
			if _, err := im2.Exec(`CREATE TRIGGER broken BEFORE INSERT ON messages WHEN instr(CAST(NEW.data AS TEXT), 'answer q-unposted') BEGIN SELECT RAISE(ABORT, 'disk full'); END`); err != nil {
				t.Fatal(err)
			}
			unposted := h.say(lostDM, "q-unposted", "")
			h.say(hangDM, "q-hang", "")
			h.say(h.channel("work", hold), "q-hold", "")
			h.eventually("the agent to have three", func() bool {
				return strings.Contains(h.got(), "q-hang") && strings.Contains(h.got(), "q-hold") && strings.Contains(h.got(), "q-unposted")
			})
			waiting, queued := h.say(hangDM, "q-waiting", ""), h.say(holdDM, "q-queued", "")
			if _, err := h.m45.PA.SetBotPaused(t.Context(), held.ID, true); err != nil {
				t.Fatal(err)
			}
			pausedMsg := h.say(heldDM, "q-paused", "")
			h.eventually("everything to be where it should", func() bool {
				return h.state(waiting) == "open" && h.state(queued) == "accepted" && h.state(unposted) == "accepted" && h.state(pausedMsg) != "none"
			})
			isHeld := func() {
				h.Helper()
				h.eventually("the message to be held", func() (held bool) {
					_ = h.db.Reader().QueryRow(`SELECT CASE WHEN ? THEN EXISTS (SELECT 1 FROM pa_requests WHERE state = 'held')
						ELSE EXISTS (SELECT 1 FROM pa_events WHERE payload_json LIKE '%held_paused%') END`, way).Scan(&held)
					return held
				})
			}
			isHeld()
			h.eventually("the answer that can't be posted", func() bool {
				var n int
				_ = h.db.Reader().QueryRow(`SELECT COUNT(*) FROM turns t JOIN pa_bots b ON b.session_id = t.session_id WHERE b.name = 'Unposted' AND t.status = 'completed'`).Scan(&n)
				return n == 1
			})

			answers = map[string][]string{hangDM: {"answer q-waiting"}, holdDM: {"answer q-queued"}, lostDM: {"answer q-unposted"},
				doneDM: {"answer q-done"}, heldDM: {"answer q-first"}, brokenDM: nil}
			resumed := 0
			for round := range 4 {
				if _, err := im2.Exec(`DROP TRIGGER IF EXISTS broken`); err != nil {
					t.Fatal(err)
				}
				way = !way
				next()
				if round > 0 && way && resumed == 0 { // the older way doesn't post the answer to a held message before the next start
					isHeld()
					if _, err := h.m45.PA.SetBotPaused(t.Context(), held.ID, false); err != nil {
						t.Fatal(err)
					}
					resumed = 1
					answers[heldDM] = append(answers[heldDM], "answer q-paused")
				}
				what := fmt.Sprintf("switch %d", round+1)
				check(what)
				time.Sleep(500 * time.Millisecond)
				for _, q := range []string{"q-done", "q-broken", "q-first", "q-hang", "q-hold", "q-waiting", "q-queued", "q-unposted", "q-paused"} {
					want := 1
					if q == "q-paused" {
						want = resumed
					}
					if n := strings.Count(h.got(), q); n != want {
						t.Fatalf("%s: the agent got %s %d times:\n%s", what, q, n, h.got())
					}
				}
				check(what + ", a little later")
				h.say(doneDM, fmt.Sprintf("q-new-%d", round), "")
				answers[doneDM] = append(answers[doneDM], fmt.Sprintf("answer q-new-%d", round))
				check(what + ", a new message")
			}
			_ = im2.Close()
		})
	}
}
