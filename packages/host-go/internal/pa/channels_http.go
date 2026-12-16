package pa

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/google/uuid"
)

// buildLocalBotChannelPage projects a bot's local conversation entries into the
// strict @gian/shared ChannelPage v1 contract (bot-channel.ts channelPageSchema)
// so GET /api/pa/bots/{id}/channel ALWAYS returns 200 OK even when Cloud IM is
// unenrolled or no external channel driver is attached (QA Case #7).
func (e *Engine) buildLocalBotChannelPage(ctx context.Context, bot Bot, limit int) map[string]any {
	if limit <= 0 || limit > 100 {
		limit = 50
	}
	entries := e.dmEntries(ctx, bot, bot.Name, limit)
	items := make([]map[string]any, 0, len(entries))
	seq := 0
	for _, entry := range entries {
		seq++
		author := entry.author["kind"]
		text, createdAtMs := entry.text, entry.createdAt
		var receipt any
		if author == "owner" {
			receipt = "done"
		}
		items = append(items, map[string]any{
			"id":            entry.id,
			"seq":           seq,
			"revision":      seq,
			"createdAt":     createdAtMs,
			"kind":          "message",
			"destination":   map[string]any{"scope": "channel", "botId": bot.ID},
			"author":        author,
			"text":          text,
			"attachments":   []any{},
			"reactions":     []any{},
			"receiptDetail": nil,
			"receipt":       receipt,
			"summary": map[string]any{
				"replyCount":      0,
				"newCount":        0,
				"questionCount":   0,
				"participants":    []any{},
				"lastReplyAt":     nil,
				"questionEntryId": nil,
			},
			"attention": "none",
		})
	}

	return map[string]any{
		"version":          1,
		"revision":         seq,
		"epoch":            bot.ID,
		"nextCursor":       nil,
		"newerCursor":      nil,
		"viewerActorId":    "owner",
		"readThrough":      seq,
		"deliveredThrough": seq,
		"items":            items,
	}
}

func extractEventMessageText(ev PAEvent) string {
	if len(ev.Payload) == 0 {
		return ""
	}
	var m map[string]any
	if json.Unmarshal(ev.Payload, &m) != nil || m == nil {
		return ""
	}
	if s, ok := m["text"].(string); ok && strings.TrimSpace(s) != "" {
		return s
	}
	if s, ok := m["message"].(string); ok && strings.TrimSpace(s) != "" {
		return s
	}
	if s, ok := m["body"].(string); ok && strings.TrimSpace(s) != "" {
		return s
	}
	return session.MessagePreview(m)
}

func parseISOToUnixMilli(raw string) int64 {
	raw = strings.TrimSpace(raw)
	if n, err := strconv.ParseInt(raw, 10, 64); err == nil {
		return n
	}
	if raw == "" {
		return time.Now().UnixMilli()
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339, "2006-01-02 15:04:05"} {
		if t, err := time.Parse(layout, raw); err == nil {
			ms := t.UnixMilli()
			if ms < 0 {
				return 0
			}
			return ms
		}
	}
	return time.Now().UnixMilli()
}

// UnifiedIMPostRequest carries owner post/reply fields forwarded from
// POST /api/pa/channels/{channelId}/messages to the Unified IM service.
type UnifiedIMPostRequest struct {
	Items            []map[string]any `json:"items,omitempty"`
	ContextItems     []map[string]any `json:"context_items,omitempty"`
	ComposerDocument map[string]any   `json:"composer_document,omitempty"`

	Action          string
	Text            string
	RootID          string
	AlsoSend        bool
	ClientKey       string
	MentionedBotIDs []string
}

// UnifiedIMBridge connects /api/pa/channels/* HTTP routes to the Unified Local +
// Cloud IM engine (*im.Service) without introducing a package import cycle.
type UnifiedIMBridge interface {
	ListDirectoryItems(ctx context.Context, limit int) ([]map[string]any, error)
	ListRemoteBots(ctx context.Context) ([]map[string]any, error)
	ResolveRemoteBot(ctx context.Context, environmentID, remoteBotID string) (map[string]any, bool, error)
	HasConversation(ctx context.Context, channelID string) bool
	HasRemoteBot(ctx context.Context, botID string) bool
	CreateChannel(ctx context.Context, title string, initialMemberIDs []string) (map[string]any, error)
	UpdateMembership(ctx context.Context, channelID, botID, action string) (map[string]any, error)
	GetHistory(ctx context.Context, channelID, cursor string, limit int) (map[string]any, error)
	GetThread(ctx context.Context, channelID, rootID, cursor string, limit int) (map[string]any, error)
	PostMessage(ctx context.Context, channelID string, req UnifiedIMPostRequest) (map[string]any, error)
	AckRead(ctx context.Context, channelID, epoch string, rootID *string, throughSeq int) (map[string]any, error)
	SetReaction(ctx context.Context, channelID, entryID, emoji string, present bool) (map[string]any, error)
}

// registerConversationDirectoryRoutes mounts the @gian/shared conversationRoutes,
// groupRoutes, remoteBotRoutes, and followed-threads routes so 0.8 UI's Home IM panel,
// Channels, Threads, and Remote & Devices views receive strict contract-compliant payloads.
func (e *Engine) registerConversationDirectoryRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/pa/group-settings", e.handleGetGroupSettings)
	mux.HandleFunc("PUT /api/pa/group-settings", e.handlePutGroupSettings)
	mux.HandleFunc("GET /api/pa/remote-bots", e.handleListRemoteBots)
	mux.HandleFunc("POST /api/pa/remote-bots/link", e.handleLinkRemoteBot)
	mux.HandleFunc("GET /api/pa/channels", e.handleListPAChannels)
	mux.HandleFunc("POST /api/pa/channels", e.handleCreatePAChannel)
	mux.HandleFunc("PUT /api/pa/channels/{channelId}/members/{botId}", e.handlePAChannelMembership)
	mux.HandleFunc("DELETE /api/pa/channels/{channelId}/members/{botId}", e.handleDeletePAChannelMembership)
	mux.HandleFunc("POST /api/pa/channels/{channelId}/hints/query", e.handleQueryPAChannelHints)
	mux.HandleFunc("GET /api/pa/channels/{channelId}/history", e.handleGetPAChannelHistory)
	mux.HandleFunc("GET /api/pa/channels/{channelId}/threads/{rootId}", e.handleGetPAChannelThread)
	mux.HandleFunc("POST /api/pa/channels/{channelId}/messages", e.handlePostPAChannelMessage)
	mux.HandleFunc("PUT /api/pa/channels/{channelId}/reads", e.handleAckPAChannelReads)
	mux.HandleFunc("PUT /api/pa/channels/{channelId}/entries/{entryId}/reactions/{emoji}", e.handlePAChannelReaction(true))
	mux.HandleFunc("DELETE /api/pa/channels/{channelId}/entries/{entryId}/reactions/{emoji}", e.handlePAChannelReaction(false))
	mux.HandleFunc("GET /api/pa/followed-threads", e.handleListFollowedThreads)
	mux.HandleFunc("PUT /api/pa/followed-threads", e.handlePutFollowedThreads)
}

