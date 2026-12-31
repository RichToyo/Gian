package imv2

import (
	"fmt"
	"regexp"
	"strings"
	"unicode/utf16"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

const (
	noteTextUnits  = 240
	noteNameUnits  = 100
	noteSourceSize = 4000 // bytes of a message that are looked at
)

// describeMessage makes the notification for a message: who wrote it and where, and a line of it.
func (r *Runtime) describeMessage(conv contract.Conversation, members []contract.Member, msg contract.Message, class string, snap runtimeSnapshot) ws.MessageAttentionMessage {
	b := &PABridge{rt: r}
	name := func(actor map[string]any) string {
		n, _ := actor["name"].(string)
		return cutUnits(displaySearchText(n), noteNameUnits)
	}
	sender := name(b.actorFromContractActor(msg.Sender, members, snap))
	if sender == "" {
		sender = "Somebody"
	}
	title, place := sender, sender
	if conv.Kind != contract.DM {
		place = cutUnits(displaySearchText(conv.Name), noteNameUnits)
		if place = "#" + strings.TrimPrefix(place, "#"); place == "#" {
			place = "a channel"
		}
		switch class {
		case messageMention:
			title = sender + " mentioned you in " + place
		case messageReply:
			title = sender + " replied in " + place
		default:
			title = sender + " in " + place
		}
	}
	target := ws.ChannelEntryAttentionTarget{Type: "channel_entry", ChannelID: conv.ID, Epoch: "1", EntryID: msg.ID}
	if msg.RootID != "" {
		root := msg.RootID
		target.RootID = &root
		place = "Thread in " + place
		if conv.Kind == contract.DM {
			place = "Thread with " + sender
		}
	}
	return ws.MessageAttentionMessage{
		Type: "attention", ID: "im:" + msg.ID, Kind: "message", Event: class, Timestamp: msg.CreatedAt.UnixMilli(),
		Title: title, Body: noteText(msg), Conversation: place, Target: target,
		InboxRef: ws.AttentionInboxRef{ID: ws.MessageRefID(conv.ID, msg.RootID), Generation: int(msg.Seq)},
	}
}

// noteText is a message as one short line without markdown and secrets.
func noteText(msg contract.Message) string {
	body := msg.Body
	if len(body) > noteSourceSize {
		body = strings.ToValidUTF8(body[:noteSourceSize], "")
	}
	if text := cutUnits(displaySearchText(withoutSecrets(withoutMarkdown(body))), noteTextUnits); text != "" && text != "[Attachment]" {
		return text
	}
	images := 0
	for _, file := range msg.Attachments {
		if attachmentKindFromRef(file) == "image" {
			images++
		}
	}
	switch n := len(msg.Attachments); {
	case n == 0:
		return "Sent a message"
	case n == 1 && images == 1:
		return "Sent an image"
	case n == images:
		return fmt.Sprintf("Sent %d images", n)
	case n == 1:
		return "Sent a file"
	default:
		return fmt.Sprintf("Sent %d files", n)
	}
}

func cutUnits(text string, most int) string {
	units := 0
	for i, r := range text {
		if units += max(1, utf16.RuneLen(r)); units > most {
			// Leave room for the mark that says there is more.
			cut := []rune(text[:i])
			return strings.TrimRight(string(cut[:max(0, len(cut)-1)]), " ") + "…"
		}
	}
	return text
}

var markdownMarks = []struct {
	find *regexp.Regexp
	with string
}{
	{regexp.MustCompile("(?m)^[ \t]*(?:```|~~~).*$"), ""},                                           // around code
	{regexp.MustCompile(`(?m)^[ \t]*(?:[-*_][ \t]*){3,}$`), ""},                                     // a line across
	{regexp.MustCompile(`(?m)^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)*\|?$`), ""}, // under a table's head
	{regexp.MustCompile(`(?m)^[ \t]*(?:>[ \t]?)+`), ""},
	{regexp.MustCompile(`(?m)^[ \t]*#{1,6}[ \t]+`), ""},
	{regexp.MustCompile(`(?m)^[ \t]*[-*+][ \t]+(?:\[[ xX]\][ \t]+)?`), ""},
	{regexp.MustCompile(`(?m)^[ \t]*\|[ \t]*|[ \t]*\|[ \t]*$`), ""},
	{regexp.MustCompile(`!\[([^\]\n]*)\]\([^)\n]*\)`), "$1"},
	{regexp.MustCompile(`\[([^\]\n]+)\]\([^)\n]*\)`), "$1"},
	{regexp.MustCompile(`<((?:https?://|mailto:)[^>\s]+)>`), "$1"},
	{regexp.MustCompile("`+([^`\n]+)`+"), "$1"},
	{regexp.MustCompile(`\*\*([^*\n]+)\*\*`), "$1"},
	{regexp.MustCompile(`(^|[^\w])__([^_\n]+)__([^\w]|$)`), "$1$2$3"},
	{regexp.MustCompile(`~~([^~\n]+)~~`), "$1"},
	{regexp.MustCompile(`(^|[^\w*])\*([^*\s][^*\n]*)\*([^\w*]|$)`), "$1$2$3"},
	{regexp.MustCompile(`(^|[^\w])_([^_\s][^_\n]*)_([^\w]|$)`), "$1$2$3"},
	{regexp.MustCompile(`\\([\\*_#\[\]()>~|+.!-])`), "$1"},
}

func withoutMarkdown(text string) string {
	text = strings.ReplaceAll(text, "\r\n", "\n")
	for _, mark := range markdownMarks {
		text = mark.find.ReplaceAllString(text, mark.with)
	}
	return text
}

// ordinaryWord is a word after one that also announces a credential: "a basic question".
var ordinaryWord = regexp.MustCompile(`\b([Bb]asic|[Tt]oken|[Bb]earer) ([a-z]{1,15})\b`)

// withoutSecrets hides what looks like a credential, by the rules for approvals and errors.
func withoutSecrets(text string) string {
	const keep = rune(0xE000) // for private use, so not in a message
	text = ordinaryWord.ReplaceAllString(text, "${1}"+string(keep)+"${2}")
	return strings.ReplaceAll(proxy.RedactApprovalText(text), string(keep), " ")
}
