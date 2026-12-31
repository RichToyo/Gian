package pa

import (
	"cmp"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/writeguard"
	"github.com/google/uuid"
)

// DataDir returns the engine's configured data directory root.
func (e *Engine) DataDir() string {
	return e.dataDir
}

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
		item := map[string]any{
			"id":            entry.id,
			"seq":           seq,
			"revision":      seq,
			"createdAt":     createdAtMs,
			"kind":          "message",
			"destination":   map[string]any{"scope": "channel", "botId": bot.ID},
			"author":        author,
			"text":          text,
			"attachments":   []map[string]any{},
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
		}
		AttachComposerFields(item, e.dataDir, "dm:"+bot.ID, entry.composer)
		items = append(items, item)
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
	GetEntryComposer(ctx context.Context, channelID, entryID string) (*BotMessageRequest, bool, error)
	ChannelMemberBotIDs(ctx context.Context, channelID string) ([]string, error)
	ListFollowedThreads(ctx context.Context) (map[string]any, error)
	GetFollowedThread(ctx context.Context, rootID string) (map[string]any, error)
}

// aroundReader is a bridge that also reads the page around one entry (a jump
// to a message far back). Without it, around is ignored as before.
type aroundReader interface {
	GetHistoryAround(ctx context.Context, channelID, entryID string, limit int) (map[string]any, error)
	GetThreadAround(ctx context.Context, channelID, rootID, entryID string, limit int) (map[string]any, error)
}

