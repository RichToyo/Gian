package imv2

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"maps"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf16"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-IM/pkg/sdk"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

const (
	maxV2AttachmentBytes   = 25 << 20
	v2AttachmentPathPrefix = "imv2-attachment://"
)

var (
	_ pa.UnifiedIMBridge = (*PABridge)(nil)

	remoteBotColors = []string{"blue", "green", "amber", "purple", "coral", "teal"}
)

// PABridge implements pa.UnifiedIMBridge on top of imv2.Runtime so all
// /api/pa/channels/* endpoints power the live 0.8.2 conversations UI seamlessly.
type PABridge struct {
	rt *Runtime
}

// NewPABridge returns a pa.UnifiedIMBridge backed by r.
func (r *Runtime) NewPABridge() *PABridge {
	return &PABridge{rt: r}
}

func clampID(s, fallback string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		s = strings.TrimSpace(fallback)
	}
	if s == "" {
		s = "unknown"
	}
	if len(s) > 128 {
		s = s[:128]
	}
	return s
}

func clampLabel(s, fallback string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		s = strings.TrimSpace(fallback)
	}
	if s == "" {
		s = "unknown"
	}
	if len(s) > 512 {
		s = s[:512]
	}
	return s
}

func remoteBotColor(seed string) string {
	h := fnv.New32a()
	_, _ = h.Write([]byte(seed))
	return remoteBotColors[int(h.Sum32())%len(remoteBotColors)]
}

func conversationRootExcerpt(text string) string {
	excerpt := strings.Join(strings.Fields(text), " ")
	runes := []rune(excerpt)
	units := 0
	end := len(runes)
	for i, r := range runes {
		size := utf16.RuneLen(r)
		if units+size > 120 {
			end = i
			break
		}
		units += size
	}
	return string(runes[:end])
}

func imExcerpt(text string) string {
	runes := []rune(text)
	units := 0
	end := len(runes)
	for i, r := range runes {
		size := utf16.RuneLen(r)
		if units+size > 512 {
			end = i
			break
		}
		units += size
	}
	return string(runes[:end])
}

func attachmentKindFromMIME(contentType string) string {
	ct := strings.ToLower(strings.TrimSpace(contentType))
	if strings.HasPrefix(ct, "image/") {
		return "image"
	}
	return "file"
}

func attachmentKindFromRef(att contract.AttachmentRef) string {
	if attachmentKindFromMIME(att.ContentType) == "image" {
		return "image"
	}
	switch strings.ToLower(filepath.Ext(strings.TrimSpace(att.Name))) {
	case ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".avif":
		return "image"
	}
	return "file"
}

func (b *PABridge) isOwnerID(memberID string, snap runtimeSnapshot) bool {
	if memberID == "" {
		return false
	}
	return memberID == snap.owner.ID || memberID == DefaultLocalOwnerID || memberID == legacyLocalOwnerID
}

const legacyLocalOwnerID = "local_owner"

func (b *PABridge) memberToPAActor(m contract.Member, snap runtimeSnapshot) map[string]any {
	memberID := m.Actor.ID
	if b.isOwnerID(memberID, snap) {
		name := snap.displayName
		if name == "" {
			name = "Owner"
		}
		return map[string]any{
			"kind": "owner",
			"id":   "owner",
			"name": clampLabel(name, "Owner"),
		}
	}
	if m.Actor.Kind == contract.Bot {
		memberHost := strings.TrimSpace(m.HostID)
		if memberHost == "" {
			memberHost = strings.TrimSpace(m.Actor.HostID)
		}
		if bot, isLocal := b.rt.lookupLocalBot(memberID); isLocal && (memberHost == "" || memberHost == snap.localHostID) {
			name := bot.DisplayName
			if name == "" {
				name = bot.Handle
			}
			return map[string]any{
				"kind": "bot",
				"id":   clampID(bot.ID, memberID),
				"name": clampLabel(name, bot.ID),
			}
		}
		if b.rt.isDeletedLocalBotActor(memberID, memberHost, snap) {
			localBotID := strings.TrimPrefix(memberID, "bot_")
			return map[string]any{
				"kind": "bot",
				"id":   clampID(localBotID, memberID),
				"name": clampLabel(b.rt.deletedLocalBotLabel(memberID), "Deleted bot"),
			}
		}
		envID := memberHost
		envName := "Remote"
		name := memberID
		avatarURL := ""
		connected := snap.mode == ModeLocal || snap.connState == im.ConnConnected
		if rm, ok := b.rt.lookupRemoteMember(memberID); ok {
			if rm.DisplayName != "" {
				name = rm.DisplayName
			} else if rm.Handle != "" {
				name = rm.Handle
			}
			if rm.HostLabel != "" {
				envName = rm.HostLabel
			}
			if envID == "" && rm.HostDeviceID != "" {
				envID = rm.HostDeviceID
			}
			if rm.Status != "" && rm.Status != im.MemberStatusActive {
				connected = false
			}
			if isSafeRemoteAvatarURL(rm.AvatarURL) {
				avatarURL = strings.TrimSpace(rm.AvatarURL)
			}
		}
		if envID == "" {
			envID = envName
		}
		out := map[string]any{
			"kind": "bot",
			"id":   clampID(memberID, memberID),
			"name": clampLabel(name, memberID),
			"remote": map[string]any{
				"environmentId":   clampID(envID, "remote"),
				"environmentName": clampLabel(envName, "Remote"),
				"remoteBotId":     clampID(memberID, memberID),
				"connected":       connected,
			},
		}
		if avatarURL != "" {
			out["avatarUrl"] = avatarURL
		}
		return out
	}

	name := memberID
	avatarURL := ""
	if rm, ok := b.rt.lookupRemoteMember(memberID); ok {
		if rm.DisplayName != "" {
			name = rm.DisplayName
		} else if rm.Handle != "" {
			name = "@" + strings.TrimPrefix(rm.Handle, "@")
		}
		if isSafeRemoteAvatarURL(rm.AvatarURL) {
			avatarURL = strings.TrimSpace(rm.AvatarURL)
		}
	}
	out := map[string]any{
		"kind": "human",
		"id":   clampID(memberID, "member"),
		"name": clampLabel(name, "Member"),
	}
	if avatarURL != "" {
		out["avatarUrl"] = avatarURL
	}
	return out
}

func (b *PABridge) actorFromContractActor(a contract.Actor, members []contract.Member, snap runtimeSnapshot) map[string]any {
	for _, m := range members {
		if m.Actor.ID == a.ID {
			return b.memberToPAActor(m, snap)
		}
	}
	return b.memberToPAActor(contract.Member{Actor: a, HostID: a.HostID}, snap)
}

func (b *PABridge) reactionActorID(memberID string, snap runtimeSnapshot) string {
	if b.isOwnerID(memberID, snap) {
		return "owner"
	}
	if bot, ok := b.rt.lookupLocalBot(memberID); ok {
		return clampID(bot.ID, bot.MemberID)
	}
	return clampID(memberID, "owner")
}

func (b *PABridge) projectReactions(reactions []contract.Reaction, snap runtimeSnapshot) []map[string]any {
	out := make([]map[string]any, 0, len(reactions))
	seen := make(map[string]struct{}, len(reactions))
	for _, rx := range reactions {
		emoji := NormalizeReactionEmoji(rx.Emoji)
		if !im.ValidReactionEmoji(emoji) {
			continue
		}
		for _, mid := range rx.MemberIDs {
			actorID := b.reactionActorID(mid, snap)
			key := emoji + "\x00" + actorID
			if _, dup := seen[key]; dup {
				continue
			}
			seen[key] = struct{}{}
			out = append(out, map[string]any{
				"emoji":   emoji,
				"actorId": actorID,
			})
		}
	}
	return out
}

func (b *PABridge) projectMentionedBotIDs(mentions []contract.Actor) []string {
	out := make([]string, 0, len(mentions))
	for _, a := range mentions {
		if a.Kind == contract.Bot {
			if bot, ok := b.rt.lookupLocalBot(a.ID); ok {
				out = append(out, bot.ID)
				continue
			}
			out = append(out, a.ID)
		}
	}
	return out
}

func (b *PABridge) projectAttachments(atts []contract.AttachmentRef) []map[string]any {
	out := make([]map[string]any, 0, len(atts))
	for _, att := range atts {
		if strings.TrimSpace(att.ID) == "" {
			continue
		}
		out = append(out, map[string]any{
			"ref":  clampID(att.ID, att.ID),
			"name": clampLabel(att.Name, att.ID),
			"kind": attachmentKindFromRef(att),
		})
	}
	return out
}

func (b *PABridge) projectDeliveries(convID string) map[string][]map[string]any {
	receipts := b.rt.ListReceipts(convID)
	out := make(map[string][]map[string]any)
	for _, rec := range receipts {
		if len(out[rec.MessageID]) >= 64 {
			continue
		}
		botID := rec.BotMemberID
		if lb, ok := b.rt.lookupLocalBot(rec.BotMemberID); ok {
			botID = lb.ID
		}
		state := "accepted"
		if rec.Dispatch != nil {
			state = string(*rec.Dispatch)
		} else if rec.Phase != nil {
			switch *rec.Phase {
			case im.PhaseDone, im.PhaseFailed:
				state = string(*rec.Phase)
			case im.PhaseThinking, im.PhaseWorking, im.PhaseDelegating, im.PhaseNeedsYou:
				state = "working"
			}
		}
		d := map[string]any{
			"botId": clampID(botID, rec.BotMemberID),
			"state": state,
		}
		if state == "failed" || state == "offline" {
			d["dispatchId"] = "im-receipt:" + rec.BotMemberID
			if rec.StatusDetail != "" {
				d["error"] = rec.StatusDetail
			}
		}
		if rec.QueuePosition != nil && *rec.QueuePosition > 0 {
			d["queuePosition"] = *rec.QueuePosition
		}
		out[rec.MessageID] = append(out[rec.MessageID], d)
	}
	return out
}

// HasConversation reports whether channelID is managed by this V2 runtime.
func (b *PABridge) HasConversation(ctx context.Context, channelID string) bool {
	if b == nil || b.rt == nil || strings.TrimSpace(channelID) == "" {
		return false
	}
	if b.rt.hasCachedConversation(channelID) {
		return true
	}
	callCtx, cancel := b.rt.withWANTimeout(ctx, wanRequestTimeout)
	defer cancel()
	conv, err := b.rt.Client().GetConversation(callCtx, channelID)
	if err != nil {
		return false
	}
	b.rt.cacheConversation(conv)
	return true
}

// ListDirectoryItems lists all V2 conversations with canSendOffline computed
// from contract.IsLocalFallbackEligible(members, r.localHostID).
// Served cache-first (< 1ms when warm, with async background refresh when stale)
// and using a singleflight-coalesced bounded parallel worker pool on cold start.
func (b *PABridge) ListDirectoryItems(ctx context.Context, limit int) ([]map[string]any, error) {
	if b == nil || b.rt == nil {
		return []map[string]any{}, nil
	}
	if limit <= 0 || limit > 100 {
		limit = 100
	}
	snap := b.rt.snapshot()
	convs, err := b.rt.warmDirectoryData(ctx, true, limit)
	if err != nil {
		return nil, mapSDKErrorToPA(err)
	}
	rev := int(b.rt.Revision())
	items := make([]map[string]any, 0, min(len(convs), limit))
	for _, conv := range convs {
		if conv.Archived {
			continue
		}
		members, _ := b.rt.cachedMembers(conv.ID)
		b.rt.ensureRemoteMembersForMembers(ctx, members)

		kind := "group"
		if conv.Kind == contract.DM {
			kind = "dm"
		}
		title := conv.ID
		if conv.Kind == contract.Channel && strings.TrimSpace(conv.Name) != "" {
			title = strings.TrimSpace(conv.Name)
		} else if conv.Kind == contract.DM {
			for _, m := range members {
				if b.isOwnerID(m.Actor.ID, snap) {
					continue
				}
				actor := b.memberToPAActor(m, snap)
				if n, _ := actor["name"].(string); strings.TrimSpace(n) != "" {
					title = n
					break
				}
			}
		}

		projectedMembers := make([]map[string]any, 0, len(members))
		for _, m := range members {
			projectedMembers = append(projectedMembers, b.memberToPAActor(m, snap))
		}

		unread := 0
		if cur, hasCur := b.rt.cachedReadCursor(conv.ID); hasCur {
			if n, ok := b.countUnread(ctx, snap, conv.ID, cur.Seq); ok {
				unread = n
			} else if msgs, hasMsgs := b.rt.cachedMessagesIfLoaded(conv.ID); hasMsgs {
				for _, m := range msgs {
					if !isMainTimelineMessage(m) {
						continue
					}
					if m.Seq > cur.Seq && !b.isOwnerID(m.Sender.ID, snap) && m.DeletedAt == nil {
						unread++
					}
				}
			}
		}

		canSendOffline := b.rt.isLocalConversation(ctx, conv.ID) || contract.IsLocalFallbackEligible(members, snap.localHostID)
		busy := len(b.rt.ListWorkingBar(conv.ID)) > 0

		items = append(items, map[string]any{
			"channelId":      clampID(conv.ID, conv.ID),
			"epoch":          "1",
			"revision":       rev,
			"title":          clampLabel(title, conv.ID),
			"kind":           kind,
			"members":        projectedMembers,
			"busy":           busy,
			"unread":         unread,
			"canSendOffline": canSendOffline,
		})
		if len(items) >= limit {
			break
		}
	}
	return items, nil
}

