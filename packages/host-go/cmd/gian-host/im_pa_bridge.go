package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"log/slog"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// allowedPAReactionEmojis mirrors @gian/shared reactionEmojiSchema so projected
// IM reactions always satisfy strict frontend Zod validation.
var allowedPAReactionEmojis = map[string]bool{
	"👍":  true,
	"✅":  true,
	"❌":  true,
	"👀":  true,
	"🙏":  true,
	"🎉":  true,
	"❤️": true,
	"😂":  true,
	"🚀":  true,
	"⏸️": true,
	"🔁":  true,
	"❓":  true,
}

func parseIMTimestampMilli(raw string) int64 {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return time.Now().UnixMilli()
	}
	if t, err := im.ParseTimestamp(raw); err == nil {
		if ms := t.UnixMilli(); ms >= 0 {
			return ms
		}
		return 0
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339, "2006-01-02 15:04:05"} {
		if t, err := time.Parse(layout, raw); err == nil {
			if ms := t.UnixMilli(); ms >= 0 {
				return ms
			}
			return 0
		}
	}
	return time.Now().UnixMilli()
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

// imUnifiedPABridge implements pa.UnifiedIMBridge over *im.Service so all
// Unified Local + Cloud IM channels and DMs seamlessly surface and operate
// through /api/pa/channels/*.
type imUnifiedPABridge struct {
	imSvc  *im.Service
	paEng  *pa.Engine
	logger *slog.Logger
}

func (b *imUnifiedPABridge) HasConversation(ctx context.Context, channelID string) bool {
	if b == nil || b.imSvc == nil || !im.ValidateEntityID(channelID) {
		return false
	}
	conv, err := b.imSvc.Store().GetConversation(ctx, channelID)
	return err == nil && conv != nil
}

var remoteBotColors = []string{"blue", "green", "amber", "purple", "coral", "teal"}

func remoteBotColor(seed string) string {
	h := fnv.New32a()
	_, _ = h.Write([]byte(seed))
	return remoteBotColors[int(h.Sum32())%len(remoteBotColors)]
}

func mapIMErrorToPA(err error) error {
	if err == nil {
		return nil
	}
	var he *im.HostError
	if !errors.As(err, &he) {
		return err
	}
	switch he.Code {
	case im.HostErrNotFound:
		return fmt.Errorf("%w: %v", pa.ErrNotFound, err)
	case im.HostErrInvalidArgument, im.HostErrEnrollmentCodeInvalid:
		return fmt.Errorf("%w: %v", pa.ErrInvalidArgument, err)
	case im.HostErrLocalOnly:
		return fmt.Errorf("%w: %v", pa.ErrPermissionDenied, err)
	case im.HostErrBusy, im.HostErrNotEnrolled, im.HostErrReconciliationRequired,
		im.HostErrAlreadyEnrolled, im.HostErrEnrollmentInProgress, im.HostErrEnrollmentCodeConsumed,
		im.HostErrIdempotencyConflict:
		return fmt.Errorf("%w: %v", pa.ErrConflict, err)
	case im.HostErrUnsupported:
		return fmt.Errorf("%w: %v", pa.ErrNotImplemented, err)
	default:
		return err
	}
}

func remoteBotSummaryFromEntry(entry im.RemoteBotDirectoryEntry) map[string]any {
	m := entry.Member
	envName := "Company IM"
	if m.HostLabel != nil && strings.TrimSpace(*m.HostLabel) != "" {
		envName = strings.TrimSpace(*m.HostLabel)
	}
	envID := strings.TrimSpace(entry.HostDeviceID)
	if envID == "" {
		envID = envName
	}
	remoteBotID := strings.TrimSpace(m.RemoteID)
	if remoteBotID == "" {
		remoteBotID = m.ID
	}
	status := "offline"
	if entry.Connected {
		status = "online"
	}
	out := map[string]any{
		"memberId":              clampID(m.ID, m.ID),
		"environmentId":         clampID(envID, "company-im"),
		"environmentName":       clampLabel(envName, "Company IM"),
		"remoteBotId":           clampID(remoteBotID, m.ID),
		"name":                  clampLabel(m.DisplayName, m.Handle),
		"icon":                  "bot",
		"color":                 remoteBotColor(m.ID),
		"connected":             entry.Connected,
		"allowExternalChannels": true,
		"status":                status,
	}
	if h := strings.TrimSpace(m.Handle); h != "" {
		out["handle"] = clampID(h, h)
	}
	if entry.HostDeviceID != "" {
		out["hostDeviceId"] = clampID(entry.HostDeviceID, entry.HostDeviceID)
	}
	return out
}

func (b *imUnifiedPABridge) ListRemoteBots(ctx context.Context) ([]map[string]any, error) {
	if b == nil || b.imSvc == nil {
		return []map[string]any{}, nil
	}
	entries, err := b.imSvc.ListRemoteBots(ctx)
	if err != nil {
		return nil, mapIMErrorToPA(err)
	}
	items := make([]map[string]any, 0, len(entries))
	for _, entry := range entries {
		items = append(items, remoteBotSummaryFromEntry(entry))
	}
	return items, nil
}

func (b *imUnifiedPABridge) ResolveRemoteBot(ctx context.Context, environmentID, remoteBotID string) (map[string]any, bool, error) {
	if b == nil || b.imSvc == nil || remoteBotID == "" {
		return nil, false, nil
	}
	entries, err := b.imSvc.ListRemoteBots(ctx)
	if err != nil {
		return nil, false, mapIMErrorToPA(err)
	}
	for _, entry := range entries {
		summary := remoteBotSummaryFromEntry(entry)
		mid, _ := summary["memberId"].(string)
		rbid, _ := summary["remoteBotId"].(string)
		eid, _ := summary["environmentId"].(string)
		if rbid != remoteBotID && mid != remoteBotID {
			continue
		}
		if environmentID != "" && eid != environmentID {
			continue
		}
		return summary, true, nil
	}
	return nil, false, nil
}

func (b *imUnifiedPABridge) HasRemoteBot(ctx context.Context, botID string) bool {
	if b == nil || b.imSvc == nil || strings.TrimSpace(botID) == "" {
		return false
	}
	m, err := b.imSvc.Store().GetMember(ctx, strings.TrimSpace(botID))
	return err == nil && m != nil && m.Kind == im.MemberKindBot && !m.IsLocal
}

func isSelfMemberID(memberID, selfID string) bool {
	if memberID == "" {
		return false
	}
	if memberID == "local_owner" || memberID == "mem_local_owner" {
		return true
	}
	return selfID != "" && memberID == selfID
}

