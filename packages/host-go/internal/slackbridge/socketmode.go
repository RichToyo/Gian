package slackbridge

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// SocketModeEnvelope represents a top-level Slack Socket Mode WebSocket frame.
type SocketModeEnvelope struct {
	EnvelopeID             string          `json:"envelope_id"`
	Type                   string          `json:"type"`
	Payload                json.RawMessage `json:"payload"`
	AcceptsResponsePayload bool            `json:"accepts_response_payload"`
	Reason                 string          `json:"reason,omitempty"`
}

// EventsAPIWrapper wraps the inner event inside an events_api Socket Mode payload.
type EventsAPIWrapper struct {
	Type    string          `json:"type"`
	EventID string          `json:"event_id"`
	Event   json.RawMessage `json:"event"`
}

// SlackFile represents a file attached to a Slack message event.
type SlackFile struct {
	ID                 string `json:"id"`
	Name               string `json:"name"`
	Mimetype           string `json:"mimetype"`
	Size               int64  `json:"size"`
	URLPrivate         string `json:"url_private"`
	URLPrivateDownload string `json:"url_private_download"`
}

// SlackMessagePayload represents a nested message object inside message_changed events.
type SlackMessagePayload struct {
	Type     string      `json:"type"`
	Subtype  string      `json:"subtype"`
	User     string      `json:"user"`
	BotID    string      `json:"bot_id"`
	Text     string      `json:"text"`
	TS       string      `json:"ts"`
	ThreadTS string      `json:"thread_ts"`
	Files    []SlackFile `json:"files"`
}

// SlackReactionItem represents the target item in reaction_added / reaction_removed events.
type SlackReactionItem struct {
	Type    string `json:"type"`
	Channel string `json:"channel"`
	TS      string `json:"ts"`
}

// SlackEvent represents the union of Slack Events API fields handled by the bridge.
type SlackEvent struct {
	AppID      string `json:"app_id"`
	ReplyCount int    `json:"reply_count"`
	Username   string `json:"username"`
	BotProfile struct {
		Name string `json:"name"`
	} `json:"bot_profile"`
	history         bool
	Type            string               `json:"type"`
	Subtype         string               `json:"subtype"`
	Channel         string               `json:"channel"`
	ChannelType     string               `json:"channel_type"`
	User            string               `json:"user"`
	BotID           string               `json:"bot_id"`
	Text            string               `json:"text"`
	TS              string               `json:"ts"`
	EventTS         string               `json:"event_ts"`
	ThreadTS        string               `json:"thread_ts"`
	DeletedTS       string               `json:"deleted_ts"`
	Files           []SlackFile          `json:"files"`
	Message         *SlackMessagePayload `json:"message,omitempty"`
	PreviousMessage *SlackMessagePayload `json:"previous_message,omitempty"`
	Reaction        string               `json:"reaction"`
	Item            *SlackReactionItem   `json:"item,omitempty"`
}

// SocketModeRunner connects to Slack Socket Mode, ACKs every envelope immediately,
// dispatches events_api frames, reports live connection state, and reconnects automatically.
type SocketModeRunner struct {
	label         string
	slack         *SlackClient
	dialer        *websocket.Dialer
	logger        *slog.Logger
	onEvent       func(context.Context, SlackEvent)
	onStateChange func(state ConnectionState, lastErr string, errorCode string)
}

// NewSocketModeRunner creates a SocketModeRunner with a safe log label (never containing secrets).
func NewSocketModeRunner(
	label string,
	slackClient *SlackClient,
	logger *slog.Logger,
	onEvent func(context.Context, SlackEvent),
	onStateChange func(ConnectionState, string, string),
) *SocketModeRunner {
	if logger == nil {
		logger = slog.Default()
	}
	if label == "" {
		label = "slack-ws"
	}
	dialer := *websocket.DefaultDialer
	if slackClient != nil && slackClient.http != nil {
		if transport, ok := slackClient.http.Transport.(*http.Transport); ok {
			dialer.Proxy = transport.Proxy
		}
	}
	return &SocketModeRunner{
		label:         label,
		slack:         slackClient,
		dialer:        &dialer,
		logger:        logger,
		onEvent:       onEvent,
		onStateChange: onStateChange,
	}
}