func (b *PABridge) OwnerRooms(ctx context.Context) []pa.OwnerRoom {
	convs, err := b.rt.warmDirectoryData(ctx, false, 0)
	if err != nil {
		return nil
	}
	snap := b.rt.snapshot()
	var rooms []pa.OwnerRoom
	for _, c := range convs {
		if c.Archived {
			continue
		}
		room := pa.OwnerRoom{ID: c.ID, Epoch: "1", Title: c.Name, DM: c.Kind == contract.DM}
		members, _ := b.rt.cachedMembers(c.ID)
		for _, m := range members {
			if m.Actor.Kind != contract.Bot {
				continue
			}
			actor := b.memberToPAActor(m, snap)
			if id, ok := actor["id"].(string); ok && actor["remote"] == nil {
				room.BotIDs = append(room.BotIDs, id)
			}
		}
		rooms = append(rooms, room)
	}
	return rooms
}

func (b *PABridge) NotifyOwnerChange(scope, id string) {
	b.rt.emitChanged(scope, id)
}

func (b *PABridge) ReserveOwnerRevision() uint64 { return b.rt.revision.Add(1) }

func (b *PABridge) remoteBotSummary(rm RemoteMemberInfo, connected bool) map[string]any {
	envName := rm.HostLabel
	if envName == "" {
		envName = "Remote"
	}
	envID := rm.HostDeviceID
	if envID == "" {
		envID = envName
	}
	status := "offline"
	if connected && (rm.Status == "" || rm.Status == im.MemberStatusActive) {
		status = "online"
	}
	dmVis := extractDMVisibilityFromMetadata(rm.Metadata)
	if dmVis != string(im.BotDMVisibilityPublic) {
		dmVis = string(im.BotDMVisibilityPrivate)
	}
	canDM := (rm.Status == "" || rm.Status == im.MemberStatusActive) && dmVis == string(im.BotDMVisibilityPublic)
	out := map[string]any{
		"memberId":              clampID(rm.ID, rm.ID),
		"environmentId":         clampID(envID, "remote"),
		"environmentName":       clampLabel(envName, "Remote"),
		"remoteBotId":           clampID(rm.ID, rm.ID),
		"name":                  clampLabel(rm.DisplayName, rm.Handle),
		"icon":                  "bot",
		"color":                 remoteBotColor(rm.ID),
		"connected":             connected && (rm.Status == "" || rm.Status == im.MemberStatusActive),
		"allowExternalChannels": true,
		"status":                status,
		"dmVisibility":          dmVis,
		"canDm":                 canDM,
	}
	if rm.Handle != "" {
		out["handle"] = clampID(rm.Handle, rm.Handle)
	}
	if rm.HostDeviceID != "" {
		out["hostDeviceId"] = clampID(rm.HostDeviceID, rm.HostDeviceID)
	}
	if rm.AvatarURL != "" && len(rm.AvatarURL) <= 2048 {
		out["avatarUrl"] = rm.AvatarURL
	}
	return out
}

// ListRemoteBots returns company bots hosted on other devices.
func (b *PABridge) ListRemoteBots(ctx context.Context) ([]map[string]any, error) {
	if b == nil || b.rt == nil {
		return []map[string]any{}, nil
	}
	members, _ := b.rt.syncRemoteMembersFast(ctx)
	snap := b.rt.snapshot()
	connected := snap.mode == ModeRemote && snap.connState == im.ConnConnected
	out := make([]map[string]any, 0)
	for _, rm := range members {
		if rm.Kind != im.MemberKindBot {
			continue
		}
		if rm.Status != "" && rm.Status != im.MemberStatusActive {
			continue
		}
		if rm.HostDeviceID != "" && rm.HostDeviceID == snap.localHostID {
			continue
		}
		if _, isLocal := b.rt.lookupLocalBot(rm.ID); isLocal && (rm.HostDeviceID == "" || rm.HostDeviceID == snap.localHostID) {
			continue
		}
		out = append(out, b.remoteBotSummary(rm, connected))
	}
	return out, nil
}

// ResolveRemoteBot looks up a specific remote bot by environment and remote ID.
func (b *PABridge) ResolveRemoteBot(ctx context.Context, environmentID, remoteBotID string) (map[string]any, bool, error) {
	if b == nil || b.rt == nil || strings.TrimSpace(remoteBotID) == "" {
		return nil, false, nil
	}
	items, err := b.ListRemoteBots(ctx)
	if err != nil {
		return nil, false, err
	}
	for _, item := range items {
		mid, _ := item["memberId"].(string)
		rbid, _ := item["remoteBotId"].(string)
		eid, _ := item["environmentId"].(string)
		if rbid != remoteBotID && mid != remoteBotID {
			continue
		}
		if environmentID != "" && eid != environmentID {
			continue
		}
		return item, true, nil
	}
	return nil, false, nil
}

// HasRemoteBot reports whether botID refers to a known remote company bot.
func (b *PABridge) HasRemoteBot(ctx context.Context, botID string) bool {
	if b == nil || b.rt == nil || strings.TrimSpace(botID) == "" {
		return false
	}
	id := strings.TrimSpace(botID)
	snap := b.rt.snapshot()
	if rm, ok := b.rt.lookupRemoteMember(id); ok {
		return rm.Kind == im.MemberKindBot && (rm.Status == "" || rm.Status == im.MemberStatusActive) && (rm.HostDeviceID != snap.localHostID || snap.localHostID == "")
	}
	if snap.mode == ModeRemote {
		_, _ = b.rt.syncRemoteMembersFast(ctx)
		if rm, ok := b.rt.lookupRemoteMember(id); ok {
			return rm.Kind == im.MemberKindBot && (rm.Status == "" || rm.Status == im.MemberStatusActive) && (rm.HostDeviceID != snap.localHostID || snap.localHostID == "")
		}
	}
	return false
}

func (b *PABridge) resolveBotMemberID(rawID string) string {
	rawID = strings.TrimSpace(rawID)
	if bot, ok := b.rt.lookupLocalBot(rawID); ok {
		return bot.MemberID
	}
	if rm, ok := b.rt.lookupRemoteMember(rawID); ok {
		return rm.ID
	}
	if !strings.HasPrefix(rawID, "bot_") && !strings.HasPrefix(rawID, "mem_") {
		return "bot_" + rawID
	}
	return rawID
}

func (b *PABridge) resolveAndEnsureBotMemberID(ctx context.Context, rawID string) string {
	rawID = strings.TrimSpace(rawID)
	if rawID == "" {
		return ""
	}
	if bot, ok := b.rt.lookupLocalBot(rawID); ok {
		return b.rt.EnsureLocalBotPublished(ctx, bot.ID)
	}
	if rm, ok := b.rt.lookupRemoteMember(rawID); ok {
		return rm.ID
	}
	if b.rt.Mode() == ModeRemote {
		_, _ = b.rt.syncRemoteMembersFast(ctx)
		if bot, ok := b.rt.lookupLocalBot(rawID); ok {
			return b.rt.EnsureLocalBotPublished(ctx, bot.ID)
		}
		if rm, ok := b.rt.lookupRemoteMember(rawID); ok {
			return rm.ID
		}
	}
	return b.resolveBotMemberID(rawID)
}

// CreateChannel creates a V2 channel and adds initial bot/human members.
func (b *PABridge) CreateChannel(ctx context.Context, title string, initialMemberIDs []string) (map[string]any, error) {
	snap := b.rt.snapshot()
	name := strings.TrimSpace(title)
	if name == "" {
		return nil, fmt.Errorf("%w: channel title is required", pa.ErrInvalidArgument)
	}
	// Resolve and ensure any local bots are published on Gian-IM BEFORE creating
	// the channel so UpsertMember uses authoritative remote member IDs.
	resolvedMembers := make([]string, 0, len(initialMemberIDs))
	seen := map[string]bool{snap.owner.ID: true}
	for _, rawID := range initialMemberIDs {
		mid := b.resolveAndEnsureBotMemberID(ctx, rawID)
		if mid == "" || seen[mid] {
			continue
		}
		seen[mid] = true
		resolvedMembers = append(resolvedMembers, mid)
	}
	if snap.companyID == DefaultLocalCompanyID {
		b.rt.channelInitMu.RLock()
		defer b.rt.channelInitMu.RUnlock()
	}
	conv, err := snap.client.CreateConversation(ctx, contract.CreateConversationCmd{
		OpID:         uuid.NewString(),
		Actor:        snap.owner,
		CompanyID:    snap.companyID,
		Kind:         contract.Channel,
		Name:         name,
		Discoverable: true,
	})
	if err != nil {
		return nil, mapSDKErrorToPA(err)
	}
	for _, mid := range resolvedMembers {
		if err := snap.client.UpsertMember(ctx, contract.UpsertMemberCmd{
			OpID:           uuid.NewString(),
			Actor:          snap.owner,
			ConversationID: conv.ID,
			Member:         b.rt.memberForID(mid),
		}); err != nil {
			return nil, mapSDKErrorToPA(err)
		}
	}
	b.rt.markHostJoined(ctx, conv.ID)
	b.rt.cacheConversation(conv)
	_, _ = b.rt.RefreshMembers(ctx, conv.ID)
	b.rt.emitChanged("conversations", conv.ID)
	return map[string]any{
		"channelId": conv.ID,
		"epoch":     "1",
		"revision":  int(b.rt.Revision()),
	}, nil
}

// EnsureBotDM explicitly opens/creates the owner's DM with a local PA bot on
// this host and marks it joined in host_joined_conversations.
func (b *PABridge) EnsureBotDM(ctx context.Context, botID string) error {
	if b == nil || b.rt == nil || strings.TrimSpace(botID) == "" {
		return nil
	}
	target := strings.TrimSpace(botID)
	if lb, ok := b.rt.lookupLocalBot(target); ok {
		target = b.rt.EnsureLocalBotPublished(ctx, lb.ID)
	} else if !strings.HasPrefix(target, "bot_") && !strings.HasPrefix(target, "mem_") {
		target = "bot_" + target
	}
	_, _, err := b.rt.openOrCreateDM(ctx, target, true)
	if err != nil {
		return mapSDKErrorToPA(err)
	}
	return nil
}

// UpdateMembership adds or removes a bot from a V2 conversation.
func (b *PABridge) UpdateMembership(ctx context.Context, channelID, botID, action string) (map[string]any, error) {
	snap := b.rt.snapshot()
	mid := b.resolveAndEnsureBotMemberID(ctx, botID)
	if mid == "" {
		return nil, fmt.Errorf("%w: invalid bot id", pa.ErrInvalidArgument)
	}
	switch action {
	case "add":
		if err := snap.client.UpsertMember(ctx, contract.UpsertMemberCmd{
			OpID:           uuid.NewString(),
			Actor:          snap.owner,
			ConversationID: channelID,
			Member:         b.rt.memberForID(mid),
		}); err != nil {
			return nil, mapSDKErrorToPA(err)
		}
	case "remove":
		if err := snap.client.RemoveMember(ctx, contract.RemoveMemberCmd{
			OpID:           uuid.NewString(),
			Actor:          snap.owner,
			ConversationID: channelID,
			MemberID:       mid,
		}); err != nil {
			return nil, mapSDKErrorToPA(err)
		}
	default:
		return nil, fmt.Errorf("%w: unsupported membership action %q", pa.ErrInvalidArgument, action)
	}
	_, _ = b.rt.RefreshMembers(ctx, channelID)
	rev := int(b.rt.Revision())
	return map[string]any{
		"channelId":  channelID,
		"epoch":      "1",
		"revision":   rev,
		"botId":      botID,
		"generation": rev,
		"active":     action == "add",
	}, nil
}

