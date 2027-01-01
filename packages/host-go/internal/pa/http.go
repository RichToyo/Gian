package pa

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/writeguard"
)

const maxHTTPBodyBytes = 1 << 20

// RegisterRoutes mounts all PA Bot CRUD, settings, asks, activity, tasks,
// jailed memory, and contract A12 channel/thread/background routes under both
// /api/pa/bots/* and /api/bots/* (01-ui-desktop-contract.md A12, PR #21, P1-21).
func (e *Engine) RegisterRoutes(mux *http.ServeMux) {
	// PA Global Settings & Route Preview
	mux.HandleFunc("GET /api/pa/telemetry", e.handleToolTelemetry)
	mux.HandleFunc("GET /api/pa/settings", e.handleGetSettings)
	mux.HandleFunc("PUT /api/pa/settings", e.handlePutSettings)
	mux.HandleFunc("GET /api/pa/routes", e.handlePreviewRoutes)

	// Register canonical /api/pa/bots/* AND /api/bots/* parity routes (P1-21).
	for _, prefix := range []string{"/api/pa/bots", "/api/bots"} {
		mux.HandleFunc("GET "+prefix, e.handleListBots)
		mux.HandleFunc("POST "+prefix, e.handleCreateBot)
		mux.HandleFunc("GET "+prefix+"/{id}", e.handleGetBot)
		mux.HandleFunc("PATCH "+prefix+"/{id}", e.handleUpdateBot)
		mux.HandleFunc("DELETE "+prefix+"/{id}", e.handleDeleteBot)

		mux.HandleFunc("POST "+prefix+"/{id}/pause", e.handlePauseBot)
		mux.HandleFunc("PUT "+prefix+"/{id}/external-channels", e.handleExternalChannels)
		mux.HandleFunc("PUT "+prefix+"/{id}/mcp-opt-outs", e.handleMCPOptOuts)
		mux.HandleFunc("POST "+prefix+"/{id}/conversation", e.handleEnsureConversation)
		mux.HandleFunc("POST "+prefix+"/{id}/messages", e.handleBotMessage)
		mux.HandleFunc("GET "+prefix+"/{id}/events", e.handleBotEvents)
		mux.HandleFunc("POST "+prefix+"/{id}/asks/{askId}/answer", e.handleAnswerAsk)
		mux.HandleFunc("POST "+prefix+"/{id}/work", e.handleOpenWork)
		e.registerLifecycleRoutes(mux, prefix)
		mux.HandleFunc("GET "+prefix+"/{id}/activity", e.handleBotActivity)
		mux.HandleFunc("GET "+prefix+"/{id}/tasks", e.handleListTasks)
		mux.HandleFunc("GET "+prefix+"/{id}/tasks/{taskId}", e.handleGetTask)
		mux.HandleFunc("GET "+prefix+"/{id}/tasks/{taskId}/projection", e.handleGetTask)
		mux.HandleFunc("GET "+prefix+"/{id}/tasks/{taskId}/activity", e.handleTaskActivity)
		mux.HandleFunc("GET "+prefix+"/{id}/memory", e.handleListMemory)
		mux.HandleFunc("GET "+prefix+"/{id}/memory/file", e.handleReadMemoryFile)
		mux.HandleFunc("PUT "+prefix+"/{id}/memory/file", e.handleWriteMemoryFile)

		// Contract A12 channel/thread/background/entries/reads/attachment routes (P1-15, P1-21).
		mux.HandleFunc("GET "+prefix+"/{id}/channel", e.handleBotChannelRead)
		mux.HandleFunc("GET "+prefix+"/{id}/channel/locate", e.handleBotChannelLocate)
		mux.HandleFunc("GET "+prefix+"/{id}/threads/{root}", e.handleBotThreadRead)
		mux.HandleFunc("POST "+prefix+"/{id}/threads/{root}/replies", e.handleBotThreadReply)
		mux.HandleFunc("GET "+prefix+"/{id}/background", e.handleBotBackgroundList)
		mux.HandleFunc("GET "+prefix+"/{id}/background/{entry}", e.handleBotBackgroundDetail)
		mux.HandleFunc("GET "+prefix+"/{id}/entries", e.handleBotEntriesBatch)
		mux.HandleFunc("POST "+prefix+"/{id}/entries/{entry}/retry", e.handleBotEntryRetry)
		mux.HandleFunc("PUT "+prefix+"/{id}/entries/{entry}/reactions/{emoji}", e.handleBotEntryReact(true))
		mux.HandleFunc("DELETE "+prefix+"/{id}/entries/{entry}/reactions/{emoji}", e.handleBotEntryReact(false))
		mux.HandleFunc("PUT "+prefix+"/{id}/reads/{scopeKey}", e.handleBotReadCursor)
		mux.HandleFunc("GET "+prefix+"/{id}/entries/{entryId}/attachments/{ref}", e.handleBotEntryAttachment)
	}

	mux.HandleFunc("POST /api/pa/jobs/{id}/cancel", e.handleCancelJob)

	// Legacy read compatibility for /api/pa/jobs (01-ui-desktop-contract.md Section 2.4)
	mux.HandleFunc("GET /api/pa/jobs", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"jobs": []any{}})
	})

	// Conversation directory & followed-threads routes (@gian/shared conversationRoutes).
	e.registerConversationDirectoryRoutes(mux)
}

func parseSingleQueryParam(values map[string][]string, key string) (string, bool, error) {
	raw, ok := values[key]
	if !ok {
		return "", false, nil
	}
	if len(raw) != 1 {
		return "", true, fmt.Errorf("duplicate %s query parameter", key)
	}
	return raw[0], true, nil
}

func parseCSVQueryParam(values map[string][]string, key string) []string {
	var out []string
	for _, raw := range values[key] {
		if strings.TrimSpace(raw) == "" {
			continue
		}
		for _, part := range strings.Split(raw, ",") {
			out = append(out, part)
		}
	}
	return out
}

func (e *Engine) handlePreviewRoutes(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	q := r.URL.Query()
	invalid := func(msg string) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": msg, "code": "invalid_argument"})
	}

	difficulty, hasDifficulty, err := parseSingleQueryParam(q, "difficulty")
	if err != nil {
		invalid(err.Error())
		return
	}
	if !hasDifficulty {
		difficulty = "standard"
	}

	agentID, _, err := parseSingleQueryParam(q, "agent_id")
	if err != nil {
		invalid(err.Error())
		return
	}
	model, _, err := parseSingleQueryParam(q, "model")
	if err != nil {
		invalid(err.Error())
		return
	}
	effort, _, err := parseSingleQueryParam(q, "effort")
	if err != nil {
		invalid(err.Error())
		return
	}
	deadlineAt, _, err := parseSingleQueryParam(q, "deadline_at")
	if err != nil {
		invalid(err.Error())
		return
	}
	estimatedRaw, hasEstimated, err := parseSingleQueryParam(q, "estimated_minutes")
	if err != nil {
		invalid(err.Error())
		return
	}
	estimatedMinutes := 0
	if hasEstimated && strings.TrimSpace(estimatedRaw) != "" {
		n, pErr := strconv.Atoi(strings.TrimSpace(estimatedRaw))
		if pErr != nil || n < 1 {
			invalid("estimated_minutes must be a positive integer")
			return
		}
		estimatedMinutes = n
	}

	req := RouteRequest{
		Difficulty:           difficulty,
		Tags:                 parseCSVQueryParam(q, "tags"),
		AgentID:              agentID,
		Model:                model,
		Effort:               effort,
		RequiredCapabilities: parseCSVQueryParam(q, "required_capabilities"),
		DeadlineAt:           deadlineAt,
		EstimatedMinutes:     estimatedMinutes,
	}

	candidates, err := e.PreviewRoutes(r.Context(), req)
	if err != nil {
		switch {
		case errors.Is(err, ErrInvalidArgument), errors.Is(err, storage.ErrInvalid):
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error(), "code": "invalid_argument"})
		case errors.Is(err, ErrNotFound), errors.Is(err, storage.ErrNotFound):
			writeJSON(w, http.StatusNotFound, map[string]string{"error": err.Error(), "code": "not_found"})
		case errors.Is(err, ErrAgentNotReady):
			writeJSON(w, http.StatusConflict, map[string]string{"error": err.Error(), "code": "agent_not_ready"})
		default:
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal server error"})
		}
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"candidates": candidates})
}

