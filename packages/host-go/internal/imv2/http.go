package imv2

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-IM/pkg/sdk"
)

const (
	defaultBodyCapBytes = 8 * 1024
	messageBodyCapBytes = 64 * 1024
	profileBodyCapBytes = 8 * 1024 * 1024
	desktopTokenHeader  = "X-Gian-Desktop-Token"
)

type guardConfig struct {
	valid          bool
	allowedOrigins map[string]bool
	allowedHosts   map[string]bool
}

func isStrictLoopbackHost(host string) bool {
	h := strings.TrimSpace(strings.ToLower(host))
	h = strings.TrimPrefix(h, "[")
	h = strings.TrimSuffix(h, "]")
	return h == "localhost" || h == "127.0.0.1" || h == "::1"
}

func parseLoopbackOrigin(raw string) (origin, host string, ok bool) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", "", false
	}
	if u.Path != "" && u.Path != "/" {
		return "", "", false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", "", false
	}
	if !isStrictLoopbackHost(u.Hostname()) {
		return "", "", false
	}
	h := strings.ToLower(u.Host)
	return scheme + "://" + h, h, true
}

func buildGuardConfig(opts im.HTTPOptions) guardConfig {
	cfg := guardConfig{
		allowedOrigins: make(map[string]bool),
		allowedHosts:   make(map[string]bool),
	}
	if !isStrictLoopbackHost(opts.BindHost) {
		return cfg
	}
	rawOrigins := make([]string, 0, len(opts.AllowedOrigins)+1)
	if strings.TrimSpace(opts.ExpectedOrigin) != "" {
		rawOrigins = append(rawOrigins, opts.ExpectedOrigin)
	}
	rawOrigins = append(rawOrigins, opts.AllowedOrigins...)
	for _, raw := range rawOrigins {
		orig, host, ok := parseLoopbackOrigin(raw)
		if !ok {
			return guardConfig{}
		}
		cfg.allowedOrigins[orig] = true
		cfg.allowedHosts[host] = true
	}
	if len(cfg.allowedOrigins) == 0 {
		return guardConfig{}
	}
	cfg.valid = true
	return cfg
}

func extractSessionToken(r *http.Request) string {
	if c, err := r.Cookie("gian_session"); err == nil && c.Value != "" {
		return c.Value
	}
	if hdr := r.Header.Get("Authorization"); strings.HasPrefix(hdr, "Bearer ") {
		return strings.TrimPrefix(hdr, "Bearer ")
	}
	return ""
}

func constantTimeEqual(a, b string) bool {
	return len(a) == len(b) && subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

// RegisterRoutesWithOptions mounts all /api/im/* and /api/profile HTTP routes
// for the V2 runtime with fail-closed loopback, Host, Origin, and Desktop/Web
// auth guards. Zero 501 Not Implemented routes remain.
// Routes under /api/im/{channelId}/translation/* are untouched.
func (r *Runtime) RegisterRoutesWithOptions(mux *http.ServeMux, opts im.HTTPOptions) {
	cfg := buildGuardConfig(opts)

	guard := func(next http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, req *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			if opts.DesktopToken != "" {
				if !constantTimeEqual(req.Header.Get(desktopTokenHeader), opts.DesktopToken) {
					writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "desktop_client_required"})
					return
				}
			}
			if opts.AuthRequired {
				tok := extractSessionToken(req)
				if tok == "" || opts.ValidateSessionToken == nil {
					writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
					return
				}
				if _, ok := opts.ValidateSessionToken(tok); !ok {
					writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
					return
				}
			}
			if !cfg.valid || !cfg.allowedHosts[strings.ToLower(strings.TrimSpace(req.Host))] {
				writeJSON(w, http.StatusForbidden, map[string]string{"code": string(im.HostErrLocalOnly)})
				return
			}
			if origin := strings.TrimSpace(req.Header.Get("Origin")); origin != "" {
				norm, _, ok := parseLoopbackOrigin(origin)
				if !ok || !cfg.allowedOrigins[norm] {
					writeJSON(w, http.StatusForbidden, map[string]string{"code": string(im.HostErrLocalOnly)})
					return
				}
			}
			next(w, req)
		}
	}

	// --- Profile & Status ---
	mux.HandleFunc("GET /api/profile", guard(r.handleGetProfile))
	mux.HandleFunc("PUT /api/profile", guard(r.handlePutProfile))
	mux.HandleFunc("GET /api/im/status", guard(r.handleStatus))

	// --- Bots & Company Member Directory ---
	mux.HandleFunc("GET /api/im/bots", guard(r.handleListBots))
	mux.HandleFunc("POST /api/im/bots/publish", guard(r.handlePublishBots))
	mux.HandleFunc("POST /api/im/bots/reconcile", guard(r.handleReconcileBots))
	mux.HandleFunc("GET /api/im/bots/{id}/dm-policy", guard(r.handleGetBotDMPolicy))
	mux.HandleFunc("PUT /api/im/bots/{id}/dm-policy", guard(r.handlePutBotDMPolicy))
	mux.HandleFunc("POST /api/im/bots/{id}/dm-sync", guard(r.handleBotDMSync))
	mux.HandleFunc("GET /api/im/members", guard(r.handleListDirectoryMembers))

	// --- Conversations, Discovery & Members ---
	mux.HandleFunc("GET /api/im/conversations", guard(r.handleListConversations))
	mux.HandleFunc("POST /api/im/conversations", guard(r.handleCreateChannel))
	mux.HandleFunc("GET /api/im/conversations/search", guard(r.handleSearchConversations))
	mux.HandleFunc("GET /api/im/conversations/{id}", guard(r.handleGetConversation))
	mux.HandleFunc("PATCH /api/im/conversations/{id}", guard(r.handleUpdateConversation))
	mux.HandleFunc("DELETE /api/im/conversations/{id}", guard(r.handleDeleteConversation))
	mux.HandleFunc("POST /api/im/conversations/{id}/archive", guard(r.handleArchiveConversation))
	mux.HandleFunc("POST /api/im/conversations/{id}/join", guard(r.handleJoinChannel))
	mux.HandleFunc("POST /api/im/conversations/{id}/leave", guard(r.handleLeaveChannel))
	mux.HandleFunc("POST /api/im/conversations/{id}/backfill", guard(r.handleBackfillConversation))
	mux.HandleFunc("GET /api/im/conversations/{id}/members", guard(r.handleListMembers))
	mux.HandleFunc("POST /api/im/conversations/{id}/members", guard(r.handleAddMembers))
	mux.HandleFunc("DELETE /api/im/conversations/{id}/members/{memberId}", guard(r.handleRemoveMember))
	mux.HandleFunc("GET /api/im/channels/browse", guard(r.handleBrowseChannels))
	mux.HandleFunc("GET /api/im/channels/search", guard(r.handleSearchChannels))
	mux.HandleFunc("POST /api/im/dm", guard(r.handleOpenDM))
	mux.HandleFunc("POST /api/im/dm/join", guard(r.handleOpenDM))
	mux.HandleFunc("GET /api/im/dm/search", guard(r.handleSearchDMs))

	// --- Messages, Search, Threads, Reactions, Pins ---
	mux.HandleFunc("GET /api/im/conversations/{id}/messages", guard(r.handleListMessages))
	mux.HandleFunc("GET /api/im/conversations/{id}/search", guard(r.handleHistorySearch))
	mux.HandleFunc("GET /api/im/search", guard(r.handleSearchAllMessages))
	mux.HandleFunc("GET /api/im/conversations/{id}/threads/{rootId}", guard(r.handleGetThread))
	mux.HandleFunc("POST /api/im/conversations/{id}/messages", guard(r.handleSendMessage))
	mux.HandleFunc("PATCH /api/im/conversations/{id}/messages/{messageId}", guard(r.handleEditMessage))
	mux.HandleFunc("DELETE /api/im/conversations/{id}/messages/{messageId}", guard(r.handleDeleteMessage))
	mux.HandleFunc("GET /api/im/conversations/{id}/messages/{messageId}/reactions", guard(r.handleGetReactions))
	mux.HandleFunc("POST /api/im/conversations/{id}/messages/{messageId}/reactions", guard(r.handleToggleReaction))
	mux.HandleFunc("GET /api/im/conversations/{id}/pins", guard(r.handleListPins))
	mux.HandleFunc("POST /api/im/conversations/{id}/messages/{messageId}/pin", guard(r.handlePinMessage))
	mux.HandleFunc("DELETE /api/im/conversations/{id}/messages/{messageId}/pin", guard(r.handleUnpinMessage))

	// --- Read Cursors & Thread Follow ---
	mux.HandleFunc("GET /api/im/conversations/{id}/read", guard(r.handleGetReadCursor))
	mux.HandleFunc("POST /api/im/conversations/{id}/read", guard(r.handleMarkRead))
	mux.HandleFunc("GET /api/im/conversations/{id}/threads/{rootId}/read", guard(r.handleGetThreadReadCursor))
	mux.HandleFunc("POST /api/im/conversations/{id}/threads/{rootId}/read", guard(r.handleMarkThreadRead))
	mux.HandleFunc("POST /api/im/conversations/{id}/threads/read-all", guard(r.handleMarkAllThreadsRead))
	mux.HandleFunc("PUT /api/im/conversations/{id}/notifications", guard(r.handleSetNotificationLevel))
	mux.HandleFunc("GET /api/im/conversations/{id}/threads/follows", guard(r.handleListThreadFollows))
	mux.HandleFunc("POST /api/im/conversations/{id}/threads/{rootId}/follow", guard(r.handleSetThreadFollow))

	// --- Mentions, Home, Receipts, Working Bar ---
	mux.HandleFunc("GET /api/im/mentions", guard(r.handleSearchMentions))
	mux.HandleFunc("GET /api/im/home", guard(r.handleListHome))
	mux.HandleFunc("POST /api/im/home/{itemId}/done", guard(r.handleSetHomeDone))
	mux.HandleFunc("GET /api/im/conversations/{id}/receipts", guard(r.handleListReceipts))
	if q := r.Requests(); q != nil {
		mux.HandleFunc("GET /api/im/conversations/{id}/requests", guard(q.listRequests))
		mux.HandleFunc("POST /api/im/requests/{id}/retry", guard(q.retryRequest))
	}
	mux.HandleFunc("POST /api/im/conversations/{id}/messages/{messageId}/receipts/{botMemberId}/retry", guard(r.handleRetryReceipt))
	mux.HandleFunc("GET /api/im/working", guard(r.handleWorkingBar))

	// --- Later, Drafts, Forward ---
	mux.HandleFunc("GET /api/im/later", guard(r.handleListLater))
	mux.HandleFunc("POST /api/im/later", guard(r.handleSetLater))
	mux.HandleFunc("POST /api/im/later/{itemId}/done", guard(r.handleSetLaterDone))
	mux.HandleFunc("GET /api/im/drafts", guard(r.handleListDrafts))
	mux.HandleFunc("PUT /api/im/drafts", guard(r.handleSaveDraft))
	mux.HandleFunc("POST /api/im/forward", guard(r.handleForward))
}

// --- Shared SDK helpers ---

func (r *Runtime) canDMMember(ctx context.Context, m im.Member) (bool, string) {
	active := m.Status == "" || m.Status == im.MemberStatusActive
	if m.Kind != im.MemberKindBot {
		return active, ""
	}
	if m.IsLocal {
		localID := firstNonEmpty(m.LocalBotID, strings.TrimPrefix(m.ID, "bot_"))
		vis := r.getLocalBotDMVisibility(ctx, localID)
		return active, string(vis)
	}
	vis := extractDMVisibilityFromMetadata(m.Metadata)
	if vis != string(im.BotDMVisibilityPublic) {
		vis = string(im.BotDMVisibilityPrivate)
	}
	return active && vis == string(im.BotDMVisibilityPublic), vis
}

func (r *Runtime) checkRemoteBotDMAllowed(ctx context.Context, peerMemberID string) error {
	peerMemberID = strings.TrimSpace(peerMemberID)
	if peerMemberID == "" {
		return nil
	}
	snap := r.snapshot()
	if peerMemberID == snap.owner.ID {
		return nil
	}
	if _, isLocal := r.lookupLocalBot(peerMemberID); isLocal {
		return nil
	}
	if snap.mode == ModeRemote && snap.companyClient != nil {
		// Refresh compact remote bot directory so recent dm_visibility toggles on
		// the bot's owning host are enforced immediately without stale cache lag.
		_, _ = r.SyncRemoteMembers(ctx)
	}
	if _, isLocal := r.lookupLocalBot(peerMemberID); isLocal {
		return nil
	}
	if rm, ok := r.lookupRemoteMember(peerMemberID); ok && rm.Kind == im.MemberKindBot {
		if rm.HostDeviceID != "" && rm.HostDeviceID == snap.localHostID {
			return nil
		}
		if extractDMVisibilityFromMetadata(rm.Metadata) != string(im.BotDMVisibilityPublic) {
			return &contract.Error{
				Code:    contract.Forbidden,
				Message: "this bot only allows DMs on its own host",
			}
		}
	}
	return nil
}

func (r *Runtime) openOrCreateDM(ctx context.Context, peerMemberID string, joinOnHost bool) (contract.Conversation, []contract.Member, error) {
	peerMemberID = strings.TrimSpace(peerMemberID)
	if peerMemberID == "" {
		return contract.Conversation{}, nil, &contract.Error{Code: contract.Invalid, Message: "peer member ID required"}
	}
	if r.Mode() == ModeRemote && r.isAuthBlocked() {
		return contract.Conversation{}, nil, r.authBlockedError()
	}
	if bot, ok := r.lookupLocalBot(peerMemberID); ok {
		peerMemberID = r.EnsureLocalBotPublished(ctx, bot.ID)
	} else {
		if r.Mode() == ModeRemote {
			_, _ = r.SyncRemoteMembers(ctx)
		}
		if r.Mode() == ModeRemote && r.isAuthBlocked() {
			return contract.Conversation{}, nil, r.authBlockedError()
		}
		if bot, ok := r.lookupLocalBot(peerMemberID); ok {
			peerMemberID = r.EnsureLocalBotPublished(ctx, bot.ID)
		} else {
			// Resolve by handle across local bots and cached remote members if needed.
			lower := strings.ToLower(strings.TrimPrefix(peerMemberID, "@"))
			for _, lb := range r.listLocalBots() {
				if strings.ToLower(lb.Handle) == lower {
					peerMemberID = r.EnsureLocalBotPublished(ctx, lb.ID)
					break
				}
			}
			for _, rm := range r.listRemoteMembersSnapshot() {
				if strings.ToLower(rm.Handle) == lower {
					peerMemberID = rm.ID
					break
				}
			}
		}
	}
	if r.Mode() == ModeRemote && r.isAuthBlocked() {
		return contract.Conversation{}, nil, r.authBlockedError()
	}
	if err := r.checkRemoteBotDMAllowed(ctx, peerMemberID); err != nil {
		return contract.Conversation{}, nil, err
	}
	if r.Mode() == ModeRemote && r.isAuthBlocked() {
		return contract.Conversation{}, nil, r.authBlockedError()
	}
	snap := r.snapshot()
	peer := r.memberForID(peerMemberID)
	conv, err := snap.client.GetOrCreateDM(ctx, contract.GetOrCreateDMCmd{
		OpID:         uuid.NewString(),
		Actor:        snap.owner,
		CompanyID:    snap.companyID,
		PeerMemberID: peer.Actor.ID,
		PeerKind:     peer.Actor.Kind,
		PeerHostID:   peer.HostID,
	})
	if err != nil {
		if snap.mode == ModeRemote && isRemoteAuthFailure(err) {
			r.tripAuthFailure(err)
			return contract.Conversation{}, nil, r.authBlockedError()
		}
		return contract.Conversation{}, nil, err
	}
	if joinOnHost {
		r.markHostJoined(ctx, conv.ID)
	}
	r.cacheConversation(conv)
	members, mErr := r.RefreshMembers(ctx, conv.ID)
	if joinOnHost {
		r.emitChanged("conversations", conv.ID)
	}
	if mErr != nil {
		return conv, nil, nil
	}
	return conv, members, nil
}