type storedComposer struct {
	Items               []map[string]any `json:"items,omitempty"`
	ContextItems        []map[string]any `json:"context_items,omitempty"`
	ComposerDocument    map[string]any   `json:"composer_document,omitempty"`
	EmptyText           bool             `json:"empty_text,omitempty"`
	PastedAttachmentIDs []string         `json:"pasted_attachment_ids,omitempty"`
}

// A folder reference has no kind discriminator in the composer document.
func folderDocument(doc map[string]any, items []map[string]any) map[string]any {
	segments, _ := doc["segments"].([]any)
	if len(segments) == 0 || len(items) == 0 {
		return doc
	}
	folders := make(map[string]bool)
	for _, it := range items {
		if id, _ := it["id"].(string); id != "" && it["type"] == "folder" {
			folders[id] = true
		}
	}
	var updated []any
	for i, raw := range segments {
		seg, _ := raw.(map[string]any)
		id, _ := seg["id"].(string)
		if !folders[id] || seg["type"] != "reference" || seg["referenceType"] != "context" || seg["kind"] != "file" {
			continue
		}
		if updated == nil {
			updated = slices.Clone(segments)
			doc = maps.Clone(doc)
			doc["segments"] = updated
		}
		ref := maps.Clone(seg)
		delete(ref, "kind")
		updated[i] = ref
	}
	return doc
}

func (sc storedComposer) hasFolderPlaceholder(m contract.Message) bool {
	return sc.EmptyText && m.EditedAt == nil && m.Body == "[Attachment]" &&
		slices.ContainsFunc(sc.ContextItems, func(it map[string]any) bool {
			path, _ := it["path"].(string)
			return it["type"] == "folder" && path != ""
		})
}

func (r *Runtime) composerPayload(ctx context.Context, state *syncStateStore, msg contract.Message) ([]byte, error) {
	if msg.Sender.Kind == contract.Human && r.isOwnerMemberID(msg.Sender.ID) {
		if raw, ok := r.postingComposers.Load([2]string{msg.ConversationID, msg.ClientMsgID}); ok {
			return raw.([]byte), nil
		}
	}
	return state.GetComposer(ctx, msg.ID)
}

// Keep local paths out of the shared message body, including Slack mirrors.
func (r *Runtime) localWakeMessage(ctx context.Context, msg contract.Message) im.Message {
	m := toIMMessage(msg)
	if msg.Sender.Kind != contract.Human || !r.isOwnerMemberID(msg.Sender.ID) {
		return m
	}
	raw, err := r.composerPayload(ctx, r.snapshot().state, msg)
	var sc storedComposer
	if err != nil || len(raw) == 0 || json.Unmarshal(raw, &sc) != nil {
		return m
	}
	if sc.hasFolderPlaceholder(msg) {
		m.Body = ""
	}
	var notes []string
	for _, it := range sc.ContextItems {
		if path, _ := it["path"].(string); it["type"] == "folder" && path != "" {
			notes = append(notes, fmt.Sprintf("[Folder: %q]", path))
		}
	}
	return appendWakeAttachmentNotes(m, notes)
}

func (b *PABridge) buildBaseMessageItem(
	ctx context.Context,
	channelID string,
	m contract.Message,
	seq int,
	members []contract.Member,
	deliveries map[string][]map[string]any,
	deliveryState string,
	deliveryError string,
	snap runtimeSnapshot,
) map[string]any {
	if seq <= 0 {
		seq = 1
	}
	createdMs := m.CreatedAt.UnixMilli()
	if createdMs < 0 {
		createdMs = 0
	}
	item := map[string]any{
		"id":              clampID(m.ID, "msg"),
		"seq":             seq,
		"createdAt":       createdMs,
		"author":          b.actorFromContractActor(m.Sender, members, snap),
		"text":            m.Body,
		"mentionedBotIds": b.projectMentionedBotIDs(m.Mentions),
		"attachments":     b.projectAttachments(m.Attachments),
		"deliveryState":   deliveryState,
	}
	if m.ClientMsgID != "" {
		item["clientMsgId"] = m.ClientMsgID
	}
	if m.EditedAt != nil {
		item["editedAt"] = m.EditedAt.UnixMilli()
	}
	if m.DeletedAt != nil {
		item["deletedAt"] = m.DeletedAt.UnixMilli()
	}
	if deliveryError != "" {
		item["deliveryError"] = deliveryError
	}
	if rx := b.projectReactions(m.Reactions, snap); len(rx) > 0 {
		item["reactions"] = rx
	}
	if d := deliveries[m.ID]; len(d) > 0 && b.isOwnerID(m.Sender.ID, snap) {
		item["deliveries"] = d
	}
	if snap.state != nil {
		if raw, err := b.rt.composerPayload(ctx, snap.state, m); err == nil && len(raw) > 0 {
			var sc storedComposer
			if json.Unmarshal(raw, &sc) == nil {
				if len(sc.ContextItems) > 0 {
					item["context_items"] = sc.ContextItems
					if sc.hasFolderPlaceholder(m) {
						item["text"] = ""
					}
					if len(sc.PastedAttachmentIDs) > 0 && len(m.Attachments) > 0 {
						hidden := make(map[string]bool, len(sc.PastedAttachmentIDs))
						for _, id := range sc.PastedAttachmentIDs {
							if trimmed := strings.TrimSpace(id); trimmed != "" {
								hidden[trimmed] = true
							}
						}
						filtered := make([]contract.AttachmentRef, 0, len(m.Attachments))
						for _, att := range m.Attachments {
							if !hidden[strings.TrimSpace(att.ID)] {
								filtered = append(filtered, att)
							}
						}
						item["attachments"] = b.projectAttachments(filtered)
					}
				}
				if sc.ComposerDocument != nil {
					item["composer_document"] = sc.ComposerDocument
				}
			}
		}
	}
	return item
}

// Neither SDK store includes thread-only rows or reply counts in the main
// timeline. SendMessage atomically appends MessageCreated at the message's
// sequence. Only a complete event suffix including a root's creation proves
// it has no replies. Never infer emptiness from a missing alsoSend row.
func emptyHistoryThreads(ctx context.Context, snap runtimeSnapshot, channelID string, roots map[string]int64) map[string]bool {
	var first int64
	for _, seq := range roots {
		if seq > 0 && (first == 0 || seq < first) {
			first = seq
		}
	}
	if first == 0 {
		return nil
	}
	client, company := snap.client, snap.companyID
	if split, ok := client.(*splitClient); ok {
		local, err := split.isLocal(ctx, channelID)
		if err != nil {
			return nil
		}
		if local {
			client, company = split.local, DefaultLocalCompanyID
		} else {
			client = split.remote
		}
	}
	if remote, ok := client.(*sdk.Remote); ok {
		if remote != snap.remote || snap.historyEvents == nil {
			return nil
		}
		client = snap.historyEvents
	}
	const eventLimit = 256
	events, err := client.ListEvents(ctx, company, first-1, eventLimit)
	if err != nil || len(events) >= eventLimit {
		return nil
	}
	empty := make(map[string]bool)
	for _, event := range events {
		if event.Type != contract.MessageCreated || event.ConversationID != channelID {
			continue
		}
		var msg contract.Message
		if json.Unmarshal(event.Payload, &msg) != nil || msg.ID == "" || msg.Seq != event.Seq {
			return nil
		}
		if msg.RootID != "" {
			delete(empty, msg.RootID)
		} else if roots[msg.ID] == event.Seq {
			empty[msg.ID] = true
		}
	}
	return empty
}

func historyReplies(ctx context.Context, snap runtimeSnapshot, channelID string, roots map[string]int64) map[string][]contract.Message {
	empty := emptyHistoryThreads(ctx, snap, channelID, roots)
	ids := make([]string, 0, len(roots))
	for id := range roots {
		if !empty[id] {
			ids = append(ids, id)
		}
	}
	const maxThreadReads = 4
	results := make([][]contract.Message, len(ids))
	runBounded(ctx, len(ids), maxThreadReads, func(ctx context.Context, i int) {
		all, err := snap.client.ListMessages(ctx, channelID, ids[i])
		if err != nil {
			return
		}
		for _, m := range all {
			if m.ID != ids[i] {
				results[i] = append(results[i], m)
			}
		}
	})
	replies := make(map[string][]contract.Message, len(ids))
	for i, id := range ids {
		replies[id] = results[i]
	}
	return replies
}

// GetHistory returns the V2 main channel timeline (root posts + single-row alsoSend replies, ZERO mirror rows).
func (b *PABridge) GetHistory(ctx context.Context, channelID, cursor string, limit int) (map[string]any, error) {
	return b.historyPage(ctx, channelID, cursor, "", limit, nil)
}

// GetHistoryAt reuses the time index, then reads the same bounded window as
// a search jump. Store-less clients locate the anchor in the SDK snapshot.
func (b *PABridge) GetHistoryAt(ctx context.Context, channelID string, at int64, limit int) (map[string]any, error) {
	if h := b.partsOf(ctx, b.rt.snapshot(), channelID); h != nil {
		scope := historyScope{conv: channelID}
		order := h.order(scope)
		order.mu.Lock()
		var id string
		if err := order.update(ctx, h, scope); err == nil && len(order.places) > 0 {
			i := sort.Search(len(order.places), func(i int) bool { return order.places[i].at.UnixMilli() >= at })
			seq := order.places[min(i, len(order.places)-1)].seq
			_ = h.read.QueryRowContext(ctx, "SELECT id FROM messages WHERE conv=? AND seq=?", channelID, seq).Scan(&id)
		}
		order.mu.Unlock()
		if id != "" {
			return b.GetHistoryAround(ctx, channelID, id, limit)
		}
	}
	return b.historyPage(ctx, channelID, "", "", limit, &at)
}

// GetHistoryAround returns the page of the timeline with entryID in its middle
// (a search result far back). newerCursor names the first entry after the page:
// read around it for the next one. ErrNotFound when the timeline has no such entry.
func (b *PABridge) GetHistoryAround(ctx context.Context, channelID, entryID string, limit int) (map[string]any, error) {
	return b.historyPage(ctx, channelID, "", entryID, limit, nil)
}

// readTimeline lists the messages historyPage cuts its page from: a window
// around the page, or the whole conversation when only the SDK can read it.
func (b *PABridge) readTimeline(ctx context.Context, snap runtimeSnapshot, channelID, cursor, around string, limit int) (msgs []contract.Message, whole bool, err error) {
	if history := b.partsOf(ctx, snap, channelID); history != nil {
		if msgs, err = history.window(ctx, historyScope{conv: channelID}, cursor, around, limit); err == nil {
			return msgs, false, nil
		}
	}
	msgs, err = snap.client.ListMessages(ctx, channelID, "")
	return msgs, true, err
}

// partsOf returns the reader for a conversation whose page can be read by
// itself. Messages that wait to be sent count as entries after the stored ones,
// so a conversation that has any is read as a whole.
func (b *PABridge) partsOf(ctx context.Context, snap runtimeSnapshot, channelID string) *messageHistory {
	if pend, fail := b.rt.pendingAndFailedForConv(channelID); len(pend)+len(fail) > 0 {
		return nil
	}
	return b.rt.historyOf(ctx, snap.client, channelID)
}

// countUnread counts the unread messages of a conversation of this Host.
func (b *PABridge) countUnread(ctx context.Context, snap runtimeSnapshot, convID string, readSeq int64) (int, bool) {
	history := b.rt.historyOf(ctx, snap.client, convID)
	if history == nil {
		return 0, false
	}
	n, err := history.unread(ctx, convID, readSeq, snap.owner.ID)
	if err != nil {
		if msgs, lErr := snap.client.ListMessages(ctx, convID, ""); lErr == nil {
			b.rt.cacheMessages(convID, msgs) // counted from there
		}
	}
	return n, err == nil
}

// threadSummaries describes the threads under these roots.
func (b *PABridge) threadSummaries(ctx context.Context, snap runtimeSnapshot, channelID string, roots map[string]int64) map[string]threadSummary {
	isOwner := func(id string) bool { return b.isOwnerID(id, snap) }
	if history := b.rt.historyOf(ctx, snap.client, channelID); history != nil {
		if out, err := history.summaries(ctx, channelID, slices.Collect(maps.Keys(roots)), isOwner); err == nil {
			return out
		}
	}
	out := make(map[string]threadSummary, len(roots))
	for id, replies := range historyReplies(ctx, snap, channelID, roots) {
		out[id] = summarizeThread(replies, isOwner)
	}
	return out
}

