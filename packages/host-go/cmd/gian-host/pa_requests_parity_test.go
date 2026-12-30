package main

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imwake"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// The request store takes over rules from code that is still in use. These tests hold the two next
// to each other: change one of them, and you hear about it here.

func TestRequestStoreKeepsTodaysNumbers(t *testing.T) {
	if parequest.PostFor != imReplyMaxAge || !slices.Equal(parequest.PostRetries, imReplyRetryDelays) {
		t.Error("how long and how often an answer is posted")
	}
	if parequest.MaxAge != session.QueueAutoStartMaxAge {
		t.Error("how old a message may be at a start; the session's queue and the messenger use the same age")
	}
	if parequest.MaxHandovers != imwake.MaxAttempts {
		t.Error("how often a message is handed over if Gian ends in the middle of it")
	}
}

// Which message of the assistant counts as the answer to which message of the owner.
func TestRequestStoreCountsLikeTheTracker(t *testing.T) {
	ctx := t.Context()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: t.TempDir() + "/gian-v2.db"})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := db.Writer().Exec(query, args...); err != nil {
			t.Fatalf("%s: %v", query, err)
		}
	}
	exec(`INSERT INTO workspaces (id, name, path) VALUES ('w', 'W', '/tmp/w')`)
	exec(`INSERT INTO sessions (id, workspace_id, executor) VALUES ('s', 'w', 'codex')`)
	exec(`INSERT INTO pa_bots (id, name, session_id) VALUES ('b', 'Assistant', 's')`)
	exec(`INSERT INTO turns (id, session_id, turn_number, status) VALUES ('t', 's', 1, 'running')`)
	store := parequest.New(db, parequest.Options{})
	poster := parequest.NewPoster(store, acceptingIM{}, parequest.PosterOptions{})
	n := 0
	for _, asked := range []string{"", "a", "b"} {
		for _, answered := range []string{"", "a", "b"} {
			for _, conv := range []string{"here", "elsewhere"} {
				for _, waits := range []bool{false, true} {
					n++
					key := fmt.Sprintf("m%d", n)
					place := key + "-here"
					tracker := newIMWakeTracker()
					origin := &imWakeOrigin{BotID: "b", ConversationID: place, RootID: asked, TurnID: "t"}
					c, err := store.Create(ctx, parequest.Message{BotID: "b", ConversationID: place, RootID: asked, MessageID: key, SentAt: time.Now()})
					if err != nil {
						t.Fatal(err)
					}
					r, _, err := store.HandOver(ctx, c.ID)
					if err != nil {
						t.Fatal(err)
					}
					if waits {
						origin.TurnID, origin.QueueID = "", "q-"+key
						exec(`INSERT INTO queue_entries (id, session_id, position, text) VALUES (?, 's', 1, 'x')`, "q-"+key)
						exec(`INSERT INTO tool_deliveries (id, session_id, queue_id, state) VALUES (?, 's', ?, 'queued')`, r.DeliveryID, "q-"+key)
					} else {
						exec(`INSERT INTO tool_deliveries (id, session_id, turn_id, state) VALUES (?, 's', 't', 'steered')`, r.DeliveryID)
						if _, err := store.Sent(ctx, c.ID); err != nil {
							t.Fatal(err)
						}
					}
					tracker.entries = append(tracker.entries, origin)
					tracker.MarkExplicitPostedForRoot("b", key+"-"+conv, answered)
					if _, err := poster.Say(ctx, "b", "", contract.SendMessageCmd{ConversationID: key + "-" + conv, RootID: answered}); err != nil {
						t.Fatal(err)
					}
					got, err := store.Get(ctx, c.ID)
					if err != nil {
						t.Fatal(err)
					}
					if (got.Posts == 1) != origin.ExplicitPosted {
						t.Errorf("asked in %q, answered in %q %s, waits %t: the tracker says %t, the store %d", asked, answered, conv, waits, origin.ExplicitPosted, got.Posts)
					}
				}
			}
		}
	}
}