func (b *imUnifiedPABridge) memberToPAActor(ctx context.Context, memberID, selfID string, memberCache map[string]*im.Member) map[string]any {
	m, ok := memberCache[memberID]
	if !ok {
		loaded, _ := b.imSvc.Store().GetMember(ctx, memberID)
		memberCache[memberID] = loaded
		m = loaded
	}
	if m != nil && m.Kind == im.MemberKindBot {
		name := clampLabel(m.DisplayName, m.Handle)
		if m.IsLocal {
			localID := strings.TrimSpace(m.LocalBotID)
			if localID == "" {
				localID = strings.TrimPrefix(m.ID, "bot_")
			}
			return map[string]any{
				"kind": "bot",
				"id":   clampID(localID, m.ID),
				"name": name,
			}
		}
		envName := "Company IM"
		if m.HostLabel != nil && strings.TrimSpace(*m.HostLabel) != "" {
			envName = strings.TrimSpace(*m.HostLabel)
		}
		envID := envName
		if policy, perr := b.imSvc.Store().GetBotDMPolicy(ctx, m.ID); perr == nil && strings.TrimSpace(policy.HostMachineID) != "" {
			envID = strings.TrimSpace(policy.HostMachineID)
		}
		remoteBotID := strings.TrimSpace(m.RemoteID)
		if remoteBotID == "" {
			remoteBotID = m.ID
		}
		connected := m.Status == im.MemberStatusActive
		if enrolled, liveConnected := b.imSvc.IsCompanyConnected(); enrolled && !liveConnected {
			connected = false
		}
		return map[string]any{
			"kind": "bot",
			"id":   clampID(m.ID, memberID),
			"name": name,
			"remote": map[string]any{
				"environmentId":   clampID(envID, "company-im"),
				"environmentName": clampLabel(envName, "Company IM"),
				"remoteBotId":     clampID(remoteBotID, memberID),
				"connected":       connected,
			},
		}
	}
	if isSelfMemberID(memberID, selfID) {
		name := "Owner"
		if m != nil && strings.TrimSpace(m.DisplayName) != "" {
			name = strings.TrimSpace(m.DisplayName)
		}
		return map[string]any{
			"kind": "owner",
			"id":   "owner",
			"name": clampLabel(name, "Owner"),
		}
	}
	name := ""
	if m != nil {
		if dn := strings.TrimSpace(m.DisplayName); dn != "" {
			name = dn
		} else if h := strings.TrimSpace(m.Handle); h != "" {
			name = "@" + strings.TrimPrefix(h, "@")
		}
	}
	if name == "" {
		name = clampLabel(memberID, "Member")
	}
	return map[string]any{
		"kind": "human",
		"id":   clampID(memberID, "member"),
		"name": clampLabel(name, "Member"),
	}
}

func (b *imUnifiedPABridge) reactionActorID(ctx context.Context, memberID, selfID string, memberCache map[string]*im.Member) string {
	if isSelfMemberID(memberID, selfID) {
		return "owner"
	}
	m, ok := memberCache[memberID]
	if !ok {
		loaded, _ := b.imSvc.Store().GetMember(ctx, memberID)
		memberCache[memberID] = loaded
		m = loaded
	}
	if m != nil && m.Kind == im.MemberKindBot && m.IsLocal {
		if strings.TrimSpace(m.LocalBotID) != "" {
			return clampID(m.LocalBotID, m.ID)
		}
		return clampID(strings.TrimPrefix(m.ID, "bot_"), m.ID)
	}
	return clampID(memberID, "owner")
}

func (b *imUnifiedPABridge) projectReactions(ctx context.Context, reactions []im.Reaction, selfID string, memberCache map[string]*im.Member) []map[string]any {
	out := make([]map[string]any, 0, len(reactions))
	for _, r := range reactions {
		if !allowedPAReactionEmojis[r.Emoji] {
			continue
		}
		for _, mid := range r.MemberIDs {
			out = append(out, map[string]any{
				"emoji":   r.Emoji,
				"actorId": b.reactionActorID(ctx, mid, selfID, memberCache),
			})
		}
	}
	return out
}

func (b *imUnifiedPABridge) projectMentionedBotIDs(ctx context.Context, mentions []string, memberCache map[string]*im.Member) []string {
	out := make([]string, 0, len(mentions))
	for _, mid := range mentions {
		m, ok := memberCache[mid]
		if !ok {
			loaded, _ := b.imSvc.Store().GetMember(ctx, mid)
			memberCache[mid] = loaded
			m = loaded
		}
		if m != nil && m.Kind == im.MemberKindBot {
			if m.IsLocal {
				if strings.TrimSpace(m.LocalBotID) != "" {
					out = append(out, m.LocalBotID)
					continue
				}
				out = append(out, strings.TrimPrefix(m.ID, "bot_"))
				continue
			}
			out = append(out, m.ID)
		}
	}
	return out
}

func (b *imUnifiedPABridge) ListDirectoryItems(ctx context.Context, limit int) ([]map[string]any, error) {
	if b == nil || b.imSvc == nil {
		return nil, nil
	}
	if limit <= 0 || limit > 100 {
		limit = 100
	}
	res, err := b.imSvc.ListConversations(ctx, im.Page{Limit: limit})
	if err != nil {
		return nil, err
	}
	selfID := b.imSvc.ActiveSelfMemberID()
	rev := int(b.imSvc.Revision())
	memberCache := map[string]*im.Member{}
	items := make([]map[string]any, 0, len(res.Conversations))
	for _, summary := range res.Conversations {
		conv := summary.Conversation
		kind := "group"
		if conv.Kind == im.ConversationKindDM {
			kind = "dm"
		}
		title := conv.ID
		if conv.Kind == im.ConversationKindChannel && conv.Name != nil && strings.TrimSpace(*conv.Name) != "" {
			title = strings.TrimSpace(*conv.Name)
		} else if conv.Kind == im.ConversationKindDM {
			for _, mid := range conv.MemberIDs {
				if isSelfMemberID(mid, selfID) {
					continue
				}
				actor := b.memberToPAActor(ctx, mid, selfID, memberCache)
				if n, _ := actor["name"].(string); strings.TrimSpace(n) != "" {
					title = n
					break
				}
			}
		}
		members := make([]map[string]any, 0, len(conv.MemberIDs))
		for _, mid := range conv.MemberIDs {
			members = append(members, b.memberToPAActor(ctx, mid, selfID, memberCache))
		}
		if kind == "dm" {
			scope, _, err := b.imSvc.Store().GetEntityScope(ctx, "conversation", conv.ID)
			if err != nil {
				return nil, err
			}
			if scope == im.ScopeLocal {
				deleted := false
				for _, mid := range conv.MemberIDs {
					if m := memberCache[mid]; m != nil && m.IsLocal && m.Kind == im.MemberKindBot {
						deleted, err = b.imSvc.Store().DeletedPABot(ctx, strings.TrimPrefix(m.ID, "bot_"))
						if err != nil {
							return nil, err
						}
						if deleted {
							break
						}
					}
				}
				if deleted {
					continue
				}
			}
		}
		a, err := b.imSvc.ChannelAttention(ctx, conv.ID, "")
		if err != nil {
			return nil, err
		}
		items = append(items, map[string]any{
			"channelId": clampID(conv.ID, conv.ID),
			"epoch":     "1",
			"revision":  rev,
			"title":     clampLabel(title, conv.ID),
			"kind":      kind,
			"members":   members,
			"busy":      a.Busy,
			"unread":    a.Unread,
			"needsYou":  0,
		})
	}
	return items, nil
}

