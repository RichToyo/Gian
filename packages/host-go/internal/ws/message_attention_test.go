package ws_test

import (
	"context"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

func messageNote() ws.MessageAttentionMessage {
	root := "m1"
	return ws.MessageAttentionMessage{
		Type: "attention", ID: "im:m7", Kind: "message", Event: "thread_reply", Timestamp: 1700000000000,
		Title: "Robin replied in #build", Body: "Done", Conversation: "Thread in #build",
		Target:   ws.ChannelEntryAttentionTarget{Type: "channel_entry", ChannelID: "c-1", Epoch: "1", RootID: &root, EntryID: "m7"},
		InboxRef: ws.AttentionInboxRef{ID: ws.MessageRefID("c-1", root), Generation: 7},
	}
}

// A page from before v0.8.7 refuses an "attention" it doesn't know, so pages get another type.
func TestAMessageGoesToTheDesktopAndToPagesUnderTwoNames(t *testing.T) {
	hub := ws.NewHub(ws.HubOptions{BadgeCount: func(context.Context) int { return 0 }})
	srv := httptest.NewServer(hub)
	defer srv.Close()
	desktop, page := dialWS(t, srv), dialWS(t, srv)
	_ = desktop.WriteJSON(map[string]any{"type": "auth", "token": "desk-tok", "client": "attention"})
	_ = page.WriteJSON(map[string]any{"type": "auth", "token": "desk-tok"})
	readJSONMap(t, desktop) // auth_ok
	readJSONMap(t, desktop) // the number
	readJSONMap(t, page)    // auth_ok

	if err := hub.BroadcastAttention(messageNote()); err != nil {
		t.Fatal(err)
	}
	hub.BroadcastAttentionControl([]ws.AttentionControlItem{{ID: "im:c-1/m1", Generation: 7, Read: true}})
	for want, got := range map[string]map[string]any{"attention": readJSONMap(t, desktop), "im:attention": readJSONMap(t, page)} {
		assertExactKeys(t, got, "type", "id", "kind", "event", "timestamp", "title", "body", "conversation", "target", "inbox_ref")
		if got["type"] != want || got["title"] != "Robin replied in #build" {
			t.Errorf("want %s: %v", want, got)
		}
	}
	if next := readJSONMap(t, desktop); next["type"] != "attention:control" {
		t.Errorf("the desktop got a second one: %v", next)
	}
}

func TestMessageAttentionIsChecked(t *testing.T) {
	if err := messageNote().Validate(); err != nil {
		t.Fatal(err)
	}
	for name, spoil := range map[string]func(*ws.MessageAttentionMessage){
		"another kind":      func(m *ws.MessageAttentionMessage) { m.Kind = "approval" },
		"an unknown event":  func(m *ws.MessageAttentionMessage) { m.Event = "reaction" },
		"no words":          func(m *ws.MessageAttentionMessage) { m.Body = "" },
		"too many words":    func(m *ws.MessageAttentionMessage) { m.Body = strings.Repeat("a", 513) },
		"nowhere to go":     func(m *ws.MessageAttentionMessage) { m.Target.EntryID = "" },
		"no conversation":   func(m *ws.MessageAttentionMessage) { m.InboxRef.ID = "im:" },
		"an inbox's number": func(m *ws.MessageAttentionMessage) { m.InboxRef.ID = "approval:1" },
	} {
		m := messageNote()
		spoil(&m)
		if m.Validate() == nil {
			t.Errorf("%s is taken", name)
		}
	}
}

func TestMessageRefs(t *testing.T) {
	for _, c := range []struct{ conv, root string }{{"c-1", ""}, {"c-1", "m-9"}} {
		if conv, root, ok := ws.ParseMessageRef(ws.MessageRefID(c.conv, c.root)); !ok || conv != c.conv || root != c.root {
			t.Errorf("%v: %q %q %v", c, conv, root, ok)
		}
	}
	for _, id := range []string{"", "im:", "approval:1", "session:s"} {
		if _, _, ok := ws.ParseMessageRef(id); ok {
			t.Errorf("%q is a conversation", id)
		}
	}
}

// Before v0.8.7 such a name refused the whole notification: an approval that nobody heard of.
func TestAnySessionNameCanBeShown(t *testing.T) {
	long := strings.Repeat("n", 140)
	for name, want := range map[string]string{
		"Tidy the importer": "Tidy the importer",
		long:                long[:ws.AttentionSessionNameMax],
		"/tmp/notes check":  "",
		"  two\n lines ":    "two lines",
		"":                  "",
	} {
		got := ws.AttentionSessionName(name)
		if got != want {
			t.Errorf("%q: %q, want %q", name, got, want)
		}
		if got != "" && !ws.IsSafeAttentionSessionName(got) {
			t.Errorf("%q isn't safe to show", got)
		}
	}
}