func (e *Engine) handleToolTelemetry(w http.ResponseWriter, r *http.Request) {
	days := 7
	if values, ok := r.URL.Query()["days"]; ok {
		n, err := strconv.Atoi(values[0])
		if len(values) != 1 || err != nil || n < 1 || n > 90 {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "days must be an integer from 1 to 90"})
			return
		}
		days = n
	}
	summary, err := e.db.PAToolTelemetry(r.Context(), e.clock(), days)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, summary)
}

func (e *Engine) handleGetSettings(w http.ResponseWriter, r *http.Request) {
	s, err := e.GetSettings(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, s)
}

func (e *Engine) handlePutSettings(w http.ResponseWriter, r *http.Request) {
	var body struct {
		WorkerStallMinutes *int            `json:"workerStallMinutes"`
		PAFrontMode        frontMode       `json:"pa_front_mode"`
		QuickReplies       json.RawMessage `json:"quickReplies"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	if body.QuickReplies != nil {
		var enabled *bool
		if json.Unmarshal(body.QuickReplies, &enabled) != nil || enabled == nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "quickReplies must be a boolean"})
			return
		}
		mode := frontMode("off")
		if *enabled {
			mode = "ack"
		}
		if body.PAFrontMode != "" && body.PAFrontMode != mode {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "conflicting quick reply settings"})
			return
		}
		body.PAFrontMode = mode
	}
	updated, err := e.updateSettings(r.Context(), body.WorkerStallMinutes, body.PAFrontMode)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func (e *Engine) handleListBots(w http.ResponseWriter, r *http.Request) {
	bots, err := e.ListBots(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	var wireAgents []storage.UserAgentStatusWire
	e.writeMu.Lock()
	lister := e.agentLister
	e.writeMu.Unlock()
	if lister != nil {
		if hydrated, lErr := lister(r.Context()); lErr == nil {
			wireAgents = hydrated
		}
	}
	if wireAgents == nil {
		rawAgents, err := e.db.Agents().List(r.Context())
		wireAgents = make([]storage.UserAgentStatusWire, 0, len(rawAgents))
		if err == nil {
			for _, ag := range rawAgents {
				wireAgents = append(wireAgents, ag.ToUserAgentStatus())
			}
		}
	}
	eligible := make([]storage.UserAgentStatusWire, 0, len(wireAgents))
	for _, ag := range wireAgents {
		if e.botAgentEligible(ag.ID, ag.PluginID) {
			eligible = append(eligible, ag)
		}
	}
	enabled := true
	if cfg, err := e.db.Settings().Load(r.Context()); err == nil {
		enabled = cfg.AssistantsEnabled
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"bots":    bots,
		"agents":  eligible,
		"enabled": enabled,
	})
}

func (e *Engine) handleCreateBot(w http.ResponseWriter, r *http.Request) {
	var req CreateBotRequest
	if err := decodeJSONBody(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	if req.Look != nil {
		req.Look.Source = ""
	}
	bot, err := e.CreateBot(r.Context(), req)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"bot": bot})
}

func (e *Engine) handleGetBot(w http.ResponseWriter, r *http.Request) {
	detail, err := e.GetBotDetail(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, detail)
}

func (e *Engine) handleUpdateBot(w http.ResponseWriter, r *http.Request) {
	var rawMap map[string]json.RawMessage
	if err := decodeJSONBody(r, &rawMap); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	rawBytes, _ := json.Marshal(rawMap)
	var req UpdateBotRequest
	if err := json.Unmarshal(rawBytes, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return
	}
	if rawWS, present := rawMap["workspaceId"]; present && strings.TrimSpace(string(rawWS)) == "null" {
		empty := ""
		req.WorkspaceID = &empty
	}
	if req.Look != nil {
		// Owner edits over HTTP always clear any Slack-filled provenance marker.
		req.Look.Source = ""
	}
	bot, err := e.UpdateBot(r.Context(), r.PathValue("id"), req)
	if err != nil {
		writeError(w, err)
		return
	}
	if req.AgentID != nil {
		writeJSON(w, http.StatusOK, map[string]any{"bot": bot, "agentId": bot.AgentID, "effective": "next-turn"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"bot": bot})
}

func (e *Engine) handleDeleteBot(w http.ResponseWriter, r *http.Request) {
	if err := e.DeleteBot(r.Context(), r.PathValue("id")); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true, "deleted": true})
}

func (e *Engine) handlePauseBot(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Paused bool `json:"paused"`
	}
	if err := decodeJSONBody(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	bot, err := e.SetBotPaused(r.Context(), r.PathValue("id"), req.Paused)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"bot": bot})
}

func (e *Engine) handleExternalChannels(w http.ResponseWriter, r *http.Request) {
	var req struct {
		AllowExternalChannels bool `json:"allowExternalChannels"`
	}
	if err := decodeJSONBody(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	bot, err := e.SetExternalChannels(r.Context(), r.PathValue("id"), req.AllowExternalChannels)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"allowExternalChannels": bot.AllowExternalChannels,
	})
}

func (e *Engine) handleMCPOptOuts(w http.ResponseWriter, r *http.Request) {
	var req struct {
		OptOuts []string `json:"optOuts"`
	}
	if err := decodeJSONBody(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	bot, err := e.SetMCPOptOuts(r.Context(), r.PathValue("id"), req.OptOuts)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"botId":      bot.ID,
		"mcpOptOuts": bot.MCPOptOuts,
	})
}

func (e *Engine) handleEnsureConversation(w http.ResponseWriter, r *http.Request) {
	botID := r.PathValue("id")
	sess, err := e.EnsureConversation(r.Context(), botID)
	if err != nil {
		writeError(w, err)
		return
	}
	if bridge := e.UnifiedIMBridge(); bridge != nil {
		if dmOpener, ok := bridge.(interface {
			EnsureBotDM(context.Context, string) error
		}); ok {
			_ = dmOpener.EnsureBotDM(r.Context(), botID)
		}
	}
	bot, _ := e.GetBot(r.Context(), botID)
	// Return both wrapped bot (expected by ensureBotConversation) and SessionWire DTO.
	writeJSON(w, http.StatusOK, map[string]any{"bot": bot, "session": sess.ToWire()})
}

func (e *Engine) handleBotMessage(w http.ResponseWriter, r *http.Request) {
	var body struct {
		BotMessageRequest
		composerAliases
		ClientKey string `json:"clientKey"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	req := body.BotMessageRequest
	body.apply(&req)
	if req.Key == "" {
		req.Key = body.ClientKey
	}
	deliv, err := e.SendBotMessage(r.Context(), r.PathValue("id"), req)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, deliv)
}

func (e *Engine) handleBotEvents(w http.ResponseWriter, r *http.Request) {
	limit := parseIntQuery(r, "limit", defaultPageSize)
	events, nextCursor, err := e.ListEvents(r.Context(), r.PathValue("id"), r.URL.Query().Get("cursor"), limit)
	if err != nil {
		writeError(w, err)
		return
	}
	var nc any
	if nextCursor != "" {
		nc = nextCursor
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"events":     events,
		"nextCursor": nc,
	})
}

func (e *Engine) handleAnswerAsk(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Answer   string `json:"answer"`
		OptionID string `json:"optionId"`
	}
	if err := decodeJSONBody(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	ask, err := e.AnswerAsk(r.Context(), r.PathValue("id"), r.PathValue("askId"), req.Answer, req.OptionID)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, ask)
}

func (e *Engine) handleOpenWork(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Title string `json:"title"`
		Goal  string `json:"goal"`
	}
	if err := decodeJSONBody(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	job, err := e.OpenWork(r.Context(), r.PathValue("id"), req.Title, req.Goal)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, job)
}

func (e *Engine) handleBotActivity(w http.ResponseWriter, r *http.Request) {
	limit := parseIntQuery(r, "limit", defaultPageSize)
	view, err := e.GetBotActivityView(r.Context(), r.PathValue("id"), r.URL.Query().Get("cursor"), limit)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, view)
}

func (e *Engine) handleListTasks(w http.ResponseWriter, r *http.Request) {
	limit := parseIntQuery(r, "limit", defaultPageSize)
	botID := r.PathValue("id")
	items, nextCursor, err := e.ListTaskProjections(r.Context(), botID, r.URL.Query().Get("cursor"), limit)
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			if bridge := e.UnifiedIMBridge(); bridge != nil && bridge.HasRemoteBot(r.Context(), botID) {
				writeJSON(w, http.StatusOK, map[string]any{
					"items":      []any{},
					"nextCursor": nil,
				})
				return
			}
		}
		writeError(w, err)
		return
	}
	var nc any
	if nextCursor != "" {
		nc = nextCursor
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"items":      items,
		"nextCursor": nc,
	})
}