func (r *Runtime) setReactionAs(ctx context.Context, actor contract.Actor, convID, msgID, emoji string, on bool) ([]im.Reaction, error) {
	emoji = im.ReactionInput(emoji)
	if emoji == "" {
		return nil, &contract.Error{Code: contract.Invalid, Message: "one emoji required"}
	}
	emoji = NormalizeReactionEmoji(emoji)
	// The SDK only offers a toggle. Serialize the read and toggle for one
	// reaction so duplicate setters cannot undo each other.
	key := [4]string{convID, msgID, actor.ID, emoji}
	done := make(chan struct{})
	for {
		pending, loaded := r.reactionWrites.LoadOrStore(key, done)
		if !loaded {
			break
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-pending.(chan struct{}):
		}
	}
	defer func() {
		r.reactionWrites.Delete(key)
		close(done)
	}()
	client := r.Client()
	readCtx := ctx
	if actor.Kind == contract.Bot && actor.ID != "" {
		readCtx = sdk.WithAsBot(ctx, actor.ID)
	}
	msg, err := client.GetMessage(readCtx, convID, msgID)
	if err != nil {
		return nil, err
	}
	var matchedRaw []string
	for _, rx := range msg.Reactions {
		if NormalizeReactionEmoji(rx.Emoji) == emoji && slices.Contains(rx.MemberIDs, actor.ID) {
			matchedRaw = append(matchedRaw, rx.Emoji)
		}
	}
	currentlyOn := len(matchedRaw) > 0
	if currentlyOn != on {
		if on {
			if err := client.ToggleReaction(ctx, contract.ToggleReactionCmd{
				OpID:           uuid.NewString(),
				Actor:          actor,
				ConversationID: convID,
				MessageID:      msgID,
				Emoji:          emoji,
			}); err != nil {
				return nil, err
			}
		} else {
			for _, rawEmoji := range matchedRaw {
				if err := client.ToggleReaction(ctx, contract.ToggleReactionCmd{
					OpID:           uuid.NewString(),
					Actor:          actor,
					ConversationID: convID,
					MessageID:      msgID,
					Emoji:          rawEmoji,
				}); err != nil {
					return nil, err
				}
			}
		}
		msg, err = client.GetMessage(readCtx, convID, msgID)
		if err != nil {
			return nil, err
		}
		normalized := toIMReactions(msg.Reactions)
		r.broadcast("im:reaction", im.WSReactionEvent{
			Type:           "im:reaction",
			ConversationID: convID,
			MessageID:      msgID,
			Reactions:      normalized,
		})
		r.emitChanged("reaction", convID)
		if r.onOwnerReaction != nil && actor.Kind != contract.Bot {
			owner := r.Owner()
			if actor.ID == owner.ID || actor.ID == DefaultLocalOwnerID || actor.ID == "local_owner" {
				r.onOwnerReaction(ctx, msgID, emoji, on)
			}
		}
		return normalized, nil
	}
	return toIMReactions(msg.Reactions), nil
}

func (r *Runtime) buildPins(ctx context.Context, convID string) ([]im.PinRecord, error) {
	client := r.Client()
	pins, err := client.ListPins(ctx, convID)
	if err != nil {
		return nil, err
	}
	out := make([]im.PinRecord, 0, len(pins))
	for _, p := range pins {
		rec := im.PinRecord{
			ConversationID: p.ConversationID,
			MessageID:      p.MessageID,
			PinnedBy:       p.MemberID,
			PinnedAt:       im.FormatTimestamp(p.CreatedAt),
		}
		if msg, mErr := client.GetMessage(ctx, convID, p.MessageID); mErr == nil {
			rec.Message = toIMMessage(msg)
		}
		out = append(out, rec)
	}
	return out, nil
}

func (r *Runtime) resolveSeq(ctx context.Context, convID, msgID string, explicitSeq int64) (int64, error) {
	if explicitSeq > 0 {
		return explicitSeq, nil
	}
	if strings.TrimSpace(msgID) == "" {
		return 0, &contract.Error{Code: contract.Invalid, Message: "last_read_message_id or seq required"}
	}
	msg, err := r.Client().GetMessage(ctx, convID, msgID)
	if err != nil {
		return 0, err
	}
	return msg.Seq, nil
}

func (r *Runtime) listAllLater(ctx context.Context, filterConvID string) ([]im.LaterItem, error) {
	snap := r.snapshot()
	var convIDs []string
	if filterConvID != "" {
		convIDs = []string{filterConvID}
	} else {
		convs, err := r.ensureConversationsLoaded(ctx)
		if err != nil {
			return nil, err
		}
		for _, c := range r.filterHostJoined(convs) {
			convIDs = append(convIDs, c.ID)
		}
	}
	var (
		mu       sync.Mutex
		firstErr error
		out      = make([]im.LaterItem, 0)
	)
	runBounded(ctx, len(convIDs), directoryFanoutConcurrency, func(workCtx context.Context, idx int) {
		cid := convIDs[idx]
		callCtx, cancel := r.withWANTimeout(workCtx, wanRequestTimeout)
		defer cancel()
		saved, err := snap.client.ListSaved(callCtx, cid, snap.owner.ID)
		if err != nil {
			mu.Lock()
			if firstErr == nil {
				firstErr = err
			}
			mu.Unlock()
			return
		}
		if len(saved) == 0 {
			return
		}
		localItems := make([]im.LaterItem, 0, len(saved))
		for _, s := range saved {
			item := im.LaterItem{
				ID:             "later-" + s.MessageID,
				ConversationID: s.ConversationID,
				SavedAt:        im.FormatTimestamp(s.CreatedAt),
				Done:           s.Done,
			}
			if msg, mErr := snap.client.GetMessage(callCtx, s.ConversationID, s.MessageID); mErr == nil {
				item.Message = toIMMessage(msg)
			}
			localItems = append(localItems, item)
		}
		mu.Lock()
		out = append(out, localItems...)
		mu.Unlock()
	})
	if firstErr != nil && len(out) == 0 {
		return nil, firstErr
	}
	return out, nil
}

func (r *Runtime) listAllDrafts(ctx context.Context, filterConvID string) ([]im.Draft, error) {
	snap := r.snapshot()
	var convIDs []string
	if filterConvID != "" {
		convIDs = []string{filterConvID}
	} else {
		convs, err := r.ensureConversationsLoaded(ctx)
		if err != nil {
			return nil, err
		}
		for _, c := range r.filterHostJoined(convs) {
			convIDs = append(convIDs, c.ID)
		}
	}
	var (
		mu       sync.Mutex
		firstErr error
		out      = make([]im.Draft, 0)
	)
	runBounded(ctx, len(convIDs), directoryFanoutConcurrency, func(workCtx context.Context, idx int) {
		cid := convIDs[idx]
		callCtx, cancel := r.withWANTimeout(workCtx, wanRequestTimeout)
		defer cancel()
		unlock := r.lockDrafts(cid)
		defer unlock()
		drafts, err := snap.readDrafts(callCtx, cid)
		if err != nil {
			mu.Lock()
			if firstErr == nil {
				firstErr = err
			}
			mu.Unlock()
			return
		}
		mu.Lock()
		out = append(out, drafts...)
		mu.Unlock()
	})
	if firstErr != nil && len(out) == 0 {
		return nil, firstErr
	}
	return out, nil
}

func (r *Runtime) findMessageConversation(ctx context.Context, msgID string) (string, error) {
	return r.findMessageConversationAs(ctx, msgID)
}

func (r *Runtime) findMessageConversationAs(ctx context.Context, msgID string) (string, error) {
	snap := r.snapshot()
	convs, err := snap.client.ListConversations(ctx, snap.companyID)
	if err != nil {
		return "", err
	}
	for _, c := range convs {
		if _, err := snap.client.GetMessage(ctx, c.ID, msgID); err == nil {
			return c.ID, nil
		}
	}
	return "", &contract.Error{Code: contract.NotFound, Message: "message not found"}
}

func (r *Runtime) buildMentions(ids []string) []contract.Actor {
	if len(ids) == 0 {
		return nil
	}
	out := make([]contract.Actor, 0, len(ids))
	for _, id := range ids {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		out = append(out, r.memberForID(id).Actor)
	}
	return out
}

func (r *Runtime) allDirectoryMembers(ctx context.Context) []im.Member {
	snap := r.snapshot()
	if snap.mode == ModeRemote && snap.companyClient != nil {
		remote, _ := r.syncRemoteMembersFast(ctx)
		if len(remote) > 0 {
			out := make([]im.Member, 0, len(remote))
			seen := make(map[string]bool, len(remote))
			for _, rm := range remote {
				seen[rm.ID] = true
				isLocal := rm.ID == snap.owner.ID || (rm.HostDeviceID != "" && rm.HostDeviceID == snap.localHostID)
				var hostLabel *string
				if rm.HostLabel != "" {
					hl := rm.HostLabel
					hostLabel = &hl
				}
				var localBotID string
				if isLocal {
					if lb, ok := r.lookupLocalBot(rm.ID); ok {
						localBotID = lb.ID
					} else if metaID := extractLocalBotIDFromMetadata(rm.Metadata); metaID != "" {
						localBotID = metaID
					}
				}
				out = append(out, im.Member{
					ID:          rm.ID,
					Kind:        rm.Kind,
					Status:      rm.Status,
					Handle:      rm.Handle,
					DisplayName: rm.DisplayName,
					HostLabel:   hostLabel,
					IsLocal:     isLocal,
					Metadata:    rm.Metadata,
					LocalBotID:  localBotID,
				})
			}
			// Include owner if not already returned.
			if !seen[snap.owner.ID] {
				out = append(out, im.Member{
					ID:          snap.owner.ID,
					Kind:        im.MemberKindHuman,
					Status:      im.MemberStatusActive,
					Handle:      firstNonEmpty(snap.handle, "owner"),
					DisplayName: firstNonEmpty(snap.displayName, "Owner"),
					IsLocal:     true,
				})
				seen[snap.owner.ID] = true
			}
			// Include any local PA bots whose remote onboarding is still pending.
			seenLocalBotIDs := make(map[string]bool, len(out))
			for _, m := range out {
				if m.IsLocal && m.LocalBotID != "" {
					seenLocalBotIDs[m.LocalBotID] = true
				}
			}
			for _, lb := range r.listLocalBots() {
				if seen[lb.MemberID] || seenLocalBotIDs[lb.ID] {
					continue
				}
				seen[lb.MemberID] = true
				seenLocalBotIDs[lb.ID] = true
				vis := r.getLocalBotDMVisibility(ctx, lb.ID)
				meta, _ := json.Marshal(map[string]any{
					"local_bot_id":  lb.ID,
					"dm_visibility": string(vis),
				})
				out = append(out, im.Member{
					ID:          lb.MemberID,
					Kind:        im.MemberKindBot,
					Status:      im.MemberStatusActive,
					Handle:      firstNonEmpty(lb.Handle, lb.ID),
					DisplayName: firstNonEmpty(lb.DisplayName, lb.Handle, lb.ID),
					IsLocal:     true,
					Metadata:    meta,
					LocalBotID:  lb.ID,
				})
			}
			return out
		}
	}

	// Local mode (or remote fallback): owner + localBots + cached remote members.
	out := make([]im.Member, 0, 1+len(r.listLocalBots()))
	seen := make(map[string]bool)
	ownerName := firstNonEmpty(snap.displayName, "Owner")
	ownerHandle := firstNonEmpty(snap.handle, "owner")
	out = append(out, im.Member{
		ID:          snap.owner.ID,
		Kind:        im.MemberKindHuman,
		Status:      im.MemberStatusActive,
		Handle:      ownerHandle,
		DisplayName: ownerName,
		IsLocal:     true,
	})
	seen[snap.owner.ID] = true
	for _, lb := range r.listLocalBots() {
		if seen[lb.MemberID] {
			continue
		}
		seen[lb.MemberID] = true
		vis := r.getLocalBotDMVisibility(ctx, lb.ID)
		meta, _ := json.Marshal(map[string]any{
			"local_bot_id":  lb.ID,
			"dm_visibility": string(vis),
		})
		out = append(out, im.Member{
			ID:          lb.MemberID,
			Kind:        im.MemberKindBot,
			Status:      im.MemberStatusActive,
			Handle:      firstNonEmpty(lb.Handle, lb.ID),
			DisplayName: firstNonEmpty(lb.DisplayName, lb.Handle, lb.ID),
			IsLocal:     true,
			Metadata:    meta,
			LocalBotID:  lb.ID,
		})
	}
	for _, rm := range r.listRemoteMembersSnapshot() {
		if seen[rm.ID] {
			continue
		}
		seen[rm.ID] = true
		var hostLabel *string
		if rm.HostLabel != "" {
			hl := rm.HostLabel
			hostLabel = &hl
		}
		out = append(out, im.Member{
			ID:          rm.ID,
			Kind:        rm.Kind,
			Status:      rm.Status,
			Handle:      rm.Handle,
			DisplayName: rm.DisplayName,
			HostLabel:   hostLabel,
			IsLocal:     rm.HostDeviceID != "" && rm.HostDeviceID == snap.localHostID,
			Metadata:    rm.Metadata,
		})
	}
	return out
}

// --- Profile, Status & Enrollment Handlers ---

func defaultOwnerLookJSON() json.RawMessage {
	return json.RawMessage(`{"kind":"letter","color":"ember"}`)
}

func (r *Runtime) handleGetProfile(w http.ResponseWriter, req *http.Request) {
	snap := r.snapshot()
	if snap.state != nil {
		if raw, ok, err := snap.state.GetOwnerProfileJSON(req.Context()); err == nil && ok {
			var prof im.OwnerProfile
			if json.Unmarshal(raw, &prof) == nil {
				writeJSON(w, http.StatusOK, prof)
				return
			}
		}
	}
	r.mu.RLock()
	memProf := r.profileMem
	r.mu.RUnlock()
	if memProf != nil {
		writeJSON(w, http.StatusOK, *memProf)
		return
	}
	if r.imStore != nil {
		if prof, err := r.imStore.GetOwnerProfile(req.Context()); err == nil {
			writeJSON(w, http.StatusOK, prof)
			return
		}
	}
	writeJSON(w, http.StatusOK, im.OwnerProfile{
		DisplayName: firstNonEmpty(snap.displayName, "Owner"),
		Look:        defaultOwnerLookJSON(),
	})
}