// registerConversationDirectoryRoutes mounts the @gian/shared conversationRoutes,
// groupRoutes, remoteBotRoutes, and followed-threads routes so 0.8 UI's Home IM panel,
// Channels, Threads, and Remote & Devices views receive strict contract-compliant payloads.
func (e *Engine) registerConversationDirectoryRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/pa/decisions/{occurrenceId}/answer", e.handleAnswerDecision)
	mux.HandleFunc("GET /api/pa/group-settings", e.handleGetGroupSettings)
	mux.HandleFunc("PUT /api/pa/group-settings", e.handlePutGroupSettings)
	mux.HandleFunc("GET /api/pa/remote-bots", e.handleListRemoteBots)
	mux.HandleFunc("POST /api/pa/remote-bots/link", e.handleLinkRemoteBot)
	mux.HandleFunc("GET /api/pa/channels", e.handleListPAChannels)
	mux.HandleFunc("POST /api/pa/channels", e.handleCreatePAChannel)
	mux.HandleFunc("PATCH /api/pa/channels/{channelId}", e.handleUpdatePAChannel)
	mux.HandleFunc("PUT /api/pa/channels/{channelId}/members/{botId}", e.handlePAChannelMembership)
	mux.HandleFunc("DELETE /api/pa/channels/{channelId}/members/{botId}", e.handleDeletePAChannelMembership)
	mux.HandleFunc("POST /api/pa/channels/{channelId}/hints/query", e.handleQueryPAChannelHints)
	mux.HandleFunc("GET /api/pa/channels/{channelId}/history", e.handleGetPAChannelHistory)
	mux.HandleFunc("GET /api/pa/channels/{channelId}/search", e.handleSearchPAChannelMessages)
	mux.HandleFunc("GET /api/pa/channels/{channelId}/threads/{rootId}", e.handleGetPAChannelThread)
	mux.HandleFunc("POST /api/pa/channels/{channelId}/messages", e.handlePostPAChannelMessage)
	mux.HandleFunc("POST /api/pa/channels/{channelId}/attachments", e.handleUploadPAChannelAttachment)
	mux.HandleFunc("GET /api/pa/channels/{channelId}/entries/{entryId}/attachments/{ref}", e.handleGetPAChannelEntryAttachment)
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
	_, err := writeguard.Exec(r.Context(), &e.writeMu, e.db.Writer(), `
		INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
	`, paGroupExchangeCapKey, strconv.Itoa(body.BotExchangeCap))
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
	if err := e.applyAttention(r.Context(), items); err != nil {
		writeError(w, err)
		return
	}
	// A page from before v0.8.7 refuses a list with fields it doesn't know.
	if r.URL.Query().Get("notifications") != "1" {
		for _, item := range items {
			for _, field := range []string{"badge", "threadBadge", "notificationLevel", "notificationDefault"} {
				delete(item, field)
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
	view := e.preparePage(w, r)
	if view == nil {
		return
	}
	channelID := view.channel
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
				item := map[string]any{
					"id":              m.ID,
					"seq":             m.Seq,
					"createdAt":       m.CreatedAt,
					"author":          author,
					"text":            m.Text,
					"mentionedBotIds": mentioned,
					"attachments":     []map[string]any{},
					"kind":            "reply",
					"rootId":          m.RootID,
					"alsoSend":        true,
				}
				AttachComposerFields(item, e.dataDir, ch.ChannelID, &BotMessageRequest{
					Items:            m.Items,
					ContextItems:     m.ContextItems,
					ComposerDocument: m.ComposerDocument,
				})
				items = append(items, item)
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
			item := map[string]any{
				"id":              m.ID,
				"seq":             m.Seq,
				"createdAt":       m.CreatedAt,
				"author":          author,
				"text":            m.Text,
				"mentionedBotIds": mentioned,
				"attachments":     []map[string]any{},
				"kind":            "post",
				"summary": map[string]any{
					"replyCount":       replyCount,
					"latestReply":      latestReply,
					"hasUnreadReplies": false,
				},
			}
			AttachComposerFields(item, e.dataDir, ch.ChannelID, &BotMessageRequest{
				Items:            m.Items,
				ContextItems:     m.ContextItems,
				ComposerDocument: m.ComposerDocument,
			})
			items = append(items, item)
		}
		view.write(w, map[string]any{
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
			page, err := view.read(r.Context(), bridge)
			if err != nil {
				writeError(w, err)
				return
			}
			view.write(w, page)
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

	if view.at != nil {
		limit = int(^uint(0) >> 1)
	}
	entries := e.dmEntries(r.Context(), bot, botTitle, limit)

	items := make([]map[string]any, 0, len(entries))
	seq := 0
	for _, entry := range entries {
		seq++
		item := map[string]any{
			"id":              entry.id,
			"seq":             seq,
			"createdAt":       entry.createdAt,
			"author":          entry.author,
			"text":            entry.text,
			"mentionedBotIds": []string{},
			"attachments":     []map[string]any{},
			"kind":            "post",
			"summary": map[string]any{
				"replyCount":       0,
				"latestReply":      nil,
				"hasUnreadReplies": false,
			},
		}
		AttachComposerFields(item, e.dataDir, channelID, entry.composer)
		items = append(items, item)
	}
	view.write(w, map[string]any{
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
				composer := extractComposerFromRawPayload(ev.Payload)
				if text == "" && composer == nil {
					continue
				}
				if composer != nil && len(composer.Items) > 0 && len(composer.ContextItems) == 0 && strings.TrimSpace(extractDirectTextFromRawPayload(ev.Payload)) == "" {
					text = ""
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
					composer:  composer,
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
	composer  *BotMessageRequest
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
		// NativeContext also replays these rows. A Bot page caption must
		// never replace the original user input in the provider's history.
		if rec.Display != nil && rec.Display.Type != "user_message" {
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
		WHERE (session_id = ?1 OR session_id IN (
			SELECT s.id FROM pa_events p JOIN sessions s
			  ON s.id=json_extract(CASE WHEN json_valid(p.payload_json) THEN p.payload_json END,'$.previousSessionId')
			WHERE p.bot_id=?2 AND p.kind='bot.agent_switched'
			  AND s.created_by_actor_kind='internal_session' AND s.created_by_actor_id='bot:' || ?2
		)) AND NOT EXISTS (
			SELECT 1 FROM turns t WHERE t.id=events.turn_id
			AND json_extract(CASE WHEN json_valid(t.config_json) THEN t.config_json END, '$.turn_origin.scope')='channel'
		)
		ORDER BY (SELECT s.rowid FROM sessions s WHERE s.id=events.session_id), COALESCE(sequence, rowid) ASC, rowid ASC
	`, bot.SessionID, bot.ID)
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
			composer := extractComposerFromMap(data)
			directText := extractDirectTextFromMap(data)
			txt := directText
			if txt == "" && (composer == nil || len(composer.Items) == 0 || len(composer.ContextItems) > 0) {
				txt = session.MessagePreview(data)
			}
			if txt == "" && composer == nil {
				continue
			}
			out = append(out, projectedDMEntry{
				id:        id,
				createdAt: ts,
				author:    map[string]any{"kind": "owner", "id": "owner", "name": "Owner"},
				text:      txt,
				composer:  composer,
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
	view := e.preparePage(w, r)
	if view == nil {
		return
	}
	channelID := view.channel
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
				repItem := map[string]any{
					"id":              m.ID,
					"seq":             m.Seq,
					"createdAt":       m.CreatedAt,
					"author":          map[string]any{"kind": m.AuthorKind, "id": m.AuthorID, "name": m.AuthorName},
					"text":            m.Text,
					"mentionedBotIds": mentioned,
					"attachments":     []map[string]any{},
					"kind":            "reply",
					"rootId":          rootID,
					"alsoSend":        m.AlsoSend,
				}
				AttachComposerFields(repItem, e.dataDir, ch.ChannelID, &BotMessageRequest{
					Items:            m.Items,
					ContextItems:     m.ContextItems,
					ComposerDocument: m.ComposerDocument,
				})
				replies = append(replies, repItem)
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
		rootObj := map[string]any{
			"id":              rootMsg.ID,
			"seq":             rootMsg.Seq,
			"createdAt":       rootMsg.CreatedAt,
			"author":          map[string]any{"kind": rootMsg.AuthorKind, "id": rootMsg.AuthorID, "name": rootMsg.AuthorName},
			"text":            rootMsg.Text,
			"mentionedBotIds": mentioned,
			"attachments":     []map[string]any{},
			"kind":            "post",
			"summary": map[string]any{
				"replyCount":       len(replies),
				"latestReply":      latestReply,
				"hasUnreadReplies": false,
			},
		}
		AttachComposerFields(rootObj, e.dataDir, ch.ChannelID, &BotMessageRequest{
			Items:            rootMsg.Items,
			ContextItems:     rootMsg.ContextItems,
			ComposerDocument: rootMsg.ComposerDocument,
		})
		view.write(w, map[string]any{
			"channelId":        ch.ChannelID,
			"epoch":            ch.Epoch,
			"revision":         ch.Revision,
			"readThrough":      len(ch.Messages),
			"deliveredThrough": len(ch.Messages),
			"visibleFence":     nil,
			"nextCursor":       nil,
			"newerCursor":      nil,
			"root":             rootObj,
			"items":            replies,
		})
		return
	}

	bot, ok := e.resolveBotForChannelID(r.Context(), channelID)
	if !ok {
		if bridge := e.UnifiedIMBridge(); bridge != nil && bridge.HasConversation(r.Context(), channelID) {
			page, err := view.read(r.Context(), bridge)
			if err != nil {
				writeError(w, err)
				return
			}
			view.write(w, page)
			return
		}
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "channel not found"})
		return
	}
	botTitle := strings.TrimSpace(bot.Name)
	if botTitle == "" {
		botTitle = bot.ID
	}
	view.write(w, map[string]any{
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

func (e *Engine) handleUpdatePAChannel(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name  *string `json:"name"`
		Topic *string `json:"topic"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid request"})
		return
	}
	if body.Name != nil && strings.TrimSpace(*body.Name) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "name is required"})
		return
	}
	if body.Name != nil {
		if ch, ok := e.loadLocalGroupChannel(r.Context(), r.PathValue("channelId")); ok {
			ch.Title = strings.TrimSpace(*body.Name)
			if err := e.saveLocalGroupChannel(r.Context(), ch); err != nil {
				writeError(w, err)
				return
			}
		}
	}
	_, err := e.db.Writer().ExecContext(r.Context(), `
		UPDATE im_conversations SET
			name = COALESCE(?, name), topic = COALESCE(?, topic), updated_at = datetime('now')
		WHERE id = ? AND kind = 'channel'
	`, body.Name, body.Topic, r.PathValue("channelId"))
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (e *Engine) handleSearchPAChannelMessages(w http.ResponseWriter, r *http.Request) {
	query := strings.TrimSpace(r.URL.Query().Get("q"))
	if query == "" {
		writeJSON(w, http.StatusOK, map[string]any{"items": []any{}})
		return
	}
	rows, err := e.db.Reader().QueryContext(r.Context(), `
		SELECT m.id, COALESCE(sender.display_name, m.sender_member_id), m.created_at, m.body, m.root_id
		FROM im_messages AS m
		LEFT JOIN im_members AS sender ON sender.id = m.sender_member_id
		WHERE m.conversation_id = ? AND instr(lower(m.body), lower(?)) > 0
		ORDER BY m.created_at DESC, m.rowid DESC LIMIT 100
	`, r.PathValue("channelId"), query)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	defer rows.Close()
	items := make([]map[string]any, 0)
	for rows.Next() {
		var entryID, sender, timestamp, snippet string
		var rootID sql.NullString
		if err := rows.Scan(&entryID, &sender, &timestamp, &snippet, &rootID); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
		item := map[string]any{"entryId": entryID, "sender": sender, "timestamp": timestamp, "snippet": snippet, "rootId": nil}
		if rootID.Valid {
			item["rootId"] = rootID.String
		}
		items = append(items, item)
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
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
		if text == "" && (len(req.Items) == 0 || len(req.ContextItems) > 0) {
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
		if len(mentioned) == 0 && len(botIDsCopy) == 1 && e.CanAutoWake(r.Context(), botIDsCopy[0]) {
			wakeTargets[botIDsCopy[0]] = true
		}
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
				IMWake:  true,
				OwnerIM: true,
				Text:    req.Text, Key: req.Key, Items: req.Items, ContextItems: req.ContextItems, ComposerDocument: req.ComposerDocument,
				TurnSource:           turnSrc,
				TriggerMsgID:         entryID,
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
	req.IMWake = true
	req.Busy = "steer_or_queue"
	req.AllowOwnerDMWorkerSteer = true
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
		if !im.ValidReactionEmoji(emoji) {
			writeError(w, ErrInvalidArgument)
			return
		}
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

type followedThreadMutation struct {
	ChannelID string `json:"channelId"`
	Epoch     string `json:"epoch"`
	RootID    string `json:"rootId"`
	Following bool   `json:"following"`
}

func followedThreadRevision(page map[string]any) int {
	revision, _ := page["revision"].(int)
	return revision
}

func (e *Engine) handleListFollowedThreads(w http.ResponseWriter, r *http.Request) {
	bridge := e.UnifiedIMBridge()
	if bridge == nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "followed threads unavailable"})
		return
	}
	entries, err := e.conversationEntries(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	page, err := followedPage(r.Context(), bridge, entries)
	if err != nil {
		writeError(w, err)
		return
	}
	rows, _ := page["items"].([]map[string]any)
	markers := map[string]followedThreadMutation{}
	configRows, err := e.db.Reader().QueryContext(r.Context(), `SELECT key, value FROM config WHERE key LIKE 'pa_followed:%'`)
	if err != nil {
		writeError(w, err)
		return
	}
	for configRows.Next() {
		var key, raw string
		var marker followedThreadMutation
		if configRows.Scan(&key, &raw) == nil && json.Unmarshal([]byte(raw), &marker) == nil {
			markers[marker.ChannelID+"\x00"+marker.RootID] = marker
		}
	}
	_ = configRows.Close()
	byID := map[string]map[string]any{}
	for _, row := range rows {
		channelID, _ := row["channelId"].(string)
		root, _ := row["root"].(map[string]any)
		rootID, _ := root["id"].(string)
		byID[channelID+"\x00"+rootID] = row
	}
	addQuestionThreads(r.Context(), bridge, byID, entries)
	for id, marker := range markers {
		if !marker.Following {
			delete(byID, id)
			continue
		}
		if row, ok := byID[id]; ok {
			row["followedReason"] = "manual"
			continue
		}
		row, err := bridge.GetFollowedThread(r.Context(), marker.RootID)
		if err != nil {
			continue
		}
		channelID, _ := row["channelId"].(string)
		if channelID == marker.ChannelID {
			row["followedReason"] = "manual"
			byID[id] = row
		}
	}
	items := make([]map[string]any, 0, len(byID))
	unreadThreadCount := 0
	for _, row := range byID {
		items = append(items, row)
		root, _ := row["root"].(map[string]any)
		summary, _ := root["summary"].(map[string]any)
		if unread, _ := summary["hasUnreadReplies"].(bool); unread {
			unreadThreadCount++
		}
	}
	sort.Slice(items, func(i, j int) bool {
		leftAt, _ := items[i]["lastActivityAt"].(int64)
		rightAt, _ := items[j]["lastActivityAt"].(int64)
		if leftAt != rightAt {
			return leftAt > rightAt
		}
		leftChannel, _ := items[i]["channelId"].(string)
		rightChannel, _ := items[j]["channelId"].(string)
		if leftChannel != rightChannel {
			return leftChannel < rightChannel
		}
		leftRoot, _ := items[i]["root"].(map[string]any)
		rightRoot, _ := items[j]["root"].(map[string]any)
		leftID, _ := leftRoot["id"].(string)
		rightID, _ := rightRoot["id"].(string)
		return leftID < rightID
	})
	limit := parseIntQuery(r, "limit", 50)
	if limit < 1 || limit > 100 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid limit"})
		return
	}
	offset := 0
	if raw := strings.TrimSpace(r.URL.Query().Get("cursor")); raw != "" {
		offset, err = strconv.Atoi(raw)
		if err != nil || offset < 0 || offset > len(items) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid cursor"})
			return
		}
	}
	end := min(offset+limit, len(items))
	var nextCursor any
	if end < len(items) {
		nextCursor = strconv.Itoa(end)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"revision":          followedThreadRevision(page),
		"unreadThreadCount": unreadThreadCount,
		"items":             items[offset:end],
		"nextCursor":        nextCursor,
	})
}

func (e *Engine) handlePutFollowedThreads(w http.ResponseWriter, r *http.Request) {
	var env struct {
		IdempotencyKey string                 `json:"idempotency_key"`
		Params         followedThreadMutation `json:"params"`
	}
	if err := decodeJSONBody(r, &env); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	if strings.TrimSpace(env.IdempotencyKey) == "" || strings.TrimSpace(env.Params.ChannelID) == "" || strings.TrimSpace(env.Params.RootID) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "idempotency_key, channelId and rootId are required"})
		return
	}
	bridge := e.UnifiedIMBridge()
	if bridge == nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "followed threads unavailable"})
		return
	}
	paramsJSON, _ := json.Marshal(env.Params)
	receiptKey := "pa_followed_receipt:" + env.IdempotencyKey
	var oldStored string
	err := e.db.Reader().QueryRowContext(r.Context(), `SELECT value FROM config WHERE key = ?`, receiptKey).Scan(&oldStored)
	if err == nil {
		var old struct {
			Params  followedThreadMutation `json:"params"`
			Receipt map[string]any         `json:"receipt"`
		}
		if json.Unmarshal([]byte(oldStored), &old) == nil {
			current, _ := json.Marshal(old.Params)
			if string(current) != string(paramsJSON) {
				writeJSON(w, http.StatusConflict, map[string]string{"error": "conflicting follow key"})
				return
			}
			writeJSON(w, http.StatusOK, old.Receipt)
			return
		}
	}
	if !e.IsQuestionRoot(r.Context(), env.Params.ChannelID, env.Params.RootID) {
		if _, err := bridge.GetFollowedThread(r.Context(), env.Params.RootID); err != nil {
			writeError(w, err)
			return
		}
	}
	page, err := bridge.ListFollowedThreads(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	revision := followedThreadRevision(page) + 1
	if env.Params.Epoch == "" {
		env.Params.Epoch = "1"
	}
	paramsJSON, _ = json.Marshal(env.Params)
	receipt := map[string]any{
		"channelId": env.Params.ChannelID,
		"epoch":     env.Params.Epoch,
		"rootId":    env.Params.RootID,
		"following": env.Params.Following,
		"revision":  revision,
	}
	stored, _ := json.Marshal(map[string]any{"params": env.Params, "receipt": receipt})
	tx, err := e.db.Writer().BeginTx(r.Context(), nil)
	if err != nil {
		writeError(w, err)
		return
	}
	defer func() { _ = tx.Rollback() }()
	for key, value := range map[string]string{
		"pa_followed:" + env.Params.ChannelID + ":" + env.Params.RootID: string(paramsJSON),
		receiptKey: string(stored),
	} {
		if _, err := tx.ExecContext(r.Context(), `
			INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
			ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
		`, key, value); err != nil {
			writeError(w, err)
			return
		}
	}
	if err := tx.Commit(); err != nil {
		writeError(w, err)
		return
	}
	if notifier, ok := bridge.(interface{ NotifyOwnerChange(string, string) }); ok {
		notifier.NotifyOwnerChange("message", env.Params.ChannelID)
	}
	writeJSON(w, http.StatusOK, receipt)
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

// AssistantTurnReply is ExtractAssistantTurnReply for a caller that has to know whether the text is
// complete. A turn that is gone is an error, too: nobody can tell what it said.
func (e *Engine) AssistantTurnReply(ctx context.Context, turnID string) (string, error) {
	if err := e.db.Reader().QueryRowContext(ctx, `SELECT id FROM turns WHERE id = ?`, turnID).Scan(&turnID); err != nil {
		return "", fmt.Errorf("read turn: %w", err)
	}
	rows, err := e.db.Reader().QueryContext(ctx, `
		SELECT id,COALESCE(turn_id,''),COALESCE(call_id,''),type,data,created_at FROM events
		WHERE turn_id = ? AND session_id = (SELECT session_id FROM turns WHERE id = ?)
		ORDER BY COALESCE(sequence, rowid) ASC, rowid ASC
	`, turnID, turnID)
	if err != nil {
		return "", err
	}
	defer rows.Close()
	text := e.assembleTurnReply(ctx, rows)
	if err := cmp.Or(rows.Err(), ctx.Err()); err != nil {
		return "", err
	}
	return text, nil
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
	return e.assembleTurnReply(ctx, rows)
}

func (e *Engine) assembleTurnReply(ctx context.Context, rows *sql.Rows) string {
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
	defer e.botTurnEnded(ctx, botID)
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

const (
	maxChannelAttachmentBytes = 25 * 1024 * 1024
	maxAttachmentRefLen       = 128
	maxAttachmentNameLen      = 512
)

func validAttachmentRef(ref string) bool {
	if ref == "" || len(ref) > maxAttachmentRefLen {
		return false
	}
	if ref == "." || ref == ".." {
		return false
	}
	return !strings.ContainsAny(ref, "/\\\x00")
}

func validChannelPathSegment(channelID string) bool {
	if channelID == "" || len(channelID) > maxAttachmentRefLen {
		return false
	}
	if channelID == "." || channelID == ".." {
		return false
	}
	return !strings.ContainsAny(channelID, "/\\\x00")
}

func sanitizeChannelAttachmentFilename(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	raw = strings.ReplaceAll(raw, "\\", "/")
	base := filepath.Base(raw)
	base = strings.TrimSpace(base)
	if base == "" || base == "." || base == ".." {
		base = "attachment.bin"
	}
	var b strings.Builder
	b.Grow(len(base))
	for _, r := range base {
		switch {
		case r < 0x20 || r == 0x7f:
			continue
		case r == ' ' || r == '\t' || r == '/' || r == '\\' || r == ':' || r == '*' || r == '?' || r == '"' || r == '<' || r == '>' || r == '|':
			b.WriteByte('_')
		default:
			b.WriteRune(r)
		}
	}
	clean := strings.TrimSpace(b.String())
	if clean == "" || clean == "." || clean == ".." {
		clean = "attachment.bin"
	}
	// Leave room for "<uuid8>-" prefix within 128-byte ref limit.
	const maxBaseBytes = 110
	if len(clean) > maxBaseBytes {
		ext := filepath.Ext(clean)
		if len(ext) > 16 {
			ext = ""
		}
		stemMax := maxBaseBytes - len(ext)
		if stemMax < 1 {
			stemMax = 1
		}
		stem := utf8Prefix(strings.TrimSuffix(clean, ext), stemMax)
		clean = stem + ext
	}
	if !validAttachmentRef(clean) {
		return "", fmt.Errorf("%w: invalid attachment filename", ErrInvalidArgument)
	}
	return clean, nil
}

func stripMIMEParams(ct string) string {
	ct = strings.TrimSpace(ct)
	if idx := strings.IndexByte(ct, ';'); idx >= 0 {
		ct = ct[:idx]
	}
	return strings.ToLower(strings.TrimSpace(ct))
}

func isSafeInlineImageMIME(ct string) bool {
	switch stripMIMEParams(ct) {
	case "image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/tiff", "image/avif":
		return true
	default:
		return false
	}
}

func nativeImageMIMEByExt(path string) string {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".gif":
		return "image/gif"
	case ".webp":
		return "image/webp"
	case ".bmp":
		return "image/bmp"
	case ".tif", ".tiff":
		return "image/tiff"
	case ".avif":
		return "image/avif"
	default:
		return ""
	}
}

func detectSafeAttachmentMIME(headerCT, filename string, sample []byte) string {
	if clean := stripMIMEParams(headerCT); clean != "" && clean != "application/octet-stream" {
		return clean
	}
	if extMIME := stripMIMEParams(mime.TypeByExtension(filepath.Ext(filename))); extMIME != "" {
		return extMIME
	}
	if len(sample) > 0 {
		if sniff := stripMIMEParams(http.DetectContentType(sample)); sniff != "" {
			return sniff
		}
	}
	return "application/octet-stream"
}

func ownerPathItemRef(index int, path string) string {
	h := sha256.Sum256([]byte(fmt.Sprintf("%d\x00%s", index, path)))
	return "path-" + hex.EncodeToString(h[:])[:24]
}

func isManagedAttachmentPath(dataDir, rawPath string) (storeKind, ownerID, base string, ok bool) {
	if strings.TrimSpace(dataDir) == "" || strings.TrimSpace(rawPath) == "" {
		return "", "", "", false
	}
	cleanTarget := filepath.Clean(rawPath)
	roots := []string{filepath.Clean(dataDir)}
	if evalRoot, err := filepath.EvalSymlinks(dataDir); err == nil {
		evalRoot = filepath.Clean(evalRoot)
		if evalRoot != roots[0] {
			roots = append(roots, evalRoot)
		}
	}
	targets := []string{cleanTarget}
	if evalParent, err := filepath.EvalSymlinks(filepath.Dir(cleanTarget)); err == nil {
		evalTarget := filepath.Join(evalParent, filepath.Base(cleanTarget))
		if evalTarget != cleanTarget {
			targets = append(targets, evalTarget)
		}
	}
	for _, root := range roots {
		for _, target := range targets {
			rel, err := filepath.Rel(root, target)
			if err != nil || rel == "." || strings.HasPrefix(rel, "..") {
				continue
			}
			segs := strings.Split(filepath.ToSlash(rel), "/")
			switch {
			case len(segs) == 4 && segs[0] == "channels" && segs[2] == "attachments":
				if validChannelPathSegment(segs[1]) && validAttachmentRef(segs[3]) {
					return "channel", segs[1], segs[3], true
				}
			case len(segs) == 4 && segs[0] == "attachments" && segs[1] == "channels":
				if validChannelPathSegment(segs[2]) && validAttachmentRef(segs[3]) {
					return "legacy_channel", segs[2], segs[3], true
				}
			case len(segs) == 3 && segs[0] == "attachments":
				if validChannelPathSegment(segs[1]) && validAttachmentRef(segs[2]) {
					return "session", segs[1], segs[2], true
				}
			case len(segs) == 4 && segs[0] == "bots" && segs[2] == "attachments":
				if validChannelPathSegment(segs[1]) && validAttachmentRef(segs[3]) {
					return "bot", segs[1], segs[3], true
				}
			}
		}
	}
	return "", "", "", false
}

func isInsideAnyAttachmentStore(dataDir, realPath string) bool {
	if strings.TrimSpace(dataDir) == "" || strings.TrimSpace(realPath) == "" {
		return false
	}
	cleanTarget := filepath.Clean(realPath)
	roots := []string{filepath.Clean(dataDir)}
	if evalRoot, err := filepath.EvalSymlinks(dataDir); err == nil {
		evalRoot = filepath.Clean(evalRoot)
		if evalRoot != roots[0] {
			roots = append(roots, evalRoot)
		}
	}
	for _, root := range roots {
		rel, err := filepath.Rel(root, cleanTarget)
		if err != nil || rel == "." || strings.HasPrefix(rel, "..") {
			continue
		}
		sl := filepath.ToSlash(rel)
		if sl == "attachments" || strings.HasPrefix(sl, "attachments/") ||
			sl == "channels" || strings.HasPrefix(sl, "channels/") ||
			sl == "bots" || strings.HasPrefix(sl, "bots/") {
			return true
		}
	}
	return false
}

type projectedComposerAttachment struct {
	ref  string
	name string
	kind string
	path string
	mime string
}

func projectComposerAttachmentEntries(dataDir string, items []map[string]any) []projectedComposerAttachment {
	if len(items) == 0 {
		return nil
	}
	out := make([]projectedComposerAttachment, 0, len(items))
	seen := make(map[string]bool, len(items))
	for i, item := range items {
		if item == nil {
			continue
		}
		typ, _ := item["type"].(string)
		kind := ""
		switch typ {
		case "localImage":
			kind = "image"
		case "localFile":
			kind = "file"
		default:
			if k, ok := item["kind"].(string); ok && (k == "image" || k == "file") {
				kind = k
			} else {
				continue
			}
		}
		pathVal, _ := item["path"].(string)
		pathVal = strings.TrimSpace(pathVal)
		nameVal, _ := item["name"].(string)
		nameVal = strings.TrimSpace(nameVal)
		mimeVal, _ := item["mime"].(string)
		mimeVal = strings.TrimSpace(mimeVal)
		explicitRef, _ := item["ref"].(string)
		explicitRef = strings.TrimSpace(explicitRef)

		ref := ""
		if validAttachmentRef(explicitRef) {
			ref = explicitRef
		} else if pathVal != "" {
			if _, _, base, ok := isManagedAttachmentPath(dataDir, pathVal); ok && validAttachmentRef(base) {
				ref = base
			} else {
				ref = ownerPathItemRef(i, pathVal)
			}
		}
		if ref == "" || seen[ref] {
			continue
		}
		seen[ref] = true
		if nameVal == "" && pathVal != "" {
			nameVal = filepath.Base(pathVal)
		}
		if nameVal == "" {
			nameVal = ref
		}
		nameVal = utf8Prefix(nameVal, maxAttachmentNameLen)
		out = append(out, projectedComposerAttachment{
			ref:  ref,
			name: nameVal,
			kind: kind,
			path: pathVal,
			mime: mimeVal,
		})
	}
	return out
}

// ProjectComposerAttachments maps stored composer InputItems into the strict
// @gian/shared attachment reference shape: { ref, name, kind }.
func ProjectComposerAttachments(dataDir, _ string, items []map[string]any) []map[string]any {
	entries := projectComposerAttachmentEntries(dataDir, items)
	if len(entries) == 0 {
		return []map[string]any{}
	}
	out := make([]map[string]any, 0, len(entries))
	for _, entry := range entries {
		out = append(out, map[string]any{
			"ref":  entry.ref,
			"name": entry.name,
			"kind": entry.kind,
		})
	}
	return out
}

// ValidComposerDocument reports whether doc satisfies @gian/shared normalizeComposerDocument's
// top-level version=1 and segments-array requirements.
func ValidComposerDocument(doc map[string]any) bool {
	if len(doc) == 0 {
		return false
	}
	switch v := doc["version"].(type) {
	case float64:
		if v != 1 {
			return false
		}
	case int:
		if v != 1 {
			return false
		}
	case int64:
		if v != 1 {
			return false
		}
	default:
		return false
	}
	_, ok := doc["segments"].([]any)
	return ok
}

// ComposerDocHasText reports whether a composer_document carries any non-empty text segment.
func ComposerDocHasText(doc map[string]any) bool {
	if !ValidComposerDocument(doc) {
		return false
	}
	segs, _ := doc["segments"].([]any)
	for _, raw := range segs {
		seg, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		if t, _ := seg["type"].(string); t == "text" {
			if txt, _ := seg["text"].(string); strings.TrimSpace(txt) != "" {
				return true
			}
		}
	}
	return false
}

// AttachComposerFields hydrates strict attachments, context_items, and composer_document
// onto a projected PA conversation message map.
func AttachComposerFields(item map[string]any, dataDir, channelID string, req *BotMessageRequest) {
	if req == nil {
		if _, exists := item["attachments"]; !exists {
			item["attachments"] = []map[string]any{}
		}
		return
	}
	item["attachments"] = ProjectComposerAttachments(dataDir, channelID, req.Items)
	if len(req.ContextItems) > 0 {
		item["context_items"] = req.ContextItems
	}
	if ValidComposerDocument(req.ComposerDocument) {
		item["composer_document"] = req.ComposerDocument
	}
}

func extractDirectTextFromMap(m map[string]any) string {
	if m == nil {
		return ""
	}
	for _, k := range []string{"text", "message", "body"} {
		if s, ok := m[k].(string); ok && strings.TrimSpace(s) != "" {
			return s
		}
	}
	return ""
}

func extractDirectTextFromRawPayload(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var m map[string]any
	if json.Unmarshal(raw, &m) != nil || m == nil {
		return ""
	}
	return extractDirectTextFromMap(m)
}

func toMapSlice(raw any) []map[string]any {
	switch list := raw.(type) {
	case []map[string]any:
		return list
	case []any:
		out := make([]map[string]any, 0, len(list))
		for _, el := range list {
			if m, ok := el.(map[string]any); ok {
				out = append(out, m)
			}
		}
		return out
	default:
		return nil
	}
}

func extractComposerFromMap(m map[string]any) *BotMessageRequest {
	if m == nil {
		return nil
	}
	items := toMapSlice(m["items"])
	if len(items) == 0 {
		items = toMapSlice(m["attachments"])
	}
	ctxItems := toMapSlice(m["context_items"])
	if len(ctxItems) == 0 {
		ctxItems = toMapSlice(m["contextItems"])
	}
	doc, _ := m["composer_document"].(map[string]any)
	if doc == nil {
		doc, _ = m["composerDocument"].(map[string]any)
	}
	if len(items) == 0 && len(ctxItems) == 0 && !ValidComposerDocument(doc) {
		return nil
	}
	return &BotMessageRequest{
		Items:            items,
		ContextItems:     ctxItems,
		ComposerDocument: doc,
	}
}

func extractComposerFromRawPayload(raw json.RawMessage) *BotMessageRequest {
	if len(raw) == 0 {
		return nil
	}
	var m map[string]any
	if json.Unmarshal(raw, &m) != nil || m == nil {
		return nil
	}
	return extractComposerFromMap(m)
}

func openRootChain(baseDir string, segments ...string) (*os.Root, error) {
	root, err := os.OpenRoot(baseDir)
	if err != nil {
		return nil, err
	}
	cur := root
	for _, seg := range segments {
		if !validChannelPathSegment(seg) {
			_ = cur.Close()
			return nil, fmt.Errorf("%w: invalid path segment", ErrInvalidArgument)
		}
		info, lErr := cur.Lstat(seg)
		if lErr != nil {
			_ = cur.Close()
			return nil, lErr
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			_ = cur.Close()
			return nil, os.ErrNotExist
		}
		next, oErr := cur.OpenRoot(seg)
		_ = cur.Close()
		if oErr != nil {
			return nil, oErr
		}
		cur = next
	}
	return cur, nil
}

func ensureRootChain(baseDir string, segments ...string) (*os.Root, error) {
	if err := os.MkdirAll(baseDir, 0o700); err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(baseDir)
	if err != nil {
		return nil, err
	}
	cur := root
	for _, seg := range segments {
		if !validChannelPathSegment(seg) {
			_ = cur.Close()
			return nil, fmt.Errorf("%w: invalid path segment", ErrInvalidArgument)
		}
		if info, lErr := cur.Lstat(seg); lErr != nil {
			if !os.IsNotExist(lErr) {
				_ = cur.Close()
				return nil, lErr
			}
			if mkErr := cur.Mkdir(seg, 0o700); mkErr != nil && !os.IsExist(mkErr) {
				_ = cur.Close()
				return nil, mkErr
			}
		} else if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			_ = cur.Close()
			return nil, fmt.Errorf("%w: attachment directory is not a regular directory", ErrPermissionDenied)
		}
		next, oErr := cur.OpenRoot(seg)
		_ = cur.Close()
		if oErr != nil {
			return nil, oErr
		}
		cur = next
	}
	return cur, nil
}

