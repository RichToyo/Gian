package imv2

import (
	"testing"

	"github.com/RichToyo/Gian-IM/pkg/contract"
)

func TestBotWakeDisplayReferences(t *testing.T) {
	msg := contract.Message{Body: "Read this", Attachments: []contract.AttachmentRef{{Name: "report.pdf"}}}
	if got := wakeDisplayText(msg, msg.Body+"\n[Attachment: application/pdf (/cache/id-report.pdf)]"); got != "Read this\nAttachment: report.pdf" {
		t.Fatal(got)
	}
	msg.Body = "[Attachment]"
	if got := wakeDisplayText(msg, "[Attachment]\n[Pasted text: /cache/id]"); got != "Attachment: report.pdf" {
		t.Fatal(got)
	}
	msg.Attachments = nil
	if got := wakeDisplayText(msg, `[Folder: "/private/path/my project"]`); got != "Folder: my project" {
		t.Fatal(got)
	}
	msg.Body = "Literal text\n[Folder: \"/keep/me\"]"
	if got := wakeDisplayText(msg, msg.Body); got != msg.Body {
		t.Fatal(got)
	}
}
