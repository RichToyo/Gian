package workspace

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

const maxJSONBodyBytes = 4 * 1024 * 1024

var sha256HexRe = regexp.MustCompile(`^[0-9a-f]{64}$`)

// RegisterRoutes mounts workspace CRUD, file, and git endpoints matching
// 01-ui-desktop-contract.md sections A2 and A3 and TS ground-truth routes.
func (s *Service) RegisterRoutes(mux *http.ServeMux) {
	// A2. Workspaces CRUD
	mux.HandleFunc("GET /api/workspaces", s.handleListWorkspaces)
	mux.HandleFunc("POST /api/workspaces", s.handleCreateWorkspace)
	mux.HandleFunc("POST /api/workspaces/clone", s.handleCloneWorkspace)
	mux.HandleFunc("POST /api/workspaces/pick-folder", s.handlePickFolder)
	mux.HandleFunc("POST /api/workspaces/reorder", s.handleReorderWorkspaces)
	mux.HandleFunc("PATCH /api/workspaces/{id}", s.handleUpdateWorkspace)
	mux.HandleFunc("DELETE /api/workspaces/{id}", s.handleDeleteWorkspace)

	// A2. Workspace Files & Git
	mux.HandleFunc("GET /api/workspaces/{id}/tree", s.handleWorkspaceTree)
	mux.HandleFunc("GET /api/workspaces/{id}/file", s.handleWorkspaceReadFile)
	mux.HandleFunc("PUT /api/workspaces/{id}/file", s.handleWorkspaceWriteFile)
	mux.HandleFunc("GET /api/workspaces/{id}/diff", s.handleWorkspaceDiff)
	mux.HandleFunc("GET /api/workspaces/{id}/file_meta", s.handleWorkspaceFileMeta)
	mux.HandleFunc("GET /api/workspaces/{id}/claude_md", s.handleWorkspaceReadClaudeMD)
	mux.HandleFunc("PUT /api/workspaces/{id}/claude_md", s.handleWorkspaceWriteClaudeMD)
	mux.HandleFunc("GET /api/workspaces/{id}/search", s.handleWorkspaceSearch)
	mux.HandleFunc("GET /api/workspaces/{id}/repo-info", s.handleWorkspaceRepoInfo)
	mux.HandleFunc("GET /api/workspaces/{id}/trees", s.handleWorkspaceTrees)
	mux.HandleFunc("GET /api/workspaces/{id}/branches", s.handleWorkspaceBranches)
	mux.HandleFunc("GET /api/workspaces/{id}/remote-branches", s.handleWorkspaceRemoteBranches)
	mux.HandleFunc("POST /api/workspaces/{id}/branches", s.handleWorkspaceCreateBranch)
	mux.HandleFunc("POST /api/workspaces/{id}/fetch", s.handleWorkspaceFetch)
	mux.HandleFunc("POST /api/workspaces/{id}/abort-merge", s.handleWorkspaceAbortMerge)

	// A3. Working Trees, Files, Raw Preview & Git History
	mux.HandleFunc("GET /api/working_trees", s.handleListWorkingTrees)
	mux.HandleFunc("GET /api/working_trees/{id}/tree", s.handleWorkingTreeList)
	mux.HandleFunc("GET /api/working_trees/{id}/files", s.handleWorkingTreeFiles)
	mux.HandleFunc("GET /api/working_trees/{id}/file", s.handleWorkingTreeReadFile)
	mux.HandleFunc("PUT /api/working_trees/{id}/file", s.handleWorkingTreeWriteFile)
	mux.HandleFunc("GET /api/working_trees/{id}/raw", s.handleWorkingTreeRawFile)
	mux.HandleFunc("GET /api/working_trees/{id}/file_meta", s.handleWorkingTreeFileMeta)
	mux.HandleFunc("GET /api/working_trees/{id}/changed", s.handleWorkingTreeChanged)
	mux.HandleFunc("GET /api/working_trees/{id}/diff", s.handleWorkingTreeDiff)
	mux.HandleFunc("GET /api/working_trees/{id}/commits", s.handleWorkingTreeCommits)
	mux.HandleFunc("GET /api/working_trees/{id}/branches", s.handleWorkingTreeBranches)
	mux.HandleFunc("POST /api/working_trees/{id}/stage", s.handleWorkingTreeStage)
	mux.HandleFunc("POST /api/working_trees/{id}/unstage", s.handleWorkingTreeUnstage)
	mux.HandleFunc("POST /api/working_trees/{id}/commit", s.handleWorkingTreeCommit)
	mux.HandleFunc("POST /api/working_trees/{id}/checkout", s.handleWorkingTreeCheckout)
	mux.HandleFunc("POST /api/working_trees/{id}/discard", s.handleWorkingTreeDiscard)
	mux.HandleFunc("POST /api/working_trees/{id}/fetch", s.handleWorkingTreeFetch)
	mux.HandleFunc("POST /api/working_trees/{id}/reveal", s.handleWorkingTreeReveal)
	mux.HandleFunc("POST /api/working_trees/{id}/open", s.handleWorkingTreeOpen)
	mux.HandleFunc("GET /api/files/content", absolutePreview(false))
	mux.HandleFunc("GET /api/files/raw", absolutePreview(true))
	mux.HandleFunc("POST /api/files/open", s.handleAbsoluteFileOpen)
	mux.HandleFunc("GET /api/working_trees/{id}/history", s.handleWorkingTreeHistory)
	mux.HandleFunc("GET /api/working_trees/{id}/history/{sha}", s.handleWorkingTreeCommitDetail)
	mux.HandleFunc("GET /api/working_trees/{id}/history/{sha}/reachability", s.handleWorkingTreeCommitReachability)
	mux.HandleFunc("GET /api/working_trees/{id}/history/{sha}/diff", s.handleWorkingTreeCommitDiff)
}

