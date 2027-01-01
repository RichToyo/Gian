package imv2

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-IM/pkg/sdk"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

// ChannelDriver adapts Runtime to pa.ChannelDriver and mcp.IMRuntime.
type ChannelDriver struct {
	rt *Runtime
}

// NewChannelDriver returns a pa.ChannelDriver / mcp.IMRuntime backed by rt.
func (r *Runtime) NewChannelDriver() *ChannelDriver {
	return &ChannelDriver{rt: r}
}

func (d *ChannelDriver) botActor(ctx context.Context, botID string) contract.Actor {
	snap := d.rt.snapshot()
	if bot, ok := d.rt.lookupLocalBot(botID); ok {
		mid := bot.MemberID
		if snap.mode == ModeRemote && isSyntheticLocalBotMemberID(bot.ID, mid) {
			mid = d.rt.EnsureLocalBotPublished(ctx, bot.ID)
		}
		return contract.Actor{Kind: contract.Bot, ID: mid, HostID: snap.localHostID}
	}
	memberID := strings.TrimSpace(botID)
	if !strings.HasPrefix(memberID, "bot_") && !strings.HasPrefix(memberID, "mem_") {
		memberID = "bot_" + memberID
	}
	return contract.Actor{Kind: contract.Bot, ID: memberID, HostID: snap.localHostID}
}

// VerifyBotConversationMembership implements mcp.IMVerifier for IM V2 conversations.
func (d *ChannelDriver) VerifyBotConversationMembership(ctx context.Context, botID, conversationID string) error {
	if d == nil || d.rt == nil {
		return errors.New("IM V2 runtime unavailable")
	}
	if _, err := d.resolveConversation(ctx, botID, conversationID); err != nil {
		return err
	}
	return nil
}

// VerifyBotMessageMembership implements mcp.IMVerifier for IM V2 messages.
func (d *ChannelDriver) VerifyBotMessageMembership(ctx context.Context, botID, messageID string) error {
	if d == nil || d.rt == nil {
		return errors.New("IM V2 runtime unavailable")
	}
	messageID = normalizeEnvelopeMessageID(messageID)
	actor := d.botActor(ctx, botID)
	botCtx := sdk.WithAsBot(ctx, actor.ID)
	convID, err := d.rt.findMessageConversationAs(botCtx, messageID)
	if err != nil {
		return fmt.Errorf("message %q not found", messageID)
	}
	return d.VerifyBotConversationMembership(ctx, botID, convID)
}

// CheckChannelEntryOwnership implements mcp.IMVerifier for IM V2 channel/thread entries.
func (d *ChannelDriver) CheckChannelEntryOwnership(ctx context.Context, botID, targetID string, live pa.TurnOrigin) (found bool, owns bool, err error) {
	targetID = normalizeEnvelopeMessageID(targetID)
	if d == nil || d.rt == nil || targetID == "" {
		return false, false, nil
	}
	actor := d.botActor(ctx, botID)
	botCtx := sdk.WithAsBot(ctx, actor.ID)
	snap := d.rt.snapshot()
	if live.ChannelID != "" {
		if msg, gErr := snap.client.GetMessage(botCtx, live.ChannelID, targetID); gErr == nil {
			if live.RootID != "" && targetID != live.RootID && msg.RootID != live.RootID {
				return true, false, nil
			}
			return true, true, nil
		}
	}
	if otherConv, fErr := d.rt.findMessageConversationAs(botCtx, targetID); fErr == nil && otherConv != "" {
		return true, otherConv == live.ChannelID, nil
	}
	return false, false, nil
}

func (d *ChannelDriver) resolveConversation(ctx context.Context, botID, convID string) (contract.Conversation, error) {
	actor := d.botActor(ctx, botID)
	snap := d.rt.snapshot()
	botCtx := sdk.WithAsBot(ctx, actor.ID)
	convID = strings.TrimSpace(convID)
	if convID == "" {
		conv, _, err := d.rt.openOrCreateDM(ctx, actor.ID, false)
		if err != nil {
			return contract.Conversation{}, mapSDKErrorToPA(err)
		}
		return conv, nil
	}
	conv, err := snap.client.GetConversation(botCtx, convID)
	if err != nil {
		return contract.Conversation{}, mapSDKErrorToPA(err)
	}
	members, err := snap.client.ListMembers(botCtx, convID)
	if err != nil {
		return contract.Conversation{}, mapSDKErrorToPA(err)
	}
	if !slices.ContainsFunc(members, func(m contract.Member) bool { return m.Actor.ID == actor.ID }) {
		return contract.Conversation{}, fmt.Errorf("%w: bot is not a member of conversation %s", pa.ErrPermissionDenied, convID)
	}
	return conv, nil
}

