package session

import (
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

const botDisplayKey = "__gian_bot_display_text"

// Web replaces data rather than merging it. Keep the user event's badges,
// context and file references, but never copy prompt input into the projection.
func botUserDisplay(text string, raw map[string]any) *EventDisplay {
	data := map[string]any{"text": omitAttachmentLabels(text, raw["attachments"])}
	for _, key := range []string{"origin", "delivery_id", "scheduled_task", "attachments", "context_items", "composer_document", "translation"} {
		if value, ok := raw[key]; ok {
			data[key] = value
		}
	}
	var files []any
	addFile := func(item map[string]any) {
		if item["type"] == "localFile" || item["type"] == "localImage" {
			files = append(files, item)
		}
	}
	switch items := raw["input"].(type) {
	case []proxy.InputItem:
		for _, item := range items {
			if item.Type == "localFile" || item.Type == "localImage" {
				files = append(files, item)
			}
		}
	case []map[string]any:
		for _, item := range items {
			addFile(item)
		}
	case []any:
		for _, item := range items {
			m, _ := item.(map[string]any)
			addFile(m)
		}
	}
	if len(files) > 0 {
		data["input"] = files
	}
	// "message" would select the assistant renderer before the user branch.
	return &EventDisplay{Type: "user_message", Data: data}
}

// IM appends file labels after the body and folder references. Remove one
// trailing label per rendered card, not matching words in the user's message.
// With only cards, Web renders the attachments without a text block.
func omitAttachmentLabels(text string, attachments any) string {
	const prefix = "Attachment: "
	if attachments == nil || !strings.Contains(text, prefix) {
		return text
	}
	cards := make(map[string]int)
	add := func(a map[string]any) {
		if size, ok := a["size"]; ok {
			switch size.(type) {
			case int, int64, float64: // Host file size or hydrated JSON number.
			default:
				return
			}
		}
		name, _ := a["name"].(string)
		url, _ := a["url"].(string)
		_, hasMIME := a["mime"].(string)
		if name != "" && url != "" && hasMIME {
			cards[name]++
		}
	}
	switch items := attachments.(type) {
	case []map[string]any:
		for _, item := range items {
			add(item)
		}
	case []any:
		for _, item := range items {
			a, _ := item.(map[string]any)
			add(a)
		}
	}
	if len(cards) == 0 {
		return text
	}
	lines := strings.Split(text, "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		name, label := strings.CutPrefix(lines[i], prefix)
		if !label && lines[i] != "Attachment" {
			break
		}
		if label && cards[name] > 0 {
			cards[name]--
			lines = append(lines[:i], lines[i+1:]...)
		}
	}
	return strings.Join(lines, "\n")
}
