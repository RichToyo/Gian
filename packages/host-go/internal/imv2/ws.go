package imv2

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

func decodeStrictWS(raw json.RawMessage, dst any) error {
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

func toWSError(err error) error {
	var ce *contract.Error
	if errors.As(err, &ce) {
		return &ws.CommandError{
			Code:    strings.ToUpper(string(ce.Code)),
			Message: sanitizeSingleLine(ce.Message, 160),
		}
	}
	return &ws.CommandError{
		Code:    string(im.HostErrUnavailable),
		Message: sanitizeErr(err),
	}
}

// RegisterWSCommands registers client->server IM WebSocket commands on hub
// backed by the V2 SDK runtime.
func (r *Runtime) RegisterWSCommands(hub *ws.Hub) {
	if hub == nil {
		return
	}

	hub.RegisterCommand("im:subscribe", false, func(_ context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var cmd struct {
			Type      string `json:"type"`
			RequestID string `json:"request_id,omitempty"`
		}
		if err := decodeStrictWS(raw, &cmd); err != nil {
			return nil, &ws.CommandError{Code: string(im.HostErrInvalidArgument), Message: "invalid im:subscribe payload"}
		}
		return map[string]any{
			"status":   r.Status(),
			"revision": r.revision.Load(),
		}, nil
	})

	hub.RegisterCommand("im:send", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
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
		if err := decodeStrictWS(raw, &cmd); err != nil || cmd.ConversationID == nil || cmd.Body == nil {
			return nil, &ws.CommandError{Code: string(im.HostErrInvalidArgument), Message: "invalid im:send payload"}
		}
		clientMsgID := strings.TrimSpace(cmd.ClientMsgID)
		if clientMsgID == "" {
			clientMsgID = uuid.NewString()
		}
		var rootID string
		if cmd.RootID != nil {
			rootID = strings.TrimSpace(*cmd.RootID)
		}
		snap := r.snapshot()
		msg, err := snap.client.SendMessage(ctx, contract.SendMessageCmd{
			ClientMsgID:    clientMsgID,
			Actor:          snap.owner,
			ConversationID: *cmd.ConversationID,
			Body:           *cmd.Body,
			RootID:         rootID,
			AlsoSend:       cmd.AlsoSendToChannel,
			Mentions:       r.buildMentions(cmd.Mentions),
		})
		if err != nil {
			return nil, toWSError(err)
		}
		delivery := im.DeliverySent
		if msg.Pending {
			delivery = im.DeliveryPending
		}
		return map[string]any{
			"message":  toWireMessage(msg),
			"delivery": delivery,
		}, nil
	})

	hub.RegisterCommand("im:mark_read", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var cmd struct {
			Type              string  `json:"type"`
			RequestID         string  `json:"request_id,omitempty"`
			ConversationID    *string `json:"conversation_id"`
			LastReadMessageID *string `json:"last_read_message_id"`
		}
		if err := decodeStrictWS(raw, &cmd); err != nil || cmd.ConversationID == nil || cmd.LastReadMessageID == nil {
			return nil, &ws.CommandError{Code: string(im.HostErrInvalidArgument), Message: "invalid im:mark_read payload"}
		}
		seq, err := r.resolveSeq(ctx, *cmd.ConversationID, *cmd.LastReadMessageID, 0)
		if err != nil {
			return nil, toWSError(err)
		}
		snap := r.snapshot()
		if err := snap.client.MarkRead(ctx, contract.MarkReadCmd{
			OpID:           uuid.NewString(),
			Actor:          snap.owner,
			ConversationID: *cmd.ConversationID,
			Seq:            seq,
		}); err != nil {
			return nil, toWSError(err)
		}
		r.cacheReadCursor(*cmd.ConversationID, contract.ReadCursor{
			ConversationID: *cmd.ConversationID,
			MemberID:       snap.owner.ID,
			Seq:            seq,
		})
		r.emitChanged("read", *cmd.ConversationID)
		return map[string]any{
			"read_cursor": map[string]any{
				"conversation_id":      *cmd.ConversationID,
				"member_id":            snap.owner.ID,
				"last_read_message_id": *cmd.LastReadMessageID,
				"seq":                  seq,
				"updated_at":           im.FormatTimestamp(time.Now()),
			},
		}, nil
	})

	hub.RegisterCommand("im:react", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var cmd struct {
			Type           string  `json:"type"`
			RequestID      string  `json:"request_id,omitempty"`
			ConversationID *string `json:"conversation_id"`
			MessageID      *string `json:"message_id"`
			Emoji          *string `json:"emoji"`
			On             *bool   `json:"on"`
		}
		if err := decodeStrictWS(raw, &cmd); err != nil || cmd.ConversationID == nil || cmd.MessageID == nil || cmd.Emoji == nil || cmd.On == nil {
			return nil, &ws.CommandError{Code: string(im.HostErrInvalidArgument), Message: "invalid im:react payload"}
		}
		reactions, err := r.setReactionAs(ctx, r.Owner(), *cmd.ConversationID, *cmd.MessageID, *cmd.Emoji, *cmd.On)
		if err != nil {
			return nil, toWSError(err)
		}
		return map[string]any{"reactions": reactions}, nil
	})

	hub.RegisterCommand("im:save_draft", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var cmd struct {
			im.DraftCondition
			Type           string  `json:"type"`
			RequestID      string  `json:"request_id,omitempty"`
			ConversationID *string `json:"conversation_id"`
			RootID         *string `json:"root_id,omitempty"`
			Body           *string `json:"body"`
		}
		if err := decodeStrictWS(raw, &cmd); err != nil || cmd.ConversationID == nil || cmd.Body == nil {
			return nil, &ws.CommandError{Code: string(im.HostErrInvalidArgument), Message: "invalid im:save_draft payload"}
		}
		var rootID string
		if cmd.RootID != nil {
			rootID = strings.TrimSpace(*cmd.RootID)
		}
		snap := r.snapshot()
		revision, err := r.saveDraft(ctx, snap, contract.SaveDraftCmd{
			OpID:           uuid.NewString(),
			Actor:          snap.owner,
			ConversationID: *cmd.ConversationID,
			RootID:         rootID,
			Body:           *cmd.Body,
		}, cmd.DraftCondition)
		if conflict, ok := err.(*im.DraftConflict); ok {
			return nil, &ws.CommandError{Code: conflict.Code, Message: conflict.Error()}
		}
		if err != nil {
			return nil, toWSError(err)
		}
		drafts, err := r.listAllDrafts(ctx, "")
		if err != nil {
			return nil, toWSError(err)
		}
		return map[string]any{"drafts": drafts, "revision": revision}, nil
	})

	hub.RegisterCommand("im:set_later", true, func(ctx context.Context, _ *ws.Client, raw json.RawMessage) (any, error) {
		var cmd struct {
			Type           string  `json:"type"`
			RequestID      string  `json:"request_id,omitempty"`
			ConversationID *string `json:"conversation_id"`
			MessageID      *string `json:"message_id"`
			Saved          *bool   `json:"saved"`
		}
		if err := decodeStrictWS(raw, &cmd); err != nil || cmd.ConversationID == nil || cmd.MessageID == nil || cmd.Saved == nil {
			return nil, &ws.CommandError{Code: string(im.HostErrInvalidArgument), Message: "invalid im:set_later payload"}
		}
		snap := r.snapshot()
		if err := snap.client.SetSaved(ctx, contract.SetSavedCmd{
			OpID:           uuid.NewString(),
			Actor:          snap.owner,
			ConversationID: *cmd.ConversationID,
			MessageID:      *cmd.MessageID,
			Saved:          *cmd.Saved,
		}); err != nil {
			return nil, toWSError(err)
		}
		items, err := r.listAllLater(ctx, "")
		if err != nil {
			return nil, toWSError(err)
		}
		return map[string]any{"items": items}, nil
	})
}