func (b *imUnifiedPABridge) CreateChannel(ctx context.Context, title string, initialMemberIDs []string) (map[string]any, error) {
	enrolled, _ := b.imSvc.IsCompanyConnected()
	resolvedMembers := make([]string, 0, len(initialMemberIDs))
	seen := make(map[string]bool, len(initialMemberIDs))
	for _, rawID := range initialMemberIDs {
		member, err := b.resolveIMBotMember(ctx, rawID, true)
		if err != nil {
			return nil, err
		}
		if enrolled {
			published, perr := b.imSvc.HasCompanyMemberID(ctx, member.ID)
			if perr != nil {
				return nil, mapIMErrorToPA(perr)
			}
			if !published {
				return nil, fmt.Errorf("%w: bot %q must be published to Company IM before joining a company channel", pa.ErrConflict, rawID)
			}
		}
		if member.ID != "" && !seen[member.ID] {
			seen[member.ID] = true
			resolvedMembers = append(resolvedMembers, member.ID)
		}
	}
	conv, err := b.imSvc.CreateChannel(ctx, im.CreateChannelInput{
		Name:      strings.TrimSpace(title),
		MemberIDs: resolvedMembers,
	})
	if err != nil {
		return nil, mapIMErrorToPA(err)
	}
	return map[string]any{
		"channelId": conv.ID,
		"epoch":     "1",
		"revision":  int(b.imSvc.Revision()),
	}, nil
}

func (b *imUnifiedPABridge) validateResolvedBotMember(ctx context.Context, rawID string, m *im.Member, requireActive bool) (*im.Member, error) {
	if m == nil {
		return nil, fmt.Errorf("%w: bot %q not found", pa.ErrNotFound, rawID)
	}
	if m.Kind != im.MemberKindBot {
		return nil, fmt.Errorf("%w: member %q is not a bot", pa.ErrInvalidArgument, rawID)
	}
	inScope, err := b.imSvc.IsMemberInActiveScope(ctx, m.ID)
	if err != nil {
		return nil, mapIMErrorToPA(err)
	}
	if !inScope {
		return nil, fmt.Errorf("%w: bot %q is not available in current scope", pa.ErrNotFound, rawID)
	}
	if requireActive && m.Status != im.MemberStatusActive {
		return nil, fmt.Errorf("%w: bot %q is inactive", pa.ErrConflict, rawID)
	}
	return m, nil
}

func (b *imUnifiedPABridge) resolveIMBotMember(ctx context.Context, botID string, requireActive bool) (*im.Member, error) {
	raw := strings.TrimSpace(botID)
	if raw == "" || !im.ValidateEntityID(raw) {
		return nil, fmt.Errorf("%w: invalid bot id %q", pa.ErrInvalidArgument, botID)
	}
	if m, err := b.imSvc.Store().GetMember(ctx, raw); err == nil && m != nil {
		return b.validateResolvedBotMember(ctx, raw, m, requireActive)
	}
	if !strings.HasPrefix(raw, "bot_") {
		if m, err := b.imSvc.Store().GetMember(ctx, "bot_"+raw); err == nil && m != nil {
			return b.validateResolvedBotMember(ctx, raw, m, requireActive)
		}
	}
	bare := strings.TrimPrefix(raw, "bot_")
	if m, err := b.imSvc.Store().GetMemberByLocalBotID(ctx, bare); err == nil && m != nil {
		return b.validateResolvedBotMember(ctx, raw, m, requireActive)
	}
	if b.paEng != nil {
		if bot, err := b.paEng.GetBot(ctx, bare); err == nil {
			syncBotToLocalIM(ctx, b.imSvc, b.paEng, bot, b.logger)
			if m, merr := b.imSvc.Store().GetMemberByLocalBotID(ctx, bare); merr == nil && m != nil {
				return b.validateResolvedBotMember(ctx, raw, m, requireActive)
			}
			return nil, fmt.Errorf("%w: local bot %q is not registered in IM directory", pa.ErrConflict, botID)
		}
	}
	return nil, fmt.Errorf("%w: bot %q not found", pa.ErrNotFound, botID)
}

func (b *imUnifiedPABridge) resolveIMMemberIDForBot(ctx context.Context, botID string, requireActive bool) (string, error) {
	m, err := b.resolveIMBotMember(ctx, botID, requireActive)
	if err != nil {
		return "", err
	}
	return m.ID, nil
}

func (b *imUnifiedPABridge) UpdateMembership(ctx context.Context, channelID, botID, action string) (map[string]any, error) {
	member, err := b.resolveIMBotMember(ctx, botID, action == "add")
	if err != nil {
		return nil, err
	}
	if action == "add" {
		scope, _, serr := b.imSvc.Store().GetConversationScope(ctx, channelID)
		if serr != nil {
			return nil, mapIMErrorToPA(serr)
		}
		if !member.IsLocal && scope != im.ScopeCompany {
			return nil, fmt.Errorf("%w: local-only channels cannot invite remote bots", pa.ErrConflict)
		}
		if scope == im.ScopeCompany {
			published, perr := b.imSvc.HasCompanyMemberID(ctx, member.ID)
			if perr != nil {
				return nil, mapIMErrorToPA(perr)
			}
			if !published {
				return nil, fmt.Errorf("%w: bot %q must be published to Company IM before joining a company channel", pa.ErrConflict, botID)
			}
		}
		_, err = b.imSvc.AddMembers(ctx, channelID, []string{member.ID})
	} else {
		_, err = b.imSvc.RemoveMember(ctx, channelID, member.ID)
	}
	if err != nil {
		return nil, mapIMErrorToPA(err)
	}
	rev := int(b.imSvc.Revision())
	return map[string]any{
		"channelId":  channelID,
		"epoch":      "1",
		"revision":   rev,
		"botId":      botID,
		"generation": rev,
		"active":     action == "add",
	}, nil
}

func (b *imUnifiedPABridge) GetHistory(ctx context.Context, channelID, cursor string, limit int) (map[string]any, error) {
	if limit <= 0 || limit > 100 {
		limit = 50
	}
	res, err := b.imSvc.ListMessages(ctx, channelID, im.Page{
		Limit:    limit,
		BeforeID: cursor,
	})
	if err != nil {
		return nil, err
	}
	selfID := b.imSvc.ActiveSelfMemberID()
	memberCache := map[string]*im.Member{}
	items := make([]map[string]any, 0, len(res.Messages))
	a, deliveries, err := b.pageState(ctx, channelID, "", res.Messages)
	if err != nil {
		return nil, err
	}
	seq, read := 0, 0
	for _, m := range res.Messages {
		seq = m.PageSeq
		if m.ID == a.LastID {
			read = seq
		}
		author := b.memberToPAActor(ctx, m.SenderMemberID, selfID, memberCache)
		mentioned := b.projectMentionedBotIDs(ctx, m.Mentions, memberCache)
		rawReactions, _ := b.imSvc.Store().GetReactions(ctx, channelID, m.ID)
		reactions := b.projectReactions(ctx, rawReactions, selfID, memberCache)

		var latestReply any
		replyCount := m.ReplyCount
		if replyCount > 0 || a.UnreadThreads[m.ID] {
			if tr, terr := b.imSvc.GetThread(ctx, channelID, m.ID, im.Page{Limit: 100}); terr == nil && len(tr.Messages) > 0 {
				last := tr.Messages[len(tr.Messages)-1]
				replyCount = max(replyCount, last.PageSeq-1)

				latestReply = map[string]any{
					"id":     last.ID,
					"author": b.memberToPAActor(ctx, last.SenderMemberID, selfID, memberCache),
					"at":     parseIMTimestampMilli(last.CreatedAt),
				}
			}
		}

		item := map[string]any{
			"id":              clampID(m.ID, m.ID),
			"seq":             seq,
			"createdAt":       parseIMTimestampMilli(m.CreatedAt),
			"author":          author,
			"text":            m.Body,
			"mentionedBotIds": mentioned,
			"attachments":     []any{},
			"kind":            "post",
			"summary": map[string]any{
				"replyCount":       replyCount,
				"latestReply":      latestReply,
				"hasUnreadReplies": a.UnreadThreads[m.ID],
			},
		}
		if d := deliveries[m.ID]; len(d) > 0 && isSelfMemberID(m.SenderMemberID, selfID) {
			item["deliveries"] = d
		}
		if len(reactions) > 0 {
			item["reactions"] = reactions
		}
		items = append(items, item)
	}
	var nextCursor any
	if res.HasMore && len(res.Messages) > 0 {
		nextCursor = res.Messages[0].ID
	}
	var visibleFence any
	if len(items) > 0 {
		visibleFence = fmt.Sprintf("im:%s:%d", channelID, seq)
	}
	return map[string]any{
		"channelId":        channelID,
		"epoch":            "1",
		"revision":         int(b.imSvc.Revision()),
		"readThrough":      read,
		"deliveredThrough": seq,
		"visibleFence":     visibleFence,
		"nextCursor":       nextCursor,
		"newerCursor":      nil,
		"items":            items,
	}, nil
}