// ReadChannel implements pa.ChannelDriver. It returns the newest page, or the
// one before req.Cursor or around req.Around. A thread's root is its first
// message, so it is on the oldest page; a read that starts at a newer page of a
// thread gets it in Root as well.
func (d *ChannelDriver) ReadChannel(ctx context.Context, req pa.ChannelReadRequest) (any, error) {
	conv, err := d.resolveConversation(ctx, req.BotID, req.ChannelID)
	if err != nil {
		return nil, err
	}
	actor := d.botActor(ctx, req.BotID)
	rootID := normalizeEnvelopeMessageID(req.RootID)
	cursor := normalizeEnvelopeMessageID(req.Cursor)
	around := normalizeEnvelopeMessageID(req.Around)
	page, start, rootMsg, err := d.readPage(sdk.WithAsBot(ctx, actor.ID), conv.ID, rootID, cursor, around, req.Limit)
	if err != nil {
		return nil, err
	}
	// Newest first, so that the size limit cuts the oldest messages.
	remainingTotal := maxReadTotalPasteBytes
	out := make([]im.Message, len(page))
	for i := len(page) - 1; i >= 0; i-- {
		out[i] = d.enrichReadMessage(ctx, conv.ID, actor.ID, page[i], &remainingTotal)
	}
	var nextCursor string
	if start > 0 {
		nextCursor = page[0].ID
	}
	var root *im.Message
	if rootMsg != nil && cursor == "" {
		m := d.enrichReadMessage(ctx, conv.ID, actor.ID, *rootMsg, &remainingTotal)
		root = &m
	}
	var namePtr *string
	if conv.Name != "" {
		n := conv.Name
		namePtr = &n
	}
	return im.BotChannelHistoryResponse{
		ConversationID: conv.ID,
		Kind:           string(conv.Kind),
		Name:           namePtr,
		Messages:       out,
		HasMore:        start > 0,
		NextCursor:     nextCursor,
		Root:           root,
	}, nil
}

// readPage reads one page of a timeline or thread, oldest message first, and
// how many messages come before it. root is the root of a thread when it is one
// of those. A position is the ID of a message, so messages that arrive between
// two reads cannot shift it.
func (d *ChannelDriver) readPage(ctx context.Context, convID, rootID, cursor, around string, limit int) (page []contract.Message, start int, root *contract.Message, err error) {
	if cursor != "" && around != "" {
		return nil, 0, nil, fmt.Errorf("%w: use cursor or around, not both", pa.ErrInvalidArgument)
	}
	position := cursor + around
	bounds := func(n, at int) (int, int, error) { return readBounds(n, at, position, around != "", limit) }
	client := d.rt.Client()
	if history := d.rt.historyOf(ctx, client, convID); history != nil {
		page, start, root, err = history.pageByTime(ctx, historyScope{conv: convID, root: rootID}, position, bounds)
		if err == nil || errors.Is(err, pa.ErrInvalidArgument) {
			return page, start, root, err
		}
	}
	msgs, err := client.ListMessages(ctx, convID, rootID)
	if err != nil {
		return nil, 0, nil, mapSDKErrorToPA(err)
	}
	// The store lists messages as they arrived. Imported history can arrive late.
	slices.SortStableFunc(msgs, func(a, b contract.Message) int { return a.CreatedAt.Compare(b.CreatedAt) })
	find := func(id string) int {
		return slices.IndexFunc(msgs, func(m contract.Message) bool { return m.ID == id })
	}
	start, end, err := bounds(len(msgs), find(position))
	if err != nil {
		return nil, 0, nil, err
	}
	if i := find(rootID); i >= 0 && i < start {
		root = &msgs[i]
	}
	return msgs[start:end], start, root, nil
}

// readBounds picks the page of n messages that ends before the one at i, or has
// it in its middle; without a position, the last page.
func readBounds(n, i int, position string, around bool, limit int) (start, end int, err error) {
	limit = clampReadLimit(limit)
	end = n
	if position != "" {
		if i < 0 {
			return 0, 0, fmt.Errorf("%w: %q is not a message of this conversation or thread; pass next_cursor from a read with the same conversation and root_id, or omit it to read the newest messages", pa.ErrInvalidArgument, position)
		}
		if around {
			end = min(end, max(0, i-limit/2)+limit)
		} else {
			end = i
		}
	}
	return max(0, end-limit), end, nil
}