const (
	paGroupExchangeCapKey = "pa.group.bot_exchange_cap"
	paLocalChannelPrefix  = "pa.local_channel."
	defaultBotExchangeCap = 3
	maxRemoteBotsList     = 1000
	maxInitialChannelBots = 100
)

type localGroupChannel struct {
	ChannelID  string              `json:"channelId"`
	Epoch      string              `json:"epoch"`
	Title      string              `json:"title"`
	Revision   int                 `json:"revision"`
	Generation int                 `json:"generation"`
	BotIDs     []string            `json:"botIds"`
	Messages   []localGroupMessage `json:"messages"`
	CreatedAt  int64               `json:"createdAt"`
}

type localGroupMessage struct {
	Items            []map[string]any `json:"items,omitempty"`
	ContextItems     []map[string]any `json:"context_items,omitempty"`
	ComposerDocument map[string]any   `json:"composer_document,omitempty"`

	ID              string   `json:"id"`
	Seq             int      `json:"seq"`
	CreatedAt       int64    `json:"createdAt"`
	AuthorKind      string   `json:"authorKind"` // "owner" | "bot"
	AuthorID        string   `json:"authorId"`
	AuthorName      string   `json:"authorName"`
	Text            string   `json:"text"`
	MentionedBotIDs []string `json:"mentionedBotIds"`
	Kind            string   `json:"kind"` // "post" | "reply"
	RootID          string   `json:"rootId,omitempty"`
	AlsoSend        bool     `json:"alsoSend,omitempty"`
	ClientKey       string   `json:"clientKey,omitempty"`
	TurnID          string   `json:"turnId,omitempty"`
}

// ChannelChangeEvent describes a local channel or DM update to broadcast via WS channels.changed.
type ChannelChangeEvent struct {
	ChannelID string
	Epoch     string
	Revision  int
	Reason    string
	RootID    string
}

func (e *Engine) loadLocalGroupChannel(ctx context.Context, channelID string) (localGroupChannel, bool) {
	raw, ok, err := e.db.Settings().GetRaw(ctx, paLocalChannelPrefix+channelID)
	if err != nil || !ok || strings.TrimSpace(raw) == "" {
		return localGroupChannel{}, false
	}
	var ch localGroupChannel
	if err := json.Unmarshal([]byte(raw), &ch); err != nil || ch.ChannelID == "" {
		return localGroupChannel{}, false
	}
	return ch, true
}

func (e *Engine) saveLocalGroupChannel(ctx context.Context, ch localGroupChannel) error {
	b, err := json.Marshal(ch)
	if err != nil {
		return err
	}
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	_, err = e.db.Writer().ExecContext(ctx, `
		INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
	`, paLocalChannelPrefix+ch.ChannelID, string(b))
	return err
}

func (e *Engine) listLocalGroupChannels(ctx context.Context) []localGroupChannel {
	rows, err := e.db.Reader().QueryContext(ctx, `SELECT value FROM config WHERE key LIKE ? ORDER BY key ASC`, paLocalChannelPrefix+"%")
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []localGroupChannel
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err == nil && strings.TrimSpace(raw) != "" {
			var ch localGroupChannel
			if json.Unmarshal([]byte(raw), &ch) == nil && ch.ChannelID != "" {
				out = append(out, ch)
			}
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt < out[j].CreatedAt })
	return out
}

func (e *Engine) handleGetGroupSettings(w http.ResponseWriter, r *http.Request) {
	capVal := defaultBotExchangeCap
	if raw, ok, err := e.db.Settings().GetRaw(r.Context(), paGroupExchangeCapKey); err == nil && ok {
		if n, err := strconv.Atoi(strings.TrimSpace(raw)); err == nil && n > 0 {
			capVal = n
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"botExchangeCap": capVal,
	})
}

func (e *Engine) handlePutGroupSettings(w http.ResponseWriter, r *http.Request) {
	var body struct {
		BotExchangeCap int    `json:"botExchangeCap"`
		ClientKey      string `json:"clientKey"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	if body.BotExchangeCap <= 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "botExchangeCap must be positive"})
		return
	}
	e.writeMu.Lock()
	_, err := e.db.Writer().ExecContext(r.Context(), `
		INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
	`, paGroupExchangeCapKey, strconv.Itoa(body.BotExchangeCap))
	e.writeMu.Unlock()
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"botExchangeCap": body.BotExchangeCap,
	})
}

func (e *Engine) handleListRemoteBots(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	bridge := e.UnifiedIMBridge()
	if bridge == nil {
		writeJSON(w, http.StatusOK, map[string]any{"items": []any{}})
		return
	}
	rawItems, err := bridge.ListRemoteBots(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	localIDs := map[string]bool{}
	if localBots, bErr := e.ListBots(r.Context()); bErr == nil {
		for _, b := range localBots {
			localIDs[b.ID] = true
			localIDs["bot_"+b.ID] = true
		}
	}
	items := make([]map[string]any, 0, len(rawItems))
	for _, it := range rawItems {
		mid, _ := it["memberId"].(string)
		rbid, _ := it["remoteBotId"].(string)
		if (mid != "" && localIDs[mid]) || (rbid != "" && localIDs[rbid]) {
			continue
		}
		items = append(items, it)
		if len(items) >= maxRemoteBotsList {
			break
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"items": items,
	})
}

func (e *Engine) handleLinkRemoteBot(w http.ResponseWriter, r *http.Request) {
	var body struct {
		EnvironmentID string `json:"environmentId"`
		RemoteBotID   string `json:"remoteBotId"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	if bridge := e.UnifiedIMBridge(); bridge != nil {
		botSummary, ok, err := bridge.ResolveRemoteBot(r.Context(), strings.TrimSpace(body.EnvironmentID), strings.TrimSpace(body.RemoteBotID))
		if err != nil {
			writeError(w, err)
			return
		}
		if ok && botSummary != nil {
			memberID, _ := botSummary["memberId"].(string)
			writeJSON(w, http.StatusOK, map[string]any{
				"memberId": memberID,
				"bot":      botSummary,
			})
			return
		}
	}
	writeJSON(w, http.StatusNotFound, map[string]string{"error": "remote environment not connected"})
}

func (e *Engine) handleCreatePAChannel(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Title     string   `json:"title"`
		ClientKey string   `json:"clientKey"`
		MemberIDs []string `json:"memberIds"`
		BotIDs    []string `json:"botIds"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	title := strings.TrimSpace(body.Title)
	if title == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "title is required"})
		return
	}
	initialMembers := make([]string, 0, len(body.MemberIDs)+len(body.BotIDs))
	seenMembers := map[string]bool{}
	for _, raw := range append(append([]string(nil), body.MemberIDs...), body.BotIDs...) {
		id := strings.TrimSpace(raw)
		if id == "" || seenMembers[id] {
			continue
		}
		seenMembers[id] = true
		initialMembers = append(initialMembers, id)
	}
	if len(initialMembers) > maxInitialChannelBots {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "too many initial members"})
		return
	}
	if bridge := e.UnifiedIMBridge(); bridge != nil {
		created, err := bridge.CreateChannel(r.Context(), title, initialMembers)
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusCreated, created)
		return
	}
	for _, bid := range initialMembers {
		if _, err := e.GetBot(r.Context(), bid); err != nil {
			writeError(w, err)
			return
		}
	}
	chID := "grp:" + uuid.NewString()
	ch := localGroupChannel{
		ChannelID:  chID,
		Epoch:      uuid.NewString(),
		Title:      title,
		Revision:   1,
		Generation: 1,
		BotIDs:     initialMembers,
		Messages:   []localGroupMessage{},
		CreatedAt:  time.Now().UnixMilli(),
	}
	if err := e.saveLocalGroupChannel(r.Context(), ch); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"channelId": ch.ChannelID,
		"epoch":     ch.Epoch,
		"revision":  ch.Revision,
	})
}

func (e *Engine) handlePAChannelMembership(w http.ResponseWriter, r *http.Request) {
	channelID := r.PathValue("channelId")
	botID := r.PathValue("botId")
	var body struct {
		Action string `json:"action"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	action := strings.ToLower(strings.TrimSpace(body.Action))
	if action != "add" && action != "remove" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "action must be add or remove"})
		return
	}
	e.applyPAChannelMembership(w, r, channelID, botID, action)
}