func (r *Runtime) handlePutProfile(w http.ResponseWriter, req *http.Request) {
	var input im.OwnerProfile
	if err := decodeStrictJSON(req, profileBodyCapBytes, &input); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	name := strings.TrimSpace(input.DisplayName)
	if utf8.RuneCountInString(name) > 64 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument), "message": "display_name exceeds 64 characters"})
		return
	}
	look := input.Look
	if len(bytes.TrimSpace(look)) == 0 || string(bytes.TrimSpace(look)) == "null" {
		look = defaultOwnerLookJSON()
	}
	prof := im.OwnerProfile{
		DisplayName: name,
		Look:        look,
		UpdatedAt:   time.Now().UTC().Format(time.RFC3339Nano),
		SyncState:   "saved",
		Persisted:   true,
	}

	snap := r.snapshot()
	if snap.mode == ModeRemote && snap.companyClient != nil {
		if r.isAuthBlocked() || r.isHeld() {
			prof.SyncState = "pending"
		} else {
			remoteName := name
			if remoteName == "" {
				remoteName = "Owner"
			}
			if member, err := snap.companyClient.UpdateProfile(req.Context(), remoteName, look); err == nil && member.ID != "" {
				prof.SyncState = "synced"
			} else {
				if isRemoteAuthFailure(err) {
					r.tripAuthFailure(err)
				}
				prof.SyncState = "pending"
			}
		}
	}

	r.mu.Lock()
	if name != "" {
		r.displayName = name
	}
	cp := prof
	r.profileMem = &cp
	st := r.state
	r.mu.Unlock()

	if st != nil {
		if raw, err := json.Marshal(prof); err == nil {
			_ = st.SaveOwnerProfileJSON(req.Context(), raw)
		}
	}
	r.broadcast("profile:updated", map[string]any{"type": "profile:updated", "profile": prof})
	writeJSON(w, http.StatusOK, prof)
}

func (r *Runtime) handleStatus(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, r.Status())
}

// --- Bot Management & Directory Handlers ---

func disambiguateBotHandle(base, localBotID, deviceID string) string {
	clean := im.SanitizeBotHandle(base, localBotID)
	suffixSrc := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(localBotID), "-", ""))
	if len(suffixSrc) > 6 {
		suffixSrc = suffixSrc[:6]
	}
	if suffixSrc == "" {
		dev := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(deviceID), "_", ""))
		if len(dev) > 6 {
			dev = dev[len(dev)-6:]
		}
		suffixSrc = dev
	}
	if suffixSrc == "" {
		suffixSrc = "bot"
	}
	maxBase := 32 - 1 - len(suffixSrc)
	if maxBase < 1 {
		maxBase = 1
	}
	if len(clean) > maxBase {
		clean = strings.TrimRight(clean[:maxBase], "-_")
	}
	if clean == "" {
		clean = "b"
	}
	return im.SanitizeBotHandle(clean+"-"+suffixSrc, localBotID)
}

func (r *Runtime) syncLocalBotsFromPA(ctx context.Context) []LocalBot {
	snap := r.snapshot()
	var persisted map[string]botRemoteMapping
	if snap.mode == ModeRemote && snap.state != nil && snap.deviceID != "" {
		if m, err := snap.state.ListBotRemoteMappings(ctx, snap.deviceID); err == nil {
			persisted = m
		}
	}
	if r.paEngine != nil {
		if paBots, err := r.paEngine.ListBots(ctx); err == nil {
			for _, pb := range paBots {
				if pb.DeletedAt != "" {
					r.UnregisterLocalBot(pb.ID)
					continue
				}
				existing, exists := r.lookupLocalBot(pb.ID)
				memberID := "bot_" + pb.ID
				handle := im.SanitizeBotHandle(pb.Name, pb.ID)
				if exists && !isSyntheticLocalBotMemberID(pb.ID, existing.MemberID) {
					memberID = existing.MemberID
					if existing.Handle != "" {
						handle = existing.Handle
					}
				} else if pm, ok := persisted[pb.ID]; ok && pm.RemoteMemberID != "" {
					memberID = pm.RemoteMemberID
					if pm.Handle != "" {
						handle = pm.Handle
					}
				}
				avatarURL := existing.AvatarURL
				if pb.Look != nil && pb.Look.Kind == "image" && strings.TrimSpace(pb.Look.DataURL) != "" {
					avatarURL = strings.TrimSpace(pb.Look.DataURL)
				}
				r.RegisterLocalBot(LocalBot{
					ID:          pb.ID,
					MemberID:    memberID,
					Handle:      handle,
					DisplayName: firstNonEmpty(pb.Name, pb.ID),
					AvatarURL:   avatarURL,
				})
			}
		}
	} else if len(persisted) > 0 {
		for _, lb := range r.listLocalBots() {
			if isSyntheticLocalBotMemberID(lb.ID, lb.MemberID) {
				if pm, ok := persisted[lb.ID]; ok && pm.RemoteMemberID != "" {
					lb.MemberID = pm.RemoteMemberID
					if pm.Handle != "" {
						lb.Handle = pm.Handle
					}
					r.registerRemoteLocalBot(snap.enrollmentID, lb)
				}
			}
		}
	}
	return r.listLocalBots()
}

func (r *Runtime) buildBotsResponse(ctx context.Context, allowAsyncSync bool) im.BotsResponse {
	localBots := r.syncLocalBotsFromPA(ctx)
	snap := r.snapshot()
	remoteByHandle := make(map[string]RemoteMemberInfo)
	remoteByID := make(map[string]RemoteMemberInfo)
	remoteByLocalID := make(map[string]RemoteMemberInfo)
	if snap.mode == ModeRemote && snap.companyClient != nil {
		// Never block GET /api/im/bots on WAN /v1/members: serve from warm cache
		// (plus persisted bot_remote mappings) and refresh asynchronously if stale.
		members := r.listRemoteMembersSnapshot()
		if allowAsyncSync && !snap.authFailed && !r.isHeld() {
			if len(members) == 0 {
				r.triggerRemoteMembersRefreshAsync()
			} else {
				r.mu.RLock()
				stale := r.lastRemoteSyncAt.IsZero() || time.Since(r.lastRemoteSyncAt) > directoryWarmConnectedTTL
				r.mu.RUnlock()
				if stale {
					r.triggerRemoteMembersRefreshAsync()
				}
			}
		}
		for _, rm := range members {
			if rm.Kind != im.MemberKindBot {
				continue
			}
			if rm.HostDeviceID != "" && rm.HostDeviceID != snap.deviceID {
				continue
			}
			remoteByID[rm.ID] = rm
			if rm.Handle != "" {
				remoteByHandle[strings.ToLower(rm.Handle)] = rm
			}
			if localID := extractLocalBotIDFromMetadata(rm.Metadata); localID != "" {
				remoteByLocalID[localID] = rm
			}
		}
	}

	needAsyncPublish := false
	bots := make([]im.BotSync, 0, len(localBots))
	for _, lb := range localBots {
		state := im.BotSyncActive
		if snap.mode == ModeRemote {
			if rm, ok := remoteByID[lb.MemberID]; ok {
				if rm.Status == im.MemberStatusActive {
					state = im.BotSyncActive
				} else if snap.authFailed {
					state = im.BotSyncUnpublished
				} else {
					state = im.BotSyncPublishing
					needAsyncPublish = true
				}
			} else if rm, ok := remoteByLocalID[lb.ID]; ok && rm.Status == im.MemberStatusActive {
				state = im.BotSyncActive
				lb.MemberID = rm.ID
				if rm.Handle != "" {
					lb.Handle = rm.Handle
				}
				r.registerRemoteLocalBot(snap.enrollmentID, lb)
			} else if rm, ok := remoteByHandle[strings.ToLower(lb.Handle)]; ok && rm.Status == im.MemberStatusActive {
				state = im.BotSyncActive
				lb.MemberID = rm.ID
				r.registerRemoteLocalBot(snap.enrollmentID, lb)
			} else if !isSyntheticLocalBotMemberID(lb.ID, lb.MemberID) {
				// Persisted remote member ID from im-v2-state.db: keep Active so a
				// transient /v1/members delay never falsely displays "Local only".
				state = im.BotSyncActive
			} else if snap.authFailed {
				state = im.BotSyncUnpublished
			} else {
				// Model A auto-publishes all active bots on enrolled hosts; show
				// Publishing while background reconcile completes rather than Local only.
				state = im.BotSyncPublishing
				needAsyncPublish = true
			}
		}
		bots = append(bots, im.BotSync{
			LocalBotID:    lb.ID,
			SyncState:     state,
			Handle:        lb.Handle,
			DisplayName:   lb.DisplayName,
			DMSyncEnabled: true,
		})
	}
	if allowAsyncSync && needAsyncPublish && snap.mode == ModeRemote && r.canAttemptBotReconcile() {
		r.triggerReconcileBotsAsync()
	}
	return im.BotsResponse{Bots: bots}
}

func (r *Runtime) handleListBots(w http.ResponseWriter, req *http.Request) {
	writeJSON(w, http.StatusOK, r.buildBotsResponse(req.Context(), true))
}

func (r *Runtime) publishOrReconcileBots(ctx context.Context, ids []string) im.BotsResponse {
	r.reconcileMu.Lock()
	defer r.reconcileMu.Unlock()
	localBots := r.syncLocalBotsFromPA(ctx)
	filter := make(map[string]bool, len(ids))
	for _, id := range ids {
		if s := strings.TrimSpace(id); s != "" {
			filter[s] = true
		}
	}
	snap := r.snapshot()
	if snap.mode == ModeRemote && snap.companyClient != nil {
		if r.isAuthBlocked() || r.isHeld() {
			return r.buildBotsResponse(ctx, false)
		}
		if _, _, ready := snap.companyClient.Credentials(); !ready {
			return r.buildBotsResponse(ctx, false)
		}
		remoteHosted, listErr := snap.companyClient.ListMembers(ctx, im.ListMembersFilter{
			Kind:         im.MemberKindBot,
			HostDeviceID: snap.deviceID,
		})
		if listErr != nil {
			if isRemoteAuthFailure(listErr) {
				r.tripAuthFailure(listErr)
			} else {
				r.recordBotReconcileFailure(listErr)
				if r.logger != nil && ctx.Err() == nil {
					r.logger.Warn("imv2 bot reconcile member list failed", "error", sanitizeErr(listErr))
				}
			}
			return r.buildBotsResponse(ctx, false)
		}
		byID := make(map[string]im.WireMember, len(remoteHosted))
		byLocalID := make(map[string]im.WireMember, len(remoteHosted))
		byHandle := make(map[string]im.WireMember, len(remoteHosted))
		for _, wm := range remoteHosted {
			if wm.Status != im.MemberStatusActive {
				continue
			}
			if wm.HostDeviceID == nil || strings.TrimSpace(*wm.HostDeviceID) != snap.deviceID {
				continue
			}
			byID[wm.ID] = wm
			if lid := extractLocalBotIDFromMetadata(wm.Metadata); lid != "" {
				byLocalID[lid] = wm
			}
			if wm.Handle != "" {
				byHandle[strings.ToLower(wm.Handle)] = wm
			}
		}

		activeLocalIDs := make(map[string]bool, len(localBots))
		claimedRemoteIDs := make(map[string]bool, len(localBots))
		for _, lb := range localBots {
			activeLocalIDs[lb.ID] = true
		}

		var firstErr error
		for _, lb := range localBots {
			if len(filter) > 0 && !filter[lb.ID] && !filter[lb.MemberID] {
				continue
			}
			var existing im.WireMember
			var found bool
			if !isSyntheticLocalBotMemberID(lb.ID, lb.MemberID) {
				if wm, ok := byID[lb.MemberID]; ok {
					existing, found = wm, true
				}
			}
			if !found {
				if wm, ok := byLocalID[lb.ID]; ok {
					existing, found = wm, true
				}
			}
			if !found {
				if wm, ok := byHandle[strings.ToLower(lb.Handle)]; ok && !claimedRemoteIDs[wm.ID] {
					metaLID := extractLocalBotIDFromMetadata(wm.Metadata)
					if metaLID == "" || metaLID == lb.ID {
						existing, found = wm, true
					}
				}
			}

			desiredName := firstNonEmpty(lb.DisplayName, lb.Handle, lb.ID)
			desiredVis := r.getLocalBotDMVisibility(ctx, lb.ID)
			metaMap := map[string]any{
				"local_bot_id":            lb.ID,
				"dm_visibility":           string(desiredVis),
				"allow_external_channels": true,
			}
			if snap.deviceID != "" {
				metaMap["host_machine_id"] = snap.deviceID
			}
			metaJSON, _ := json.Marshal(metaMap)
			var hostLabel *string
			if snap.deviceLabel != "" {
				hl := snap.deviceLabel
				hostLabel = &hl
			}

			if found {
				claimedRemoteIDs[existing.ID] = true
				lb.MemberID = existing.ID
				if existing.Handle != "" {
					lb.Handle = existing.Handle
				}
				if !r.registerRemoteLocalBot(snap.enrollmentID, lb) {
					return r.buildBotsResponse(ctx, false)
				}
				if snap.state != nil && snap.deviceID != "" {
					_ = snap.state.SetBotRemoteMapping(ctx, snap.deviceID, botRemoteMapping{
						LocalBotID:     lb.ID,
						RemoteMemberID: existing.ID,
						Handle:         lb.Handle,
						DisplayName:    desiredName,
					})
				}
				// Propagate display name, host label, or configured dm_visibility updates to Gian-IM.
				existingHost := ""
				if existing.HostLabel != nil {
					existingHost = strings.TrimSpace(*existing.HostLabel)
				}
				needUpdate := strings.TrimSpace(existing.DisplayName) != desiredName ||
					(snap.deviceLabel != "" && existingHost != snap.deviceLabel) ||
					extractLocalBotIDFromMetadata(existing.Metadata) != lb.ID ||
					extractDMVisibilityFromMetadata(existing.Metadata) != string(desiredVis)
				if needUpdate {
					dn := desiredName
					if updated, uErr := snap.companyClient.UpdateBot(ctx, existing.ID, im.WireUpdateBotRequest{
						DisplayName: &dn,
						HostLabel:   hostLabel,
						Metadata:    metaJSON,
					}); uErr != nil {
						if isRemoteAuthFailure(uErr) {
							r.tripAuthFailure(uErr)
							return r.buildBotsResponse(ctx, false)
						}
						if firstErr == nil {
							firstErr = uErr
						}
						if r.logger != nil {
							r.logger.Debug("imv2 remote bot update failed", "bot_id", lb.ID, "remote_member_id", existing.ID, "error", sanitizeErr(uErr))
						}
					} else if updated.ID != "" {
						existing = updated
					}
				}
				r.mu.Lock()
				if r.mode == ModeRemote && (snap.enrollmentID == "" || r.enrollmentID == snap.enrollmentID) {
					r.remoteMembers[existing.ID] = wireMemberToRemoteInfo(existing)
				}
				r.mu.Unlock()
				continue
			}

			handle := firstNonEmpty(lb.Handle, im.SanitizeBotHandle(lb.DisplayName, lb.ID))
			idempKey := "v2-bot-" + snap.deviceID + "-" + lb.ID
			onboarded, _, err := snap.companyClient.OnboardBot(ctx, im.WireOnboardBotRequest{
				Handle:      handle,
				DisplayName: desiredName,
				HostLabel:   hostLabel,
				Metadata:    metaJSON,
			}, idempKey)
			if err != nil {
				if isRemoteAuthFailure(err) {
					r.tripAuthFailure(err)
					return r.buildBotsResponse(ctx, false)
				}
				// Retry once with a deterministic unique handle if the handle collided globally.
				if se, ok := im.AsServerError(err); ok && (se.Status == http.StatusConflict || se.Status == http.StatusBadRequest) {
					altHandle := disambiguateBotHandle(handle, lb.ID, snap.deviceID)
					if altHandle != handle {
						onboarded, _, err = snap.companyClient.OnboardBot(ctx, im.WireOnboardBotRequest{
							Handle:      altHandle,
							DisplayName: desiredName,
							HostLabel:   hostLabel,
							Metadata:    metaJSON,
						}, idempKey+"-"+altHandle)
					}
				}
			}
			if err == nil && onboarded.ID != "" {
				claimedRemoteIDs[onboarded.ID] = true
				lb.MemberID = onboarded.ID
				if onboarded.Handle != "" {
					lb.Handle = onboarded.Handle
				}
				if !r.registerRemoteLocalBot(snap.enrollmentID, lb) {
					return r.buildBotsResponse(ctx, false)
				}
				r.mu.Lock()
				if r.mode == ModeRemote && (snap.enrollmentID == "" || r.enrollmentID == snap.enrollmentID) {
					r.remoteMembers[onboarded.ID] = wireMemberToRemoteInfo(onboarded)
				}
				r.mu.Unlock()
				if snap.state != nil && snap.deviceID != "" {
					_ = snap.state.SetBotRemoteMapping(ctx, snap.deviceID, botRemoteMapping{
						LocalBotID:     lb.ID,
						RemoteMemberID: onboarded.ID,
						Handle:         lb.Handle,
						DisplayName:    desiredName,
					})
				}
			} else if err != nil {
				if isRemoteAuthFailure(err) {
					r.tripAuthFailure(err)
					return r.buildBotsResponse(ctx, false)
				}
				if firstErr == nil {
					firstErr = err
				}
				if r.logger != nil {
					r.logger.Warn("imv2 remote bot onboard failed", "bot_id", lb.ID, "handle", handle, "error", sanitizeErr(err))
				}
			}
		}

		// When doing a full reconcile with a PA engine present, offboard any previously
		// published local bots that have since been deleted locally.
		if len(filter) == 0 && r.paEngine != nil {
			for lid, wm := range byLocalID {
				if !activeLocalIDs[lid] {
					if _, oErr := snap.companyClient.OffboardBot(ctx, wm.ID); oErr != nil {
						if isRemoteAuthFailure(oErr) {
							r.tripAuthFailure(oErr)
							return r.buildBotsResponse(ctx, false)
						}
						if firstErr == nil {
							firstErr = oErr
						}
						if r.logger != nil {
							r.logger.Warn("imv2 stale remote bot offboard failed", "bot_id", lid, "remote_member_id", wm.ID, "error", sanitizeErr(oErr))
						}
					}
					if snap.state != nil && snap.deviceID != "" {
						_ = snap.state.DeleteBotRemoteMapping(ctx, snap.deviceID, lid)
					}
				}
			}
		}
		if firstErr == nil {
			r.recordBotReconcileSuccess()
		} else {
			r.recordBotReconcileFailure(firstErr)
		}
	}
	r.emitChanged("bots", "")
	return r.buildBotsResponse(ctx, false)
}