func (e *Engine) handleGetTask(w http.ResponseWriter, r *http.Request) {
	proj, err := e.GetTaskProjection(r.Context(), r.PathValue("id"), r.PathValue("taskId"))
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, proj)
}

func (e *Engine) handleTaskActivity(w http.ResponseWriter, r *http.Request) {
	limit := parseIntQuery(r, "limit", defaultPageSize)
	events, nextCursor, err := e.GetTaskActivity(r.Context(), r.PathValue("id"), r.PathValue("taskId"), r.URL.Query().Get("cursor"), limit)
	if err != nil {
		writeError(w, err)
		return
	}
	var nc any
	if nextCursor != "" {
		nc = nextCursor
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"items":      events,
		"nextCursor": nc,
	})
}

func (e *Engine) handleListMemory(w http.ResponseWriter, r *http.Request) {
	entries, err := e.ListBotMemory(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"files": entries})
}

func (e *Engine) handleReadMemoryFile(w http.ResponseWriter, r *http.Request) {
	// This is the owner's browser, not a pa.memory.read tool call. A pending
	// approval suspends the bot's dispatch authority, not the owner's access.
	bot, err := e.GetBot(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	path := r.URL.Query().Get("path")
	line := parseIntQuery(r, "line", 1)
	col := parseIntQuery(r, "column", 0)
	maxChars := parseIntQuery(r, "max_chars", MaxMemoryReadChars)
	res, err := ReadMemory(e.dataDir, bot.ID, path, line, col, maxChars)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"path":       res.Path,
		"content":    res.Text,
		"start_line": res.StartLine,
		"end_line":   res.EndLine,
		"next":       res.Next,
	})
}

func (e *Engine) handleWriteMemoryFile(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Path    string `json:"path"`
		Content string `json:"content"`
	}
	if err := decodeJSONBody(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	cleanPath, err := e.WriteBotMemory(r.Context(), r.PathValue("id"), req.Path, req.Content)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "path": cleanPath})
}

func (e *Engine) handleBotChannelRead(w http.ResponseWriter, r *http.Request) {
	botID := r.PathValue("id")
	bot, err := e.GetBot(r.Context(), botID)
	if err != nil {
		writeError(w, err)
		return
	}
	limit := parseIntQuery(r, "limit", 50)
	// When an explicit IM channelId is supplied and a channel driver is attached,
	// forward directly to the channel driver (for IM channel history inspection).
	if explicitChannelID := strings.TrimSpace(r.URL.Query().Get("channelId")); explicitChannelID != "" {
		if ch := e.Channel(); ch != nil {
			res, err := ch.ReadChannel(r.Context(), ChannelReadRequest{
				BotID:     botID,
				ChannelID: explicitChannelID,
				Cursor:    r.URL.Query().Get("cursor"),
				Around:    r.URL.Query().Get("around"),
				Limit:     limit,
			})
			if err != nil {
				writeError(w, err)
				return
			}
			writeJSON(w, http.StatusOK, res)
			return
		}
	}
	// Default Bot Pane read: return strict @gian/shared ChannelPage v1 (200 OK),
	// never 501 channel_driver_not_configured even when Cloud IM is unenrolled.
	writeJSON(w, http.StatusOK, e.buildLocalBotChannelPage(r.Context(), bot, limit))
}

