package im

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

// Typed outbound WebSocket broadcast frames for Unified Local + Company IM.
// All frames are delivered to full-mode clients on M1's ws.Hub (and never to
// Desktop attention-only sockets, which enforce an explicit allowlist).

type WSChangedEvent struct {
	Type           string `json:"type"`
	Scope          string `json:"scope"`
	ConversationID string `json:"conversation_id,omitempty"`
	Revision       uint64 `json:"revision"`
}

type WSStatusEvent struct {
	Type   string `json:"type"`
	Status Status `json:"status"`
}

type WSMessageEvent struct {
	Type           string         `json:"type"`
	ConversationID string         `json:"conversation_id"`
	Message        Message        `json:"message"`
	Delivery       DeliveryStatus `json:"delivery"`
}

type WSMessageUpdatedEvent struct {
	Type           string  `json:"type"`
	ConversationID string  `json:"conversation_id"`
	Message        Message `json:"message"`
}

type WSConversationEvent struct {
	Type         string       `json:"type"`
	Conversation Conversation `json:"conversation"`
}

type WSMemberEvent struct {
	Type   string `json:"type"`
	Member Member `json:"member"`
	Reason string `json:"reason"`
}

type WSReadEvent struct {
	Type       string     `json:"type"`
	ReadCursor ReadCursor `json:"read_cursor"`
}

type WSReactionEvent struct {
	Type           string     `json:"type"`
	ConversationID string     `json:"conversation_id"`
	MessageID      string     `json:"message_id"`
	Reactions      []Reaction `json:"reactions"`
}

type WSReceiptEvent struct {
	Type           string  `json:"type"`
	ConversationID string  `json:"conversation_id"`
	Receipt        Receipt `json:"receipt"`
}

type WSWorkingBarEvent struct {
	Type  string           `json:"type"`
	Items []WorkingBarItem `json:"items"`
}

type WSLaterEvent struct {
	Type  string      `json:"type"`
	Items []LaterItem `json:"items"`
}

type WSDraftsEvent struct {
	Type   string  `json:"type"`
	Drafts []Draft `json:"drafts"`
}

type WSHomeEvent struct {
	Type  string     `json:"type"`
	Items []HomeItem `json:"items"`
}

// decodeStrictWSCommand enforces strict JSON decoding (DisallowUnknownFields +
// trailing-token check) on inbound `im:*` WebSocket commands (P2-3).
func decodeStrictWSCommand(raw json.RawMessage, dst any) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return err
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		return errors.New("unexpected trailing JSON token")
	}
	return nil
}