func clampReadLimit(limit int) int {
	if limit <= 0 {
		return im.DefaultPageLimit
	}
	return min(limit, im.MaxPageLimit)
}

func (d *ChannelDriver) enrichReadMessage(ctx context.Context, convID, botMemberID string, m contract.Message, remainingTotal *int) im.Message {
	imMsg := toIMMessage(m)
	if m.DeletedAt != nil {
		imMsg.Body = deletedMessageNote
		return imMsg
	}
	if len(m.Attachments) == 0 {
		return imMsg
	}
	msgBudget := maxReadInlinePasteBytes
	var notes []string
	described := 0
	for _, att := range m.Attachments {
		if !isPastedTextAttachment(att) {
			if described++; described <= maxAttachmentNotes {
				notes = append(notes, attachmentNote(att))
			}
			continue
		}
		displayName := filepath.Base(strings.ReplaceAll(strings.TrimSpace(att.Name), "\\", "/"))
		if displayName == "" || displayName == "." || displayName == ".." {
			displayName = att.ID
		}
		allow := min(msgBudget, *remainingTotal)
		if allow <= 0 {
			notes = append(notes, fmt.Sprintf("[Pasted text: %s (%d bytes; omitted due to read size limit)]", displayName, att.Size))
			continue
		}
		data, err := d.rt.downloadPastedTextPrefix(ctx, botMemberID, convID, att.ID, allow+1)
		if err != nil {
			notes = append(notes, fmt.Sprintf("[Pasted text: %s (unavailable)]", displayName))
			continue
		}
		if len(data) == 0 {
			continue
		}
		truncated := len(data) > allow || att.Size > int64(allow)
		text := truncateUTF8Bytes(data, allow)
		if !isValidPastedTextPayload(text) {
			notes = append(notes, fmt.Sprintf("[Pasted text: %s (non-UTF-8 content)]", displayName))
			continue
		}
		total := att.Size
		if int64(len(data)) > total {
			total = int64(len(data))
		}
		notes = append(notes, formatPastedTextNote(displayName, text, "", truncated, total))
		if truncated {
			msgBudget = 0
		} else {
			msgBudget -= len(text)
		}
		*remainingTotal -= len(text)
		if *remainingTotal < 0 {
			*remainingTotal = 0
		}
	}
	if more := described - maxAttachmentNotes; more > 0 {
		notes = append(notes, moreAttachmentsNote(more))
	}
	return appendWakeAttachmentNotes(imMsg, notes)
}

// ReactEntry implements pa.ChannelDriver, using the proper bot actor ID and
// returning a {"reactions": [...]} envelope (fixing the V1 bare-array/wrong-actor bug).
func (d *ChannelDriver) ReactEntry(ctx context.Context, req pa.ChannelReactRequest) (any, error) {
	actor := d.botActor(ctx, req.BotID)
	entryID := normalizeEnvelopeMessageID(req.EntryID)
	convID, err := d.rt.findMessageConversationAs(sdk.WithAsBot(ctx, actor.ID), entryID)
	if err != nil {
		return nil, mapSDKErrorToPA(err)
	}
	reactions, err := d.rt.setReactionAs(ctx, actor, convID, entryID, req.Emoji, req.Present)
	if err != nil {
		return nil, mapSDKErrorToPA(err)
	}
	return map[string]any{"reactions": reactions}, nil
}

// ReplyChannel implements pa.ChannelDriver.
func (d *ChannelDriver) ReplyChannel(ctx context.Context, req pa.ChannelReplyRequest) (any, error) {
	actor := d.botActor(ctx, req.BotID)
	rootID := normalizeEnvelopeMessageID(req.RootID)
	convID, err := d.rt.findMessageConversationAs(sdk.WithAsBot(ctx, actor.ID), rootID)
	if err != nil {
		return nil, mapSDKErrorToPA(err)
	}
	return d.sendAsBot(ctx, req.BotID, convID, req.Text, rootID, req.AlsoSend, req.MentionedBotIDs, nil)
}

// PostChannel implements pa.ChannelDriver.
func (d *ChannelDriver) PostChannel(ctx context.Context, req pa.ChannelPostRequest) (any, error) {
	conv, err := d.resolveConversation(ctx, req.BotID, req.ChannelID)
	if err != nil {
		return nil, err
	}
	return d.sendAsBot(ctx, req.BotID, conv.ID, req.Text, "", false, req.MentionedBotIDs, nil)
}