func (e *Engine) handleBotThreadRead(w http.ResponseWriter, r *http.Request) {
	botID := r.PathValue("id")
	if _, err := e.GetBot(r.Context(), botID); err != nil {
		writeError(w, err)
		return
	}
	ch := e.Channel()
	if ch == nil {
		writeJSON(w, http.StatusNotImplemented, map[string]string{"error": "channel_driver_not_configured"})
		return
	}
	res, err := ch.ReadChannel(r.Context(), ChannelReadRequest{
		BotID:  botID,
		RootID: r.PathValue("root"),
		Cursor: r.URL.Query().Get("cursor"),
		Around: r.URL.Query().Get("around"),
		Limit:  parseIntQuery(r, "limit", 50),
	})
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (e *Engine) handleBotThreadReply(w http.ResponseWriter, r *http.Request) {
	botID := r.PathValue("id")
	if _, err := e.GetBot(r.Context(), botID); err != nil {
		writeError(w, err)
		return
	}
	ch := e.Channel()
	if ch == nil {
		writeJSON(w, http.StatusNotImplemented, map[string]string{"error": "channel_driver_not_configured"})
		return
	}
	var body struct {
		Text            string   `json:"text"`
		MentionedBotIDs []string `json:"mentioned_bot_ids"`
		AlsoSend        bool     `json:"also_send"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	res, err := ch.ReplyChannel(r.Context(), ChannelReplyRequest{
		BotID:           botID,
		Text:            body.Text,
		RootID:          r.PathValue("root"),
		MentionedBotIDs: body.MentionedBotIDs,
		AlsoSend:        body.AlsoSend,
	})
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (e *Engine) handleBotEntryReact(present bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		botID := r.PathValue("id")
		if _, err := e.GetBot(r.Context(), botID); err != nil {
			writeError(w, err)
			return
		}
		ch := e.Channel()
		if ch == nil {
			writeJSON(w, http.StatusNotImplemented, map[string]string{"error": "channel_driver_not_configured"})
			return
		}
		res, err := ch.ReactEntry(r.Context(), ChannelReactRequest{
			BotID:   botID,
			EntryID: r.PathValue("entry"),
			Emoji:   r.PathValue("emoji"),
			Present: present,
		})
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, res)
	}
}

func (e *Engine) handleBotChannelLocate(w http.ResponseWriter, r *http.Request) {
	botID := r.PathValue("id")
	if _, err := e.GetBot(r.Context(), botID); err != nil {
		writeError(w, err)
		return
	}
	turnID := strings.TrimSpace(r.URL.Query().Get("turnId"))
	messageID := strings.TrimSpace(r.URL.Query().Get("messageId"))
	if turnID == "" && messageID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "turnId or messageId is required"})
		return
	}
	// P1-15: Stream bot events and match EXACT structured identity fields (never substring match!).
	rows, err := e.db.Reader().QueryContext(r.Context(), `
		SELECT id, payload_json FROM pa_events WHERE bot_id = ? ORDER BY created_at DESC, rowid DESC
	`, botID)
	if err != nil {
		writeError(w, err)
		return
	}
	defer rows.Close()
	for rows.Next() {
		var evID, payloadStr string
		if sErr := rows.Scan(&evID, &payloadStr); sErr != nil {
			writeError(w, sErr)
			return
		}
		var payload map[string]any
		_ = json.Unmarshal([]byte(payloadStr), &payload)
		matched := false
		if messageID != "" {
			if evID == messageID ||
				jsonStrField(payload, "message_id") == messageID ||
				jsonStrField(payload, "messageId") == messageID ||
				jsonStrField(payload, "delivery_id") == messageID ||
				jsonStrField(payload, "deliveryId") == messageID {
				matched = true
			}
		}
		if !matched && turnID != "" {
			if jsonStrField(payload, "turn_id") == turnID || jsonStrField(payload, "turnId") == turnID {
				matched = true
			} else {
				// P1-4: Also resolve turnId via linked tool_deliveries row (e.g. queued messages drained later).
				delivID := jsonStrField(payload, "delivery_id")
				if delivID == "" {
					delivID = jsonStrField(payload, "deliveryId")
				}
				if delivID != "" {
					var linkedTurn sql.NullString
					if qErr := e.db.Reader().QueryRowContext(r.Context(), `SELECT turn_id FROM tool_deliveries WHERE id = ?`, delivID).Scan(&linkedTurn); qErr == nil && linkedTurn.Valid && linkedTurn.String == turnID {
						matched = true
					}
				}
			}
		}
		if matched {
			var rootID any
			if orig, ok, _ := e.loadStoredOrigin(r.Context(), paEventOriginPrefix+evID); ok && orig.RootID != "" {
				rootID = orig.RootID
			}
			writeJSON(w, http.StatusOK, map[string]any{"version": 1, "entryId": evID, "rootId": rootID})
			return
		}
	}
	writeJSON(w, http.StatusNotFound, map[string]string{"error": "entry not found"})
}

func jsonStrField(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	s, _ := m[key].(string)
	return s
}

func (e *Engine) handleBotBackgroundList(w http.ResponseWriter, r *http.Request) {
	botID := r.PathValue("id")
	if _, err := e.GetBot(r.Context(), botID); err != nil {
		writeError(w, err)
		return
	}
	offset, err := parseStrictOffsetCursor(r.URL.Query().Get("cursor"))
	if err != nil {
		writeError(w, err)
		return
	}
	limit := parseIntQuery(r, "limit", defaultPageSize)
	if limit < 1 || limit > maxPageSize {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "limit must be 1..100"})
		return
	}
	items, _, nextCursor, err := e.queryEventsPage(r.Context(),
		`WHERE bot_id = ? AND (turn_source IN ('connector','automation','workbench') OR kind LIKE 'worker.%' OR kind LIKE 'deadline.%')`,
		[]any{botID}, offset, limit)
	if err != nil {
		writeError(w, err)
		return
	}
	var next any
	if nextCursor != "" {
		next = nextCursor
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"version":    1,
		"items":      items,
		"nextCursor": next,
	})
}

func (e *Engine) handleBotBackgroundDetail(w http.ResponseWriter, r *http.Request) {
	botID := r.PathValue("id")
	entryID := r.PathValue("entry")
	if _, err := e.GetBot(r.Context(), botID); err != nil {
		writeError(w, err)
		return
	}
	items, _, _, err := e.queryEventsPage(r.Context(), `WHERE bot_id = ? AND id = ?`, []any{botID, entryID}, 0, 1)
	if err != nil {
		writeError(w, err)
		return
	}
	if len(items) == 0 {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "background entry not found"})
		return
	}
	ev := items[0]
	writeJSON(w, http.StatusOK, map[string]any{
		"version":    1,
		"entry":      ev,
		"safeDetail": extractLosslessEvidenceText(string(ev.Payload)),
	})
}

func (e *Engine) handleBotEntriesBatch(w http.ResponseWriter, r *http.Request) {
	botID := r.PathValue("id")
	if _, err := e.GetBot(r.Context(), botID); err != nil {
		writeError(w, err)
		return
	}
	rawIDs := strings.TrimSpace(r.URL.Query().Get("ids"))
	if rawIDs == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "ids query parameter is required"})
		return
	}
	parts := strings.Split(rawIDs, ",")
	if len(parts) > 100 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "at most 100 entry ids allowed"})
		return
	}
	placeholders := make([]string, 0, len(parts))
	args := make([]any, 0, len(parts)+1)
	args = append(args, botID)
	for _, p := range parts {
		id := strings.TrimSpace(p)
		if id == "" {
			continue
		}
		placeholders = append(placeholders, "?")
		args = append(args, id)
	}
	if len(placeholders) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "at least one valid entry id is required"})
		return
	}
	items, _, _, err := e.queryEventsPage(r.Context(),
		fmt.Sprintf(`WHERE bot_id = ? AND id IN (%s)`, strings.Join(placeholders, ",")),
		args, 0, len(placeholders))
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"version":  1,
		"revision": 1,
		"epoch":    "1",
		"items":    items,
	})
}

func (e *Engine) handleBotEntryRetry(w http.ResponseWriter, r *http.Request) {
	botID := r.PathValue("id")
	entryID := r.PathValue("entry")
	if _, err := e.GetBot(r.Context(), botID); err != nil {
		writeError(w, err)
		return
	}
	// P1-15: Require strict clientKey and expectedRevision for idempotent & CAS-guarded retries!
	var body struct {
		ClientKey        string `json:"clientKey"`
		ExpectedRevision int    `json:"expectedRevision"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	clientKey := strings.TrimSpace(body.ClientKey)
	if clientKey == "" || len(clientKey) > 128 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "clientKey is required (1..128 chars)"})
		return
	}
	if body.ExpectedRevision < 1 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "expectedRevision >= 1 is required"})
		return
	}

	items, _, _, err := e.queryEventsPage(r.Context(), `WHERE bot_id = ? AND id = ?`, []any{botID, entryID}, 0, 1)
	if err != nil {
		writeError(w, err)
		return
	}
	if len(items) == 0 {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "entry not found"})
		return
	}
	ev := items[0]

	retryReceiptKey := "pa.entry_retry." + botID + "." + entryID + "." + clientKey
	entryRevKey := "pa.entry_rev." + botID + "." + entryID

	// P1-8: Recover full original trusted provenance & structured input envelope BEFORE retrying!
	var origPayload map[string]any
	_ = json.Unmarshal(ev.Payload, &origPayload)
	text := strings.TrimSpace(jsonStrField(origPayload, "text"))
	if text == "" {
		text = strings.TrimSpace(extractLosslessEvidenceText(string(ev.Payload)))
	}
	if text == "" {
		text = "Retry entry " + entryID
	}
	// P0-7 (R5): Require stored event provenance and verify consistency with ev.TurnSource!
	// NEVER downgrade missing or inconsistent provenance to DM on retry!
	orig, hasOrig, oErr := e.loadStoredOrigin(r.Context(), paEventOriginPrefix+entryID)
	if oErr != nil {
		if errors.Is(oErr, ErrPermissionDenied) {
			writeJSON(w, http.StatusConflict, map[string]string{"error": "inconsistent or malformed original entry provenance"})
			return
		}
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "failed to load original entry provenance"})
		return
	}
	if !hasOrig {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "cannot retry entry without stored provenance"})
		return
	}
	evSrc := strings.ToLower(strings.TrimSpace(ev.TurnSource))
	// R7-P1-3: Enforce strict TurnSource allowlist BEFORE deriving any channel provenance or caching receipts!
	switch evSrc {
	case "", "dm", "connector", "automation", "schedule", "workbench", "channel", "thread":
	default:
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": fmt.Sprintf("unsupported turn_source %q", ev.TurnSource)})
		return
	}
	// P0-4 (R6): Reject inconsistent scope/metadata combinations — for scope:"dm", channel/epoch/root
	// MUST ALL be empty; for scope:"channel", channel/epoch MUST be non-empty; reconstructed origin
	// MUST strictly equal stored origin!
	if orig.Scope == SearchScopeChannel {
		if evSrc != "" && evSrc != "channel" && evSrc != "thread" {
			writeJSON(w, http.StatusConflict, map[string]string{"error": fmt.Sprintf("inconsistent entry provenance: channel origin recorded with %q source", evSrc)})
			return
		}
		if strings.TrimSpace(orig.ChannelID) == "" || strings.TrimSpace(orig.Epoch) == "" {
			writeJSON(w, http.StatusConflict, map[string]string{"error": "inconsistent entry provenance: channel origin missing channel_id or epoch"})
			return
		}
		if evSrc == "" {
			evSrc = "channel"
		}
	} else if orig.Scope == SearchScopeDM {
		if evSrc == "channel" || evSrc == "thread" {
			writeJSON(w, http.StatusConflict, map[string]string{"error": "inconsistent entry provenance: channel/thread event with dm origin"})
			return
		}
		if orig.ChannelID != "" || orig.Epoch != "" || orig.RootID != "" || orig.MembershipGeneration != 0 {
			writeJSON(w, http.StatusConflict, map[string]string{"error": "inconsistent entry provenance: dm origin carries channel/epoch/root/membership metadata"})
			return
		}
	} else {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "invalid stored entry provenance scope"})
		return
	}
	if orig.MembershipGeneration < 0 {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "inconsistent entry provenance: negative membership_generation"})
		return
	}
	retryReq := BotMessageRequest{
		IMWake:               origPayload["im_wake"] == true,
		QuietCompletion:      origPayload["quiet_completion"] == true,
		Busy:                 "queue",
		Text:                 text,
		TurnSource:           evSrc,
		ChannelID:            orig.ChannelID,
		Epoch:                orig.Epoch,
		RootID:               orig.RootID,
		MembershipGeneration: orig.MembershipGeneration,
		Items:                extractMapSliceField(origPayload, "items"),
		ContextItems:         extractMapSliceField(origPayload, "context_items"),
		ComposerDocument:     extractMapField(origPayload, "composer_document"),
	}
	reconstructed, pErr := resolveTrustedMessageOrigin(retryReq.TurnSource, retryReq.ChannelID, retryReq.Epoch, retryReq.RootID, retryReq.MembershipGeneration)
	if pErr != nil {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "cannot retry entry with incomplete provenance: " + pErr.Error()})
		return
	}
	if reconstructed.Scope != orig.Scope ||
		reconstructed.ChannelID != strings.TrimSpace(orig.ChannelID) ||
		reconstructed.Epoch != strings.TrimSpace(orig.Epoch) ||
		reconstructed.RootID != strings.TrimSpace(orig.RootID) ||
		reconstructed.MembershipGeneration != orig.MembershipGeneration {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "reconstructed retry origin disagrees with stored entry provenance"})
		return
	}
	// R16-P0-1: Validate channel entry retry provenance against the bot's active channel provenance
	// BEFORE reserving or enqueueing any retry so stale/mismatched epoch or membership_generation
	// entries fail closed with 409 Conflict instead of enqueuing stale/downgraded turns!
	if orig.Scope == SearchScopeChannel {
		activeOrig, aErr := e.ActiveTurnOriginChecked(r.Context(), botID)
		if aErr != nil {
			writeJSON(w, http.StatusConflict, map[string]string{"error": "cannot verify active channel provenance for retry: " + aErr.Error()})
			return
		}
		if activeOrig.Scope == SearchScopeChannel && activeOrig.ChannelID == reconstructed.ChannelID {
			if activeOrig.Epoch != reconstructed.Epoch || activeOrig.MembershipGeneration != reconstructed.MembershipGeneration {
				writeJSON(w, http.StatusConflict, map[string]string{"error": "stale or mismatched channel epoch/membership_generation for retry"})
				return
			}
		}
	}

	type retryReceiptState struct {
		Status     string         `json:"status"`
		Revision   int            `json:"revision"`
		DeliveryID string         `json:"deliveryId,omitempty"`
		Response   map[string]any `json:"response,omitempty"`
	}
	parseStrictJSONInt := func(v any) (int, bool) {
		switch n := v.(type) {
		case json.Number:
			s := strings.TrimSpace(n.String())
			if s == "" || strings.ContainsAny(s, ".eE") {
				return 0, false
			}
			i, err := strconv.Atoi(s)
			return i, err == nil
		case float64:
			if float64(int(n)) != n {
				return 0, false
			}
			return int(n), true
		case int:
			return n, true
		default:
			return 0, false
		}
	}
	// P1-5 (R6): Validate strict integer fields, non-empty entry identity, and exact equality
	// between outer receipt row (revision, deliveryId) and inner cached response payload!
	isValidRetryReceipt := func(state retryReceiptState) bool {
		if state.Revision < 2 || strings.TrimSpace(state.DeliveryID) == "" || state.Response == nil {
			return false
		}
		ver, okVer := parseStrictJSONInt(state.Response["version"])
		if !okVer || ver != 1 {
			return false
		}
		innerRev, okRev := parseStrictJSONInt(state.Response["revision"])
		if !okRev || innerRev != state.Revision {
			return false
		}
		innerDeliv, okDeliv := state.Response["deliveryId"].(string)
		if !okDeliv || strings.TrimSpace(innerDeliv) == "" || innerDeliv != state.DeliveryID {
			return false
		}
		innerEntry, okEntry := state.Response["entry"].(map[string]any)
		if !okEntry || len(innerEntry) == 0 {
			return false
		}
		if idStr, _ := innerEntry["id"].(string); idStr != entryID {
			return false
		}
		if bStr, _ := innerEntry["botId"].(string); bStr != botID {
			return false
		}
		// R7-P2-2: Require exact authoritative entry kind match (NOT merely non-empty)!
		if kStr, _ := innerEntry["kind"].(string); kStr == "" || kStr != ev.Kind {
			return false
		}
		return true
	}

	ambiguousMarkerKey := "pa.entry_retry_ambiguous." + botID + "." + entryID + "." + clientKey

	// P1-5 & P1-6 (R5/R6): Execute ALL reads AND atomic reservation CAS inside a SINGLE SQLite
	// BEGIN IMMEDIATE write transaction so concurrent PA engines sharing SQLite NEVER both win!
	reserve := func() (cachedResp map[string]any, nextRev int, curRev int, inProgRaw string, statusCode int, errPayload any) {
		e.writeMu.Lock()
		defer e.writeMu.Unlock()

		conn, cErr := e.beginImmediateConn(r.Context())
		if cErr != nil {
			return nil, 0, 0, "", http.StatusInternalServerError, map[string]string{"error": cErr.Error()}
		}
		committed := false
		defer func() {
			if !committed {
				_, _ = conn.ExecContext(context.Background(), `ROLLBACK`)
			}
			_ = conn.Close()
		}()

		// 0. Check fallback durable ambiguous marker first (covers ignored UPDATE on primary receipt row!).
		var rawAmb string
		if aErr := conn.QueryRowContext(r.Context(), `SELECT value FROM config WHERE key = ?`, ambiguousMarkerKey).Scan(&rawAmb); aErr == nil && strings.TrimSpace(rawAmb) != "" {
			return nil, 0, 0, "", http.StatusConflict, map[string]any{
				"error":      "retry outcome ambiguous after delivery",
				"deliveryId": strings.TrimSpace(rawAmb),
			}
		} else if aErr != nil && !errors.Is(aErr, sql.ErrNoRows) {
			return nil, 0, 0, "", http.StatusInternalServerError, map[string]string{"error": "failed to read ambiguous retry marker"}
		}

		// 1. Check existing idempotent receipt for (botID, entryID, clientKey) INSIDE the write tx.
		var rawRec string
		rErr := conn.QueryRowContext(r.Context(), `SELECT value FROM config WHERE key = ?`, retryReceiptKey).Scan(&rawRec)
		if rErr != nil && !errors.Is(rErr, sql.ErrNoRows) {
			return nil, 0, 0, "", http.StatusInternalServerError, map[string]string{"error": "failed to read retry receipt"}
		}
		if rErr == nil && strings.TrimSpace(rawRec) != "" {
			var state retryReceiptState
			dec := json.NewDecoder(strings.NewReader(rawRec))
			dec.UseNumber()
			if uErr := dec.Decode(&state); uErr != nil || (state.Status != "succeeded" && state.Status != "in_progress" && state.Status != "ambiguous") {
				return nil, 0, 0, "", http.StatusInternalServerError, map[string]string{"error": "corrupted retry receipt state"}
			}
			// R7-P2-2: Enforce strict single-JSON-value decoding with EOF verification (reject trailing JSON/garbage)!
			var trailing any
			if tErr := dec.Decode(&trailing); !errors.Is(tErr, io.EOF) {
				return nil, 0, 0, "", http.StatusInternalServerError, map[string]string{"error": "corrupted retry receipt trailing payload"}
			}
			if state.Status == "succeeded" {
				// P1-5 (R6): Validate strict integer fields, non-empty entry identity, and outer==inner equality!
				if !isValidRetryReceipt(state) {
					return nil, 0, 0, "", http.StatusInternalServerError, map[string]string{"error": "corrupted retry receipt payload"}
				}
				return state.Response, 0, 0, "", http.StatusOK, nil
			}
			if state.Status == "ambiguous" {
				return nil, 0, 0, "", http.StatusConflict, map[string]any{
					"error":      "retry outcome ambiguous after delivery",
					"deliveryId": state.DeliveryID,
				}
			}
			return nil, 0, 0, "", http.StatusConflict, map[string]string{"error": "retry already in progress"}
		}

		// 2. Check expectedRevision CAS against persisted entry revision INSIDE the write tx.
		curRev = 1
		var rawRev string
		revErr := conn.QueryRowContext(r.Context(), `SELECT value FROM config WHERE key = ?`, entryRevKey).Scan(&rawRev)
		revExists := revErr == nil
		if revErr != nil && !errors.Is(revErr, sql.ErrNoRows) {
			return nil, 0, 0, "", http.StatusInternalServerError, map[string]string{"error": "failed to read entry revision"}
		}
		if revExists {
			parsedRev, pErr := strconv.Atoi(strings.TrimSpace(rawRev))
			if pErr != nil || parsedRev < 1 {
				return nil, 0, 0, "", http.StatusInternalServerError, map[string]string{"error": "corrupted entry revision state"}
			}
			curRev = parsedRev
		}
		if body.ExpectedRevision != curRev {
			return nil, 0, curRev, "", http.StatusConflict, map[string]any{
				"error":           "entry revision conflict",
				"currentRevision": curRev,
			}
		}

		// M5-B (M4 P0-1): Revalidate authoritative channel epoch/membership_generation INSIDE
		// the BEGIN IMMEDIATE retry reservation transaction so concurrent generation bumps fail closed!
		if orig.Scope == SearchScopeChannel {
			activeOrig, aErr := verifyBotActiveTurnOriginQuery(r.Context(), conn, botID)
			if aErr != nil {
				return nil, 0, curRev, "", http.StatusConflict, map[string]string{"error": "cannot verify active channel provenance for retry: " + aErr.Error()}
			}
			if activeOrig.Scope == SearchScopeChannel && activeOrig.ChannelID == reconstructed.ChannelID {
				if activeOrig.Epoch != reconstructed.Epoch || activeOrig.MembershipGeneration != reconstructed.MembershipGeneration {
					return nil, 0, curRev, "", http.StatusConflict, map[string]string{"error": "stale or mismatched channel epoch/membership_generation for retry"}
				}
			}
		}

		// 3. Atomically advance entryRevKey with strict CAS AND insert unique retryReceiptKey!
		nextRev = curRev + 1
		inProgBytes, _ := json.Marshal(retryReceiptState{Status: "in_progress", Revision: nextRev})
		inProgRaw = string(inProgBytes)

		var revRes sql.Result
		var uErr error
		if revExists {
			revRes, uErr = conn.ExecContext(r.Context(), `
				UPDATE config SET value = ?, updated_at = datetime('now') WHERE key = ? AND value = ?
			`, strconv.Itoa(nextRev), entryRevKey, rawRev)
		} else {
			revRes, uErr = conn.ExecContext(r.Context(), `
				INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
			`, entryRevKey, strconv.Itoa(nextRev))
		}
		if uErr != nil {
			return nil, 0, curRev, "", http.StatusConflict, map[string]string{"error": "entry revision conflict"}
		}
		if n, raErr := revRes.RowsAffected(); raErr != nil || n != 1 {
			return nil, 0, curRev, "", http.StatusInternalServerError, map[string]string{"error": "failed to advance entry revision"}
		}

		recRes, insErr := conn.ExecContext(r.Context(), `
			INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
		`, retryReceiptKey, inProgRaw)
		if insErr != nil {
			return nil, 0, curRev, "", http.StatusConflict, map[string]string{"error": "retry already reserved"}
		}
		if n, raErr := recRes.RowsAffected(); raErr != nil || n != 1 {
			return nil, 0, curRev, "", http.StatusInternalServerError, map[string]string{"error": "failed to reserve retry receipt"}
		}

		if _, err := conn.ExecContext(r.Context(), `COMMIT`); err != nil {
			return nil, 0, curRev, "", http.StatusInternalServerError, map[string]string{"error": err.Error()}
		}
		committed = true
		return nil, nextRev, curRev, inProgRaw, 0, nil
	}

	cachedResp, nextRev, curRev, inProgRaw, code, errPayload := reserve()
	if cachedResp != nil {
		writeJSON(w, http.StatusOK, cachedResp)
		return
	}
	if code != 0 {
		writeJSON(w, code, errPayload)
		return
	}

	if orig.Scope == SearchScopeChannel {
		retryReq.VerifyActiveChannelOrigin = true
	}
	deliv, err := e.SendBotMessage(r.Context(), botID, retryReq)
	if err != nil {
		finCtx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
		defer cancel()
		var postErr *PostDeliveryError
		if errors.As(err, &postErr) {
			// P1-6 (R6) & P1-7 (R5): Delivery ALREADY committed in SQLite! NEVER release reservation or revert revision!
			// Check RowsAffected==1 on ambiguous UPDATE AND fall back to inserting durable ambiguousMarkerKey so
			// an ignored UPDATE never leaves the receipt silently stuck as in_progress!
			ambBytes, _ := json.Marshal(retryReceiptState{
				Status:     "ambiguous",
				Revision:   nextRev,
				DeliveryID: postErr.Delivery.DeliveryID,
			})
			releaseWrite := writeguard.Lock(&e.writeMu)
			defer releaseWrite()
			ambRes, ambErr := e.db.Writer().ExecContext(finCtx, `
				UPDATE config SET value = ?, updated_at = datetime('now') WHERE key = ? AND value = ?
			`, string(ambBytes), retryReceiptKey, inProgRaw)
			ambPersisted := false
			if ambErr == nil {
				if n, raErr := ambRes.RowsAffected(); raErr == nil && n == 1 {
					ambPersisted = true
				}
			}
			if !ambPersisted {
				// Durable fallback marker so future retries know delivery was ambiguous rather than in_progress!
				if mRes, mErr := e.db.Writer().ExecContext(finCtx, `
					INSERT OR REPLACE INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
				`, ambiguousMarkerKey, postErr.Delivery.DeliveryID); mErr == nil {
					if n, raErr := mRes.RowsAffected(); raErr == nil && n == 1 {
						ambPersisted = true
					}
				}
			}
			releaseWrite()
			respBody := map[string]any{
				"error":                   "retry post-delivery persistence failed: " + postErr.Err.Error(),
				"deliveryId":              postErr.Delivery.DeliveryID,
				"ambiguityStatePersisted": ambPersisted,
			}
			if !ambPersisted {
				respBody["error"] = "retry post-delivery persistence failed AND ambiguous state transition failed: " + postErr.Err.Error()
			}
			writeJSON(w, http.StatusInternalServerError, respBody)
			return
		}
		// P1-6 (R6): Pre-delivery failure compensation — check EVERY SQL error & RowsAffected==1 (never discard errors)!
		compErr := func() error {
			e.writeMu.Lock()
			defer e.writeMu.Unlock()
			conn, cErr := e.beginImmediateConn(finCtx)
			if cErr != nil {
				return cErr
			}
			committed := false
			defer func() {
				if !committed {
					_, _ = conn.ExecContext(context.Background(), `ROLLBACK`)
				}
				_ = conn.Close()
			}()
			uRes, uErr := conn.ExecContext(finCtx, `UPDATE config SET value = ?, updated_at = datetime('now') WHERE key = ? AND value = ?`, strconv.Itoa(curRev), entryRevKey, strconv.Itoa(nextRev))
			if uErr != nil {
				return fmt.Errorf("revert entry revision: %w", uErr)
			}
			if n, raErr := uRes.RowsAffected(); raErr != nil || n != 1 {
				return fmt.Errorf("revert entry revision affected %d rows", n)
			}
			dRes, dErr := conn.ExecContext(finCtx, `DELETE FROM config WHERE key = ? AND value = ?`, retryReceiptKey, inProgRaw)
			if dErr != nil {
				return fmt.Errorf("delete in_progress receipt: %w", dErr)
			}
			if n, raErr := dRes.RowsAffected(); raErr != nil || n != 1 {
				return fmt.Errorf("delete in_progress receipt affected %d rows", n)
			}
			if _, cmErr := conn.ExecContext(finCtx, `COMMIT`); cmErr != nil {
				return fmt.Errorf("commit compensation: %w", cmErr)
			}
			committed = true
			return nil
		}()
		if compErr != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{
				"error": fmt.Sprintf("retry send failed (%v) and compensation rollback failed: %v", err, compErr),
			})
			return
		}
		writeError(w, err)
		return
	}
	resp := map[string]any{
		"version":    1,
		"revision":   nextRev,
		"entry":      ev,
		"deliveryId": deliv.DeliveryID,
	}
	doneBytes, mErr := json.Marshal(retryReceiptState{Status: "succeeded", Revision: nextRev, DeliveryID: deliv.DeliveryID, Response: resp})
	if mErr != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "failed to encode retry receipt"})
		return
	}
	// P1-5 & P1-6 (R5): Finalize receipt via checked CAS UPDATE requiring RowsAffected == 1 (reject RAISE(IGNORE))!
	finCtx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
	defer cancel()
	finRes, setErr := writeguard.Exec(finCtx, &e.writeMu, e.db.Writer(), `
		UPDATE config SET value = ?, updated_at = datetime('now') WHERE key = ? AND value = ?
	`, string(doneBytes), retryReceiptKey, inProgRaw)
	if setErr != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "retry receipt persistence failed: " + setErr.Error()})
		return
	}
	if n, raErr := finRes.RowsAffected(); raErr != nil || n != 1 {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "retry receipt finalization affected 0 rows"})
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

