package session

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/agentlaunch"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/catalog"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

const (
	maxJSONBodyBytes   = 1 * 1024 * 1024
	maxAttachmentBytes = 25 * 1024 * 1024
)

// RegisterRoutes mounts the Session/Turn/Event/Approval/Task/Catalog/Agent/Usage/Quota/Menubar
// HTTP endpoints defined in 01-ui-desktop-contract.md Sections 2.2 A4, A5, and A9.
func (m *Manager) RegisterRoutes(mux *http.ServeMux) {
	// ---- A4. Sessions, Events, Interactions, Attachments & Tasks ----
	mux.HandleFunc("GET /api/sessions", m.handleListSessions)
	mux.HandleFunc("POST /api/sessions", m.handleCreateSession)
	mux.HandleFunc("POST /api/sessions/reorder", m.handleReorderSessions)
	mux.HandleFunc("GET /api/sessions/{id}", m.handleGetSession)
	mux.HandleFunc("PATCH /api/sessions/{id}", m.handlePatchSession)
	mux.HandleFunc("DELETE /api/sessions/{id}", m.handleDeleteSession)
	mux.HandleFunc("GET /api/sessions/{id}/events", m.handleListEvents)
	mux.HandleFunc("GET /api/sessions/{id}/trace", m.handleListTrace)
	mux.HandleFunc("GET /api/sessions/{id}/native-config", m.handleGetNativeConfig)
	mux.HandleFunc("GET /api/sessions/{id}/slash", m.handleGetSlashCommands)
	mux.HandleFunc("POST /api/sessions/{id}/archive", m.handleArchiveSession)
	mux.HandleFunc("POST /api/sessions/{id}/later", m.handleLaterSession)
	mux.HandleFunc("POST /api/sessions/{id}/rebind-agent", m.handleRebindAgent)
	mux.HandleFunc("POST /api/sessions/{id}/complete", m.handleCompleteSession)
	mux.HandleFunc("POST /api/sessions/{id}/reopen", m.handleReopenSession)
	mux.HandleFunc("POST /api/sessions/{id}/abandon", m.handleAbandonSession)
	mux.HandleFunc("POST /api/sessions/{id}/merge", m.handleMergeSession)
	mux.HandleFunc("POST /api/sessions/{id}/drop", m.handleDropSession)
	mux.HandleFunc("POST /api/sessions/{id}/fork", m.handleForkSession)
	mux.HandleFunc("POST /api/sessions/{id}/stop", m.handleStopSession)
	mux.HandleFunc("POST /api/sessions/{id}/messages", m.handleSendMessage)
	mux.HandleFunc("GET /api/sessions/{id}/sends/{sendId}", m.handleSendStatus)
	mux.HandleFunc("GET /api/sessions/{id}/interactions", m.handleListInteractions)
	mux.HandleFunc("POST /api/sessions/{id}/interactions/{interactionId}/respond", m.handleRespondInteraction)
	mux.HandleFunc("GET /api/sessions/{id}/sidechats", m.handleListSidechats)
	mux.HandleFunc("POST /api/sessions/{id}/attachments", m.handleUploadAttachment)
	mux.HandleFunc("GET /api/sessions/{id}/attachments/{filename}", m.handleGetAttachment)

	mux.HandleFunc("GET /api/tasks", m.handleListTasks)
	mux.HandleFunc("POST /api/tasks", m.handleCreateTask)
	mux.HandleFunc("POST /api/tasks/reorder", m.handleReorderTasks)
	mux.HandleFunc("PATCH /api/tasks/{id}", m.handleUpdateTask)
	mux.HandleFunc("DELETE /api/tasks/{id}", m.handleDeleteTask)
	mux.HandleFunc("POST /api/tasks/{id}/subtasks", m.handleCreateSubtask)

	// ---- A5. Proxies, Catalog & Agents ----
	mux.HandleFunc("GET /api/proxies", m.handleListProxies)
	mux.HandleFunc("POST /api/proxies/sync", m.handleSyncProxies)
	mux.HandleFunc("GET /api/proxies/{pluginId}", m.handleGetProxy)
	mux.HandleFunc("GET /api/proxies/{pluginId}/logo", m.handleGetProxyLogoQuery)
	mux.HandleFunc("GET /api/proxies/{pluginId}/logo/{variant}", m.handleGetProxyLogoVariant)
	mux.HandleFunc("GET /api/proxies/{pluginId}/docs/{document}", m.handleGetProxyDoc)
	mux.HandleFunc("POST /api/proxies/{pluginId}/install", m.handleInstallProxyPlugin)
	mux.HandleFunc("POST /api/proxies/{pluginId}/update", m.handleUpdateProxyPlugin)
	mux.HandleFunc("POST /api/proxies/{pluginId}/rollback", m.handleRollbackProxyPlugin)
	mux.HandleFunc("POST /api/proxies/{pluginId}/uninstall", m.handleUninstallProxyPlugin)
	mux.HandleFunc("DELETE /api/proxies/{pluginId}", m.handleUninstallProxyPlugin)
	mux.HandleFunc("GET /api/proxies/{pluginId}/draft-defaults", m.handleProxyDraftDefaults)
	mux.HandleFunc("GET /api/proxies/{pluginId}/runtime", m.handleGetProxyRuntime)
	mux.HandleFunc("PUT /api/proxies/{pluginId}/runtime", m.handleSelectProxyRuntime)
	mux.HandleFunc("POST /api/proxies/{pluginId}/runtime/select", m.handleSelectProxyRuntime)
	mux.HandleFunc("POST /api/proxies/{pluginId}/runtime/discover", m.handleDiscoverProxyRuntime)
	mux.HandleFunc("POST /api/proxies/{pluginId}/runtime/probe", m.handleProbeProxyRuntime)
	mux.HandleFunc("POST /api/proxies/{pluginId}/runtime/install", m.handleInstallProxyRuntime)
	mux.HandleFunc("GET /api/proxies/{pluginId}/launch-catalog", m.handleGetProxyLaunchCatalog)

	mux.HandleFunc("GET /api/proxy/{executor}/models", m.handleGetProxyModels)
	mux.HandleFunc("GET /api/proxy/{executor}/capabilities", m.handleGetProxyCapabilities)
	mux.HandleFunc("POST /api/proxy/{executor}/catalog/resolve", m.handleResolveProxyCatalog)
	mux.HandleFunc("GET /api/proxy/{executor}/slash", m.handleGetProxySlash)
	mux.HandleFunc("GET /api/proxy/{executor}/native-sessions", m.handleListProxyNativeSessions)

	mux.HandleFunc("GET /api/agents", m.handleListAgents)
	mux.HandleFunc("POST /api/agents", m.handleCreateAgent)
	mux.HandleFunc("GET /api/agents/official-quota", m.handleGetOfficialQuota)
	mux.HandleFunc("GET /api/agents/launch-catalog", m.handleListLaunchCatalogs)
	mux.HandleFunc("GET /api/agents/{id}", m.handleGetAgent)
	mux.HandleFunc("PATCH /api/agents/{id}", m.handleUpdateAgent)
	mux.HandleFunc("PUT /api/agents/{id}", m.handleUpdateAgent)
	mux.HandleFunc("DELETE /api/agents/{id}", m.handleDeleteAgent)
	mux.HandleFunc("GET /api/agents/{id}/impact", m.handleGetAgentImpact)
	mux.HandleFunc("GET /api/agents/{id}/launch", m.handleGetAgentLaunch)
	mux.HandleFunc("PUT /api/agents/{id}/launch", m.handlePutAgentLaunch)
	mux.HandleFunc("POST /api/agents/{id}/launch-preview", m.handleLaunchPreview)
	mux.HandleFunc("POST /api/agents/{id}/probe", m.handleProbeAgent)
	mux.HandleFunc("POST /api/agents/{id}/check-runtime", m.handleCheckAgentRuntime)
	mux.HandleFunc("POST /api/agents/{id}/official-quota/refresh", m.handleRefreshOfficialQuota)
	mux.HandleFunc("GET /api/agents/{agentId}/customizations", m.handleListAgentCustomizations)
	mux.HandleFunc("GET /api/agents/{agentId}/customizations/{kind}/items/{itemId}", m.handleGetAgentCustomizationDetail)

	// ---- A6. Local Applications & Remote Working Trees ----
	mux.HandleFunc("GET /api/apps", m.handleListApps)
	mux.HandleFunc("GET /api/apps/icon", m.handleGetAppIcon)
	mux.HandleFunc("GET /api/remote/working-trees", m.handleRemoteWorkingTrees)

	// ---- A9. Usage & Menubar ----
	mux.HandleFunc("GET /api/usage/summary", m.handleUsageSummary)
	mux.HandleFunc("POST /api/usage/clear", m.handleUsageClear)
	mux.HandleFunc("GET /api/menubar/snapshot", m.handleMenubarSnapshot)
	mux.HandleFunc("GET /api/menubar/pending", m.handleMenubarPending)
	mux.HandleFunc("POST /api/menubar/navigate", m.handleMenubarNavigate)
}

func (m *Manager) handleListSessions(w http.ResponseWriter, r *http.Request) {
	filter := storage.SessionArchiveActive
	switch r.URL.Query().Get("archived") {
	case "true":
		filter = storage.SessionArchiveArchivedOnly
	case "all":
		filter = storage.SessionArchiveAll
	}
	list, err := m.ListSessions(r.Context(), filter)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	out := make([]storage.SessionWire, 0, len(list))
	for _, s := range list {
		out = append(out, m.sessionToWire(r.Context(), s))
	}
	writeJSON(w, http.StatusOK, out)
}

func (m *Manager) handleCreateSession(w http.ResponseWriter, r *http.Request) {
	var in CreateSessionInput
	if err := decodeJSON(r, &in); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	sess, err := m.CreateSession(r.Context(), in)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, m.sessionToWire(r.Context(), sess))
}

func (m *Manager) handleReorderSessions(w http.ResponseWriter, r *http.Request) {
	var body struct {
		IDs []string `json:"ids"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	if err := m.ReorderSessions(r.Context(), body.IDs); err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (m *Manager) handleGetSession(w http.ResponseWriter, r *http.Request) {
	sess, err := m.GetSession(r.Context(), r.PathValue("id"))
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, m.sessionToWire(r.Context(), sess))
}

func (m *Manager) handlePatchSession(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name             *string `json:"name"`
		ApprovalMode     *string `json:"approval_mode"`
		Model            *string `json:"model"`
		ThinkingEffort   *string `json:"thinking_effort"`
		ServiceTier      *string `json:"service_tier"`
		Pinned           *bool   `json:"pinned"`
		Unread           *bool   `json:"unread"`
		ExpectedRevision *int    `json:"expected_session_revision"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	updated, err := m.PatchSession(r.Context(), r.PathValue("id"), SessionPatch{
		Name:             body.Name,
		ApprovalMode:     body.ApprovalMode,
		Model:            body.Model,
		ThinkingEffort:   body.ThinkingEffort,
		ServiceTier:      body.ServiceTier,
		Pinned:           body.Pinned,
		Unread:           body.Unread,
		ExpectedRevision: body.ExpectedRevision,
	})
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, m.sessionToWire(r.Context(), updated))
}

func (m *Manager) handleDeleteSession(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ConfirmedSidechatIDs []string `json:"confirmed_sidechat_ids"`
	}
	_ = decodeOptionalJSON(r, &body)
	if err := m.DeleteSession(r.Context(), r.PathValue("id"), body.ConfirmedSidechatIDs); err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// handleListEvents implements packages/web/src/api.ts:164-198 pagination semantics (P1-19, P1-21):
// query parameter `before` (with `before_turn` alias) and response `{ events, hasMore, nextCursor }`.
func (m *Manager) handleListEvents(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if _, err := m.GetSession(r.Context(), id); err != nil {
		writeDomainError(w, err)
		return
	}
	q := r.URL.Query()
	maxTurns := 0
	if s := q.Get("limit"); s != "" {
		n, err := strconv.Atoi(s)
		if err != nil || n < 0 {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid limit"})
			return
		}
		maxTurns = n
	}
	beforeTurn := 0
	beforeStr := q.Get("before")
	if beforeStr == "" {
		beforeStr = q.Get("before_turn")
	}
	if beforeStr != "" {
		n, err := strconv.Atoi(beforeStr)
		if err != nil || n < 0 {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid before cursor"})
			return
		}
		beforeTurn = n
	}

	page, err := m.events.ListEventsPage(r.Context(), id, beforeTurn, maxTurns)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	resp := map[string]any{
		"events":     page.Events,
		"hasMore":    page.HasMore,
		"nextCursor": page.NextCursor,
	}
	if q.Get("include_trace") == "1" {
		if traces, err := m.events.ListTraceEvents(r.Context(), id, 0); err == nil {
			resp["trace"] = traces
		}
	}
	writeJSON(w, http.StatusOK, resp)
}

func (m *Manager) handleListTrace(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if _, err := m.GetSession(r.Context(), id); err != nil {
		writeDomainError(w, err)
		return
	}
	turnNum := 0
	if s := r.URL.Query().Get("turn"); s != "" {
		if n, err := strconv.Atoi(s); err == nil {
			turnNum = n
		}
	}
	traces, err := m.events.ListTraceEvents(r.Context(), id, turnNum)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"events": traces})
}

// handleGetNativeConfig returns the canonical @gian/shared ExecutorConfigState (with schemaVersion)
// and converted NativeConfigOption DTOs matching sessionToWire (P1-11).
func (m *Manager) handleGetNativeConfig(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	sess, err := m.GetSession(r.Context(), id)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	wire := m.sessionToWire(r.Context(), sess)
	opts := wire.NativeConfigOptions
	if opts == nil {
		opts = []any{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"state":   wire.ExecutorConfig,
		"options": opts,
	})
}

func (m *Manager) handleGetSlashCommands(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if _, err := m.GetSession(r.Context(), id); err != nil {
		writeDomainError(w, err)
		return
	}
	cmds := []proxy.SlashCommand{}
	if ls := m.getLiveSession(id); ls != nil {
		m.liveMu.RLock()
		if len(ls.slashCommands) > 0 {
			cmds = append(cmds, ls.slashCommands...)
		}
		m.liveMu.RUnlock()
	}
	writeJSON(w, http.StatusOK, map[string]any{"commands": cmds})
}

func (m *Manager) handleArchiveSession(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Archived         bool `json:"archived"`
		ExpectedRevision int  `json:"expected_session_revision"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	sess, err := m.ArchiveSession(r.Context(), r.PathValue("id"), body.Archived, body.ExpectedRevision)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, m.sessionToWire(r.Context(), sess))
}

func (m *Manager) handleLaterSession(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Later            bool    `json:"later"`
		RemindAt         *string `json:"remind_at"`
		ExpectedRevision *int    `json:"expected_session_revision"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	sess, err := m.PatchSession(r.Context(), r.PathValue("id"), SessionPatch{
		Later:            &body.Later,
		RemindAt:         &body.RemindAt,
		ExpectedRevision: body.ExpectedRevision,
	})
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, m.sessionToWire(r.Context(), sess))
}

func (m *Manager) handleRebindAgent(w http.ResponseWriter, r *http.Request) {
	var body struct {
		AgentID          string `json:"agent_id"`
		ExpectedRevision *int   `json:"expected_session_revision"`
	}
	if err := decodeJSON(r, &body); err != nil || body.AgentID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "agent_id is required"})
		return
	}
	if _, err := m.db.Agents().Get(r.Context(), body.AgentID); err != nil {
		writeDomainError(w, err)
		return
	}
	sess, err := m.PatchSession(r.Context(), r.PathValue("id"), SessionPatch{
		AgentID:          &body.AgentID,
		ExpectedRevision: body.ExpectedRevision,
	})
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, m.sessionToWire(r.Context(), sess))
}

