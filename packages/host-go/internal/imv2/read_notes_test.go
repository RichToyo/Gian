package imv2

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

func (f readFixture) upload(name, contentType string, size int) contract.AttachmentRef {
	f.t.Helper()
	ref, err := f.rt.uploadAttachmentBytes(context.Background(), f.conv, name, []byte(strings.Repeat("x", size)), contentType)
	if err != nil {
		f.t.Fatal(err)
	}
	return ref
}

func (f readFixture) delete(id string) {
	f.t.Helper()
	if err := f.rt.LocalClient().DeleteMessage(context.Background(), contract.DeleteMessageCmd{
		OpID: "delete-" + id, Actor: f.rt.LocalOwner(), ConversationID: f.conv, MessageID: id,
	}); err != nil {
		f.t.Fatal(err)
	}
}

// A message without text says what it is, wherever an assistant reads it.
func TestReadSaysWhatAMessageWithoutTextIs(t *testing.T) {
	for _, thread := range []bool{false, true} {
		t.Run(fmt.Sprintf("thread=%v", thread), func(t *testing.T) {
			f := newReadFixture(t)
			var root string
			var before []string
			if thread {
				root = f.send("", "", readBase, f.upload("floor plan.png", "image/png", 3*1024))
				before = []string{"[Image: floor plan.png (3 KB)]"}
			}
			at := func(n int) time.Time { return readBase.Add(time.Duration(n) * time.Second) }
			f.send("", root, at(1), f.upload("photo.jpg", "image/jpeg", 2100))
			f.send("the report", root, at(2), f.upload("report.pdf", "application/pdf", 3<<19), f.upload("notes.csv", "text/csv", 12))
			gone := f.send("the secret plan", root, at(3), f.upload("secret.png", "image/png", 10))
			f.send("only text", root, at(4))
			f.delete(gone)

			want := append(before,
				"[Image: photo.jpg (2 KB)]",
				"the report\n[File: report.pdf (1.5 MB)]\n[File: notes.csv (12 bytes)]",
				"[Message deleted]",
				"only text",
			)
			page := f.read(pa.ChannelReadRequest{RootID: root})
			wantBodies(t, bodies(page.Messages), want)
			if page.Messages[len(page.Messages)-2].ID != gone {
				t.Error("the note isn't on the deleted message")
			}
			out, err := f.driver.CallIM(context.Background(), "bot-alpha", "", "im.messages.read", map[string]any{"conversation_id": f.conv, "root_id": root})
			if err != nil {
				t.Fatal(err)
			}
			wantBodies(t, bodies(out.(im.BotChannelHistoryResponse).Messages), want)
			raw, _ := json.Marshal(page)
			if strings.Contains(string(raw), "secret") {
				t.Errorf("the page tells what was deleted: %s", raw)
			}
		})
	}
}

// The first message of a long thread comes by itself and says the same.
func TestReadSaysWhatAThreadRootWithoutTextIs(t *testing.T) {
	f := newReadFixture(t)
	root := f.send("", "", readBase, f.upload("photo.png", "image/png", 700))
	for i := 1; i <= 5; i++ {
		f.send(fmt.Sprintf("message %d", i), root, readBase.Add(time.Duration(i)*time.Second))
	}
	rootNote := func() string {
		t.Helper()
		page := f.read(pa.ChannelReadRequest{RootID: root, Limit: 3})
		wantBodies(t, bodies(page.Messages), numbered("message", 3, 5))
		if page.Root == nil {
			t.Fatal("no thread root")
		}
		return page.Root.Body
	}
	if got := rootNote(); got != "[Image: photo.png (700 bytes)]" {
		t.Errorf("root = %q", got)
	}
	f.delete(root)
	if got := rootNote(); got != "[Message deleted]" {
		t.Errorf("deleted root = %q", got)
	}
}

