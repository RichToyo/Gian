package pa

import (
	"encoding/json"
	"strings"
	"time"
)

type storedEvent PAEvent

// MarshalJSON keeps the storage model (including its ISO timestamp) separate from BotEvent.
func (ev PAEvent) MarshalJSON() ([]byte, error) {
	var payload map[string]any
	if json.Unmarshal(ev.Payload, &payload) != nil || payload == nil {
		payload = map[string]any{}
		ev.Payload = json.RawMessage("{}")
	} else {
		mutated := false
		for _, pair := range [][2]string{
			{"delivery_id", "deliveryId"},
			{"channel_kind", "channelKind"},
			{"channel_name", "channelName"},
			{"channel_id", "channelId"},
			{"thread_root_id", "threadRootId"},
		} {
			if _, exists := payload[pair[1]]; !exists {
				if v, ok := payload[pair[0]].(string); ok && strings.TrimSpace(v) != "" {
					payload[pair[1]] = v
					mutated = true
				}
			}
		}
		if ev.TurnSource == "dm" {
			_, hasKind := payload["channelKind"]
			_, hasName := payload["channelName"]
			if !hasKind && !hasName {
				payload["channelKind"] = "dm"
				mutated = true
			}
		}
		if mutated {
			if b, err := json.Marshal(payload); err == nil {
				ev.Payload = b
			}
		}
	}
	key := ev.ID
	for _, field := range []string{"client_key", "clientKey", "key", "delivery_id", "deliveryId"} {
		if s, ok := payload[field].(string); ok && strings.TrimSpace(s) != "" {
			key = s
			break
		}
	}
	source := "system"
	switch {
	case ev.TurnSource == "schedule" || ev.TurnSource == "automation":
		source = "schedule"
	case ev.TurnSource == "connector":
		source = "connector"
	case ev.Kind == "bot.message" || ev.Kind == "owner_message" || ev.Kind == "user_message" || ev.Kind == "dm_message" || ev.Kind == "message" && ev.TurnSource == "dm":
		source = "user"
		ev.Kind = "message"
	case strings.HasPrefix(ev.Kind, "worker.") || ev.AssignmentID != "":
		source = "worker"
	case strings.HasPrefix(ev.Kind, "schedule"):
		source = "schedule"
	case strings.HasPrefix(ev.Kind, "connector"):
		source = "connector"
	}
	created := parseISOToUnixMilli(ev.CreatedAt)
	wake, ok := payload["wake"].(bool)
	if !ok {
		wake = source == "user"
	}
	state := ev.deliveryState
	if state == "" {
		state, _ = payload["delivery_state"].(string)
	}
	if state == "" {
		state, _ = payload["state"].(string)
	}
	if state == "" {
		state, _ = payload["delivery"].(string)
	}
	if state == "" {
		state = "seen"
		if payload["queue_id"] != nil {
			state = "queued"
		}
	}
	delivery := "seen"
	var seen *int64
	switch state {
	case "queued", "pending", "failed":
		delivery = state
	case "dispatching", "ambiguous", deliveryHeldRetry, deliverySending:
		delivery = "pending"
	case "pre_dispatch_failed", deliveryUndeliverable:
		delivery = "failed"
	default:
		seen = &created
	}
	var job *string
	if ev.JobID != "" {
		job = &ev.JobID
	}
	return json.Marshal(struct {
		storedEvent
		Key      string  `json:"key"`
		Source   string  `json:"source"`
		Delivery string  `json:"delivery"`
		Seen     *int64  `json:"seenAt"`
		Created  int64   `json:"createdAt"`
		Job      *string `json:"jobId"`
		State    string  `json:"state"`
		Wake     bool    `json:"wake"`
		Error    any     `json:"error"`
	}{storedEvent(ev), key, source, delivery, seen, created, job, state, wake, payload["error"]})
}

func (ev *PAEvent) UnmarshalJSON(b []byte) error {
	v := struct {
		*storedEvent
		Created json.RawMessage `json:"createdAt"`
	}{storedEvent: (*storedEvent)(ev)}
	if err := json.Unmarshal(b, &v); err != nil {
		return err
	}
	if len(v.Created) == 0 {
		return nil
	}
	var ms int64
	if json.Unmarshal(v.Created, &ms) == nil {
		ev.CreatedAt = time.UnixMilli(ms).UTC().Format(time.RFC3339Nano)
		return nil
	}
	return json.Unmarshal(v.Created, &ev.CreatedAt)
}