func (m *Manager) handleCompleteSession(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ExpectedRevision *int `json:"expected_session_revision"`
	}
	_ = decodeOptionalJSON(r, &body)
	st := "done"
	completed := true
	sess, err := m.PatchSession(r.Context(), r.PathValue("id"), SessionPatch{
		Status:           &st,
		Completed:        &completed,
		ExpectedRevision: body.ExpectedRevision,
	})
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, m.sessionToWire(r.Context(), sess))
}

func (m *Manager) handleReopenSession(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ExpectedRevision *int `json:"expected_session_revision"`
	}
	_ = decodeOptionalJSON(r, &body)
	st := "done"
	completed := false
	sess, err := m.PatchSession(r.Context(), r.PathValue("id"), SessionPatch{
		Status:           &st,
		Completed:        &completed,
		ExpectedRevision: body.ExpectedRevision,
	})
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, m.sessionToWire(r.Context(), sess))
}

func (m *Manager) handleAbandonSession(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ExpectedRevision *int `json:"expected_session_revision"`
	}
	_ = decodeOptionalJSON(r, &body)
	st := "abandoned"
	sess, err := m.PatchSession(r.Context(), r.PathValue("id"), SessionPatch{
		Status:           &st,
		ExpectedRevision: body.ExpectedRevision,
	})
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, m.sessionToWire(r.Context(), sess))
}

func decodeStrictOptionalJSON(r *http.Request, dst any) error {
	if r.Body == nil {
		return nil
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxJSONBodyBytes+1))
	if err != nil {
		return err
	}
	if len(raw) > maxJSONBodyBytes {
		return fmt.Errorf("request body too large")
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil
	}
	// P1-01 (Round 5): Strictly reject JSON `null` (and non-object literals) with 400!
	if trimmed[0] != '{' {
		return fmt.Errorf("request body must be a JSON object")
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return err
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		return fmt.Errorf("unexpected trailing JSON content")
	}
	return nil
}

// verifySessionWorktreeOwnership confirms worktreePath is a real linked worktree registered
// under wsPath (and not the primary workspace itself) AND that its checked-out branch matches
// expectedBranch when set before running any git mutation (P0-02, P0-03).
func verifySessionWorktreeOwnership(ctx context.Context, wsPath, worktreePath, expectedBranch string) error {
	realWS, err := filepath.EvalSymlinks(wsPath)
	if err != nil {
		return fmt.Errorf("workspace path invalid: %w", err)
	}
	realWT, err := filepath.EvalSymlinks(worktreePath)
	if err != nil {
		return fmt.Errorf("worktree path invalid: %w", err)
	}
	if realWS == realWT {
		return fmt.Errorf("session worktree cannot be the main workspace root")
	}
	out, err := exec.CommandContext(ctx, "git", "-C", wsPath, "worktree", "list", "--porcelain").Output()
	if err != nil {
		return fmt.Errorf("workspace is not a valid git repository")
	}
	owned := false
	for _, line := range strings.Split(string(out), "\n") {
		if strings.HasPrefix(line, "worktree ") {
			p := strings.TrimSpace(strings.TrimPrefix(line, "worktree "))
			if rp, rErr := filepath.EvalSymlinks(p); rErr == nil && rp == realWT {
				owned = true
				break
			}
		}
	}
	if !owned {
		return fmt.Errorf("worktree %q is not owned by workspace repository", worktreePath)
	}
	if expectedBranch != "" {
		wtBranchOut, err := exec.CommandContext(ctx, "git", "-C", worktreePath, "rev-parse", "--abbrev-ref", "HEAD").Output()
		if err != nil {
			return fmt.Errorf("unable to verify worktree HEAD branch")
		}
		actualBranch := strings.TrimSpace(string(wtBranchOut))
		if actualBranch != expectedBranch {
			return fmt.Errorf("worktree HEAD branch %q does not match session owned branch %q", actualBranch, expectedBranch)
		}
	}
	return nil
}

// handleMergeSession serializes per-session lifecycle/worktree operations, rejects malformed JSON
// with 400, validates revision CAS, worktree branch ownership, clean state, and base branch strictly
// BEFORE invoking any mutating git command (P0-02, P0-03, P1-17).
func (m *Manager) handleMergeSession(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ExpectedRevision *int `json:"expected_session_revision"`
	}
	if err := decodeStrictOptionalJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body: " + err.Error()})
		return
	}
	sessID := r.PathValue("id")
	if m.isSessionCreating(sessID) {
		writeDomainError(w, fmt.Errorf("%w: session %q creation is still in progress", ErrConflict, sessID))
		return
	}
	unlock := m.lockSessionOp(sessID)
	defer unlock()
	if m.isSessionCreating(sessID) {
		writeDomainError(w, fmt.Errorf("%w: session %q creation is still in progress", ErrConflict, sessID))
		return
	}

	sess, err := m.GetSession(r.Context(), sessID)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	// P0-02 + P0-03: Validate optimistic revision under per-session lock BEFORE touching git!
	if body.ExpectedRevision != nil && *body.ExpectedRevision != sess.Revision {
		writeJSON(w, http.StatusConflict, map[string]any{
			"error":           "session revision mismatch",
			"actual_revision": sess.Revision,
		})
		return
	}
	// P1-01 (Round 6 & Round 7): Reject destructive merge while a turn is active/reserved (race-free under liveMu)!
	if m.hasActiveTurn(sessID) || sess.Status == "running" {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "cannot merge worktree while a turn is active"})
		return
	}
	if sess.WorktreePath == nil || *sess.WorktreePath == "" || sess.WorktreeBranch == nil || *sess.WorktreeBranch == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "session has no linked git worktree"})
		return
	}
	if sess.WorkspaceID == nil || *sess.WorkspaceID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "session has no workspace for git merge"})
		return
	}
	wsRow, err := m.db.Workspaces().Get(r.Context(), *sess.WorkspaceID)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	if err := exec.CommandContext(r.Context(), "git", "-C", wsRow.Path, "rev-parse", "--is-inside-work-tree").Run(); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "workspace is not a git repository"})
		return
	}
	if err := verifySessionWorktreeOwnership(r.Context(), wsRow.Path, *sess.WorktreePath, *sess.WorktreeBranch); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	// Reject dirty workspace or dirty worktree before merging!
	if wsStat, err := exec.CommandContext(r.Context(), "git", "-C", wsRow.Path, "status", "--porcelain").Output(); err != nil || len(bytes.TrimSpace(wsStat)) > 0 {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "workspace has uncommitted changes; commit or stash before merge"})
		return
	}
	if wtStat, err := exec.CommandContext(r.Context(), "git", "-C", *sess.WorktreePath, "status", "--porcelain").Output(); err != nil || len(bytes.TrimSpace(wtStat)) > 0 {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "session worktree has uncommitted changes; commit before merge"})
		return
	}
	if sess.BaseBranch != nil && *sess.BaseBranch != "" {
		curBranchOut, err := exec.CommandContext(r.Context(), "git", "-C", wsRow.Path, "rev-parse", "--abbrev-ref", "HEAD").Output()
		if err != nil || strings.TrimSpace(string(curBranchOut)) != *sess.BaseBranch {
			writeJSON(w, http.StatusConflict, map[string]string{"error": "workspace HEAD does not match session base branch"})
			return
		}
	}
	// Re-verify persisted DB revision right before invoking the mutating git command!
	if fresh, err := m.GetSession(r.Context(), sessID); err != nil {
		writeDomainError(w, err)
		return
	} else if body.ExpectedRevision != nil && *body.ExpectedRevision != fresh.Revision {
		writeJSON(w, http.StatusConflict, map[string]any{
			"error":           "session revision changed before merge",
			"actual_revision": fresh.Revision,
		})
		return
	}
	if out, err := exec.CommandContext(r.Context(), "git", "-C", wsRow.Path, "merge", "--no-edit", *sess.WorktreeBranch).CombinedOutput(); err != nil {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "git merge failed: " + strings.TrimSpace(string(out))})
		return
	}
	outcome := "merged"
	// P1-01 (Round 5): Git merge already succeeded while holding lockSessionOp; persist DB outcome
	// with a bounded non-cancelled context and without failing on any background revision bump so
	// Git state and SQLite can never diverge.
	dbCtx, dbCancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
	defer dbCancel()
	updated, err := m.patchSessionLocked(dbCtx, sess.ID, SessionPatch{
		WorktreeOutcome: &outcome,
	})
	if err != nil {
		writeDomainError(w, err)
		return
	}
	m.emit("workspace:git-updated", updated.ID, map[string]any{
		"type":         "workspace:git-updated",
		"workspace_id": *updated.WorkspaceID,
		"session_id":   updated.ID,
		"outcome":      outcome,
	})
	writeJSON(w, http.StatusOK, m.sessionToWire(r.Context(), updated))
}

// handleDropSession serializes per-session lifecycle/worktree operations, rejects malformed JSON
// with 400, validates revision CAS, worktree branch ownership, and clean/dirty confirmation
// strictly BEFORE invoking any mutating git command (P0-02, P0-03, P1-17).
func (m *Manager) handleDropSession(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ExpectedRevision *int `json:"expected_session_revision"`
		ConfirmDirty     bool `json:"confirm_dirty,omitempty"`
	}
	if err := decodeStrictOptionalJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body: " + err.Error()})
		return
	}
	sessID := r.PathValue("id")
	if m.isSessionCreating(sessID) {
		writeDomainError(w, fmt.Errorf("%w: session %q creation is still in progress", ErrConflict, sessID))
		return
	}
	unlock := m.lockSessionOp(sessID)
	defer unlock()
	if m.isSessionCreating(sessID) {
		writeDomainError(w, fmt.Errorf("%w: session %q creation is still in progress", ErrConflict, sessID))
		return
	}

	sess, err := m.GetSession(r.Context(), sessID)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	// P0-02 + P0-03: Validate optimistic revision under per-session lock BEFORE touching git!
	if body.ExpectedRevision != nil && *body.ExpectedRevision != sess.Revision {
		writeJSON(w, http.StatusConflict, map[string]any{
			"error":           "session revision mismatch",
			"actual_revision": sess.Revision,
		})
		return
	}
	// P1-01 (Round 6 & Round 7): Reject destructive drop while a turn is active/reserved (race-free under liveMu)!
	if m.hasActiveTurn(sessID) || sess.Status == "running" {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "cannot drop worktree while a turn is active"})
		return
	}
	if sess.WorktreePath == nil || *sess.WorktreePath == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "session has no linked git worktree"})
		return
	}
	if sess.WorkspaceID == nil || *sess.WorkspaceID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "session has no workspace for git drop"})
		return
	}
	wsRow, err := m.db.Workspaces().Get(r.Context(), *sess.WorkspaceID)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	if err := exec.CommandContext(r.Context(), "git", "-C", wsRow.Path, "rev-parse", "--is-inside-work-tree").Run(); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "workspace is not a git repository"})
		return
	}
	expectedBranch := ""
	if sess.WorktreeBranch != nil {
		expectedBranch = *sess.WorktreeBranch
	}
	if err := verifySessionWorktreeOwnership(r.Context(), wsRow.Path, *sess.WorktreePath, expectedBranch); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	wtStat, err := exec.CommandContext(r.Context(), "git", "-C", *sess.WorktreePath, "status", "--porcelain").Output()
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "unable to inspect worktree dirty state"})
		return
	}
	isDirty := len(bytes.TrimSpace(wtStat)) > 0
	if isDirty && !body.ConfirmDirty {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "worktree has uncommitted changes; pass confirm_dirty=true to discard"})
		return
	}
	// Re-verify persisted DB revision right before invoking the mutating git command!
	if fresh, err := m.GetSession(r.Context(), sessID); err != nil {
		writeDomainError(w, err)
		return
	} else if body.ExpectedRevision != nil && *body.ExpectedRevision != fresh.Revision {
		writeJSON(w, http.StatusConflict, map[string]any{
			"error":           "session revision changed before drop",
			"actual_revision": fresh.Revision,
		})
		return
	}
	removeArgs := []string{"-C", wsRow.Path, "worktree", "remove"}
	if body.ConfirmDirty && isDirty {
		removeArgs = append(removeArgs, "--force")
	}
	removeArgs = append(removeArgs, *sess.WorktreePath)
	if out, err := exec.CommandContext(r.Context(), "git", removeArgs...).CombinedOutput(); err != nil {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "git worktree remove failed: " + strings.TrimSpace(string(out))})
		return
	}
	outcome := "discarded"
	// P1-01 (Round 5): Git worktree remove already succeeded while holding lockSessionOp; persist
	// DB outcome reliably so Git and SQLite cannot diverge!
	dbCtx, dbCancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
	defer dbCancel()
	updated, err := m.patchSessionLocked(dbCtx, sess.ID, SessionPatch{
		WorktreeOutcome: &outcome,
	})
	if err != nil {
		writeDomainError(w, err)
		return
	}
	m.emit("workspace:git-updated", updated.ID, map[string]any{
		"type":         "workspace:git-updated",
		"workspace_id": *updated.WorkspaceID,
		"session_id":   updated.ID,
		"outcome":      outcome,
	})
	writeJSON(w, http.StatusOK, m.sessionToWire(r.Context(), updated))
}

func (m *Manager) handleForkSession(w http.ResponseWriter, r *http.Request) {
	var in ForkSessionInput
	_ = decodeOptionalJSON(r, &in)
	in.SourceSessionID = r.PathValue("id")
	sess, _, err := m.ForkSession(r.Context(), in)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, m.sessionToWire(r.Context(), sess))
}

func (m *Manager) handleStopSession(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ExpectedRevision *int `json:"expected_session_revision"`
	}
	_ = decodeOptionalJSON(r, &body)
	alreadyIdle, err := m.StopSession(r.Context(), r.PathValue("id"), body.ExpectedRevision)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"already_idle": alreadyIdle})
}

func (m *Manager) handleSendMessage(w http.ResponseWriter, r *http.Request) {
	var in SendMessageInput
	if err := decodeJSON(r, &in); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	in.SessionID = r.PathValue("id")
	receipt, err := m.SendMessage(WithOwnerComposer(r.Context()), in)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, receipt)
}

func (m *Manager) handleListInteractions(w http.ResponseWriter, r *http.Request) {
	pendingOnly := r.URL.Query().Get("status") == "pending"
	items, err := m.ListInteractions(r.Context(), r.PathValue("id"), pendingOnly)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	wire := make([]ApprovalWire, 0, len(items))
	for _, item := range items {
		wire = append(wire, item.ToApprovalWire())
	}
	writeJSON(w, http.StatusOK, map[string]any{"interactions": wire})
}

func (m *Manager) handleRespondInteraction(w http.ResponseWriter, r *http.Request) {
	var in RespondInteractionInput
	if err := decodeJSON(r, &in); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	in.SessionID = r.PathValue("id")
	in.InteractionID = r.PathValue("interactionId")
	updated, err := m.RespondInteraction(r.Context(), in)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, updated.ToApprovalWire())
}

func (m *Manager) handleListSidechats(w http.ResponseWriter, r *http.Request) {
	items, err := m.ListSidechats(r.Context(), r.PathValue("id"))
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"sidechats": items})
}