func (r *Runtime) handlePublishBots(w http.ResponseWriter, req *http.Request) {
	var body struct {
		LocalBotIDs []string `json:"local_bot_ids"`
		Confirmed   bool     `json:"confirmed"`
	}
	if err := decodeStrictJSON(req, defaultBodyCapBytes, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	writeJSON(w, http.StatusOK, r.publishOrReconcileBots(req.Context(), body.LocalBotIDs))
}

func (r *Runtime) handleReconcileBots(w http.ResponseWriter, req *http.Request) {
	var body struct {
		LocalBotIDs []string `json:"local_bot_ids"`
	}
	if err := decodeStrictJSON(req, defaultBodyCapBytes, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	writeJSON(w, http.StatusOK, r.publishOrReconcileBots(req.Context(), body.LocalBotIDs))
}

func (r *Runtime) buildBotDMPolicyResponse(ctx context.Context, botID string) map[string]any {
	localID, memberID := r.resolveLocalBotID(botID)
	snap := r.snapshot()
	vis := r.getLocalBotDMVisibility(ctx, localID)
	policyObj := im.BotDMPolicy{
		BotMemberID:       memberID,
		Visibility:        vis,
		AllowedMachineIDs: []string{},
		HostMachineID:     snap.localHostID,
		UpdatedAt:         im.FormatTimestamp(time.Now()),
	}
	return map[string]any{
		"policy":              policyObj,
		"bot_member_id":       memberID,
		"dm_visibility":       string(vis),
		"allowed_machine_ids": []string{},
		"host_machine_id":     snap.localHostID,
		"synced":              true,
		"enabled":             true,
	}
}

func (r *Runtime) handleGetBotDMPolicy(w http.ResponseWriter, req *http.Request) {
	botID := strings.TrimSpace(req.PathValue("id"))
	if botID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	writeJSON(w, http.StatusOK, r.buildBotDMPolicyResponse(req.Context(), botID))
}

func (r *Runtime) handlePutBotDMPolicy(w http.ResponseWriter, req *http.Request) {
	botID := strings.TrimSpace(req.PathValue("id"))
	if botID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	var body struct {
		Visibility        im.BotDMVisibility `json:"dm_visibility"`
		AllowedMachineIDs []string           `json:"allowed_machine_ids,omitempty"`
		HostMachineID     string             `json:"host_machine_id,omitempty"`
	}
	if err := decodeStrictJSON(req, defaultBodyCapBytes, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument), "message": "invalid request body"})
		return
	}
	vis := im.BotDMVisibility(strings.ToLower(strings.TrimSpace(string(body.Visibility))))
	if vis != im.BotDMVisibilityPrivate && vis != im.BotDMVisibilityPublic {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument), "message": "dm_visibility must be private or public"})
		return
	}
	if err := r.setLocalBotDMVisibility(req.Context(), botID, vis, body.AllowedMachineIDs, body.HostMachineID); err != nil {
		writeSDKError(w, err)
		return
	}
	localID, _ := r.resolveLocalBotID(botID)
	if r.Mode() == ModeRemote && localID != "" {
		r.publishOrReconcileBots(req.Context(), []string{localID})
	} else {
		r.emitChanged("bots", "")
	}
	r.emitChanged("member", "")
	writeJSON(w, http.StatusOK, r.buildBotDMPolicyResponse(req.Context(), botID))
}

func (r *Runtime) handleBotDMSync(w http.ResponseWriter, req *http.Request) {
	botID := strings.TrimSpace(req.PathValue("id"))
	if botID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	writeJSON(w, http.StatusOK, r.buildBotDMPolicyResponse(req.Context(), botID))
}

func (r *Runtime) handleListDirectoryMembers(w http.ResponseWriter, req *http.Request) {
	members := r.allDirectoryMembers(req.Context())
	if req.URL.Query().Get("include_slack") == "true" {
		r.mu.RLock()
		for _, p := range r.slackMembers {
			members = append(members, im.Member{ID: p.ID, Kind: p.Kind, Status: im.MemberStatusActive, DisplayName: p.DisplayName, Handle: p.Handle, Metadata: p.Metadata})
		}
		r.mu.RUnlock()
	}
	writeJSON(w, http.StatusOK, im.MembersResponse{Members: members})
}

// --- Conversation, Channel Discovery & DM Handlers ---

func (r *Runtime) handleListConversations(w http.ResponseWriter, req *http.Request) {
	kindFilter := strings.TrimSpace(req.URL.Query().Get("kind"))
	if kindFilter != "" && kindFilter != string(contract.DM) && kindFilter != string(contract.Channel) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	limit := parseLimit(req, im.DefaultPageLimit)
	convs, err := r.warmDirectoryData(req.Context(), false, 0)
	if err != nil {
		writeSDKError(w, err)
		return
	}
	summaries := make([]im.ConversationSummary, 0, len(convs))
	for _, c := range convs {
		if kindFilter != "" && string(c.Kind) != kindFilter {
			continue
		}
		members, _ := r.cachedMembers(c.ID)
		summaries = append(summaries, im.ConversationSummary{
			Conversation: toIMConversation(c, members),
		})
	}
	hasMore := false
	if len(summaries) > limit {
		summaries = summaries[:limit]
		hasMore = true
	}
	writeJSON(w, http.StatusOK, im.ConversationsResponse{
		Conversations: summaries,
		Total:         len(summaries),
		HasMore:       hasMore,
		Capabilities:  im.DefaultCapabilities(),
	})
}

func (r *Runtime) handleCreateChannel(w http.ResponseWriter, req *http.Request) {
	var body struct {
		Kind         string   `json:"kind,omitempty"`
		Name         string   `json:"name"`
		Topic        string   `json:"topic,omitempty"`
		MemberIDs    []string `json:"member_ids,omitempty"`
		Discoverable *bool    `json:"discoverable,omitempty"`
		Scope        string   `json:"scope,omitempty"`
		LocalOnly    bool     `json:"local_only,omitempty"`
	}
	if err := decodeStrictJSON(req, defaultBodyCapBytes, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	if body.Kind != "" && body.Kind != string(contract.Channel) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	if strings.TrimSpace(body.Name) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	scope := strings.ToLower(strings.TrimSpace(body.Scope))
	if scope != "" && scope != "local" && scope != "shared" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument), "message": "scope must be local or shared"})
		return
	}
	discoverable := true
	if body.Discoverable != nil {
		discoverable = *body.Discoverable
	}
	if body.LocalOnly || scope == "local" || r.Mode() == ModeLocal {
		conv, members, err := r.CreateLocalChannel(req.Context(), body.Name, body.Topic, body.MemberIDs, discoverable)
		if err != nil {
			writeSDKError(w, err)
			return
		}
		writeJSON(w, http.StatusCreated, map[string]any{
			"conversation": toIMConversation(conv, members),
			"scope":        "local",
		})
		return
	}
	snap := r.snapshot()
	conv, err := snap.client.CreateConversation(req.Context(), contract.CreateConversationCmd{
		OpID:         uuid.NewString(),
		Actor:        snap.owner,
		CompanyID:    snap.companyID,
		Kind:         contract.Channel,
		Name:         strings.TrimSpace(body.Name),
		Topic:        body.Topic,
		Discoverable: discoverable,
	})
	if err != nil {
		writeSDKError(w, err)
		return
	}
	for _, mid := range body.MemberIDs {
		mid = strings.TrimSpace(mid)
		if mid == "" || mid == snap.owner.ID {
			continue
		}
		if err := snap.client.UpsertMember(req.Context(), contract.UpsertMemberCmd{
			OpID:           uuid.NewString(),
			Actor:          snap.owner,
			ConversationID: conv.ID,
			Member:         r.memberForID(mid),
		}); err != nil {
			writeSDKError(w, err)
			return
		}
	}
	r.markHostJoined(req.Context(), conv.ID)
	r.cacheConversation(conv)
	members, _ := r.RefreshMembers(req.Context(), conv.ID)
	r.emitChanged("conversations", conv.ID)
	writeJSON(w, http.StatusCreated, map[string]any{
		"conversation": toIMConversation(conv, members),
		"scope":        "shared",
	})
}

func (r *Runtime) handleGetConversation(w http.ResponseWriter, req *http.Request) {
	id := req.PathValue("id")
	snap := r.snapshot()
	var (
		conv    contract.Conversation
		convErr error
		members []contract.Member
		memErr  error
		cur     contract.ReadCursor
		curErr  error
	)
	var wg sync.WaitGroup
	wg.Add(3)
	go func() {
		defer wg.Done()
		callCtx, cancel := r.withWANTimeout(req.Context(), wanRequestTimeout)
		defer cancel()
		conv, convErr = snap.client.GetConversation(callCtx, id)
	}()
	go func() {
		defer wg.Done()
		callCtx, cancel := r.withWANTimeout(req.Context(), wanRequestTimeout)
		defer cancel()
		members, memErr = snap.client.ListMembers(callCtx, id)
	}()
	go func() {
		defer wg.Done()
		callCtx, cancel := r.withWANTimeout(req.Context(), wanRequestTimeout)
		defer cancel()
		cur, curErr = snap.client.GetReadCursor(callCtx, id, snap.owner.ID)
	}()
	wg.Wait()

	if convErr != nil {
		writeSDKError(w, convErr)
		return
	}
	r.cacheConversation(conv)
	if memErr != nil {
		if cached, ok := r.cachedMembers(id); ok {
			members = cached
		} else {
			writeSDKError(w, memErr)
			return
		}
	} else {
		r.cacheMembers(id, members)
	}
	r.ensureRemoteMembersForMembers(req.Context(), members)
	imMembers := make([]im.Member, 0, len(members))
	for _, m := range members {
		imMembers = append(imMembers, r.toIMMemberRich(m, snap.localHostID))
	}
	var cursors []im.ReadCursor
	if curErr == nil {
		r.cacheReadCursor(id, cur)
		cursors = append(cursors, im.ReadCursor{
			ConversationID: cur.ConversationID,
			MemberID:       cur.MemberID,
			UpdatedAt:      im.FormatTimestamp(time.Now()),
		})
	} else {
		if isContractNotFound(curErr) {
			r.cacheReadCursor(id, contract.ReadCursor{ConversationID: id, MemberID: snap.owner.ID})
		}
		cursors = []im.ReadCursor{}
	}
	writeJSON(w, http.StatusOK, im.ConversationDetails{
		Conversation: toIMConversation(conv, members),
		Members:      imMembers,
		ReadCursors:  cursors,
		Capabilities: im.DefaultCapabilities(),
	})
}