func (b *PABridge) historyPage(ctx context.Context, channelID, cursor, around string, limit int, at *int64) (map[string]any, error) {
	if limit <= 0 || limit > 100 {
		limit = 50
	}
	snap := b.rt.snapshot()
	cachedMem, hasCachedMem, freshMem := b.rt.cachedMembersFresh(channelID)

	var (
		msgs    []contract.Message
		whole   bool
		err     error
		members []contract.Member
		mErr    error
	)
	read := func() ([]contract.Message, bool, error) {
		if at != nil {
			msgs, err := snap.client.ListMessages(ctx, channelID, "")
			return msgs, true, err
		}
		return b.readTimeline(ctx, snap, channelID, cursor, around, limit)
	}
	if hasCachedMem {
		members = cachedMem
		if !freshMem {
			b.rt.triggerMembersRefreshAsync(channelID)
		}
		msgs, whole, err = read()
	} else {
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			msgs, whole, err = read()
		}()
		go func() {
			defer wg.Done()
			mCtx, cancel := b.rt.withWANTimeout(ctx, wanRequestTimeout)
			defer cancel()
			members, mErr = snap.client.ListMembers(mCtx, channelID)
		}()
		wg.Wait()
		if mErr == nil {
			b.rt.cacheMembers(channelID, members)
		} else if cached, ok := b.rt.cachedMembers(channelID); ok {
			members = cached
		}
	}
	if err != nil {
		cached := b.rt.cachedMessages(channelID)
		pend, fail := b.rt.pendingAndFailedForConv(channelID)
		if len(cached) == 0 && len(pend) == 0 && len(fail) == 0 {
			return nil, mapSDKErrorToPA(err)
		}
		msgs = cached
	} else if whole {
		b.rt.cacheMessages(channelID, msgs)
	}
	b.rt.ensureRemoteMembersForMembers(ctx, members)

	// Merge pending & failed offline messages (deduplicated by ClientMsgID).
	seenClientIDs := make(map[string]bool, len(msgs))
	for _, m := range msgs {
		if m.ClientMsgID != "" {
			seenClientIDs[m.ClientMsgID] = true
		}
	}
	type msgEntry struct {
		msg           contract.Message
		deliveryState string
		deliveryError string
	}
	combined := make([]msgEntry, 0, len(msgs)+4)
	for _, m := range msgs {
		ds := "sent"
		if m.Pending {
			ds = "pending"
		}
		combined = append(combined, msgEntry{msg: m, deliveryState: ds})
	}
	pend, fail := b.rt.pendingAndFailedForConv(channelID)
	sort.Slice(pend, func(i, j int) bool { return pend[i].CreatedAt.Before(pend[j].CreatedAt) })
	for _, pm := range pend {
		if pm.RootID != "" && !pm.AlsoSend {
			continue
		}
		if pm.ClientMsgID != "" && seenClientIDs[pm.ClientMsgID] {
			continue
		}
		seenClientIDs[pm.ClientMsgID] = true
		combined = append(combined, msgEntry{msg: pm, deliveryState: "pending"})
	}
	sort.Slice(fail, func(i, j int) bool { return fail[i].At.Before(fail[j].At) })
	for _, fm := range fail {
		if fm.Cmd.RootID != "" && !fm.Cmd.AlsoSend {
			continue
		}
		if fm.Cmd.ClientMsgID != "" && seenClientIDs[fm.Cmd.ClientMsgID] {
			continue
		}
		seenClientIDs[fm.Cmd.ClientMsgID] = true
		combined = append(combined, msgEntry{
			msg: contract.Message{
				ID:             "failed-" + fm.Cmd.ClientMsgID,
				ClientMsgID:    fm.Cmd.ClientMsgID,
				ConversationID: fm.Cmd.ConversationID,
				Sender:         fm.Cmd.Actor,
				Body:           fm.Cmd.Body,
				RootID:         fm.Cmd.RootID,
				AlsoSend:       fm.Cmd.AlsoSend,
				Mentions:       fm.Cmd.Mentions,
				Attachments:    fm.Cmd.Attachments,
				CreatedAt:      fm.At,
			},
			deliveryState: "failed",
			deliveryError: fm.Error,
		})
	}

	if at != nil && len(combined) > 0 {
		around = combined[len(combined)-1].msg.ID
		for _, entry := range combined {
			if entry.msg.CreatedAt.UnixMilli() >= *at {
				around = entry.msg.ID
				break
			}
		}
	}
	startIdx, endIdx, ok := pageBounds(len(combined), func(i int) string { return combined[i].msg.ID }, cursor, around, limit)
	if !ok {
		return nil, fmt.Errorf("%w: message not found", pa.ErrNotFound)
	}
	hasMore := startIdx > 0
	page := combined[startIdx:endIdx]

	readCursorSeq := b.resolveReadSeq(ctx, channelID, snap)
	deliveries := b.projectDeliveries(channelID)

	// Index roots in memory for quick alsoSend excerpt/count lookups.
	rootsByID := make(map[string]contract.Message, len(combined))
	for _, e := range combined {
		if e.msg.RootID == "" {
			rootsByID[e.msg.ID] = e.msg
		}
	}

	// An alsoSend row requires its thread even when the root is off-page.
	rootSeq := make(map[string]int64)
	for _, e := range page {
		m := e.msg
		if m.RootID != "" {
			rootSeq[m.RootID] = 0
		} else if m.ID != "" && e.deliveryState == "sent" {
			if _, seen := rootSeq[m.ID]; !seen {
				rootSeq[m.ID] = m.Seq
			}
		}
	}
	threads := b.threadSummaries(ctx, snap, channelID, rootSeq)

	items := make([]map[string]any, 0, len(page))
	lastSeq := 0
	readThrough := 0
	for i, entry := range page {
		m := entry.msg
		seq := int(m.Seq)
		if seq <= 0 {
			seq = startIdx + i + 1
		}
		if seq > lastSeq {
			lastSeq = seq
		}
		if m.Seq > 0 && m.Seq <= readCursorSeq && seq > readThrough {
			readThrough = seq
		}

		item := b.buildBaseMessageItem(ctx, channelID, m, seq, members, deliveries, entry.deliveryState, entry.deliveryError, snap)

		// V2 single-row alsoSend projection (ZERO mirror rows).
		if m.AlsoSend && m.RootID != "" {
			item["kind"] = "reply"
			item["rootId"] = clampID(m.RootID, m.RootID)
			item["alsoSend"] = true
			root, ok := rootsByID[m.RootID]
			if !ok {
				if fetched, fErr := snap.client.GetMessage(ctx, channelID, m.RootID); fErr == nil {
					root = fetched
					rootsByID[m.RootID] = fetched
					ok = true
				}
			}
			if ok {
				if excerpt := conversationRootExcerpt(root.Body); excerpt != "" {
					item["rootExcerpt"] = excerpt
				}
			}
			if n := threads[m.RootID].replies; n > 0 {
				item["rootReplyCount"] = n
			}
		} else {
			item["kind"] = "post"
			thread := threads[m.ID]
			var latestReply any
			hasUnread := false
			if thread.replies > 0 {
				last := thread.last
				latestReply = map[string]any{
					"id":     clampID(last.ID, last.ID),
					"author": b.actorFromContractActor(last.Sender, members, snap),
					"at":     last.CreatedAt.UnixMilli(),
				}
				hasUnread = thread.fromOthers > b.resolveThreadReadSeq(ctx, channelID, m.ID, snap)
			}
			item["summary"] = map[string]any{
				"replyCount":       thread.replies,
				"latestReply":      latestReply,
				"hasUnreadReplies": hasUnread,
			}
		}
		items = append(items, item)
	}

	var nextCursor, newerCursor any
	if hasMore && len(page) > 0 {
		nextCursor = page[0].msg.ID
	}
	if around != "" && endIdx < len(combined) {
		newerCursor = combined[endIdx].msg.ID
	}
	var visibleFence any
	if len(items) > 0 {
		visibleFence = fmt.Sprintf("im:%s:%d", channelID, lastSeq)
	}
	return map[string]any{
		"channelId":        channelID,
		"epoch":            "1",
		"revision":         int(b.rt.Revision()),
		"readThrough":      readThrough,
		"deliveredThrough": lastSeq,
		"visibleFence":     visibleFence,
		"nextCursor":       nextCursor,
		"newerCursor":      newerCursor,
		"items":            items,
	}, nil
}

// pageBounds finds the page [start, end) of n entries in time order: the last
// limit before the entry cursor names (or before the end), or limit entries
// with around in their middle. ok is false when around names no entry.
func pageBounds(n int, id func(int) string, cursor, around string, limit int) (start, end int, ok bool) {
	find := func(want string) int {
		for i := 0; i < n; i++ {
			if id(i) == want {
				return i
			}
		}
		return -1
	}
	end = n
	if around != "" {
		at := find(around)
		if at < 0 {
			return 0, 0, false
		}
		end = min(n, at+(limit+1)/2)
	} else if cursor != "" {
		if at := find(cursor); at >= 0 {
			end = at
		}
	}
	start = max(0, end-limit)
	if around != "" {
		// Near the start of the conversation the page fills up with later entries.
		end = min(n, start+limit)
	}
	return start, end, true
}

// GetThread returns a V2 thread root plus its replies with all camelCase V2 fields.
func (b *PABridge) GetThread(ctx context.Context, channelID, rootID, cursor string, limit int) (map[string]any, error) {
	return b.threadPage(ctx, channelID, rootID, cursor, "", limit)
}

// GetThreadAround is GetHistoryAround for the replies of one thread.
func (b *PABridge) GetThreadAround(ctx context.Context, channelID, rootID, entryID string, limit int) (map[string]any, error) {
	return b.threadPage(ctx, channelID, rootID, "", entryID, limit)
}

// readThread lists the messages threadPage cuts its page from, like
// readTimeline. The summary says what the replies outside a window add; it is
// nil when the list has them all.
func (b *PABridge) readThread(ctx context.Context, snap runtimeSnapshot, channelID, rootID, cursor, around string, limit int) ([]contract.Message, *threadSummary, error) {
	if history := b.partsOf(ctx, snap, channelID); history != nil {
		msgs, err := history.window(ctx, historyScope{conv: channelID, root: rootID}, cursor, around, limit)
		if err == nil {
			sums, sErr := history.summaries(ctx, channelID, []string{rootID}, func(id string) bool { return b.isOwnerID(id, snap) })
			if sErr == nil {
				sum := sums[rootID]
				return msgs, &sum, nil
			}
		}
	}
	msgs, err := snap.client.ListMessages(ctx, channelID, rootID)
	return msgs, nil, err
}

