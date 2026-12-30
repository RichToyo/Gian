package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

func imString(params map[string]any, key string) string {
	value, _ := params[key].(string)
	return strings.TrimSpace(value)
}

func imBool(params map[string]any, key string) bool {
	value, _ := params[key].(bool)
	return value
}

func imStrings(params map[string]any, key string) []string {
	values, _ := params[key].([]any)
	out := make([]string, 0, len(values))
	for _, value := range values {
		if text, ok := value.(string); ok && strings.TrimSpace(text) != "" {
			out = append(out, strings.TrimSpace(text))
		}
	}
	return out
}

func imLimit(params map[string]any) int {
	switch value := params["limit"].(type) {
	case float64:
		if value > 0 {
			return int(min(value, im.MaxPageLimit))
		}
	case int:
		if value > 0 {
			return min(value, im.MaxPageLimit)
		}
	}
	return im.DefaultPageLimit
}

func (d *imPAChannelDriver) IsOwnerSoloChannel(ctx context.Context, botID, channelID, triggerID string) bool {
	return d != nil && d.imSvc != nil && d.imSvc.IsOwnerSoloChannel(ctx, botID, channelID, triggerID)
}

func (d *imPAChannelDriver) ownerDM(ctx context.Context, botID string) (string, error) {
	conv, err := d.imSvc.OpenDM(ctx, "bot_"+botID)
	if err != nil {
		return "", mapIMErrorToPA(err)
	}
	return conv.ID, nil
}

func (d *imPAChannelDriver) requireBotConversation(ctx context.Context, botID, conversationID string) (*im.Conversation, error) {
	conv, err := d.imSvc.Store().GetConversation(ctx, conversationID)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", pa.ErrConflict, err)
	}
	if conv == nil {
		return nil, fmt.Errorf("%w: conversation not found", pa.ErrNotFound)
	}
	joined, err := d.imSvc.Store().IsConversationMember(ctx, conversationID, "bot_"+botID)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", pa.ErrConflict, err)
	}
	if !joined {
		return nil, fmt.Errorf("%w: bot is not a member of conversation %s", pa.ErrPermissionDenied, conversationID)
	}
	return conv, nil
}

func (d *imPAChannelDriver) resolveIMConversation(ctx context.Context, botID, conversationID string) (*im.Conversation, error) {
	if conversationID == "" {
		var err error
		conversationID, err = d.ownerDM(ctx, botID)
		if err != nil {
			return nil, err
		}
	}
	return d.requireBotConversation(ctx, botID, conversationID)
}

func (d *imPAChannelDriver) resolveMentions(ctx context.Context, conversationID string, mentionedBotIDs []string) []string {
	bridge := &imUnifiedPABridge{imSvc: d.imSvc}
	mentions := make([]string, 0, len(mentionedBotIDs))
	for _, id := range mentionedBotIDs {
		if member, err := bridge.resolveIMBotMember(ctx, id, true); err == nil {
			mentions = append(mentions, member.ID)
		}
	}
	return mentions
}