// Pasted text keeps its own note, beside the ones for other files.
func TestReadKeepsPastedTextBesideOtherAttachments(t *testing.T) {
	f := newReadFixture(t)
	f.send("", "", readBase, f.upload("photo.png", "image/png", 1), f.upload("pasted-text-1.txt", "text/plain", 4))
	wantBodies(t, bodies(f.read(pa.ChannelReadRequest{}).Messages), []string{
		"[Image: photo.png (1 byte)]\n[Pasted text: pasted-text-1.txt]\nxxxx\n[/Pasted text]",
	})
}

func TestReadNotesStayShortAndOnOneLine(t *testing.T) {
	f := newReadFixture(t)
	read := func(m contract.Message) string {
		left := maxReadTotalPasteBytes
		return f.driver.enrichReadMessage(context.Background(), f.conv, "bot_bot-alpha", m, &left).Body
	}
	file := func(name string) contract.Message {
		return contract.Message{Attachments: []contract.AttachmentRef{{ID: "att-1", Name: name}}}
	}
	for name, want := range map[string]string{
		"a\nb]\tc.txt":            "[File: a b] c.txt]",
		`C:\folder\plan.PNG`:      "[Image: plan.PNG]",
		"../../plan.txt":          "[File: plan.txt]",
		"":                        "[File: att-1]",
		"..":                      "[File: att-1]",
		strings.Repeat("ü", 5000): "[File: " + strings.Repeat("ü", maxAttachmentNameRunes) + "…]",
	} {
		if got := read(file(name)); got != want {
			t.Errorf("%.40q: %q, want %q", name, got, want)
		}
	}

	many := contract.Message{}
	for i := range maxAttachmentNotes + 1 {
		many.Attachments = append(many.Attachments, contract.AttachmentRef{Name: fmt.Sprintf("%d.txt", i)})
	}
	if got := read(many); strings.Count(got, "\n") != maxAttachmentNotes || !strings.HasSuffix(got, "[File: 9.txt]\n[1 more attachment]") {
		t.Errorf("many = %q", got)
	}
	many.Attachments = append(many.Attachments, contract.AttachmentRef{Name: "last.txt"})
	if got := read(many); !strings.HasSuffix(got, "\n[2 more attachments]") {
		t.Errorf("many = %q", got)
	}

	// A server that still has the text of a deleted message doesn't pass it on.
	now := readBase
	if got := read(contract.Message{Body: "the secret plan", DeletedAt: &now, Attachments: []contract.AttachmentRef{{Name: "secret.png"}}}); got != "[Message deleted]" {
		t.Errorf("deleted = %q", got)
	}
}

// What the web app shows is not touched, and search results already list the files.
func TestNotesAreOnlyInWhatAssistantsRead(t *testing.T) {
	ctx := context.Background()
	f := newReadFixture(t)
	f.send("", "", readBase, f.upload("photo.png", "image/png", 10))
	f.send("the report", "", readBase.Add(time.Second), f.upload("report.pdf", "application/pdf", 20))
	f.delete(f.send("the old report", "", readBase.Add(2*time.Second)))

	page, err := f.rt.NewPABridge().GetHistory(ctx, f.conv, "", 20)
	if err != nil {
		t.Fatal(err)
	}
	if raw, _ := json.Marshal(page); strings.Contains(string(raw), "[Image: ") || strings.Contains(string(raw), "[File: ") || strings.Contains(string(raw), deletedMessageNote) {
		t.Errorf("the web app's page has a note for assistants: %s", raw)
	}

	out, err := f.driver.CallIM(ctx, "bot-alpha", "", "im.messages.search", map[string]any{"query": "report"})
	if err != nil {
		t.Fatal(err)
	}
	items := out.(map[string]any)["items"].([]map[string]any)
	if len(items) != 1 {
		t.Fatalf("search = %v", items)
	}
	found := items[0]["message"].(WireMessage)
	if found.Body != "the report" || len(found.Attachments) != 1 || found.Attachments[0].Name != "report.pdf" || found.Attachments[0].Size != 20 {
		t.Errorf("found = %+v", found)
	}
}