func (r *Runtime) handleUpdateConversation(w http.ResponseWriter, req *http.Request) {
	var body struct {
		Name         *string `json:"name,omitempty"`
		Topic        *string `json:"topic,omitempty"`
		Discoverable *bool   `json:"discoverable,omitempty"`
		Archived     *bool   `json:"archived,omitempty"`
	}
	if err := decodeStrictJSON(req, defaultBodyCapBytes, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	id := req.PathValue("id")
	snap := r.snapshot()
	conv, err := snap.client.GetConversation(req.Context(), id)
	if err != nil {
		writeSDKError(w, err)
		return
	}
	name, topic, discoverable, archived := conv.Name, conv.Topic, conv.Discoverable, conv.Archived
	if body.Name != nil {
		name = *body.Name
	}
	if body.Topic != nil {
		topic = *body.Topic
	}
	if body.Discoverable != nil {
		discoverable = *body.Discoverable
	}
	if body.Archived != nil {
		archived = *body.Archived
	}
	if err := snap.client.UpdateConversation(req.Context(), contract.UpdateConversationCmd{
		OpID:           uuid.NewString(),
		Actor:          snap.owner,
		ConversationID: id,
		Name:           name,
		Topic:          topic,
		Discoverable:   discoverable,
		Archived:       archived,
	}); err != nil {
		writeSDKError(w, err)
		return
	}
	updated, err := snap.client.GetConversation(req.Context(), id)
	if err != nil {
		writeSDKError(w, err)
		return
	}
	r.cacheConversation(updated)
	members, _ := snap.client.ListMembers(req.Context(), id)
	writeJSON(w, http.StatusOK, map[string]any{
		"conversation": toIMConversation(updated, members),
	})
}

func (r *Runtime) handleDeleteConversation(w http.ResponseWriter, req *http.Request) {
	id := req.PathValue("id")
	query, err := url.ParseQuery(req.URL.RawQuery)
	opt := query["archive_slack"]
	if err != nil || len(opt) > 1 || (len(opt) == 1 && opt[0] != "true" && opt[0] != "false") {
		writeJSON(w, 400, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	archive := query.Get("archive_slack") == "true"
	bridge := r.localSlackManagement(req.Context(), id)
	snap := r.snapshot()
	if err := snap.client.DeleteConversation(req.Context(), contract.DeleteConversationCmd{
		OpID:           uuid.NewString(),
		Actor:          snap.owner,
		ConversationID: id,
	}); err != nil {
		writeSDKError(w, err)
		return
	}
	r.unmarkHostJoined(req.Context(), id)
	r.deleteConvCache(id)
	result := map[string]any{"ok": true}
	code := ""
	if bridge != nil {
		code = bridge.ChannelDeleted(req.Context(), id, archive)
	} else if archive {
		code = "bridge_unavailable"
	}
	if archive {
		result["slackArchived"] = code == ""
	}
	if code != "" {
		result["slackWarning"] = code
	}
	writeJSON(w, http.StatusOK, result)
}

func (r *Runtime) handleArchiveConversation(w http.ResponseWriter, req *http.Request) {
	id := req.PathValue("id")
	snap := r.snapshot()
	conv, err := snap.client.GetConversation(req.Context(), id)
	if err != nil {
		writeSDKError(w, err)
		return
	}
	if err := snap.client.UpdateConversation(req.Context(), contract.UpdateConversationCmd{
		OpID:           uuid.NewString(),
		Actor:          snap.owner,
		ConversationID: id,
		Name:           conv.Name,
		Topic:          conv.Topic,
		Discoverable:   conv.Discoverable,
		Archived:       true,
	}); err != nil {
		writeSDKError(w, err)
		return
	}
	conv.Archived = true
	r.cacheConversation(conv)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (r *Runtime) handleJoinChannel(w http.ResponseWriter, req *http.Request) {
	id := req.PathValue("id")
	snap := r.snapshot()
	if err := snap.client.JoinConversation(req.Context(), contract.JoinConversationCmd{
		OpID:           uuid.NewString(),
		Actor:          snap.owner,
		ConversationID: id,
	}); err != nil {
		// If the Owner is already a member on Gian-IM (e.g. created this channel on
		// another Host, or the channel is invite-only), joining on THIS Host must
		// succeed idempotently as long as the conversation is non-archived and the
		// Owner is already a member.
		alreadyMember := false
		if convCheck, cErr := snap.client.GetConversation(req.Context(), id); cErr == nil && !convCheck.Archived {
			if existingMembers, mErr := snap.client.ListMembers(req.Context(), id); mErr == nil {
				alreadyMember = slices.ContainsFunc(existingMembers, func(m contract.Member) bool {
					return m.Actor.ID == snap.owner.ID
				})
			}
		}
		if !alreadyMember {
			writeSDKError(w, err)
			return
		}
	}
	r.markHostJoined(req.Context(), id)
	members, _ := r.RefreshMembers(req.Context(), id)
	conv, _ := snap.client.GetConversation(req.Context(), id)
	if conv.ID != "" {
		r.cacheConversation(conv)
	}
	r.emitChanged("conversations", id)
	result := map[string]any{"conversation": toIMConversation(conv, members)}
	r.syncSlackOwner(req.Context(), id, true, result)
	writeJSON(w, http.StatusOK, result)
}

func (r *Runtime) syncSlackOwner(ctx context.Context, id string, join bool, result map[string]any) {
	if bridge := r.localSlackManagement(ctx, id); bridge != nil {
		if code := bridge.OwnerMembership(ctx, id, join); code != "" {
			result["slackWarning"] = code
		}
	}
}

func (r *Runtime) handleLeaveChannel(w http.ResponseWriter, req *http.Request) {
	id := req.PathValue("id")
	snap := r.snapshot()
	r.unmarkHostJoined(req.Context(), id)

	conv, cErr := snap.client.GetConversation(req.Context(), id)
	if cErr != nil {
		r.mu.RLock()
		if cached, ok := r.convCache[id]; ok {
			conv = cached
			cErr = nil
		}
		r.mu.RUnlock()
	}
	// For DMs: only remove from this host's host_joined_conversations so cloud
	// history and membership remain intact and the DM can be re-joined anytime.
	// For Channels: leave on server only when no local bots depend on it and
	// the owner is not the immutable conversation Owner.
	if cErr == nil && conv.Kind == contract.Channel {
		members, mErr := snap.client.ListMembers(req.Context(), id)
		hasLocalBot := false
		ownerIsCreator := false
		if mErr == nil {
			for _, m := range members {
				if m.Actor.ID == snap.owner.ID && m.Role == contract.Owner {
					ownerIsCreator = true
				}
				if m.Actor.Kind == contract.Bot {
					if _, isLocal := r.lookupLocalBot(m.Actor.ID); isLocal {
						hasLocalBot = true
					}
				}
			}
		}
		if !hasLocalBot && !ownerIsCreator {
			if err := snap.client.RemoveMember(req.Context(), contract.RemoveMemberCmd{
				OpID:           uuid.NewString(),
				Actor:          snap.owner,
				ConversationID: id,
				MemberID:       snap.owner.ID,
			}); err != nil {
				var ce *contract.Error
				// Non-fatal if server disallows self-removal (e.g. non-admin participant or owner);
				// host_joined_conversations has already been updated for this host.
				if !errors.As(err, &ce) || (ce.Code != contract.Forbidden && ce.Code != contract.NotFound) {
					writeSDKError(w, err)
					return
				}
			}
		}
	}
	r.emitChanged("conversations", id)
	result := map[string]any{"ok": true}
	if cErr == nil && conv.Kind == contract.Channel {
		r.syncSlackOwner(req.Context(), id, false, result)
	}
	writeJSON(w, http.StatusOK, result)
}

func (r *Runtime) handleBackfillConversation(w http.ResponseWriter, req *http.Request) {
	id := req.PathValue("id")
	if _, err := r.RefreshMembers(req.Context(), id); err != nil {
		writeSDKError(w, err)
		return
	}
	msgs, err := r.Client().ListMessages(req.Context(), id, "")
	if err != nil {
		writeSDKError(w, err)
		return
	}
	r.cacheMessages(id, msgs)
	writeJSON(w, http.StatusOK, map[string]any{
		"fetched":  len(msgs),
		"has_more": false,
	})
}

func (r *Runtime) handleListMembers(w http.ResponseWriter, req *http.Request) {
	snap := r.snapshot()
	convID := req.PathValue("id")
	members, ok, fresh := r.cachedMembersFresh(convID)
	if ok {
		if !fresh {
			r.triggerMembersRefreshAsync(convID)
		}
	} else {
		callCtx, cancel := r.withWANTimeout(req.Context(), wanRequestTimeout)
		fetched, err := snap.client.ListMembers(callCtx, convID)
		cancel()
		if err != nil {
			writeSDKError(w, err)
			return
		}
		r.cacheMembers(convID, fetched)
		members = fetched
	}
	r.ensureRemoteMembersForMembers(req.Context(), members)
	out := make([]im.Member, 0, len(members))
	for _, m := range members {
		out = append(out, r.toIMMemberRich(m, snap.localHostID))
	}
	writeJSON(w, http.StatusOK, map[string]any{"members": out})
}

func (r *Runtime) handleAddMembers(w http.ResponseWriter, req *http.Request) {
	var body struct {
		MemberIDs []string `json:"member_ids"`
	}
	if err := decodeStrictJSON(req, defaultBodyCapBytes, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	id := req.PathValue("id")
	snap := r.snapshot()
	for _, mid := range body.MemberIDs {
		mid = strings.TrimSpace(mid)
		if mid == "" {
			continue
		}
		if err := snap.client.UpsertMember(req.Context(), contract.UpsertMemberCmd{
			OpID:           uuid.NewString(),
			Actor:          snap.owner,
			ConversationID: id,
			Member:         r.memberForID(mid),
		}); err != nil {
			writeSDKError(w, err)
			return
		}
	}
	members, _ := r.RefreshMembers(req.Context(), id)
	out := make([]im.Member, 0, len(members))
	for _, m := range members {
		out = append(out, r.toIMMemberRich(m, snap.localHostID))
	}
	writeJSON(w, http.StatusOK, map[string]any{"members": out})
}

func (r *Runtime) handleRemoveMember(w http.ResponseWriter, req *http.Request) {
	id := req.PathValue("id")
	memberID := req.PathValue("memberId")
	snap := r.snapshot()
	if memberID == "owner" {
		memberID = snap.owner.ID
	}
	isSelfLeave := memberID == snap.owner.ID
	if isSelfLeave {
		r.unmarkHostJoined(req.Context(), id)
	}
	if err := snap.client.RemoveMember(req.Context(), contract.RemoveMemberCmd{
		OpID:           uuid.NewString(),
		Actor:          snap.owner,
		ConversationID: id,
		MemberID:       memberID,
	}); err != nil {
		var ce *contract.Error
		if !(isSelfLeave && errors.As(err, &ce) && (ce.Code == contract.Forbidden || ce.Code == contract.NotFound)) {
			writeSDKError(w, err)
			return
		}
	}
	members, _ := r.RefreshMembers(req.Context(), id)
	if isSelfLeave {
		r.emitChanged("conversations", id)
	}
	out := make([]im.Member, 0, len(members))
	for _, m := range members {
		out = append(out, r.toIMMemberRich(m, snap.localHostID))
	}
	result := map[string]any{"members": out}
	if isSelfLeave {
		r.syncSlackOwner(req.Context(), id, false, result)
	}
	writeJSON(w, http.StatusOK, result)
}

func (r *Runtime) discoverChannels(ctx context.Context, query string) ([]im.ChannelSearchResult, error) {
	snap := r.snapshot()
	q := strings.TrimSpace(query)
	qLower := strings.ToLower(q)
	list, err := snap.client.ListDiscoverableChannels(ctx, snap.companyID, q)
	if err != nil {
		return nil, err
	}
	seen := make(map[string]bool, len(list))
	for _, c := range list {
		seen[c.ID] = true
	}
	// Also include any non-archived cloud channels the Owner is already a member of
	// (e.g. created on another Host) so the Owner can discover and join them here.
	cloudMemberSet := make(map[string]bool)
	if myConvs, lErr := snap.client.ListConversations(ctx, snap.companyID); lErr == nil {
		for _, c := range myConvs {
			cloudMemberSet[c.ID] = true
			if c.Kind != contract.Channel || c.Archived || seen[c.ID] {
				continue
			}
			if qLower != "" {
				hay := strings.ToLower(c.Name + " " + c.Topic + " " + c.ID)
				if !strings.Contains(hay, qLower) {
					continue
				}
			}
			seen[c.ID] = true
			list = append(list, c)
		}
	}
	hostJoined := r.hostJoinedSet()
	out := make([]im.ChannelSearchResult, 0, len(list))
	for _, c := range list {
		if c.Archived {
			continue
		}
		var members []contract.Member
		if hostJoined[c.ID] || cloudMemberSet[c.ID] {
			members, _ = snap.client.ListMembers(ctx, c.ID)
		}
		out = append(out, im.ChannelSearchResult{
			Conversation: toIMConversation(c, members),
			Joined:       hostJoined[c.ID],
			MemberCount:  len(members),
		})
	}
	return out, nil
}

func (r *Runtime) handleBrowseChannels(w http.ResponseWriter, req *http.Request) {
	list, err := r.discoverChannels(req.Context(), "")
	if err != nil {
		writeSDKError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"channels": list})
}

func (r *Runtime) handleSearchChannels(w http.ResponseWriter, req *http.Request) {
	list, err := r.discoverChannels(req.Context(), req.URL.Query().Get("q"))
	if err != nil {
		writeSDKError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"channels": list})
}

func (r *Runtime) searchDMCandidates(ctx context.Context, query string) ([]im.DMSearchCandidate, error) {
	snap := r.snapshot()
	qLower := strings.ToLower(strings.TrimSpace(query))
	// Sync compact remote bot directory and load warm DM membership concurrently
	// so search never serializes slow WAN calls.
	var (
		members []im.Member
		convs   []contract.Conversation
		convErr error
	)
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		members = r.allDirectoryMembers(ctx)
	}()
	go func() {
		defer wg.Done()
		convs, convErr = r.warmDirectoryData(ctx, false, 0)
	}()
	wg.Wait()

	dmByPeer := make(map[string]string)
	if convErr == nil {
		for _, c := range convs {
			if c.Kind != contract.DM || c.Archived {
				continue
			}
			convMembers, ok := r.cachedMembers(c.ID)
			if !ok {
				continue
			}
			for _, m := range convMembers {
				if m.Actor.ID != snap.owner.ID {
					dmByPeer[m.Actor.ID] = c.ID
				}
			}
		}
	}
	connected := snap.mode == ModeLocal || snap.connState == im.ConnConnected
	out := make([]im.DMSearchCandidate, 0, len(members))
	for _, m := range members {
		if m.ID == snap.owner.ID {
			continue
		}
		cid := dmByPeer[m.ID]
		active := m.Status == "" || m.Status == im.MemberStatusActive
		if !active && cid == "" {
			continue
		}
		if qLower != "" {
			host := ""
			if m.HostLabel != nil {
				host = *m.HostLabel
			}
			haystack := strings.ToLower(m.ID + " " + m.Handle + " " + m.DisplayName + " " + m.LocalBotID + " " + host)
			if !strings.Contains(haystack, qLower) {
				continue
			}
		}
		canDM, _ := r.canDMMember(ctx, m)
		out = append(out, im.DMSearchCandidate{
			Member:         m,
			ConversationID: cid,
			Joined:         cid != "",
			CanDM:          canDM,
			Connected:      m.IsLocal || connected,
		})
	}
	return out, nil
}

func (r *Runtime) handleSearchDMs(w http.ResponseWriter, req *http.Request) {
	list, err := r.searchDMCandidates(req.Context(), req.URL.Query().Get("q"))
	if err != nil {
		writeSDKError(w, err)
		return
	}
	items := make([]map[string]any, 0, len(list))
	for _, d := range list {
		m := d.Member
		_, vis := r.canDMMember(req.Context(), m)
		item := map[string]any{
			"memberId":               m.ID,
			"localBotId":             m.LocalBotID,
			"displayName":            m.DisplayName,
			"handle":                 m.Handle,
			"kind":                   m.Kind,
			"isLocal":                m.IsLocal,
			"hostLabel":              m.HostLabel,
			"connected":              d.Connected,
			"can_dm":                 d.CanDM,
			"existingConversationId": d.ConversationID,
		}
		if vis != "" {
			item["dm_visibility"] = vis
		}
		items = append(items, item)
	}
	writeJSON(w, http.StatusOK, map[string]any{"dms": list, "items": items})
}

func (r *Runtime) handleSearchConversations(w http.ResponseWriter, req *http.Request) {
	q := strings.TrimSpace(req.URL.Query().Get("q"))
	kind := strings.TrimSpace(req.URL.Query().Get("kind"))
	resp := im.ConversationSearchResponse{
		Channels: []im.ChannelSearchResult{},
		DMs:      []im.DMSearchCandidate{},
	}
	if kind == "" || kind == string(contract.Channel) {
		chans, err := r.discoverChannels(req.Context(), q)
		if err != nil {
			writeSDKError(w, err)
			return
		}
		resp.Channels = chans
	}
	if kind == "" || kind == string(contract.DM) {
		dms, err := r.searchDMCandidates(req.Context(), q)
		if err != nil {
			writeSDKError(w, err)
			return
		}
		resp.DMs = dms
	}
	writeJSON(w, http.StatusOK, resp)
}

func (r *Runtime) handleOpenDM(w http.ResponseWriter, req *http.Request) {
	var body struct {
		Peer      string `json:"peer_member_id,omitempty"`
		Bot       string `json:"bot_id,omitempty"`
		MemberID  string `json:"member_id,omitempty"`
		Handle    string `json:"handle,omitempty"`
		ConvID    string `json:"conversation_id,omitempty"`
		Scope     string `json:"scope,omitempty"`
		LocalOnly bool   `json:"local_only,omitempty"`
	}
	if err := decodeStrictJSON(req, defaultBodyCapBytes, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	scope := strings.ToLower(strings.TrimSpace(body.Scope))
	if scope != "" && scope != "local" && scope != "shared" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument), "message": "scope must be local or shared"})
		return
	}
	if body.ConvID != "" {
		isLocal := r.isLocalConversation(req.Context(), body.ConvID)
		if !isLocal && r.Mode() == ModeRemote && r.isAuthBlocked() {
			writeSDKError(w, r.authBlockedError())
			return
		}
		conv, err := r.Client().GetConversation(req.Context(), body.ConvID)
		if err != nil {
			if !isLocal && r.Mode() == ModeRemote && isRemoteAuthFailure(err) {
				r.tripAuthFailure(err)
				writeSDKError(w, r.authBlockedError())
				return
			}
			writeSDKError(w, err)
			return
		}
		members, _ := r.RefreshMembers(req.Context(), conv.ID)
		if !isLocal && conv.Kind == contract.DM {
			snap := r.snapshot()
			for _, m := range members {
				if m.Actor.ID != snap.owner.ID && m.Actor.Kind == contract.Bot {
					if dmErr := r.checkRemoteBotDMAllowed(req.Context(), m.Actor.ID); dmErr != nil {
						writeSDKError(w, dmErr)
						return
					}
				}
			}
		}
		r.markHostJoined(req.Context(), conv.ID)
		r.cacheConversation(conv)
		r.emitChanged("conversations", conv.ID)
		imConv := toIMConversation(conv, members)
		respScope := "shared"
		if isLocal {
			respScope = "local"
		}
		writeJSON(w, http.StatusOK, map[string]any{"conversation": imConv, "id": imConv.ID, "channelId": imConv.ID, "scope": respScope})
		return
	}
	if body.LocalOnly || scope == "local" {
		target := firstNonEmpty(body.Bot, body.Peer, body.MemberID, body.Handle)
		conv, members, err := r.OpenLocalDM(req.Context(), target)
		if err != nil {
			writeSDKError(w, err)
			return
		}
		imConv := toIMConversation(conv, members)
		writeJSON(w, http.StatusOK, map[string]any{"conversation": imConv, "id": imConv.ID, "channelId": imConv.ID, "scope": "local"})
		return
	}
	if r.Mode() == ModeRemote && r.isAuthBlocked() {
		writeSDKError(w, r.authBlockedError())
		return
	}
	target := firstNonEmpty(body.Peer, body.MemberID, body.Handle)
	if body.Bot != "" {
		if lb, ok := r.lookupLocalBot(body.Bot); ok {
			target = r.EnsureLocalBotPublished(req.Context(), lb.ID)
		} else if strings.HasPrefix(body.Bot, "bot_") {
			target = body.Bot
		} else {
			target = "bot_" + body.Bot
		}
	}
	conv, members, err := r.openOrCreateDM(req.Context(), target, true)
	if err != nil {
		writeSDKError(w, err)
		return
	}
	imConv := toIMConversation(conv, members)
	respScope := "shared"
	if r.isLocalConversation(req.Context(), conv.ID) {
		respScope = "local"
	}
	writeJSON(w, http.StatusOK, map[string]any{"conversation": imConv, "id": imConv.ID, "channelId": imConv.ID, "scope": respScope})
}