type acceptingIM struct{}

func (acceptingIM) SendMessage(context.Context, contract.SendMessageCmd) (contract.Message, error) {
	return contract.Message{}, nil
}

func (acceptingIM) GetConversation(context.Context, string) (contract.Conversation, error) {
	return contract.Conversation{}, nil
}

// requestFlow is a store with its poster next to a whole Host, whose assistants and messenger it
// uses. The Host itself knows nothing about its requests.
type requestFlow struct {
	*imHost
	bot    pa.Bot
	store  *parequest.Store
	poster *parequest.Poster
}

func newRequestFlow(h *imHost, bot pa.Bot, started time.Time) *requestFlow {
	h.Helper()
	f := &requestFlow{imHost: h, bot: bot}
	f.store = parequest.New(h.db, parequest.Options{Started: started}) // without notices, which are new
	f.poster = parequest.NewPoster(f.store, h.m45.IMV2.LocalClient(), f.options())
	return f
}

func (f *requestFlow) options() parequest.PosterOptions {
	return parequest.PosterOptions{
		Actor: func(_ context.Context, id string) (contract.Actor, error) {
			return contract.Actor{Kind: contract.Bot, ID: "bot_" + id, HostID: f.m45.IMV2.LocalHostID()}, nil
		},
		Text: func(ctx context.Context, turn string) (string, error) {
			return f.m45.PA.ExtractAssistantTurnReply(ctx, f.bot.SessionID, turn), nil
		},
		Alone: func(context.Context, parequest.Request) (bool, error) { return true, nil },
	}
}