func (r *SocketModeRunner) reportState(state ConnectionState, lastErr string, errorCode string) {
	if r.onStateChange != nil {
		r.onStateChange(state, SanitizeString(lastErr), errorCode)
	}
}

// Run blocks until ctx is cancelled, maintaining an auto-reconnecting Socket Mode connection.
func (r *SocketModeRunner) Run(ctx context.Context) error {
	backoff := time.Second
	const maxBackoff = 30 * time.Second

	for {
		if ctx.Err() != nil {
			r.reportState(ConnStateStopped, "", "")
			return ctx.Err()
		}
		r.reportState(ConnStateConnecting, "", "")
		refreshRequested, err := r.runOnce(ctx)
		if ctx.Err() != nil {
			r.reportState(ConnStateStopped, "", "")
			return ctx.Err()
		}
		if refreshRequested {
			backoff = time.Second
			continue
		}
		if err != nil {
			sanitized := SanitizeError(err)
			code := ClassifyErrorCode(err)
			r.reportState(ConnStateError, sanitized, code)
			r.logger.Warn("slack socket mode disconnected", "label", r.label, "error", sanitized, "error_code", code, "reconnect_in", backoff.String())
		}
		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			r.reportState(ConnStateStopped, "", "")
			return ctx.Err()
		case <-timer.C:
		}
		backoff *= 2
		if backoff > maxBackoff {
			backoff = maxBackoff
		}
	}
}

func (r *SocketModeRunner) runOnce(ctx context.Context) (bool, error) {
	wsURL, err := r.slack.OpenSocketModeConnection(ctx)
	if err != nil {
		return false, err
	}
	conn, _, err := r.dialer.DialContext(ctx, wsURL, nil)
	if err != nil {
		return false, err
	}
	defer conn.Close()

	stop := context.AfterFunc(ctx, func() {
		_ = conn.Close()
	})
	defer stop()

	var writeMu sync.Mutex
	ack := func(envelopeID string) error {
		if envelopeID == "" {
			return nil
		}
		writeMu.Lock()
		defer writeMu.Unlock()
		_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
		return conn.WriteJSON(map[string]string{"envelope_id": envelopeID})
	}

	r.reportState(ConnStateConnected, "", "")

	var wg sync.WaitGroup
	defer wg.Wait()

	for {
		var env SocketModeEnvelope
		if err := conn.ReadJSON(&env); err != nil {
			if ctx.Err() != nil {
				return false, ctx.Err()
			}
			return false, err
		}
		if env.EnvelopeID != "" {
			if err := ack(env.EnvelopeID); err != nil {
				return false, err
			}
		}

		switch env.Type {
		case "hello":
			r.reportState(ConnStateConnected, "", "")
			r.logger.Info("slack socket mode connected", "label", r.label)
		case "disconnect":
			r.logger.Info("slack socket mode disconnect frame received, reconnecting", "label", r.label, "reason", env.Reason)
			return true, nil
		case "events_api":
			var wrapper EventsAPIWrapper
			if err := json.Unmarshal(env.Payload, &wrapper); err != nil {
				r.logger.Warn("slack socket mode malformed events_api wrapper", "label", r.label, "error", err)
				continue
			}
			var ev SlackEvent
			if err := json.Unmarshal(wrapper.Event, &ev); err != nil {
				r.logger.Warn("slack socket mode malformed inner event", "label", r.label, "error", err)
				continue
			}
			if r.onEvent != nil {
				wg.Add(1)
				go func(event SlackEvent) {
					defer wg.Done()
					r.onEvent(ctx, event)
				}(ev)
			}
		default:
			if env.Type == "" {
				return false, errors.New("empty socket mode envelope type")
			}
		}
	}
}