// beginImmediateConn acquires a dedicated SQLite writer connection and enters a
// BEGIN IMMEDIATE transaction with brief busy retry so concurrent PA engines serialize cleanly (P1-5, P1-8).
func (e *Engine) beginImmediateConn(ctx context.Context) (*sql.Conn, error) {
	conn, err := e.db.Writer().Conn(ctx)
	if err != nil {
		return nil, err
	}
	var lastErr error
	for attempt := 0; attempt < 20; attempt++ {
		_, lastErr = conn.ExecContext(ctx, `BEGIN IMMEDIATE`)
		if lastErr == nil {
			return conn, nil
		}
		if !strings.Contains(strings.ToLower(lastErr.Error()), "locked") && !strings.Contains(strings.ToLower(lastErr.Error()), "busy") {
			_ = conn.Close()
			return nil, lastErr
		}
		select {
		case <-ctx.Done():
			_ = conn.Close()
			return nil, ctx.Err()
		case <-time.After(5 * time.Millisecond):
		}
	}
	_ = conn.Close()
	return nil, lastErr
}

func extractMapField(m map[string]any, key string) map[string]any {
	if m == nil {
		return nil
	}
	v, _ := m[key].(map[string]any)
	return v
}

func extractMapSliceField(m map[string]any, key string) []map[string]any {
	if m == nil {
		return nil
	}
	raw, ok := m[key].([]any)
	if !ok || len(raw) == 0 {
		return nil
	}
	out := make([]map[string]any, 0, len(raw))
	for _, el := range raw {
		if obj, ok := el.(map[string]any); ok {
			out = append(out, obj)
		}
	}
	return out
}

