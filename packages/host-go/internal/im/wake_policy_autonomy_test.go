package im

import (
	"strings"
	"testing"
	"time"
)

func TestFormatWakeEnvelopeIncludesMessageAndRootIDs(t *testing.T) {
	rootID := "msg-root"
	envelope := FormatWakeEnvelope(
		Conversation{ID: "conv-dm", Kind: ConversationKindDM},
		[]Message{
			{ID: "msg-root", ConversationID: "conv-dm", SenderMemberID: "owner", Body: "start a task", CreatedAt: "2026-12-16T11:34:00Z"},
			{ID: "msg-reply", ConversationID: "conv-dm", SenderMemberID: "owner", RootID: &rootID, Body: "thread detail", CreatedAt: "2026-12-16T11:35:00Z"},
		},
		2, 0, time.Date(2026, 12, 16, 11, 36, 0, 0, time.UTC),
	)
	if !strings.HasSuffix(envelope, `Note: conversation_id="conv-dm" msg_id="msg-reply" root_id="msg-root". Use im.messages.read for older history.`) {
		t.Fatal(envelope)
	}
	for _, expected := range []string{"msg:msg-root", "msg:msg-reply", "root:msg-root"} {
		if !strings.Contains(envelope, expected) {
			t.Fatalf("wake envelope missing %q:\n%s", expected, envelope)
		}
	}
}

func TestFormatWakeEnvelopeChannelThreadingNote(t *testing.T) {
	chName := "eng"
	envelope := FormatWakeEnvelope(
		Conversation{ID: "conv-ch", Kind: ConversationKindChannel, Name: &chName},
		[]Message{
			{ID: "msg-1", ConversationID: "conv-ch", SenderMemberID: "owner", Body: "check build", CreatedAt: "2026-12-16T11:34:00Z"},
		},
		1, 0, time.Date(2026, 12, 16, 11, 35, 0, 0, time.UTC),
	)
	if !strings.HasSuffix(envelope, `Note: conversation_id="conv-ch" msg_id="msg-1". Use im.messages.read for older history.`) {
		t.Fatal(envelope)
	}
}