func (d *ChannelDriver) sendAsBot(ctx context.Context, botID, convID, text, rootID string, alsoSend bool, mentionIDs []string, attachments []contract.AttachmentRef) (map[string]any, error) {
	mentions := make([]contract.Actor, 0, len(mentionIDs))
	for _, id := range mentionIDs {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		if bot, ok := d.rt.lookupLocalBot(id); ok {
			id = bot.MemberID
		} else if _, ok := d.rt.lookupRemoteMember(id); ok {
			// Already a known remote member ID.
		} else {
			lower := strings.ToLower(strings.TrimPrefix(id, "@"))
			resolved := false
			for _, lb := range d.rt.listLocalBots() {
				if strings.ToLower(lb.Handle) == lower {
					id = lb.MemberID
					resolved = true
					break
				}
			}
			if !resolved {
				for _, rm := range d.rt.listRemoteMembersSnapshot() {
					if strings.ToLower(rm.Handle) == lower {
						id = rm.ID
						resolved = true
						break
					}
				}
			}
			if !resolved && !strings.HasPrefix(id, "bot_") && !strings.HasPrefix(id, "mem_") {
				id = "bot_" + id
			}
		}
		mentions = append(mentions, d.rt.memberForID(id).Actor)
	}
	cleanRoot := normalizeEnvelopeMessageID(rootID)
	actor := d.botActor(ctx, botID)
	msg, err := d.rt.path.say(sdk.WithAsBot(ctx, actor.ID), botID, contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          actor,
		ConversationID: convID,
		Body:           text,
		RootID:         cleanRoot,
		AlsoSend:       alsoSend,
		Mentions:       mentions,
		Attachments:    attachments,
	})
	if err != nil {
		return nil, mapSDKErrorToPA(err)
	}
	delivery := im.DeliverySent
	if msg.Pending {
		delivery = im.DeliveryPending
	}
	return map[string]any{
		"message":  toWireMessage(msg),
		"delivery": delivery,
	}, nil
}

// CallIM implements mcp.IMRuntime for im.messages.* and im.conversations.* tools.
func (d *ChannelDriver) CallIM(ctx context.Context, botID, _ string, method string, params map[string]any) (any, error) {
	if d == nil || d.rt == nil {
		return nil, errors.New("IM V2 runtime unavailable")
	}
	switch method {
	case "im.messages.send":
		return d.callSend(ctx, botID, params)
	case "im.messages.read":
		return d.ReadChannel(ctx, pa.ChannelReadRequest{
			BotID:     botID,
			ChannelID: paramString(params, "conversation_id"),
			RootID:    paramString(params, "root_id"),
			Cursor:    paramString(params, "cursor"),
			Limit:     paramLimit(params),
		})
	case "im.messages.search":
		return d.callSearchMessages(ctx, botID, params)
	case "im.messages.manage":
		return d.callManageMessage(ctx, botID, params)
	case "im.conversations.list":
		return d.callListConversations(ctx, botID, params)
	case "im.conversations.manage":
		return d.callManageConversation(ctx, botID, params)
	default:
		return nil, fmt.Errorf("%w: unsupported IM method %q", pa.ErrInvalidArgument, method)
	}
}

func (d *ChannelDriver) callSearchMessages(ctx context.Context, botID string, params map[string]any) (any, error) {
	actor := d.botActor(ctx, botID)
	convID := paramString(params, "conversation_id")
	if convID != "" {
		if _, err := d.resolveConversation(ctx, botID, convID); err != nil {
			return nil, err
		}
	}
	query := firstNonEmpty(paramString(params, "query"), paramString(params, "q"))
	if query == "" {
		return map[string]any{"items": []map[string]any{}}, nil
	}
	limit := paramLimit(params)
	snap := d.rt.snapshot()
	found, err := snap.client.SearchMessages(sdk.WithAsBot(ctx, actor.ID), snap.companyID, convID, []string{actor.ID}, query, limit)
	if err != nil {
		return nil, mapSDKErrorToPA(err)
	}
	items := make([]map[string]any, 0, len(found))
	for _, m := range found {
		items = append(items, map[string]any{
			"conversation_id": m.ConversationID,
			"message":         toWireMessage(m),
		})
	}
	return map[string]any{"items": items}, nil
}

const maxMCPAttachments = 20