func compareEpochMonotonic(prev, next string) int {
	if prev == next {
		return 0
	}
	if pi, err1 := strconv.ParseInt(prev, 10, 64); err1 == nil {
		if ni, err2 := strconv.ParseInt(next, 10, 64); err2 == nil {
			if ni < pi {
				return -1
			}
			if ni > pi {
				return 1
			}
			return 0
		}
	}
	return strings.Compare(next, prev)
}

func (e *Engine) handleBotReadCursor(w http.ResponseWriter, r *http.Request) {
	botID := r.PathValue("id")
	scopeKey := strings.TrimSpace(r.PathValue("scopeKey"))
	if _, err := e.GetBot(r.Context(), botID); err != nil {
		writeError(w, err)
		return
	}
	if scopeKey == "" || len(scopeKey) > 128 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid scopeKey"})
		return
	}
	// P1-6: Canonical A12 read cursor contract (01-ui-desktop-contract.md:330):
	// Request:  {"epoch": string, "throughSeq": int, "deliveredThrough": int}
	// Response: 200 {"version": 1, "epoch": string, "readThrough": int}
	var body struct {
		Epoch            string `json:"epoch"`
		ThroughSeq       *int64 `json:"throughSeq"`
		DeliveredThrough *int64 `json:"deliveredThrough"`
	}
	if err := decodeJSONBody(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	epoch := strings.TrimSpace(body.Epoch)
	if epoch == "" || len(epoch) > 128 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "non-empty epoch is required"})
		return
	}
	if body.ThroughSeq == nil || *body.ThroughSeq < 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "throughSeq >= 0 is required"})
		return
	}
	if body.DeliveredThrough == nil || *body.DeliveredThrough < 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "deliveredThrough >= 0 is required"})
		return
	}
	if *body.ThroughSeq > *body.DeliveredThrough {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "throughSeq cannot exceed deliveredThrough"})
		return
	}

	type persistedReadCursor struct {
		Epoch       string `json:"epoch"`
		ReadThrough int64  `json:"readThrough"`
	}
	key := "pa.read_cursor." + botID + "." + scopeKey

	// P1-8 (R5): Perform monotonic cursor read-modify-write atomically inside BEGIN IMMEDIATE
	// AND verify RowsAffected == 1 so SQLite RAISE(IGNORE) NEVER returns an unpersisted readThrough!
	releaseWrite := writeguard.Lock(&e.writeMu)
	defer releaseWrite()
	conn, cErr := e.beginImmediateConn(r.Context())
	if cErr != nil {
		releaseWrite()
		writeError(w, cErr)
		return
	}
	committed := false
	cleanup := sync.OnceFunc(func() {
		if !committed {
			_, _ = conn.ExecContext(context.Background(), `ROLLBACK`)
		}
		_ = conn.Close()
		releaseWrite()
	})
	defer cleanup()

	var prev persistedReadCursor
	var rawPrev string
	hasPrev := false
	gErr := conn.QueryRowContext(r.Context(), `SELECT value FROM config WHERE key = ?`, key).Scan(&rawPrev)
	if gErr != nil && !errors.Is(gErr, sql.ErrNoRows) {
		cleanup()
		writeError(w, gErr)
		return
	}
	prevRowExists := gErr == nil
	if prevRowExists && strings.TrimSpace(rawPrev) != "" {
		if uErr := json.Unmarshal([]byte(rawPrev), &prev); uErr != nil || prev.Epoch == "" {
			cleanup()
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "corrupted read cursor state"})
			return
		}
		hasPrev = true
	}

	readThrough := *body.ThroughSeq
	if hasPrev {
		cmp := compareEpochMonotonic(prev.Epoch, epoch)
		if cmp < 0 {
			cleanup()
			writeJSON(w, http.StatusConflict, map[string]any{
				"error":        "stale read epoch",
				"currentEpoch": prev.Epoch,
			})
			return
		}
		if cmp == 0 && prev.ReadThrough > readThrough {
			readThrough = prev.ReadThrough
		}
	}

	nextState := persistedReadCursor{
		Epoch:       epoch,
		ReadThrough: readThrough,
	}
	raw, _ := json.Marshal(nextState)
	var wrRes sql.Result
	var setErr error
	if prevRowExists {
		wrRes, setErr = conn.ExecContext(r.Context(), `
			UPDATE config SET value = ?, updated_at = datetime('now') WHERE key = ? AND value = ?
		`, string(raw), key, rawPrev)
	} else {
		wrRes, setErr = conn.ExecContext(r.Context(), `
			INSERT INTO config (key, value, updated_at) VALUES (?, ?, datetime('now'))
		`, key, string(raw))
	}
	if setErr != nil {
		cleanup()
		writeError(w, setErr)
		return
	}
	if n, raErr := wrRes.RowsAffected(); raErr != nil || n != 1 {
		cleanup()
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "failed to persist read cursor update"})
		return
	}
	if _, cmErr := conn.ExecContext(r.Context(), `COMMIT`); cmErr != nil {
		cleanup()
		writeError(w, cmErr)
		return
	}
	committed = true
	cleanup()
	writeJSON(w, http.StatusOK, map[string]any{
		"version":     1,
		"epoch":       epoch,
		"readThrough": readThrough,
	})
}

