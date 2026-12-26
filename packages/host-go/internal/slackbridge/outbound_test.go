package slackbridge

import (
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	c "github.com/RichToyo/Gian-IM/pkg/contract"
)

// These tests only look at what the Slack channels show in the end.

func TestReplyReachesSlackAfterOneFailedPost(t *testing.T) {
	for name, trouble := range map[string]simTrouble{
		"rate limited":                      {Status: http.StatusTooManyRequests, RetryAfter: "2"},
		"rate limited, Slack error":         {Code: "ratelimited", RetryAfter: "2"},
		"server error":                      {Status: http.StatusServiceUnavailable},
		"server error after posting":        {Status: http.StatusBadGateway, Applied: true},
		"internal error":                    {Code: "internal_error"},
		"internal error after posting":      {Code: "internal_error", Applied: true},
		"connection lost":                   {Drop: true},
		"connection lost after posting":     {Drop: true, Applied: true},
		"no answer in time":                 {Hang: true},
		"no answer in time, but was posted": {Hang: true, Applied: true},
	} {
		for _, owner := range []string{"", "xoxp-owner"} {
			sender := map[string]string{"": " by a bot", "xoxp-owner": " by the owner"}[owner]
			t.Run(name+sender, func(t *testing.T) {
				f := newOutboundFixture(t)
				f.owner = owner
				if trouble.Hang {
					f.timeout = 150 * time.Millisecond
				}
				f.start()
				conv := f.room("C_A")
				say := func(body string) {
					actor := f.bot("one")
					if owner != "" {
						actor = f.host.owner
					}
					f.send(c.SendMessageCmd{Actor: actor, ConversationID: conv, Body: body})
				}
				say("first")
				f.eventually("the first message", f.shows("C_A", "first"))
				f.sim.fail(failFirst("chat.postMessage", 0, 1, trouble))
				say("second, see https://example.test/a?b=1&c=2 **now** :tada:")
				say("third")
				f.later("the third message", func() bool { return slices.Contains(f.sim.shown("C_A"), "third") })
				f.settled(conv, "C_A", "first", "second, see https://example.test/a?b=1&c=2 *now* :tada:", "third")
			})
		}
	}
}

func TestStuckChannelHoldsUpNoOther(t *testing.T) {
	for name, trouble := range map[string]simTrouble{
		"no answer":    {Hang: true},
		"rate limited": {Status: http.StatusTooManyRequests, RetryAfter: "3600"},
	} {
		t.Run(name, func(t *testing.T) {
			f := newOutboundFixture(t)
			f.start()
			stuck, other := f.room("C_A"), f.room("C_B")
			f.sim.fail(func(call simCall) simTrouble {
				if call.Method == "chat.postMessage" && call.Channel == "C_A" {
					return trouble
				}
				return simTrouble{}
			})
			f.say(stuck, "waits")
			f.eventually("the failing request", func() bool { return len(f.sim.requests("chat.postMessage")) == 1 })
			f.say(stuck, "waits too")
			f.say(other, "one")
			f.say(other, "two")
			f.eventually("the other channel's messages", f.shows("C_B", "one", "two"))
			latest, err := f.host.client.LatestSeq(t.Context(), "local")
			if err != nil {
				t.Fatal(err)
			}
			f.eventually("all events read", func() bool { seq, err := f.m.store.GetLastEventSeq(); return err == nil && seq == latest })
			if got := f.sim.shown("C_A"); len(got) != 0 {
				t.Fatalf("the stuck channel shows %q", got)
			}
			f.sim.fail(nil)
			if !trouble.Hang {
				f.later("the stuck channel's messages", f.shows("C_A", "waits", "waits too"))
			}
		})
	}
}