func (b *imUnifiedPABridge) GetThread(ctx context.Context, channelID, rootID, cursor string, limit int) (map[string]any, error) {
	if limit <= 0 || limit > 100 {
		limit = 50
	}
	rootMsg, err := b.imSvc.Store().GetMessage(ctx, rootID)
	if err != nil || rootMsg == nil || rootMsg.ConversationID != channelID {
		return nil, fmt.Errorf("%w: thread root not found", pa.ErrNotFound)
	}
	tr, err := b.imSvc.GetThread(ctx, channelID, rootID, im.Page{
		Limit:    limit,
		BeforeID: cursor,
	})
	if err != nil {
		return nil, err
	}
	selfID := b.imSvc.ActiveSelfMemberID()
	memberCache := map[string]*im.Member{}

	replies := make([]map[string]any, 0, len(tr.Messages))
	a, deliveries, err := b.pageState(ctx, channelID, rootID, tr.Messages)
	if err != nil {
		return nil, err
	}
	seq, read := 1, 0
	if rootID == a.LastID {
		read = 1
	}
	var latestReply any
	for _, rep := range tr.Messages {
		if rep.ID == rootID {
			continue
		}
		seq = rep.PageSeq
		if rep.ID == a.LastID {
			read = seq
		}
		repAuthor := b.memberToPAActor(ctx, rep.SenderMemberID, selfID, memberCache)
		repAt := parseIMTimestampMilli(rep.CreatedAt)
		rawReactions, _ := b.imSvc.Store().GetReactions(ctx, channelID, rep.ID)
		reactions := b.projectReactions(ctx, rawReactions, selfID, memberCache)
		item := map[string]any{
			"id":              clampID(rep.ID, rep.ID),
			"seq":             seq,
			"createdAt":       repAt,
			"author":          repAuthor,
			"text":            rep.Body,
			"mentionedBotIds": b.projectMentionedBotIDs(ctx, rep.Mentions, memberCache),
			"attachments":     []any{},
			"kind":            "reply",
			"rootId":          rootID,
			"alsoSend":        false,
		}
		if len(reactions) > 0 {
			item["reactions"] = reactions
		}
		if d := deliveries[rep.ID]; len(d) > 0 && isSelfMemberID(rep.SenderMemberID, selfID) {
			item["deliveries"] = d
		}
		replies = append(replies, item)
		latestReply = map[string]any{
			"id":     rep.ID,
			"author": repAuthor,
			"at":     repAt,
		}
	}

	rootReactionsRaw, _ := b.imSvc.Store().GetReactions(ctx, channelID, rootMsg.ID)
	rootReactions := b.projectReactions(ctx, rootReactionsRaw, selfID, memberCache)
	rootItem := map[string]any{
		"id":              clampID(rootMsg.ID, rootMsg.ID),
		"seq":             1,
		"createdAt":       parseIMTimestampMilli(rootMsg.CreatedAt),
		"author":          b.memberToPAActor(ctx, rootMsg.SenderMemberID, selfID, memberCache),
		"text":            rootMsg.Body,
		"mentionedBotIds": b.projectMentionedBotIDs(ctx, rootMsg.Mentions, memberCache),
		"attachments":     []any{},
		"kind":            "post",
		"summary": map[string]any{
			"replyCount":       max(rootMsg.ReplyCount, seq-1),
			"latestReply":      latestReply,
			"hasUnreadReplies": a.UnreadThreads[rootID],
		},
	}
	if d := deliveries[rootID]; len(d) > 0 && isSelfMemberID(rootMsg.SenderMemberID, selfID) {
		rootItem["deliveries"] = d
	}
	if len(rootReactions) > 0 {
		rootItem["reactions"] = rootReactions
	}

	var nextCursor any
	if tr.HasMore && len(tr.Messages) > 0 {
		nextCursor = tr.Messages[0].ID
	}
	return map[string]any{
		"channelId":        channelID,
		"epoch":            "1",
		"revision":         int(b.imSvc.Revision()),
		"readThrough":      read,
		"deliveredThrough": seq,
		"visibleFence":     fmt.Sprintf("im:%s:%s:%d", channelID, rootID, seq),
		"nextCursor":       nextCursor,
		"newerCursor":      nil,
		"root":             rootItem,
		"items":            replies,
	}, nil
}

func isMentionPrefixDisallowed(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_' || r == '.' || r == '-' || r == '+' || r == '%'
}

func isMentionTrailingBoundary(rest string, matchLen int) bool {
	if matchLen >= len(rest) {
		return true
	}
	after, size := utf8.DecodeRuneInString(rest[matchLen:])
	if unicode.IsLetter(after) || unicode.IsDigit(after) || after == '_' || after == '-' {
		return false
	}
	if after == '.' && matchLen+size < len(rest) {
		next, _ := utf8.DecodeRuneInString(rest[matchLen+size:])
		if unicode.IsLetter(next) || unicode.IsDigit(next) {
			return false
		}
	}
	return true
}

type mentionPatternGroup struct {
	pattern   string
	memberIDs []string
}