func parseAttachmentPaths(params map[string]any) ([]string, error) {
	raw, exists := params["attachment_paths"]
	if !exists || raw == nil {
		return nil, nil
	}
	switch items := raw.(type) {
	case []string:
		if len(items) > maxMCPAttachments {
			return nil, fmt.Errorf("%w: attachment_paths exceeds maximum of %d items", pa.ErrInvalidArgument, maxMCPAttachments)
		}
		out := make([]string, 0, len(items))
		for _, item := range items {
			p := strings.TrimSpace(item)
			if p == "" {
				return nil, fmt.Errorf("%w: attachment_paths must not contain empty paths", pa.ErrInvalidArgument)
			}
			out = append(out, p)
		}
		return out, nil
	case []any:
		if len(items) > maxMCPAttachments {
			return nil, fmt.Errorf("%w: attachment_paths exceeds maximum of %d items", pa.ErrInvalidArgument, maxMCPAttachments)
		}
		out := make([]string, 0, len(items))
		for _, item := range items {
			s, ok := item.(string)
			if !ok {
				return nil, fmt.Errorf("%w: attachment_paths entries must be strings", pa.ErrInvalidArgument)
			}
			p := strings.TrimSpace(s)
			if p == "" {
				return nil, fmt.Errorf("%w: attachment_paths must not contain empty paths", pa.ErrInvalidArgument)
			}
			out = append(out, p)
		}
		return out, nil
	default:
		return nil, fmt.Errorf("%w: attachment_paths must be an array of file paths", pa.ErrInvalidArgument)
	}
}

func (d *ChannelDriver) callSend(ctx context.Context, botID string, params map[string]any) (any, error) {
	conv, err := d.resolveConversation(ctx, botID, paramString(params, "conversation_id"))
	if err != nil {
		return nil, err
	}
	rootID := normalizeEnvelopeMessageID(paramString(params, "root_id"))
	if paramBool(params, "top_level") && rootID != "" {
		return nil, fmt.Errorf("%w: top_level cannot be true with root_id", pa.ErrInvalidArgument)
	}
	attachmentPaths, err := parseAttachmentPaths(params)
	if err != nil {
		return nil, err
	}
	text := paramString(params, "text")
	if text == "" && len(attachmentPaths) == 0 {
		return nil, fmt.Errorf("%w: text or attachment_paths is required", pa.ErrInvalidArgument)
	}
	actor := d.botActor(ctx, botID)
	botCtx := sdk.WithAsBot(ctx, actor.ID)
	if rootID != "" {
		root, err := d.rt.Client().GetMessage(botCtx, conv.ID, rootID)
		if err != nil {
			return nil, mapSDKErrorToPA(err)
		}
		if root.RootID != "" {
			rootID = root.RootID
		}
	}
	var attachments []contract.AttachmentRef
	if len(attachmentPaths) > 0 {
		attachments = make([]contract.AttachmentRef, 0, len(attachmentPaths))
		for _, p := range attachmentPaths {
			ref, uErr := d.rt.uploadLocalAttachmentFile(botCtx, conv.ID, p, "")
			if uErr != nil {
				if errors.Is(uErr, pa.ErrNotFound) {
					return nil, fmt.Errorf("%w: %v", pa.ErrInvalidArgument, uErr)
				}
				return nil, uErr
			}
			attachments = append(attachments, ref)
		}
	}
	return d.sendAsBot(ctx, botID, conv.ID, text, rootID, paramBool(params, "also_send"), paramStrings(params, "mentioned_bot_ids"), attachments)
}

