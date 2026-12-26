package imv2

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

type readFixture struct {
	t      *testing.T
	rt     *Runtime
	driver *ChannelDriver
	conv   string
}

func newReadFixture(t *testing.T) readFixture {
	t.Helper()
	ctx := context.Background()
	rt, err := NewRuntime(ctx, Options{DataDir: t.TempDir(), StandaloneHostID: "host-read-test"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = rt.Close(context.Background()) })
	rt.RegisterLocalBot(LocalBot{ID: "bot-alpha", MemberID: "bot_bot-alpha", Handle: "alpha", DisplayName: "Alpha Bot"})
	rt.RegisterLocalBot(LocalBot{ID: "bot-beta", MemberID: "bot_bot-beta", Handle: "beta", DisplayName: "Beta Bot"})
	conv, _, err := rt.OpenLocalDM(ctx, "bot-alpha")
	if err != nil {
		t.Fatal(err)
	}
	return readFixture{t: t, rt: rt, driver: rt.NewChannelDriver(), conv: conv.ID}
}

// send stores one owner message with a fixed creation time and returns its ID.
func (f readFixture) send(body, root string, at time.Time, atts ...contract.AttachmentRef) string {
	f.t.Helper()
	msg, err := f.rt.SendLocalMessageAt(context.Background(), contract.SendMessageCmd{
		ClientMsgID: fmt.Sprintf("client-%s-%d", body, at.UnixNano()), Actor: f.rt.LocalOwner(), ConversationID: f.conv, Body: body, RootID: root, Attachments: atts,
	}, at)
	if err != nil {
		f.t.Fatal(err)
	}
	return msg.ID
}

func (f readFixture) read(req pa.ChannelReadRequest) im.BotChannelHistoryResponse {
	f.t.Helper()
	req.BotID, req.ChannelID = "bot-alpha", f.conv
	out, err := f.driver.ReadChannel(context.Background(), req)
	if err != nil {
		f.t.Fatal(err)
	}
	return out.(im.BotChannelHistoryResponse)
}

func bodies(msgs []im.Message) []string {
	out := make([]string, len(msgs))
	for i, m := range msgs {
		out[i] = m.Body
	}
	return out
}

func numbered(prefix string, first, last int) []string {
	var out []string
	for i := first; i <= last; i++ {
		out = append(out, fmt.Sprintf("%s %d", prefix, i))
	}
	return out
}

func wantBodies(t *testing.T, got, want []string) {
	t.Helper()
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("messages = %q\nwant %q", got, want)
	}
}

var readBase = time.Date(2026, 3, 1, 9, 0, 0, 0, time.UTC)

// An assistant that reads a long conversation or thread gets its end, and the
// cursor leads back to its first message without a gap or a repeat.
func TestReadReturnsTheNewestPageAndTheCursorReachesTheFirst(t *testing.T) {
	for _, thread := range []bool{false, true} {
		t.Run(fmt.Sprintf("thread=%v", thread), func(t *testing.T) {
			f := newReadFixture(t)
			root, all := "", numbered("message", 1, 120)
			if thread {
				root = f.send("the request", "", readBase)
				all = append([]string{"the request"}, all...)
			}
			for i := 1; i <= 120; i++ {
				// Groups of seven share a timestamp, across every page border.
				f.send(fmt.Sprintf("message %d", i), root, readBase.Add(time.Duration(i/7)*time.Second))
			}

			for limit, first := range map[int]int{0: 71, 10: 111, 100: 21, 500: 21} {
				page := f.read(pa.ChannelReadRequest{RootID: root, Limit: limit})
				wantBodies(t, bodies(page.Messages), numbered("message", first, 120))
				if !page.HasMore || page.NextCursor != page.Messages[0].ID {
					t.Fatalf("limit %d: has_more=%v next_cursor=%q", limit, page.HasMore, page.NextCursor)
				}
				if thread != (page.Root != nil) || (thread && page.Root.Body != "the request") {
					t.Fatalf("limit %d: root = %+v", limit, page.Root)
				}
			}

			page := f.read(pa.ChannelReadRequest{RootID: root, Limit: 25})
			got := bodies(page.Messages)
			for i := 0; page.HasMore; i++ {
				if i > len(all) {
					t.Fatal("the cursor does not advance")
				}
				f.send(fmt.Sprintf("late %d", i), root, readBase.Add(time.Hour))
				page = f.read(pa.ChannelReadRequest{RootID: root, Limit: 25, Cursor: page.NextCursor})
				if page.Root != nil {
					t.Fatal("an older page repeats the thread root")
				}
				got = append(bodies(page.Messages), got...)
			}
			if page.NextCursor != "" {
				t.Fatalf("the last page has a cursor: %q", page.NextCursor)
			}
			wantBodies(t, got, all)
		})
	}
}

