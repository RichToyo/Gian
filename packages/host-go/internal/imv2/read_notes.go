package imv2

import (
	"fmt"
	"path/filepath"
	"strings"

	"github.com/RichToyo/Gian-IM/pkg/contract"
)

// What an assistant reads in place of what a message's text doesn't say.
const (
	deletedMessageNote = "[Message deleted]"

	maxAttachmentNotes     = 10 // per message
	maxAttachmentNameRunes = 120
)

// attachmentNote says what an attachment is: its kind, name and size.
func attachmentNote(att contract.AttachmentRef) string {
	kind := "File"
	if attachmentKindFromRef(att) == "image" {
		kind = "Image"
	}
	note := kind + ": " + attachmentNoteName(att)
	if att.Size > 0 {
		note += " (" + formatByteSize(att.Size) + ")"
	}
	return "[" + note + "]"
}

// attachmentNoteName is the file's name on one line. Whoever sent the file
// chose the name, so it can be anything.
func attachmentNoteName(att contract.AttachmentRef) string {
	name := strings.Join(strings.Fields(strings.ReplaceAll(att.Name, "\\", "/")), " ")
	if name = filepath.Base(name); name == "." || name == ".." || name == "/" {
		name = strings.TrimSpace(att.ID)
	}
	if runes := []rune(name); len(runes) > maxAttachmentNameRunes {
		name = string(runes[:maxAttachmentNameRunes]) + "…"
	}
	return name
}

func moreAttachmentsNote(n int) string {
	if n == 1 {
		return "[1 more attachment]"
	}
	return fmt.Sprintf("[%d more attachments]", n)
}

func formatByteSize(n int64) string {
	switch {
	case n >= 1<<20:
		return fmt.Sprintf("%.1f MB", float64(n)/(1<<20))
	case n >= 1<<10:
		return fmt.Sprintf("%d KB", (n+1<<9)>>10)
	case n == 1:
		return "1 byte"
	default:
		return fmt.Sprintf("%d bytes", n)
	}
}