func (b *PABridge) threadPage(ctx context.Context, channelID, rootID, cursor, around string, limit int) (map[string]any, error) {
	if limit <= 0 || limit > 100 {
		limit = 50
	}
	snap := b.rt.snapshot()
	allMsgs, summary, err := b.readThread(ctx, snap, channelID, rootID, cursor, around, limit)
	if err != nil {
		return nil, mapSDKErrorToPA(err)
	}
	members, mErr := snap.client.ListMembers(ctx, channelID)
	if mErr == nil {
		b.rt.cacheMembers(channelID, members)
	} else if cached, ok := b.rt.cachedMembers(channelID); ok {
		members = cached
	}
	b.rt.ensureRemoteMembersForMembers(ctx, members)

	var rootMsg *contract.Message
	type replyEntry struct {
		msg           contract.Message
		deliveryState string
		deliveryError string
	}
	repliesAll := make([]replyEntry, 0, len(allMsgs))
	seenClientIDs := make(map[string]bool, len(allMsgs))
	for i := range allMsgs {
		m := allMsgs[i]
		if m.ClientMsgID != "" {
			seenClientIDs[m.ClientMsgID] = true
		}
		if m.ID == rootID {
			cp := m
			rootMsg = &cp
			continue
		}
		ds := "sent"
		if m.Pending {
			ds = "pending"
		}
		repliesAll = append(repliesAll, replyEntry{msg: m, deliveryState: ds})
	}
	if rootMsg == nil {
		fetched, fErr := snap.client.GetMessage(ctx, channelID, rootID)
		if fErr != nil {
			return nil, fmt.Errorf("%w: thread root not found", pa.ErrNotFound)
		}
		rootMsg = &fetched
	}

	// Merge pending/failed replies for this thread.
	pend, fail := b.rt.pendingAndFailedForConv(channelID)
	for _, pm := range pend {
		if pm.RootID != rootID || (pm.ClientMsgID != "" && seenClientIDs[pm.ClientMsgID]) {
			continue
		}
		seenClientIDs[pm.ClientMsgID] = true
		repliesAll = append(repliesAll, replyEntry{msg: pm, deliveryState: "pending"})
	}
	for _, fm := range fail {
		if fm.Cmd.RootID != rootID || (fm.Cmd.ClientMsgID != "" && seenClientIDs[fm.Cmd.ClientMsgID]) {
			continue
		}
		seenClientIDs[fm.Cmd.ClientMsgID] = true
		repliesAll = append(repliesAll, replyEntry{
			msg: contract.Message{
				ID:             "failed-" + fm.Cmd.ClientMsgID,
				ClientMsgID:    fm.Cmd.ClientMsgID,
				ConversationID: fm.Cmd.ConversationID,
				Sender:         fm.Cmd.Actor,
				Body:           fm.Cmd.Body,
				RootID:         fm.Cmd.RootID,
				AlsoSend:       fm.Cmd.AlsoSend,
				Mentions:       fm.Cmd.Mentions,
				Attachments:    fm.Cmd.Attachments,
				CreatedAt:      fm.At,
			},
			deliveryState: "failed",
			deliveryError: fm.Error,
		})
	}

	startIdx, endIdx, ok := pageBounds(len(repliesAll), func(i int) string { return repliesAll[i].msg.ID }, cursor, around, limit)
	if !ok {
		return nil, fmt.Errorf("%w: reply not found", pa.ErrNotFound)
	}
	hasMore := startIdx > 0
	page := repliesAll[startIdx:endIdx]

	readCursorSeq := b.resolveThreadReadSeq(ctx, channelID, rootID, snap)
	deliveries := b.projectDeliveries(channelID)

	rootSeq := int(rootMsg.Seq)
	if rootSeq <= 0 {
		rootSeq = 1
	}
	lastSeq := rootSeq
	readThrough := 0
	if rootMsg.Seq > 0 && rootMsg.Seq <= readCursorSeq {
		readThrough = rootSeq
	}

	replyItems := make([]map[string]any, 0, len(page))
	var latestReply any
	if summary == nil {
		all := make([]contract.Message, len(repliesAll))
		for i, entry := range repliesAll {
			all[i] = entry.msg
		}
		sum := summarizeThread(all, func(id string) bool { return b.isOwnerID(id, snap) })
		summary = &sum
	}
	for i, entry := range page {
		rep := entry.msg
		seq := int(rep.Seq)
		if seq <= 0 {
			seq = rootSeq + startIdx + i + 1
		}
		if seq > lastSeq {
			lastSeq = seq
		}
		if rep.Seq > 0 && rep.Seq <= readCursorSeq && seq > readThrough {
			readThrough = seq
		}
		item := b.buildBaseMessageItem(ctx, channelID, rep, seq, members, deliveries, entry.deliveryState, entry.deliveryError, snap)
		item["kind"] = "reply"
		item["rootId"] = clampID(rootID, rootID)
		item["alsoSend"] = rep.AlsoSend
		replyItems = append(replyItems, item)
		latestReply = map[string]any{
			"id":     clampID(rep.ID, rep.ID),
			"author": item["author"],
			"at":     rep.CreatedAt.UnixMilli(),
		}
	}

	rootItem := b.buildBaseMessageItem(ctx, channelID, *rootMsg, rootSeq, members, deliveries, "sent", "", snap)
	rootItem["kind"] = "post"
	rootItem["summary"] = map[string]any{
		"replyCount":       summary.replies,
		"latestReply":      latestReply,
		"hasUnreadReplies": summary.fromOthers > readCursorSeq,
	}

	var nextCursor, newerCursor any
	if hasMore && len(page) > 0 {
		nextCursor = page[0].msg.ID
	}
	if around != "" && endIdx < len(repliesAll) {
		newerCursor = repliesAll[endIdx].msg.ID
	}
	return map[string]any{
		"channelId":        channelID,
		"epoch":            "1",
		"revision":         int(b.rt.Revision()),
		"readThrough":      readThrough,
		"deliveredThrough": lastSeq,
		"visibleFence":     fmt.Sprintf("im:%s:%s:%d", channelID, rootID, lastSeq),
		"nextCursor":       nextCursor,
		"newerCursor":      newerCursor,
		"root":             rootItem,
		"items":            replyItems,
	}, nil
}

func detectAttachmentMIME(filename string, head []byte) string {
	if ext := strings.ToLower(filepath.Ext(strings.TrimSpace(filename))); ext != "" {
		if byExt := strings.TrimSpace(mime.TypeByExtension(ext)); byExt != "" && !strings.EqualFold(byExt, "application/octet-stream") {
			return byExt
		}
	}
	if len(head) > 0 {
		if detected := strings.TrimSpace(http.DetectContentType(head)); detected != "" {
			return detected
		}
	}
	return "application/octet-stream"
}

type localAttachment struct {
	path string
	name string
	info os.FileInfo
}

func resolveLocalAttachment(rawPath, displayName string) (localAttachment, error) {
	cleanPath := filepath.Clean(strings.TrimSpace(rawPath))
	if cleanPath == "" || cleanPath == "." {
		return localAttachment{}, fmt.Errorf("%w: attachment path is required", pa.ErrInvalidArgument)
	}
	realPath, err := filepath.EvalSymlinks(cleanPath)
	if err != nil {
		return localAttachment{}, fmt.Errorf("%w: attachment file unavailable", pa.ErrNotFound)
	}
	fi, err := os.Stat(realPath)
	if err != nil {
		return localAttachment{}, fmt.Errorf("%w: attachment must be a regular file", pa.ErrInvalidArgument)
	}
	name := strings.TrimSpace(displayName)
	if name == "" {
		name = filepath.Base(cleanPath)
	}
	return localAttachment{path: realPath, name: name, info: fi}, nil
}

func (r *Runtime) uploadLocalAttachmentFile(ctx context.Context, channelID, rawPath, displayName string) (contract.AttachmentRef, error) {
	file, err := resolveLocalAttachment(rawPath, displayName)
	if err != nil {
		return contract.AttachmentRef{}, err
	}
	return r.uploadResolvedAttachment(ctx, channelID, file)
}

func (r *Runtime) uploadResolvedAttachment(ctx context.Context, channelID string, file localAttachment) (contract.AttachmentRef, error) {
	fi := file.info
	if !fi.Mode().IsRegular() {
		return contract.AttachmentRef{}, fmt.Errorf("%w: attachment must be a regular file", pa.ErrInvalidArgument)
	}
	if fi.Size() <= 0 {
		return contract.AttachmentRef{}, fmt.Errorf("%w: attachment file is empty", pa.ErrInvalidArgument)
	}
	if fi.Size() > maxV2AttachmentBytes {
		return contract.AttachmentRef{}, fmt.Errorf("%w: attachment exceeds 25 MiB limit", pa.ErrInvalidArgument)
	}
	f, err := os.Open(file.path)
	if err != nil {
		return contract.AttachmentRef{}, fmt.Errorf("%w: unable to read attachment file", pa.ErrNotFound)
	}
	defer func() { _ = f.Close() }()

	filename := filepath.Base(strings.ReplaceAll(file.name, "\\", "/"))
	if filename == "" || filename == "." || filename == ".." {
		filename = "attachment.bin"
	}

	head := make([]byte, 512)
	n, rErr := f.Read(head)
	if rErr != nil && !errors.Is(rErr, io.EOF) {
		return contract.AttachmentRef{}, fmt.Errorf("%w: unable to read attachment file", pa.ErrInvalidArgument)
	}
	head = head[:n]
	reader := io.LimitReader(io.MultiReader(bytes.NewReader(head), f), maxV2AttachmentBytes)

	ref, err := r.Client().UploadAttachment(ctx, channelID, filename, reader)
	if err != nil {
		return contract.AttachmentRef{}, mapSDKErrorToPA(err)
	}
	if ct := strings.TrimSpace(ref.ContentType); ct == "" || strings.EqualFold(ct, "application/octet-stream") {
		ref.ContentType = detectAttachmentMIME(filename, head)
	}
	return ref, nil
}

func (b *PABridge) prepareV2Attachments(
	ctx context.Context,
	channelID string,
	items []map[string]any,
	contextItems []map[string]any,
) ([]contract.AttachmentRef, []map[string]any, []string, error) {
	var atts []contract.AttachmentRef
	seenIDs := make(map[string]bool)
	seenPaths := make(map[string]bool)
	usedNames := make(map[string]bool)

	addRef := func(ref contract.AttachmentRef) {
		id := strings.TrimSpace(ref.ID)
		if id == "" || seenIDs[id] {
			return
		}
		seenIDs[id] = true
		if name := filepath.Base(strings.ReplaceAll(strings.TrimSpace(ref.Name), "\\", "/")); name != "" {
			usedNames[name] = true
		}
		atts = append(atts, ref)
	}

	for _, it := range items {
		if it == nil {
			continue
		}
		pathVal, _ := it["path"].(string)
		pathVal = strings.TrimSpace(pathVal)
		nameVal, _ := it["name"].(string)
		nameVal = strings.TrimSpace(nameVal)
		mimeType, _ := it["mime"].(string)
		if mimeType == "" {
			mimeType, _ = it["content_type"].(string)
		}
		var size int64
		switch v := it["size"].(type) {
		case float64:
			size = int64(v)
		case int64:
			size = v
		case int:
			size = int64(v)
		}

		// 1. Pre-uploaded V2 attachment reference (explicit ref/id or imv2-attachment://<id> sentinel).
		id, _ := it["ref"].(string)
		if strings.TrimSpace(id) == "" {
			id, _ = it["id"].(string)
		}
		id = strings.TrimSpace(id)
		if id == "" && strings.HasPrefix(pathVal, v2AttachmentPathPrefix) {
			id = strings.TrimSpace(strings.TrimPrefix(pathVal, v2AttachmentPathPrefix))
		}
		if id != "" {
			if nameVal == "" {
				nameVal = id
			}
			addRef(contract.AttachmentRef{
				ID:          id,
				Name:        nameVal,
				ContentType: strings.TrimSpace(mimeType),
				Size:        size,
			})
			continue
		}

		// 2. Local disk image/file item (picked/dropped/session-uploaded): upload bytes via V2 SDK.
		if pathVal != "" {
			clean := filepath.Clean(pathVal)
			if seenPaths[clean] {
				continue
			}
			seenPaths[clean] = true
			ref, err := b.rt.uploadLocalAttachmentFile(ctx, channelID, clean, nameVal)
			if err != nil {
				return nil, nil, nil, err
			}
			addRef(ref)
		}
	}

	var remainingContext []map[string]any
	var pastedAttIDs []string
	pasteIdx := 0
	for _, it := range contextItems {
		if it == nil {
			continue
		}
		typ, _ := it["type"].(string)
		pathVal, _ := it["path"].(string)
		pathVal = strings.TrimSpace(pathVal)
		if (typ == "file" || it["type"] == nil || it["type"] == "") && pathVal != "" {
			clean := filepath.Clean(pathVal)
			if seenPaths[clean] {
				continue
			}
			nameVal, _ := it["name"].(string)
			file, err := resolveLocalAttachment(clean, nameVal)
			if err != nil {
				return nil, nil, nil, err
			}
			if !file.info.IsDir() {
				seenPaths[clean] = true
				ref, err := b.rt.uploadResolvedAttachment(ctx, channelID, file)
				if err != nil {
					return nil, nil, nil, err
				}
				addRef(ref)
				continue
			}
			typ = "folder"
		}
		if typ == "folder" && pathVal != "" {
			it = maps.Clone(it)
			it["type"] = "folder"
			if id, _ := it["id"].(string); id == "" {
				it["id"] = uuid.NewString()
			}
			if name, _ := it["name"].(string); name == "" {
				it["name"] = filepath.Base(pathVal)
			}
		}
		if typ == "pastedText" {
			rawText, _ := it["text"].(string)
			if rawText != "" {
				filename := nextPastedTextFilename(usedNames, &pasteIdx)
				ref, err := b.rt.uploadAttachmentBytes(ctx, channelID, filename, []byte(rawText), "text/plain; charset=utf-8")
				if err != nil {
					return nil, nil, nil, err
				}
				addRef(ref)
				if id := strings.TrimSpace(ref.ID); id != "" {
					pastedAttIDs = append(pastedAttIDs, id)
				}
			}
		}
		remainingContext = append(remainingContext, it)
	}
	return atts, remainingContext, pastedAttIDs, nil
}