func TestChangesFollowTheirWaitingMessage(t *testing.T) {
	f := newOutboundFixture(t)
	f.start()
	conv, ctx, lc := f.room("C_A"), t.Context(), f.host.client
	f.sim.fail(func(call simCall) simTrouble {
		if call.Method == "chat.postMessage" {
			return simTrouble{Status: http.StatusTooManyRequests, RetryAfter: "30"}
		}
		return simTrouble{}
	})
	root := f.say(conv, "draft")
	f.eventually("a waiting message", func() bool { return f.clock.sleeping() == 1 })
	gone := f.say(conv, "never mind")
	if err := lc.EditMessage(ctx, c.EditMessageCmd{OpID: "edit", Actor: f.bot("one"), ConversationID: conv, MessageID: root.ID, Body: "final"}); err != nil {
		t.Fatal(err)
	}
	if err := lc.ToggleReaction(ctx, c.ToggleReactionCmd{OpID: "react", Actor: f.host.owner, ConversationID: conv, MessageID: root.ID, Emoji: "👍"}); err != nil {
		t.Fatal(err)
	}
	f.send(c.SendMessageCmd{Actor: f.bot("two"), ConversationID: conv, RootID: root.ID, Body: "in the thread"})
	f.send(c.SendMessageCmd{Actor: f.bot("two"), ConversationID: conv, Body: "with a file", Attachments: []c.AttachmentRef{f.file(conv, "notes.txt")}})
	if err := lc.DeleteMessage(ctx, c.DeleteMessageCmd{OpID: "delete", Actor: f.bot("one"), ConversationID: conv, MessageID: gone.ID}); err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{"chat.update", "chat.delete", "reactions.add", "files.getUploadURLExternal"} {
		if calls := f.sim.requests(method); len(calls) != 0 {
			t.Fatalf("%s overtook the waiting message: %+v", method, calls)
		}
	}
	f.sim.fail(nil)
	f.settled(conv, "C_A", "final", "in the thread", "with a file [notes.txt]")
	got := f.sim.visible("C_A")
	if !slices.Contains(got[0].Reactions, "+1") || len(got[0].Reactions) != 1 {
		t.Fatalf("reactions: %q", got[0].Reactions)
	}
	if got[1].Thread != got[0].TS || got[2].Thread != "" {
		t.Fatalf("threads: %+v", got)
	}
}

func TestChangesAreRetriedToo(t *testing.T) {
	f := newOutboundFixture(t)
	f.start()
	conv, ctx, lc := f.room("C_A"), t.Context(), f.host.client
	kept, gone := f.say(conv, "draft"), f.say(conv, "never mind")
	f.eventually("both messages", f.shows("C_A", "draft", "never mind"))
	failed := map[string]bool{}
	f.sim.fail(func(call simCall) simTrouble {
		if strings.HasPrefix(call.Method, "chat.") || call.Method == "reactions.add" {
			if key := call.Method + call.TS; !failed[key] {
				failed[key] = true
				return simTrouble{Status: http.StatusTooManyRequests, RetryAfter: "1"}
			}
		}
		return simTrouble{}
	})
	if err := lc.EditMessage(ctx, c.EditMessageCmd{OpID: "edit", Actor: f.bot("one"), ConversationID: conv, MessageID: kept.ID, Body: "final"}); err != nil {
		t.Fatal(err)
	}
	if err := lc.ToggleReaction(ctx, c.ToggleReactionCmd{OpID: "react", Actor: f.host.owner, ConversationID: conv, MessageID: kept.ID, Emoji: "👍"}); err != nil {
		t.Fatal(err)
	}
	if err := lc.DeleteMessage(ctx, c.DeleteMessageCmd{OpID: "delete", Actor: f.bot("one"), ConversationID: conv, MessageID: gone.ID}); err != nil {
		t.Fatal(err)
	}
	f.settled(conv, "C_A", "final")
	if got := f.sim.visible("C_A")[0].Reactions; !slices.Equal(got, []string{"+1"}) {
		t.Fatalf("reactions: %q", got)
	}
}