func resolveChannelMentions(
	text string,
	explicitResolvedIDs []string,
	channelMembers []im.Member,
) []string {
	eligible := make(map[string]im.Member, len(channelMembers))
	for _, m := range channelMembers {
		if m.Kind == im.MemberKindBot && m.Status == im.MemberStatusActive {
			eligible[m.ID] = m
		}
	}

	mentionSet := make(map[string]bool, len(explicitResolvedIDs))
	mentions := make([]string, 0, len(explicitResolvedIDs))
	for _, mid := range explicitResolvedIDs {
		if mid == "" || mentionSet[mid] {
			continue
		}
		if _, ok := eligible[mid]; !ok {
			continue
		}
		mentionSet[mid] = true
		mentions = append(mentions, mid)
	}

	if !strings.Contains(text, "@") || len(eligible) == 0 {
		return mentions
	}

	// Build separate normalized @handle and @DisplayName candidate tables, each sorted
	// longest-first so prefix collisions (scout vs scout_b, Scout vs Scout B) resolve to
	// the longest exact boundary match, handle matches take precedence over same-length
	// display names, and ambiguous display names are skipped unless explicitly picked.
	handleMap := make(map[string][]string, len(eligible))
	displayMap := make(map[string][]string, len(eligible))
	addPattern := func(dst map[string][]string, pat, memberID string) {
		pat = strings.ToLower(strings.TrimSpace(pat))
		if pat == "" {
			return
		}
		for _, existing := range dst[pat] {
			if existing == memberID {
				return
			}
		}
		dst[pat] = append(dst[pat], memberID)
	}
	for _, m := range channelMembers {
		if _, ok := eligible[m.ID]; !ok {
			continue
		}
		if h := strings.TrimPrefix(strings.TrimSpace(m.Handle), "@"); h != "" {
			addPattern(handleMap, h, m.ID)
		}
		if dn := strings.TrimSpace(m.DisplayName); dn != "" {
			addPattern(displayMap, dn, m.ID)
		}
	}
	buildSortedGroups := func(src map[string][]string) []mentionPatternGroup {
		out := make([]mentionPatternGroup, 0, len(src))
		for pat, ids := range src {
			out = append(out, mentionPatternGroup{pattern: pat, memberIDs: ids})
		}
		sort.Slice(out, func(i, j int) bool {
			if len(out[i].pattern) != len(out[j].pattern) {
				return len(out[i].pattern) > len(out[j].pattern)
			}
			return out[i].pattern < out[j].pattern
		})
		return out
	}
	handleGroups := buildSortedGroups(handleMap)
	displayGroups := buildSortedGroups(displayMap)

	findLongestMatch := func(rest string, groups []mentionPatternGroup) (mentionPatternGroup, bool) {
		for _, g := range groups {
			if len(rest) < len(g.pattern) || !strings.HasPrefix(rest, g.pattern) {
				continue
			}
			if !isMentionTrailingBoundary(rest, len(g.pattern)) {
				continue
			}
			return g, true
		}
		return mentionPatternGroup{}, false
	}

	lower := strings.ToLower(text)
	for i := 0; i < len(lower); {
		if lower[i] != '@' {
			_, size := utf8.DecodeRuneInString(lower[i:])
			i += size
			continue
		}
		if i > 0 {
			prev, _ := utf8.DecodeLastRuneInString(lower[:i])
			if isMentionPrefixDisallowed(prev) {
				i++
				continue
			}
		}
		rest := lower[i+1:]
		hMatch, hasH := findLongestMatch(rest, handleGroups)
		dMatch, hasD := findLongestMatch(rest, displayGroups)

		var chosen mentionPatternGroup
		matched := false
		if hasH && (!hasD || len(hMatch.pattern) >= len(dMatch.pattern)) {
			chosen = hMatch
			matched = true
		} else if hasD {
			chosen = dMatch
			matched = true
		}

		if !matched {
			i++
			continue
		}

		// If an explicit mention already selected a member for this token, consume
		// without waking any other member. Otherwise only wake unambiguous single-owner
		// matches; skip ambiguous collisions (e.g. two bots sharing a display name).
		alreadyCovered := false
		for _, id := range chosen.memberIDs {
			if mentionSet[id] {
				alreadyCovered = true
				break
			}
		}
		if !alreadyCovered && len(chosen.memberIDs) == 1 {
			id := chosen.memberIDs[0]
			mentionSet[id] = true
			mentions = append(mentions, id)
		}
		i += 1 + len(chosen.pattern)
	}
	return mentions
}

func (b *imUnifiedPABridge) PostMessage(ctx context.Context, channelID string, req pa.UnifiedIMPostRequest) (map[string]any, error) {
	text := strings.TrimSpace(req.Text)
	hasComposer := len(req.Items) > 0 || len(req.ContextItems) > 0 || req.ComposerDocument != nil
	if text == "" && !hasComposer {
		return nil, fmt.Errorf("%w: message text is required", pa.ErrInvalidArgument)
	}
	if text == "" && hasComposer {
		for _, m := range req.ContextItems {
			for _, k := range []string{"text", "name", "path", "type"} {
				if s, ok := m[k].(string); ok && strings.TrimSpace(s) != "" {
					text = strings.TrimSpace(s)
					break
				}
			}
			if text != "" {
				break
			}
		}
		if text == "" {
			for _, m := range req.Items {
				for _, k := range []string{"text", "name", "path", "type"} {
					if s, ok := m[k].(string); ok && strings.TrimSpace(s) != "" {
						text = strings.TrimSpace(s)
						break
					}
				}
				if text != "" {
					break
				}
			}
		}
		if text == "" {
			text = "[Attachment]"
		}
	}
	members, err := b.imSvc.ListChannelMembers(ctx, channelID)
	if err != nil {
		return nil, mapIMErrorToPA(err)
	}
	explicitResolved := make([]string, 0, len(req.MentionedBotIDs))
	for _, rawID := range req.MentionedBotIDs {
		if mid, rerr := b.resolveIMMemberIDForBot(ctx, rawID, true); rerr == nil && mid != "" {
			explicitResolved = append(explicitResolved, mid)
		}
	}
	mentions := resolveChannelMentions(text, explicitResolved, members)

	var rootPtr *string
	if req.Action == "reply" || strings.TrimSpace(req.RootID) != "" {
		r := strings.TrimSpace(req.RootID)
		if r != "" {
			rootPtr = &r
		}
	}
	clientMsgID := strings.TrimSpace(req.ClientKey)
	if clientMsgID != "" && im.ValidateClientMsgID(clientMsgID) != nil {
		clientMsgID = ""
	}
	var composer []byte
	if hasComposer {
		composer, err = json.Marshal(pa.BotMessageRequest{Items: req.Items, ContextItems: req.ContextItems, ComposerDocument: req.ComposerDocument})
		if err != nil {
			return nil, err
		}
	}
	res, err := b.imSvc.SendMessage(ctx, channelID, im.SendInput{
		LocalComposer:     composer,
		Body:              text,
		RootID:            rootPtr,
		Mentions:          mentions,
		AlsoSendToChannel: req.AlsoSend,
		ClientMsgID:       clientMsgID,
	})
	if err != nil {
		return nil, mapIMErrorToPA(err)
	}
	effRoot := res.Message.ID
	if res.Message.RootID != nil && *res.Message.RootID != "" {
		effRoot = *res.Message.RootID
	}
	return map[string]any{
		"channelId": channelID,
		"epoch":     "1",
		"revision":  int(b.imSvc.Revision()),
		"entryId":   res.Message.ID,
		"rootId":    effRoot,
	}, nil
}

func (b *imUnifiedPABridge) AckRead(ctx context.Context, channelID, epoch string, rootID *string, throughSeq int) (map[string]any, error) {
	root := ""
	if rootID != nil {
		root = *rootID
	}
	if err := b.imSvc.AckChannel(ctx, channelID, root, throughSeq); err != nil {
		return nil, mapIMErrorToPA(err)
	}
	if strings.TrimSpace(epoch) == "" {
		epoch = "1"
	}
	return map[string]any{
		"channelId":   channelID,
		"epoch":       epoch,
		"revision":    int(b.imSvc.Revision()),
		"rootId":      rootID,
		"readThrough": throughSeq,
	}, nil
}