// PostMessage sends a root message or thread reply (with optional alsoSend, mentions, attachments).
func (b *PABridge) PostMessage(ctx context.Context, channelID string, req pa.UnifiedIMPostRequest) (map[string]any, error) {
	originalText := strings.TrimSpace(req.Text)
	text := originalText
	hasComposer := len(req.Items) > 0 || len(req.ContextItems) > 0 || req.ComposerDocument != nil
	if text == "" && !hasComposer {
		return nil, fmt.Errorf("%w: message text is required", pa.ErrInvalidArgument)
	}

	snap := b.rt.snapshot()
	mentionIDs := make([]string, 0, len(req.MentionedBotIDs))
	for _, rawID := range req.MentionedBotIDs {
		if mid := b.resolveAndEnsureBotMemberID(ctx, rawID); mid != "" {
			mentionIDs = append(mentionIDs, mid)
		}
	}
	mentions := b.rt.buildMentions(mentionIDs)

	rootID := ""
	if req.Action == "reply" || strings.TrimSpace(req.RootID) != "" {
		rootID = strings.TrimSpace(req.RootID)
	}
	clientMsgID := strings.TrimSpace(req.ClientKey)
	if clientMsgID == "" {
		clientMsgID = uuid.NewString()
	}

	atts, remainingContext, pastedAttIDs, err := b.prepareV2Attachments(ctx, channelID, req.Items, req.ContextItems)
	if err != nil {
		return nil, err
	}
	// Gian-IM V2 core accepts an empty Body whenever Attachments is non-empty;
	// only synthesize a fallback label for non-file composer-only payloads (e.g. folder).
	if text == "" && len(atts) == 0 && hasComposer {
		text = "[Attachment]"
	}

	var composer []byte
	if len(remainingContext) > 0 || len(pastedAttIDs) > 0 {
		composer, err = json.Marshal(storedComposer{
			ContextItems:        remainingContext,
			ComposerDocument:    folderDocument(req.ComposerDocument, remainingContext),
			EmptyText:           originalText == "",
			PastedAttachmentIDs: pastedAttIDs,
		})
		if err != nil {
			return nil, fmt.Errorf("%w: invalid composer", pa.ErrInvalidArgument)
		}
		// The SDK can publish MessageCreated before SendMessage returns the ID
		// we need to persist the local composer.
		key := [2]string{channelID, clientMsgID}
		if _, loaded := b.rt.postingComposers.LoadOrStore(key, composer); !loaded {
			defer b.rt.postingComposers.Delete(key)
		}
	}
	msg, err := snap.client.SendMessage(ctx, contract.SendMessageCmd{
		ClientMsgID:    clientMsgID,
		Actor:          snap.owner,
		ConversationID: channelID,
		Body:           text,
		RootID:         rootID,
		AlsoSend:       req.AlsoSend,
		Mentions:       mentions,
		Attachments:    atts,
	})
	if err != nil {
		return nil, mapSDKErrorToPA(err)
	}
	if !msg.Pending {
		b.rt.upsertCachedMessage(msg)
	}
	b.rt.markHostJoined(ctx, channelID)

	entryID := msg.ID
	if entryID == "" {
		entryID = "pending-" + msg.ClientMsgID
	}
	if len(composer) > 0 && snap.state != nil {
		_ = snap.state.SaveComposer(ctx, entryID, composer)
	}

	effRoot := entryID
	if msg.RootID != "" {
		effRoot = msg.RootID
	}
	return map[string]any{
		"channelId": channelID,
		"epoch":     "1",
		"revision":  int(b.rt.Revision()),
		"entryId":   entryID,
		"rootId":    effRoot,
	}, nil
}

func (b *PABridge) resolveReadSeq(ctx context.Context, channelID string, snap runtimeSnapshot) int64 {
	var readSeq int64
	if cached, ok := b.rt.cachedReadCursor(channelID); ok {
		readSeq = cached.Seq
	}
	if cur, err := snap.client.GetReadCursor(ctx, channelID, snap.owner.ID); err == nil {
		b.rt.cacheReadCursor(channelID, cur)
		if cur.Seq > readSeq {
			readSeq = cur.Seq
		}
	} else if isContractNotFound(err) {
		b.rt.cacheReadCursor(channelID, contract.ReadCursor{ConversationID: channelID, MemberID: snap.owner.ID})
	}
	return readSeq
}

func (b *PABridge) resolveThreadReadSeq(ctx context.Context, channelID, rootID string, snap runtimeSnapshot) int64 {
	var readSeq int64
	if cached, ok := b.rt.cachedThreadReadCursor(channelID, rootID); ok {
		readSeq = cached.Seq
	}
	if cur, err := snap.client.GetThreadReadCursor(ctx, channelID, snap.owner.ID, rootID); err == nil {
		b.rt.cacheThreadReadCursor(channelID, rootID, cur)
		if cur.Seq > readSeq {
			readSeq = cur.Seq
		}
	}
	return readSeq
}

// AckRead updates the conversation or thread read cursor via V2 SDK, updates the
// local cursor cache immediately, and emits im:changed so channels.changed and
// threads.followed.changed clear sidebar badges & thread dots without delay.
func (b *PABridge) AckRead(ctx context.Context, channelID, epoch string, rootID *string, throughSeq int) (map[string]any, error) {
	snap := b.rt.snapshot()
	seq := int64(throughSeq)
	if seq <= 0 {
		if latest, err := snap.client.LatestSeq(ctx, snap.companyID); err == nil {
			seq = latest
		}
	}
	if rootID != nil && strings.TrimSpace(*rootID) != "" {
		trimmedRoot := strings.TrimSpace(*rootID)
		if err := snap.client.MarkThreadRead(ctx, contract.MarkThreadReadCmd{
			OpID:           uuid.NewString(),
			Actor:          snap.owner,
			ConversationID: channelID,
			RootID:         trimmedRoot,
			Seq:            seq,
		}); err != nil {
			return nil, mapSDKErrorToPA(err)
		}
		seq = b.rt.cacheThreadReadCursor(channelID, trimmedRoot, contract.ThreadReadCursor{
			ConversationID: channelID,
			MemberID:       snap.owner.ID,
			RootID:         trimmedRoot,
			Seq:            seq,
		})
		b.rt.emitChanged("message", channelID)
	} else {
		if err := snap.client.MarkRead(ctx, contract.MarkReadCmd{
			OpID:           uuid.NewString(),
			Actor:          snap.owner,
			ConversationID: channelID,
			Seq:            seq,
		}); err != nil {
			return nil, mapSDKErrorToPA(err)
		}
		seq = b.rt.cacheReadCursor(channelID, contract.ReadCursor{
			ConversationID: channelID,
			MemberID:       snap.owner.ID,
			Seq:            seq,
		})
		b.rt.emitChanged("read", channelID)
	}
	if strings.TrimSpace(epoch) == "" {
		epoch = "1"
	}
	return map[string]any{
		"channelId":   channelID,
		"epoch":       epoch,
		"revision":    int(b.rt.Revision()),
		"rootId":      rootID,
		"readThrough": int(seq),
	}, nil
}

// SetReaction toggles an owner reaction via V2 SDK and triggers channels.changed live update.
func (b *PABridge) SetReaction(ctx context.Context, channelID, entryID, emoji string, present bool) (map[string]any, error) {
	snap := b.rt.snapshot()
	list, err := b.rt.setReactionAs(ctx, snap.owner, channelID, entryID, emoji, present)
	if err != nil {
		return nil, mapSDKErrorToPA(err)
	}
	contractRx := make([]contract.Reaction, 0, len(list))
	for _, r := range list {
		contractRx = append(contractRx, contract.Reaction{Emoji: r.Emoji, MemberIDs: r.MemberIDs, Count: len(r.MemberIDs)})
	}
	return map[string]any{
		"version":   1,
		"entryId":   entryID,
		"revision":  int(b.rt.Revision()),
		"reactions": b.projectReactions(contractRx, snap),
	}, nil
}

// GetEntryComposer returns stored local composer fields for a V2 message if any.
func (b *PABridge) GetEntryComposer(ctx context.Context, channelID, entryID string) (*pa.BotMessageRequest, bool, error) {
	snap := b.rt.snapshot()
	if _, err := snap.client.GetMessage(ctx, channelID, entryID); err != nil {
		return nil, false, nil
	}
	if snap.state == nil {
		return nil, true, nil
	}
	raw, err := snap.state.GetComposer(ctx, entryID)
	if err != nil || len(raw) == 0 {
		return nil, true, nil
	}
	var sc storedComposer
	if json.Unmarshal(raw, &sc) != nil {
		return nil, true, nil
	}
	return &pa.BotMessageRequest{
		Items:            sc.Items,
		ContextItems:     sc.ContextItems,
		ComposerDocument: sc.ComposerDocument,
	}, true, nil
}

// ChannelMemberBotIDs lists all bot IDs (both bare PA bot IDs and member IDs) in channelID.
func (b *PABridge) ChannelMemberBotIDs(ctx context.Context, channelID string) ([]string, error) {
	snap := b.rt.snapshot()
	members, err := snap.client.ListMembers(ctx, channelID)
	if err != nil {
		if cached, ok := b.rt.cachedMembers(channelID); ok {
			members = cached
		} else {
			return nil, mapSDKErrorToPA(err)
		}
	}
	seen := make(map[string]bool, len(members)*2)
	out := make([]string, 0, len(members)*2)
	add := func(id string) {
		id = strings.TrimSpace(id)
		if id != "" && !seen[id] {
			seen[id] = true
			out = append(out, id)
		}
	}
	for _, m := range members {
		if m.Actor.Kind != contract.Bot {
			continue
		}
		if lb, ok := b.rt.lookupLocalBot(m.Actor.ID); ok {
			add(lb.ID)
		}
		add(strings.TrimPrefix(m.Actor.ID, "bot_"))
		add(m.Actor.ID)
	}
	return out, nil
}

const maxFollowedThreadRootsPerConv = 60

func (b *PABridge) evaluateThreadParticipation(root contract.Message, replies []contract.Message, explicitFollow bool, snap runtimeSnapshot) (participated bool, reason string) {
	ownerStarted := b.isOwnerID(root.Sender.ID, snap)
	ownerReplied := false
	ownerMentioned := false
	for _, a := range root.Mentions {
		if b.isOwnerID(a.ID, snap) {
			ownerMentioned = true
			break
		}
	}
	if ownerStarted {
		ownerMentioned = false
	}
	for _, rep := range replies {
		if b.isOwnerID(rep.Sender.ID, snap) {
			ownerReplied = true
		}
		if !ownerMentioned {
			for _, a := range rep.Mentions {
				if b.isOwnerID(a.ID, snap) {
					ownerMentioned = true
					break
				}
			}
		}
	}
	participated = explicitFollow || ownerStarted || ownerReplied || ownerMentioned
	if explicitFollow {
		reason = "manual"
	} else if ownerReplied {
		reason = "replied"
	} else if ownerStarted {
		reason = "started"
		if len(replies) > 0 && !b.isOwnerID(replies[len(replies)-1].Sender.ID, snap) {
			reason = "bot_replied_to_owner_post"
		}
	} else if ownerMentioned {
		reason = "mentioned"
	} else {
		reason = "manual"
	}
	return participated, reason
}

func splitThreadMessages(allMsgs []contract.Message, rootID string) (root contract.Message, foundRoot bool, replies []contract.Message) {
	for _, m := range allMsgs {
		if m.ID == rootID {
			root = m
			foundRoot = true
			continue
		}
		if m.DeletedAt != nil {
			continue
		}
		replies = append(replies, m)
	}
	return root, foundRoot, replies
}

func (b *PABridge) projectFollowedThreadData(
	ctx context.Context,
	conv contract.Conversation,
	members []contract.Member,
	root contract.Message,
	replies []contract.Message,
	reason string,
	snap runtimeSnapshot,
) map[string]any {
	channelKind := "group"
	title := conv.ID
	if conv.Kind == contract.DM {
		channelKind = "dm"
		for _, m := range members {
			if b.isOwnerID(m.Actor.ID, snap) {
				continue
			}
			actor := b.memberToPAActor(m, snap)
			if n, _ := actor["name"].(string); strings.TrimSpace(n) != "" {
				title = n
				break
			}
		}
	} else if strings.TrimSpace(conv.Name) != "" {
		title = strings.TrimSpace(conv.Name)
	}

	readSeq := b.resolveThreadReadSeq(ctx, conv.ID, root.ID, snap)
	unreadCount := 0
	for _, rep := range replies {
		if rep.Seq > readSeq && !b.isOwnerID(rep.Sender.ID, snap) && rep.DeletedAt == nil {
			unreadCount++
		}
	}

	rootCreatedAt := root.CreatedAt.UnixMilli()
	if rootCreatedAt < 0 {
		rootCreatedAt = 0
	}
	lastActivityAt := rootCreatedAt
	var latest any
	if len(replies) > 0 {
		last := replies[len(replies)-1]
		lastAt := last.CreatedAt.UnixMilli()
		if lastAt < 0 {
			lastAt = 0
		}
		lastActivityAt = lastAt
		latest = map[string]any{
			"id":      clampID(last.ID, last.ID),
			"author":  b.actorFromContractActor(last.Sender, members, snap),
			"at":      lastActivityAt,
			"excerpt": imExcerpt(last.Body),
		}
	}
	rootSeq := int(root.Seq)
	if rootSeq <= 0 {
		rootSeq = 1
	}
	return map[string]any{
		"channelId":      conv.ID,
		"epoch":          "1",
		"channelKind":    channelKind,
		"channelTitle":   clampLabel(title, conv.ID),
		"lastActivityAt": lastActivityAt,
		"followedReason": reason,
		"root": map[string]any{
			"kind":      "post",
			"id":        clampID(root.ID, root.ID),
			"seq":       rootSeq,
			"createdAt": rootCreatedAt,
			"author":    b.actorFromContractActor(root.Sender, members, snap),
			"text":      imExcerpt(root.Body),
			"summary": map[string]any{
				"replyCount":       len(replies),
				"unreadReplyCount": unreadCount,
				"hasUnreadReplies": unreadCount > 0,
				"latestReply":      latest,
			},
		},
	}
}