// ---- Session Attachments (P1-21, descriptor-confined via os.OpenRoot) ----

func sanitizeAttachmentFilename(name string) (string, error) {
	base := filepath.Base(strings.TrimSpace(name))
	if base == "" || base == "." || base == ".." || strings.ContainsAny(base, `/\`) {
		return "", fmt.Errorf("%w: invalid attachment filename", ErrInvalidArgument)
	}
	return base, nil
}

// openSessionAttachmentRoot opens <dataDir>/attachments/<sessionID> strictly via Go 1.26
// descriptor-confined os.Root traversal from trusted dataDir so symlinked `attachments` or
// `<sessionID>` roots can NEVER escape dataDir (P1-05).
func (m *Manager) openSessionAttachmentRoot(sessionID string) (*os.Root, string, error) {
	if m.dataDir == "" {
		return nil, "", fmt.Errorf("%w: attachment storage unavailable", ErrInvalidArgument)
	}
	if strings.ContainsAny(sessionID, `/\`) || sessionID == "" || sessionID == "." || sessionID == ".." {
		return nil, "", fmt.Errorf("%w: invalid session id", ErrInvalidArgument)
	}
	if info, err := os.Lstat(m.dataDir); err != nil || info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return nil, "", fmt.Errorf("%w: data directory is unsafe", ErrInvalidArgument)
	}
	dataRoot, err := os.OpenRoot(m.dataDir)
	if err != nil {
		return nil, "", err
	}
	defer dataRoot.Close()

	ensureSub := func(parent *os.Root, seg string) (*os.Root, error) {
		if info, err := parent.Lstat(seg); err == nil {
			if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
				return nil, fmt.Errorf("%w: attachment root component %q is a symlink", ErrInvalidArgument, seg)
			}
		} else if errors.Is(err, os.ErrNotExist) {
			if err := parent.Mkdir(seg, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
				return nil, err
			}
		} else {
			return nil, err
		}
		return parent.OpenRoot(seg)
	}

	attRoot, err := ensureSub(dataRoot, "attachments")
	if err != nil {
		return nil, "", err
	}
	defer attRoot.Close()

	sessRoot, err := ensureSub(attRoot, sessionID)
	if err != nil {
		return nil, "", err
	}
	return sessRoot, filepath.Join(m.dataDir, "attachments", sessionID), nil
}

func (m *Manager) handleUploadAttachment(w http.ResponseWriter, r *http.Request) {
	sessionID := r.PathValue("id")
	if _, err := m.GetSession(r.Context(), sessionID); err != nil {
		writeDomainError(w, err)
		return
	}
	root, dir, err := m.openSessionAttachmentRoot(sessionID)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	defer root.Close()

	r.Body = http.MaxBytesReader(w, r.Body, maxAttachmentBytes+64*1024)
	var data []byte
	var rawName string
	var mimeType string

	ct := r.Header.Get("Content-Type")
	if strings.HasPrefix(ct, "multipart/form-data") {
		if err := r.ParseMultipartForm(maxAttachmentBytes); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid multipart upload"})
			return
		}
		file, hdr, err := r.FormFile("file")
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "missing file field"})
			return
		}
		defer file.Close()
		rawName = hdr.Filename
		mimeType = hdr.Header.Get("Content-Type")
		data, err = io.ReadAll(io.LimitReader(file, maxAttachmentBytes+1))
		if err != nil || len(data) > maxAttachmentBytes {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "attachment too large"})
			return
		}
	} else {
		rawName = r.URL.Query().Get("filename")
		if rawName == "" {
			rawName = "attachment-" + uuid.NewString()[:8] + ".bin"
		}
		mimeType = ct
		var err error
		data, err = io.ReadAll(io.LimitReader(r.Body, maxAttachmentBytes+1))
		if err != nil || len(data) > maxAttachmentBytes {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": "attachment too large"})
			return
		}
	}
	safeName, err := sanitizeAttachmentFilename(rawName)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	storedName := uuid.NewString()[:8] + "-" + safeName

	f, err := root.OpenFile(storedName, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		_ = root.Remove(storedName)
		writeDomainError(w, err)
		return
	}
	if err := f.Close(); err != nil {
		writeDomainError(w, err)
		return
	}
	if mimeType == "" {
		mimeType = mime.TypeByExtension(filepath.Ext(storedName))
		if mimeType == "" {
			mimeType = http.DetectContentType(data)
		}
	}
	// P1-17: Exact Web UploadedAttachment DTO matching packages/web/src/api.ts:1544-1549 (`path`, `name`, `size`, `mime`)!
	writeJSON(w, http.StatusCreated, map[string]any{
		"path": filepath.Join(dir, storedName),
		"name": storedName,
		"size": len(data),
		"mime": mimeType,
	})
}

func (m *Manager) handleGetAttachment(w http.ResponseWriter, r *http.Request) {
	sessionID := r.PathValue("id")
	if _, err := m.GetSession(r.Context(), sessionID); err != nil {
		writeDomainError(w, err)
		return
	}
	safeName, err := sanitizeAttachmentFilename(r.PathValue("filename"))
	if err != nil {
		writeDomainError(w, err)
		return
	}
	root, _, err := m.openSessionAttachmentRoot(sessionID)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	defer root.Close()

	f, err := root.Open(safeName)
	if err != nil {
		if os.IsNotExist(err) {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "attachment not found"})
			return
		}
		writeDomainError(w, err)
		return
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxAttachmentBytes+1))
	if err != nil {
		writeDomainError(w, err)
		return
	}
	ct := mime.TypeByExtension(filepath.Ext(safeName))
	if ct == "" {
		ct = http.DetectContentType(data)
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

// ---- Tasks Handlers ----

func (m *Manager) handleListTasks(w http.ResponseWriter, r *http.Request) {
	tasks, err := m.ListTasks(r.Context())
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, tasks)
}

func (m *Manager) handleCreateTask(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name        string  `json:"name"`
		Description *string `json:"description"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	task, err := m.CreateTask(r.Context(), body.Name, body.Description)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, task)
}

func (m *Manager) handleUpdateTask(w http.ResponseWriter, r *http.Request) {
	var raw map[string]json.RawMessage
	if err := decodeJSON(r, &raw); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	var namePtr *string
	if v, ok := raw["name"]; ok {
		var s string
		if err := json.Unmarshal(v, &s); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid name"})
			return
		}
		namePtr = &s
	}
	var descPtr **string
	if v, ok := raw["description"]; ok {
		var s *string
		if err := json.Unmarshal(v, &s); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid description"})
			return
		}
		descPtr = &s
	}
	var statusPtr *string
	if v, ok := raw["status"]; ok {
		var s string
		if err := json.Unmarshal(v, &s); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid status"})
			return
		}
		statusPtr = &s
	}
	var pinnedPtr *bool
	if v, ok := raw["pinned"]; ok {
		var b bool
		if err := json.Unmarshal(v, &b); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid pinned"})
			return
		}
		pinnedPtr = &b
	}
	task, err := m.UpdateTask(r.Context(), r.PathValue("id"), namePtr, descPtr, statusPtr, pinnedPtr)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, task)
}