// RegisterWSCommands registers all `im:*` full-mode client->server commands on M1's ws.Hub.
// Mutating commands enforce strict field presence and emit canonical state frames before
// Hub replies with `operation:result` (01-ui-desktop-contract.md §3.1, P2-3).
func (s *Service) RegisterWSCommands(hub *ws.Hub) {
	if hub == nil {
		return
	}

	hub.RegisterCommand("im:subscribe", false, func(ctx context.Context, client *ws.Client, raw json.RawMessage) (any, error) {
		var cmd struct {
			Type      string `json:"type"`
			RequestID string `json:"request_id,omitempty"`
		}
		if err := decodeStrictWSCommand(raw, &cmd); err != nil {
			return nil, &ws.CommandError{Code: string(HostErrInvalidArgument), Message: "invalid im:subscribe payload"}
		}
		st, err := s.Status(ctx)
		if err != nil {
			return nil, toWSCommandError(err)
		}
		return map[string]any{
			"status":   st,
			"revision": s.Revision(),
		}, nil
	})

	hub.RegisterCommand("im:send", true, func(ctx context.Context, client *ws.Client, raw json.RawMessage) (any, error) {
		var cmd struct {
			Type              string   `json:"type"`
			RequestID         string   `json:"request_id,omitempty"`
			ConversationID    *string  `json:"conversation_id"`
			Body              *string  `json:"body"`
			RootID            *string  `json:"root_id,omitempty"`
			Mentions          []string `json:"mentions,omitempty"`
			AlsoSendToChannel bool     `json:"also_send_to_channel,omitempty"`
			ClientMsgID       string   `json:"client_msg_id,omitempty"`
		}
		if err := decodeStrictWSCommand(raw, &cmd); err != nil || cmd.ConversationID == nil || cmd.Body == nil {
			return nil, &ws.CommandError{Code: string(HostErrInvalidArgument), Message: "invalid im:send payload"}
		}
		res, err := s.SendMessage(ctx, *cmd.ConversationID, SendInput{
			Body:              *cmd.Body,
			RootID:            cmd.RootID,
			Mentions:          cmd.Mentions,
			AlsoSendToChannel: cmd.AlsoSendToChannel,
			ClientMsgID:       cmd.ClientMsgID,
		})
		if err != nil {
			return nil, toWSCommandError(err)
		}
		return res, nil
	})

	hub.RegisterCommand("im:mark_read", true, func(ctx context.Context, client *ws.Client, raw json.RawMessage) (any, error) {
		var cmd struct {
			Type              string  `json:"type"`
			RequestID         string  `json:"request_id,omitempty"`
			ConversationID    *string `json:"conversation_id"`
			LastReadMessageID *string `json:"last_read_message_id"`
		}
		if err := decodeStrictWSCommand(raw, &cmd); err != nil || cmd.ConversationID == nil || cmd.LastReadMessageID == nil {
			return nil, &ws.CommandError{Code: string(HostErrInvalidArgument), Message: "invalid im:mark_read payload"}
		}
		res, err := s.MarkRead(ctx, *cmd.ConversationID, *cmd.LastReadMessageID)
		if err != nil {
			return nil, toWSCommandError(err)
		}
		return res, nil
	})

	hub.RegisterCommand("im:react", true, func(ctx context.Context, client *ws.Client, raw json.RawMessage) (any, error) {
		var cmd struct {
			Type           string  `json:"type"`
			RequestID      string  `json:"request_id,omitempty"`
			ConversationID *string `json:"conversation_id"`
			MessageID      *string `json:"message_id"`
			Emoji          *string `json:"emoji"`
			On             *bool   `json:"on"`
		}
		if err := decodeStrictWSCommand(raw, &cmd); err != nil || cmd.ConversationID == nil || cmd.MessageID == nil || cmd.Emoji == nil || cmd.On == nil {
			return nil, &ws.CommandError{Code: string(HostErrInvalidArgument), Message: "invalid im:react payload"}
		}
		reactions, err := s.ToggleReaction(ctx, *cmd.ConversationID, *cmd.MessageID, *cmd.Emoji, *cmd.On)
		if err != nil {
			return nil, toWSCommandError(err)
		}
		return map[string]any{"reactions": reactions}, nil
	})

	hub.RegisterCommand("im:save_draft", true, func(ctx context.Context, client *ws.Client, raw json.RawMessage) (any, error) {
		var cmd struct {
			DraftCondition
			Type           string  `json:"type"`
			RequestID      string  `json:"request_id,omitempty"`
			ConversationID *string `json:"conversation_id"`
			RootID         *string `json:"root_id,omitempty"`
			Body           *string `json:"body"`
		}
		if err := decodeStrictWSCommand(raw, &cmd); err != nil || cmd.ConversationID == nil || cmd.Body == nil {
			return nil, &ws.CommandError{Code: string(HostErrInvalidArgument), Message: "invalid im:save_draft payload"}
		}
		var revision int64
		drafts, err := s.saveDraft(ctx, *cmd.ConversationID, cmd.RootID, *cmd.Body, cmd.DraftCondition, &revision)
		if conflict, ok := err.(*DraftConflict); ok {
			return nil, &ws.CommandError{Code: conflict.Code, Message: conflict.Error()}
		}
		if err != nil {
			return nil, toWSCommandError(err)
		}
		return map[string]any{"drafts": drafts, "revision": revision}, nil
	})

	hub.RegisterCommand("im:set_later", true, func(ctx context.Context, client *ws.Client, raw json.RawMessage) (any, error) {
		var cmd struct {
			Type           string  `json:"type"`
			RequestID      string  `json:"request_id,omitempty"`
			ConversationID *string `json:"conversation_id"`
			MessageID      *string `json:"message_id"`
			Saved          *bool   `json:"saved"`
		}
		if err := decodeStrictWSCommand(raw, &cmd); err != nil || cmd.ConversationID == nil || cmd.MessageID == nil || cmd.Saved == nil {
			return nil, &ws.CommandError{Code: string(HostErrInvalidArgument), Message: "invalid im:set_later payload"}
		}
		items, err := s.SetLater(ctx, *cmd.ConversationID, *cmd.MessageID, *cmd.Saved)
		if err != nil {
			return nil, toWSCommandError(err)
		}
		return map[string]any{"items": items}, nil
	})

	hub.RegisterCommand("im:retry_dispatch", true, func(ctx context.Context, client *ws.Client, raw json.RawMessage) (any, error) {
		var cmd struct {
			Type           string  `json:"type"`
			RequestID      string  `json:"request_id,omitempty"`
			ConversationID *string `json:"conversation_id"`
			MessageID      *string `json:"message_id"`
			BotMemberID    *string `json:"bot_member_id"`
		}
		if err := decodeStrictWSCommand(raw, &cmd); err != nil || cmd.ConversationID == nil || cmd.MessageID == nil || cmd.BotMemberID == nil {
			return nil, &ws.CommandError{Code: string(HostErrInvalidArgument), Message: "invalid im:retry_dispatch payload"}
		}
		receipts, err := s.RetryDispatch(ctx, *cmd.ConversationID, *cmd.MessageID, *cmd.BotMemberID)
		if err != nil {
			return nil, toWSCommandError(err)
		}
		return map[string]any{"receipts": receipts}, nil
	})
}

func toWSCommandError(err error) error {
	var he *HostError
	if errors.As(err, &he) {
		return &ws.CommandError{
			Code:    string(he.Code),
			Message: string(he.Code),
		}
	}
	mapped := MapServerErrorToHostError(err)
	return &ws.CommandError{
		Code:    string(mapped.Code),
		Message: string(mapped.Code),
	}
}