func TestFilesArriveOnce(t *testing.T) {
	limited := simTrouble{Status: http.StatusTooManyRequests, RetryAfter: "1"}
	unclear := simTrouble{Status: http.StatusBadGateway, Applied: true}
	unclearNotShared := simTrouble{Status: http.StatusBadGateway}
	for name, tc := range map[string]struct {
		body    string
		files   []string
		trouble func(simCall) simTrouble
		want    []string
	}{
		"text and files, upload fails":            {"see", []string{"a", "b"}, failFirst("files.getUploadURLExternal", 1, 1, limited), []string{"see [a] [b]"}},
		"text and files, share limited":           {"see", []string{"a", "b"}, failFirst("files.completeUploadExternal", 0, 1, limited), []string{"see [a] [b]"}},
		"text and files, shared without answer":   {"see", []string{"a", "b"}, failFirst("files.completeUploadExternal", 0, 1, unclear), []string{"see [a] [b]"}},
		"text and files, no answer, not shared":   {"see", []string{"a", "b"}, failFirst("files.completeUploadExternal", 0, 1, unclearNotShared), []string{"see [a] [b]"}},
		"files only, second limited":              {"", []string{"a", "b", "c"}, failFirst("files.completeUploadExternal", 1, 2, limited), []string{"[a]", "[b]", "[c]"}},
		"files only, first shared without answer": {"", []string{"a", "b"}, failFirst("files.completeUploadExternal", 0, 1, unclear), []string{"[a]", "[b]"}},
		"files only, last shared without answer":  {"", []string{"a", "b"}, failFirst("files.completeUploadExternal", 1, 1, unclear), []string{"[a]", "[b]"}},
		"files only, one refused": {"", []string{"a", "b"}, failFirst("files.completeUploadExternal", 0, 1, simTrouble{Code: "file_type_not_allowed"}),
			[]string{"[b]", "Shared attachment: a"}},
	} {
		t.Run(name, func(t *testing.T) {
			f := newOutboundFixture(t)
			f.start()
			conv := f.room("C_A")
			f.sim.fail(tc.trouble)
			var refs []c.AttachmentRef
			for _, file := range tc.files {
				refs = append(refs, f.file(conv, file))
			}
			f.send(c.SendMessageCmd{Actor: f.bot("one"), ConversationID: conv, Body: tc.body, Attachments: refs})
			f.settled(conv, "C_A", tc.want...)
		})
	}
}

func TestReplyInFileThreadWaitsForTheFile(t *testing.T) {
	f := newOutboundFixture(t)
	f.start()
	conv := f.room("C_A")
	root := f.send(c.SendMessageCmd{Actor: f.bot("one"), ConversationID: conv, Attachments: []c.AttachmentRef{f.file(conv, "plan")}})
	f.send(c.SendMessageCmd{Actor: f.bot("two"), ConversationID: conv, RootID: root.ID, Body: "about the plan"})
	f.settled(conv, "C_A", "[plan]", "about the plan")
	if got := f.sim.visible("C_A"); got[1].Thread != got[0].TS {
		t.Fatalf("the reply isn't in the file's thread: %+v", got)
	}
}

func TestWaitingMessagesSurviveRestart(t *testing.T) {
	f := newOutboundFixture(t)
	f.start()
	conv := f.room("C_A")
	f.say(conv, "first")
	f.eventually("the first message", f.shows("C_A", "first"))
	f.sim.fail(func(call simCall) simTrouble {
		if call.Method == "chat.postMessage" {
			return simTrouble{Status: http.StatusServiceUnavailable}
		}
		return simTrouble{}
	})
	f.say(conv, "second")
	f.say(conv, "third")
	f.eventually("a waiting message", func() bool { return f.clock.sleeping() == 1 })
	f.restart()
	f.eventually("a waiting message", func() bool { return f.clock.sleeping() == 1 })
	f.sim.fail(nil)
	f.settled(conv, "C_A", "first", "second", "third")
	f.restart()
	f.settled(conv, "C_A", "first", "second", "third")
}

// A Host that stops in the middle of a request can't know its result.
func TestStopDuringPost(t *testing.T) {
	for name, applied := range map[string]bool{"posted": true, "not posted": false} {
		t.Run(name, func(t *testing.T) {
			f := newOutboundFixture(t)
			f.start()
			conv := f.room("C_A")
			f.sim.fail(failFirst("chat.postMessage", 0, 1, simTrouble{Hang: true, Applied: applied}))
			f.say(conv, "last words")
			f.eventually("the request", func() bool {
				return len(f.sim.requests("chat.postMessage")) == 1 && (!applied || len(f.sim.shown("C_A")) == 1)
			})
			f.restart()
			f.settled(conv, "C_A", "last words")
		})
	}
}

// The Host may write a reply when the bridge no longer runs, or before it runs.
func TestReplyWrittenWhileStoppedIsSentOnce(t *testing.T) {
	f := newOutboundFixture(t)
	f.start()
	conv := f.room("C_A")
	f.say(conv, "first")
	f.eventually("the first message", f.shows("C_A", "first"))
	f.stop()
	f.say(conv, "written at the end")
	f.start()
	f.eventually("the reply", f.shows("C_A", "first", "written at the end"))
	f.restart()
	f.settled(conv, "C_A", "first", "written at the end")
}