func (d *ChannelDriver) callManageMessage(ctx context.Context, botID string, params map[string]any) (any, error) {
	actor := d.botActor(ctx, botID)
	convID := paramString(params, "conversation_id")
	msgID := normalizeEnvelopeMessageID(paramString(params, "message_id"))
	if convID == "" {
		found, err := d.rt.findMessageConversationAs(sdk.WithAsBot(ctx, actor.ID), msgID)
		if err != nil {
			return nil, mapSDKErrorToPA(err)
		}
		convID = found
	}
	if _, err := d.resolveConversation(ctx, botID, convID); err != nil {
		return nil, err
	}
	client := d.rt.Client()
	action := paramString(params, "action")
	switch action {
	case "edit":
		if err := client.EditMessage(ctx, contract.EditMessageCmd{
			OpID:           uuid.NewString(),
			Actor:          actor,
			ConversationID: convID,
			MessageID:      msgID,
			Body:           paramString(params, "text"),
		}); err != nil {
			return nil, mapSDKErrorToPA(err)
		}
		msg, err := client.GetMessage(sdk.WithAsBot(ctx, actor.ID), convID, msgID)
		if err != nil {
			return nil, mapSDKErrorToPA(err)
		}
		d.rt.broadcast("im:message_updated", im.WSMessageUpdatedEvent{
			Type:           "im:message_updated",
			ConversationID: convID,
			Message:        toIMMessage(msg),
		})
		d.rt.emitChanged("message", convID)
		return map[string]any{"message": toWireMessage(msg)}, nil
	case "delete":
		if err := client.DeleteMessage(ctx, contract.DeleteMessageCmd{
			OpID:           uuid.NewString(),
			Actor:          actor,
			ConversationID: convID,
			MessageID:      msgID,
		}); err != nil {
			return nil, mapSDKErrorToPA(err)
		}
		if msg, gErr := client.GetMessage(sdk.WithAsBot(ctx, actor.ID), convID, msgID); gErr == nil {
			d.rt.broadcast("im:message_updated", im.WSMessageUpdatedEvent{
				Type:           "im:message_updated",
				ConversationID: convID,
				Message:        toIMMessage(msg),
			})
		}
		d.rt.emitChanged("message", convID)
		return map[string]any{"deleted": true, "message_id": msgID}, nil
	case "react":
		reactions, err := d.rt.setReactionAs(ctx, actor, convID, msgID, paramString(params, "emoji"), paramBool(params, "present"))
		if err != nil {
			return nil, mapSDKErrorToPA(err)
		}
		return map[string]any{"reactions": reactions}, nil
	case "pin", "unpin":
		if err := client.SetPin(ctx, contract.SetPinCmd{
			OpID:           uuid.NewString(),
			Actor:          actor,
			ConversationID: convID,
			MessageID:      msgID,
			Pinned:         action == "pin",
		}); err != nil {
			return nil, mapSDKErrorToPA(err)
		}
		pins, err := d.rt.buildPins(ctx, convID)
		if err != nil {
			return nil, mapSDKErrorToPA(err)
		}
		return map[string]any{"pins": pins}, nil
	case "later":
		if err := client.SetSaved(ctx, contract.SetSavedCmd{
			OpID:           uuid.NewString(),
			Actor:          actor,
			ConversationID: convID,
			MessageID:      msgID,
			Saved:          true,
		}); err != nil {
			return nil, mapSDKErrorToPA(err)
		}
		return map[string]any{"saved": true, "message_id": msgID}, nil
	case "forward":
		targetID := paramString(params, "target_conversation_id")
		if _, err := d.resolveConversation(ctx, botID, targetID); err != nil {
			return nil, err
		}
		src, err := client.GetMessage(sdk.WithAsBot(ctx, actor.ID), convID, msgID)
		if err != nil {
			return nil, mapSDKErrorToPA(err)
		}
		body := fmt.Sprintf("> %s: %s", src.Sender.ID, src.Body)
		if note := paramString(params, "text"); note != "" {
			body = note + "\n" + body
		}
		return d.sendAsBot(ctx, botID, targetID, body, "", false, nil, nil)
	default:
		return nil, fmt.Errorf("%w: unsupported message action %q", pa.ErrInvalidArgument, action)
	}
}

func (d *ChannelDriver) callListConversations(ctx context.Context, botID string, params map[string]any) (any, error) {
	actor := d.botActor(ctx, botID)
	botCtx := sdk.WithAsBot(ctx, actor.ID)
	snap := d.rt.snapshot()
	kind := paramString(params, "kind")
	if kind == "" {
		kind = "all"
	}
	query := strings.ToLower(paramString(params, "query"))
	convs, err := snap.client.ListConversations(botCtx, snap.companyID)
	if err != nil {
		return nil, mapSDKErrorToPA(err)
	}
	items := make([]im.Conversation, 0)
	for _, c := range convs {
		if kind != "all" && string(c.Kind) != kind {
			continue
		}
		members, err := snap.client.ListMembers(botCtx, c.ID)
		if err != nil {
			continue
		}
		if !slices.ContainsFunc(members, func(m contract.Member) bool { return m.Actor.ID == actor.ID }) {
			continue
		}
		if query != "" && !strings.Contains(strings.ToLower(c.ID+" "+c.Name), query) {
			continue
		}
		items = append(items, toIMConversation(c, members))
	}
	return map[string]any{"conversations": items}, nil
}