func (b *imUnifiedPABridge) SetReaction(ctx context.Context, channelID, entryID, emoji string, present bool) (map[string]any, error) {
	list, err := b.imSvc.ToggleReaction(ctx, channelID, entryID, emoji, present)
	if err != nil {
		return nil, err
	}
	selfID := b.imSvc.ActiveSelfMemberID()
	memberCache := map[string]*im.Member{}
	return map[string]any{
		"version":   1,
		"entryId":   entryID,
		"revision":  int(b.imSvc.Revision()),
		"reactions": b.projectReactions(ctx, list, selfID, memberCache),
	}, nil
}

// mapIMChangedToChannelsChanged translates an im:changed bus event into a strict
// @gian/shared channels.changed WS frame so the Electron IM sidebar and open
// channel/thread panes update live on local and Cloud IM events.
func mapIMChangedToChannelsChanged(ev im.WSChangedEvent) (map[string]any, bool) {
	var reason string
	switch ev.Scope {
	case "message", "reaction", "receipt":
		reason = "messages"
	case "conversation", "conversations", "member", "bots", "sync":
		reason = "membership"
	case "read":
		reason = "attention"
	default:
		return nil, false
	}
	channelID := strings.TrimSpace(ev.ConversationID)
	if channelID == "" {
		channelID = "__im__"
	}
	return map[string]any{
		"type":      "channels.changed",
		"version":   1,
		"channelId": channelID,
		"epoch":     "1",
		"revision":  int(ev.Revision),
		"reason":    reason,
	}, true
}

// --- P2-BUG-04 / P2-BUG-09: Unified IM Bot Wake Origin Tracking & Auto-Reply/Receipt Finalization ---

type imWakeOrigin struct {
	Token            uint64
	BotID            string
	BotMemberID      string
	ConversationID   string
	ConversationKind im.ConversationKind
	RootID           string
	MessageIDs       []string
	TurnID           string
	QueueID          string
	DeliveryID       string
	PendingQueue     bool
	ExplicitPosted   bool
	LastPhase        im.ReceiptPhase
}

type imWakeTracker struct {
	mu      sync.Mutex
	nextTok uint64
	entries []*imWakeOrigin
}

func newIMWakeTracker() *imWakeTracker {
	return &imWakeTracker{}
}

func queryTurnDeliveries(ctx context.Context, store *sqlite.DB, turnID string) (map[string]bool, map[string]bool) {
	queueIDs := map[string]bool{}
	delivIDs := map[string]bool{}
	turnID = strings.TrimSpace(turnID)
	if store == nil || turnID == "" {
		return queueIDs, delivIDs
	}
	rows, err := store.Reader().QueryContext(ctx,
		`SELECT COALESCE(queue_id, ''), COALESCE(id, '') FROM tool_deliveries WHERE turn_id = ?`,
		turnID,
	)
	if err == nil {
		for rows.Next() {
			var qid, did string
			if rows.Scan(&qid, &did) == nil {
				if qid = strings.TrimSpace(qid); qid != "" {
					queueIDs[qid] = true
				}
				if did = strings.TrimSpace(did); did != "" {
					delivIDs[did] = true
				}
			}
		}
		_ = rows.Close()
	}
	// Also resolve original pre-drain queued delivery IDs sharing any matched queue_id so even
	// fast-completing drained turns match imWakeOrigin before BindDelivery records QueueID.
	for qid := range queueIDs {
		qRows, qErr := store.Reader().QueryContext(ctx,
			`SELECT COALESCE(id, '') FROM tool_deliveries WHERE queue_id = ?`,
			qid,
		)
		if qErr != nil {
			continue
		}
		for qRows.Next() {
			var did string
			if qRows.Scan(&did) == nil {
				if did = strings.TrimSpace(did); did != "" {
					delivIDs[did] = true
				}
			}
		}
		_ = qRows.Close()
	}
	return queueIDs, delivIDs
}

func queryBotRunningTurn(ctx context.Context, store *sqlite.DB, botID string) string {
	if store == nil || strings.TrimSpace(botID) == "" {
		return ""
	}
	var turnID string
	_ = store.Reader().QueryRowContext(ctx, `
		SELECT t.id
		FROM turns t
		JOIN pa_bots b ON b.session_id = t.session_id
		WHERE b.id = ? AND b.deleted_at IS NULL AND t.status = 'running'
		ORDER BY t.turn_number DESC
		LIMIT 1
	`, botID).Scan(&turnID)
	return strings.TrimSpace(turnID)
}

func dedupWakeMessageIDs(msgIDs []string) []string {
	cpIDs := make([]string, 0, len(msgIDs))
	seen := map[string]bool{}
	for _, mid := range msgIDs {
		mid = strings.TrimSpace(mid)
		if mid != "" && !seen[mid] {
			seen[mid] = true
			cpIDs = append(cpIDs, mid)
		}
	}
	return cpIDs
}

func (t *imWakeTracker) BeginWake(botID, botMemberID, convID string, convKind im.ConversationKind, rootID string, msgIDs []string) uint64 {
	tok, _ := t.BeginWakeWithPolicy(context.Background(), nil, botID, botMemberID, convID, convKind, rootID, msgIDs, "")
	return tok
}

// BeginWakeWithPolicy atomically inspects active in-flight IM origins for botID,
// chooses "queue" when another conversation currently owns the active turn (preventing
// cross-conversation steering/reply leakage) or "steer_or_queue" for idle/same-conversation
// wakes, and registers the new wake origin with its pre-generated deliveryID.
func (t *imWakeTracker) BeginWakeWithPolicy(
	ctx context.Context,
	store *sqlite.DB,
	botID, botMemberID, convID string,
	convKind im.ConversationKind,
	rootID string,
	msgIDs []string,
	deliveryID string,
) (uint64, string) {
	if t == nil {
		return 0, "steer_or_queue"
	}
	runningTurnID := queryBotRunningTurn(ctx, store, botID)
	var runningQueueIDs, runningDelivIDs map[string]bool
	var activePAOrigin pa.TurnOrigin
	hasActivePAOrigin := false
	if runningTurnID != "" {
		runningQueueIDs, runningDelivIDs = queryTurnDeliveries(ctx, store, runningTurnID)
		if orig, err := pa.VerifyBotActiveTurnOriginDB(ctx, store, botID); err == nil {
			activePAOrigin = orig
			hasActivePAOrigin = true
		}
	}

	t.mu.Lock()
	defer t.mu.Unlock()

	if runningTurnID != "" {
		for _, e := range t.entries {
			if e.BotID != botID {
				continue
			}
			if e.TurnID == runningTurnID ||
				(e.QueueID != "" && runningQueueIDs[e.QueueID]) ||
				(e.DeliveryID != "" && runningDelivIDs[e.DeliveryID]) {
				e.TurnID = runningTurnID
				e.PendingQueue = false
			}
		}
	}

	hasActiveOtherConv := false
	hasActiveSameConv := false
	for _, e := range t.entries {
		if e.BotID != botID {
			continue
		}
		var active bool
		if runningTurnID != "" {
			active = e.TurnID == runningTurnID || (e.TurnID == "" && e.QueueID == "" && !e.PendingQueue)
		} else {
			active = !e.PendingQueue && e.QueueID == ""
		}
		if !active {
			continue
		}
		if e.ConversationID != convID {
			hasActiveOtherConv = true
		} else {
			hasActiveSameConv = true
		}
	}

	if !hasActiveOtherConv && !hasActiveSameConv && runningTurnID != "" && hasActivePAOrigin {
		switch convKind {
		case im.ConversationKindDM:
			if activePAOrigin.Scope == pa.SearchScopeChannel {
				hasActiveOtherConv = true
			}
		default:
			if activePAOrigin.Scope != pa.SearchScopeChannel || activePAOrigin.ChannelID != convID {
				hasActiveOtherConv = true
			}
		}
	}

	busyPolicy := "steer_or_queue"
	pendingQueue := false
	if hasActiveOtherConv {
		busyPolicy = "queue"
		pendingQueue = true
	}

	t.nextTok++
	tok := t.nextTok
	t.entries = append(t.entries, &imWakeOrigin{
		Token:            tok,
		BotID:            botID,
		BotMemberID:      botMemberID,
		ConversationID:   convID,
		ConversationKind: convKind,
		RootID:           strings.TrimSpace(rootID),
		MessageIDs:       dedupWakeMessageIDs(msgIDs),
		DeliveryID:       strings.TrimSpace(deliveryID),
		PendingQueue:     pendingQueue,
	})
	return tok, busyPolicy
}