// Only the host-bound wake for this live turn can supply an implicit root.
func (t *imWakeTracker) replyRoot(botID, turnID, conversationID string) string {
	if t == nil || turnID == "" {
		return ""
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	for i := len(t.entries) - 1; i >= 0; i-- {
		e := t.entries[i]
		if e.BotID != botID || e.TurnID != turnID || e.ConversationID != conversationID || e.PendingQueue {
			continue
		}
		if e.RootID != "" {
			return e.RootID
		}
		if n := len(e.MessageIDs); n > 0 {
			return e.MessageIDs[n-1]
		}
	}
	return ""
}

type hintedIMSend struct {
	im.SendResult
	Hint string `json:"hint"`
}

func imSendResponse(result im.SendResult, text string) any {
	if utf8.RuneCountInString(text) > 500 && !strings.Contains(text, "```") &&
		!strings.Contains(text, "| ---") && !strings.Contains(text, "|---") {
		return hintedIMSend{result, "Long reply (>500 chars) without code/table; consider splitting multi-point IM replies into 2-4 shorter messages."}
	}
	return result
}

func (d *imPAChannelDriver) sendIM(ctx context.Context, botID, turnID string, params map[string]any) (any, error) {
	conversationID := imString(params, "conversation_id")
	if _, err := d.resolveIMConversation(ctx, botID, conversationID); err != nil {
		return nil, err
	}
	if conversationID == "" {
		var err error
		conversationID, err = d.ownerDM(ctx, botID)
		if err != nil {
			return nil, err
		}
	}
	var rootID *string
	requested := imString(params, "root_id")
	if imBool(params, "top_level") {
		if requested != "" {
			return nil, fmt.Errorf("%w: top_level cannot be true with root_id", pa.ErrInvalidArgument)
		}
	} else if requested == "" {
		requested = d.tracker.replyRoot(botID, turnID, conversationID)
	}
	if requested != "" {
		root, err := d.imSvc.Store().GetMessage(ctx, requested)
		if err != nil || root == nil || root.ConversationID != conversationID {
			return nil, fmt.Errorf("%w: root message not found in conversation", pa.ErrNotFound)
		}
		id := root.ID
		if root.RootID != nil && strings.TrimSpace(*root.RootID) != "" {
			id = strings.TrimSpace(*root.RootID)
		}
		rootID = &id
	}
	var composer []byte
	attachmentPaths := imStrings(params, "attachment_paths")
	if len(attachmentPaths) > 0 {
		items := make([]map[string]any, 0, len(attachmentPaths))
		for _, path := range attachmentPaths {
			items = append(items, map[string]any{"type": "file", "path": path, "name": filepath.Base(path)})
		}
		ensureIMContextItemIDs(botID, items)
		composer, _ = json.Marshal(storedIMLocalComposer{ContextItems: items})
	}
	asBot := "bot_" + botID
	text := imString(params, "text")
	result, err := d.imSvc.SendMessage(ctx, conversationID, im.SendInput{
		Body:              text,
		RootID:            rootID,
		Mentions:          d.resolveMentions(ctx, conversationID, imStrings(params, "mentioned_bot_ids")),
		AlsoSendToChannel: imBool(params, "also_send"),
		LocalComposer:     composer,
		AsBotID:           &asBot,
	})
	if err != nil {
		return nil, mapIMErrorToPA(err)
	}
	if d.tracker != nil {
		effectiveRoot := ""
		if rootID != nil {
			effectiveRoot = *rootID
		}
		d.tracker.MarkExplicitPostedForRoot(botID, conversationID, effectiveRoot)
	}
	return imSendResponse(result, text), nil
}

func (d *imPAChannelDriver) searchIM(ctx context.Context, botID string, params map[string]any) (any, error) {
	conversationID := imString(params, "conversation_id")
	conversationIDs := []string{}
	if conversationID != "" {
		if _, err := d.requireBotConversation(ctx, botID, conversationID); err != nil {
			return nil, err
		}
		conversationIDs = append(conversationIDs, conversationID)
	} else {
		listed, err := d.imSvc.ListConversations(ctx, im.Page{Limit: 100})
		if err != nil {
			return nil, mapIMErrorToPA(err)
		}
		for _, summary := range listed.Conversations {
			if joined, _ := d.imSvc.Store().IsConversationMember(ctx, summary.Conversation.ID, "bot_"+botID); joined {
				conversationIDs = append(conversationIDs, summary.Conversation.ID)
			}
		}
	}
	limit := imLimit(params)
	items := make([]map[string]any, 0, limit)
	for _, id := range conversationIDs {
		found, err := d.imSvc.Store().SearchMessages(ctx, id, imString(params, "query"))
		if err != nil {
			return nil, mapIMErrorToPA(err)
		}
		for _, message := range found {
			items = append(items, map[string]any{"conversation_id": id, "message": message})
			if len(items) == limit {
				return map[string]any{"items": items}, nil
			}
		}
	}
	return map[string]any{"items": items}, nil
}

func (d *imPAChannelDriver) manageIMMessage(ctx context.Context, botID string, params map[string]any) (any, error) {
	conversationID := imString(params, "conversation_id")
	messageID := imString(params, "message_id")
	if conversationID == "" {
		message, err := d.imSvc.Store().GetMessage(ctx, messageID)
		if err != nil || message == nil {
			return nil, fmt.Errorf("%w: message not found", pa.ErrNotFound)
		}
		conversationID = message.ConversationID
	}
	if _, err := d.requireBotConversation(ctx, botID, conversationID); err != nil {
		return nil, err
	}
	asBot := "bot_" + botID
	action := imString(params, "action")
	var out any
	var err error
	switch action {
	case "edit":
		out, err = d.imSvc.EditBotMessage(ctx, asBot, conversationID, messageID, imString(params, "text"))
	case "delete":
		err = d.imSvc.DeleteBotMessage(ctx, asBot, conversationID, messageID)
		out = map[string]any{"deleted": err == nil, "message_id": messageID}
	case "react":
		out, err = d.imSvc.Store().ToggleReaction(ctx, conversationID, messageID, asBot, imString(params, "emoji"), imBool(params, "present"))
	case "pin":
		out, err = d.imSvc.PinMessage(ctx, conversationID, messageID)
	case "unpin":
		out, err = d.imSvc.UnpinMessage(ctx, conversationID, messageID)
	case "later":
		out, err = d.imSvc.SetLater(ctx, conversationID, messageID, true)
	case "done":
		out, err = d.imSvc.SetLaterDone(ctx, "later-"+messageID, true)
	case "forward":
		targetID := imString(params, "target_conversation_id")
		if _, targetErr := d.requireBotConversation(ctx, botID, targetID); targetErr != nil {
			return nil, targetErr
		}
		var note *string
		if text := imString(params, "text"); text != "" {
			note = &text
		}
		out, err = d.imSvc.ForwardMessages(ctx, im.ForwardInput{SourceConversationID: conversationID, DestinationConversationID: targetID, MessageIDs: []string{messageID}, Note: note, AsBotID: &asBot})
	default:
		return nil, fmt.Errorf("%w: unsupported message action %q", pa.ErrInvalidArgument, action)
	}
	if err != nil {
		return nil, mapIMErrorToPA(err)
	}
	return out, nil
}

func (d *imPAChannelDriver) listIMConversations(ctx context.Context, botID string, params map[string]any) (any, error) {
	kind := imString(params, "kind")
	if kind == "" {
		kind = "all"
	}
	query := strings.ToLower(imString(params, "query"))
	onlyConversationID := imString(params, "conversation_id")
	listed, err := d.imSvc.ListConversations(ctx, im.Page{Limit: 100})
	if err != nil {
		return nil, mapIMErrorToPA(err)
	}
	items := make([]im.Conversation, 0)
	seen := map[string]bool{}
	for _, summary := range listed.Conversations {
		conv := summary.Conversation
		if onlyConversationID != "" && conv.ID != onlyConversationID {
			continue
		}
		if kind != "all" && string(conv.Kind) != kind {
			continue
		}
		joined, _ := d.imSvc.Store().IsConversationMember(ctx, conv.ID, "bot_"+botID)
		name := ""
		if conv.Name != nil {
			name = *conv.Name
		}
		if joined && (query == "" || strings.Contains(strings.ToLower(conv.ID+" "+name), query)) {
			items = append(items, conv)
			seen[conv.ID] = true
		}
	}
	if imBool(params, "include_discoverable") && kind != "dm" && onlyConversationID == "" {
		found, err := d.imSvc.SearchConversations(ctx, imString(params, "query"), im.ConversationKindChannel)
		if err != nil {
			return nil, mapIMErrorToPA(err)
		}
		for _, candidate := range found.Channels {
			if !seen[candidate.Conversation.ID] {
				items = append(items, candidate.Conversation)
			}
		}
	}
	return map[string]any{"conversations": items}, nil
}

func (d *imPAChannelDriver) manageIMConversation(ctx context.Context, botID string, params map[string]any) (any, error) {
	action := imString(params, "action")
	conversationID := imString(params, "conversation_id")
	asBot := "bot_" + botID
	bridge := &imUnifiedPABridge{imSvc: d.imSvc}
	memberIDs := imStrings(params, "member_ids")
	resolvedMembers := make([]string, 0, len(memberIDs))
	for _, id := range memberIDs {
		member, err := bridge.resolveIMBotMember(ctx, id, true)
		if err != nil {
			return nil, err
		}
		resolvedMembers = append(resolvedMembers, member.ID)
	}
	if action != "create_channel" && action != "open_dm" && action != "join" {
		if _, err := d.requireBotConversation(ctx, botID, conversationID); err != nil {
			return nil, err
		}
	}
	var out any
	var err error
	switch action {
	case "create_channel":
		var topic *string
		if value := imString(params, "topic"); value != "" {
			topic = &value
		}
		out, err = d.imSvc.CreateChannel(ctx, im.CreateChannelInput{Name: imString(params, "name"), Topic: topic, MemberIDs: append(resolvedMembers, asBot), AsBotID: &asBot, Discoverable: imBool(params, "discoverable")})
	case "update_channel":
		var name, topic *string
		var discoverable *bool
		if value, ok := params["discoverable"].(bool); ok {
			discoverable = &value
		}
		if value, ok := params["name"].(string); ok {
			name = &value
		}
		if value, ok := params["topic"].(string); ok {
			topic = &value
		}
		out, err = d.imSvc.UpdateConversation(ctx, conversationID, im.UpdateConversationInput{Name: name, Topic: topic, AsBotID: &asBot, Discoverable: discoverable})
	case "join":
		out, err = d.imSvc.AddMembers(ctx, conversationID, []string{asBot})
	case "leave":
		out, err = d.imSvc.RemoveMember(ctx, conversationID, asBot)
	case "add_members":
		out, err = d.imSvc.AddMembers(ctx, conversationID, resolvedMembers)
	case "remove_member":
		target := imString(params, "target_member_id")
		if target == "" {
			target = imString(params, "target_bot_id")
		}
		if member, resolveErr := bridge.resolveIMBotMember(ctx, target, false); resolveErr == nil {
			target = member.ID
		}
		out, err = d.imSvc.RemoveMember(ctx, conversationID, target)
	case "open_dm":
		target := imString(params, "target_member_id")
		if target == "" {
			target = "bot_" + imString(params, "target_bot_id")
		}
		out, err = d.imSvc.OpenDM(ctx, target)
	default:
		return nil, fmt.Errorf("%w: unsupported conversation action %q", pa.ErrInvalidArgument, action)
	}
	if err != nil {
		return nil, mapIMErrorToPA(err)
	}
	return out, nil
}

func (d *imPAChannelDriver) CallIM(ctx context.Context, botID, turnID, method string, params map[string]any) (any, error) {
	if d == nil || d.imSvc == nil {
		return nil, errors.New("IM service unavailable")
	}
	switch method {
	case "im.messages.send":
		return d.sendIM(ctx, botID, turnID, params)
	case "im.messages.read":
		conv, err := d.resolveIMConversation(ctx, botID, imString(params, "conversation_id"))
		if err != nil {
			return nil, err
		}
		out, err := d.imSvc.ReadChannelHistoryForBot(ctx, botID, conv.ID, imString(params, "root_id"), imString(params, "cursor"), imLimit(params))
		return out, mapIMErrorToPA(err)
	case "im.messages.search":
		return d.searchIM(ctx, botID, params)
	case "im.messages.manage":
		return d.manageIMMessage(ctx, botID, params)
	case "im.conversations.list":
		return d.listIMConversations(ctx, botID, params)
	case "im.conversations.manage":
		return d.manageIMConversation(ctx, botID, params)
	default:
		return nil, fmt.Errorf("%w: unsupported IM method %q", pa.ErrInvalidArgument, method)
	}
}