func TestReadShortThreadKeepsItsRootInTheMessages(t *testing.T) {
	f := newReadFixture(t)
	root := f.send("the request", "", readBase)
	f.send("message 1", root, readBase.Add(time.Second))
	page := f.read(pa.ChannelReadRequest{RootID: root})
	wantBodies(t, bodies(page.Messages), []string{"the request", "message 1"})
	if page.Root != nil || page.HasMore || page.NextCursor != "" {
		t.Fatalf("short thread: root=%v has_more=%v next_cursor=%q", page.Root, page.HasMore, page.NextCursor)
	}
}

// Slack history is stored when it is fetched, which can be after newer messages.
func TestReadOrdersLateImportsByTheirTime(t *testing.T) {
	f := newReadFixture(t)
	for i := 1; i <= 4; i++ {
		f.send(fmt.Sprintf("message %d", i), "", readBase.Add(time.Duration(i)*time.Minute))
	}
	f.send("imported", "", readBase)
	page := f.read(pa.ChannelReadRequest{Limit: 3})
	wantBodies(t, bodies(page.Messages), numbered("message", 2, 4))
	page = f.read(pa.ChannelReadRequest{Limit: 3, Cursor: page.NextCursor})
	wantBodies(t, bodies(page.Messages), []string{"imported", "message 1"})
}

func TestReadAroundCentersOnTheMessage(t *testing.T) {
	f := newReadFixture(t)
	ids := map[int]string{}
	for i := 1; i <= 60; i++ {
		ids[i] = f.send(fmt.Sprintf("message %d", i), "", readBase.Add(time.Duration(i)*time.Second))
	}
	for around, first := range map[int]int{2: 1, 30: 25, 59: 51} {
		page := f.read(pa.ChannelReadRequest{Limit: 10, Around: ids[around]})
		wantBodies(t, bodies(page.Messages), numbered("message", first, first+9))
		if page.HasMore != (first > 1) {
			t.Fatalf("around %d: has_more=%v", around, page.HasMore)
		}
	}
}

func TestReadRejectsACursorItCannotPlace(t *testing.T) {
	ctx := context.Background()
	f := newReadFixture(t)
	mine := f.send("message 1", "", readBase)
	other, _, err := f.rt.OpenLocalDM(ctx, "bot-beta")
	if err != nil {
		t.Fatal(err)
	}
	elsewhere := readFixture{t: t, rt: f.rt, driver: f.driver, conv: other.ID}.send("private", "", readBase)

	var texts []string
	for name, req := range map[string]pa.ChannelReadRequest{
		"malformed":          {Cursor: "not a cursor"},
		"other conversation": {Cursor: elsewhere},
		"other thread":       {Cursor: f.send("message 2", "", readBase), RootID: mine},
		"around elsewhere":   {Around: elsewhere},
		"cursor and around":  {Cursor: mine, Around: mine},
	} {
		req.BotID, req.ChannelID = "bot-alpha", f.conv
		out, err := f.driver.ReadChannel(ctx, req)
		if !errors.Is(err, pa.ErrInvalidArgument) || out != nil {
			t.Errorf("%s: got %v, %v; want ErrInvalidArgument", name, out, err)
			continue
		}
		if name == "malformed" || name == "other conversation" {
			texts = append(texts, strings.ReplaceAll(strings.ReplaceAll(err.Error(), "not a cursor", "X"), elsewhere, "X"))
		}
	}
	// The error must not reveal that a message exists somewhere else.
	if len(texts) == 2 && texts[0] != texts[1] {
		t.Errorf("errors differ: %q", texts)
	}
}