// --- Message, Search, Thread, Reaction & Pin Handlers ---

func (r *Runtime) requestActor(req *http.Request) (contract.Actor, context.Context, error) {
	snap := r.snapshot()
	asBot := strings.TrimSpace(req.Header.Get(contract.HeaderAsBotID))
	if asBot == "" {
		return snap.owner, req.Context(), nil
	}
	bot, ok := r.lookupLocalBot(asBot)
	if !ok {
		return contract.Actor{}, nil, &contract.Error{Code: contract.Forbidden, Message: "unknown local bot"}
	}
	actor := contract.Actor{Kind: contract.Bot, ID: bot.MemberID, HostID: snap.localHostID}
	return actor, sdk.WithAsBot(req.Context(), actor.ID), nil
}

func (r *Runtime) handleListMessages(w http.ResponseWriter, req *http.Request) {
	id, limit := req.PathValue("id"), parseLimit(req, im.DefaultPageLimit)
	client := r.Client()
	var (
		msgs []contract.Message
		read bool
	)
	if history := r.historyOf(req.Context(), client, id); history != nil {
		part, err := history.first(req.Context(), historyScope{conv: id}, limit+1)
		msgs, read = part, err == nil
	}
	if !read {
		all, err := client.ListMessages(req.Context(), id, "")
		if err != nil {
			writeSDKError(w, err)
			return
		}
		r.cacheMessages(id, all)
		msgs = all
	}
	out, hasMore := paginateMessages(msgs, limit)
	writeJSON(w, http.StatusOK, map[string]any{
		"messages": out,
		"has_more": hasMore,
	})
}

func (r *Runtime) handleSearchMessages(w http.ResponseWriter, req *http.Request) {
	q := strings.TrimSpace(req.URL.Query().Get("q"))
	if q == "" {
		writeJSON(w, http.StatusOK, map[string]any{"items": []im.MessageSearchResult{}})
		return
	}
	convID := req.PathValue("id")
	snap := r.snapshot()
	found, err := snap.client.SearchMessages(req.Context(), snap.companyID, convID, []string{snap.owner.ID}, q, parseLimit(req, im.DefaultPageLimit))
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
			Sender:    r.displayNameForMember(m.Sender.ID),
			Timestamp: im.FormatTimestamp(m.CreatedAt),
			Snippet:   m.Body,
			RootID:    rootPtr,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (r *Runtime) handleGetThread(w http.ResponseWriter, req *http.Request) {
	rootID := req.PathValue("rootId")
	msgs, err := r.Client().ListMessages(req.Context(), req.PathValue("id"), rootID)
	if err != nil {
		writeSDKError(w, err)
		return
	}
	out, hasMore := paginateMessages(msgs, parseLimit(req, im.DefaultPageLimit))
	writeJSON(w, http.StatusOK, map[string]any{
		"root_id":  rootID,
		"messages": out,
		"has_more": hasMore,
	})
}

func (r *Runtime) handleSendMessage(w http.ResponseWriter, req *http.Request) {
	var body struct {
		Body              string                   `json:"body"`
		RootID            *string                  `json:"root_id,omitempty"`
		Mentions          []string                 `json:"mentions,omitempty"`
		MentionedBotIDs   []string                 `json:"mentioned_bot_ids,omitempty"`
		Attachments       []contract.AttachmentRef `json:"attachments,omitempty"`
		AlsoSendToChannel bool                     `json:"also_send_to_channel,omitempty"`
		AlsoSend          bool                     `json:"also_send,omitempty"`
		ClientMsgID       string                   `json:"client_msg_id,omitempty"`
	}
	if err := decodeStrictJSON(req, messageBodyCapBytes, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	clientMsgID := strings.TrimSpace(body.ClientMsgID)
	if clientMsgID == "" {
		clientMsgID = uuid.NewString()
	}
	var rootID string
	if body.RootID != nil {
		rootID = strings.TrimSpace(*body.RootID)
	}
	actor, callCtx, err := r.requestActor(req)
	if err != nil {
		writeSDKError(w, err)
		return
	}
	snap := r.snapshot()
	msg, err := snap.client.SendMessage(callCtx, contract.SendMessageCmd{
		ClientMsgID:    clientMsgID,
		Actor:          actor,
		ConversationID: req.PathValue("id"),
		Body:           body.Body,
		RootID:         rootID,
		AlsoSend:       body.AlsoSendToChannel || body.AlsoSend,
		Mentions:       r.buildMentions(append(body.Mentions, body.MentionedBotIDs...)),
		Attachments:    body.Attachments,
	})
	if err != nil {
		writeSDKError(w, err)
		return
	}
	if !msg.Pending {
		r.upsertCachedMessage(msg)
	}
	delivery := im.DeliverySent
	if msg.Pending {
		delivery = im.DeliveryPending
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"message":  toWireMessage(msg),
		"delivery": delivery,
	})
}

func (r *Runtime) handleEditMessage(w http.ResponseWriter, req *http.Request) {
	var body struct {
		Body string `json:"body"`
	}
	if err := decodeStrictJSON(req, messageBodyCapBytes, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	convID := req.PathValue("id")
	msgID := req.PathValue("messageId")
	actor, callCtx, err := r.requestActor(req)
	if err != nil {
		writeSDKError(w, err)
		return
	}
	snap := r.snapshot()
	if err := snap.client.EditMessage(callCtx, contract.EditMessageCmd{
		OpID:           uuid.NewString(),
		Actor:          actor,
		ConversationID: convID,
		MessageID:      msgID,
		Body:           body.Body,
	}); err != nil {
		writeSDKError(w, err)
		return
	}
	msg, err := snap.client.GetMessage(callCtx, convID, msgID)
	if err != nil {
		writeSDKError(w, err)
		return
	}
	r.broadcast("im:message_updated", im.WSMessageUpdatedEvent{
		Type:           "im:message_updated",
		ConversationID: convID,
		Message:        toIMMessage(msg),
	})
	r.emitChanged("message", convID)
	writeJSON(w, http.StatusOK, map[string]any{"message": toWireMessage(msg)})
}

func (r *Runtime) handleDeleteMessage(w http.ResponseWriter, req *http.Request) {
	convID := req.PathValue("id")
	msgID := req.PathValue("messageId")
	actor, callCtx, err := r.requestActor(req)
	if err != nil {
		writeSDKError(w, err)
		return
	}
	snap := r.snapshot()
	if err := snap.client.DeleteMessage(callCtx, contract.DeleteMessageCmd{
		OpID:           uuid.NewString(),
		Actor:          actor,
		ConversationID: convID,
		MessageID:      msgID,
	}); err != nil {
		writeSDKError(w, err)
		return
	}
	msg, err := snap.client.GetMessage(callCtx, convID, msgID)
	if err != nil {
		writeSDKError(w, err)
		return
	}
	r.broadcast("im:message_updated", im.WSMessageUpdatedEvent{
		Type:           "im:message_updated",
		ConversationID: convID,
		Message:        toIMMessage(msg),
	})
	r.emitChanged("message", convID)
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true, "message": toWireMessage(msg)})
}

func (r *Runtime) handleGetReactions(w http.ResponseWriter, req *http.Request) {
	msg, err := r.Client().GetMessage(req.Context(), req.PathValue("id"), req.PathValue("messageId"))
	if err != nil {
		writeSDKError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"reactions": toIMReactions(msg.Reactions)})
}

func (r *Runtime) handleToggleReaction(w http.ResponseWriter, req *http.Request) {
	var body struct {
		Emoji string `json:"emoji"`
		On    *bool  `json:"on"`
	}
	if err := decodeStrictJSON(req, defaultBodyCapBytes, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	if body.On == nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	actor, callCtx, err := r.requestActor(req)
	if err != nil {
		writeSDKError(w, err)
		return
	}
	list, err := r.setReactionAs(callCtx, actor, req.PathValue("id"), req.PathValue("messageId"), body.Emoji, *body.On)
	if err != nil {
		writeSDKError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"reactions": list})
}

func (r *Runtime) handleListPins(w http.ResponseWriter, req *http.Request) {
	pins, err := r.buildPins(req.Context(), req.PathValue("id"))
	if err != nil {
		writeSDKError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"pins": pins})
}

func (r *Runtime) handlePinMessage(w http.ResponseWriter, req *http.Request) {
	var body struct{}
	if err := decodeStrictJSON(req, defaultBodyCapBytes, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	convID := req.PathValue("id")
	snap := r.snapshot()
	if err := snap.client.SetPin(req.Context(), contract.SetPinCmd{
		OpID:           uuid.NewString(),
		Actor:          snap.owner,
		ConversationID: convID,
		MessageID:      req.PathValue("messageId"),
		Pinned:         true,
	}); err != nil {
		writeSDKError(w, err)
		return
	}
	pins, err := r.buildPins(req.Context(), convID)
	if err != nil {
		writeSDKError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"pins": pins})
}

func (r *Runtime) handleUnpinMessage(w http.ResponseWriter, req *http.Request) {
	convID := req.PathValue("id")
	snap := r.snapshot()
	if err := snap.client.SetPin(req.Context(), contract.SetPinCmd{
		OpID:           uuid.NewString(),
		Actor:          snap.owner,
		ConversationID: convID,
		MessageID:      req.PathValue("messageId"),
		Pinned:         false,
	}); err != nil {
		writeSDKError(w, err)
		return
	}
	pins, err := r.buildPins(req.Context(), convID)
	if err != nil {
		writeSDKError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"pins": pins})
}

