package slackbridge

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func TestDeleteReplayAfterMissingMapping(t *testing.T) {
	f := newOutboundFixture(t)
	m := f.open()
	conv := f.room("C_A")
	create := f.sim.write("C_A", "U_OWNER", "remove me").event()
	remove := SlackEvent{Channel: create.Channel, Subtype: "message_deleted", DeletedTS: create.TS}
	if err := m.handleSlackMessageDeleted(t.Context(), remove); err != nil {
		t.Fatal(err)
	}
	if err := m.handleSlackMessageCreated(t.Context(), create); err != nil {
		t.Fatal(err)
	}
	if msgs := f.localMessages(conv); len(msgs) != 1 || msgs[0].DeletedAt != nil {
		t.Fatal("expected one live message before replay")
	}
	for range 2 {
		if err := m.handleSlackMessageDeleted(t.Context(), remove); err != nil {
			t.Fatal(err)
		}
	}
	if msgs := f.localMessages(conv); len(msgs) != 1 || msgs[0].DeletedAt == nil {
		t.Fatal("replayed delete did not remove the mapped message")
	}
}

func TestInboundFileSizeMismatch(t *testing.T) {
	f := newOutboundFixture(t)
	m := f.open()
	conv := f.room("C_A")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("part"))
	}))
	defer server.Close()
	ev := f.sim.write("C_A", "U_OWNER", "two files").event()
	ev.Files = []SlackFile{
		{ID: "F1", Name: "broken.txt", Size: 10, URLPrivate: server.URL},
		{ID: "F2", Name: "good.txt", Size: 4, URLPrivate: server.URL},
	}
	if err := m.handleSlackMessageCreated(t.Context(), ev); err != nil {
		t.Fatal(err)
	}
	msgs := f.localMessages(conv)
	if len(msgs) != 1 || len(msgs[0].Attachments) != 1 || msgs[0].Attachments[0].Name != "good.txt" {
		t.Fatalf("expected only the complete file, got %+v", msgs)
	}
}

func TestRateLimitDeadlineSurvivesStorage(t *testing.T) {
	f := newOutboundFixture(t)
	f.clock.now = time.Unix(1700000000, 750000)
	m := f.open()
	start := f.clock.Now()
	date := start.Add(15 * time.Second).UTC().Truncate(time.Second)
	for i, tc := range []struct {
		header string
		want   time.Time
	}{
		{"", start.Add(time.Second)},
		{"0", start.Add(time.Second)},
		{"-1", start.Add(time.Second)},
		{"12", start.Add(12 * time.Second)},
		{date.Format(http.TimeFormat), date},
	} {
		e := outboundEvent{Seq: int64(i + 1), ConversationID: "room", At: start}
		if err := m.store.QueueOutbound([]outboundEvent{e}, e.Seq); err != nil {
			t.Fatal(err)
		}
		limited := &SlackRequestError{Status: http.StatusTooManyRequests, RetryAfter: parseRetryAfter(tc.header, start)}
		if err := m.finishAttempt(nil, &e, limited); err != nil {
			t.Fatal(err)
		}
		next, ok, err := m.store.NextOutbound("room")
		if err != nil || !ok {
			t.Fatalf("missing retry: %v", err)
		}
		if delta := next.NextTry.Sub(tc.want); delta < 0 || delta >= time.Millisecond {
			t.Errorf("Retry-After %q: persisted deadline off by %v", tc.header, delta)
		}
		if err := m.store.DeleteOutbound(e.Seq); err != nil {
			t.Fatal(err)
		}
	}
}

func TestSlackLongCodeLine(t *testing.T) {
	const open, closeFence = "```go\n", "\n```"
	body := strings.Repeat("a", maxSlackMarkdownBlockChars-20) + "   " + strings.Repeat("\U0001F680", 10000)
	for _, end := range []string{closeFence, ""} {
		blocks := BuildSlackMarkdownBlocks(open + body + end)
		var got strings.Builder
		for i, block := range blocks {
			s := block.Text
			if !utf8.ValidString(s) || len(s) > maxSlackMarkdownBlockChars || !strings.HasPrefix(s, open) || !strings.HasSuffix(s, closeFence) {
				t.Errorf("closed input=%v: bad fence, length or UTF-8 at block %d", end != "", i)
				break
			}
			got.WriteString(s[len(open) : len(s)-len(closeFence)])
		}
		if got.String() != body {
			t.Errorf("closed input=%v: reconstructed %d of %d bytes", end != "", got.Len(), len(body))
		}
	}
}