func (e *Engine) handleDeletePAChannelMembership(w http.ResponseWriter, r *http.Request) {
	channelID := r.PathValue("channelId")
	botID := r.PathValue("botId")
	e.applyPAChannelMembership(w, r, channelID, botID, "remove")
}

func (e *Engine) applyPAChannelMembership(w http.ResponseWriter, r *http.Request, channelID, botID, action string) {
	botID = strings.TrimSpace(botID)
	if botID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "botId is required"})
		return
	}
	ch, ok := e.loadLocalGroupChannel(r.Context(), channelID)
	if !ok {
		if bridge := e.UnifiedIMBridge(); bridge != nil && bridge.HasConversation(r.Context(), channelID) {
			res, err := bridge.UpdateMembership(r.Context(), channelID, botID, action)
			if err != nil {
				writeError(w, err)
				return
			}
			writeJSON(w, http.StatusOK, res)
			return
		}
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "channel not found"})
		return
	}
	active := action == "add"
	if active {
		if _, err := e.GetBot(r.Context(), botID); err != nil {
			writeError(w, err)
			return
		}
	}
	filtered := make([]string, 0, len(ch.BotIDs)+1)
	seen := false
	for _, id := range ch.BotIDs {
		if id == botID {
			seen = true
			if active {
				filtered = append(filtered, id)
			}
			continue
		}
		filtered = append(filtered, id)
	}
	if active && !seen {
		filtered = append(filtered, botID)
	}
	ch.BotIDs = filtered
	ch.Revision++
	ch.Generation++
	if err := e.saveLocalGroupChannel(r.Context(), ch); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"channelId":  ch.ChannelID,
		"epoch":      ch.Epoch,
		"revision":   ch.Revision,
		"botId":      botID,
		"generation": ch.Generation,
		"active":     active,
	})
}

func (e *Engine) handleQueryPAChannelHints(w http.ResponseWriter, r *http.Request) {
	channelID := r.PathValue("channelId")
	var body struct {
		Epoch  string  `json:"epoch"`
		RootID *string `json:"rootId"`
	}
	_ = decodeJSONBody(r, &body)
	epoch := strings.TrimSpace(body.Epoch)
	if epoch == "" {
		epoch = strings.TrimPrefix(channelID, "dm:")
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"channelId": channelID,
		"epoch":     epoch,
		"revision":  0,
		"rootId":    body.RootID,
		"hints":     []any{},
	})
}