// --- Read Cursors & Thread Follow Handlers ---

func (r *Runtime) handleGetReadCursor(w http.ResponseWriter, req *http.Request) {
	snap := r.snapshot()
	cur, err := snap.client.GetReadCursor(req.Context(), req.PathValue("id"), snap.owner.ID)
	if err != nil {
		writeSDKError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"read_cursor": cur})
}

func (r *Runtime) handleMarkRead(w http.ResponseWriter, req *http.Request) {
	var body struct {
		LastReadMessageID string `json:"last_read_message_id,omitempty"`
		Seq               int64  `json:"seq,omitempty"`
	}
	if err := decodeStrictJSON(req, defaultBodyCapBytes, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	convID := req.PathValue("id")
	seq, err := r.resolveSeq(req.Context(), convID, body.LastReadMessageID, body.Seq)
	if err != nil {
		writeSDKError(w, err)
		return
	}
	snap := r.snapshot()
	if err := snap.client.MarkRead(req.Context(), contract.MarkReadCmd{
		OpID:           uuid.NewString(),
		Actor:          snap.owner,
		ConversationID: convID,
		Seq:            seq,
	}); err != nil {
		writeSDKError(w, err)
		return
	}
	effective := r.cacheReadCursor(convID, contract.ReadCursor{
		ConversationID: convID,
		MemberID:       snap.owner.ID,
		Seq:            seq,
	})
	r.emitChanged("read", convID)
	now := im.FormatTimestamp(time.Now())
	var lastID *string
	if body.LastReadMessageID != "" && effective == seq {
		id := body.LastReadMessageID
		lastID = &id
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"read_cursor": map[string]any{
			"conversation_id":      convID,
			"member_id":            snap.owner.ID,
			"last_read_message_id": lastID,
			"seq":                  effective,
			"updated_at":           now,
		},
	})
}

func (r *Runtime) handleGetThreadReadCursor(w http.ResponseWriter, req *http.Request) {
	snap := r.snapshot()
	cur, err := snap.client.GetThreadReadCursor(req.Context(), req.PathValue("id"), snap.owner.ID, req.PathValue("rootId"))
	if err != nil {
		writeSDKError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"read_cursor": cur})
}

func (r *Runtime) handleMarkThreadRead(w http.ResponseWriter, req *http.Request) {
	var body struct {
		LastReadMessageID string `json:"last_read_message_id,omitempty"`
		Seq               int64  `json:"seq,omitempty"`
	}
	if err := decodeStrictJSON(req, defaultBodyCapBytes, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	convID := req.PathValue("id")
	rootID := req.PathValue("rootId")
	seq, err := r.resolveSeq(req.Context(), convID, body.LastReadMessageID, body.Seq)
	if err != nil {
		writeSDKError(w, err)
		return
	}
	snap := r.snapshot()
	if err := snap.client.MarkThreadRead(req.Context(), contract.MarkThreadReadCmd{
		OpID:           uuid.NewString(),
		Actor:          snap.owner,
		ConversationID: convID,
		RootID:         rootID,
		Seq:            seq,
	}); err != nil {
		writeSDKError(w, err)
		return
	}
	seq = r.cacheThreadReadCursor(convID, rootID, contract.ThreadReadCursor{
		ConversationID: convID,
		MemberID:       snap.owner.ID,
		RootID:         rootID,
		Seq:            seq,
	})
	r.emitChanged("message", convID)
	writeJSON(w, http.StatusOK, map[string]any{
		"read_cursor": contract.ThreadReadCursor{
			ConversationID: convID,
			MemberID:       snap.owner.ID,
			RootID:         rootID,
			Seq:            seq,
		},
	})
}

func (r *Runtime) handleMarkAllThreadsRead(w http.ResponseWriter, req *http.Request) {
	var body struct {
		Seq int64 `json:"seq,omitempty"`
	}
	if err := decodeStrictJSON(req, defaultBodyCapBytes, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	convID := req.PathValue("id")
	snap := r.snapshot()
	seq := body.Seq
	if seq == 0 {
		latest, err := snap.client.LatestSeq(req.Context(), snap.companyID)
		if err != nil {
			writeSDKError(w, err)
			return
		}
		seq = latest
	}
	if err := snap.client.MarkAllThreadsRead(req.Context(), contract.MarkAllThreadsReadCmd{
		OpID:           uuid.NewString(),
		Actor:          snap.owner,
		ConversationID: convID,
		Seq:            seq,
	}); err != nil {
		writeSDKError(w, err)
		return
	}
	r.advanceAllCachedThreadReadCursors(convID, seq)
	r.emitChanged("message", convID)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "seq": seq})
}

// handleSetNotificationLevel stores which messages of a conversation notify the owner: "all",
// "mentions", "none", or null for what the settings say.
func (r *Runtime) handleSetNotificationLevel(w http.ResponseWriter, req *http.Request) {
	var body struct {
		Level *string `json:"level"`
	}
	if err := decodeStrictJSON(req, defaultBodyCapBytes, &body); err != nil || body.Level != nil && !validLevel(*body.Level) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	level := ""
	if body.Level != nil {
		level = *body.Level
	}
	if err := r.SetNotificationLevel(req.Context(), req.PathValue("id"), level); err != nil {
		writeSDKError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"level": body.Level})
}

func (r *Runtime) handleListThreadFollows(w http.ResponseWriter, req *http.Request) {
	snap := r.snapshot()
	follows, err := snap.client.ListThreadFollows(req.Context(), req.PathValue("id"), snap.owner.ID)
	if err != nil {
		writeSDKError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"follows": follows})
}

func (r *Runtime) handleSetThreadFollow(w http.ResponseWriter, req *http.Request) {
	var body struct {
		Following *bool `json:"following"`
	}
	if err := decodeStrictJSON(req, defaultBodyCapBytes, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	if body.Following == nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	convID := req.PathValue("id")
	rootID := req.PathValue("rootId")
	snap := r.snapshot()
	if err := snap.client.SetThreadFollow(req.Context(), contract.SetThreadFollowCmd{
		OpID:           uuid.NewString(),
		Actor:          snap.owner,
		ConversationID: convID,
		RootID:         rootID,
		Following:      *body.Following,
	}); err != nil {
		writeSDKError(w, err)
		return
	}
	if snap.state != nil {
		_ = snap.state.SetThreadUnfollowed(req.Context(), convID, rootID, !*body.Following)
	}
	r.attention.forget(convID)
	r.emitChanged("message", convID)
	follows, err := snap.client.ListThreadFollows(req.Context(), convID, snap.owner.ID)
	if err != nil {
		writeSDKError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"follows": follows})
}

// --- Mentions, Home, Receipts & Working Bar Handlers ---

func (r *Runtime) handleSearchMentions(w http.ResponseWriter, req *http.Request) {
	qLower := strings.ToLower(strings.TrimSpace(req.URL.Query().Get("q")))
	convID := strings.TrimSpace(req.URL.Query().Get("conversation_id"))
	convMemberSet := make(map[string]bool)
	if convID != "" {
		if members, err := r.Client().ListMembers(req.Context(), convID); err == nil {
			for _, m := range members {
				convMemberSet[m.Actor.ID] = true
			}
		}
	}
	all := r.allDirectoryMembers(req.Context())
	if convID != "" && r.IsLocalConversation(convID) {
		r.mu.RLock()
		if r.slackChannels[convID] {
			for _, p := range r.slackMembers {
				if p.Kind == im.MemberKindBot && !convMemberSet[p.ID] {
					continue
				}
				all = append(all, im.Member{ID: p.ID, Kind: p.Kind, Status: im.MemberStatusActive, DisplayName: p.DisplayName, Handle: p.Handle, Metadata: p.Metadata})
			}
		}
		r.mu.RUnlock()
	}
	candidates := make([]im.MentionCandidate, 0, len(all))
	for _, m := range all {
		if qLower != "" {
			hay := strings.ToLower(m.Handle + " " + m.DisplayName + " " + m.ID + " " + m.LocalBotID)
			if !strings.Contains(hay, qLower) {
				continue
			}
		}
		candidates = append(candidates, im.MentionCandidate{
			Member:             m,
			ConversationMember: convMemberSet[m.ID],
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"candidates": candidates})
}

// stripMarkdownCode replaces fenced code blocks and inline code spans with
// spaces so plain-text @handle scanning does not trigger on code examples.
func stripMarkdownCode(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	n := len(s)
	i := 0
	for i < n {
		// Check for fenced code block at start of line (up to 3 leading spaces).
		if i == 0 || s[i-1] == '\n' {
			j := i
			for j < n && j-i < 3 && s[j] == ' ' {
				j++
			}
			if j < n && (s[j] == '`' || s[j] == '~') {
				fenceChar := s[j]
				k := j
				for k < n && s[k] == fenceChar {
					k++
				}
				fenceLen := k - j
				if fenceLen >= 3 {
					lineEnd := k
					hasBacktickInInfo := false
					for lineEnd < n && s[lineEnd] != '\n' {
						if fenceChar == '`' && s[lineEnd] == '`' {
							hasBacktickInInfo = true
						}
						lineEnd++
					}
					if !hasBacktickInInfo {
						pos := lineEnd
						if pos < n && s[pos] == '\n' {
							pos++
						}
						for pos < n {
							ls := pos
							for ls < n && ls-pos < 3 && s[ls] == ' ' {
								ls++
							}
							fc := ls
							for fc < n && s[fc] == fenceChar {
								fc++
							}
							end := fc
							if fc-ls >= fenceLen {
								for end < n && (s[end] == ' ' || s[end] == '\t' || s[end] == '\r') {
									end++
								}
								if end == n || s[end] == '\n' {
									if end < n && s[end] == '\n' {
										end++
									}
									pos = end
									break
								}
							}
							for pos < n && s[pos] != '\n' {
								pos++
							}
							if pos < n && s[pos] == '\n' {
								pos++
							}
						}
						b.WriteByte(' ')
						i = pos
						continue
					}
				}
			}
		}

		// Check for inline code span (`...` or ``...``).
		if s[i] == '`' {
			tickEnd := i
			for tickEnd < n && s[tickEnd] == '`' {
				tickEnd++
			}
			tickLen := tickEnd - i
			closePos := -1
			for scan := tickEnd; scan < n; {
				if s[scan] != '`' {
					scan++
					continue
				}
				runEnd := scan
				for runEnd < n && s[runEnd] == '`' {
					runEnd++
				}
				if runEnd-scan == tickLen {
					closePos = runEnd
					break
				}
				scan = runEnd
			}
			if closePos >= 0 {
				b.WriteByte(' ')
				i = closePos
				continue
			}
			b.WriteString(s[i:tickEnd])
			i = tickEnd
			continue
		}

		b.WriteByte(s[i])
		i++
	}
	return b.String()
}

func isMentionPrevBlocked(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_'
}

func isMentionNextBlocked(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-'
}

// hasPlainTextMention reports whether body contains an @handle mention outside
// fenced/inline markdown code spans with clean token boundaries.
func hasPlainTextMention(body, handle string) bool {
	h := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(handle), "@"))
	if h == "" || body == "" {
		return false
	}
	plain := strings.ToLower(stripMarkdownCode(body))
	needle := "@" + h
	offset := 0
	for offset < len(plain) {
		rel := strings.Index(plain[offset:], needle)
		if rel < 0 {
			return false
		}
		idx := offset + rel
		end := idx + len(needle)
		prevOK := idx == 0 || !isMentionPrevBlocked(plain[idx-1])
		nextOK := end == len(plain) || !isMentionNextBlocked(plain[end])
		if prevOK && nextOK {
			return true
		}
		offset = idx + 1
	}
	return false
}

func (r *Runtime) resolveOwnerReadSeq(ctx context.Context, snap runtimeSnapshot, convID string) int64 {
	if cur, ok := r.cachedReadCursor(convID); ok {
		return cur.Seq
	}
	callCtx, cancel := r.withWANTimeout(ctx, wanRequestTimeout)
	cur, err := snap.client.GetReadCursor(callCtx, convID, snap.owner.ID)
	cancel()
	if err == nil {
		r.cacheReadCursor(convID, cur)
		return cur.Seq
	}
	if isContractNotFound(err) {
		r.cacheReadCursor(convID, contract.ReadCursor{ConversationID: convID, MemberID: snap.owner.ID})
	}
	return 0
}

func (r *Runtime) resolveOwnerThreadReadSeq(ctx context.Context, snap runtimeSnapshot, convID, rootID string) int64 {
	if cur, ok := r.cachedThreadReadCursor(convID, rootID); ok {
		return cur.Seq
	}
	callCtx, cancel := r.withWANTimeout(ctx, wanRequestTimeout)
	cur, err := snap.client.GetThreadReadCursor(callCtx, convID, snap.owner.ID, rootID)
	cancel()
	if err == nil {
		r.cacheThreadReadCursor(convID, rootID, cur)
		return cur.Seq
	}
	if isContractNotFound(err) {
		r.cacheThreadReadCursor(convID, rootID, contract.ThreadReadCursor{
			ConversationID: convID,
			MemberID:       snap.owner.ID,
			RootID:         rootID,
		})
	}
	return 0
}