// entryOwnsAttachmentRef verifies that the requested attachment ref is explicitly
// referenced by a strongly-typed, non-contradictory attachment reference on the entry's
// payload (rejecting non-string/invalid type fields with malformed=true -> HTTP 400,
// text-typed attachments, and mismatched ref vs path basename) (P1-7, P1-9, P1-15, P2-1 R6).
func entryOwnsAttachmentRef(payloadJSON json.RawMessage, ref string) (matched bool, malformed bool) {
	if len(payloadJSON) == 0 || ref == "" {
		return false, false
	}
	var m map[string]any
	if err := json.Unmarshal(payloadJSON, &m); err != nil || m == nil {
		return false, false
	}
	isValidAttachmentTypeVal := func(t string) bool {
		switch strings.ToLower(strings.TrimSpace(t)) {
		case "attachment", "localfile", "localimage", "file", "image":
			return true
		default:
			return false
		}
	}
	// P2-1 (R6): Inspect RAW map entries for `type` and `kind` so any present non-string (e.g. `type: 42`)
	// or empty string is IMMEDIATELY rejected as malformed rather than treated as absent!
	checkObjectType := func(obj map[string]any, requireExplicitType bool) (effType string, valid bool, isMalformed bool) {
		var t1, t2 string
		if rawT, exists := obj["type"]; exists {
			s, ok := rawT.(string)
			if !ok || strings.TrimSpace(s) == "" {
				return "", false, true
			}
			t1 = strings.ToLower(strings.TrimSpace(s))
		}
		if rawK, exists := obj["kind"]; exists {
			s, ok := rawK.(string)
			if !ok || strings.TrimSpace(s) == "" {
				return "", false, true
			}
			t2 = strings.ToLower(strings.TrimSpace(s))
		}
		if t1 != "" && t2 != "" && t1 != t2 {
			return "", false, false
		}
		eff := t1
		if eff == "" {
			eff = t2
		}
		if eff == "" {
			return "", !requireExplicitType, false
		}
		return eff, isValidAttachmentTypeVal(eff), false
	}
	// Match explicit ref fields; reject contradictory ref/attachmentRef/path identities & malformed types!
	matchAuthoritativeAttachmentObj := func(obj map[string]any, requireExplicitType, allowPathFallback bool) (okMatch bool, isMalformed bool) {
		effType, okType, badType := checkObjectType(obj, requireExplicitType)
		if badType {
			return false, true
		}
		if !okType {
			return false, false
		}
		var explicitRef string
		hasExplicitRef := false
		for _, key := range []string{"ref", "attachmentRef", "attachment_ref"} {
			if rawVal, exists := obj[key]; exists && rawVal != nil {
				s, ok := rawVal.(string)
				if !ok || strings.TrimSpace(s) == "" {
					return false, true
				}
				if hasExplicitRef && explicitRef != s {
					return false, false
				}
				explicitRef = s
				hasExplicitRef = true
			}
		}
		var pathVal string
		if rawP, exists := obj["path"]; exists && rawP != nil {
			s, ok := rawP.(string)
			if !ok {
				return false, true
			}
			pathVal = strings.TrimSpace(s)
		}
		if hasExplicitRef {
			if explicitRef != ref {
				return false, false
			}
			// P1-9: If path is also present alongside explicit ref, basename MUST agree (no contradiction)!
			if pathVal != "" && filepath.Base(pathVal) != ref {
				return false, false
			}
			return true, false
		}
		if allowPathFallback && (effType == "localfile" || effType == "localimage") && pathVal != "" {
			return filepath.Base(pathVal) == ref, false
		}
		return false, false
	}

	// 1. Explicit attachment_refs / attachmentRefs arrays.
	for _, field := range []string{"attachment_refs", "attachmentRefs"} {
		if arr, ok := m[field].([]any); ok {
			for _, el := range arr {
				switch v := el.(type) {
				case string:
					if v == ref {
						return true, false
					}
				case map[string]any:
					okM, bad := matchAuthoritativeAttachmentObj(v, false, false)
					if bad {
						return false, true
					}
					if okM {
						return true, false
					}
				}
			}
		}
	}
	// 2. Explicit attachments array (must have valid/absent type, explicit matching ref, no contradiction).
	if arr, ok := m["attachments"].([]any); ok {
		for _, el := range arr {
			if obj, ok := el.(map[string]any); ok {
				okM, bad := matchAuthoritativeAttachmentObj(obj, false, false)
				if bad {
					return false, true
				}
				if okM {
					return true, false
				}
			}
		}
	}
	// 3. Structured items array: ONLY strongly-typed attachment items with non-contradictory identity!
	if arr, ok := m["items"].([]any); ok {
		for _, el := range arr {
			if obj, ok := el.(map[string]any); ok {
				okM, bad := matchAuthoritativeAttachmentObj(obj, true, true)
				if bad {
					return false, true
				}
				if okM {
					return true, false
				}
			}
		}
	}
	return false, false
}