func (m *Manager) handleReorderTasks(w http.ResponseWriter, r *http.Request) {
	var body struct {
		IDs []string `json:"ids"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	if err := m.ReorderTasks(r.Context(), body.IDs); err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (m *Manager) handleDeleteTask(w http.ResponseWriter, r *http.Request) {
	if err := m.DeleteTask(r.Context(), r.PathValue("id")); err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (m *Manager) handleCreateSubtask(w http.ResponseWriter, r *http.Request) {
	var in CreateSessionInput
	if err := decodeJSON(r, &in); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	taskID := r.PathValue("id")
	in.TaskID = &taskID
	in.Origin = "task-create"
	sess, err := m.CreateSession(r.Context(), in)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, m.sessionToWire(r.Context(), sess))
}

// ---- Proxies & Catalog Handlers (P0-02, P1-08, P1-21) ----

type bundledProxyMetadata struct {
	PluginID           string
	LegacyID           string
	DisplayName        string
	Tagline            string
	RuntimeDisplayName string
	OfficialInstallURL string
}

// An empty bundled tagline reserves the byline for the frontend's vendor
// label, even when an older signed catalog contains a marketing description.
var canonicalBundledProxyCatalog = []bundledProxyMetadata{
	{PluginID: "works.earendil.pi", LegacyID: "pi", DisplayName: "Pi", RuntimeDisplayName: "Pi CLI", OfficialInstallURL: "https://github.com/earendil-works/pi"},
	{PluginID: "io.gian.antigravity", LegacyID: "antigravity", DisplayName: "Antigravity", Tagline: "Google Antigravity CLI integration", RuntimeDisplayName: "Antigravity CLI", OfficialInstallURL: "https://antigravity.google"},
	{PluginID: "claude", LegacyID: "claude", DisplayName: "Claude Code", Tagline: "Anthropic Claude Code CLI integration", RuntimeDisplayName: "Claude Code CLI", OfficialInstallURL: "https://docs.anthropic.com/en/docs/claude-code"},
	{PluginID: "codex", LegacyID: "codex", DisplayName: "Codex", Tagline: "OpenAI Codex CLI integration", RuntimeDisplayName: "Codex CLI", OfficialInstallURL: "https://github.com/openai/codex"},
	{PluginID: "ai.deepseek.harness", LegacyID: "dsh", DisplayName: "DeepSeek Harness", Tagline: "DeepSeek Harness CLI integration", RuntimeDisplayName: "DeepSeek Harness", OfficialInstallURL: "https://deepseek.com"},
	{PluginID: "grok", LegacyID: "grok", DisplayName: "Grok CLI", Tagline: "xAI Grok CLI integration", RuntimeDisplayName: "Grok CLI", OfficialInstallURL: "https://x.ai"},
	{PluginID: "kimi", LegacyID: "kimi", DisplayName: "Kimi Code", Tagline: "Moonshot Kimi Code CLI integration", RuntimeDisplayName: "Kimi Code CLI", OfficialInstallURL: "https://kimi.moonshot.cn"},
	{PluginID: "com.zhipu.zcode", LegacyID: "zcode", DisplayName: "ZCode", RuntimeDisplayName: "ZCode Runtime", OfficialInstallURL: "https://github.com/zai-org/ZCode"},
	{PluginID: "io.minimax.code", LegacyID: "io.minimax.code", DisplayName: "MiniMax Code", RuntimeDisplayName: "MiniMax Code CLI", OfficialInstallURL: "https://www.npmjs.com/package/@minimax-ai/code"},
}

// Apply the Host display policy to a copy, leaving signed catalog data intact.
func hostCatalogEntry(entry catalog.CompiledCatalogEntryV1) catalog.CompiledCatalogEntryV1 {
	id := proxy.CanonicalProviderID(entry.PluginID)
	for _, meta := range canonicalBundledProxyCatalog {
		if meta.PluginID == id && meta.Tagline == "" {
			entry.Tagline = ""
			break
		}
	}
	return entry
}

func compareCatalogEntryOrder(aName, aPluginID, bName, bPluginID string) int {
	if c := strings.Compare(strings.ToLower(strings.TrimSpace(aName)), strings.ToLower(strings.TrimSpace(bName))); c != 0 {
		return c
	}
	return strings.Compare(strings.ToLower(strings.TrimSpace(aPluginID)), strings.ToLower(strings.TrimSpace(bPluginID)))
}

func currentHostReleaseVersion() string {
	if v := strings.TrimSpace(os.Getenv("GIAN_RELEASE_VERSION")); v != "" {
		return v
	}
	return "0.8.8"
}

func managedRuntimeUpdateAvailable(active *catalog.ManagedRuntimeGeneration, latest *catalog.CertifiedRuntimeCombination) bool {
	current, next := active.Runtime, latest.Runtime
	if current.Ownership != "managed" {
		return false
	}
	cmp, ok := catalog.CompareSemver(next.Version, current.Version)
	if !ok || cmp < 0 {
		return false
	}
	if cmp > 0 {
		return true
	}
	// Generation IDs are opaque. A new certificate alone is not a runtime rebuild.
	return latest.GenerationID != active.GenerationID && next.Asset != nil &&
		(next.RuntimeID != current.RuntimeID || next.Asset.SHA256 != current.ArtifactSHA256)
}

func (m *Manager) buildProxyCatalogItem(
	ctx context.Context,
	meta bundledProxyMetadata,
	catalogEntry *catalog.CompiledCatalogEntryV1,
	catalogIdx *catalog.CatalogIndexV1,
) map[string]any {
	canonID := proxy.CanonicalProviderID(meta.PluginID)
	var bundledEntry string
	if m.localProxies != nil {
		bundledEntry = m.localProxies[canonID]
	}

	var active *catalog.PluginInstallState
	if m.catalogMgr != nil {
		if st, err := m.catalogMgr.ActivePlugin(canonID); err == nil && st != nil && st.EntryPath != "" {
			active = st
		}
	}

	installed := false
	installedVer := ""
	installedEntryPath := ""
	var installedSHA256 any = nil
	hasCatalogOverride := false
	canRollback := false
	var previousVersion any = nil
	var installedReleasedAt any = nil

	if active != nil {
		if preferBundled, _ := catalog.ShouldPreferBundledProxy(active, bundledEntry, canonID); !preferBundled {
			installed = true
			installedVer = active.Version
			installedEntryPath = active.EntryPath
			if strings.TrimSpace(active.Receipt.ArchiveSHA256) != "" {
				installedSHA256 = active.Receipt.ArchiveSHA256
			}
			hasCatalogOverride = true
			canRollback = len(active.Previous) > 0
			if len(active.Previous) > 0 && strings.TrimSpace(active.Previous[0].Version) != "" {
				previousVersion = active.Previous[0].Version
			}
			if strings.TrimSpace(active.ActivatedAt) != "" {
				installedReleasedAt = active.ActivatedAt
			}
		}
	}
	if !installed && bundledEntry != "" {
		installed = true
		installedEntryPath = bundledEntry
		installedVer = catalog.BundledProxyVersion(canonID)
		if installedVer == "" {
			installedVer = currentHostReleaseVersion()
		}
	}

	displayName := meta.DisplayName
	tagline := meta.Tagline
	protocolRange := ">=2.2 <3.0"
	rtDisplayName := meta.RuntimeDisplayName
	var latestVersion any = nil
	var latestReleasedAt any = nil
	var latestRuntimeVersion any = nil
	var latestSHA256 any = nil
	var downloadSize any = nil
	updateAvailable := false
	hasManagedCombination := false
	runtimeNotRequired := false

	if catalogEntry != nil {
		if strings.TrimSpace(catalogEntry.DisplayName) != "" {
			displayName = catalogEntry.DisplayName
		}
		if strings.TrimSpace(catalogEntry.Tagline) != "" {
			tagline = catalogEntry.Tagline
		}
		if strings.TrimSpace(catalogEntry.Stable.ProtocolRange) != "" {
			protocolRange = catalogEntry.Stable.ProtocolRange
		}
		if catalogEntry.Stable.Runtime != nil {
			if strings.TrimSpace(catalogEntry.Stable.Runtime.DisplayName) != "" {
				rtDisplayName = catalogEntry.Stable.Runtime.DisplayName
			}
			if catalogEntry.Stable.Runtime.Kind == "none" {
				runtimeNotRequired = true
			}
		}
		if platAsset, ok := catalogEntry.Stable.Artifacts[catalog.CurrentPlatform()]; ok {
			if strings.TrimSpace(platAsset.SHA256) != "" {
				latestSHA256 = platAsset.SHA256
			}
			if platAsset.Size > 0 {
				downloadSize = platAsset.Size
			}
		}
		if lv := strings.TrimSpace(catalogEntry.Stable.PluginVersion); lv != "" {
			latestVersion = lv
			if catalogIdx != nil && strings.TrimSpace(catalogIdx.IssuedAt) != "" {
				latestReleasedAt = catalogIdx.IssuedAt
			}
			if installed && installedVer != "" {
				if cmp, ok := catalog.CompareSemver(lv, installedVer); ok && cmp > 0 {
					updateAvailable = true
				}
			}
		}
		if comb := catalogEntry.Stable.Combination; comb != nil && comb.Runtime != nil {
			if strings.TrimSpace(comb.Runtime.Version) != "" {
				latestRuntimeVersion = comb.Runtime.Version
			}
			if comb.Runtime.Kind == "native-binary" {
				hasManagedCombination = true
			}
		}
	}
	if latestVersion == nil && installed && installedVer != "" {
		latestVersion = installedVer
	}

	runtimePath, runtimeSource := m.resolvePluginRuntimeBin(ctx, canonID)
	runtimeState := "setup_required"
	var rtPath any = nil
	var rtVersion any = nil
	if runtimeNotRequired {
		runtimeState = "not_required"
	} else if runtimePath != "" {
		runtimeState = "ready"
		rtPath = runtimePath
	}
	if m.catalogMgr != nil {
		if gen, err := m.catalogMgr.ActiveRuntimeForPlugin(canonID); err == nil && gen != nil && gen.Runtime != nil && strings.TrimSpace(gen.Runtime.Version) != "" {
			rtVersion = gen.Runtime.Version
			// A runtime-only update must not downgrade the installed proxy.
			if installed && hasManagedCombination && !runtimeNotRequired && runtimeSource == "managed" &&
				installedVer == catalogEntry.Stable.PluginVersion {
				updateAvailable = managedRuntimeUpdateAvailable(gen, catalogEntry.Stable.Combination)
			}
		}
	}

	bundled := !hasCatalogOverride && bundledEntry != "" && m.bundledProxies[canonID] == bundledEntry
	installState := "not_installed"
	var installedVersionVal any = nil
	var source any = nil
	actions := make([]string, 0, 6)
	if installed {
		installState = "installed"
		installedVersionVal = installedVer
		if bundled || hasCatalogOverride || runtimeState == "ready" || runtimeState == "not_required" {
			source = catalog.OfficialSourceID
		} else {
			// Locally present Go proxy without a discovered CLI yet:
			// marking source as "giandev" lets 0.8 UI surface it under Installed
			// integrations with a "Setup required" badge instead of "Not installed".
			source = "giandev"
		}
		if updateAvailable {
			actions = append(actions, "update_proxy")
		}
		if hasManagedCombination && runtimeState != "ready" && runtimeState != "not_required" {
			actions = append(actions, "install_runtime")
		}
		if canRollback {
			actions = append(actions, "rollback_proxy")
		}
		if hasCatalogOverride {
			actions = append(actions, "uninstall_proxy")
		}
		if runtimeState != "not_required" {
			actions = append(actions, "select_runtime")
		}
		actions = append(actions, "create_agent")
	} else {
		if hasManagedCombination {
			actions = append(actions, "install_runtime")
		}
		actions = append(actions, "install_proxy")
	}

	// Compute unified downloadable proxy lifecycle status:
	// "downloading" | "error" | "update_available" | "installed" | "available"
	status := "available"
	if installed {
		if updateAvailable {
			status = "update_available"
		} else {
			status = "installed"
		}
	}
	var opSnapshot any = nil
	var opError any = nil
	if op, ok := m.getProxyOpState(canonID); ok {
		opSnapshot = op
		if op.Stage == "error" {
			status = "error"
			opError = map[string]any{
				"code":    op.ErrorCode,
				"message": op.ErrorMessage,
			}
		} else {
			status = "downloading"
		}
	}

	effectiveVersion := latestVersion
	if installed && installedVer != "" {
		effectiveVersion = installedVer
	}
	effectiveSHA256 := latestSHA256
	if installed {
		effectiveSHA256 = installedSHA256
	}
	// Native Go proxies (downloaded or local) support launch-arg pass-through; legacy JS scripts do not.
	supportsLaunchArgs := true
	if installedEntryPath != "" && catalog.IsLegacyJSEntry(installedEntryPath) {
		supportsLaunchArgs = false
	}

	return map[string]any{
		"pluginId":    meta.PluginID,
		"displayName": displayName,
		"tagline":     tagline,
		"status":      status,
		"version":     effectiveVersion,
		"sha256":      effectiveSHA256,
		"error":       opError,
		"capabilities": map[string]any{
			"launchArgs": supportsLaunchArgs,
		},
		"documentation": map[string]string{},
		"compatibility": map[string]any{
			"state":         "compatible",
			"hostVersions":  []string{currentHostReleaseVersion()},
			"protocolRange": protocolRange,
			"reason":        nil,
		},
		"installation": map[string]any{
			"state":                installState,
			"installedVersion":     installedVersionVal,
			"bundled":              bundled,
			"latestVersion":        latestVersion,
			"previousVersion":      previousVersion,
			"updateAvailable":      updateAvailable,
			"source":               source,
			"sha256":               installedSHA256,
			"latestSha256":         latestSHA256,
			"downloadSize":         downloadSize,
			"operation":            opSnapshot,
			"installedReleasedAt":  installedReleasedAt,
			"latestReleasedAt":     latestReleasedAt,
			"latestRuntimeVersion": latestRuntimeVersion,
		},
		"runtime": map[string]any{
			"state":       runtimeState,
			"displayName": rtDisplayName,
			"path":        rtPath,
			"version":     rtVersion,
		},
		"availableActions": actions,
	}
}

func (m *Manager) buildProxyCatalogResponse(ctx context.Context) (sourceObj map[string]any, catalogItems []map[string]any, proxiesList []map[string]any, plugins []catalog.CompiledCatalogEntryV1) {
	var idx *catalog.CatalogIndexV1
	if m.catalogMgr != nil {
		idx = m.catalogMgr.CurrentIndex()
	}
	plugins = []catalog.CompiledCatalogEntryV1{}
	catalogByID := map[string]catalog.CompiledCatalogEntryV1{}
	if idx != nil {
		for _, plugin := range idx.Plugins {
			p := hostCatalogEntry(plugin)
			plugins = append(plugins, p)
			catalogByID[proxy.CanonicalProviderID(p.PluginID)] = p
		}
	}

	type proxyCatalogRow struct {
		pluginID    string
		displayName string
		proxyEntry  map[string]any
		catalogItem map[string]any
	}
	rows := make([]proxyCatalogRow, 0, len(canonicalBundledProxyCatalog)+len(catalogByID))
	proxiesList = make([]map[string]any, 0, len(canonicalBundledProxyCatalog)+len(catalogByID))
	catalogItems = make([]map[string]any, 0, len(canonicalBundledProxyCatalog)+len(catalogByID))
	seenCanon := make(map[string]bool, len(canonicalBundledProxyCatalog)+len(catalogByID))

	appendEntry := func(meta bundledProxyMetadata, catEntry *catalog.CompiledCatalogEntryV1) {
		canonID := proxy.CanonicalProviderID(meta.PluginID)
		seenCanon[canonID] = true
		installed, _, version, _ := m.resolvePluginInstallState(canonID)
		if !installed && catEntry == nil {
			return
		}
		if installed && catEntry == nil {
			ver := version
			if ver == "" {
				ver = catalog.BundledProxyVersion(canonID)
			}
			if ver == "" {
				ver = currentHostReleaseVersion()
			}
			plugins = append(plugins, catalog.CompiledCatalogEntryV1{
				PluginID:    meta.PluginID,
				DisplayName: meta.DisplayName,
				Tagline:     meta.Tagline,
				Stable: catalog.CatalogChannelEntry{
					PluginVersion: ver,
					ProtocolRange: ">=2.2 <3.0",
				},
			})
		}
		displayName := meta.DisplayName
		tagline := meta.Tagline
		if catEntry != nil {
			if strings.TrimSpace(catEntry.DisplayName) != "" {
				displayName = catEntry.DisplayName
			}
			if strings.TrimSpace(catEntry.Tagline) != "" {
				tagline = catEntry.Tagline
			}
		}
		rows = append(rows, proxyCatalogRow{
			pluginID:    meta.PluginID,
			displayName: displayName,
			proxyEntry: map[string]any{
				"id":                 meta.LegacyID,
				"name":               displayName,
				"tagline":            tagline,
				"officialInstallUrl": meta.OfficialInstallURL,
			},
			catalogItem: m.buildProxyCatalogItem(ctx, meta, catEntry, idx),
		})
	}

	for _, meta := range canonicalBundledProxyCatalog {
		canonID := proxy.CanonicalProviderID(meta.PluginID)
		var catPtr *catalog.CompiledCatalogEntryV1
		if ce, ok := catalogByID[canonID]; ok {
			ceCopy := ce
			catPtr = &ceCopy
		}
		appendEntry(meta, catPtr)
	}

	// Include any additional plugins published in the verified catalog index beyond
	// the canonical bundled list so new official/marketplace proxies appear seamlessly.
	if idx != nil {
		for _, p := range idx.Plugins {
			canonID := proxy.CanonicalProviderID(p.PluginID)
			if seenCanon[canonID] {
				continue
			}
			rtName := p.DisplayName
			if p.Stable.Runtime != nil && strings.TrimSpace(p.Stable.Runtime.DisplayName) != "" {
				rtName = p.Stable.Runtime.DisplayName
			}
			pCopy := p
			appendEntry(bundledProxyMetadata{
				PluginID:           p.PluginID,
				LegacyID:           p.PluginID,
				DisplayName:        p.DisplayName,
				Tagline:            p.Tagline,
				RuntimeDisplayName: rtName,
			}, &pCopy)
		}
	}

	slices.SortFunc(rows, func(a, b proxyCatalogRow) int {
		return compareCatalogEntryOrder(a.displayName, a.pluginID, b.displayName, b.pluginID)
	})
	for _, row := range rows {
		proxiesList = append(proxiesList, row.proxyEntry)
		catalogItems = append(catalogItems, row.catalogItem)
	}
	slices.SortFunc(plugins, func(a, b catalog.CompiledCatalogEntryV1) int {
		return compareCatalogEntryOrder(a.DisplayName, a.PluginID, b.DisplayName, b.PluginID)
	})

	sourceID := catalog.OfficialSourceID
	sourceState := "empty"
	var seq any = nil
	var sourceErr any = nil
	var lastSyncErr *catalog.SyncError
	if m.catalogMgr != nil {
		lastSyncErr = m.catalogMgr.LastSyncError()
	}
	if idx != nil {
		if strings.TrimSpace(idx.SourceID) != "" {
			sourceID = idx.SourceID
		}
		seq = idx.Sequence
		if lastSyncErr != nil {
			sourceState = "stale"
			sourceErr = map[string]any{
				"code":    lastSyncErr.Code,
				"message": lastSyncErr.Message,
			}
		} else {
			sourceState = "ready"
		}
	} else if lastSyncErr != nil {
		sourceState = "error"
		sourceErr = map[string]any{
			"code":    lastSyncErr.Code,
			"message": lastSyncErr.Message,
		}
	} else if len(catalogItems) > 0 {
		sourceState = "ready"
	}

	sourceObj = map[string]any{
		"id":       sourceID,
		"sequence": seq,
		"state":    sourceState,
		"error":    sourceErr,
	}
	return sourceObj, catalogItems, proxiesList, plugins
}

func (m *Manager) handleListProxies(w http.ResponseWriter, r *http.Request) {
	sourceObj, catalogItems, proxiesList, plugins := m.buildProxyCatalogResponse(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{
		"source":  sourceObj["id"],
		"proxies": proxiesList,
		"catalog": map[string]any{
			"source": sourceObj,
			"items":  catalogItems,
		},
		"plugins": plugins,
	})
}

func (m *Manager) handleSyncProxies(w http.ResponseWriter, r *http.Request) {
	if m.catalogMgr == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "catalog manager unavailable"})
		return
	}
	_, err := m.catalogMgr.SyncCatalog(r.Context())
	if err != nil {
		// If broker is not configured in headless/test mode, return current verified catalog projection.
		brokerUnavailable := strings.Contains(err.Error(), "broker socket unavailable") || strings.Contains(err.Error(), "broker client not configured")
		if !(m.catalogMgr.CurrentIndex() != nil && brokerUnavailable) {
			writeDomainError(w, err)
			return
		}
	}
	sourceObj, catalogItems, proxiesList, plugins := m.buildProxyCatalogResponse(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{
		"source":  sourceObj,
		"items":   catalogItems,
		"proxies": proxiesList,
		"catalog": map[string]any{
			"source": sourceObj,
			"items":  catalogItems,
		},
		"plugins": plugins,
	})
}

func (m *Manager) handleGetProxy(w http.ResponseWriter, r *http.Request) {
	pluginID := r.PathValue("pluginId")
	canonID := proxy.CanonicalProviderID(pluginID)
	var idx *catalog.CatalogIndexV1
	if m.catalogMgr != nil {
		idx = m.catalogMgr.CurrentIndex()
		if idx != nil {
			for _, p := range idx.Plugins {
				if p.PluginID == pluginID || proxy.CanonicalProviderID(p.PluginID) == canonID {
					meta := bundledProxyMetadata{
						PluginID:    p.PluginID,
						LegacyID:    p.PluginID,
						DisplayName: p.DisplayName,
						Tagline:     p.Tagline,
					}
					for _, cm := range canonicalBundledProxyCatalog {
						if proxy.CanonicalProviderID(cm.PluginID) == canonID {
							meta = cm
							break
						}
					}
					pCopy := hostCatalogEntry(p)
					item := m.buildProxyCatalogItem(r.Context(), meta, &pCopy, idx)
					writeJSON(w, http.StatusOK, map[string]any{
						"pluginId":    p.PluginID,
						"displayName": p.DisplayName,
						"tagline":     pCopy.Tagline,
						"stable":      p.Stable,
						"proxy":       item,
						"status":      item["status"],
						"version":     item["version"],
						"sha256":      item["sha256"],
					})
					return
				}
			}
		}
	}
	// Match the list and launch paths when the catalog cache is unavailable.
	if installed, _, _, _ := m.resolvePluginInstallState(canonID); installed {
		for _, meta := range canonicalBundledProxyCatalog {
			if proxy.CanonicalProviderID(meta.PluginID) == canonID {
				item := m.buildProxyCatalogItem(r.Context(), meta, nil, idx)
				writeJSON(w, http.StatusOK, map[string]any{
					"pluginId": meta.PluginID,
					"proxy":    item,
					"status":   item["status"],
					"version":  item["version"],
					"sha256":   item["sha256"],
					"bundled":  item["installation"].(map[string]any)["bundled"],
				})
				return
			}
		}
	}
	writeJSON(w, http.StatusNotFound, map[string]string{"error": "proxy plugin not found"})
}

func (m *Manager) handleProxyDraftDefaults(w http.ResponseWriter, r *http.Request) {
	pluginID := proxy.CanonicalProviderID(r.PathValue("pluginId"))
	baseName := defaultDisplayNameForPlugin(pluginID)
	name := baseName
	if existing, err := m.db.Agents().List(r.Context()); err == nil {
		taken := make(map[string]bool, len(existing))
		for _, ag := range existing {
			taken[strings.ToLower(strings.TrimSpace(ag.Name))] = true
		}
		if taken[strings.ToLower(name)] {
			for i := 2; i < 1000; i++ {
				cand := fmt.Sprintf("%s %d", baseName, i)
				if !taken[strings.ToLower(cand)] {
					name = cand
					break
				}
			}
		}
	}
	var cliPath any = nil
	if rtPath, _ := m.resolvePluginRuntimeBin(r.Context(), pluginID); rtPath != "" {
		cliPath = rtPath
	}
	var homeObj any = nil
	if userHome, err := os.UserHomeDir(); err == nil && userHome != "" {
		if defPath := proxy.DefaultProviderHomePath(pluginID, userHome); defPath != "" {
			homeObj = map[string]any{"kind": "default", "path": defPath}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"name":              name,
		"cliPath":           cliPath,
		"home":              homeObj,
		"pluginId":          pluginID,
		"suggestedName":     name,
		"defaultHome":       map[string]any{"kind": "managed"},
		"defaultRuntime":    map[string]any{"kind": "managed"},
		"availableModels":   []any{},
		"defaultParameters": map[string]any{},
	})
}

func classifyProxyErrorCode(err error) string {
	switch {
	case err == nil:
		return ""
	case errors.Is(err, catalog.ErrChecksumMismatch):
		return "CHECKSUM_MISMATCH"
	case errors.Is(err, catalog.ErrInvalidSignature), errors.Is(err, catalog.ErrUnknownKeyID):
		return "INVALID_SIGNATURE"
	case errors.Is(err, catalog.ErrUntrustedURL):
		return "UNTRUSTED_URL"
	case errors.Is(err, catalog.ErrUpstreamForbidden):
		return "UPSTREAM_FORBIDDEN"
	case errors.Is(err, catalog.ErrUpstreamRateLimited):
		return "UPSTREAM_RATE_LIMITED"
	case errors.Is(err, catalog.ErrNetworkUnavailable), errors.Is(err, context.DeadlineExceeded):
		return "NETWORK_UNAVAILABLE"
	case errors.Is(err, catalog.ErrInvalidCatalogBundle):
		return "INVALID_CATALOG"
	case errors.Is(err, catalog.ErrInvalidManifest), errors.Is(err, catalog.ErrInvalidReceipt):
		return "INVALID_MANIFEST"
	default:
		return "PROXY_INSTALL_FAILED"
	}
}

func (m *Manager) runProxyPluginInstall(w http.ResponseWriter, r *http.Request, operation string) {
	if m.catalogMgr == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "catalog manager unavailable"})
		return
	}
	pluginID := proxy.CanonicalProviderID(r.PathValue("pluginId"))
	if !proxy.ValidatePluginID(pluginID) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid pluginId"})
		return
	}

	streamNDJSON := strings.Contains(strings.ToLower(r.Header.Get("Accept")), "application/x-ndjson")
	var flusher http.Flusher
	if streamNDJSON {
		w.Header().Set("Content-Type", "application/x-ndjson; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.WriteHeader(http.StatusOK)
		flusher, _ = w.(http.Flusher)
	}
	writeNDJSON := func(frame any) {
		if !streamNDJSON {
			return
		}
		if b, err := json.Marshal(frame); err == nil {
			_, _ = w.Write(append(b, '\n'))
			if flusher != nil {
				flusher.Flush()
			}
		}
	}

	if m.catalogMgr.CurrentIndex() == nil {
		m.setProxyOpState(pluginID, proxyOperationState{
			Operation: operation,
			Stage:     "downloading",
			Message:   "Synchronizing signed proxy catalog",
		})
		writeNDJSON(map[string]any{"type": "progress", "pluginId": pluginID, "stage": "catalog", "message": "Synchronizing signed proxy catalog"})
		if _, syncErr := m.catalogMgr.SyncCatalog(r.Context()); syncErr != nil {
			code := classifyProxyErrorCode(syncErr)
			m.setProxyOpState(pluginID, proxyOperationState{
				Operation:    operation,
				Stage:        "error",
				ErrorCode:    code,
				ErrorMessage: syncErr.Error(),
			})
			if streamNDJSON {
				writeNDJSON(map[string]any{"type": "error", "code": code, "error": syncErr.Error()})
				return
			}
			writeDomainError(w, syncErr)
			return
		}
	}

	onProgress := func(p catalog.InstallProgress) {
		if p.Stage == "ready" {
			return
		}
		if p.Stage == "error" {
			m.setProxyOpState(pluginID, proxyOperationState{
				Operation:    operation,
				Stage:        "error",
				Version:      p.Version,
				ErrorCode:    "PROXY_INSTALL_FAILED",
				ErrorMessage: p.Error,
			})
		} else {
			m.setProxyOpState(pluginID, proxyOperationState{
				Operation:       operation,
				Stage:           p.Stage,
				Version:         p.Version,
				BytesDownloaded: p.BytesDownloaded,
				TotalBytes:      p.TotalBytes,
				Message:         p.Message,
			})
		}
		writeNDJSON(map[string]any{
			"type":            "progress",
			"pluginId":        pluginID,
			"stage":           p.Stage,
			"version":         p.Version,
			"bytesDownloaded": p.BytesDownloaded,
			"totalBytes":      p.TotalBytes,
			"message":         p.Message,
		})
	}

	st, err := m.catalogMgr.InstallPluginFromCatalogWithProgress(r.Context(), pluginID, catalog.CurrentPlatform(), onProgress)
	if err != nil {
		code := classifyProxyErrorCode(err)
		m.setProxyOpState(pluginID, proxyOperationState{
			Operation:    operation,
			Stage:        "error",
			ErrorCode:    code,
			ErrorMessage: err.Error(),
		})
		if streamNDJSON {
			writeNDJSON(map[string]any{"type": "error", "code": code, "error": err.Error()})
			return
		}
		writeDomainError(w, err)
		return
	}
	if err := m.StopPluginClients(r.Context(), pluginID); err != nil {
		code := classifyProxyErrorCode(err)
		m.setProxyOpState(pluginID, proxyOperationState{
			Operation:    operation,
			Stage:        "error",
			Version:      st.Version,
			ErrorCode:    code,
			ErrorMessage: err.Error(),
		})
		if streamNDJSON {
			writeNDJSON(map[string]any{"type": "error", "code": code, "error": err.Error()})
			return
		}
		writeDomainError(w, err)
		return
	}
	m.clearProxyOpState(pluginID, "installed", st.Version)
	result := map[string]any{
		"installed": true,
		"status":    "installed",
		"plugin":    st,
		"receipt":   st.Receipt,
	}
	if streamNDJSON {
		writeNDJSON(map[string]any{"type": "result", "installed": true, "status": "installed", "plugin": st, "receipt": st.Receipt})
		return
	}
	writeJSON(w, http.StatusOK, result)
}

// P1-10: Real signed plugin lifecycle (install, update, rollback, uninstall) separate from managed runtime!
func (m *Manager) handleInstallProxyPlugin(w http.ResponseWriter, r *http.Request) {
	m.runProxyPluginInstall(w, r, "install")
}

func (m *Manager) handleUpdateProxyPlugin(w http.ResponseWriter, r *http.Request) {
	m.runProxyPluginInstall(w, r, "update")
}

func (m *Manager) handleRollbackProxyPlugin(w http.ResponseWriter, r *http.Request) {
	pluginID := proxy.CanonicalProviderID(r.PathValue("pluginId"))
	if m.catalogMgr == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "catalog manager unavailable"})
		return
	}
	st, err := m.catalogMgr.RollbackPlugin(r.Context(), pluginID)
	if err != nil {
		if errors.Is(err, catalog.ErrRollbackUnavailable) {
			writeJSON(w, http.StatusConflict, map[string]string{
				"code":  "ROLLBACK_UNAVAILABLE",
				"error": err.Error(),
			})
			return
		}
		writeDomainError(w, err)
		return
	}
	if err := m.StopPluginClients(r.Context(), pluginID); err != nil {
		writeDomainError(w, err)
		return
	}
	m.clearProxyOpState(pluginID, "installed", st.Version)
	writeJSON(w, http.StatusOK, map[string]any{"rolled_back": true, "plugin": st, "receipt": st.Receipt})
}

func (m *Manager) handleUninstallProxyPlugin(w http.ResponseWriter, r *http.Request) {
	pluginID := proxy.CanonicalProviderID(r.PathValue("pluginId"))
	if !proxy.ValidatePluginID(pluginID) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid pluginId"})
		return
	}
	// P1-02 (Round 7): Propagate reconciliation errors instead of returning 200 on partial stop!
	if err := m.StopPluginClients(r.Context(), pluginID); err != nil {
		writeDomainError(w, err)
		return
	}
	removedProxy := false
	removedRuntime := false
	if m.catalogMgr != nil {
		removed, err := m.catalogMgr.UninstallPluginWithRemoved(r.Context(), pluginID)
		if err != nil {
			writeDomainError(w, err)
			return
		}
		removedProxy = removed
		rtRemoved, err := m.catalogMgr.UninstallManagedRuntime(r.Context(), pluginID)
		if err != nil {
			writeDomainError(w, err)
			return
		}
		removedRuntime = rtRemoved
	}
	if m.dataDir != "" {
		userProxyDir := filepath.Join(m.dataDir, "proxies", pluginID)
		if _, err := os.Stat(userProxyDir); err == nil {
			if err := os.RemoveAll(userProxyDir); err != nil {
				writeDomainError(w, err)
				return
			}
			removedProxy = true
		}
	}
	m.clearProxyOpState(pluginID, "available", "")
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":          true,
		"uninstalled": true,
		"pluginId":    pluginID,
		"receipt": map[string]any{
			"removedAgents":  0,
			"removedRuntime": removedRuntime,
			"removedProxy":   removedProxy,
		},
	})
}

// handleGetProxyRuntime returns the exact packages/shared/src/managed-runtime.ts
// ManagedRuntimeStatus shape (`{pluginId, active, staged}`, P1-08, P1-09).
func (m *Manager) handleGetProxyRuntime(w http.ResponseWriter, r *http.Request) {
	pluginID := r.PathValue("pluginId")
	if m.catalogMgr == nil {
		writeJSON(w, http.StatusOK, catalog.ManagedRuntimeStatus{
			PluginID: pluginID,
			Active:   nil,
			Staged:   []catalog.ManagedRuntimeGeneration{},
		})
		return
	}
	writeJSON(w, http.StatusOK, m.catalogMgr.ManagedRuntimeStatusForPlugin(pluginID))
}

func (m *Manager) handleDiscoverProxyRuntime(w http.ResponseWriter, r *http.Request) {
	pluginID := r.PathValue("pluginId")
	if m.catalogMgr == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "proxy not connected"})
		return
	}
	client, err := m.EnsureExecutorProxy(r.Context(), pluginID)
	if err != nil || client == nil || !client.HasCapability(proxy.CapRuntimeDiscover) {
		client, err = m.EnsureBootstrapProxy(r.Context(), pluginID)
	}
	if err != nil || client == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "proxy not connected"})
		return
	}
	res, err := m.catalogMgr.DiscoverRuntime(r.Context(), client)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (m *Manager) handleProbeProxyRuntime(w http.ResponseWriter, r *http.Request) {
	pluginID := r.PathValue("pluginId")
	var body struct {
		Path string `json:"path"`
	}
	if err := decodeJSON(r, &body); err != nil || body.Path == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "path is required"})
		return
	}
	if m.catalogMgr == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "proxy not connected"})
		return
	}
	client, err := m.EnsureExecutorProxy(r.Context(), pluginID)
	if err != nil || client == nil || !client.HasCapability(proxy.CapRuntimeProbe) {
		client, err = m.EnsureBootstrapProxy(r.Context(), pluginID)
	}
	if err != nil || client == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "proxy not connected"})
		return
	}
	res, err := m.catalogMgr.ProbeRuntime(r.Context(), client, body.Path)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// handleInstallProxyRuntime enforces P0-02 strictly matching packages/host/src/web/routes/agents.ts:447-475:
// Rejects any caller-supplied artifact URL, checksum, repo, format, or entry path.
// Executable coordinates are resolved EXCLUSIVELY from verified, Ed25519-signed Catalog state.
func (m *Manager) handleInstallProxyRuntime(w http.ResponseWriter, r *http.Request) {
	if m.catalogMgr == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "catalog manager unavailable"})
		return
	}
	var body struct {
		AgentID string `json:"agentId,omitempty"`
	}
	if r.Body != nil {
		raw, err := io.ReadAll(io.LimitReader(r.Body, maxJSONBodyBytes+1))
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		if len(raw) > maxJSONBodyBytes {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "request body too large"})
			return
		}
		if len(bytes.TrimSpace(raw)) > 0 {
			dec := json.NewDecoder(bytes.NewReader(raw))
			dec.DisallowUnknownFields()
			if err := dec.Decode(&body); err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "untrusted install parameters rejected: " + err.Error()})
				return
			}
		}
	}
	pluginID := proxy.CanonicalProviderID(r.PathValue("pluginId"))
	if pluginID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "pluginId is required"})
		return
	}
	plat := catalog.CurrentPlatform()
	if m.catalogMgr.CurrentIndex() == nil {
		if _, syncErr := m.catalogMgr.SyncCatalog(r.Context()); syncErr != nil {
			writeDomainError(w, syncErr)
			return
		}
	}
	if active, err := m.catalogMgr.VerifyActivePlugin(pluginID); err != nil || active == nil {
		if _, instErr := m.catalogMgr.InstallPluginFromCatalog(r.Context(), pluginID, plat); instErr != nil {
			writeDomainError(w, instErr)
			return
		}
		if stopErr := m.StopPluginClients(r.Context(), pluginID); stopErr != nil {
			writeDomainError(w, stopErr)
			return
		}
	}
	st, err := m.catalogMgr.InstallManagedRuntimeFromCatalog(r.Context(), pluginID, plat)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	// P1-10: Return exact Web-required `{ generation }` response shape matching packages/web/src/api.ts:837!
	writeJSON(w, http.StatusOK, map[string]any{"generation": st})
}

// ---- Proxy Executor Inspection Routes (P1-21) ----

func (m *Manager) lookupProxyClient(ctx context.Context, executor string) (*proxy.Client, bool) {
	if m.supervisor == nil {
		return nil, false
	}
	// P0-02 (Round 5): Check ONLY namespaced `executor:<canon>` key for executor-level lookups
	// (never bare key, preventing collisions with an Agent whose ID happens to equal an executor name!).
	canon := proxy.CanonicalProviderID(executor)
	if c, ok := m.supervisor.Get(executorSupervisorKey(canon)); ok && !c.IsClosed() {
		return c, true
	}
	m.liveMu.RLock()
	defer m.liveMu.RUnlock()
	// Check live agentless sessions first.
	for _, ls := range m.live {
		if ls == nil || ls.client == nil || ls.client.IsClosed() || ls.agentID != "" {
			continue
		}
		if info, ok := ls.client.ServerInfo(); ok && (info.Plugin.ID == executor || proxy.CanonicalProviderID(info.Plugin.ID) == canon) {
			return ls.client, true
		}
	}
	return nil, false
}

func (m *Manager) clientMatchesAgent(c *proxy.Client, ag storage.Agent) bool {
	if c == nil || c.IsClosed() {
		return false
	}
	wantPlugin := strings.TrimSpace(ag.PluginID)
	if wantPlugin == "" {
		wantPlugin = strings.TrimSpace(ag.Executor)
	}
	if wantPlugin != "" {
		if info, hasInfo := c.ServerInfo(); hasInfo && info.Plugin.ID != "" {
			if info.Plugin.ID != wantPlugin && proxy.CanonicalProviderID(info.Plugin.ID) != proxy.CanonicalProviderID(wantPlugin) {
				return false
			}
		}
	}
	m.liveMu.RLock()
	meta, hasMeta := m.clientMeta[c]
	m.liveMu.RUnlock()
	if hasMeta {
		if meta.agentID != ag.ID {
			return false
		}
		if ag.HomePath != "" && meta.agentHome != "" && meta.agentHome != ag.HomePath {
			return false
		}
	}
	return true
}

// lookupAgentBoundClient enforces P0-02 (Round 5 & Round 6), P1-02, & P0-04 strict per-agent
// (enabled, agentID, plugin, HOME) isolation using strictly namespaced `agent:<id>` keys and
// agent-owned live sessions: NEVER collides with an agentless client, another agent, or disabled agent!
func (m *Manager) lookupAgentBoundClient(ag storage.Agent) (*proxy.Client, bool) {
	if m.supervisor == nil || ag.ID == "" || !ag.Enabled {
		return nil, false
	}
	if c, ok := m.supervisor.Get(agentSupervisorKey(ag.ID)); ok && m.clientMatchesAgent(c, ag) {
		return c, true
	}
	m.liveMu.RLock()
	defer m.liveMu.RUnlock()
	for _, ls := range m.live {
		if ls == nil || ls.client == nil || ls.client.IsClosed() || ls.agentID != ag.ID {
			continue
		}
		if ag.HomePath != "" && ls.agentHome != "" && ls.agentHome != ag.HomePath {
			continue
		}
		wantPlugin := strings.TrimSpace(ag.PluginID)
		if wantPlugin == "" {
			wantPlugin = strings.TrimSpace(ag.Executor)
		}
		if wantPlugin != "" {
			if info, hasInfo := ls.client.ServerInfo(); hasInfo && info.Plugin.ID != "" {
				if info.Plugin.ID != wantPlugin && proxy.CanonicalProviderID(info.Plugin.ID) != proxy.CanonicalProviderID(wantPlugin) {
					continue
				}
			}
		}
		return ls.client, true
	}
	return nil, false
}

// resolveProxyRouteClient enforces P0-02 (Round 5) full binding tuple validation
// (route executor, agent plugin/executor, agent HOME, bound client) for all /api/proxy/{executor}/... routes.
func (m *Manager) resolveProxyRouteClient(w http.ResponseWriter, r *http.Request) (*proxy.Client, bool, bool) {
	routeExec := strings.TrimSpace(r.PathValue("executor"))
	if agID := strings.TrimSpace(r.URL.Query().Get("agent")); agID != "" {
		ag, err := m.db.Agents().Get(r.Context(), agID)
		if err != nil {
			writeDomainError(w, err)
			return nil, false, true
		}
		// P1-02 (Round 6): Reject disabled agent on proxy inspection routes!
		if !ag.Enabled {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": fmt.Sprintf("agent %q is disabled", ag.ID)})
			return nil, false, true
		}
		// P0-02 (Round 5 & Round 6): Route {executor}, agent plugin, and agent executor MUST ALL agree canonically!
		agPlugin := proxy.CanonicalProviderID(ag.PluginID)
		agExec := proxy.CanonicalProviderID(ag.Executor)
		if agPlugin != "" && agExec != "" && agPlugin != agExec {
			writeJSON(w, http.StatusBadRequest, map[string]string{
				"error": fmt.Sprintf("agent %q has conflicting plugin %q and executor %q", ag.ID, ag.PluginID, ag.Executor),
			})
			return nil, false, true
		}
		if routeExec != "" {
			canonRoute := proxy.CanonicalProviderID(routeExec)
			if (agPlugin != "" && canonRoute != agPlugin) || (agExec != "" && canonRoute != agExec) {
				writeJSON(w, http.StatusBadRequest, map[string]string{
					"error": fmt.Sprintf("agent %q (plugin=%q) does not match requested executor %q", ag.ID, ag.PluginID, routeExec),
				})
				return nil, false, true
			}
		}
		client, err := m.EnsureAgentProxy(r.Context(), ag)
		if err != nil || client == nil {
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "agent proxy not connected"})
			return nil, false, true
		}
		return client, true, false
	}
	client, err := m.EnsureExecutorProxy(r.Context(), routeExec)
	return client, err == nil && client != nil, false
}

// P1-14 + P1-17: Return exact `{ models: [...] }` DTO matching packages/host/src/web/routes/proxy.ts:185-194!
func (m *Manager) handleGetProxyModels(w http.ResponseWriter, r *http.Request) {
	client, ok, handled := m.resolveProxyRouteClient(w, r)
	if handled {
		return
	}
	if !ok {
		writeJSON(w, http.StatusOK, map[string]any{"models": []any{}})
		return
	}
	res, err := client.CatalogList(r.Context())
	if err != nil {
		writeDomainError(w, err)
		return
	}
	models := []map[string]any{}
	for _, opt := range res.ConfigOptions {
		if opt.Role == "model" || opt.ID == "model" {
			for _, ch := range opt.Choices {
				valStr := fmt.Sprintf("%v", ch.Value)
				models = append(models, map[string]any{
					"id":          valStr,
					"model":       valStr,
					"displayName": ch.DisplayName,
					"description": ch.Description,
					"hidden":      false,
					"isDefault":   ch.Value == opt.DefaultValue,
				})
			}
			break
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"models": models})
}

func (m *Manager) handleGetProxyCapabilities(w http.ResponseWriter, r *http.Request) {
	client, ok, handled := m.resolveProxyRouteClient(w, r)
	if handled {
		return
	}
	if !ok && strings.TrimSpace(r.URL.Query().Get("agent")) == "" {
		if bootClient, bErr := m.EnsureBootstrapProxy(r.Context(), strings.TrimSpace(r.PathValue("executor"))); bErr == nil && bootClient != nil {
			client = bootClient
			ok = true
		}
	}
	if !ok {
		writeJSON(w, http.StatusOK, map[string]any{
			"paFront":       proxy.FrontCapability{},
			"capabilities":  map[string]int{},
			"configOptions": []any{},
			"slashCommands": []any{},
			"actions":       []any{},
		})
		return
	}
	info, _ := client.ServerInfo()
	out := map[string]any{
		"protocolVersion": info.Protocol.Version,
		"capabilities":    info.Capabilities,
		"paFront":         proxy.InspectFront(info.Plugin.ID, info.Capabilities),
	}
	actionsByID := map[string]proxy.CatalogActionDesc{}
	var actionsOrder []string
	if catRes, err := client.CatalogList(r.Context()); err == nil {
		out["catalogRevision"] = catRes.CatalogRevision
		if catRes.Input != nil {
			out["input"] = catRes.Input
		} else {
			out["input"] = []any{}
		}
		if catRes.ConfigOptions != nil {
			out["configOptions"] = catRes.ConfigOptions
		} else {
			out["configOptions"] = []any{}
		}
		if catRes.SpecialCatalogs != nil {
			out["specialCatalogs"] = catRes.SpecialCatalogs
		}
		if catRes.SlashCommands != nil {
			out["slashCommands"] = catRes.SlashCommands
		} else {
			out["slashCommands"] = []any{}
		}
		for _, a := range catRes.Actions {
			if _, exists := actionsByID[a.ID]; !exists {
				actionsOrder = append(actionsOrder, a.ID)
			}
			actionsByID[a.ID] = a
		}
	} else {
		out["configOptions"] = []any{}
		out["slashCommands"] = []any{}
	}
	// Synthesize action descriptors from advertised protocol capabilities if the proxy omitted them.
	ensureAction := func(id string, supported bool) {
		if !supported {
			return
		}
		if _, exists := actionsByID[id]; !exists {
			actionsOrder = append(actionsOrder, id)
			actionsByID[id] = proxy.CatalogActionDesc{ID: id, Supported: true}
		}
	}
	ensureAction("sidechat.create", info.Capabilities[proxy.CapSidechat] > 0)
	ensureAction("session.fork", info.Capabilities[proxy.CapSessionFork] > 0)
	ensureAction("session.fork.atTurn", info.Capabilities[proxy.CapSessionFork] > 0)
	actions := make([]proxy.CatalogActionDesc, 0, len(actionsOrder))
	for _, id := range actionsOrder {
		actions = append(actions, actionsByID[id])
	}
	out["actions"] = actions
	writeJSON(w, http.StatusOK, out)
}

// bindCatalogResolveSession satisfies the gian.proxy catalog.resolve contract
// requiring sessionId and streamId to be sent together or both omitted.
// Browser callers pass only sessionId; when a matching live stream exists on
// the same route executor and agent scope, attach its streamId (and route to
// its dedicated client for session-scoped proxies). Otherwise omit both so the
// proxy resolves against its global/cold catalog (e.g. idle/restarted sessions
// or side chats).
func (m *Manager) bindCatalogResolveSession(routeExec, agentID string, client *proxy.Client, params *proxy.CatalogResolveParams) *proxy.Client {
	if params == nil {
		return client
	}
	params.SessionID = strings.TrimSpace(params.SessionID)
	params.StreamID = strings.TrimSpace(params.StreamID)
	if params.SessionID == "" || params.StreamID != "" {
		return client
	}
	canonRoute := proxy.CanonicalProviderID(routeExec)
	m.liveMu.RLock()
	ls := m.live[params.SessionID]
	var (
		lsClient        *proxy.Client
		lsStreamID      string
		lsAgentID       string
		lsExecutor      string
		lsSessionScoped bool
	)
	if ls != nil {
		lsClient = ls.client
		lsStreamID = strings.TrimSpace(ls.streamID)
		lsAgentID = ls.agentID
		lsExecutor = ls.executor
		lsSessionScoped = ls.sessionScoped
	}
	m.liveMu.RUnlock()

	if lsClient != nil && !lsClient.IsClosed() && lsStreamID != "" &&
		lsAgentID == agentID &&
		(canonRoute == "" || proxy.CanonicalProviderID(lsExecutor) == canonRoute) &&
		(lsClient == client || lsSessionScoped) {
		params.StreamID = lsStreamID
		return lsClient
	}
	params.SessionID = ""
	params.StreamID = ""
	return client
}

func (m *Manager) handleResolveProxyCatalog(w http.ResponseWriter, r *http.Request) {
	client, ok, handled := m.resolveProxyRouteClient(w, r)
	if handled {
		return
	}
	if !ok {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "proxy not connected"})
		return
	}
	var params proxy.CatalogResolveParams
	if err := decodeOptionalJSON(r, &params); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	routeExec := strings.TrimSpace(r.PathValue("executor"))
	agentID := strings.TrimSpace(r.URL.Query().Get("agent"))
	client = m.bindCatalogResolveSession(routeExec, agentID, client, &params)
	if params.SessionID == "" && params.StreamID != "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "catalog.resolve requires sessionId when streamId is provided"})
		return
	}
	// Only retry a session-bound settings request against its own
	// replacement. A delayed error must never detach a newer stream.
	old := m.getLiveSession(params.SessionID)
	res, err := client.CatalogResolve(r.Context(), params)
	if staleStart(err) && old != nil && old.client == client && old.streamID == params.StreamID &&
		old.agentID == agentID && proxy.CanonicalProviderID(old.executor) == proxy.CanonicalProviderID(routeExec) {
		if _, err = m.recoverSessionIfCurrent(r.Context(), params.SessionID, true, old); err == nil {
			fresh := m.getLiveSession(params.SessionID)
			if fresh == nil || fresh.client == nil || fresh.agentID != old.agentID || fresh.executor != old.executor {
				err = ErrProxyNotReady
			} else {
				params.StreamID = fresh.streamID
				res, err = fresh.client.CatalogResolve(r.Context(), params)
			}
		}
	}
	if err != nil {
		var rpcErr *proxy.RPCError
		if errors.As(err, &rpcErr) && rpcErr.DomainCodeValue() == proxy.DomainConflict {
			writeJSON(w, http.StatusConflict, map[string]string{
				"code":  string(proxy.DomainConflict),
				"error": rpcErr.Error(),
			})
			return
		}
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (m *Manager) handleGetProxySlash(w http.ResponseWriter, r *http.Request) {
	client, ok, handled := m.resolveProxyRouteClient(w, r)
	if handled {
		return
	}
	if !ok {
		writeJSON(w, http.StatusOK, map[string]any{"commands": []proxy.SlashCommand{}})
		return
	}
	res, err := client.CatalogList(r.Context())
	if err != nil {
		writeDomainError(w, err)
		return
	}
	cmds := res.SlashCommands
	if cmds == nil {
		cmds = []proxy.SlashCommand{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"commands": cmds})
}

func (m *Manager) handleListProxyNativeSessions(w http.ResponseWriter, r *http.Request) {
	client, ok, handled := m.resolveProxyRouteClient(w, r)
	if handled {
		return
	}
	if !ok {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "proxy not connected"})
		return
	}
	var params proxy.SessionNativeListParams
	if cwd := strings.TrimSpace(r.URL.Query().Get("cwd")); cwd != "" {
		params.CWD = cwd
	}
	if cursor := strings.TrimSpace(r.URL.Query().Get("cursor")); cursor != "" {
		params.Cursor = &cursor
	}
	if rawLim := strings.TrimSpace(r.URL.Query().Get("limit")); rawLim != "" {
		n, err := strconv.Atoi(rawLim)
		if err != nil || n < 0 {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid limit"})
			return
		}
		params.Limit = n
	}
	res, err := client.SessionNativeList(r.Context(), params)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	if res.Sessions == nil {
		res.Sessions = []proxy.NativeSessionSummary{}
	}
	writeJSON(w, http.StatusOK, res)
}

// ---- Agents, Customizations & Official Quota Handlers (P1-06, P1-21, M1 Rebase Item 4) ----

type agentHomeBindingRequest struct {
	Kind         string `json:"kind"`
	Path         string `json:"path,omitempty"`
	ExpectedPath string `json:"expectedPath,omitempty"`
}

type agentRuntimeBindingRequest struct {
	Kind string `json:"kind"`
	Path string `json:"path,omitempty"`
}

type agentUpsertRequest struct {
	ID                  string                      `json:"id,omitempty"`
	Name                string                      `json:"name"`
	DisplayName         string                      `json:"displayName,omitempty"`
	PluginID            string                      `json:"plugin_id"`
	PluginIDCamel       string                      `json:"pluginId,omitempty"`
	Proxy               string                      `json:"proxy,omitempty"`
	Executor            string                      `json:"executor,omitempty"`
	Enabled             *bool                       `json:"enabled,omitempty"`
	HomeMode            string                      `json:"home_mode,omitempty"`
	HomeModeCamel       string                      `json:"homeMode,omitempty"`
	HomePath            string                      `json:"home_path,omitempty"`
	HomePathCamel       string                      `json:"homePath,omitempty"`
	Home                *agentHomeBindingRequest    `json:"home,omitempty"`
	Runtime             *agentRuntimeBindingRequest `json:"runtime,omitempty"`
	CLIPath             *string                     `json:"cliPath,omitempty"`
	RuntimePath         string                      `json:"runtimePath,omitempty"`
	RuntimePathSnk      string                      `json:"runtime_path,omitempty"`
	RuntimeBin          string                      `json:"runtimeBin,omitempty"`
	RuntimeBinSnk       string                      `json:"runtime_bin,omitempty"`
	Defaults            map[string]any              `json:"defaults,omitempty"`
	Launch              *agentLaunchPatchRequest    `json:"launch,omitempty"`
	CustomArgs          *[]string                   `json:"customArgs,omitempty"`
	CustomArgsText      *string                     `json:"customArgsText,omitempty"`
	CustomEnv           map[string]*string          `json:"customEnv,omitempty"`
	SecretEnv           map[string]*string          `json:"secretEnv,omitempty"`
	RemoveSecretEnvKeys []string                    `json:"removeSecretEnvKeys,omitempty"`
	RestartSessions     *bool                       `json:"restartSessions,omitempty"`
}

func (r agentUpsertRequest) effectiveLaunchPatch() *agentLaunchPatchRequest {
	if r.Launch != nil {
		return r.Launch
	}
	if r.CustomArgs != nil || r.CustomArgsText != nil || r.CustomEnv != nil || r.SecretEnv != nil || len(r.RemoveSecretEnvKeys) > 0 {
		return &agentLaunchPatchRequest{
			CustomArgs:          r.CustomArgs,
			CustomArgsText:      r.CustomArgsText,
			CustomEnv:           r.CustomEnv,
			SecretEnv:           r.SecretEnv,
			RemoveSecretEnvKeys: r.RemoveSecretEnvKeys,
		}
	}
	return nil
}

func (r agentUpsertRequest) normalizedPluginID() string {
	for _, cand := range []string{r.PluginID, r.PluginIDCamel, r.Proxy} {
		if s := strings.TrimSpace(cand); s != "" {
			return proxy.CanonicalProviderID(s)
		}
	}
	if s := strings.TrimSpace(r.Executor); s != "" {
		return proxy.CanonicalProviderID(s)
	}
	return ""
}

func (r agentUpsertRequest) normalizedName() string {
	if s := strings.TrimSpace(r.Name); s != "" {
		return s
	}
	return strings.TrimSpace(r.DisplayName)
}

func (r agentUpsertRequest) normalizedHome() (mode, path string, specified bool) {
	if r.Home != nil {
		kind := strings.TrimSpace(r.Home.Kind)
		switch kind {
		case "managed":
			return "managed", "", true
		case "custom":
			return "custom", strings.TrimSpace(r.Home.Path), true
		case "default":
			return "default", "", true
		default:
			return kind, strings.TrimSpace(r.Home.Path), true
		}
	}
	mode = strings.TrimSpace(r.HomeMode)
	if mode == "" {
		mode = strings.TrimSpace(r.HomeModeCamel)
	}
	path = strings.TrimSpace(r.HomePath)
	if path == "" {
		path = strings.TrimSpace(r.HomePathCamel)
	}
	if mode != "" || path != "" {
		return mode, path, true
	}
	return "", "", false
}

func (r agentUpsertRequest) normalizedRuntimeJSON() (string, bool, error) {
	if r.Runtime != nil {
		kind := strings.TrimSpace(r.Runtime.Kind)
		if kind == "managed" {
			return `{"kind":"managed"}`, true, nil
		}
		if kind == "custom" {
			p := strings.TrimSpace(r.Runtime.Path)
			if p == "" || !filepath.IsAbs(p) {
				return "", true, fmt.Errorf("%w: custom runtime path must be absolute", ErrInvalidArgument)
			}
			b, _ := json.Marshal(map[string]string{"kind": "custom", "path": p})
			return string(b), true, nil
		}
		return "", true, fmt.Errorf("%w: invalid runtime kind %q", ErrInvalidArgument, kind)
	}
	for _, cand := range []string{r.RuntimePath, r.RuntimePathSnk, r.RuntimeBin, r.RuntimeBinSnk} {
		if p := strings.TrimSpace(cand); p != "" {
			if !filepath.IsAbs(p) {
				return "", true, fmt.Errorf("%w: runtime path must be absolute", ErrInvalidArgument)
			}
			b, _ := json.Marshal(map[string]string{"kind": "custom", "path": p})
			return string(b), true, nil
		}
	}
	if r.CLIPath != nil {
		p := strings.TrimSpace(*r.CLIPath)
		if p == "" {
			return "{}", true, nil
		}
		if !filepath.IsAbs(p) {
			return "", true, fmt.Errorf("%w: cliPath must be absolute", ErrInvalidArgument)
		}
		b, _ := json.Marshal(map[string]string{"kind": "custom", "path": p})
		return string(b), true, nil
	}
	return "", false, nil
}

// agentMutationResponse embeds UserAgentStatusWire at top-level (for legacy Go
// callers/tests) AND includes `"agent"` (required by packages/web/src/api.ts)
// plus stoppedSessions / stoppedSessionIds (BE-2 / B6).
type agentMutationResponse struct {
	storage.UserAgentStatusWire
	Agent             storage.UserAgentStatusWire `json:"agent"`
	StoppedSessions   int                         `json:"stoppedSessions"`
	StoppedSessionIDs []string                    `json:"stoppedSessionIds"`
}

func (m *Manager) validateAgentHome(r *http.Request, pluginID, agentID, homeMode, homePath string, excludeAgentID string) (string, string, error) {
	if homeMode == "" {
		homeMode = "default"
	}
	switch homeMode {
	case "default":
		return "default", "", nil
	case "managed":
		if m.dataDir == "" {
			return "", "", fmt.Errorf("%w: data directory unavailable for managed home", ErrInvalidArgument)
		}
		resolved, err := proxy.ResolveManagedHome(m.dataDir, pluginID, agentID)
		if err != nil {
			return "", "", fmt.Errorf("%w: %v", ErrInvalidArgument, err)
		}
		return "managed", resolved, nil
	case "custom":
		existing, err := m.db.Agents().List(r.Context())
		if err != nil {
			return "", "", err
		}
		var otherHomes []string
		for _, ag := range existing {
			if ag.ID != excludeAgentID && ag.HomePath != "" {
				otherHomes = append(otherHomes, ag.HomePath)
			}
		}
		canonical, err := proxy.ValidateCustomHome(pluginID, homePath, otherHomes)
		if err != nil {
			return "", "", fmt.Errorf("%w: %v", ErrInvalidArgument, err)
		}
		return "custom", canonical, nil
	default:
		return "", "", fmt.Errorf("%w: invalid home_mode %q", ErrInvalidArgument, homeMode)
	}
}

func (m *Manager) handleListAgents(w http.ResponseWriter, r *http.Request) {
	list, err := m.db.Agents().List(r.Context())
	if err != nil {
		writeDomainError(w, err)
		return
	}
	out := make([]storage.UserAgentStatusWire, 0, len(list))
	for _, ag := range list {
		out = append(out, m.agentToWire(r.Context(), ag))
	}
	writeJSON(w, http.StatusOK, map[string]any{"agents": out})
}

// validateAgentPluginExecutor enforces P0-02 (Round 6): plugin_id and executor MUST agree canonically
// so an agent can never be created/updated with conflicting (plugin=codex, executor=kimi) tuples!
func validateAgentPluginExecutor(pluginID, executor string) (string, error) {
	p := strings.TrimSpace(pluginID)
	if p == "" {
		return "", fmt.Errorf("%w: plugin_id is required", ErrInvalidArgument)
	}
	canonPlugin := proxy.CanonicalProviderID(p)
	e := strings.TrimSpace(executor)
	if e == "" {
		return canonPlugin, nil
	}
	if proxy.CanonicalProviderID(e) != canonPlugin {
		return "", fmt.Errorf("%w: agent executor %q does not match plugin_id %q", ErrInvalidArgument, e, p)
	}
	return e, nil
}

func (m *Manager) handleCreateAgent(w http.ResponseWriter, r *http.Request) {
	var req agentUpsertRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	pluginID := req.normalizedPluginID()
	if pluginID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "pluginId is required"})
		return
	}
	name := req.normalizedName()
	if name == "" {
		name = defaultDisplayNameForPlugin(pluginID)
	}
	execVal, err := validateAgentPluginExecutor(pluginID, req.Executor)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	agID := req.ID
	if agID == "" {
		agID = uuid.NewString()
	}
	if err := proxy.ValidateAgentID(agID); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	homeMode, homePathIn, _ := req.normalizedHome()
	mode, homePath, err := m.validateAgentHome(r, pluginID, agID, homeMode, homePathIn, "")
	if err != nil {
		writeDomainError(w, err)
		return
	}
	runtimeJSON, _, err := req.normalizedRuntimeJSON()
	if err != nil {
		writeDomainError(w, err)
		return
	}
	configJSON := ""
	if req.Defaults != nil {
		if b, mErr := json.Marshal(req.Defaults); mErr == nil {
			configJSON = string(b)
		}
	}
	launchJSON := ""
	var launchPrep preparedLaunchMutation
	if lp := req.effectiveLaunchPatch(); lp != nil {
		launchPrep = prepareLaunchMutation(pluginID, agentlaunch.ParsePersistedConfig(""), lp)
		if !launchPrep.validation.Valid {
			writeLaunchValidationError(w, launchPrep.validation)
			return
		}
		var mErr error
		launchJSON, mErr = agentlaunch.MarshalPersistedConfig(launchPrep.nextConfig)
		if mErr != nil {
			writeDomainError(w, mErr)
			return
		}
		if err := m.applyLaunchSecretMutation(r.Context(), agID, launchPrep); err != nil {
			writeDomainError(w, err)
			return
		}
	}
	enabled := true
	if req.Enabled != nil {
		enabled = *req.Enabled
	}
	created, err := m.db.Agents().Create(r.Context(), storage.Agent{
		ID:          agID,
		Name:        name,
		PluginID:    pluginID,
		Executor:    execVal,
		Enabled:     enabled,
		HomeMode:    mode,
		HomePath:    homePath,
		RuntimeJSON: runtimeJSON,
		ConfigJSON:  configJSON,
		LaunchJSON:  launchJSON,
	})
	if err != nil {
		if len(launchPrep.secretSets) > 0 && m.secretStore != nil {
			_ = m.secretStore.DeleteAll(r.Context(), agID, launchPrep.nextConfig.SecretEnvKeys)
		}
		writeDomainError(w, err)
		return
	}
	status := m.agentToWire(r.Context(), created)
	writeJSON(w, http.StatusCreated, agentMutationResponse{
		UserAgentStatusWire: status,
		Agent:               status,
		StoppedSessions:     0,
		StoppedSessionIDs:   []string{},
	})
}

func (m *Manager) handleGetAgent(w http.ResponseWriter, r *http.Request) {
	ag, err := m.db.Agents().Get(r.Context(), r.PathValue("id"))
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, m.agentToWire(r.Context(), ag))
}

func (m *Manager) handleUpdateAgent(w http.ResponseWriter, r *http.Request) {
	agID := r.PathValue("id")
	// P0-01 (Round 7): Serialize agent mutations with attach publication under lockAgentOp!
	unlockAgent := m.lockAgentOp(agID)
	defer unlockAgent()

	existing, err := m.db.Agents().Get(r.Context(), agID)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	origPlugin, origExec, origMode, origPath, origEnabled, origRuntime, origLaunch := existing.PluginID, existing.Executor, existing.HomeMode, existing.HomePath, existing.Enabled, existing.RuntimeJSON, existing.LaunchJSON
	var req agentUpsertRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	if name := req.normalizedName(); name != "" {
		existing.Name = name
	}
	if req.PluginID != "" || req.PluginIDCamel != "" || req.Proxy != "" {
		existing.PluginID = req.normalizedPluginID()
	}
	if strings.TrimSpace(req.Executor) != "" {
		existing.Executor = req.Executor
	}
	// P0-02 (Round 6): Enforce consistent (plugin_id, executor) tuple on every update!
	validExec, err := validateAgentPluginExecutor(existing.PluginID, existing.Executor)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	existing.Executor = validExec
	if req.Enabled != nil {
		existing.Enabled = *req.Enabled
	}
	if homeMode, homePathIn, homeSpec := req.normalizedHome(); homeSpec {
		mode := homeMode
		if mode == "" {
			mode = existing.HomeMode
		}
		path := homePathIn
		if path == "" && mode == "custom" {
			path = existing.HomePath
		}
		validMode, validPath, err := m.validateAgentHome(r, existing.PluginID, existing.ID, mode, path, existing.ID)
		if err != nil {
			writeDomainError(w, err)
			return
		}
		existing.HomeMode = validMode
		existing.HomePath = validPath
	}
	if rtJSON, hasRT, err := req.normalizedRuntimeJSON(); err != nil {
		writeDomainError(w, err)
		return
	} else if hasRT {
		existing.RuntimeJSON = rtJSON
	}
	if req.Defaults != nil {
		if b, mErr := json.Marshal(req.Defaults); mErr == nil {
			existing.ConfigJSON = string(b)
		}
	}
	var launchPrep preparedLaunchMutation
	if lp := req.effectiveLaunchPatch(); lp != nil {
		launchPrep = prepareLaunchMutation(existing.PluginID, agentlaunch.ParsePersistedConfig(existing.LaunchJSON), lp)
		if !launchPrep.validation.Valid {
			writeLaunchValidationError(w, launchPrep.validation)
			return
		}
		marshaled, mErr := agentlaunch.MarshalPersistedConfig(launchPrep.nextConfig)
		if mErr != nil {
			writeDomainError(w, mErr)
			return
		}
		existing.LaunchJSON = marshaled
	}
	// P0-01 + P1-02 (Round 7) + BE-2 / B6: Stop ALL clients and atomically reconcile running
	// turns/sessions/deliveries BEFORE committing the agent update; if reconciliation fails,
	// propagate the error (NEVER return 200 on partial reconciliation!), allowing clean retry.
	forceStop := existing.PluginID != origPlugin || existing.Executor != origExec || (origEnabled && !existing.Enabled)
	runtimeOrLaunchChanged := existing.HomeMode != origMode || existing.HomePath != origPath ||
		existing.RuntimeJSON != origRuntime || existing.LaunchJSON != origLaunch || launchPrep.changed
	shouldRestart := req.RestartSessions == nil || *req.RestartSessions
	needsStop := forceStop || (runtimeOrLaunchChanged && shouldRestart)

	stoppedIDs := []string{}
	if needsStop {
		ids, sErr := m.StopAgentClientsWithReport(r.Context(), agID)
		if sErr != nil {
			writeDomainError(w, sErr)
			return
		}
		stoppedIDs = ids
	}
	if len(launchPrep.secretSets) > 0 || len(launchPrep.secretDeletes) > 0 {
		if err := m.applyLaunchSecretMutation(r.Context(), agID, launchPrep); err != nil {
			writeDomainError(w, err)
			return
		}
	}
	updated, err := m.db.Agents().Update(r.Context(), existing)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	m.isolatedAgentChange()
	status := m.agentToWire(r.Context(), updated)
	writeJSON(w, http.StatusOK, agentMutationResponse{
		UserAgentStatusWire: status,
		Agent:               status,
		StoppedSessions:     len(stoppedIDs),
		StoppedSessionIDs:   stoppedIDs,
	})
}

func (m *Manager) handleDeleteAgent(w http.ResponseWriter, r *http.Request) {
	agID := r.PathValue("id")
	unlockAgent := m.lockAgentOp(agID)
	defer unlockAgent()

	existing, err := m.db.Agents().Get(r.Context(), agID)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	// P1-02 (Round 7): Stop ALL clients and atomically reconcile BEFORE deleting agent; propagate errors!
	if err := m.StopAgentClients(r.Context(), agID); err != nil {
		writeDomainError(w, err)
		return
	}
	if err := m.db.Agents().Delete(r.Context(), agID); err != nil {
		writeDomainError(w, err)
		return
	}
	m.isolatedAgentChange()
	if m.secretStore != nil {
		launchCfg := agentlaunch.ParsePersistedConfig(existing.LaunchJSON)
		if len(launchCfg.SecretEnvKeys) > 0 {
			_ = m.secretStore.DeleteAll(r.Context(), agID, launchCfg.SecretEnvKeys)
		}
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (m *Manager) handleGetOfficialQuota(w http.ResponseWriter, r *http.Request) {
	// Cache reads never launch providers or bypass refresh backoff.
	agents, listErr := m.db.Agents().List(r.Context())
	snap, err := m.usage.ListOfficialQuotaSnapshots(r.Context())
	if err != nil {
		writeDomainError(w, err)
		return
	}
	if listErr == nil && len(agents) > 0 {
		covered := map[string]bool{}
		for _, acc := range snap.Accounts {
			for _, id := range acc.AgentIDs {
				covered[id] = true
			}
		}
		// Include an unverified account entry for enabled ready agents whose quota hasn't been read yet
		// so the UI renders the Official Quota block and Refresh action.
		for _, ag := range agents {
			if !ag.Enabled || covered[ag.ID] {
				continue
			}
			wire := m.agentToWire(r.Context(), ag)
			if !wire.Ready {
				continue
			}
			snap.Accounts = append(snap.Accounts, OfficialQuotaAccount{
				Source:      "cli",
				AccountKey:  ag.PluginID + ":" + ag.ID,
				AgentIDs:    []string{ag.ID},
				PluginID:    ag.PluginID,
				Label:       ag.Name,
				Eligibility: "unverified",
				Status:      "unverified",
				FetchedAt:   nil,
				Freshness:   "none",
				Error:       nil,
				Windows:     []OfficialQuotaWindow{},
				Balances:    []OfficialQuotaBalance{},
			})
		}
	}
	writeJSON(w, http.StatusOK, snap)
}

func (m *Manager) handleRefreshOfficialQuota(w http.ResponseWriter, r *http.Request) {
	agentID := r.PathValue("id")
	ag, err := m.db.Agents().Get(r.Context(), agentID)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	if _, busy := m.quotaBusy.LoadOrStore(ag.ID, true); busy {
		writeJSON(w, http.StatusConflict, map[string]string{"error": "quota refresh in progress"})
		return
	}
	defer m.quotaBusy.Delete(ag.ID)
	// Require this agent's bound client, never a different account.
	client, err := m.EnsureAgentProxy(r.Context(), ag)
	if err != nil || client == nil || m.catalogMgr == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "agent proxy not connected"})
		return
	}
	res, err := m.readQuota(r.Context(), client, ag)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	if err := m.usage.SaveOfficialQuotaSnapshot(r.Context(), agentID, res); err != nil {
		writeDomainError(w, err)
		return
	}
	snap, err := m.usage.ListOfficialQuotaSnapshots(r.Context())
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

var validCustomizationKinds = map[string]bool{
	"skill":   true,
	"command": true,
	"rule":    true,
	"hook":    true,
	"mcp":     true,
}

// resolveCustomizationCWD enforces P1-17: rejects untrusted raw `workspace_path` and resolves
// CWD strictly from registered `workspaceId` in SQLite!
func (m *Manager) resolveCustomizationCWD(r *http.Request) (string, error) {
	q := r.URL.Query()
	if q.Has("workspace_path") {
		return "", fmt.Errorf("%w: raw workspace_path is forbidden; pass registered workspaceId", ErrInvalidArgument)
	}
	wsID := strings.TrimSpace(q.Get("workspaceId"))
	if wsID == "" {
		return "", nil
	}
	wsRow, err := m.db.Workspaces().Get(r.Context(), wsID)
	if err != nil {
		if errors.Is(err, storage.ErrNotFound) {
			return "", fmt.Errorf("%w: workspace %q not found", ErrNotFound, wsID)
		}
		return "", err
	}
	return wsRow.Path, nil
}

// handleListAgentCustomizations returns Web's exact InspectKindsOutput inventory envelope
// `{agentId, workspaceId, fetchedAt, kinds: {...}}` matching packages/host/src/web/routes/customizations.ts (P0-04, P1-14, P2-01).
func (m *Manager) handleListAgentCustomizations(w http.ResponseWriter, r *http.Request) {
	agentID := r.PathValue("agentId")
	ag, err := m.db.Agents().Get(r.Context(), agentID)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	cwd, err := m.resolveCustomizationCWD(r)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	var workspaceID *string
	if rawWS := strings.TrimSpace(r.URL.Query().Get("workspaceId")); rawWS != "" {
		workspaceID = &rawWS
	}

	rawKinds := strings.TrimSpace(r.URL.Query().Get("kinds"))
	if rawKinds == "" {
		rawKinds = strings.TrimSpace(r.URL.Query().Get("kind"))
	}
	var requestedKinds []string
	if rawKinds == "" {
		requestedKinds = []string{"skill", "mcp", "hook", "rule"}
	} else {
		seen := map[string]bool{}
		for _, part := range strings.Split(rawKinds, ",") {
			k := strings.TrimSpace(part)
			if !validCustomizationKinds[k] {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "kinds must be a comma-separated subset of skill,mcp,hook,rule"})
				return
			}
			if !seen[k] {
				seen[k] = true
				requestedKinds = append(requestedKinds, k)
			}
		}
	}

	// P0-04: Strictly require THIS agent's bound proxy client; NEVER fall back to another agent!
	client, err := m.EnsureAgentProxy(r.Context(), ag)
	ok := err == nil && client != nil
	nowISO := time.Now().UTC().Format(time.RFC3339)
	kindsOut := make(map[string]any, len(requestedKinds))
	for _, k := range requestedKinds {
		if !ok || client == nil || client.IsClosed() {
			kindsOut[k] = proxy.CustomizationListResult{
				Kind:         k,
				Status:       "unavailable",
				Completeness: "none",
				ObservedAt:   nowISO,
				Items:        []proxy.CustomizationItem{},
				Truncated:    false,
				// P2-01: Use only declared CUSTOMIZATION_DIAGNOSTIC_CODES enum!
				Diagnostics: []proxy.CustomizationDiagnostic{{Code: "PROVIDER_INSPECTION_FAILED", Message: "Agent proxy is not connected."}},
			}
			continue
		}
		res, callErr := client.CustomizationList(r.Context(), proxy.CustomizationListParams{
			Kind: k,
			CWD:  cwd,
		})
		if callErr != nil {
			kindsOut[k] = proxy.CustomizationListResult{
				Kind:         k,
				Status:       "unavailable",
				Completeness: "none",
				ObservedAt:   nowISO,
				Items:        []proxy.CustomizationItem{},
				Truncated:    false,
				Diagnostics:  []proxy.CustomizationDiagnostic{{Code: "PROVIDER_INSPECTION_FAILED", Message: proxy.RedactDiagnosticText(callErr.Error())}},
			}
			continue
		}
		if res.Items == nil {
			res.Items = []proxy.CustomizationItem{}
		}
		if res.Diagnostics == nil {
			res.Diagnostics = []proxy.CustomizationDiagnostic{}
		}
		if res.ObservedAt == "" {
			res.ObservedAt = nowISO
		}
		kindsOut[k] = res
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"agentId":     agentID,
		"workspaceId": workspaceID,
		"fetchedAt":   nowISO,
		"kinds":       kindsOut,
	})
}

func (m *Manager) handleGetAgentCustomizationDetail(w http.ResponseWriter, r *http.Request) {
	agentID := r.PathValue("agentId")
	kind := r.PathValue("kind")
	itemID := r.PathValue("itemId")
	if !validCustomizationKinds[kind] {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid customization kind"})
		return
	}
	ag, err := m.db.Agents().Get(r.Context(), agentID)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	cwd, err := m.resolveCustomizationCWD(r)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	// P0-04: Strictly require THIS agent's bound proxy client; NEVER substitute another agent!
	client, err := m.EnsureAgentProxy(r.Context(), ag)
	if err != nil || client == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "agent proxy not connected"})
		return
	}
	res, err := client.CustomizationDetail(r.Context(), proxy.CustomizationDetailParams{
		Kind: kind,
		ID:   itemID,
		CWD:  cwd,
	})
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// ---- Usage & Menubar Handlers (Strict Query & Key Contracts per A9, P1-24) ----

func parseStrictUsageQuery(r *http.Request) (string, string, error) {
	q := r.URL.Query()
	for k := range q {
		if k == "version" && len(q[k]) == 1 && q.Get(k) == "2" {
			continue
		}
		if k != "mode" && k != "period" {
			return "", "", ErrInvalidArgument
		}
	}
	mode := q.Get("mode")
	period := q.Get("period")
	if mode == "" {
		mode = "calendar"
	}
	if period == "" {
		period = "day"
	}
	return mode, period, nil
}

func (m *Manager) handleUsageSummary(w http.ResponseWriter, r *http.Request) {
	mode, period, err := parseStrictUsageQuery(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid query parameters"})
		return
	}
	summary, err := m.usage.Summary(r.Context(), mode, period)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	if r.URL.Query().Get("version") == "2" {
		summary.includeActiveUsage()
	}
	writeJSON(w, http.StatusOK, summary)
}

func (m *Manager) handleUsageClear(w http.ResponseWriter, r *http.Request) {
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxJSONBodyBytes+1))
	if err != nil || len(raw) > maxJSONBodyBytes || len(bytes.TrimSpace(raw)) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return
	}
	var body struct {
		Generation     *int   `json:"generation"`
		IdempotencyKey string `json:"idempotencyKey"`
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&body); err != nil || body.Generation == nil || strings.TrimSpace(body.IdempotencyKey) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "generation and idempotencyKey are required"})
		return
	}
	nextGen, err := m.usage.Clear(r.Context(), *body.Generation, body.IdempotencyKey)
	if err != nil {
		if errors.Is(err, ErrGenerationConflict) {
			writeJSON(w, http.StatusConflict, map[string]string{"code": "GENERATION_CONFLICT", "error": err.Error()})
			return
		}
		writeDomainError(w, err)
		return
	}
	// Exact single-key object required by Electron Desktop main process.
	writeJSON(w, http.StatusOK, map[string]int{"generation": nextGen})
}

func (m *Manager) handleMenubarSnapshot(w http.ResponseWriter, r *http.Request) {
	mode, period, err := parseStrictUsageQuery(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid query parameters"})
		return
	}
	snap, err := m.MenubarSnapshot(r.Context(), mode, period)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	if r.URL.Query().Get("version") == "2" {
		quota, err := m.usage.ListOfficialQuotaSnapshots(r.Context())
		if err != nil {
			writeDomainError(w, err)
			return
		}
		snap.Today.includeActiveUsage()
		snap.SelectedRange.includeActiveUsage()
		writeJSON(w, http.StatusOK, map[string]any{
			"asOf": snap.AsOf, "today": snap.Today, "selectedRange": snap.SelectedRange, "officialQuota": quota,
		})
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (m *Manager) handleMenubarPending(w http.ResponseWriter, r *http.Request) {
	pending, total, err := m.PendingItems(r.Context(), 0)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, MenubarPending{
		Pending:      pending,
		PendingTotal: total,
	})
}

func (m *Manager) handleMenubarNavigate(w http.ResponseWriter, r *http.Request) {
	var body struct {
		SessionID string `json:"sessionId"`
		Revision  string `json:"revision"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	res, err := m.MenubarNavigate(r.Context(), body.SessionID, body.Revision)
	if err != nil {
		writeDomainError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// ---- HTTP Utilities ----

func decodeJSON(r *http.Request, dst any) error {
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxJSONBodyBytes+1))
	if err != nil {
		return err
	}
	if len(raw) > maxJSONBodyBytes {
		return errors.New("request body too large")
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return errors.New("empty JSON body")
	}
	return json.Unmarshal(raw, dst)
}

func decodeOptionalJSON(r *http.Request, dst any) error {
	if r.Body == nil {
		return nil
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxJSONBodyBytes+1))
	if err != nil || len(strings.TrimSpace(string(raw))) == 0 {
		return nil
	}
	return json.Unmarshal(raw, dst)
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeDomainError(w http.ResponseWriter, err error) {
	if code := connectorErrorCode(err); code != "" {
		writeJSON(w, connectorErrorStatus(code), map[string]string{"code": code, "error": err.Error()})
		return
	}
	switch {
	case errors.Is(err, ErrNotFound), errors.Is(err, storage.ErrNotFound):
		writeJSON(w, http.StatusNotFound, map[string]string{"error": err.Error()})
	case errors.Is(err, ErrInvalidArgument), errors.Is(err, storage.ErrInvalid),
		errors.Is(err, catalog.ErrUntrustedURL), errors.Is(err, catalog.ErrInvalidSignature),
		errors.Is(err, catalog.ErrSequenceRollback), errors.Is(err, catalog.ErrChecksumMismatch),
		errors.Is(err, catalog.ErrInvalidManifest), errors.Is(err, catalog.ErrInvalidReceipt),
		errors.Is(err, catalog.ErrInvalidCatalogBundle), errors.Is(err, catalog.ErrPathTraversal),
		errors.Is(err, catalog.ErrArchiveLimit):
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
	case errors.Is(err, ErrCapabilityUnsupported), errors.Is(err, proxy.ErrCapabilityNotSupported):
		writeJSON(w, http.StatusNotImplemented, map[string]string{"code": "CAPABILITY_NOT_SUPPORTED", "error": err.Error()})
	case errors.Is(err, ErrProxyNotReady):
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"code": "PROXY_NOT_READY", "error": err.Error()})
	case errors.Is(err, catalog.ErrUpstreamForbidden):
		writeJSON(w, http.StatusForbidden, map[string]string{"code": "UPSTREAM_FORBIDDEN", "error": err.Error()})
	case errors.Is(err, catalog.ErrUpstreamRateLimited):
		writeJSON(w, http.StatusTooManyRequests, map[string]string{
			"code":  "UPSTREAM_RATE_LIMITED",
			"error": err.Error(),
		})
	case errors.Is(err, catalog.ErrNetworkUnavailable):
		writeJSON(w, http.StatusBadGateway, map[string]string{
			"code":  "NETWORK_UNAVAILABLE",
			"error": err.Error(),
		})
	case errors.Is(err, catalog.ErrRollbackUnavailable):
		writeJSON(w, http.StatusConflict, map[string]string{
			"code":  "ROLLBACK_UNAVAILABLE",
			"error": err.Error(),
		})
	case errors.Is(err, ErrConflict), errors.Is(err, storage.ErrConflict),
		errors.Is(err, ErrRevisionMismatch), errors.Is(err, ErrSessionBusy),
		errors.Is(err, ErrSidechatsUnconfirmed), errors.Is(err, ErrGenerationConflict),
		errors.Is(err, ErrNotDone), errors.Is(err, ErrAlreadyResolved),
		errors.Is(err, catalog.ErrSequenceConflict):
		writeJSON(w, http.StatusConflict, map[string]string{"error": err.Error()})
	default:
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
	}
}