// Which final texts reach the conversation, today and with the store: the same turn ends once for
// today's code and once for the store.
func TestRequestStorePostsWhatTodaysCodePosts(t *testing.T) {
	h := newIMHost(t)
	ada, _ := h.assistant("Ada")
	bob, _ := h.assistant("Bob")
	started := time.Now()
	type message struct {
		thread, starts, answered bool
	}
	one, steered := message{starts: true}, message{}
	for i, c := range []struct {
		name, status, text string
		late               bool
		messages           []message
		want               []string // in the conversation, in the thread
	}{
		{"one message", "completed", "text", false, []message{one}, []string{"text", ""}},
		{"in a thread", "completed", "text", false, []message{{thread: true, starts: true}}, []string{"", "text"}},
		{"two messages", "completed", "text", false, []message{one, steered}, []string{"text", ""}},
		{"one of two was answered", "completed", "text", false, []message{{starts: true, answered: true}, steered}, []string{"text", ""}},
		{"all were answered", "completed", "text", false, []message{{starts: true, answered: true}, {answered: true}}, []string{"", ""}},
		{"no text", "completed", " ", false, []message{one}, []string{"", ""}},
		{"two threads", "completed", "text", false, []message{one, {thread: true}}, []string{"", ""}},
		{"a turn of its own", "completed", "text", false, []message{steered}, []string{"", ""}},
		{"failed", "failed", "text", false, []message{one, steered}, []string{"text", ""}},
		{"stopped", "stopped", "text", false, []message{one}, []string{"text", ""}},
		{"failed before this start", "failed", "text", true, []message{one}, []string{"", ""}},
		{"stopped before this start", "stopped", "text", true, []message{one}, []string{"", ""}},
		{"completed before this start", "completed", "text", true, []message{one}, []string{"text", ""}},
	} {
		run := func(which string, end func(turn finishedTurn, ms []message, delivery func(int) string, asked []contract.Message)) []string {
			turn := fmt.Sprintf("turn-%s-%d", which, i)
			ended := started.Add(time.Minute)
			if c.late {
				ended = started.Add(-time.Minute)
			}
			conv := h.channel(turn, ada, bob)
			top := h.say(conv, "something else", "")
			h.exec(`INSERT INTO turns (id, session_id, turn_number, status, completed_at) VALUES (?, ?, (SELECT COUNT(*) + 100 FROM turns), ?, ?)`, turn, ada.SessionID, c.status, ended.UTC().Format(time.RFC3339))
			h.exec(`INSERT INTO events (id, session_id, turn_id, call_id, type, data) VALUES (?, ?, ?, 'c', 'message', json_object('text', ?))`, "ev-"+turn, ada.SessionID, turn, c.text)
			if !c.messages[0].starts {
				h.exec(`INSERT INTO tool_deliveries (id, session_id, turn_id, state) VALUES (?, ?, ?, ?)`, "other-"+turn, ada.SessionID, turn, c.status)
			}
			delivery := func(n int) string { return fmt.Sprintf("%s-%d", turn, n) }
			var asked []contract.Message
			for n, m := range c.messages {
				root := ""
				if m.thread {
					root = top.ID
				}
				asked = append(asked, h.say(conv, fmt.Sprintf("question %d", n), root))
			}
			end(finishedTurn{bot: ada, id: turn, status: c.status, err: "it broke", late: c.late}, c.messages, delivery, asked)
			return []string{strings.Join(h.answers(conv, ""), "|"), strings.Join(h.answers(conv, top.ID), "|")}
		}
		today := run("today", func(turn finishedTurn, ms []message, delivery func(int) string, asked []contract.Message) {
			tracker := newIMWakeTracker()
			for n, m := range ms {
				h.exec(`INSERT INTO tool_deliveries (id, session_id, turn_id, state) VALUES (?, ?, ?, ?)`, delivery(n), ada.SessionID, turn.id, c.status)
				tracker.entries = append(tracker.entries, &imWakeOrigin{BotID: ada.ID, BotMemberID: "bot_" + ada.ID, ConversationID: asked[n].ConversationID,
					RootID: asked[n].RootID, MessageIDs: []string{asked[n].ID}, TurnID: turn.id, DeliveryID: delivery(n), Primary: m.starts, ExplicitPosted: m.answered})
			}
			completeIMV2WakeOnTurnFinished(t.Context(), h.db, h.m45.PA, h.m45.IMV2, tracker, h.m45.imWakes.wakes, turn, nil)
		})
		store := run("store", func(turn finishedTurn, ms []message, delivery func(int) string, asked []contract.Message) {
			f := newRequestFlow(h, ada, started)
			for n, m := range ms {
				r, err := f.store.Create(t.Context(), parequest.Message{BotID: ada.ID, ConversationID: asked[n].ConversationID, RootID: asked[n].RootID, MessageID: asked[n].ID, SentAt: asked[n].CreatedAt})
				if err != nil {
					t.Fatal(err)
				}
				sent, _, err := f.store.HandOver(t.Context(), r.ID)
				if err != nil {
					t.Fatal(err)
				}
				state := "steered"
				if m.starts {
					state = c.status
					_, _, err = f.store.TurnReserved(t.Context(), ada.SessionID, turn.id, "", sent.DeliveryID)
				}
				h.exec(`INSERT INTO tool_deliveries (id, session_id, turn_id, state) VALUES (?, ?, ?, ?)`, sent.DeliveryID, ada.SessionID, turn.id, state)
				if err == nil {
					_, err = f.store.Sent(t.Context(), r.ID)
				}
				if err != nil {
					t.Fatal(err)
				}
				if m.answered {
					h.exec(`UPDATE pa_requests SET s2_posts = 1 WHERE id = ?`, r.ID)
				}
			}
			if _, err := f.poster.Settle(t.Context(), ada.ID); err != nil {
				t.Fatal(err)
			}
		})
		if !slices.Equal(today, c.want) || !slices.Equal(store, c.want) {
			t.Errorf("%s: today %q, the store %q, want %q", c.name, today, store, c.want)
		}
	}
}