func serveRootAttachmentFile(w http.ResponseWriter, root *os.Root, filename, preferredMIME, cacheControl string) (bool, int) {
	if !validAttachmentRef(filename) {
		return false, http.StatusBadRequest
	}
	linfo, err := root.Lstat(filename)
	if err != nil || linfo.Mode()&os.ModeSymlink != 0 || !linfo.Mode().IsRegular() {
		return false, http.StatusNotFound
	}
	f, err := root.OpenFile(filename, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return false, http.StatusNotFound
	}
	defer func() { _ = f.Close() }()

	fi, err := f.Stat()
	if err != nil || !fi.Mode().IsRegular() {
		return false, http.StatusNotFound
	}
	if fi.Size() > maxChannelAttachmentBytes {
		return false, http.StatusRequestEntityTooLarge
	}
	var head [512]byte
	n, _ := io.ReadFull(f, head[:])
	ct := detectSafeAttachmentMIME(preferredMIME, filename, head[:n])
	w.Header().Set("Content-Type", ct)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if cacheControl != "" {
		w.Header().Set("Cache-Control", cacheControl)
	}
	if !isSafeInlineImageMIME(ct) {
		w.Header().Set("Content-Disposition", "attachment")
	}
	w.WriteHeader(http.StatusOK)
	if n > 0 {
		_, _ = w.Write(head[:n])
	}
	remaining := int64(maxChannelAttachmentBytes) - int64(n)
	if remaining > 0 {
		_, _ = io.Copy(w, io.LimitReader(f, remaining))
	}
	return true, http.StatusOK
}