func (e *Engine) handleListPAChannels(w http.ResponseWriter, r *http.Request) {
	limit := parseIntQuery(r, "limit", 50)
	if limit <= 0 || limit > 100 {
		limit = 50
	}
	bots, err := e.ListBots(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	botByID := make(map[string]Bot, len(bots))
	for _, b := range bots {
		botByID[b.ID] = b
	}
	items := make([]map[string]any, 0, len(bots)+4)
	for _, ch := range e.listLocalGroupChannels(r.Context()) {
		// Prefer the cursor-backed IM projection over a matching legacy group.
		if bridge := e.UnifiedIMBridge(); bridge != nil && bridge.HasConversation(r.Context(), ch.ChannelID) {
			continue
		}
		if len(items) >= limit {
			break
		}
		members := []map[string]any{
			{"kind": "owner", "id": "owner", "name": "Owner"},
		}
		for _, bid := range ch.BotIDs {
			name := bid
			if b, ok := botByID[bid]; ok && strings.TrimSpace(b.Name) != "" {
				name = b.Name
			}
			members = append(members, map[string]any{"kind": "bot", "id": bid, "name": name})
		}
		items = append(items, map[string]any{
			"channelId": ch.ChannelID,
			"epoch":     ch.Epoch,
			"revision":  ch.Revision,
			"title":     ch.Title,
			"kind":      "group",
			"members":   members,
			"busy":      false,
			"unread":    0,
			"needsYou":  0,
		})
	}
	if bridge := e.UnifiedIMBridge(); bridge != nil && len(items) < limit {
		seen := make(map[string]bool, len(items))
		for _, it := range items {
			if cid, _ := it["channelId"].(string); cid != "" {
				seen[cid] = true
			}
		}
		if imItems, imErr := bridge.ListDirectoryItems(r.Context(), limit-len(items)); imErr == nil {
			for _, it := range imItems {
				if len(items) >= limit {
					break
				}
				cid, _ := it["channelId"].(string)
				if cid == "" || seen[cid] {
					continue
				}
				seen[cid] = true
				items = append(items, it)
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"nextCursor": nil,
		"items":      items,
	})
}

func (e *Engine) resolveBotForChannelID(ctx context.Context, channelID string) (Bot, bool) {
	botID := strings.TrimPrefix(strings.TrimSpace(channelID), "dm:")
	if botID == "" {
		return Bot{}, false
	}
	bot, err := e.GetBot(ctx, botID)
	if err != nil {
		return Bot{}, false
	}
	return bot, true
}

func (e *Engine) handleGetPAChannelHistory(w http.ResponseWriter, r *http.Request) {
	channelID := r.PathValue("channelId")
	if ch, ok := e.loadLocalGroupChannel(r.Context(), channelID); ok {
		items := make([]map[string]any, 0, len(ch.Messages))
		for _, m := range ch.Messages {
			if m.Kind == "reply" && !m.AlsoSend {
				continue
			}
			author := map[string]any{"kind": m.AuthorKind, "id": m.AuthorID, "name": m.AuthorName}
			mentioned := m.MentionedBotIDs
			if mentioned == nil {
				mentioned = []string{}
			}
			if m.Kind == "reply" {
				items = append(items, map[string]any{
					"id":              m.ID,
					"seq":             m.Seq,
					"createdAt":       m.CreatedAt,
					"author":          author,
					"text":            m.Text,
					"mentionedBotIds": mentioned,
					"attachments":     []any{},
					"kind":            "reply",
					"rootId":          m.RootID,
					"alsoSend":        true,
				})
				continue
			}
			replyCount := 0
			var latestReply any
			for _, rep := range ch.Messages {
				if rep.Kind == "reply" && rep.RootID == m.ID {
					replyCount++
					latestReply = map[string]any{
						"id":     rep.ID,
						"author": map[string]any{"kind": rep.AuthorKind, "id": rep.AuthorID, "name": rep.AuthorName},
						"at":     rep.CreatedAt,
					}
				}
			}
			items = append(items, map[string]any{
				"id":              m.ID,
				"seq":             m.Seq,
				"createdAt":       m.CreatedAt,
				"author":          author,
				"text":            m.Text,
				"mentionedBotIds": mentioned,
				"attachments":     []any{},
				"kind":            "post",
				"summary": map[string]any{
					"replyCount":       replyCount,
					"latestReply":      latestReply,
					"hasUnreadReplies": false,
				},
			})
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"channelId":        ch.ChannelID,
			"epoch":            ch.Epoch,
			"revision":         ch.Revision,
			"readThrough":      len(ch.Messages),
			"deliveredThrough": len(ch.Messages),
			"visibleFence":     nil,
			"nextCursor":       nil,
			"newerCursor":      nil,
			"items":            items,
		})
		return
	}

	bot, ok := e.resolveBotForChannelID(r.Context(), channelID)
	if !ok {
		if bridge := e.UnifiedIMBridge(); bridge != nil && bridge.HasConversation(r.Context(), channelID) {
			limit := parseIntQuery(r, "limit", 50)
			if limit <= 0 || limit > 100 {
				limit = 50
			}
			cursor := strings.TrimSpace(r.URL.Query().Get("cursor"))
			page, err := bridge.GetHistory(r.Context(), channelID, cursor, limit)
			if err != nil {
				writeError(w, err)
				return
			}
			writeJSON(w, http.StatusOK, page)
			return
		}
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "channel not found"})
		return
	}
	limit := parseIntQuery(r, "limit", 50)
	if limit <= 0 || limit > 100 {
		limit = 50
	}
	botTitle := strings.TrimSpace(bot.Name)
	if botTitle == "" {
		botTitle = bot.ID
	}

	entries := e.dmEntries(r.Context(), bot, botTitle, limit)

	items := make([]map[string]any, 0, len(entries))
	seq := 0
	for _, entry := range entries {
		seq++
		items = append(items, map[string]any{
			"id":              entry.id,
			"seq":             seq,
			"createdAt":       entry.createdAt,
			"author":          entry.author,
			"text":            entry.text,
			"mentionedBotIds": []string{},
			"attachments":     []any{},
			"kind":            "post",
			"summary": map[string]any{
				"replyCount":       0,
				"latestReply":      nil,
				"hasUnreadReplies": false,
			},
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"channelId":        channelID,
		"epoch":            bot.ID,
		"revision":         seq,
		"readThrough":      seq,
		"deliveredThrough": seq,
		"visibleFence":     nil,
		"nextCursor":       nil,
		"newerCursor":      nil,
		"items":            items,
	})
}