func (b *PABridge) projectFollowedThread(ctx context.Context, conv contract.Conversation, members []contract.Member, rootID string, explicitFollow bool, snap runtimeSnapshot) (map[string]any, error) {
	allMsgs, err := snap.client.ListMessages(ctx, conv.ID, rootID)
	if err != nil || len(allMsgs) == 0 {
		return nil, fmt.Errorf("%w: followed thread root not found", pa.ErrNotFound)
	}
	root, foundRoot, replies := splitThreadMessages(allMsgs, rootID)
	if !foundRoot {
		fetched, fErr := snap.client.GetMessage(ctx, conv.ID, rootID)
		if fErr != nil {
			return nil, fmt.Errorf("%w: followed thread root not found", pa.ErrNotFound)
		}
		root = fetched
	}
	if root.RootID != "" {
		return nil, fmt.Errorf("%w: followed thread root not found", pa.ErrNotFound)
	}
	_, reason := b.evaluateThreadParticipation(root, replies, explicitFollow, snap)
	return b.projectFollowedThreadData(ctx, conv, members, root, replies, reason, snap), nil
}

// ListFollowedThreads returns all threads automatically participated in or explicitly
// followed by the owner across V2 conversations explicitly joined on this host,
// excluding threads explicitly unfollowed by the owner.
func (b *PABridge) ListFollowedThreads(ctx context.Context) (map[string]any, error) {
	return b.ListFollowedThreadsWithQuestions(ctx, nil)
}

// The PA overlays owner-only replies after this query. Treat their real
// roots like owner mentions, without posting a question to the shared IM.
func (b *PABridge) ListFollowedThreadsWithQuestions(ctx context.Context, roots map[string]map[string]bool) (map[string]any, error) {
	snap := b.rt.snapshot()
	allConvs, err := b.rt.ensureConversationsLoaded(ctx)
	if err != nil {
		return nil, mapSDKErrorToPA(err)
	}
	convs := b.rt.filterHostJoined(allConvs)

	type threadCandidate struct {
		conv           contract.Conversation
		members        []contract.Member
		rootID         string
		explicitFollow bool
		hasRootMsg     bool
		rootMsg        contract.Message
	}
	var (
		mu         sync.Mutex
		candidates []threadCandidate
	)
	runBounded(ctx, len(convs), directoryFanoutConcurrency, func(workCtx context.Context, idx int) {
		conv := convs[idx]
		if conv.Archived {
			return
		}
		callCtx, cancel := b.rt.withWANTimeout(workCtx, wanRequestTimeout)
		defer cancel()

		var (
			follows []contract.ThreadFollow
			topMsgs []contract.Message
			mErr    error
			members []contract.Member
		)
		cachedMem, hasCachedMem := b.rt.cachedMembers(conv.ID)
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			if fl, fErr := snap.client.ListThreadFollows(callCtx, conv.ID, snap.owner.ID); fErr == nil {
				follows = fl
			}
		}()
		history := b.rt.historyOf(callCtx, snap.client, conv.ID)
		go func() {
			defer wg.Done()
			if history == nil {
				topMsgs, mErr = snap.client.ListMessages(callCtx, conv.ID, "")
			}
		}()
		if hasCachedMem {
			members = cachedMem
		} else {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if fetched, memErr := snap.client.ListMembers(callCtx, conv.ID); memErr == nil {
					b.rt.cacheMembers(conv.ID, fetched)
					members = fetched
				}
			}()
		}
		wg.Wait()

		if history == nil && mErr == nil {
			b.rt.cacheMessages(conv.ID, topMsgs)
		} else if history == nil {
			topMsgs = b.rt.cachedMessages(conv.ID)
		}

		followState := make(map[string]bool, len(follows))
		for _, fl := range follows {
			if fl.RootID != "" {
				followState[fl.RootID] = fl.Following
			}
		}
		if snap.state != nil {
			if unfollowed, uErr := snap.state.ListThreadUnfollowed(callCtx, conv.ID); uErr == nil {
				for rid := range unfollowed {
					if _, hasRemote := followState[rid]; !hasRemote {
						followState[rid] = false
					}
				}
			}
		}

		topByID := make(map[string]contract.Message, len(topMsgs))
		for _, m := range topMsgs {
			if m.RootID == "" {
				topByID[m.ID] = m
			}
		}

		seen := make(map[string]bool, len(followState)+len(topMsgs))
		localCands := make([]threadCandidate, 0, len(followState)+8)

		// 1. Always include explicitly followed roots (Following == true).
		for _, fl := range follows {
			if !fl.Following || fl.RootID == "" || seen[fl.RootID] {
				continue
			}
			seen[fl.RootID] = true
			cand := threadCandidate{
				conv:           conv,
				members:        members,
				rootID:         fl.RootID,
				explicitFollow: true,
			}
			if rm, ok := topByID[fl.RootID]; ok {
				cand.hasRootMsg = true
				cand.rootMsg = rm
			}
			localCands = append(localCands, cand)
		}

		// 2. Discover candidate thread roots from newest to oldest, skipping explicitly unfollowed roots.
		for rid := range roots[conv.ID] {
			if _, explicit := followState[rid]; explicit || seen[rid] {
				continue
			}
			seen[rid] = true
			localCands = append(localCands, threadCandidate{conv: conv, members: members, rootID: rid})
		}
		autoAdded := 0
		consider := func(m contract.Message) (more bool) {
			if m.RootID != "" {
				// also_send reply directly tells us m.RootID has replies.
				rid := m.RootID
				if explicit, hasExplicit := followState[rid]; hasExplicit && !explicit {
					return true
				}
				if seen[rid] {
					return true
				}
				seen[rid] = true
				cand := threadCandidate{
					conv:    conv,
					members: members,
					rootID:  rid,
				}
				if rm, ok := topByID[rid]; ok {
					cand.hasRootMsg = true
					cand.rootMsg = rm
				}
				localCands = append(localCands, cand)
				return true
			}
			if autoAdded >= maxFollowedThreadRootsPerConv {
				return false
			}
			if m.DeletedAt != nil {
				return true
			}
			rid := m.ID
			if explicit, hasExplicit := followState[rid]; hasExplicit && !explicit {
				return true
			}
			if seen[rid] {
				return true
			}
			autoAdded++
			seen[rid] = true
			localCands = append(localCands, threadCandidate{
				conv:       conv,
				members:    members,
				rootID:     rid,
				hasRootMsg: true,
				rootMsg:    m,
			})
			return true
		}
		if history != nil && history.threadRoots(callCtx, conv.ID, consider) != nil {
			if topMsgs, mErr = snap.client.ListMessages(callCtx, conv.ID, ""); mErr == nil {
				history = nil
			}
		}
		if history == nil {
			for _, m := range slices.Backward(topMsgs) {
				consider(m) // also after enough posts: replies are not limited
			}
		}

		if len(localCands) > 0 {
			mu.Lock()
			candidates = append(candidates, localCands...)
			mu.Unlock()
		}
	})

	items := make([]map[string]any, 0, len(candidates))
	if len(candidates) > 0 {
		results := make([]map[string]any, len(candidates))
		runBounded(ctx, len(candidates), directoryFanoutConcurrency, func(workCtx context.Context, idx int) {
			cand := candidates[idx]
			callCtx, cancel := b.rt.withWANTimeout(workCtx, wanRequestTimeout)
			defer cancel()

			allMsgs, lErr := snap.client.ListMessages(callCtx, cand.conv.ID, cand.rootID)
			if lErr != nil || len(allMsgs) == 0 {
				return
			}
			root, foundRoot, replies := splitThreadMessages(allMsgs, cand.rootID)
			if !foundRoot {
				if cand.hasRootMsg {
					root = cand.rootMsg
				} else {
					fetched, fErr := snap.client.GetMessage(callCtx, cand.conv.ID, cand.rootID)
					if fErr != nil {
						return
					}
					root = fetched
				}
			}
			if root.RootID != "" {
				return
			}
			if root.DeletedAt != nil && !cand.explicitFollow {
				return
			}
			question := roots[cand.conv.ID][cand.rootID]
			if !cand.explicitFollow && len(replies) == 0 && !question {
				return
			}
			participated, reason := b.evaluateThreadParticipation(root, replies, cand.explicitFollow, snap)
			if question && !participated {
				participated, reason = true, "mentioned"
			}
			if !participated {
				return
			}
			results[idx] = b.projectFollowedThreadData(callCtx, cand.conv, cand.members, root, replies, reason, snap)
		})
		for _, it := range results {
			if it != nil {
				items = append(items, it)
			}
		}
	}
	sort.Slice(items, func(i, j int) bool {
		ai, _ := items[i]["lastActivityAt"].(int64)
		aj, _ := items[j]["lastActivityAt"].(int64)
		if ai != aj {
			return ai > aj
		}
		ci, _ := items[i]["channelId"].(string)
		cj, _ := items[j]["channelId"].(string)
		if ci != cj {
			return ci < cj
		}
		ri, _ := items[i]["root"].(map[string]any)
		rj, _ := items[j]["root"].(map[string]any)
		idi, _ := ri["id"].(string)
		idj, _ := rj["id"].(string)
		return idi < idj
	})
	return map[string]any{
		"revision": int(b.rt.Revision()),
		"items":    items,
	}, nil
}

// GetFollowedThread returns a single followed thread by rootID across host-joined V2 conversations.
func (b *PABridge) GetFollowedThread(ctx context.Context, rootID string) (map[string]any, error) {
	rootID = strings.TrimSpace(rootID)
	if rootID == "" {
		return nil, fmt.Errorf("%w: followed thread unavailable", pa.ErrNotFound)
	}
	snap := b.rt.snapshot()
	allConvs, err := b.rt.ensureConversationsLoaded(ctx)
	if err != nil {
		return nil, mapSDKErrorToPA(err)
	}
	convs := b.rt.filterHostJoined(allConvs)

	projectForConv := func(conv contract.Conversation) (map[string]any, error) {
		callCtx, cancel := b.rt.withWANTimeout(ctx, wanRequestTimeout)
		defer cancel()
		members, ok := b.rt.cachedMembers(conv.ID)
		if !ok {
			if fetched, mErr := snap.client.ListMembers(callCtx, conv.ID); mErr == nil {
				b.rt.cacheMembers(conv.ID, fetched)
				members = fetched
			}
		}
		explicitFollow := false
		if follows, fErr := snap.client.ListThreadFollows(callCtx, conv.ID, snap.owner.ID); fErr == nil {
			for _, fl := range follows {
				if fl.RootID == rootID {
					explicitFollow = fl.Following
					break
				}
			}
		}
		return b.projectFollowedThread(callCtx, conv, members, rootID, explicitFollow, snap)
	}

	// Fast path: check conversations whose cached timeline already contains rootID.
	for _, conv := range convs {
		if conv.Archived {
			continue
		}
		if msgs, ok := b.rt.cachedMessagesIfLoaded(conv.ID); ok {
			for _, m := range msgs {
				if m.ID == rootID || m.RootID == rootID {
					if item, pErr := projectForConv(conv); pErr == nil {
						return item, nil
					}
					break
				}
			}
		}
	}

	// Fallback: bounded probe across active host-joined conversations.
	var (
		mu    sync.Mutex
		found *contract.Conversation
	)
	probeCtx, cancelProbe := context.WithCancel(ctx)
	defer cancelProbe()
	runBounded(probeCtx, len(convs), directoryFanoutConcurrency, func(workCtx context.Context, idx int) {
		conv := convs[idx]
		if conv.Archived {
			return
		}
		callCtx, cancel := b.rt.withWANTimeout(workCtx, wanRequestTimeout)
		defer cancel()
		if _, mErr := snap.client.GetMessage(callCtx, conv.ID, rootID); mErr == nil {
			mu.Lock()
			if found == nil {
				c := conv
				found = &c
				cancelProbe()
			}
			mu.Unlock()
		}
	})
	if found != nil {
		return projectForConv(*found)
	}
	return nil, fmt.Errorf("%w: followed thread unavailable", pa.ErrNotFound)
}

