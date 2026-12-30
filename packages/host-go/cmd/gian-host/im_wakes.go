package main

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strings"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// imBotWakeAdapter bridges Local/Company IM bot wakes -> pa.Engine.
type imBotWakeAdapter struct {
	pa      *pa.Engine
	store   *sqlite.DB
	tracker *imWakeTracker
	logger  *slog.Logger
}

func (a *imBotWakeAdapter) WakeBot(ctx context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
	if a == nil || a.pa == nil {
		return im.BotWakeResult{}, fmt.Errorf("pa engine unavailable")
	}
	botID := strings.TrimSpace(req.LocalBotID)
	if botID == "" {
		botID = strings.TrimSpace(req.BotMember.LocalBotID)
	}
	if botID == "" {
		return im.BotWakeResult{}, fmt.Errorf("im bot wake missing local_bot_id")
	}
	_ = a.pa.SetChannelEpochReady(ctx, botID, true)

	botMemberID := strings.TrimSpace(req.BotMember.ID)
	if botMemberID == "" {
		botMemberID = "bot_" + botID
	}
	msgReq, rootID, msgIDs, err := imBotMessage(ctx, a.store, req)
	if err != nil {
		return im.BotWakeResult{}, err
	}
	msgReq.DeliveryID = cmp.Or(req.DeliveryID, uuid.NewString())
	msgReq.OwnerIM = isSelfMemberID(req.Message.SenderMemberID, req.SelfMemberID)
	wakeTok, busyPolicy := a.tracker.BeginWakeWithPolicy(botID, botMemberID, req.Conversation.ID, req.Conversation.Kind, rootID, msgIDs, msgReq.DeliveryID, msgReq.OwnerIM)
	msgReq.Busy = busyPolicy
	msgReq.MaySteer = func(ctx context.Context, turnID string) bool {
		return a.tracker.inThread(ctx, a.store, botID, turnID, imWritebackTarget{convID: req.Conversation.ID, rootID: rootID})
	}

	ctx = imWakeContext(ctx, botID, msgReq.DeliveryID, req)
	deliv, err := a.pa.SendBotMessage(ctx, botID, msgReq)
	if err != nil {
		a.tracker.CancelWake(wakeTok)
		if a.logger != nil {
			a.logger.Warn("im bot wake dispatch failed", "bot_id", botID, "intent_id", req.IntentID, "error", err)
		}
		return im.BotWakeResult{}, err
	}
	a.tracker.BindDelivery(wakeTok, deliv)

	return wakeReceipt(deliv), nil
}

func imWakeContext(ctx context.Context, botID, deliveryID string, req im.BotWakeRequest) context.Context {
	if len(req.Items) > 0 && req.Conversation.ID == req.Message.ConversationID {
		ctx = session.WithIMAttachments(ctx, deliveryID, req.Conversation.ID, req.Items)
	}
	return pa.WithBotWakeDisplay(ctx, botID, imDisplayText(req))
}

// imBotMessage writes down for an assistant what a wake is about. The caller adds how it is sent.
func imBotMessage(ctx context.Context, store *sqlite.DB, req im.BotWakeRequest) (msgReq pa.BotMessageRequest, rootID string, msgIDs []string, err error) {
	text := strings.TrimSpace(req.PromptEnvelope)
	if text == "" {
		msgs := req.Messages
		if len(msgs) == 0 {
			msgs = []im.Message{req.Message}
		}
		text = im.FormatWakeEnvelope(req.Conversation, msgs, req.CoalescedCount, req.TruncatedCount, req.DeliveredAt)
	}
	if req.Message.RootID != nil && strings.TrimSpace(*req.Message.RootID) != "" {
		rootID = strings.TrimSpace(*req.Message.RootID)
	}
	msgIDs = make([]string, 0, len(req.Messages)+1)
	for _, m := range req.Messages {
		if m.ID != "" {
			msgIDs = append(msgIDs, m.ID)
		}
	}
	if req.Message.ID != "" {
		msgIDs = append(msgIDs, req.Message.ID)
	}
	var fields pa.BotMessageRequest
	if store != nil && req.Message.ID != "" && !req.IsRemote {
		if fields, err = composerFields(ctx, store, req.Message.ID); err != nil {
			return msgReq, rootID, msgIDs, err
		}
	}

	items := fields.Items
	if len(req.Items) > 0 {
		items = append(items, req.Items...)
	}
	triggerMsgID := strings.TrimSpace(req.Message.ID)
	if triggerMsgID == "" && len(msgIDs) > 0 {
		triggerMsgID = msgIDs[0]
	}
	msgReq = pa.BotMessageRequest{
		IMWake:           true,
		Text:             text,
		Items:            items,
		ContextItems:     fields.ContextItems,
		ComposerDocument: fields.ComposerDocument,
		TriggerMsgID:     triggerMsgID,
	}
	if req.Conversation.Kind == im.ConversationKindDM {
		msgReq.TurnSource = "dm"
		msgReq.TriggerKind = "dm"
	} else {
		msgReq.TurnSource = "channel"
		msgReq.TriggerKind = "channel"
		msgReq.ChannelID = req.Conversation.ID
		if req.Conversation.Name != nil && strings.TrimSpace(*req.Conversation.Name) != "" {
			msgReq.ChannelName = strings.TrimSpace(*req.Conversation.Name)
		}
		msgReq.Epoch = "1"
		if rootID != "" {
			msgReq.TurnSource = "thread"
			msgReq.RootID = rootID
		}
	}
	return msgReq, rootID, msgIDs, nil
}

// composerFields reads what the composer stored next to a message.
func composerFields(ctx context.Context, store *sqlite.DB, messageID string) (fields pa.BotMessageRequest, err error) {
	var payload string
	if err := store.Reader().QueryRowContext(ctx, "SELECT COALESCE((SELECT payload FROM im_local_composers WHERE message_id=?),'')", messageID).Scan(&payload); err != nil || payload == "" {
		return fields, err
	}
	err = json.Unmarshal([]byte(payload), &fields)
	return fields, err
}

func wakeReceipt(deliv pa.DeliveryResult) im.BotWakeResult {
	phase := im.PhaseWorking
	var dispatch *im.DispatchState
	if deliv.State == "queued" || deliv.State == "pending" {
		phase = im.PhasePickedUp
	}
	if deliv.State == "queued" {
		q := im.DispatchQueued
		dispatch = &q
	}
	return im.BotWakeResult{
		Phase:        &phase,
		Dispatch:     dispatch,
		StatusDetail: deliv.DeliveryID,
	}
}