func (e *Engine) dmEntries(ctx context.Context, bot Bot, botTitle string, limit int) []projectedDMEntry {
	var entries []projectedDMEntry
	// Project full DM conversation from the bot's primary session events (both user prompts and bot replies).
	if bot.SessionID != "" {
		entries = e.projectBotSessionDMEntries(ctx, bot, botTitle)
	}
	if len(entries) == 0 {
		if bot.SessionID != "" {
			var exists bool
			if err := e.db.Reader().QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM events WHERE session_id=?)`, bot.SessionID).Scan(&exists); err != nil || exists {
				return entries
			}
		}
		events, _, err := e.ListEvents(ctx, bot.ID, "", limit)
		if err == nil {
			// ListEvents is newest first; transcripts are chronological.
			for i := len(events) - 1; i >= 0; i-- {
				ev := events[i]
				if ev.TurnSource == "channel" || ev.TurnSource == "thread" {
					continue
				}
				text := extractEventMessageText(ev)
				if text == "" {
					continue
				}
				author := map[string]any{"kind": "bot", "id": bot.ID, "name": botTitle}
				if ev.Kind == "bot.message" || ev.Kind == "dm_message" || ev.Kind == "owner_message" || ev.Kind == "user_message" {
					author = map[string]any{"kind": "owner", "id": "owner", "name": "Owner"}
				}
				entries = append(entries, projectedDMEntry{
					id:        ev.ID,
					createdAt: parseISOToUnixMilli(ev.CreatedAt),
					author:    author,
					text:      text,
				})
			}
		}
	}
	if len(entries) > limit {
		entries = entries[len(entries)-limit:]
	}

	return entries
}

type projectedDMEntry struct {
	id        string
	createdAt int64
	author    map[string]any
	text      string
}

type transcriptRow struct{ id, turnID, callID, kind, raw, created string }

func (e *Engine) transcriptRows(ctx context.Context, rows *sql.Rows) []session.EventRecord {
	var buffered []transcriptRow
	for rows.Next() {
		var r transcriptRow
		if rows.Scan(&r.id, &r.turnID, &r.callID, &r.kind, &r.raw, &r.created) == nil {
			buffered = append(buffered, r)
		}
	}
	rows.Close()
	store := session.NewEventStore(e.db, nil)
	var out []session.EventRecord
	for _, r := range buffered {
		rec, err := store.DecodeStoredEvent(ctx, r.id, r.kind, r.raw)
		if err != nil {
			continue
		}
		if rec.Display != nil {
			rec.Type, rec.Data = rec.Display.Type, rec.Display.Data
			rec.Display = nil
		}
		switch rec.Type {
		case "user_message", "message", "assistant_text", "output.text", "output.text.delta":
			rec.TurnID, rec.CallID, rec.CreatedAt = r.turnID, r.callID, r.created
			out = append(out, rec)
		}
	}
	return out
}

func (e *Engine) projectBotSessionDMEntries(ctx context.Context, bot Bot, botTitle string) []projectedDMEntry {
	channelTurns := e.listNonDMTurnIDs(ctx, bot.ID)

	rows, err := e.db.Reader().QueryContext(ctx, `
		SELECT id, COALESCE(turn_id,''), COALESCE(call_id,''), type, data, created_at
		FROM events
		WHERE session_id = ? AND NOT EXISTS (
			SELECT 1 FROM turns t WHERE t.id=events.turn_id
			AND json_extract(CASE WHEN json_valid(t.config_json) THEN t.config_json END, '$.turn_origin.scope')='channel'
		)
		ORDER BY COALESCE(sequence, rowid) ASC, rowid ASC
	`, bot.SessionID)
	if err != nil {
		return nil
	}
	defer rows.Close()

	var out []projectedDMEntry
	assistantIdx := map[string]int{}
	for _, rec := range e.transcriptRows(ctx, rows) {
		id, turnID, callID, data := rec.ID, rec.TurnID, rec.CallID, rec.Data
		if turnID != "" && channelTurns[turnID] {
			continue
		}
		ts := parseISOToUnixMilli(rec.CreatedAt)
		switch rec.Type {
		case "user_message":
			txt := session.MessagePreview(data)
			if txt == "" {
				continue
			}
			out = append(out, projectedDMEntry{
				id:        id,
				createdAt: ts,
				author:    map[string]any{"kind": "owner", "id": "owner", "name": "Owner"},
				text:      txt,
			})
		case "message", "assistant_text", "output.text", "output.text.delta":
			chunk, _ := data["text"].(string)
			if chunk == "" {
				if d, ok := data["delta"].(string); ok {
					chunk = d
				}
			}
			if chunk == "" {
				continue
			}
			itemID, _ := data["itemId"].(string)
			if itemID == "" {
				itemID = callID
			}
			key := turnID + ":" + itemID
			isDelta, hasDeltaBool := data["delta"].(bool)
			if idx, exists := assistantIdx[key]; exists {
				if hasDeltaBool && !isDelta {
					out[idx].text = chunk
				} else {
					out[idx].text += chunk
				}
			} else {
				assistantIdx[key] = len(out)
				out = append(out, projectedDMEntry{
					id:        id,
					createdAt: ts,
					author:    map[string]any{"kind": "bot", "id": bot.ID, "name": botTitle},
					text:      chunk,
				})
			}
		}
	}
	return out
}

func (e *Engine) handleGetPAChannelThread(w http.ResponseWriter, r *http.Request) {
	channelID := r.PathValue("channelId")
	rootID := r.PathValue("rootId")
	if ch, ok := e.loadLocalGroupChannel(r.Context(), channelID); ok {
		var rootMsg *localGroupMessage
		replies := []map[string]any{}
		for i := range ch.Messages {
			m := &ch.Messages[i]
			if m.ID == rootID {
				rootMsg = m
			} else if m.Kind == "reply" && m.RootID == rootID {
				mentioned := m.MentionedBotIDs
				if mentioned == nil {
					mentioned = []string{}
				}
				replies = append(replies, map[string]any{
					"id":              m.ID,
					"seq":             m.Seq,
					"createdAt":       m.CreatedAt,
					"author":          map[string]any{"kind": m.AuthorKind, "id": m.AuthorID, "name": m.AuthorName},
					"text":            m.Text,
					"mentionedBotIds": mentioned,
					"attachments":     []any{},
					"kind":            "reply",
					"rootId":          rootID,
					"alsoSend":        m.AlsoSend,
				})
			}
		}
		if rootMsg == nil {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "thread root not found"})
			return
		}
		mentioned := rootMsg.MentionedBotIDs
		if mentioned == nil {
			mentioned = []string{}
		}
		var latestReply any
		if len(replies) > 0 {
			last := replies[len(replies)-1]
			latestReply = map[string]any{
				"id":     last["id"],
				"author": last["author"],
				"at":     last["createdAt"],
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"channelId":        ch.ChannelID,
			"epoch":            ch.Epoch,
			"revision":         ch.Revision,
			"readThrough":      len(ch.Messages),
			"deliveredThrough": len(ch.Messages),
			"visibleFence":     nil,
			"nextCursor":       nil,
			"newerCursor":      nil,
			"root": map[string]any{
				"id":              rootMsg.ID,
				"seq":             rootMsg.Seq,
				"createdAt":       rootMsg.CreatedAt,
				"author":          map[string]any{"kind": rootMsg.AuthorKind, "id": rootMsg.AuthorID, "name": rootMsg.AuthorName},
				"text":            rootMsg.Text,
				"mentionedBotIds": mentioned,
				"attachments":     []any{},
				"kind":            "post",
				"summary": map[string]any{
					"replyCount":       len(replies),
					"latestReply":      latestReply,
					"hasUnreadReplies": false,
				},
			},
			"items": replies,
		})
		return
	}

	bot, ok := e.resolveBotForChannelID(r.Context(), channelID)
	if !ok {
		if bridge := e.UnifiedIMBridge(); bridge != nil && bridge.HasConversation(r.Context(), channelID) {
			limit := parseIntQuery(r, "limit", 50)
			if limit <= 0 || limit > 100 {
				limit = 50
			}
			cursor := strings.TrimSpace(r.URL.Query().Get("cursor"))
			page, err := bridge.GetThread(r.Context(), channelID, rootID, cursor, limit)
			if err != nil {
				writeError(w, err)
				return
			}
			writeJSON(w, http.StatusOK, page)
			return
		}
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "channel not found"})
		return
	}
	botTitle := strings.TrimSpace(bot.Name)
	if botTitle == "" {
		botTitle = bot.ID
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"channelId":        channelID,
		"epoch":            bot.ID,
		"revision":         0,
		"readThrough":      0,
		"deliveredThrough": 0,
		"visibleFence":     nil,
		"nextCursor":       nil,
		"newerCursor":      nil,
		"root": map[string]any{
			"id":              rootID,
			"seq":             1,
			"createdAt":       time.Now().UnixMilli(),
			"author":          map[string]any{"kind": "bot", "id": bot.ID, "name": botTitle},
			"text":            "",
			"mentionedBotIds": []string{},
			"attachments":     []any{},
			"kind":            "post",
			"summary": map[string]any{
				"replyCount":       0,
				"latestReply":      nil,
				"hasUnreadReplies": false,
			},
		},
		"items": []any{},
	})
}

func (e *Engine) handlePostPAChannelMessage(w http.ResponseWriter, r *http.Request) {
	channelID := r.PathValue("channelId")
	var body struct {
		composerAliases
		Items            []map[string]any `json:"items,omitempty"`
		ContextItems     []map[string]any `json:"context_items,omitempty"`
		ComposerDocument map[string]any   `json:"composer_document,omitempty"`
		Action           string           `json:"action"`
		Text             string           `json:"text"`
		RootID           string           `json:"rootId"`
		AlsoSend         bool             `json:"alsoSend"`
		ClientKey        string           `json:"clientKey"`
		MentionedBotIDs  []string         `json:"mentionedBotIds"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	req := BotMessageRequest{Text: body.Text, Items: body.Items, ContextItems: body.ContextItems, ComposerDocument: body.ComposerDocument, Key: body.ClientKey}
	body.apply(&req)
	if strings.TrimSpace(req.Text) == "" && len(req.Items) == 0 && len(req.ContextItems) == 0 && req.ComposerDocument == nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "message content is required"})
		return
	}
	// Local group channel post/reply path.
	e.localGroupMu.Lock()
	if ch, ok := e.loadLocalGroupChannel(r.Context(), channelID); ok {
		text := strings.TrimSpace(body.Text)
		if text == "" {
			raw, _ := json.Marshal(req)
			var m map[string]any
			_ = json.Unmarshal(raw, &m)
			text = session.MessagePreview(m)
		}
		entryID := uuid.NewString()
		kind := "post"
		rootID := entryID
		if body.Action == "reply" || strings.TrimSpace(body.RootID) != "" {
			kind = "reply"
			rootID = strings.TrimSpace(body.RootID)
		}
		mentioned := body.MentionedBotIDs
		if mentioned == nil {
			mentioned = []string{}
		}
		ch.Revision++
		msg := localGroupMessage{
			Items: req.Items, ContextItems: req.ContextItems, ComposerDocument: req.ComposerDocument,
			ID:              entryID,
			Seq:             len(ch.Messages) + 1,
			CreatedAt:       time.Now().UnixMilli(),
			AuthorKind:      "owner",
			AuthorID:        "owner",
			AuthorName:      "Owner",
			Text:            text,
			MentionedBotIDs: mentioned,
			Kind:            kind,
			RootID:          rootID,
			AlsoSend:        body.AlsoSend,
			ClientKey:       body.ClientKey,
		}
		ch.Messages = append(ch.Messages, msg)
		if err := e.saveLocalGroupChannel(r.Context(), ch); err != nil {
			e.localGroupMu.Unlock()
			writeError(w, err)
			return
		}
		botIDsCopy := append([]string(nil), ch.BotIDs...)
		chID := ch.ChannelID
		chEpoch := ch.Epoch
		chRev := ch.Revision
		chGen := ch.Generation
		e.localGroupMu.Unlock()

		// Wake any mentioned member bots cleanly in channel scope.
		memberSet := map[string]bool{}
		for _, bid := range botIDsCopy {
			memberSet[bid] = true
		}
		wakeTargets := map[string]bool{}
		for _, bid := range mentioned {
			if memberSet[bid] {
				wakeTargets[bid] = true
			}
		}
		// Fallback: if the user typed @BotName manually without clicking the picker, match member bot names.
		if len(wakeTargets) == 0 && strings.Contains(body.Text, "@") {
			lowerText := strings.ToLower(body.Text)
			for _, bid := range botIDsCopy {
				if bot, bErr := e.GetBot(r.Context(), bid); bErr == nil && strings.TrimSpace(bot.Name) != "" {
					if strings.Contains(lowerText, "@"+strings.ToLower(strings.TrimSpace(bot.Name))) {
						wakeTargets[bid] = true
					}
				}
			}
		}
		for _, bid := range botIDsCopy {
			if !wakeTargets[bid] {
				continue
			}
			if bot, bErr := e.GetBot(r.Context(), bid); bErr == nil && bot.Paused {
				continue
			}
			turnSrc := "channel"
			if kind == "reply" {
				turnSrc = "thread"
			}
			if _, wakeErr := e.SendBotMessage(r.Context(), bid, BotMessageRequest{
				Text: req.Text, Key: req.Key, Items: req.Items, ContextItems: req.ContextItems, ComposerDocument: req.ComposerDocument,
				TurnSource:           turnSrc,
				ChannelID:            chID,
				Epoch:                chEpoch,
				RootID:               rootID,
				MembershipGeneration: chGen,
			}); wakeErr != nil {
				writeError(w, wakeErr)
				return
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"channelId": chID,
			"epoch":     chEpoch,
			"revision":  chRev,
			"entryId":   entryID,
			"rootId":    rootID,
		})
		return
	}
	e.localGroupMu.Unlock()

	// Local Bot DM path (dm:<botId>): DM dispatch MUST NOT carry channel/epoch/root/membership metadata.
	bot, ok := e.resolveBotForChannelID(r.Context(), channelID)
	if !ok {
		if bridge := e.UnifiedIMBridge(); bridge != nil && bridge.HasConversation(r.Context(), channelID) {
			receipt, err := bridge.PostMessage(r.Context(), channelID, UnifiedIMPostRequest{
				Items: req.Items, ContextItems: req.ContextItems, ComposerDocument: req.ComposerDocument,
				Action:          body.Action,
				Text:            body.Text,
				RootID:          body.RootID,
				AlsoSend:        body.AlsoSend,
				ClientKey:       body.ClientKey,
				MentionedBotIDs: body.MentionedBotIDs,
			})
			if err != nil {
				writeError(w, err)
				return
			}
			writeJSON(w, http.StatusOK, receipt)
			return
		}
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "channel not found"})
		return
	}
	req.TurnSource = "dm"
	req.Busy = "steer_or_queue"
	deliv, err := e.SendBotMessage(r.Context(), bot.ID, req)
	if err != nil {
		writeError(w, err)
		return
	}
	rootID := strings.TrimSpace(body.RootID)
	if rootID == "" {
		rootID = deliv.DeliveryID
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"channelId": channelID,
		"epoch":     bot.ID,
		"revision":  1,
		"entryId":   deliv.DeliveryID,
		"rootId":    rootID,
	})
}

