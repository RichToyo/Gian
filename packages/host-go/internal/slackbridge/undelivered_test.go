package slackbridge

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	c "github.com/RichToyo/Gian-IM/pkg/contract"
)

func TestLostMessagesAreListedByConversation(t *testing.T) {
	f := newOutboundFixture(t)
	m := f.open()
	first, second := f.room("C_A"), f.room("C_B")
	dm, err := f.host.OpenLocalDM(t.Context(), "one")
	if err != nil {
		t.Fatal(err)
	}
	m.botAppsByBotID["one"].cfg.SlackDMChannelID = "D_ONE"
	if err := m.store.SetChannelMap(dm.ID, "D_ONE"); err != nil {
		t.Fatal(err)
	}
	for _, step := range []struct{ conv, reason string }{{first, reasonArchived}, {dm.ID, ErrCodeNetwork}, {second, reasonTooLong}, {first, reasonNotAllowed}} {
		f.clock.advance(time.Minute)
		m.noteUndelivered(step.conv, step.reason, "slack_error")
	}
	got := m.Status(t.Context())
	want := []UndeliveredReply{
		{GianConvID: first, Name: "c_a", Kind: "channel", Reason: reasonNotAllowed, Count: 2, At: f.clock.Now().UTC().Format(time.RFC3339)},
		{GianConvID: second, Name: "c_b", Kind: "channel", Reason: reasonTooLong, Count: 1, At: f.clock.Now().Add(-time.Minute).UTC().Format(time.RFC3339)},
		{GianConvID: dm.ID, Name: "One", Kind: "dm", Reason: ErrCodeNetwork, Count: 1, At: f.clock.Now().Add(-2 * time.Minute).UTC().Format(time.RFC3339)},
	}
	if fmt.Sprint(got.UndeliveredReplies) != fmt.Sprint(want) || got.UndeliveredMore != 0 {
		t.Fatalf("got  %+v\nwant %+v", got.UndeliveredReplies, want)
	}
	if got.SyncErrorCode != "" {
		t.Fatalf("channel discovery shows an error of its own: %q", got.SyncErrorCode)
	}
}

func TestLostMessagesStayBounded(t *testing.T) {
	f := newOutboundFixture(t)
	m := f.open()
	for i := range maxUndelivered + 10 {
		f.clock.advance(time.Second)
		m.noteUndelivered(fmt.Sprintf("conversation-%d", i), reasonArchived, "slack_error")
	}
	got := m.Status(t.Context())
	if len(got.UndeliveredReplies) != shownUndelivered || got.UndeliveredMore != maxUndelivered-shownUndelivered {
		t.Fatalf("%d shown, %d more", len(got.UndeliveredReplies), got.UndeliveredMore)
	}
	if newest := got.UndeliveredReplies[0]; newest.GianConvID != fmt.Sprintf("conversation-%d", maxUndelivered+9) || !newest.Deleted || newest.Name != "" {
		t.Fatalf("newest: %+v", newest)
	}
}

func TestLostMessageOfADeletedConversation(t *testing.T) {
	f := newOutboundFixture(t)
	m := f.open()
	conv := f.room("C_A")
	m.noteUndelivered(conv, reasonArchived, "slack_error")
	if got := m.Status(t.Context()).UndeliveredReplies; len(got) != 1 || got[0].Deleted {
		t.Fatalf("before: %+v", got)
	}
	if err := f.host.client.DeleteConversation(t.Context(), c.DeleteConversationCmd{OpID: "delete", Actor: f.host.owner, ConversationID: conv}); err != nil {
		t.Fatal(err)
	}
	if got := m.Status(t.Context()).UndeliveredReplies; len(got) != 1 || !got[0].Deleted || got[0].Name != "" {
		t.Fatalf("after: %+v", got)
	}
}

// An earlier version keeps only a time and a code. What it writes replaces the
// list, so nothing that was cleared there comes back.
func TestLostMessagesAndAnEarlierVersion(t *testing.T) {
	f := newOutboundFixture(t)
	m := f.open()
	conv := f.room("C_A")
	m.noteUndelivered(conv, reasonArchived, ErrCodeChannelNotFound)
	raw, _, err := m.store.GetSyncState(syncKeyUndelivered)
	if err != nil || !strings.Contains(raw, `"code":"channel_not_found"`) || !strings.Contains(raw, fmt.Sprintf(`"at":%d`, f.clock.Now().UnixMilli())) {
		t.Fatalf("an earlier version can't read %s (%v)", raw, err)
	}
	if err := m.store.SetSyncState(syncKeyUndelivered, `{"at":0,"code":""}`); err != nil {
		t.Fatal(err)
	}
	if got := m.Status(t.Context()); len(got.UndeliveredReplies) != 0 || got.SyncErrorCode != "" {
		t.Fatalf("cleared by an earlier version: %+v %q", got.UndeliveredReplies, got.SyncErrorCode)
	}
	if err := m.store.SetSyncState(syncKeyUndelivered, fmt.Sprintf(`{"at":%d,"code":"slack_error"}`, f.clock.Now().UnixMilli())); err != nil {
		t.Fatal(err)
	}
	if got := m.Status(t.Context()); len(got.UndeliveredReplies) != 0 || got.SyncErrorCode != "slack_error" {
		t.Fatalf("reported by an earlier version: %+v %q", got.UndeliveredReplies, got.SyncErrorCode)
	}
}

func TestUndeliveredReason(t *testing.T) {
	for want, err := range map[string]error{
		reasonArchived:         fmt.Errorf("post: %w", &SlackAPIError{Code: "is_archived"}),
		reasonTooLong:          &SlackAPIError{Code: "msg_too_long"},
		reasonNotAllowed:       &SlackAPIError{Code: "restricted_action_thread_locked"},
		reasonBadFile:          &attachmentError{errors.New("too large")},
		reasonNoApp:            errNoSlackApp,
		ErrCodeChannelNotFound: &SlackAPIError{Code: "not_in_channel"},
		ErrCodeInvalidAuth:     &SlackAPIError{Code: "token_revoked"},
		ErrCodeSlackError:      &SlackAPIError{Code: "something_new"},
	} {
		if got := undeliveredReason(err); got != want {
			t.Errorf("%v: %q, want %q", err, got, want)
		}
	}
}
