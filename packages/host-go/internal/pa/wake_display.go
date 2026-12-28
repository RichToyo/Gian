package pa

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
)

type wakeDisplayKey struct{ botID string }

// WithBotWakeDisplay carries a trusted caption beside the prompt, never in
// composer JSON. Scope it to the bot so nested deliveries cannot inherit it.
func WithBotWakeDisplay(ctx context.Context, botID, text string) context.Context {
	return context.WithValue(ctx, wakeDisplayKey{botID}, text)
}

func wakeDisplay(ctx context.Context, botID string) string {
	text, _ := ctx.Value(wakeDisplayKey{botID}).(string)
	return text
}

// Admission can hand us either a map or an already serialized outbox entry.
// Keep the caller's receipt untouched and preserve exact numbers in raw JSON.
func pendingWakePayload(payload any, caption string) any {
	var raw json.RawMessage
	switch p := payload.(type) {
	case map[string]any:
		if caption == "" || p["pending_text"] == nil {
			return p
		}
		out := maps.Clone(p)
		out["pending_display_text"] = caption
		return out
	case json.RawMessage:
		raw = p
	case []byte:
		raw = p
	default:
		return payload
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil {
		return payload
	}
	if pending := fields["pending_text"]; caption == "" || pending == nil || string(pending) == "null" {
		return raw
	}
	fields["pending_display_text"], _ = json.Marshal(caption)
	return fields
}

// Restore paused wakes without flattening Worker events into owner bubbles.
// Web uses the original Worker headers to link status rows and deduplicate
// them against the bot's activity feed.
func batchDisplay(batch []openEvent) string {
	if !slices.ContainsFunc(batch, func(ev openEvent) bool { return ev.str("pending_display_text") != "" }) {
		return ""
	}
	parts := make([]string, len(batch))
	hasEvents := false
	for i, ev := range batch {
		parts[i] = ev.str("pending_display_text")
		if parts[i] == "" {
			parts[i] = ev.text()
			hasEvents = hasEvents || ev.kind != "bot.message"
		}
	}
	text := strings.Join(parts, "\n\n")
	if hasEvents {
		return fmt.Sprintf("[Gian: %d items arrived]\n\n%s", len(parts), text)
	}
	return text
}