func (t *imWakeTracker) BindDelivery(tok uint64, deliv pa.DeliveryResult) {
	if t == nil || tok == 0 {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	for _, e := range t.entries {
		if e.Token == tok {
			if tid := strings.TrimSpace(deliv.TurnID); tid != "" {
				e.TurnID = tid
			}
			if qid := strings.TrimSpace(deliv.QueueID); qid != "" {
				e.QueueID = qid
			}
			if did := strings.TrimSpace(deliv.DeliveryID); did != "" {
				e.DeliveryID = did
			}
			e.PendingQueue = false
			return
		}
	}
}

// BindQueuedTurn synchronously binds a drained queued delivery's newly reserved turnID
// back to its tracked imWakeOrigin before client.TurnStart executes.
func (t *imWakeTracker) BindQueuedTurn(ctx context.Context, store *sqlite.DB, queueID, deliveryID, turnID string) (*imWakeOrigin, bool) {
	if t == nil {
		return nil, false
	}
	queueID = strings.TrimSpace(queueID)
	deliveryID = strings.TrimSpace(deliveryID)
	turnID = strings.TrimSpace(turnID)
	if turnID == "" || (queueID == "" && deliveryID == "") {
		return nil, false
	}

	delivSet := map[string]bool{}
	if deliveryID != "" {
		delivSet[deliveryID] = true
	}
	if queueID != "" && store != nil {
		if rows, err := store.Reader().QueryContext(ctx,
			`SELECT COALESCE(id, '') FROM tool_deliveries WHERE queue_id = ?`,
			queueID,
		); err == nil {
			for rows.Next() {
				var did string
				if rows.Scan(&did) == nil {
					if did = strings.TrimSpace(did); did != "" {
						delivSet[did] = true
					}
				}
			}
			_ = rows.Close()
		}
	}

	t.mu.Lock()
	defer t.mu.Unlock()
	for _, e := range t.entries {
		matched := (queueID != "" && e.QueueID == queueID) || (e.DeliveryID != "" && delivSet[e.DeliveryID])
		if !matched {
			continue
		}
		e.TurnID = turnID
		if queueID != "" && e.QueueID == "" {
			e.QueueID = queueID
		}
		e.PendingQueue = false
		cp := *e
		return &cp, true
	}
	return nil, false
}

func (t *imWakeTracker) CancelWake(tok uint64) {
	if t == nil || tok == 0 {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	for i, e := range t.entries {
		if e.Token == tok {
			t.entries = append(t.entries[:i], t.entries[i+1:]...)
			return
		}
	}
}

// MarkExplicitPosted records that the bot already explicitly sent a reply via
// pa.channel.post or pa.channel.reply during its active turn so turn-finished
// will finalize receipts without double-posting.
func (t *imWakeTracker) MarkExplicitPosted(botID, convID string) {
	t.MarkExplicitPostedForRoot(botID, convID, "")
}

// MarkExplicitPostedForRoot marks all active (non-queued) tracked origins for (botID, convID)
// matching rootID (or top-level origins when rootID is set) as already explicitly answered.
func (t *imWakeTracker) MarkExplicitPostedForRoot(botID, convID, rootID string) {
	if t == nil || botID == "" || convID == "" {
		return
	}
	rootID = strings.TrimSpace(rootID)
	t.mu.Lock()
	defer t.mu.Unlock()
	for _, e := range t.entries {
		if e.BotID != botID || e.ConversationID != convID {
			continue
		}
		if e.PendingQueue || (e.QueueID != "" && e.TurnID == "") {
			continue
		}
		if rootID != "" && e.RootID != "" && e.RootID != rootID {
			continue
		}
		e.ExplicitPosted = true
	}
}

// ConsumeAllForTurn drains ALL Unified IM wake origins bound to (botID, turnID),
// checking exact turn_id and ALL tool_deliveries rows (queue_id and delivery_id,
// including pre-drain queued delivery_ids) sharing turn_id so steered multi-origin turns
// never leave secondary origins stranded at picked_up and never steal unrelated queued wakes.
func (t *imWakeTracker) ConsumeAllForTurn(ctx context.Context, store *sqlite.DB, botID, turnID string) []*imWakeOrigin {
	if t == nil || botID == "" {
		return nil
	}
	turnID = strings.TrimSpace(turnID)
	queueIDs, delivIDs := queryTurnDeliveries(ctx, store, turnID)

	t.mu.Lock()
	defer t.mu.Unlock()

	var matched []*imWakeOrigin
	remaining := make([]*imWakeOrigin, 0, len(t.entries))
	for _, e := range t.entries {
		if e.BotID != botID {
			remaining = append(remaining, e)
			continue
		}
		isMatch := turnID == "" ||
			e.TurnID == turnID ||
			(e.QueueID != "" && queueIDs[e.QueueID]) ||
			(e.DeliveryID != "" && delivIDs[e.DeliveryID])
		if isMatch {
			matched = append(matched, e)
		} else {
			remaining = append(remaining, e)
		}
	}
	if len(matched) > 0 {
		t.entries = remaining
		return matched
	}

	// Fallback ONLY for legacy/unbound in-flight entries (no TurnID, no QueueID, no DeliveryID,
	// not pending queue) so fast-completing turns without pre-bound DeliveryIDs still finalize
	// without ever stealing a queued cross-conversation wake.
	if turnID != "" {
		remaining = remaining[:0]
		for _, e := range t.entries {
			if e.BotID == botID && e.TurnID == "" && e.QueueID == "" && e.DeliveryID == "" && !e.PendingQueue {
				matched = append(matched, e)
			} else {
				remaining = append(remaining, e)
			}
		}
		if len(matched) > 0 {
			t.entries = remaining
		}
	}
	return matched
}

type imWritebackTarget struct {
	convID string
	rootID string
}

type imReceiptKey struct {
	convID      string
	messageID   string
	botMemberID string
}

// completeIMWakeOnTurnFinished drains ALL origins bound to the completed turn, posts the
// bot's assistant reply back cleanly per distinct (conversationID, rootID) target (skipping
// targets already answered explicitly via pa.channel.post/reply), and monotonically finalizes
// every drained origin's im_receipts rows from picked_up to done (or failed on turn failure).
func completeIMWakeOnTurnFinished(
	ctx context.Context,
	store *sqlite.DB,
	paEngine *pa.Engine,
	imSvc *im.Service,
	tracker *imWakeTracker,
	bot pa.Bot,
	turnID string,
	turnStatus string,
	errMsg string,
	logger *slog.Logger,
) {
	if imSvc == nil || tracker == nil {
		return
	}
	origins := tracker.ConsumeAllForTurn(ctx, store, bot.ID, turnID)
	if len(origins) == 0 {
		return
	}

	needReplyText := false
	for _, orig := range origins {
		if orig != nil && orig.ConversationID != "" && !orig.ExplicitPosted {
			needReplyText = true
			break
		}
	}
	var replyText string
	if needReplyText && paEngine != nil && bot.SessionID != "" {
		replyText = strings.TrimSpace(paEngine.ExtractAssistantTurnReply(ctx, bot.SessionID, turnID))
	}

	sentTargets := map[imWritebackTarget]bool{}
	failedTargets := map[imWritebackTarget]bool{}
	finalizedReceipts := map[imReceiptKey]bool{}

	for _, orig := range origins {
		if orig == nil || orig.ConversationID == "" {
			continue
		}
		botMemberID := orig.BotMemberID
		if botMemberID == "" {
			botMemberID = "bot_" + bot.ID
		}
		posted := orig.ExplicitPosted
		target := imWritebackTarget{convID: orig.ConversationID, rootID: orig.RootID}
		if !posted {
			if sentTargets[target] {
				posted = true
			} else if !failedTargets[target] && replyText != "" {
				asBot := botMemberID
				var rootPtr *string
				if orig.RootID != "" {
					r := orig.RootID
					rootPtr = &r
				}
				if _, sendErr := imSvc.SendMessage(ctx, orig.ConversationID, im.SendInput{
					Body:    replyText,
					RootID:  rootPtr,
					AsBotID: &asBot,
				}); sendErr != nil {
					failedTargets[target] = true
					if logger != nil {
						logger.Warn("im bot reply writeback failed",
							"bot_id", bot.ID,
							"conversation_id", orig.ConversationID,
							"error", sendErr)
					}
				} else {
					sentTargets[target] = true
					posted = true
				}
			}
		}

		finalPhase := im.PhaseDone
		detail := ""
		if failedTargets[target] || turnStatus == "failed" || turnStatus == "cancelled" || turnStatus == "stopped" {
			finalPhase = im.PhaseFailed
			detail = strings.TrimSpace(errMsg)
			if detail == "" {
				detail = turnStatus
			}
		}
		for _, mid := range orig.MessageIDs {
			rk := imReceiptKey{convID: orig.ConversationID, messageID: mid, botMemberID: botMemberID}
			if finalizedReceipts[rk] {
				continue
			}
			finalizedReceipts[rk] = true
			if _, rErr := imSvc.UpdateReceipt(ctx, orig.ConversationID, im.Receipt{
				MessageID:   mid,
				BotMemberID: botMemberID,
				Phase:       &finalPhase,
			}, detail); rErr != nil && logger != nil {
				logger.Warn("im bot receipt finalization failed",
					"bot_id", bot.ID,
					"conversation_id", orig.ConversationID,
					"message_id", mid,
					"bot_member_id", botMemberID,
					"error", rErr)
			}
		}
	}
}

func (b *imUnifiedPABridge) pageState(ctx context.Context, cid, root string, messages []im.Message) (im.ChannelAttention, map[string][]map[string]any, error) {
	a, err := b.imSvc.ChannelAttention(ctx, cid, root)
	if err != nil {
		return a, nil, err
	}
	ids := make([]string, 0, len(messages)+1)
	if root != "" {
		ids = append(ids, root)
	}
	for _, m := range messages {
		ids = append(ids, m.ID)
	}
	rows, err := b.imSvc.Store().ListPageReceipts(ctx, cid, ids)
	if err != nil {
		return a, nil, err
	}
	out := map[string][]map[string]any{}
	bots := map[string]string{}
	for _, r := range rows {
		if len(out[r.MessageID]) >= 64 {
			continue
		}
		id := bots[r.BotMemberID]
		if id == "" {
			id = b.imSvc.ReceiptBotID(ctx, r.BotMemberID)
			bots[r.BotMemberID] = id
		}
		state := "accepted"
		if r.Dispatch != nil {
			state = string(*r.Dispatch)
		} else if r.Phase != nil {
			switch *r.Phase {
			case im.PhaseDone, im.PhaseFailed:
				state = string(*r.Phase)
			case im.PhaseThinking, im.PhaseWorking, im.PhaseDelegating, im.PhaseNeedsYou:
				state = "working"
			}
		}
		d := map[string]any{"state": state, "botId": id}
		if r.QueuePosition != nil && *r.QueuePosition > 0 {
			d["queuePosition"] = *r.QueuePosition
		}
		out[r.MessageID] = append(out[r.MessageID], d)
	}
	return a, out, nil
}

// Process on the same consumer as turn-finished. Once completion removes an
// origin, buffered activity can no longer resurrect its receipt.
func (t *imWakeTracker) onActivity(ctx context.Context, db *sqlite.DB, svc *im.Service, sid string, turn int, kind string, logger *slog.Logger) {
	var phase im.ReceiptPhase
	switch kind {
	case "activity.reasoning":
		phase = im.PhaseThinking
	case "agent":
		phase = im.PhaseDelegating
	case "interaction.question", "interaction.approval":
		phase = im.PhaseNeedsYou
	case "interaction.resolved", "message", "activity.tool", "activity.command", "activity.file-read", "activity.file-change", "activity.web-search", "activity.file-search":
		phase = im.PhaseWorking
	default:
		return
	}
	t.mu.Lock()
	needed := false
	for _, o := range t.entries {
		if o.TurnID != "" && o.LastPhase != phase {
			needed = true
			break
		}
	}
	t.mu.Unlock()
	if !needed {
		return
	}
	var tid string
	if err := db.Reader().QueryRowContext(ctx, "SELECT id FROM turns WHERE session_id=? AND turn_number=?", sid, turn).Scan(&tid); err != nil {
		return
	}
	var origins []imWakeOrigin
	t.mu.Lock()
	for _, o := range t.entries {
		if o.TurnID == tid && o.LastPhase != phase {
			o.LastPhase = phase
			origins = append(origins, *o)
		}
	}
	t.mu.Unlock()
	for _, o := range origins {
		for _, mid := range o.MessageIDs {
			if _, err := svc.UpdateReceipt(ctx, o.ConversationID, im.Receipt{MessageID: mid, BotMemberID: o.BotMemberID, Phase: &phase}, o.DeliveryID); err != nil && logger != nil {
				logger.Warn("IM activity receipt failed", "error", err)
			}
		}
	}
}