// Pasted text on one page shares a size limit. The newest messages get it first.
func TestReadSpendsThePastedTextLimitOnTheNewestMessages(t *testing.T) {
	ctx := context.Background()
	f := newReadFixture(t)
	root := ""
	const pastes = maxReadTotalPasteBytes/maxReadInlinePasteBytes + 2
	for i := range pastes {
		ref, err := f.rt.uploadAttachmentBytes(ctx, f.conv, "pasted-text-1.txt", []byte(strings.Repeat("x", maxReadInlinePasteBytes)), "text/plain")
		if err != nil {
			t.Fatal(err)
		}
		id := f.send(fmt.Sprintf("paste %d", i), root, readBase.Add(time.Duration(i)*time.Second), ref)
		if root == "" {
			root = id
		}
	}
	omitted := func(m im.Message) bool { return strings.Contains(m.Body, "omitted due to read size limit") }

	page := f.read(pa.ChannelReadRequest{RootID: root})
	for i, m := range page.Messages {
		if omitted(m) != (i < 2) {
			t.Errorf("paste %d of %d: omitted=%v", i, pastes, omitted(m))
		}
	}
	// The root of a long thread comes last, after every message on the page.
	page = f.read(pa.ChannelReadRequest{RootID: root, Limit: pastes - 1})
	if page.Root == nil || !omitted(*page.Root) {
		t.Errorf("the thread root took the limit from newer messages")
	}
}

func TestReadKeepsAccessRules(t *testing.T) {
	ctx := context.Background()
	f := newReadFixture(t)
	f.send("message 1", "", readBase)
	secret := f.send("message 2", "", readBase.Add(time.Second))
	f.send("message 3", "", readBase.Add(2*time.Second))

	for _, req := range []pa.ChannelReadRequest{{}, {Cursor: secret}, {Around: secret}, {RootID: secret}} {
		req.BotID, req.ChannelID = "bot-beta", f.conv
		if out, err := f.driver.ReadChannel(ctx, req); !errors.Is(err, pa.ErrPermissionDenied) || out != nil {
			t.Errorf("non-member %+v: got %v, %v; want ErrPermissionDenied", req, out, err)
		}
	}

	if err := f.rt.LocalClient().DeleteMessage(ctx, contract.DeleteMessageCmd{OpID: "delete", Actor: f.rt.LocalOwner(), ConversationID: f.conv, MessageID: secret}); err != nil {
		t.Fatal(err)
	}
	wantBodies(t, bodies(f.read(pa.ChannelReadRequest{}).Messages), []string{"message 1", "[Message deleted]", "message 3"})
	// Deleting the message a cursor points to does not break the walk.
	wantBodies(t, bodies(f.read(pa.ChannelReadRequest{Cursor: secret}).Messages), []string{"message 1"})
}

func TestReadToolPassesItsCursorAndClampsItsLimit(t *testing.T) {
	f := newReadFixture(t)
	for i := 1; i <= 120; i++ {
		f.send(fmt.Sprintf("message %d", i), "", readBase.Add(time.Duration(i)*time.Second))
	}
	call := func(params map[string]any) im.BotChannelHistoryResponse {
		t.Helper()
		params["conversation_id"] = f.conv
		out, err := f.driver.CallIM(context.Background(), "bot-alpha", "", "im.messages.read", params)
		if err != nil {
			t.Fatal(err)
		}
		return out.(im.BotChannelHistoryResponse)
	}
	wantBodies(t, bodies(call(map[string]any{}).Messages), numbered("message", 71, 120))
	page := call(map[string]any{"limit": float64(101)})
	wantBodies(t, bodies(page.Messages), numbered("message", 21, 120))
	page = call(map[string]any{"cursor": page.NextCursor})
	wantBodies(t, bodies(page.Messages), numbered("message", 1, 20))
}