func (e *Engine) handleBotEntryAttachment(w http.ResponseWriter, r *http.Request) {
	botID := r.PathValue("id")
	entryID := r.PathValue("entryId")
	ref := strings.TrimSpace(r.PathValue("ref"))
	bot, err := e.GetBot(r.Context(), botID)
	if err != nil {
		writeError(w, err)
		return
	}
	if ref == "" || strings.Contains(ref, "/") || strings.Contains(ref, `\`) || ref == "." || ref == ".." {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid attachment ref"})
		return
	}
	items, _, _, err := e.queryEventsPage(r.Context(), `WHERE bot_id = ? AND id = ?`, []any{botID, entryID}, 0, 1)
	if err != nil {
		writeError(w, err)
		return
	}
	if len(items) > 0 {
		// P1-15 & P2-1 (R6): Reject malformed attachment metadata with HTTP 400; missing ownership with HTTP 404!
		owns, malformed := entryOwnsAttachmentRef(items[0].Payload, ref)
		if malformed {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "malformed attachment metadata on entry"})
			return
		}
		if !owns {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "attachment not associated with entry"})
			return
		}
	} else {
		composer, found := e.lookupBotDMEntryComposer(r.Context(), bot, entryID)
		if !found || composer == nil {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "entry not found"})
			return
		}
		owns := false
		for _, att := range projectComposerAttachmentEntries(e.dataDir, composer.Items) {
			if att.ref == ref {
				owns = true
				break
			}
		}
		if !owns {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "attachment not associated with entry"})
			return
		}
	}

	chains := [][]string{{"bots", botID, "attachments"}}
	if sid := strings.TrimSpace(bot.SessionID); sid != "" && validChannelPathSegment(sid) {
		chains = append(chains, []string{"attachments", sid})
	}
	for _, chain := range chains {
		dataRoot, rErr := os.OpenRoot(e.dataDir)
		if rErr != nil {
			continue
		}
		cur := dataRoot
		okChain := true
		for _, seg := range chain {
			info, lErr := cur.Lstat(seg)
			if lErr != nil || info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
				okChain = false
				break
			}
			next, oErr := cur.OpenRoot(seg)
			if cur != dataRoot {
				_ = cur.Close()
			}
			if oErr != nil {
				okChain = false
				cur = nil
				break
			}
			cur = next
		}
		if !okChain || cur == nil {
			if cur != nil && cur != dataRoot {
				_ = cur.Close()
			}
			_ = dataRoot.Close()
			continue
		}
		linfo, lErr := cur.Lstat(ref)
		if lErr != nil || linfo.Mode()&os.ModeSymlink != 0 || !linfo.Mode().IsRegular() {
			if cur != dataRoot {
				_ = cur.Close()
			}
			_ = dataRoot.Close()
			continue
		}
		f, oErr := cur.OpenFile(ref, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
		if cur != dataRoot {
			_ = cur.Close()
		}
		_ = dataRoot.Close()
		if oErr != nil {
			continue
		}
		fi, sErr := f.Stat()
		if sErr != nil || !fi.Mode().IsRegular() || fi.Size() > maxChannelAttachmentBytes {
			_ = f.Close()
			continue
		}
		var head [512]byte
		n, _ := io.ReadFull(f, head[:])
		ct := stripMIMEParams(mime.TypeByExtension(filepath.Ext(ref)))
		if ct == "" {
			ct = detectSafeAttachmentMIME("", ref, head[:n])
		}
		w.Header().Set("Content-Type", ct)
		w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
		w.Header().Set("X-Content-Type-Options", "nosniff")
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
		_ = f.Close()
		return
	}
	writeJSON(w, http.StatusNotFound, map[string]string{"error": "attachment not found"})
}

func decodeJSONBody(r *http.Request, dst any) error {
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxHTTPBodyBytes+1))
	if err != nil {
		return errors.New("failed to read request body")
	}
	if len(raw) > maxHTTPBodyBytes {
		return errors.New("request body too large")
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return errors.New("request body is empty")
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		return errors.New("invalid JSON body")
	}
	return nil
}

func parseIntQuery(r *http.Request, key string, fallback int) int {
	raw := strings.TrimSpace(r.URL.Query().Get(key))
	if raw == "" {
		return fallback
	}
	n, err := strconv.Atoi(raw)
	if err != nil {
		return fallback
	}
	return n
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ErrNotFound), errors.Is(err, storage.ErrNotFound):
		writeJSON(w, http.StatusNotFound, map[string]string{"error": err.Error()})
	case errors.Is(err, ErrInvalidArgument), errors.Is(err, ErrPathOutsideJail), errors.Is(err, storage.ErrInvalid):
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
	case errors.Is(err, ErrPermissionDenied):
		writeJSON(w, http.StatusForbidden, map[string]string{"error": err.Error()})
	case errors.Is(err, ErrConflict), errors.Is(err, ErrAgentNotReady), errors.Is(err, storage.ErrConflict):
		writeJSON(w, http.StatusConflict, map[string]string{"error": err.Error()})
	case errors.Is(err, ErrNotImplemented):
		writeJSON(w, http.StatusNotImplemented, map[string]string{"error": err.Error()})
	default:
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
	}
}

type composerAliases struct {
	Context  []map[string]any `json:"contextItems"`
	Document map[string]any   `json:"composerDocument"`
}

func (a composerAliases) apply(req *BotMessageRequest) {
	if req.ContextItems == nil {
		req.ContextItems = a.Context
	}
	if req.ComposerDocument == nil {
		req.ComposerDocument = a.Document
	}
}