func (s *Service) handleListWorkspaces(w http.ResponseWriter, r *http.Request) {
	list, err := s.ListWorkspaces(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	out := make([]storage.WorkspaceWire, 0, len(list))
	for _, wsObj := range list {
		out = append(out, wsObj.ToWire())
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Service) handleCreateWorkspace(w http.ResponseWriter, r *http.Request) {
	var in CreateWorkspaceInput
	if err := decodeJSON(r, &in); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	res, err := s.CreateWorkspace(r.Context(), in)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Service) handleCloneWorkspace(w http.ResponseWriter, r *http.Request) {
	var body struct {
		GitRemote string `json:"git_remote"`
		Name      string `json:"name"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	path, name, notes, err := s.CloneWorkspace(r.Context(), body.GitRemote, body.Name)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"path":  path,
		"name":  name,
		"notes": notes,
	})
}

func (s *Service) handlePickFolder(w http.ResponseWriter, r *http.Request) {
	p, canceled, err := s.platform.PickFolder(r.Context())
	if err != nil {
		writeError(w, err)
		return
	}
	if canceled {
		writeJSON(w, http.StatusOK, map[string]bool{"canceled": true})
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"path": p})
}

func (s *Service) handleReorderWorkspaces(w http.ResponseWriter, r *http.Request) {
	var body struct {
		IDs []string `json:"ids"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	if err := s.ReorderWorkspaces(r.Context(), body.IDs); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Service) handleUpdateWorkspace(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name   *string `json:"name"`
		Pinned *bool   `json:"pinned"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	wsObj, err := s.UpdateWorkspace(r.Context(), r.PathValue("id"), body.Name, body.Pinned)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, wsObj.ToWire())
}

func (s *Service) handleDeleteWorkspace(w http.ResponseWriter, r *http.Request) {
	if err := s.DeleteWorkspace(r.Context(), r.PathValue("id")); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Service) handleWorkspaceTree(w http.ResponseWriter, r *http.Request) {
	wsObj, err := s.GetWorkspace(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	includeHidden := r.URL.Query().Get("hidden") == "1" || r.URL.Query().Get("hidden") == "true"
	entries, err := ListTree(wsObj.Path, r.URL.Query().Get("path"), includeHidden)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, entries)
}

func (s *Service) handleWorkspaceReadFile(w http.ResponseWriter, r *http.Request) {
	wsObj, err := s.GetWorkspace(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	fc, err := ReadFile(wsObj.Path, r.URL.Query().Get("path"), DefaultTextReadMaxBytes)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, fc)
}

func (s *Service) handleWorkspaceWriteFile(w http.ResponseWriter, r *http.Request) {
	wsObj, err := s.GetWorkspace(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	s.handleWriteFileAtRoot(w, r, wsObj.Path)
}

func (s *Service) handleWorkspaceDiff(w http.ResponseWriter, r *http.Request) {
	wsObj, err := s.GetWorkspace(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	diffText, err := s.git.Diff(r.Context(), wsObj.Path, parseDiffOptions(r))
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"diff": diffText})
}

func (s *Service) handleWorkspaceFileMeta(w http.ResponseWriter, r *http.Request) {
	wsObj, err := s.GetWorkspace(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	meta, err := s.FileMeta(r.Context(), wsObj.Path, r.URL.Query().Get("path"))
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, meta)
}

func (s *Service) handleWorkspaceReadClaudeMD(w http.ResponseWriter, r *http.Request) {
	wsObj, err := s.GetWorkspace(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	info, err := ReadClaudeMD(wsObj.Path)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, info)
}

func (s *Service) handleWorkspaceWriteClaudeMD(w http.ResponseWriter, r *http.Request) {
	wsObj, err := s.GetWorkspace(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	var body struct {
		Content *string `json:"content"`
	}
	if err := decodeJSON(r, &body); err != nil || body.Content == nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "content is required"})
		return
	}
	if err := WriteClaudeMD(wsObj.Path, *body.Content); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Service) handleWorkspaceSearch(w http.ResponseWriter, r *http.Request) {
	wsObj, err := s.GetWorkspace(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	q := r.URL.Query().Get("q")
	maxMatches, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	matches, err := SearchInWorkspace(r.Context(), wsObj.Path, q, WorkspaceSearchOptions{
		CaseSensitive: r.URL.Query().Get("case_sensitive") == "1",
		MaxMatches:    maxMatches,
	})
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"matches": matches})
}

func (s *Service) handleWorkspaceRepoInfo(w http.ResponseWriter, r *http.Request) {
	wsObj, err := s.GetWorkspace(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	gitInfo := s.git.RepoInfo(r.Context(), wsObj.Path)
	claudeInfo, _ := ReadClaudeMD(wsObj.Path)
	claudeInfo.Content = ""
	writeJSON(w, http.StatusOK, map[string]any{
		"git":      gitInfo,
		"claudeMd": claudeInfo,
	})
}

func (s *Service) handleWorkspaceTrees(w http.ResponseWriter, r *http.Request) {
	trees, err := s.WorkspaceTrees(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, trees)
}

func (s *Service) handleWorkspaceBranches(w http.ResponseWriter, r *http.Request) {
	branches, err := s.WorkspaceBranches(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, branches)
}

func (s *Service) handleWorkspaceRemoteBranches(w http.ResponseWriter, r *http.Request) {
	wsObj, err := s.GetWorkspace(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	refresh := r.URL.Query().Get("refresh") == "1"
	branches, err := s.git.RemoteBranches(r.Context(), wsObj.Path, refresh)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, branches)
}

func (s *Service) handleWorkspaceCreateBranch(w http.ResponseWriter, r *http.Request) {
	wsObj, err := s.GetWorkspace(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	var body struct {
		Name       string `json:"name"`
		StartPoint string `json:"start_point"`
		Base       string `json:"base"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	start := body.StartPoint
	if start == "" {
		start = body.Base
	}
	if err := s.git.CreateBranch(r.Context(), wsObj.Path, body.Name, start); err != nil {
		writeError(w, err)
		return
	}
	s.notifyGitUpdated(wsObj.ID, "branch-created")
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "name": body.Name})
}

func (s *Service) handleWorkspaceFetch(w http.ResponseWriter, r *http.Request) {
	wsObj, err := s.GetWorkspace(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	if err := s.git.Fetch(r.Context(), wsObj.Path); err != nil {
		writeError(w, err)
		return
	}
	s.notifyGitUpdated(wsObj.ID, "fetch")
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Service) handleWorkspaceAbortMerge(w http.ResponseWriter, r *http.Request) {
	wsObj, err := s.GetWorkspace(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	if err := s.git.AbortMerge(r.Context(), wsObj.Path); err != nil {
		writeError(w, err)
		return
	}
	s.notifyGitUpdated(wsObj.ID, "merge")
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// --- A3 Working Tree Handlers ---

func (s *Service) handleListWorkingTrees(w http.ResponseWriter, r *http.Request) {
	includeArchived := r.URL.Query().Get("include_archived") == "1" || r.URL.Query().Get("include_archived") == "true"
	trees, err := s.AllWorkingTrees(r.Context(), includeArchived)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, trees)
}

func (s *Service) handleWorkingTreeList(w http.ResponseWriter, r *http.Request) {
	repoPath, _, err := s.ResolveWorkingTree(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	includeHidden := r.URL.Query().Get("hidden") == "1" || r.URL.Query().Get("hidden") == "true"
	entries, err := ListTree(repoPath, r.URL.Query().Get("path"), includeHidden)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, entries)
}

func (s *Service) handleWorkingTreeFiles(w http.ResponseWriter, r *http.Request) {
	repoPath, _, err := s.ResolveWorkingTree(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	files, truncated, err := ListFiles(r.Context(), repoPath, DefaultMaxFlatFiles)
	if err != nil {
		writeError(w, err)
		return
	}
	// Exact TS working-trees.ts:792 wrapper: { files, truncated }
	writeJSON(w, http.StatusOK, map[string]any{
		"files":     files,
		"truncated": truncated,
	})
}

func (s *Service) handleWorkingTreeReadFile(w http.ResponseWriter, r *http.Request) {
	repoPath, _, err := s.ResolveWorkingTree(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	fc, err := ReadFile(repoPath, r.URL.Query().Get("path"), DefaultTextReadMaxBytes)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, fc)
}

func (s *Service) handleWorkingTreeWriteFile(w http.ResponseWriter, r *http.Request) {
	repoPath, _, err := s.ResolveWorkingTree(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	s.handleWriteFileAtRoot(w, r, repoPath)
}

// handleWriteFileAtRoot enforces exact P0-08 semantics:
// - Both path and content MUST be present strings (omitted content -> 400, never silent truncation)
// - Optional base_sha256 must be 64 lowercase hex chars (400 if malformed, 409 on mismatch)
// - Existing regular file only, .git refused, 1 MiB cap, returns {path, size, sha256, mtime_ms}
func (s *Service) handleWriteFileAtRoot(w http.ResponseWriter, r *http.Request, root string) {
	var body struct {
		Path            *string `json:"path"`
		Content         *string `json:"content"`
		BaseSHA256      *string `json:"base_sha256"`
		ExpectedMtimeMs *int64  `json:"expected_mtime_ms"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "expected path and content"})
		return
	}
	if body.Path == nil || body.Content == nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "expected path and content"})
		return
	}
	if body.BaseSHA256 != nil && !sha256HexRe.MatchString(*body.BaseSHA256) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid base_sha256"})
		return
	}
	res, err := WriteFileAtomic(root, *body.Path, []byte(*body.Content), FileWriteOptions{
		BaseSHA256:      body.BaseSHA256,
		ExpectedMtimeMs: body.ExpectedMtimeMs,
		AllowCreate:     false,
	})
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Service) handleWorkingTreeRawFile(w http.ResponseWriter, r *http.Request) {
	repoPath, _, err := s.ResolveWorkingTree(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	raw, err := ReadRawFile(repoPath, r.URL.Query().Get("path"), RawPreviewMaxBytes)
	if err != nil {
		writeError(w, err)
		return
	}
	writeRawPreview(w, raw)
}

func absolutePreview(raw bool) http.HandlerFunc {
	limit := DefaultTextReadMaxBytes
	if raw {
		limit = RawPreviewMaxBytes
	}
	return func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.Query().Get("path")
		if !filepath.IsAbs(path) || strings.ContainsRune(path, 0) {
			writeError(w, ErrInvalid)
			return
		}
		path = filepath.Clean(path)
		// Reject devices and FIFOs before opening; ReadRawFile checks the opened file again.
		info, err := os.Stat(path)
		if err != nil {
			writeError(w, mapRootErr(err))
			return
		}
		if !info.Mode().IsRegular() {
			writeError(w, ErrInvalid)
			return
		}
		file, err := ReadRawFile(filepath.Dir(path), filepath.Base(path), limit)
		if err != nil {
			writeError(w, err)
			return
		}
		if raw {
			writeRawPreview(w, file)
			return
		}
		if IsLikelyBinary(file.Data) || bytes.IndexByte(file.Data, 0) >= 0 {
			writeError(w, ErrBinaryFile)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"path": path, "size": len(file.Data), "content": string(file.Data),
		})
	}
}

func writeRawPreview(w http.ResponseWriter, raw RawFile) {
	// Apply exact preview-headers.ts security headers (CSP sandbox, X-Frame-Options: DENY, Referrer-Policy, nosniff).
	for k, v := range raw.Headers {
		w.Header().Set(k, v)
	}
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(raw.Data)
}

func (s *Service) handleWorkingTreeFileMeta(w http.ResponseWriter, r *http.Request) {
	repoPath, _, err := s.ResolveWorkingTree(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	meta, err := s.FileMeta(r.Context(), repoPath, r.URL.Query().Get("path"))
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, meta)
}

func (s *Service) handleWorkingTreeChanged(w http.ResponseWriter, r *http.Request) {
	repoPath, wsID, sessID, err := s.ResolveWorkingTreeInfo(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	q := r.URL.Query()
	scope := q.Get("scope")
	if scope == "lastturn" {
		files, err := s.LastTurnChangedFiles(r.Context(), repoPath, wsID, sessID, q.Get("session"), q.Get("turn"))
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, files)
		return
	}
	files, err := s.git.ChangedFiles(r.Context(), repoPath, scope, q.Get("base"), q.Get("sha"))
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, files)
}

func (s *Service) handleWorkingTreeDiff(w http.ResponseWriter, r *http.Request) {
	repoPath, wsID, sessID, err := s.ResolveWorkingTreeInfo(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	q := r.URL.Query()
	if q.Get("scope") == "lastturn" {
		diffText, err := s.LastTurnFileDiff(r.Context(), repoPath, wsID, sessID, q.Get("session"), q.Get("turn"), q.Get("path"), q.Get("root"))
		if err != nil {
			writeError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"diff": diffText})
		return
	}
	diffText, err := s.git.Diff(r.Context(), repoPath, parseDiffOptions(r))
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"diff": diffText})
}

func (s *Service) handleWorkingTreeCommits(w http.ResponseWriter, r *http.Request) {
	repoPath, _, err := s.ResolveWorkingTree(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	commits, err := s.git.Log(r.Context(), repoPath, LogOptions{Limit: limit})
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, commits)
}

func (s *Service) handleWorkingTreeBranches(w http.ResponseWriter, r *http.Request) {
	repoPath, _, err := s.ResolveWorkingTree(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	summary, err := s.git.WorkingTreeBranchSummary(r.Context(), repoPath)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, summary)
}

func (s *Service) handleWorkingTreeStage(w http.ResponseWriter, r *http.Request) {
	repoPath, _, err := s.ResolveWorkingTree(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	var body struct {
		Path  string   `json:"path"`
		Paths []string `json:"paths"`
		All   bool     `json:"all"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	paths := body.Paths
	if strings.TrimSpace(body.Path) != "" {
		paths = append(paths, body.Path)
	}
	if err := s.git.Stage(r.Context(), repoPath, paths, body.All); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Service) handleWorkingTreeUnstage(w http.ResponseWriter, r *http.Request) {
	repoPath, _, err := s.ResolveWorkingTree(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	var body struct {
		Path  string   `json:"path"`
		Paths []string `json:"paths"`
		All   bool     `json:"all"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	paths := body.Paths
	if strings.TrimSpace(body.Path) != "" {
		paths = append(paths, body.Path)
	}
	if err := s.git.Unstage(r.Context(), repoPath, paths, body.All); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Service) handleWorkingTreeCommit(w http.ResponseWriter, r *http.Request) {
	repoPath, wsID, err := s.ResolveWorkingTree(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	var body struct {
		Message string `json:"message"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	sha, err := s.git.Commit(r.Context(), repoPath, body.Message)
	if err != nil {
		writeError(w, err)
		return
	}
	s.notifyGitUpdated(wsID, "commit")
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "sha": sha})
}

func (s *Service) handleWorkingTreeCheckout(w http.ResponseWriter, r *http.Request) {
	repoPath, wsID, err := s.ResolveWorkingTree(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	var body struct {
		Ref string `json:"ref"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	if err := s.git.Checkout(r.Context(), repoPath, body.Ref); err != nil {
		writeError(w, err)
		return
	}
	s.notifyGitUpdated(wsID, "checkout")
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "ref": body.Ref})
}

func (s *Service) handleWorkingTreeDiscard(w http.ResponseWriter, r *http.Request) {
	repoPath, wsID, err := s.ResolveWorkingTree(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	var body struct {
		Path  string   `json:"path"`
		Paths []string `json:"paths"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	paths := body.Paths
	if strings.TrimSpace(body.Path) != "" {
		paths = append(paths, body.Path)
	}
	if err := s.git.Discard(r.Context(), repoPath, paths); err != nil {
		writeError(w, err)
		return
	}
	s.notifyGitUpdated(wsID, "discard")
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Service) handleWorkingTreeFetch(w http.ResponseWriter, r *http.Request) {
	repoPath, wsID, err := s.ResolveWorkingTree(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	if err := s.git.Fetch(r.Context(), repoPath); err != nil {
		writeError(w, err)
		return
	}
	s.notifyGitUpdated(wsID, "fetch")
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Service) handleWorkingTreeReveal(w http.ResponseWriter, r *http.Request) {
	repoPath, _, err := s.ResolveWorkingTree(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	var body struct {
		Path string `json:"path"`
	}
	_ = decodeJSON(r, &body)
	target, err := ResolveWithin(repoPath, body.Path)
	if err != nil {
		writeError(w, err)
		return
	}
	if err := s.platform.Reveal(r.Context(), target); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

type openFileRequest struct {
	Path     string `json:"path"`
	EditorID string `json:"editor_id"`
	App      string `json:"app"`
	Builtin  string `json:"builtin"`
}

func buildEditorArgs(templateArgs []string, target string) []string {
	out := make([]string, 0, len(templateArgs)+1)
	replaced := false
	for _, arg := range templateArgs {
		if strings.Contains(arg, "{path}") {
			out = append(out, strings.ReplaceAll(arg, "{path}", target))
			replaced = true
		} else {
			out = append(out, arg)
		}
	}
	if !replaced {
		out = append(out, target)
	}
	return out
}

func (s *Service) openTargetPath(ctx context.Context, target string, body openFileRequest) error {
	info, err := os.Stat(target)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("%w: file not found", ErrNotFound)
		}
		return err
	}

	if editorID := strings.TrimSpace(body.EditorID); editorID != "" {
		if s.store == nil {
			return fmt.Errorf("%w: editor configuration unavailable", ErrInvalid)
		}
		cfg, err := s.store.Settings().Load(ctx)
		if err != nil {
			return fmt.Errorf("load settings: %w", err)
		}
		var found *storage.ExternalEditor
		for i := range cfg.ExternalEditors {
			if cfg.ExternalEditors[i].ID == editorID {
				found = &cfg.ExternalEditors[i]
				break
			}
		}
		if found == nil {
			return fmt.Errorf("%w: unknown external editor %q", ErrNotFound, editorID)
		}
		args := buildEditorArgs(found.Args, target)
		if cmdRunner, ok := s.platform.(PlatformCommandRunner); ok {
			return cmdRunner.RunCommand(ctx, found.Command, args)
		}
		// Fallback for mock platforms that only implement Open.
		if found.Command == "open" && len(args) == 3 && args[0] == "-a" {
			return s.platform.Open(ctx, args[2], args[1])
		}
		return s.platform.Open(ctx, target, found.Name)
	}

	if appName := strings.TrimSpace(body.App); appName != "" {
		return s.platform.Open(ctx, target, appName)
	}

	switch strings.ToLower(strings.TrimSpace(body.Builtin)) {
	case "", "default":
		return s.platform.Open(ctx, target, "")
	case "finder":
		return s.platform.Reveal(ctx, target)
	case "terminal":
		dir := target
		if !info.IsDir() {
			dir = filepath.Dir(target)
		}
		return s.platform.Open(ctx, dir, "Terminal")
	default:
		return fmt.Errorf("%w: unsupported builtin opener %q", ErrInvalid, body.Builtin)
	}
}

func (s *Service) handleWorkingTreeOpen(w http.ResponseWriter, r *http.Request) {
	repoPath, _, err := s.ResolveWorkingTree(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	var body openFileRequest
	if err := decodeJSON(r, &body); err != nil && !errors.Is(err, io.EOF) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	target, err := ResolveWithin(repoPath, body.Path)
	if err != nil {
		writeError(w, err)
		return
	}
	if err := s.openTargetPath(r.Context(), target, body); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Service) handleAbsoluteFileOpen(w http.ResponseWriter, r *http.Request) {
	var body openFileRequest
	if err := decodeJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	if body.Path == "" || strings.TrimSpace(body.Path) == "" || strings.ContainsRune(body.Path, '\x00') || !filepath.IsAbs(body.Path) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "path must be a non-empty absolute path"})
		return
	}
	target := filepath.Clean(body.Path)
	if err := s.openTargetPath(r.Context(), target, body); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *Service) handleWorkingTreeHistory(w http.ResponseWriter, r *http.Request) {
	repoPath, _, err := s.ResolveWorkingTree(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	q := r.URL.Query()
	limit, _ := strconv.Atoi(q.Get("limit"))
	page, err := s.git.History(r.Context(), repoPath, LogOptions{
		Ref:    q.Get("ref"),
		Limit:  limit,
		Path:   q.Get("path"),
		Query:  q.Get("q"),
		Author: q.Get("author"),
	}, q.Get("cursor"))
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, page)
}

func (s *Service) handleWorkingTreeCommitDetail(w http.ResponseWriter, r *http.Request) {
	repoPath, _, err := s.ResolveWorkingTree(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	detail, err := s.git.CommitInfo(r.Context(), repoPath, r.PathValue("sha"))
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, detail)
}

func (s *Service) handleWorkingTreeCommitReachability(w http.ResponseWriter, r *http.Request) {
	repoPath, _, err := s.ResolveWorkingTree(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	sha := r.PathValue("sha")
	branches, tags, err := s.git.CommitReachability(r.Context(), repoPath, sha)
	if err != nil {
		writeError(w, err)
		return
	}
	resolved, _ := s.git.resolveCommitStrict(r.Context(), repoPath, sha)
	if resolved == "" {
		resolved = sha
	}
	reachable := len(branches) > 0 || len(tags) > 0
	if !reachable {
		if refsOut, _, rErr := s.git.Run(r.Context(), repoPath, s.git.readTimeout, "for-each-ref", "--contains", resolved, "--format=%(refname)", "refs/heads", "refs/remotes", "refs/tags"); rErr == nil && strings.TrimSpace(string(refsOut)) != "" {
			reachable = true
		} else if _, _, mErr := s.git.Run(r.Context(), repoPath, s.git.readTimeout, "merge-base", "--is-ancestor", resolved, "HEAD"); mErr == nil {
			reachable = true
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"sha":       resolved,
		"reachable": reachable,
		"branches":  branches,
		"tags":      tags,
	})
}

func (s *Service) handleWorkingTreeCommitDiff(w http.ResponseWriter, r *http.Request) {
	repoPath, _, err := s.ResolveWorkingTree(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	relPath := r.URL.Query().Get("path")
	resolved, base, diffText, err := s.git.CommitDiffDetail(r.Context(), repoPath, r.PathValue("sha"), relPath)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"sha":       resolved,
		"base":      base,
		"path":      relPath,
		"diff":      diffText,
		"truncated": false,
	})
}

func parseDiffOptions(r *http.Request) DiffOptions {
	q := r.URL.Query()
	ctxLines, _ := strconv.Atoi(q.Get("context"))
	staged := q.Get("staged") == "1" || strings.EqualFold(q.Get("staged"), "true")
	return DiffOptions{
		Path:    q.Get("path"),
		Staged:  staged,
		Scope:   q.Get("scope"),
		Base:    q.Get("base"),
		SHA:     q.Get("sha"),
		Context: ctxLines,
	}
}

func decodeJSON(r *http.Request, dst any) error {
	body, err := io.ReadAll(io.LimitReader(r.Body, maxJSONBodyBytes+1))
	if err != nil {
		return errors.New("failed to read request body")
	}
	if len(body) > maxJSONBodyBytes {
		return errors.New("request body too large")
	}
	if len(strings.TrimSpace(string(body))) == 0 {
		return errors.New("empty JSON body")
	}
	if err := json.Unmarshal(body, dst); err != nil {
		return errors.New("invalid JSON body")
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ErrPathEscape), errors.Is(err, ErrInvalid), errors.Is(err, ErrSymlinkForbidden), errors.Is(err, ErrGitMetadataReadOnly):
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
	case errors.Is(err, ErrPermission):
		writeJSON(w, http.StatusForbidden, map[string]string{"error": err.Error()})
	case errors.Is(err, ErrNotFound):
		writeJSON(w, http.StatusNotFound, map[string]string{"error": err.Error()})
	case errors.Is(err, ErrConflict):
		writeJSON(w, http.StatusConflict, map[string]string{"error": err.Error()})
	case errors.Is(err, ErrFileTooLarge), errors.Is(err, ErrGitOutputLimit):
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"error": err.Error()})
	case errors.Is(err, ErrBinaryFile):
		writeJSON(w, http.StatusUnsupportedMediaType, map[string]string{"error": err.Error()})
	case errors.Is(err, ErrRepoLocked), errors.Is(err, ErrGitQueueFull):
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": err.Error()})
	case errors.Is(err, ErrGitTimeout):
		writeJSON(w, http.StatusGatewayTimeout, map[string]string{"error": err.Error()})
	case errors.Is(err, ErrNotGitRepo):
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
	default:
		var gErr *GitCommandError
		if errors.As(err, &gErr) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": gErr.Error()})
			return
		}
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal server error"})
	}
}