func (d *ChannelDriver) callManageConversation(ctx context.Context, botID string, params map[string]any) (any, error) {
	actor := d.botActor(ctx, botID)
	snap := d.rt.snapshot()
	action := paramString(params, "action")
	convID := paramString(params, "conversation_id")
	switch action {
	case "create_channel":
		if snap.companyID == DefaultLocalCompanyID {
			d.rt.channelInitMu.RLock()
			defer d.rt.channelInitMu.RUnlock()
		}
		conv, err := snap.client.CreateConversation(ctx, contract.CreateConversationCmd{
			OpID:         uuid.NewString(),
			Actor:        actor,
			CompanyID:    snap.companyID,
			Kind:         contract.Channel,
			Name:         paramString(params, "name"),
			Topic:        paramString(params, "topic"),
			Discoverable: true,
		})
		if err != nil {
			return nil, mapSDKErrorToPA(err)
		}
		for _, mid := range paramStrings(params, "member_ids") {
			if mid == actor.ID {
				continue
			}
			_ = snap.client.UpsertMember(ctx, contract.UpsertMemberCmd{
				OpID:           uuid.NewString(),
				Actor:          actor,
				ConversationID: conv.ID,
				Member:         d.rt.memberForID(mid),
			})
		}
		members, _ := d.rt.RefreshMembers(ctx, conv.ID)
		return map[string]any{"conversation": toIMConversation(conv, members)}, nil
	case "update_channel":
		conv, err := d.resolveConversation(ctx, botID, convID)
		if err != nil {
			return nil, err
		}
		name, topic := conv.Name, conv.Topic
		if v, ok := params["name"].(string); ok {
			name = v
		}
		if v, ok := params["topic"].(string); ok {
			topic = v
		}
		if err := snap.client.UpdateConversation(ctx, contract.UpdateConversationCmd{
			OpID:           uuid.NewString(),
			Actor:          actor,
			ConversationID: convID,
			Name:           name,
			Topic:          topic,
			Discoverable:   conv.Discoverable,
			Archived:       conv.Archived,
		}); err != nil {
			return nil, mapSDKErrorToPA(err)
		}
		updated, _ := snap.client.GetConversation(sdk.WithAsBot(ctx, actor.ID), convID)
		members, _ := snap.client.ListMembers(sdk.WithAsBot(ctx, actor.ID), convID)
		return map[string]any{"conversation": toIMConversation(updated, members)}, nil
	case "join":
		if err := snap.client.JoinConversation(ctx, contract.JoinConversationCmd{
			OpID:           uuid.NewString(),
			Actor:          actor,
			ConversationID: convID,
		}); err != nil {
			return nil, mapSDKErrorToPA(err)
		}
		_, _ = d.rt.RefreshMembers(ctx, convID)
		return map[string]any{"ok": true}, nil
	case "leave":
		if err := snap.client.RemoveMember(ctx, contract.RemoveMemberCmd{
			OpID:           uuid.NewString(),
			Actor:          actor,
			ConversationID: convID,
			MemberID:       actor.ID,
		}); err != nil {
			return nil, mapSDKErrorToPA(err)
		}
		return map[string]any{"ok": true}, nil
	case "add_members":
		for _, mid := range paramStrings(params, "member_ids") {
			if err := snap.client.UpsertMember(ctx, contract.UpsertMemberCmd{
				OpID:           uuid.NewString(),
				Actor:          actor,
				ConversationID: convID,
				Member:         d.rt.memberForID(mid),
			}); err != nil {
				return nil, mapSDKErrorToPA(err)
			}
		}
		return map[string]any{"ok": true}, nil
	case "remove_member":
		target := paramString(params, "target_member_id")
		if target == "" {
			if tb := paramString(params, "target_bot_id"); tb != "" {
				if bot, ok := d.rt.lookupLocalBot(tb); ok {
					target = bot.MemberID
				} else if strings.HasPrefix(tb, "bot_") {
					target = tb
				} else {
					target = "bot_" + tb
				}
			}
		}
		if err := snap.client.RemoveMember(ctx, contract.RemoveMemberCmd{
			OpID:           uuid.NewString(),
			Actor:          actor,
			ConversationID: convID,
			MemberID:       target,
		}); err != nil {
			return nil, mapSDKErrorToPA(err)
		}
		return map[string]any{"ok": true}, nil
	case "open_dm":
		target := paramString(params, "target_member_id")
		if target == "" {
			if tb := paramString(params, "target_bot_id"); tb != "" {
				if bot, ok := d.rt.lookupLocalBot(tb); ok {
					target = bot.MemberID
				} else if strings.HasPrefix(tb, "bot_") {
					target = tb
				} else {
					target = "bot_" + tb
				}
			}
		}
		conv, members, err := d.rt.openOrCreateDM(ctx, target, false)
		if err != nil {
			return nil, mapSDKErrorToPA(err)
		}
		return map[string]any{"conversation": toIMConversation(conv, members)}, nil
	default:
		return nil, fmt.Errorf("%w: unsupported conversation action %q", pa.ErrInvalidArgument, action)
	}
}