// --- V2 Attachment & Channel HTTP Handlers for /api/pa/channels/* ---

// HandleUploadAttachment handles POST /api/pa/channels/{channelId}/attachments
// via V2 SDK UploadAttachment when channelId is a V2 conversation.
func (b *PABridge) HandleUploadAttachment(w http.ResponseWriter, req *http.Request, fallback http.Handler) {
	channelID := strings.TrimSpace(req.PathValue("channelId"))
	if !b.HasConversation(req.Context(), channelID) {
		if fallback != nil {
			fallback.ServeHTTP(w, req)
			return
		}
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "channel not found"})
		return
	}

	req.Body = http.MaxBytesReader(w, req.Body, maxV2AttachmentBytes+64*1024)
	var data []byte
	var filename string
	ct := req.Header.Get("Content-Type")
	if strings.HasPrefix(ct, "multipart/form-data") {
		if err := req.ParseMultipartForm(maxV2AttachmentBytes); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid multipart upload"})
			return
		}
		file, hdr, err := req.FormFile("file")
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "file field required"})
			return
		}
		defer func() { _ = file.Close() }()
		filename = filepath.Base(strings.ReplaceAll(hdr.Filename, "\\", "/"))
		data, err = io.ReadAll(io.LimitReader(file, maxV2AttachmentBytes+1))
		if err != nil || len(data) > maxV2AttachmentBytes {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "file too large"})
			return
		}
	} else {
		filename = strings.TrimSpace(req.URL.Query().Get("filename"))
		if filename == "" {
			filename = "attachment-" + uuid.NewString()[:8] + ".bin"
		}
		filename = filepath.Base(strings.ReplaceAll(filename, "\\", "/"))
		var err error
		data, err = io.ReadAll(io.LimitReader(req.Body, maxV2AttachmentBytes+1))
		if err != nil || len(data) > maxV2AttachmentBytes {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "file too large"})
			return
		}
	}
	if len(data) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "empty file"})
		return
	}

	ref, err := b.rt.Client().UploadAttachment(req.Context(), channelID, filename, bytes.NewReader(data))
	if err != nil {
		writeSDKError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"id":   ref.ID,
		"ref":  ref.ID,
		"path": v2AttachmentPathPrefix + ref.ID,
		"name": ref.Name,
		"size": ref.Size,
		"mime": ref.ContentType,
	})
}

// HandleDownloadAttachment handles GET /api/pa/channels/{channelId}/attachments/{ref}
// and GET /api/pa/channels/{channelId}/entries/{entryId}/attachments/{ref}
// backed by V2 SDK DownloadAttachment.
func (b *PABridge) HandleDownloadAttachment(w http.ResponseWriter, req *http.Request, fallback http.Handler) {
	channelID := strings.TrimSpace(req.PathValue("channelId"))
	entryID := strings.TrimSpace(req.PathValue("entryId"))
	refID := strings.TrimSpace(req.PathValue("ref"))
	if !b.HasConversation(req.Context(), channelID) {
		if fallback != nil {
			fallback.ServeHTTP(w, req)
			return
		}
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "channel not found"})
		return
	}
	if refID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "attachment ref required"})
		return
	}

	ref, rc, err := b.rt.Client().DownloadAttachment(req.Context(), channelID, refID)
	if err != nil {
		var ce *contract.Error
		if errors.As(err, &ce) && ce.Code == contract.NotFound && fallback != nil {
			fallback.ServeHTTP(w, req)
			return
		}
		writeSDKError(w, err)
		return
	}
	defer func() { _ = rc.Close() }()

	if ref.Name == "" && entryID != "" {
		if msg, mErr := b.rt.Client().GetMessage(req.Context(), channelID, entryID); mErr == nil {
			for _, a := range msg.Attachments {
				if a.ID == refID && a.Name != "" {
					ref.Name = a.Name
					if ref.ContentType == "" {
						ref.ContentType = a.ContentType
					}
					break
				}
			}
		}
	}

	ct := ref.ContentType
	if ct == "" {
		ct = "application/octet-stream"
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	disposition := "attachment"
	if req.URL.Query().Get("download") != "1" {
		switch strings.ToLower(strings.TrimSpace(strings.Split(ct, ";")[0])) {
		case "image/png", "image/jpeg", "image/gif", "image/webp":
			disposition = "inline"
		}
	}
	if ref.Name != "" {
		escaped := strings.NewReplacer("\\", "\\\\", "\"", "\\\"", "\r", "", "\n", "").Replace(ref.Name)
		w.Header().Set("Content-Disposition", disposition+"; filename=\""+escaped+"\"")
	}
	if ref.Size > 0 {
		w.Header().Set("Content-Length", strconv.FormatInt(ref.Size, 10))
	}
	_, _ = io.Copy(w, rc)
}

// HandleSetFollowedThread handles PUT /api/pa/followed-threads for V2 conversations.
func (b *PABridge) HandleSetFollowedThread(w http.ResponseWriter, req *http.Request, fallback http.Handler) {
	raw, err := io.ReadAll(io.LimitReader(req.Body, defaultBodyCapBytes+1))
	if err != nil || int64(len(raw)) > defaultBodyCapBytes {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid request body"})
		return
	}
	var payload struct {
		Params struct {
			ChannelID string `json:"channelId"`
			Epoch     string `json:"epoch"`
			RootID    string `json:"rootId"`
			Following bool   `json:"following"`
		} `json:"params"`
	}
	if json.Unmarshal(raw, &payload) != nil || !b.HasConversation(req.Context(), payload.Params.ChannelID) ||
		(b.rt.paEngine != nil && b.rt.paEngine.IsQuestionRoot(req.Context(), payload.Params.ChannelID, payload.Params.RootID)) {
		if fallback != nil {
			req.Body = io.NopCloser(bytes.NewReader(raw))
			fallback.ServeHTTP(w, req)
			return
		}
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "channel not found"})
		return
	}
	snap := b.rt.snapshot()
	if err := snap.client.SetThreadFollow(req.Context(), contract.SetThreadFollowCmd{
		OpID:           uuid.NewString(),
		Actor:          snap.owner,
		ConversationID: payload.Params.ChannelID,
		RootID:         payload.Params.RootID,
		Following:      payload.Params.Following,
	}); err != nil {
		writeSDKError(w, err)
		return
	}
	if snap.state != nil {
		_ = snap.state.SetThreadUnfollowed(req.Context(), payload.Params.ChannelID, payload.Params.RootID, !payload.Params.Following)
	}
	b.rt.emitChanged("message", payload.Params.ChannelID)
	epoch := payload.Params.Epoch
	if epoch == "" {
		epoch = "1"
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"channelId": payload.Params.ChannelID,
		"epoch":     epoch,
		"rootId":    payload.Params.RootID,
		"following": payload.Params.Following,
		"revision":  int(b.rt.Revision()),
	})
}

// HandleSearchChannel handles GET /api/pa/channels/{channelId}/search for V2 conversations.
func (b *PABridge) HandleSearchChannel(w http.ResponseWriter, req *http.Request, fallback http.Handler) {
	channelID := strings.TrimSpace(req.PathValue("channelId"))
	if !b.HasConversation(req.Context(), channelID) {
		if fallback != nil {
			fallback.ServeHTTP(w, req)
			return
		}
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "channel not found"})
		return
	}
	q := strings.TrimSpace(req.URL.Query().Get("q"))
	if q == "" {
		writeJSON(w, http.StatusOK, map[string]any{"items": []im.MessageSearchResult{}})
		return
	}
	snap := b.rt.snapshot()
	found, err := snap.client.SearchMessages(req.Context(), snap.companyID, channelID, []string{snap.owner.ID}, q, parseLimit(req, 50))
	if err != nil {
		writeSDKError(w, err)
		return
	}
	items := make([]im.MessageSearchResult, 0, len(found))
	for _, m := range found {
		var rootPtr *string
		if m.RootID != "" {
			r := m.RootID
			rootPtr = &r
		}
		items = append(items, im.MessageSearchResult{
			EntryID:   m.ID,
			SenderID:  m.Sender.ID,
			Sender:    b.rt.displayNameForMember(m.Sender.ID),
			Timestamp: im.FormatTimestamp(m.CreatedAt),
			Snippet:   m.Body,
			RootID:    rootPtr,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

// HandleUpdateChannel handles PATCH /api/pa/channels/{channelId} for V2 conversations.
func (b *PABridge) HandleUpdateChannel(w http.ResponseWriter, req *http.Request, fallback http.Handler) {
	channelID := strings.TrimSpace(req.PathValue("channelId"))
	if !b.HasConversation(req.Context(), channelID) {
		if fallback != nil {
			fallback.ServeHTTP(w, req)
			return
		}
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "channel not found"})
		return
	}
	var body struct {
		Title string `json:"title"`
		Name  string `json:"name"`
		Topic string `json:"topic"`
	}
	if err := json.NewDecoder(io.LimitReader(req.Body, defaultBodyCapBytes)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid request body"})
		return
	}
	snap := b.rt.snapshot()
	conv, err := snap.client.GetConversation(req.Context(), channelID)
	if err != nil {
		writeSDKError(w, err)
		return
	}
	name := firstNonEmpty(body.Title, body.Name, conv.Name)
	topic := conv.Topic
	if body.Topic != "" {
		topic = body.Topic
	}
	if err := snap.client.UpdateConversation(req.Context(), contract.UpdateConversationCmd{
		OpID:           uuid.NewString(),
		Actor:          snap.owner,
		ConversationID: channelID,
		Name:           name,
		Topic:          topic,
		Discoverable:   conv.Discoverable,
		Archived:       conv.Archived,
	}); err != nil {
		writeSDKError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"channelId": channelID,
		"epoch":     "1",
		"revision":  int(b.rt.Revision()),
		"title":     name,
	})
}

func (r *Runtime) displayNameForMember(memberID string) string {
	snap := r.snapshot()
	if memberID == snap.owner.ID || memberID == DefaultLocalOwnerID {
		if snap.displayName != "" {
			return snap.displayName
		}
		return "Owner"
	}
	if lb, ok := r.lookupLocalBot(memberID); ok {
		if lb.DisplayName != "" {
			return lb.DisplayName
		}
		if lb.Handle != "" {
			return lb.Handle
		}
	}
	if rm, ok := r.lookupRemoteMember(memberID); ok {
		if rm.DisplayName != "" {
			return rm.DisplayName
		}
		if rm.Handle != "" {
			return rm.Handle
		}
	}
	if r.isDeletedLocalBotActor(memberID, "", snap) {
		return r.deletedLocalBotLabel(memberID)
	}
	return memberID
}

// MarkAllRead marks all conversations in the current company as read up to the latest seq.
func (b *PABridge) MarkAllRead(ctx context.Context) error {
	snap := b.rt.snapshot()
	latest, err := snap.client.LatestSeq(ctx, snap.companyID)
	if err != nil {
		return mapSDKErrorToPA(err)
	}
	allConvs, err := snap.client.ListConversations(ctx, snap.companyID)
	if err != nil {
		return mapSDKErrorToPA(err)
	}
	convs := b.rt.filterHostJoined(allConvs)
	changed := false
	for _, conv := range convs {
		if mErr := snap.client.MarkRead(ctx, contract.MarkReadCmd{
			OpID:           uuid.NewString(),
			Actor:          snap.owner,
			ConversationID: conv.ID,
			Seq:            latest,
		}); mErr == nil {
			b.rt.cacheReadCursor(conv.ID, contract.ReadCursor{
				ConversationID: conv.ID,
				MemberID:       snap.owner.ID,
				Seq:            latest,
			})
			changed = true
		}
	}
	if changed {
		b.rt.emitChanged("read", "")
	}
	return nil
}

// Helper for time formatting consistency in tests/callers.
func formatUnixMilli(t time.Time) int64 {
	ms := t.UnixMilli()
	if ms < 0 {
		return 0
	}
	return ms
}