func (e *Engine) handleAckPAChannelReads(w http.ResponseWriter, r *http.Request) {
	channelID := r.PathValue("channelId")
	var body struct {
		Epoch      string  `json:"epoch"`
		RootID     *string `json:"rootId"`
		ThroughSeq int     `json:"throughSeq"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	epoch := strings.TrimSpace(body.Epoch)
	if epoch == "" {
		epoch = strings.TrimPrefix(channelID, "dm:")
	}
	if bridge := e.UnifiedIMBridge(); bridge != nil && bridge.HasConversation(r.Context(), channelID) {
		ack, err := bridge.AckRead(r.Context(), channelID, epoch, body.RootID, body.ThroughSeq)
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, ack)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"channelId":   channelID,
		"epoch":       epoch,
		"revision":    body.ThroughSeq,
		"rootId":      body.RootID,
		"readThrough": body.ThroughSeq,
	})
}

func (e *Engine) handlePAChannelReaction(present bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		channelID := r.PathValue("channelId")
		entryID := r.PathValue("entryId")
		emoji := r.PathValue("emoji")
		if bridge := e.UnifiedIMBridge(); bridge != nil && bridge.HasConversation(r.Context(), channelID) {
			res, err := bridge.SetReaction(r.Context(), channelID, entryID, emoji, present)
			if err != nil {
				writeError(w, err)
				return
			}
			writeJSON(w, http.StatusOK, res)
			return
		}
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "channel not found"})
	}
}

func (e *Engine) handleListFollowedThreads(w http.ResponseWriter, r *http.Request) {
	_ = parseIntQuery(r, "limit", 50)
	writeJSON(w, http.StatusOK, map[string]any{
		"revision":          0,
		"unreadThreadCount": 0,
		"items":             []any{},
		"nextCursor":        nil,
	})
}

func (e *Engine) handlePutFollowedThreads(w http.ResponseWriter, r *http.Request) {
	var env struct {
		IdempotencyKey string `json:"idempotency_key"`
		Params         struct {
			ChannelID string `json:"channelId"`
			Epoch     string `json:"epoch"`
			RootID    string `json:"rootId"`
			Following bool   `json:"following"`
		} `json:"params"`
	}
	if err := decodeJSONBody(r, &env); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	if strings.TrimSpace(env.Params.ChannelID) == "" || strings.TrimSpace(env.Params.RootID) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "channelId and rootId are required"})
		return
	}
	epoch := strings.TrimSpace(env.Params.Epoch)
	if epoch == "" {
		epoch = env.Params.ChannelID
	}
	// Persist optional marker best-effort without failing when table absent.
	if b, err := json.Marshal(env.Params); err == nil {
		_, _ = e.db.Writer().ExecContext(r.Context(), `
			INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
			ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
		`, "pa_followed:"+env.Params.ChannelID+":"+env.Params.RootID, string(b))
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"channelId": env.Params.ChannelID,
		"epoch":     epoch,
		"rootId":    env.Params.RootID,
		"following": env.Params.Following,
		"revision":  1,
	})
}

// listNonDMTurnIDs returns the set of turn_ids recorded in pa_events for botID whose
// turn_source is a channel or thread so channel @mention turns stay isolated from DM history.
func (e *Engine) listNonDMTurnIDs(ctx context.Context, botID string) map[string]bool {
	out := map[string]bool{}
	var queueIDs []string
	rows, err := e.db.Reader().QueryContext(ctx, `
		SELECT payload_json FROM pa_events
		WHERE bot_id = ? AND turn_source IN ('channel', 'thread')
	`, botID)
	if err != nil {
		return out
	}
	for rows.Next() {
		var raw string
		if rows.Scan(&raw) != nil || raw == "" {
			continue
		}
		var payload map[string]any
		if json.Unmarshal([]byte(raw), &payload) == nil {
			if tid, _ := payload["turn_id"].(string); tid != "" {
				out[tid] = true
			}
			if qid, _ := payload["queue_id"].(string); qid != "" {
				queueIDs = append(queueIDs, qid)
			}
		}
	}
	_ = rows.Close()
	for _, qid := range queueIDs {
		var tid string
		if e.db.Reader().QueryRowContext(ctx,
			`SELECT COALESCE(turn_id, '') FROM tool_deliveries WHERE queue_id = ? AND turn_id IS NOT NULL AND turn_id != '' LIMIT 1`,
			qid,
		).Scan(&tid) == nil && tid != "" {
			out[tid] = true
		}
	}
	return out
}

// lookupBotTurnOrigin resolves the trusted TurnOrigin and turnSource for (botID, turnID).
func (e *Engine) lookupBotTurnOrigin(ctx context.Context, botID, turnID string) (TurnOrigin, string, bool) {
	if turnID != "" {
		matchKeys := []string{turnID}
		var qid, delivID string
		if e.db.Reader().QueryRowContext(ctx,
			`SELECT COALESCE(queue_id, ''), COALESCE(id, '') FROM tool_deliveries WHERE turn_id = ? ORDER BY rowid DESC LIMIT 1`,
			turnID,
		).Scan(&qid, &delivID) == nil {
			if qid != "" {
				matchKeys = append(matchKeys, qid)
			}
			if delivID != "" {
				matchKeys = append(matchKeys, delivID)
			}
		}
		for _, key := range matchKeys {
			rows, err := e.db.Reader().QueryContext(ctx, `
				SELECT id, turn_source, payload_json FROM pa_events
				WHERE bot_id = ? AND payload_json LIKE ?
				ORDER BY rowid DESC LIMIT 10
			`, botID, "%"+key+"%")
			if err != nil {
				continue
			}
			var foundEvID, foundTurnSrc string
			for rows.Next() {
				var evID, turnSrc, raw string
				if rows.Scan(&evID, &turnSrc, &raw) != nil {
					continue
				}
				var payload map[string]any
				if json.Unmarshal([]byte(raw), &payload) != nil {
					continue
				}
				tid, _ := payload["turn_id"].(string)
				pqid, _ := payload["queue_id"].(string)
				pdid, _ := payload["delivery_id"].(string)
				if tid == turnID || (qid != "" && pqid == qid) || (delivID != "" && pdid == delivID) {
					foundEvID = evID
					foundTurnSrc = turnSrc
					break
				}
			}
			_ = rows.Close()
			if foundEvID != "" {
				if origRaw, ok, err := e.db.Settings().GetRaw(ctx, paEventOriginPrefix+foundEvID); err == nil && ok && strings.TrimSpace(origRaw) != "" {
					var orig TurnOrigin
					if json.Unmarshal([]byte(origRaw), &orig) == nil {
						return orig, foundTurnSrc, true
					}
				}
			}
		}
	}
	if activeRaw, ok, err := e.db.Settings().GetRaw(ctx, paOriginKeyPrefix+botID); err == nil && ok && strings.TrimSpace(activeRaw) != "" {
		var active TurnOrigin
		if json.Unmarshal([]byte(activeRaw), &active) == nil {
			if turnID == "" || active.TurnID == "" || active.TurnID == turnID {
				src := "dm"
				if active.Scope == SearchScopeChannel {
					src = "channel"
				}
				return active, src, true
			}
		}
	}
	return TurnOrigin{Scope: SearchScopeDM}, "dm", false
}

// ExtractAssistantTurnReply assembles the final assistant text emitted for (sessionID, turnID).
func (e *Engine) ExtractAssistantTurnReply(ctx context.Context, sessionID, turnID string) string {
	return e.extractAssistantTurnReply(ctx, sessionID, turnID)
}

// extractAssistantTurnReply assembles the final assistant text emitted for (sessionID, turnID).
func (e *Engine) extractAssistantTurnReply(ctx context.Context, sessionID, turnID string) string {
	if sessionID == "" {
		return ""
	}
	var rows *sql.Rows
	var err error
	if turnID != "" {
		rows, err = e.db.Reader().QueryContext(ctx, `
			SELECT id,COALESCE(turn_id,''),COALESCE(call_id,''),type,data,created_at FROM events
			WHERE session_id = ? AND turn_id = ?
			ORDER BY COALESCE(sequence, rowid) ASC, rowid ASC
		`, sessionID, turnID)
	} else {
		rows, err = e.db.Reader().QueryContext(ctx, `
			SELECT id,COALESCE(turn_id,''),COALESCE(call_id,''),type,data,created_at FROM events
			WHERE session_id = ? AND turn_id = (
				SELECT turn_id FROM events WHERE session_id = ? AND turn_id != ''
				ORDER BY COALESCE(sequence, rowid) DESC, rowid DESC LIMIT 1
			)
			ORDER BY COALESCE(sequence, rowid) ASC, rowid ASC
		`, sessionID, sessionID)
	}
	if err != nil {
		return ""
	}
	defer rows.Close()

	var order []string
	parts := map[string]string{}
	for _, rec := range e.transcriptRows(ctx, rows) {
		switch rec.Type {
		case "message", "assistant_text", "output.text", "output.text.delta":
		default:
			continue
		}
		callID, data := rec.CallID, rec.Data
		chunk, _ := data["text"].(string)
		if chunk == "" {
			if d, ok := data["delta"].(string); ok {
				chunk = d
			}
		}
		if chunk == "" {
			continue
		}
		itemID, _ := data["itemId"].(string)
		if itemID == "" {
			itemID = callID
		}
		isDelta, hasDeltaBool := data["delta"].(bool)
		if _, exists := parts[itemID]; !exists {
			order = append(order, itemID)
			parts[itemID] = chunk
		} else if hasDeltaBool && !isDelta {
			parts[itemID] = chunk
		} else {
			parts[itemID] += chunk
		}
	}
	var assembled []string
	for _, k := range order {
		if s := strings.TrimSpace(parts[k]); s != "" {
			assembled = append(assembled, s)
		}
	}
	return strings.TrimSpace(strings.Join(assembled, "\n\n"))
}

// HandleBotTurnFinished mirrors a completed PA bot control-session turn back to its
// originating local group channel (if any) and returns a ChannelChangeEvent for WS broadcast.
func (e *Engine) HandleBotTurnFinished(ctx context.Context, botID, turnID string) (*ChannelChangeEvent, error) {
	bot, err := e.GetBot(ctx, botID)
	if err != nil {
		return nil, err
	}
	botTitle := strings.TrimSpace(bot.Name)
	if botTitle == "" {
		botTitle = bot.ID
	}
	origin, turnSrc, _ := e.lookupBotTurnOrigin(ctx, bot.ID, turnID)

	if origin.Scope == SearchScopeChannel && strings.HasPrefix(origin.ChannelID, "grp:") {
		replyText := e.extractAssistantTurnReply(ctx, bot.SessionID, turnID)
		if replyText == "" {
			return nil, nil
		}
		e.localGroupMu.Lock()
		defer e.localGroupMu.Unlock()
		ch, ok := e.loadLocalGroupChannel(ctx, origin.ChannelID)
		if !ok {
			return nil, nil
		}
		if turnID != "" {
			for _, existing := range ch.Messages {
				if existing.TurnID == turnID && existing.AuthorKind == "bot" && existing.AuthorID == bot.ID {
					return &ChannelChangeEvent{
						ChannelID: ch.ChannelID,
						Epoch:     ch.Epoch,
						Revision:  ch.Revision,
						Reason:    "messages",
					}, nil
				}
			}
		}
		entryID := uuid.NewString()
		kind := "post"
		rootID := entryID
		if turnSrc == "thread" && origin.RootID != "" {
			kind = "reply"
			rootID = origin.RootID
		}
		ch.Revision++
		ch.Messages = append(ch.Messages, localGroupMessage{
			ID:              entryID,
			Seq:             len(ch.Messages) + 1,
			CreatedAt:       time.Now().UnixMilli(),
			AuthorKind:      "bot",
			AuthorID:        bot.ID,
			AuthorName:      botTitle,
			Text:            replyText,
			MentionedBotIDs: []string{},
			Kind:            kind,
			RootID:          rootID,
			TurnID:          turnID,
		})
		if err := e.saveLocalGroupChannel(ctx, ch); err != nil {
			return nil, err
		}
		ev := &ChannelChangeEvent{
			ChannelID: ch.ChannelID,
			Epoch:     ch.Epoch,
			Revision:  ch.Revision,
			Reason:    "messages",
		}
		if kind == "reply" {
			ev.RootID = rootID
		}
		return ev, nil
	}

	entries := e.projectBotSessionDMEntries(ctx, bot, botTitle)
	return &ChannelChangeEvent{
		ChannelID: "dm:" + bot.ID,
		Epoch:     bot.ID,
		Revision:  len(entries),
		Reason:    "messages",
	}, nil
}