func (e *Engine) handleUploadPAChannelAttachment(w http.ResponseWriter, r *http.Request) {
	channelID := strings.TrimSpace(r.PathValue("channelId"))
	if !validChannelPathSegment(channelID) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid channelId"})
		return
	}
	// Verify channel exists across local group channels, bot DMs, or Unified IM conversations.
	_, isLocalGroup := e.loadLocalGroupChannel(r.Context(), channelID)
	_, isLocalDM := e.resolveBotForChannelID(r.Context(), channelID)
	bridge := e.UnifiedIMBridge()
	isIMConv := bridge != nil && bridge.HasConversation(r.Context(), channelID)
	if !isLocalGroup && !isLocalDM && !isIMConv {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "channel not found"})
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, maxChannelAttachmentBytes+64*1024)
	var data []byte
	var rawName string
	var headerMIME string

	ct := r.Header.Get("Content-Type")
	if strings.HasPrefix(ct, "multipart/form-data") {
		if err := r.ParseMultipartForm(maxChannelAttachmentBytes); err != nil {
			var maxErr *http.MaxBytesError
			if errors.As(err, &maxErr) || strings.Contains(err.Error(), "request body too large") || strings.Contains(err.Error(), "too large") {
				writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "file too large"})
				return
			}
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid multipart upload"})
			return
		}
		file, hdr, err := r.FormFile("file")
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "file field required"})
			return
		}
		defer func() { _ = file.Close() }()
		rawName = hdr.Filename
		headerMIME = hdr.Header.Get("Content-Type")
		data, err = io.ReadAll(io.LimitReader(file, maxChannelAttachmentBytes+1))
		if err != nil || len(data) > maxChannelAttachmentBytes {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "file too large"})
			return
		}
	} else {
		rawName = r.URL.Query().Get("filename")
		if rawName == "" {
			rawName = "attachment-" + uuid.NewString()[:8] + ".bin"
		}
		headerMIME = ct
		var err error
		data, err = io.ReadAll(io.LimitReader(r.Body, maxChannelAttachmentBytes+1))
		if err != nil || len(data) > maxChannelAttachmentBytes {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "file too large"})
			return
		}
	}

	safeName, err := sanitizeChannelAttachmentFilename(rawName)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	displayName := strings.TrimSpace(filepath.Base(strings.ReplaceAll(rawName, "\\", "/")))
	if displayName == "" || displayName == "." || displayName == ".." {
		displayName = safeName
	}
	displayName = utf8Prefix(displayName, maxAttachmentNameLen)

	storedName := uuid.NewString()[:8] + "-" + safeName
	root, err := ensureRootChain(e.dataDir, "channels", channelID, "attachments")
	if err != nil {
		writeError(w, err)
		return
	}
	defer func() { _ = root.Close() }()

	f, err := root.OpenFile(storedName, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		writeError(w, err)
		return
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		_ = root.Remove(storedName)
		writeError(w, err)
		return
	}
	if err := f.Close(); err != nil {
		writeError(w, err)
		return
	}

	mimeType := detectSafeAttachmentMIME(headerMIME, storedName, data)
	storagePath := filepath.Join(e.dataDir, "channels", channelID, "attachments", storedName)
	writeJSON(w, http.StatusCreated, map[string]any{
		"id":   storedName,
		"ref":  storedName,
		"path": storagePath,
		"name": displayName,
		"size": len(data),
		"mime": mimeType,
	})
}