func (r *Runtime) buildHomeItems(ctx context.Context) ([]im.HomeItem, error) {
	snap := r.snapshot()
	doneMap := make(map[string]bool)
	if snap.state != nil {
		if persisted, err := snap.state.ListHomeDone(ctx); err == nil {
			doneMap = persisted
		}
	}
	r.mu.RLock()
	for k, v := range r.homeDoneMem {
		doneMap[k] = v
	}
	r.mu.RUnlock()

	items := make([]im.HomeItem, 0)
	seen := make(map[string]bool)
	hostJoined := r.hostJoinedSet()

	// 1. Pending asks targeting the owner (filtered to host-joined conversations when scoped).
	if asks, err := snap.client.ListPendingAsks(ctx, snap.companyID, "", []string{snap.owner.ID}); err == nil {
		for _, ask := range asks {
			if ask.ConversationID != "" && !hostJoined[ask.ConversationID] {
				continue
			}
			itemID := "ask-" + ask.ID
			if seen[itemID] {
				continue
			}
			seen[itemID] = true
			items = append(items, im.HomeItem{
				ID:             itemID,
				Kind:           im.HomeKindNeedsYou,
				ConversationID: ask.ConversationID,
				Message: im.Message{
					ID:             firstNonEmpty(ask.MessageID, ask.ID),
					ConversationID: ask.ConversationID,
					SenderMemberID: ask.SourceMemberID,
					Body:           ask.Prompt,
					CreatedAt:      im.FormatTimestamp(ask.CreatedAt),
				},
				Done: doneMap[itemID],
			})
		}
	}

	// 2. Recent owner mentions across host-joined conversations (warm cache + bounded parallel fan-out).
	if allConvs, err := r.ensureConversationsLoaded(ctx); err == nil {
		convs := r.filterHostJoined(allConvs)
		ownerHandle := snap.handle
		activeConv := make(map[string]bool, len(convs))
		for _, c := range convs {
			if !c.Archived {
				activeConv[c.ID] = true
			}
		}
		var mu sync.Mutex
		runBounded(ctx, len(convs), directoryFanoutConcurrency, func(workCtx context.Context, idx int) {
			c := convs[idx]
			if c.Archived {
				return
			}
			isMention := func(m contract.Message) bool {
				return slices.ContainsFunc(m.Mentions, func(a contract.Actor) bool { return a.ID == snap.owner.ID }) ||
					ownerHandle != "" && hasPlainTextMention(m.Body, ownerHandle)
			}
			var msgs []contract.Message
			loaded := false
			if history := r.historyOf(workCtx, snap.client, c.ID); history != nil {
				found, hErr := history.mentioning(workCtx, c.ID, snap.owner.ID+" @"+ownerHandle, isMention)
				msgs, loaded = found, hErr == nil
			}
			if !loaded {
				msgs, loaded = r.cachedMessagesIfLoaded(c.ID)
			}
			if !loaded {
				callCtx, cancel := r.withWANTimeout(workCtx, wanRequestTimeout)
				fetched, mErr := snap.client.ListMessages(callCtx, c.ID, "")
				cancel()
				if mErr != nil {
					return
				}
				r.cacheMessages(c.ID, fetched)
				msgs = fetched
			}
			var (
				mainReadLoaded bool
				mainReadSeq    int64
				threadReadSeqs map[string]int64
			)
			for _, m := range msgs {
				if m.Sender.ID == snap.owner.ID || m.DeletedAt != nil || !isMention(m) {
					continue
				}
				isRead := false
				if m.Seq > 0 {
					if isMainTimelineMessage(m) {
						if !mainReadLoaded {
							mainReadSeq = r.resolveOwnerReadSeq(workCtx, snap, c.ID)
							mainReadLoaded = true
						}
						if mainReadSeq >= m.Seq {
							isRead = true
						}
					}
					if !isRead && m.RootID != "" {
						if threadReadSeqs == nil {
							threadReadSeqs = make(map[string]int64)
						}
						tSeq, ok := threadReadSeqs[m.RootID]
						if !ok {
							tSeq = r.resolveOwnerThreadReadSeq(workCtx, snap, c.ID, m.RootID)
							threadReadSeqs[m.RootID] = tSeq
						}
						if tSeq >= m.Seq {
							isRead = true
						}
					}
				}
				itemID := "mention-" + m.ID
				done := doneMap[itemID] || isRead
				mu.Lock()
				if !seen[itemID] {
					seen[itemID] = true
					items = append(items, im.HomeItem{
						ID:             itemID,
						Kind:           im.HomeKindMention,
						ConversationID: c.ID,
						Message:        toIMMessage(m),
						Done:           done,
					})
				}
				mu.Unlock()
			}
		})

		// 3. Thread-only reply mentions (not returned by ListMessages(convID, "")).
		if ownerHandle != "" && len(activeConv) > 0 {
			callCtx, cancel := r.withWANTimeout(ctx, wanRequestTimeout)
			found, sErr := snap.client.SearchMessages(callCtx, snap.companyID, "", []string{snap.owner.ID}, "@"+ownerHandle, 100)
			cancel()
			if sErr == nil {
				threadReadSeqs := make(map[threadCursorKey]int64)
				for _, m := range found {
					if isMainTimelineMessage(m) || !activeConv[m.ConversationID] {
						continue
					}
					if m.Sender.ID == snap.owner.ID || m.DeletedAt != nil {
						continue
					}
					mentioned := slices.ContainsFunc(m.Mentions, func(a contract.Actor) bool { return a.ID == snap.owner.ID })
					if !mentioned && hasPlainTextMention(m.Body, ownerHandle) {
						mentioned = true
					}
					if !mentioned {
						continue
					}
					isRead := false
					if m.Seq > 0 && m.RootID != "" {
						key := threadCursorKey{convID: m.ConversationID, rootID: m.RootID}
						tSeq, ok := threadReadSeqs[key]
						if !ok {
							tSeq = r.resolveOwnerThreadReadSeq(ctx, snap, m.ConversationID, m.RootID)
							threadReadSeqs[key] = tSeq
						}
						if tSeq >= m.Seq {
							isRead = true
						}
					}
					itemID := "mention-" + m.ID
					if !seen[itemID] {
						seen[itemID] = true
						items = append(items, im.HomeItem{
							ID:             itemID,
							Kind:           im.HomeKindMention,
							ConversationID: m.ConversationID,
							Message:        toIMMessage(m),
							Done:           doneMap[itemID] || isRead,
						})
					}
				}
			}
		}
	}
	return items, nil
}

func (r *Runtime) handleListHome(w http.ResponseWriter, req *http.Request) {
	items, err := r.buildHomeItems(req.Context())
	if err != nil {
		writeSDKError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (r *Runtime) handleSetHomeDone(w http.ResponseWriter, req *http.Request) {
	var body struct {
		Done *bool `json:"done"`
	}
	if err := decodeStrictJSON(req, defaultBodyCapBytes, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	if body.Done == nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	itemID := req.PathValue("itemId")
	snap := r.snapshot()
	r.mu.Lock()
	if *body.Done {
		r.homeDoneMem[itemID] = true
	} else {
		delete(r.homeDoneMem, itemID)
	}
	r.mu.Unlock()
	if snap.state != nil {
		_ = snap.state.SetHomeDone(req.Context(), itemID, *body.Done)
	}
	items, err := r.buildHomeItems(req.Context())
	if err != nil {
		writeSDKError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (r *Runtime) handleListReceipts(w http.ResponseWriter, req *http.Request) {
	convID := req.PathValue("id")
	list := r.ListReceipts(convID)
	phases := make([]im.LocalPhase, 0, len(list))
	for _, rec := range list {
		if rec.Phase == nil || rec.Dispatch != nil {
			continue
		}
		botID := rec.BotMemberID
		if lb, ok := r.lookupLocalBot(rec.BotMemberID); ok {
			botID = lb.ID
		}
		phases = append(phases, im.LocalPhase{
			EntryID: rec.MessageID,
			BotID:   botID,
			Phase:   *rec.Phase,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"receipts": list,
		"items":    phases,
	})
}

func (r *Runtime) handleRetryReceipt(w http.ResponseWriter, req *http.Request) {
	var body struct{}
	if err := decodeStrictJSON(req, defaultBodyCapBytes, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	list, err := r.RetryReceipt(req.Context(), req.PathValue("id"), req.PathValue("messageId"), req.PathValue("botMemberId"))
	if err != nil {
		writeSDKError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"receipts": list})
}

func (r *Runtime) handleWorkingBar(w http.ResponseWriter, req *http.Request) {
	convID := strings.TrimSpace(req.URL.Query().Get("conversation_id"))
	items := r.ListWorkingBar(convID)
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

// --- Later, Drafts, Forward Handlers ---

func (r *Runtime) handleListLater(w http.ResponseWriter, req *http.Request) {
	items, err := r.listAllLater(req.Context(), strings.TrimSpace(req.URL.Query().Get("conversation_id")))
	if err != nil {
		writeSDKError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (r *Runtime) handleSetLater(w http.ResponseWriter, req *http.Request) {
	var body struct {
		ConversationID string `json:"conversation_id"`
		MessageID      string `json:"message_id"`
		Saved          *bool  `json:"saved"`
	}
	if err := decodeStrictJSON(req, defaultBodyCapBytes, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	if body.Saved == nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	snap := r.snapshot()
	if err := snap.client.SetSaved(req.Context(), contract.SetSavedCmd{
		OpID:           uuid.NewString(),
		Actor:          snap.owner,
		ConversationID: body.ConversationID,
		MessageID:      body.MessageID,
		Saved:          *body.Saved,
	}); err != nil {
		writeSDKError(w, err)
		return
	}
	items, err := r.listAllLater(req.Context(), "")
	if err != nil {
		writeSDKError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (r *Runtime) handleSetLaterDone(w http.ResponseWriter, req *http.Request) {
	var body struct {
		Done *bool `json:"done"`
	}
	if err := decodeStrictJSON(req, defaultBodyCapBytes, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	if body.Done == nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	rawID := req.PathValue("itemId")
	msgID := strings.TrimPrefix(rawID, "later-")
	snap := r.snapshot()

	// Locate conversation for this saved item.
	convID := ""
	if items, err := r.listAllLater(req.Context(), ""); err == nil {
		for _, it := range items {
			if it.ID == rawID || it.Message.ID == msgID {
				convID = it.ConversationID
				if it.Message.ID != "" {
					msgID = it.Message.ID
				}
				break
			}
		}
	}
	if convID == "" {
		found, err := r.findMessageConversation(req.Context(), msgID)
		if err != nil {
			writeSDKError(w, err)
			return
		}
		convID = found
	}
	if err := snap.client.SetSavedDone(req.Context(), contract.SetSavedDoneCmd{
		OpID:           uuid.NewString(),
		Actor:          snap.owner,
		ConversationID: convID,
		MessageID:      msgID,
		Done:           *body.Done,
	}); err != nil {
		writeSDKError(w, err)
		return
	}
	items, err := r.listAllLater(req.Context(), "")
	if err != nil {
		writeSDKError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (r *Runtime) handleListDrafts(w http.ResponseWriter, req *http.Request) {
	drafts, err := r.listAllDrafts(req.Context(), strings.TrimSpace(req.URL.Query().Get("conversation_id")))
	if err != nil {
		writeSDKError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"drafts": drafts})
}

func (r *Runtime) handleSaveDraft(w http.ResponseWriter, req *http.Request) {
	var body struct {
		im.DraftCondition
		ConversationID string  `json:"conversation_id"`
		RootID         *string `json:"root_id,omitempty"`
		Body           *string `json:"body"`
	}
	if err := decodeStrictJSON(req, messageBodyCapBytes, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	if body.Body == nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	var rootID string
	if body.RootID != nil {
		rootID = strings.TrimSpace(*body.RootID)
	}
	snap := r.snapshot()
	revision, err := r.saveDraft(req.Context(), snap, contract.SaveDraftCmd{
		OpID:           uuid.NewString(),
		Actor:          snap.owner,
		ConversationID: body.ConversationID,
		RootID:         rootID,
		Body:           *body.Body,
	}, body.DraftCondition)
	if conflict, ok := err.(*im.DraftConflict); ok {
		writeJSON(w, http.StatusConflict, conflict)
		return
	}
	if err != nil {
		writeSDKError(w, err)
		return
	}
	drafts, err := r.listAllDrafts(req.Context(), "")
	if err != nil {
		writeSDKError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"drafts": drafts, "revision": revision})
}

func (r *Runtime) handleForward(w http.ResponseWriter, req *http.Request) {
	var body struct {
		SourceConversationID      string   `json:"source_conversation_id"`
		MessageIDs                []string `json:"message_ids"`
		DestinationConversationID string   `json:"destination_conversation_id"`
		Note                      *string  `json:"note,omitempty"`
	}
	if err := decodeStrictJSON(req, messageBodyCapBytes, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	if len(body.MessageIDs) == 0 || body.SourceConversationID == "" || body.DestinationConversationID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": string(im.HostErrInvalidArgument)})
		return
	}
	snap := r.snapshot()
	var lines []string
	if body.Note != nil && strings.TrimSpace(*body.Note) != "" {
		lines = append(lines, strings.TrimSpace(*body.Note))
	}
	for _, mid := range body.MessageIDs {
		m, err := snap.client.GetMessage(req.Context(), body.SourceConversationID, mid)
		if err != nil {
			writeSDKError(w, err)
			return
		}
		lines = append(lines, fmt.Sprintf("> %s: %s", m.Sender.ID, m.Body))
	}
	sent, err := snap.client.SendMessage(req.Context(), contract.SendMessageCmd{
		ClientMsgID:    uuid.NewString(),
		Actor:          snap.owner,
		ConversationID: body.DestinationConversationID,
		Body:           strings.Join(lines, "\n"),
	})
	if err != nil {
		writeSDKError(w, err)
		return
	}
	if !sent.Pending {
		r.upsertCachedMessage(sent)
	}
	delivery := im.DeliverySent
	if sent.Pending {
		delivery = im.DeliveryPending
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"message":  toWireMessage(sent),
		"delivery": delivery,
	})
}

// --- Parsing & Encoding Helpers ---

func decodeStrictJSON(r *http.Request, maxBytes int64, dst any) error {
	ct := strings.TrimSpace(strings.Split(r.Header.Get("Content-Type"), ";")[0])
	if !strings.EqualFold(ct, "application/json") {
		return errors.New("Content-Type must be application/json")
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxBytes+1))
	if err != nil || int64(len(raw)) > maxBytes {
		return errors.New("invalid request body")
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return errors.New("JSON object required")
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return err
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		return errors.New("unexpected trailing JSON")
	}
	return nil
}

func parseLimit(r *http.Request, fallback int) int {
	raw := strings.TrimSpace(r.URL.Query().Get("limit"))
	if raw == "" {
		return fallback
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n < 1 || n > im.MaxPageLimit {
		return fallback
	}
	return n
}

func paginateMessages(msgs []contract.Message, limit int) ([]WireMessage, bool) {
	hasMore := false
	if len(msgs) > limit {
		msgs = msgs[:limit]
		hasMore = true
	}
	out := make([]WireMessage, 0, len(msgs))
	for _, m := range msgs {
		out = append(out, toWireMessage(m))
	}
	return out, hasMore
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeSDKError(w http.ResponseWriter, err error) {
	if isRemoteAuthFailure(err) {
		writeJSON(w, http.StatusUnauthorized, map[string]string{
			"code":    "UNAUTHENTICATED",
			"message": sanitizeErr(err),
		})
		return
	}
	var ce *contract.Error
	if !errors.As(err, &ce) {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{
			"code":    string(im.HostErrUnavailable),
			"message": sanitizeErr(err),
		})
		return
	}
	status := http.StatusServiceUnavailable
	code := string(im.HostErrUnavailable)
	switch ce.Code {
	case contract.Invalid:
		status, code = http.StatusBadRequest, string(im.HostErrInvalidArgument)
	case contract.Unauthenticated:
		status, code = http.StatusUnauthorized, "UNAUTHENTICATED"
	case contract.Forbidden:
		status, code = http.StatusForbidden, string(im.HostErrLocalOnly)
	case contract.NotFound:
		status, code = http.StatusNotFound, string(im.HostErrNotFound)
	case contract.Conflict:
		status, code = http.StatusConflict, string(im.HostErrBusy)
	case contract.OfflineUnsupported:
		status, code = http.StatusServiceUnavailable, "OFFLINE_UNSUPPORTED"
	case contract.Unavailable, contract.Network, contract.Internal:
		status, code = http.StatusServiceUnavailable, string(im.HostErrUnavailable)
	}
	writeJSON(w, status, map[string]string{
		"code":    code,
		"message": sanitizeSingleLine(ce.Message, 160),
	})
}