func mapSDKErrorToPA(err error) error {
	if err == nil {
		return nil
	}
	var ce *contract.Error
	if !errors.As(err, &ce) {
		return err
	}
	switch ce.Code {
	case contract.Invalid:
		return fmt.Errorf("%w: %s", pa.ErrInvalidArgument, ce.Message)
	case contract.NotFound:
		return fmt.Errorf("%w: %s", pa.ErrNotFound, ce.Message)
	case contract.Forbidden, contract.Unauthenticated:
		return fmt.Errorf("%w: %s", pa.ErrPermissionDenied, ce.Message)
	case contract.Conflict:
		return fmt.Errorf("%w: %s", pa.ErrConflict, ce.Message)
	default:
		return err
	}
}

// normalizeEnvelopeMessageID strips a single accidental leading "msg:" or
// "root:" IM envelope prefix from a message or thread ID while preserving
// fail-closed behavior for bare prefixes such as "msg:" or "root:".
func normalizeEnvelopeMessageID(raw string) string {
	trimmed := strings.TrimSpace(raw)
	for _, prefix := range []string{"msg:", "root:"} {
		if strings.HasPrefix(trimmed, prefix) {
			if rest := strings.TrimSpace(strings.TrimPrefix(trimmed, prefix)); rest != "" {
				return rest
			}
			return trimmed
		}
	}
	return trimmed
}

func paramString(params map[string]any, key string) string {
	v, _ := params[key].(string)
	return strings.TrimSpace(v)
}

func paramBool(params map[string]any, key string) bool {
	v, _ := params[key].(bool)
	return v
}

func paramStrings(params map[string]any, key string) []string {
	raw, _ := params[key].([]any)
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
			out = append(out, strings.TrimSpace(s))
		}
	}
	return out
}

func paramLimit(params map[string]any) int {
	switch v := params["limit"].(type) {
	case float64:
		return clampReadLimit(int(min(v, im.MaxPageLimit)))
	case int:
		return clampReadLimit(v)
	}
	return im.DefaultPageLimit
}

// IsOwnerSoloChannel checks the authoritative IM plane on every invocation,
// including replays. Cached rosters can lag invitations or privacy changes.
func (d *ChannelDriver) IsOwnerSoloChannel(ctx context.Context, botID, channelID, triggerID string) bool {
	if d == nil || d.rt == nil || channelID == "" || triggerID == "" {
		return false
	}
	bot, ok := d.rt.lookupLocalBot(botID)
	if !ok || bot.ID != botID {
		return false
	}
	local, err := d.rt.resolveRoute(ctx, channelID)
	if err != nil {
		return false
	}
	snap := d.rt.snapshot()
	owner, member := snap.owner.ID, bot.MemberID
	var client sdk.Client
	if local {
		client = d.rt.LocalClient()
		owner, member = d.rt.LocalOwner().ID, "bot_"+bot.ID
	} else if snap.remote != nil {
		client = snap.remote
	}
	if client == nil || owner == "" || member == "" || owner == member {
		return false
	}
	ctx = sdk.WithAsBot(ctx, member)
	msg, err := client.GetMessage(ctx, channelID, triggerID)
	if err != nil || msg.ID != triggerID || msg.ConversationID != channelID || msg.Sender.Kind != contract.Human || msg.Sender.ID != owner || msg.DeletedAt != nil {
		return false
	}
	// A local mirror may only contain a subset of a remote channel.
	if strings.HasPrefix(msg.ClientMsgID, "slk-") || msg.Sender.HostID == "slack" {
		return false
	}
	var members []contract.Member
	if local {
		members, err = d.rt.LocalChannelMembers(ctx, channelID)
	} else {
		members, err = client.ListMembers(ctx, channelID)
	}
	if err != nil || len(members) != 2 {
		return false
	}
	var hasBot, hasOwner bool
	for _, m := range members {
		hasOwner = hasOwner || (m.Actor.Kind == contract.Human && m.Actor.ID == owner)
		hasBot = hasBot || (m.Actor.Kind == contract.Bot && m.Actor.ID == member)
	}
	if !hasOwner || !hasBot {
		return false
	}
	conv, err := client.GetConversation(ctx, channelID)
	return err == nil && conv.ID == channelID && conv.Kind == contract.Channel && !conv.Discoverable && !conv.Archived
}