func (e *Engine) lookupBotDMEntryComposer(ctx context.Context, bot Bot, entryID string) (*BotMessageRequest, bool) {
	if bot.SessionID != "" {
		var kind, raw string
		err := e.db.Reader().QueryRowContext(ctx,
			`SELECT type, data FROM events WHERE session_id = ? AND id = ? LIMIT 1`,
			bot.SessionID, entryID,
		).Scan(&kind, &raw)
		if err == nil && raw != "" {
			store := session.NewEventStore(e.db, nil)
			if rec, dErr := store.DecodeStoredEvent(ctx, entryID, kind, raw); dErr == nil {
				data := rec.Data
				if rec.Display != nil && rec.Display.Type != "user_message" {
					data = rec.Display.Data
				}
				return extractComposerFromMap(data), true
			}
			var m map[string]any
			if json.Unmarshal([]byte(raw), &m) == nil {
				return extractComposerFromMap(m), true
			}
			return nil, true
		}
	}
	items, _, _, err := e.queryEventsPage(ctx, `WHERE bot_id = ? AND id = ?`, []any{bot.ID, entryID}, 0, 1)
	if err == nil && len(items) > 0 {
		return extractComposerFromRawPayload(items[0].Payload), true
	}
	return nil, false
}

func (e *Engine) handleGetPAChannelEntryAttachment(w http.ResponseWriter, r *http.Request) {
	channelID := strings.TrimSpace(r.PathValue("channelId"))
	entryID := strings.TrimSpace(r.PathValue("entryId"))
	ref := strings.TrimSpace(r.PathValue("ref"))
	if !validChannelPathSegment(channelID) || entryID == "" || !validAttachmentRef(ref) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid attachment reference"})
		return
	}

	var (
		composer     *BotMessageRequest
		foundEntry   bool
		memberBotIDs []string
	)
	if ch, ok := e.loadLocalGroupChannel(r.Context(), channelID); ok {
		memberBotIDs = append(memberBotIDs, ch.BotIDs...)
		for i := range ch.Messages {
			if ch.Messages[i].ID == entryID {
				foundEntry = true
				composer = &BotMessageRequest{
					Items:            ch.Messages[i].Items,
					ContextItems:     ch.Messages[i].ContextItems,
					ComposerDocument: ch.Messages[i].ComposerDocument,
				}
				break
			}
		}
	} else if bridge := e.UnifiedIMBridge(); bridge != nil && bridge.HasConversation(r.Context(), channelID) {
		var err error
		composer, foundEntry, err = bridge.GetEntryComposer(r.Context(), channelID, entryID)
		if err != nil {
			writeError(w, err)
			return
		}
		if ids, mErr := bridge.ChannelMemberBotIDs(r.Context(), channelID); mErr == nil {
			memberBotIDs = append(memberBotIDs, ids...)
		}
	} else if bot, ok := e.resolveBotForChannelID(r.Context(), channelID); ok {
		memberBotIDs = append(memberBotIDs, bot.ID)
		composer, foundEntry = e.lookupBotDMEntryComposer(r.Context(), bot, entryID)
	} else {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "channel not found"})
		return
	}

	if !foundEntry || composer == nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "attachment not found"})
		return
	}

	projected := projectComposerAttachmentEntries(e.dataDir, composer.Items)
	var matched *projectedComposerAttachment
	for i := range projected {
		if projected[i].ref == ref {
			matched = &projected[i]
			break
		}
	}
	if matched == nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "attachment not associated with entry"})
		return
	}

	allowedBots := make(map[string]bool, len(memberBotIDs))
	allowedSessions := make(map[string]bool, len(memberBotIDs))
	for _, bid := range memberBotIDs {
		bid = strings.TrimSpace(bid)
		if bid == "" {
			continue
		}
		allowedBots[bid] = true
		if bot, err := e.GetBot(r.Context(), bid); err == nil && strings.TrimSpace(bot.SessionID) != "" {
			allowedSessions[strings.TrimSpace(bot.SessionID)] = true
		}
	}

	const immutableCache = "private, max-age=31536000, immutable"

	// 1. Managed Host attachment store path (strictly verified against channel/session/bot ownership).
	if matched.path != "" {
		if storeKind, ownerID, base, ok := isManagedAttachmentPath(e.dataDir, matched.path); ok {
			var root *os.Root
			var err error
			switch storeKind {
			case "channel":
				if ownerID != channelID {
					writeJSON(w, http.StatusNotFound, map[string]string{"error": "attachment not found"})
					return
				}
				root, err = openRootChain(e.dataDir, "channels", channelID, "attachments")
			case "legacy_channel":
				if ownerID != channelID {
					writeJSON(w, http.StatusNotFound, map[string]string{"error": "attachment not found"})
					return
				}
				root, err = openRootChain(e.dataDir, "attachments", "channels", channelID)
			case "session":
				if !allowedSessions[ownerID] {
					writeJSON(w, http.StatusNotFound, map[string]string{"error": "attachment not found"})
					return
				}
				root, err = openRootChain(e.dataDir, "attachments", ownerID)
			case "bot":
				if !allowedBots[ownerID] {
					writeJSON(w, http.StatusNotFound, map[string]string{"error": "attachment not found"})
					return
				}
				root, err = openRootChain(e.dataDir, "bots", ownerID, "attachments")
			}
			if err != nil {
				writeJSON(w, http.StatusNotFound, map[string]string{"error": "attachment not found"})
				return
			}
			defer func() { _ = root.Close() }()
			if served, status := serveRootAttachmentFile(w, root, base, matched.mime, immutableCache); !served {
				writeJSON(w, status, map[string]string{"error": "attachment not found"})
			}
			return
		}
	}

	// 2. Explicit ref without path: search ONLY this channel's owned stores in priority order.
	if matched.path == "" {
		tryChain := func(segs ...string) bool {
			root, err := openRootChain(e.dataDir, segs...)
			if err != nil {
				return false
			}
			defer func() { _ = root.Close() }()
			served, _ := serveRootAttachmentFile(w, root, ref, matched.mime, immutableCache)
			return served
		}
		if tryChain("channels", channelID, "attachments") || tryChain("attachments", "channels", channelID) {
			return
		}
		for sid := range allowedSessions {
			if tryChain("attachments", sid) {
				return
			}
		}
		for bid := range allowedBots {
			if tryChain("bots", bid, "attachments") {
				return
			}
		}
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "attachment not found"})
		return
	}

	// 3. Path-forwarded local disk image (0.7 parity: images only, never foreign attachment stores).
	if !strings.HasPrefix(ref, "path-") {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "attachment not found"})
		return
	}
	if matched.kind != "image" || nativeImageMIMEByExt(matched.path) == "" {
		writeJSON(w, http.StatusUnsupportedMediaType, map[string]string{"error": "only image attachments can be read from disk paths"})
		return
	}
	realPath, err := filepath.EvalSymlinks(matched.path)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "attachment not found"})
		return
	}
	imgMIME := nativeImageMIMEByExt(realPath)
	if imgMIME == "" {
		writeJSON(w, http.StatusUnsupportedMediaType, map[string]string{"error": "only image attachments can be read from disk paths"})
		return
	}
	if isInsideAnyAttachmentStore(e.dataDir, realPath) {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "attachment not found"})
		return
	}
	fi, err := os.Stat(realPath)
	if err != nil || !fi.Mode().IsRegular() {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "attachment not found"})
		return
	}
	if fi.Size() > maxChannelAttachmentBytes {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "file too large"})
		return
	}
	f, err := os.Open(realPath)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "attachment not found"})
		return
	}
	defer func() { _ = f.Close() }()
	w.Header().Set("Content-Type", imgMIME)
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, io.LimitReader(f, maxChannelAttachmentBytes))
}
