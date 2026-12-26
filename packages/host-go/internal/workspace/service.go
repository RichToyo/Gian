package workspace

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

var validWorkspaceNameRe = regexp.MustCompile(`^[a-zA-Z0-9._-]+$`)

// PlatformActionRunner abstracts OS-level folder picking, Finder reveal, and external editor open
// so routes are clean and deterministically testable.
type PlatformActionRunner interface {
	PickFolder(ctx context.Context) (path string, canceled bool, err error)
	Reveal(ctx context.Context, absPath string) error
	Open(ctx context.Context, absPath string, app string) error
}

// PlatformCommandRunner is an optional extension to PlatformActionRunner for
// launching configured external editor commands with argument lists.
type PlatformCommandRunner interface {
	RunCommand(ctx context.Context, command string, args []string) error
}

type defaultPlatformRunner struct{}

func formatExecFailure(prefix string, out []byte, err error) error {
	detail := strings.TrimSpace(string(out))
	if detail == "" {
		return errors.New(prefix)
	}
	// Keep only the first line and cap length so toast messages stay readable.
	if nl := strings.IndexAny(detail, "\r\n"); nl >= 0 {
		detail = strings.TrimSpace(detail[:nl])
	}
	if len(detail) > 200 {
		detail = detail[:200] + "..."
	}
	return fmt.Errorf("%s: %s", prefix, detail)
}

func (defaultPlatformRunner) PickFolder(ctx context.Context) (string, bool, error) {
	if runtime.GOOS != "darwin" {
		return "", false, fmt.Errorf("%w: directory picker only available on macOS", ErrInvalid)
	}
	cmd := exec.CommandContext(ctx, "osascript", "-e", `POSIX path of (choose folder with prompt "Select folder")`)
	cmd.Env = config.SanitizeChildEnv(os.Environ())
	out, err := cmd.CombinedOutput()
	if err != nil {
		if strings.Contains(string(out), "User canceled") || strings.Contains(string(out), "-128") {
			return "", true, nil
		}
		return "", false, errors.New("folder selection failed")
	}
	p := strings.TrimSpace(string(out))
	if p == "" {
		return "", true, nil
	}
	return filepath.Clean(p), false, nil
}

func (defaultPlatformRunner) Reveal(ctx context.Context, absPath string) error {
	if runtime.GOOS != "darwin" {
		return fmt.Errorf("%w: reveal only available on macOS", ErrInvalid)
	}
	cmd := exec.CommandContext(ctx, "open", "-R", absPath)
	cmd.Env = config.SanitizeChildEnv(os.Environ())
	if out, err := cmd.CombinedOutput(); err != nil {
		return formatExecFailure("failed to reveal path", out, err)
	}
	return nil
}

func (defaultPlatformRunner) Open(ctx context.Context, absPath string, app string) error {
	if runtime.GOOS != "darwin" {
		return fmt.Errorf("%w: open only available on macOS", ErrInvalid)
	}
	args := []string{absPath}
	trimmedApp := strings.TrimSpace(app)
	if trimmedApp != "" {
		if strings.ContainsAny(trimmedApp, "/\\\x00") || strings.HasPrefix(trimmedApp, "-") {
			return fmt.Errorf("%w: invalid application name", ErrInvalid)
		}
		args = []string{"-a", trimmedApp, absPath}
	}
	cmd := exec.CommandContext(ctx, "open", args...)
	cmd.Env = config.SanitizeChildEnv(os.Environ())
	if out, err := cmd.CombinedOutput(); err != nil {
		return formatExecFailure("failed to open path", out, err)
	}
	return nil
}

func (defaultPlatformRunner) RunCommand(ctx context.Context, command string, args []string) error {
	if runtime.GOOS != "darwin" {
		return fmt.Errorf("%w: external editor open only available on macOS", ErrInvalid)
	}
	trimmedCmd := strings.TrimSpace(command)
	if trimmedCmd == "" || strings.ContainsRune(trimmedCmd, '\x00') {
		return fmt.Errorf("%w: invalid editor command", ErrInvalid)
	}
	for _, arg := range args {
		if strings.ContainsRune(arg, '\x00') {
			return fmt.Errorf("%w: invalid editor argument", ErrInvalid)
		}
	}
	cmd := exec.CommandContext(ctx, trimmedCmd, args...)
	cmd.Env = config.SanitizeChildEnv(os.Environ())
	// An editor can inherit a successful launcher's output pipes and keep
	// them open for its entire lifetime. Do not wait for the editor itself.
	cmd.WaitDelay = 500 * time.Millisecond
	if out, err := cmd.CombinedOutput(); err != nil && !errors.Is(err, exec.ErrWaitDelay) {
		return formatExecFailure("failed to launch editor", out, err)
	}
	return nil
}

// ServiceDeps holds constructor-injected dependencies for the workspace service.
type ServiceDeps struct {
	Store                storage.Store
	Bus                  *bus.Bus
	WSHub                *ws.Hub
	Git                  *GitRunner
	Platform             PlatformActionRunner
	DefaultWorkspaceRoot string
}

// Service manages workspace CRUD, working-tree resolution, safe file operations,
// and asynchronous git operations.
type Service struct {
	store       storage.Store
	bus         *bus.Bus
	wsHub       *ws.Hub
	git         *GitRunner
	platform    PlatformActionRunner
	defaultRoot string

	initMu       sync.Mutex
	inFlightPath map[string]bool
}

// NewService constructs a workspace Service.
func NewService(deps ServiceDeps) *Service {
	gitRunner := deps.Git
	if gitRunner == nil {
		gitRunner = NewGitRunner(defaultGitMaxConcurrency)
	}
	plat := deps.Platform
	if plat == nil {
		plat = defaultPlatformRunner{}
	}
	return &Service{
		store:        deps.Store,
		bus:          deps.Bus,
		wsHub:        deps.WSHub,
		git:          gitRunner,
		platform:     plat,
		defaultRoot:  deps.DefaultWorkspaceRoot,
		inFlightPath: make(map[string]bool),
	}
}

// Git returns the underlying asynchronous GitRunner.
func (s *Service) Git() *GitRunner {
	return s.git
}

// CreateWorkspaceInput specifies parameters for creating or adopting a workspace.
type CreateWorkspaceInput struct {
	Name      string `json:"name"`
	Path      string `json:"path,omitempty"`
	GitRemote string `json:"git_remote,omitempty"`
	InitGit   bool   `json:"init_git,omitempty"`
}

// CreateWorkspaceResult returns the created workspace wire DTO and any provisioning notes.
type CreateWorkspaceResult struct {
	Workspace storage.WorkspaceWire `json:"workspace"`
	Notes     []string              `json:"notes,omitempty"`
}

// WorkingTreeListItem matches packages/host/src/web/routes/working-trees.ts WorkingTreeListItem verbatim (P1-08).
type WorkingTreeListItem struct {
	ID            string  `json:"id"`
	Kind          string  `json:"kind"` // "workspace" | "worktree"
	Label         string  `json:"label"`
	Path          string  `json:"path"`
	Branch        *string `json:"branch"`
	WorkspaceID   string  `json:"workspace_id"`
	WorkspaceName string  `json:"workspace_name"`
	SessionID     *string `json:"session_id"`
	SessionName   *string `json:"session_name"`
}

// WorkspaceTreeOut matches GET /api/workspaces/:id/trees in workspace-git.ts:85-95.
type WorkspaceTreeOut struct {
	ID            string          `json:"id"`
	Kind          string          `json:"kind"` // "main" | "worktree"
	Label         string          `json:"label"`
	Path          string          `json:"path"`
	Branch        *string         `json:"branch"`
	IsDirty       bool            `json:"isDirty"`
	ModifiedCount int             `json:"modifiedCount"`
	ClaudeMD      ClaudeMDInfo    `json:"claudeMd"`
	Session       *SessionLinkRef `json:"session,omitempty"`
}

// SessionLinkRef identifies a session bound to a worktree or branch.
type SessionLinkRef struct {
	ID   string  `json:"id"`
	Name *string `json:"name"`
}

// LocalBranchView extends BranchInfo with optional linked Gian session metadata.
type LocalBranchView struct {
	BranchInfo
	Session *SessionLinkRef `json:"session"`
}

// FormatExtTreeID produces the exact canonical external working-tree ID:
// ext:<workspaceId>:<base64url(absPath)> (matching packages/host/src/web/working-tree-git.ts).
func FormatExtTreeID(workspaceID, absPath string) string {
	return "ext:" + workspaceID + ":" + base64.RawURLEncoding.EncodeToString([]byte(absPath))
}

func isValidWorkspaceName(name string) bool {
	if name == "" || name == "." || name == ".." {
		return false
	}
	return validWorkspaceNameRe.MatchString(name)
}

// ListWorkspaces returns all registered workspaces ordered by sort_order, name.
func (s *Service) ListWorkspaces(ctx context.Context) ([]storage.Workspace, error) {
	if s.store == nil {
		return []storage.Workspace{}, nil
	}
	return s.store.Workspaces().List(ctx)
}

// GetWorkspace fetches a workspace by ID.
func (s *Service) GetWorkspace(ctx context.Context, id string) (storage.Workspace, error) {
	if s.store == nil {
		return storage.Workspace{}, ErrNotFound
	}
	wsObj, err := s.store.Workspaces().Get(ctx, id)
	if errors.Is(err, storage.ErrNotFound) {
		return storage.Workspace{}, ErrNotFound
	}
	return wsObj, err
}

// CreateWorkspace creates or adopts a workspace directory and persists it.
func (s *Service) CreateWorkspace(ctx context.Context, in CreateWorkspaceInput) (CreateWorkspaceResult, error) {
	if s.store == nil {
		return CreateWorkspaceResult{}, fmt.Errorf("%w: storage unavailable", ErrInvalid)
	}
	name := strings.TrimSpace(in.Name)
	if !isValidWorkspaceName(name) {
		return CreateWorkspaceResult{}, fmt.Errorf("%w: name may only contain letters, digits, dot, dash, underscore and cannot be '.' or '..'", ErrInvalid)
	}

	rootDir := s.resolveWorkspaceRoot(ctx)
	var targetPath string
	adopt := strings.TrimSpace(in.Path) != ""
	if adopt {
		expanded := expandHomePath(strings.TrimSpace(in.Path))
		if IsFilesystemRoot(expanded) {
			return CreateWorkspaceResult{}, fmt.Errorf("%w: cannot adopt filesystem root", ErrInvalid)
		}
		if !filepath.IsAbs(expanded) {
			return CreateWorkspaceResult{}, fmt.Errorf("%w: path must be absolute", ErrInvalid)
		}
		targetPath = filepath.Clean(expanded)
	} else {
		targetPath = filepath.Join(rootDir, name)
	}

	canonicalTarget, err := evalSymlinksWithMissingTail(targetPath)
	if err != nil {
		canonicalTarget = filepath.Clean(targetPath)
	}
	canonicalRoot, err := evalSymlinksWithMissingTail(rootDir)
	if err != nil {
		canonicalRoot = filepath.Clean(rootDir)
	}

	if IsFilesystemRoot(canonicalTarget) {
		return CreateWorkspaceResult{}, fmt.Errorf("%w: cannot use filesystem root", ErrInvalid)
	}
	if canonicalTarget == canonicalRoot {
		return CreateWorkspaceResult{}, fmt.Errorf("%w: cannot use workspace root itself", ErrInvalid)
	}
	// P1-08: non-adopt workspace creation must stay strictly contained under canonical workspace_root.
	if !adopt && !isWithinRoot(canonicalRoot, canonicalTarget) {
		return CreateWorkspaceResult{}, fmt.Errorf("%w: target path escapes workspace root", ErrPathEscape)
	}

	if !s.reservePath(canonicalTarget) {
		return CreateWorkspaceResult{}, fmt.Errorf("%w: workspace initialization already in progress", ErrConflict)
	}
	defer s.releasePath(canonicalTarget)

	existing, err := s.store.Workspaces().List(ctx)
	if err != nil {
		return CreateWorkspaceResult{}, err
	}
	for _, ex := range existing {
		exCanon, err := evalSymlinksWithMissingTail(ex.Path)
		if err != nil {
			exCanon = filepath.Clean(ex.Path)
		}
		if exCanon == canonicalTarget {
			return CreateWorkspaceResult{}, fmt.Errorf("%w: path is already a workspace (%s)", ErrConflict, ex.Name)
		}
	}

	var notes []string
	if strings.TrimSpace(in.GitRemote) != "" {
		if _, err := os.Stat(canonicalTarget); err == nil {
			return CreateWorkspaceResult{}, fmt.Errorf("%w: destination path already exists", ErrConflict)
		}
		if err := os.MkdirAll(filepath.Dir(canonicalTarget), 0o755); err != nil {
			return CreateWorkspaceResult{}, err
		}
		if err := s.git.CloneRepo(ctx, strings.TrimSpace(in.GitRemote), canonicalTarget); err != nil {
			return CreateWorkspaceResult{}, err
		}
		notes = append(notes, "cloned repository")
	} else if adopt {
		info, err := os.Stat(canonicalTarget)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return CreateWorkspaceResult{}, fmt.Errorf("%w: target directory does not exist", ErrNotFound)
			}
			return CreateWorkspaceResult{}, err
		}
		if !info.IsDir() {
			return CreateWorkspaceResult{}, fmt.Errorf("%w: target path is not a directory", ErrInvalid)
		}
	} else {
		if err := os.MkdirAll(canonicalTarget, 0o755); err != nil {
			return CreateWorkspaceResult{}, err
		}
		if in.InitGit {
			if err := s.git.InitRepo(ctx, canonicalTarget); err != nil {
				return CreateWorkspaceResult{}, err
			}
			notes = append(notes, "initialized git repository")
		}
	}

	created, err := s.store.Workspaces().Create(ctx, storage.Workspace{
		Name: name,
		Path: canonicalTarget,
	})
	if err != nil {
		if errors.Is(err, storage.ErrConflict) {
			return CreateWorkspaceResult{}, fmt.Errorf("%w: duplicate workspace path", ErrConflict)
		}
		return CreateWorkspaceResult{}, err
	}
	return CreateWorkspaceResult{Workspace: created.ToWire(), Notes: notes}, nil
}

// CloneWorkspace clones a git remote into workspace_root/<derivedName> and returns path + name.
func (s *Service) CloneWorkspace(ctx context.Context, gitRemote, name string) (path string, derivedName string, notes []string, err error) {
	remote := strings.TrimSpace(gitRemote)
	if remote == "" {
		return "", "", nil, fmt.Errorf("%w: git_remote is required", ErrInvalid)
	}
	derivedName = strings.TrimSpace(name)
	if derivedName == "" {
		derivedName = deriveRepoName(remote)
	}
	if !isValidWorkspaceName(derivedName) {
		return "", "", nil, fmt.Errorf("%w: invalid workspace name derived from remote", ErrInvalid)
	}

	rootDir := s.resolveWorkspaceRoot(ctx)
	targetPath := filepath.Join(rootDir, derivedName)
	canonicalTarget, err := evalSymlinksWithMissingTail(targetPath)
	if err != nil {
		canonicalTarget = filepath.Clean(targetPath)
	}
	canonicalRoot, err := evalSymlinksWithMissingTail(rootDir)
	if err != nil {
		canonicalRoot = filepath.Clean(rootDir)
	}
	if IsFilesystemRoot(canonicalTarget) || canonicalTarget == canonicalRoot || !isWithinRoot(canonicalRoot, canonicalTarget) {
		return "", "", nil, fmt.Errorf("%w: invalid clone target", ErrInvalid)
	}

	if !s.reservePath(canonicalTarget) {
		return "", "", nil, fmt.Errorf("%w: workspace initialization already in progress", ErrConflict)
	}
	defer s.releasePath(canonicalTarget)

	if s.store != nil {
		existing, _ := s.store.Workspaces().List(ctx)
		for _, ex := range existing {
			exCanon, err := evalSymlinksWithMissingTail(ex.Path)
			if err != nil {
				exCanon = filepath.Clean(ex.Path)
			}
			if exCanon == canonicalTarget {
				return "", "", nil, fmt.Errorf("%w: path is already a workspace", ErrConflict)
			}
		}
	}

	if _, err := os.Stat(canonicalTarget); err == nil {
		return "", "", nil, fmt.Errorf("%w: target path already exists", ErrConflict)
	}
	if err := os.MkdirAll(filepath.Dir(canonicalTarget), 0o755); err != nil {
		return "", "", nil, err
	}
	if err := s.git.CloneRepo(ctx, remote, canonicalTarget); err != nil {
		return "", "", nil, err
	}
	return canonicalTarget, derivedName, []string{"cloned repository"}, nil
}

// UpdateWorkspace updates workspace name and/or pinned flag.
func (s *Service) UpdateWorkspace(ctx context.Context, id string, name *string, pinned *bool) (storage.Workspace, error) {
	if s.store == nil {
		return storage.Workspace{}, ErrNotFound
	}
	if name == nil && pinned == nil {
		return storage.Workspace{}, fmt.Errorf("%w: no updatable fields", ErrInvalid)
	}
	if name != nil {
		trimmed := strings.TrimSpace(*name)
		if !isValidWorkspaceName(trimmed) {
			return storage.Workspace{}, fmt.Errorf("%w: invalid workspace name", ErrInvalid)
		}
		name = &trimmed
	}
	wsObj, err := s.store.Workspaces().Update(ctx, id, name, pinned, 0)
	if errors.Is(err, storage.ErrNotFound) {
		return storage.Workspace{}, ErrNotFound
	}
	if errors.Is(err, storage.ErrInvalid) {
		return storage.Workspace{}, fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	if errors.Is(err, storage.ErrConflict) {
		return storage.Workspace{}, ErrConflict
	}
	return wsObj, err
}

// DeleteWorkspace removes a workspace record from storage.
// Sessions remain intact with workspace_id = NULL via ON DELETE SET NULL (P0-03).
func (s *Service) DeleteWorkspace(ctx context.Context, id string) error {
	if s.store == nil {
		return ErrNotFound
	}
	err := s.store.Workspaces().Delete(ctx, id)
	if errors.Is(err, storage.ErrNotFound) {
		return ErrNotFound
	}
	return err
}

// ReorderWorkspaces updates sort_order for the supplied workspace IDs.
func (s *Service) ReorderWorkspaces(ctx context.Context, ids []string) error {
	if s.store == nil {
		return ErrNotFound
	}
	if ids == nil {
		return fmt.Errorf("%w: ids required", ErrInvalid)
	}
	return s.store.Workspaces().Reorder(ctx, ids)
}

// ResolveWorkingTree resolves a working-tree identifier to (repoPath, workspaceID).
func (s *Service) ResolveWorkingTree(ctx context.Context, treeID string) (repoPath string, workspaceID string, err error) {
	rp, wsID, _, err := s.ResolveWorkingTreeInfo(ctx, treeID)
	return rp, wsID, err
}

// ResolveWorkingTreeInfo resolves a working-tree identifier to (repoPath, workspaceID, sessionID):
// - ws:<workspaceId>
// - wt:<sessionId>
// - ext:<workspaceId>:<base64url(absPath)> (only if current member of `git worktree list` for <workspaceId>)
func (s *Service) ResolveWorkingTreeInfo(ctx context.Context, treeID string) (repoPath string, workspaceID string, sessionID string, err error) {
	if s.store == nil {
		return "", "", "", ErrNotFound
	}
	switch {
	case strings.HasPrefix(treeID, "ws:"):
		wsID := strings.TrimPrefix(treeID, "ws:")
		wsObj, err := s.GetWorkspace(ctx, wsID)
		if err != nil {
			return "", "", "", err
		}
		return wsObj.Path, wsObj.ID, "", nil

	case strings.HasPrefix(treeID, "wt:"):
		sessID := strings.TrimPrefix(treeID, "wt:")
		sess, err := s.store.Sessions().Get(ctx, sessID)
		if err != nil {
			if errors.Is(err, storage.ErrNotFound) {
				return "", "", "", ErrNotFound
			}
			return "", "", "", err
		}
		if sess.WorktreePath == nil || strings.TrimSpace(*sess.WorktreePath) == "" {
			return "", "", "", ErrNotFound
		}
		wsID := ""
		if sess.WorkspaceID != nil {
			wsID = *sess.WorkspaceID
		}
		return *sess.WorktreePath, wsID, sess.ID, nil

	case strings.HasPrefix(treeID, "ext:"):
		// Exact TS format: ext:<workspaceId>:<base64url(absPath)>
		rest := strings.TrimPrefix(treeID, "ext:")
		wsID, encoded, ok := strings.Cut(rest, ":")
		if !ok || strings.TrimSpace(wsID) == "" || strings.TrimSpace(encoded) == "" {
			return "", "", "", ErrNotFound
		}
		wsObj, err := s.GetWorkspace(ctx, wsID)
		if err != nil {
			return "", "", "", ErrNotFound
		}
		raw, err := base64.RawURLEncoding.DecodeString(encoded)
		if err != nil || len(raw) == 0 {
			return "", "", "", ErrNotFound
		}
		candidate := filepath.Clean(string(raw))
		if !filepath.IsAbs(candidate) {
			return "", "", "", ErrNotFound
		}
		canonCand, err := filepath.EvalSymlinks(candidate)
		if err != nil {
			return "", "", "", ErrNotFound
		}
		wts, err := s.git.Worktrees(ctx, wsObj.Path)
		if err != nil {
			return "", "", "", ErrNotFound
		}
		for _, wt := range wts {
			wtCanon, err := filepath.EvalSymlinks(wt.Path)
			if err != nil {
				wtCanon = filepath.Clean(wt.Path)
			}
			if wtCanon == canonCand {
				return wtCanon, wsObj.ID, "", nil
			}
		}
		return "", "", "", ErrNotFound

	default:
		return "", "", "", ErrNotFound
	}
}

type lastTurnFileRecord struct {
	ChangedFile
	Diff  string
	Root  string
	Local bool
}

// LastTurnChangedFiles projects the exact files touched by the target session/turn from persisted
// file_change events matching packages/host/src/web/routes/working-trees.ts:241-460 (R2-12).
// NEVER falls through to working-tree `all` scope!
func (s *Service) LastTurnChangedFiles(ctx context.Context, repoPath, workspaceID, defaultSessionID, rawSession, rawTurn string) ([]ChangedFile, error) {
	recs, err := s.loadLastTurnFileRecords(ctx, repoPath, workspaceID, defaultSessionID, rawSession, rawTurn)
	if err != nil {
		return nil, err
	}
	out := make([]ChangedFile, 0, len(recs))
	for _, r := range recs {
		out = append(out, r.ChangedFile)
	}
	return out, nil
}

// LastTurnFileDiff serves the persisted patch for a file touched in the target turn,
// returning "" if the file was not part of that turn (never leaking unrelated working-tree diffs, R2-12).
func (s *Service) LastTurnFileDiff(ctx context.Context, repoPath, workspaceID, defaultSessionID, rawSession, rawTurn, relPath, rawRoot string) (string, error) {
	recs, err := s.loadLastTurnFileRecords(ctx, repoPath, workspaceID, defaultSessionID, rawSession, rawTurn)
	if err != nil {
		return "", err
	}
	cleanRel := filepath.ToSlash(filepath.Clean(relPath))
	var match *lastTurnFileRecord
	if rawRoot != "" {
		canonRawRoot := canonicalPathBestEffort(rawRoot)
		for i := range recs {
			r := &recs[i]
			if filepath.ToSlash(filepath.Clean(r.Path)) != cleanRel {
				continue
			}
			if r.Root == rawRoot || (r.Root != "" && canonicalPathBestEffort(r.Root) == canonRawRoot) {
				match = r
				break
			}
		}
	} else {
		for i := range recs {
			r := &recs[i]
			if filepath.ToSlash(filepath.Clean(r.Path)) != cleanRel {
				continue
			}
			if r.Local {
				match = r
				break
			}
			if match == nil {
				match = r
			}
		}
	}
	if match == nil {
		return "", nil
	}
	if strings.TrimSpace(match.Diff) != "" {
		return match.Diff, nil
	}
	if !match.Local {
		return "", nil
	}
	return s.git.Diff(ctx, repoPath, DiffOptions{Path: match.Path, Scope: "all"})
}

func (s *Service) loadLastTurnFileRecords(ctx context.Context, repoPath, workspaceID, defaultSessionID, rawSession, rawTurn string) ([]lastTurnFileRecord, error) {
	sqlDB, ok := s.store.(*sqlite.DB)
	if !ok || sqlDB == nil {
		return []lastTurnFileRecord{}, nil
	}
	sessionID := strings.TrimSpace(defaultSessionID)
	if reqSess := strings.TrimSpace(rawSession); reqSess != "" {
		var foundID string
		err := sqlDB.Reader().QueryRowContext(ctx, `
			SELECT id FROM sessions WHERE id = ? AND workspace_id = ?
		`, reqSess, workspaceID).Scan(&foundID)
		if err == nil && foundID != "" {
			sessionID = foundID
		}
	}
	if sessionID == "" {
		return []lastTurnFileRecord{}, nil
	}

	var turnID string
	if reqTurn := strings.TrimSpace(rawTurn); reqTurn != "" {
		n, convErr := strconv.Atoi(reqTurn)
		if convErr != nil || n < 1 {
			return []lastTurnFileRecord{}, nil
		}
		err := sqlDB.Reader().QueryRowContext(ctx, `
			SELECT id FROM turns WHERE session_id = ? AND turn_number = ?
		`, sessionID, n).Scan(&turnID)
		if errors.Is(err, sql.ErrNoRows) {
			return []lastTurnFileRecord{}, nil
		}
		if err != nil {
			return nil, err
		}
	} else {
		err := sqlDB.Reader().QueryRowContext(ctx, `
			SELECT id FROM turns WHERE session_id = ? ORDER BY turn_number DESC LIMIT 1
		`, sessionID).Scan(&turnID)
		if errors.Is(err, sql.ErrNoRows) {
			return []lastTurnFileRecord{}, nil
		}
		if err != nil {
			return nil, err
		}
	}

	rows, err := sqlDB.Reader().QueryContext(ctx, `
		SELECT data FROM events
		WHERE turn_id = ?
		  AND (type = 'file_change'
		       OR (json_valid(data) AND json_extract(data, '$.display.type') = 'activity.file-change'))
		ORDER BY created_at ASC, id ASC
	`, turnID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	canonRepo := canonicalPathBestEffort(repoPath)
	type fileItem struct {
		Path    string `json:"path"`
		Kind    string `json:"kind"`
		Added   *int   `json:"added"`
		Removed *int   `json:"removed"`
	}
	type filePayload struct {
		Cwd   string     `json:"cwd"`
		Files []fileItem `json:"files"`
		Diff  string     `json:"diff"`
	}

	var order []string
	byKey := map[string]lastTurnFileRecord{}
	for rows.Next() {
		var rawData string
		if err := rows.Scan(&rawData); err != nil {
			return nil, err
		}
		var env struct {
			filePayload
			Display *struct {
				Data filePayload `json:"data"`
			} `json:"display"`
		}
		if err := json.Unmarshal([]byte(rawData), &env); err != nil {
			continue
		}
		p := env.filePayload
		if env.Display != nil && (len(env.Display.Data.Files) > 0 || env.Display.Data.Diff != "") {
			p = env.Display.Data
		}
		eventRoot := ""
		if strings.TrimSpace(p.Cwd) != "" && filepath.IsAbs(p.Cwd) {
			eventRoot = canonicalPathBestEffort(p.Cwd)
		}
		// R2-12: Split multi-file unified diffs per file and correlate to each file matching
		// packages/host/src/web/routes/working-trees.ts:283-316,429-458!
		chunks := splitUnifiedDiff(p.Diff)
		for idx, f := range p.Files {
			fp := cleanEventPath(strings.TrimSpace(f.Path))
			if fp == "" {
				continue
			}
			relPath := fp
			root := ""
			local := true
			if filepath.IsAbs(fp) {
				canonFP := canonicalPathBestEffort(fp)
				// Match TS working-trees.ts:363-374: recorded producing root wins when it explains the path!
				if eventRoot != "" {
					if r, rErr := filepath.Rel(eventRoot, canonFP); rErr == nil && r != ".." && !strings.HasPrefix(r, ".."+string(filepath.Separator)) {
						relPath = filepath.ToSlash(r)
						local = eventRoot == canonRepo
						if !local {
							root = eventRoot
						}
					} else if r2, r2Err := filepath.Rel(canonRepo, canonFP); r2Err == nil && r2 != ".." && !strings.HasPrefix(r2, ".."+string(filepath.Separator)) {
						relPath = filepath.ToSlash(r2)
					} else {
						root = eventRoot
						local = false
					}
				} else if r, rErr := filepath.Rel(canonRepo, canonFP); rErr == nil && r != ".." && !strings.HasPrefix(r, ".."+string(filepath.Separator)) {
					relPath = filepath.ToSlash(r)
				} else {
					// Legacy-root fallback matching TS working-trees.ts:375-384: derive source root
					// via git rev-parse --show-toplevel when event carried no cwd and dir still exists.
					local = false
					if topOut, _, topErr := s.git.Run(ctx, filepath.Dir(canonFP), s.git.readTimeout, "rev-parse", "--show-toplevel"); topErr == nil {
						srcRoot := canonicalPathBestEffort(strings.TrimSpace(string(topOut)))
						if srcRoot != "" {
							if r, rErr := filepath.Rel(srcRoot, canonFP); rErr == nil && r != ".." && !strings.HasPrefix(r, ".."+string(filepath.Separator)) {
								relPath = filepath.ToSlash(r)
								local = srcRoot == canonRepo
								if !local {
									root = srcRoot
								}
							}
						}
					}
				}
			} else {
				if relPath == ".." || strings.HasPrefix(relPath, "../") {
					continue
				}
				if eventRoot != "" && eventRoot != canonRepo {
					root = eventRoot
					local = false
				}
			}
			kind := f.Kind
			if kind != "create" && kind != "delete" && kind != "rename" {
				kind = "update"
			}
			key := root + "\n" + relPath
			prev, exists := byKey[key]
			if !exists {
				order = append(order, key)
			}

			var matchingChunk string
			if len(chunks) == len(p.Files) && idx < len(chunks) {
				matchingChunk = chunks[idx]
			} else {
				for _, ch := range chunks {
					if eventPathsMatch(eventDiffPath(ch), f.Path) || eventPathsMatch(eventDiffPath(ch), relPath) {
						matchingChunk = ch
						break
					}
				}
			}
			diffStr := prev.Diff
			if strings.TrimSpace(matchingChunk) != "" {
				diffStr = rebaseUnifiedDiff(matchingChunk, relPath)
			}
			added := prev.Added
			if f.Added != nil {
				added = *f.Added
			}
			removed := prev.Removed
			if f.Removed != nil {
				removed = *f.Removed
			}

			byKey[key] = lastTurnFileRecord{
				ChangedFile: ChangedFile{
					Path:     relPath,
					Kind:     kind,
					Staged:   false,
					Added:    added,
					Removed:  removed,
					Root:     root,
					External: !local,
				},
				Diff:  diffStr,
				Root:  root,
				Local: local,
			}
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]lastTurnFileRecord, 0, len(order))
	for _, k := range order {
		out = append(out, byKey[k])
	}
	return out, nil
}

var (
	diffGitStartRe = regexp.MustCompile(`(?m)^diff --git .*$`)
	diffPlusRe     = regexp.MustCompile(`(?m)^\+\+\+\s+(?:b/)?(.+)$`)
	diffMinusRe    = regexp.MustCompile(`(?m)^---\s+(?:a/)?(.+)$`)
	diffRebaseGit  = regexp.MustCompile(`(?m)^diff --git .*$`)
	diffRebaseOld  = regexp.MustCompile(`(?m)^---\s+(.+)$`)
	diffRebaseNew  = regexp.MustCompile(`(?m)^\+\+\+\s+(.+)$`)
)

// splitUnifiedDiff ports packages/host/src/web/routes/working-trees.ts:283-289 verbatim (R2-12).
func splitUnifiedDiff(text string) []string {
	matches := diffGitStartRe.FindAllStringIndex(text, -1)
	if len(matches) == 0 {
		if strings.TrimSpace(text) != "" {
			return []string{text}
		}
		return nil
	}
	out := make([]string, 0, len(matches))
	for i, loc := range matches {
		end := len(text)
		if i+1 < len(matches) {
			end = matches[i+1][0]
		}
		out = append(out, text[loc[0]:end])
	}
	return out
}

func cleanEventPath(p string) string {
	norm := strings.ReplaceAll(p, `\`, `/`)
	if !filepath.IsAbs(norm) && (strings.HasPrefix(norm, "a/") || strings.HasPrefix(norm, "b/")) {
		return norm[2:]
	}
	return norm
}

func eventDiffPath(diff string) string {
	if m := diffPlusRe.FindStringSubmatch(diff); len(m) == 2 {
		v := strings.TrimSpace(m[1])
		if v != "" && v != "/dev/null" {
			return cleanEventPath(v)
		}
	}
	if m := diffMinusRe.FindStringSubmatch(diff); len(m) == 2 {
		v := strings.TrimSpace(m[1])
		if v != "" && v != "/dev/null" {
			return cleanEventPath(v)
		}
	}
	return ""
}

func eventPathsMatch(left, right string) bool {
	a := cleanEventPath(left)
	b := cleanEventPath(right)
	if a == "" || b == "" {
		return false
	}
	return a == b || strings.HasSuffix(a, "/"+b) || strings.HasSuffix(b, "/"+a)
}

func rebaseUnifiedDiff(diff, path string) string {
	out := diff
	if loc := diffRebaseGit.FindStringIndex(out); loc != nil {
		out = out[:loc[0]] + "diff --git a/" + path + " b/" + path + out[loc[1]:]
	}
	if loc := diffRebaseOld.FindStringSubmatchIndex(out); loc != nil {
		target := strings.TrimSpace(out[loc[2]:loc[3]])
		if target != "/dev/null" {
			out = out[:loc[0]] + "--- a/" + path + out[loc[1]:]
		}
	}
	if loc := diffRebaseNew.FindStringSubmatchIndex(out); loc != nil {
		target := strings.TrimSpace(out[loc[2]:loc[3]])
		if target != "/dev/null" {
			out = out[:loc[0]] + "+++ b/" + path + out[loc[1]:]
		}
	}
	return out
}

// WorkspaceTrees returns main workspace tree, session worktrees, and external git worktrees
// matching GET /api/workspaces/:id/trees in workspace-git.ts.
func (s *Service) WorkspaceTrees(ctx context.Context, workspaceID string) ([]WorkspaceTreeOut, error) {
	wsObj, err := s.GetWorkspace(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	sessions, err := s.store.Sessions().List(ctx, storage.SessionArchiveActive)
	if err != nil {
		return nil, err
	}

	type candidate struct {
		id         string
		kind       string
		label      string
		path       string
		branchHint *string
		session    *SessionLinkRef
	}
	candidates := []candidate{{
		id:    "ws:" + wsObj.ID,
		kind:  "main",
		label: wsObj.Name,
		path:  wsObj.Path,
	}}
	known := map[string]bool{canonicalPathBestEffort(wsObj.Path): true}

	for _, sess := range sessions {
		if sess.WorkspaceID == nil || *sess.WorkspaceID != wsObj.ID {
			continue
		}
		if sess.WorktreePath == nil || strings.TrimSpace(*sess.WorktreePath) == "" {
			continue
		}
		wtPath := *sess.WorktreePath
		canon := canonicalPathBestEffort(wtPath)
		known[canon] = true
		label := ""
		if sess.Name != nil {
			label = *sess.Name
		}
		if label == "" {
			short := sess.ID
			if len(short) > 6 {
				short = short[:6]
			}
			label = "session " + short
		}
		candidates = append(candidates, candidate{
			id:         "wt:" + sess.ID,
			kind:       "worktree",
			label:      label,
			path:       wtPath,
			branchHint: sess.WorktreeBranch,
			session:    &SessionLinkRef{ID: sess.ID, Name: sess.Name},
		})
	}

	if wts, err := s.git.Worktrees(ctx, wsObj.Path); err == nil {
		for _, wt := range wts {
			canon := canonicalPathBestEffort(wt.Path)
			if known[canon] {
				continue
			}
			known[canon] = true
			candidates = append(candidates, candidate{
				id:         FormatExtTreeID(wsObj.ID, canon),
				kind:       "worktree",
				label:      filepath.Base(canon),
				path:       canon,
				branchHint: wt.Branch,
			})
		}
	}

	out := make([]WorkspaceTreeOut, 0, len(candidates))
	for _, c := range candidates {
		st, stErr := s.git.Status(ctx, c.path)
		branch := c.branchHint
		isDirty := false
		modCount := 0
		if stErr == nil {
			isDirty = st.IsDirty
			modCount = len(st.Entries)
			if branch == nil && st.BranchHead != "" && st.BranchHead != "(detached)" {
				b := st.BranchHead
				branch = &b
			}
		}
		claudeInfo, _ := ReadClaudeMD(c.path)
		claudeInfo.Content = ""
		out = append(out, WorkspaceTreeOut{
			ID:            c.id,
			Kind:          c.kind,
			Label:         c.label,
			Path:          c.path,
			Branch:        branch,
			IsDirty:       isDirty,
			ModifiedCount: modCount,
			ClaudeMD:      claudeInfo,
			Session:       c.session,
		})
	}
	return out, nil
}

// AllWorkingTrees returns the canonical WorkingTreeListItem[] matching GET /api/working_trees in working-trees.ts (P1-08).
func (s *Service) AllWorkingTrees(ctx context.Context, includeArchived bool) ([]WorkingTreeListItem, error) {
	workspaces, err := s.ListWorkspaces(ctx)
	if err != nil {
		return nil, err
	}
	filter := storage.SessionArchiveActive
	if includeArchived {
		filter = storage.SessionArchiveAll
	}
	sessions, err := s.store.Sessions().List(ctx, filter)
	if err != nil {
		return nil, err
	}

	wsByID := make(map[string]storage.Workspace, len(workspaces))
	branchByPath := map[string]*string{}
	wtsByWs := map[string][]WorktreeInfo{}
	for _, w := range workspaces {
		wsByID[w.ID] = w
		if wts, err := s.git.Worktrees(ctx, w.Path); err == nil {
			wtsByWs[w.ID] = wts
			for _, wt := range wts {
				canon := canonicalPathBestEffort(wt.Path)
				branchByPath[canon] = wt.Branch
			}
		}
	}

	out := []WorkingTreeListItem{}
	for _, w := range workspaces {
		canon := canonicalPathBestEffort(w.Path)
		out = append(out, WorkingTreeListItem{
			ID:            "ws:" + w.ID,
			Kind:          "workspace",
			Label:         w.Name,
			Path:          w.Path,
			Branch:        branchByPath[canon],
			WorkspaceID:   w.ID,
			WorkspaceName: w.Name,
			SessionID:     nil,
			SessionName:   nil,
		})
	}

	knownByWs := map[string]map[string]bool{}
	for _, w := range workspaces {
		knownByWs[w.ID] = map[string]bool{canonicalPathBestEffort(w.Path): true}
	}

	for _, sess := range sessions {
		if sess.WorktreePath == nil || strings.TrimSpace(*sess.WorktreePath) == "" {
			continue
		}
		wtPath := *sess.WorktreePath
		canon := canonicalPathBestEffort(wtPath)
		wsID := ""
		wsName := ""
		if sess.WorkspaceID != nil {
			wsID = *sess.WorkspaceID
			if w, ok := wsByID[wsID]; ok {
				wsName = w.Name
			}
			if knownByWs[wsID] != nil {
				knownByWs[wsID][canon] = true
			}
		}
		label := ""
		if sess.Name != nil {
			label = *sess.Name
		}
		if label == "" {
			short := sess.ID
			if len(short) > 6 {
				short = short[:6]
			}
			label = "session " + short
		}
		branch := sess.WorktreeBranch
		if branch == nil {
			branch = branchByPath[canon]
		}
		sid := sess.ID
		out = append(out, WorkingTreeListItem{
			ID:            "wt:" + sess.ID,
			Kind:          "worktree",
			Label:         label,
			Path:          wtPath,
			Branch:        branch,
			WorkspaceID:   wsID,
			WorkspaceName: wsName,
			SessionID:     &sid,
			SessionName:   sess.Name,
		})
	}

	for _, w := range workspaces {
		known := knownByWs[w.ID]
		for _, wt := range wtsByWs[w.ID] {
			canon := canonicalPathBestEffort(wt.Path)
			if known[canon] {
				continue
			}
			known[canon] = true
			out = append(out, WorkingTreeListItem{
				ID:            FormatExtTreeID(w.ID, canon),
				Kind:          "worktree",
				Label:         filepath.Base(canon),
				Path:          canon,
				Branch:        wt.Branch,
				WorkspaceID:   w.ID,
				WorkspaceName: w.Name,
				SessionID:     nil,
				SessionName:   nil,
			})
		}
	}
	return out, nil
}

// WorkspaceBranches returns local branches enriched with session links.
func (s *Service) WorkspaceBranches(ctx context.Context, workspaceID string) ([]LocalBranchView, error) {
	wsObj, err := s.GetWorkspace(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	branches, err := s.git.Branches(ctx, wsObj.Path)
	if err != nil {
		return nil, err
	}
	sessions, _ := s.store.Sessions().List(ctx, storage.SessionArchiveActive)
	byBranch := map[string]*SessionLinkRef{}
	for _, sess := range sessions {
		if sess.WorkspaceID != nil && *sess.WorkspaceID == workspaceID &&
			sess.WorktreeBranch != nil && *sess.WorktreeBranch != "" {
			byBranch[*sess.WorktreeBranch] = &SessionLinkRef{ID: sess.ID, Name: sess.Name}
		}
	}
	out := make([]LocalBranchView, 0, len(branches))
	for _, b := range branches {
		out = append(out, LocalBranchView{
			BranchInfo: b,
			Session:    byBranch[b.Name],
		})
	}
	return out, nil
}

// FileMeta inspects file stat metadata and git status for a single path inside repoPath.
func (s *Service) FileMeta(ctx context.Context, repoPath, relPath string) (FileMeta, error) {
	root, _, err := openCanonicalRoot(repoPath)
	if err != nil {
		return FileMeta{}, err
	}
	defer root.Close()

	cleaned, err := cleanRelativePath(relPath)
	if err != nil {
		return FileMeta{}, err
	}
	cleanSlash := filepath.ToSlash(cleaned)
	meta := FileMeta{Path: cleanSlash}
	info, err := root.Stat(cleaned)
	if errors.Is(err, os.ErrNotExist) {
		return meta, nil
	}
	if err != nil {
		return FileMeta{}, mapRootErr(err)
	}
	meta.Exists = true
	meta.IsDir = info.IsDir()
	meta.Size = info.Size()
	meta.MtimeMs = info.ModTime().UnixMilli()
	if info.Mode().IsRegular() {
		if f, err := root.Open(cleaned); err == nil {
			buf := make([]byte, 8192)
			n, _ := f.Read(buf)
			_ = f.Close()
			meta.IsBinary = IsLikelyBinary(buf[:n])
		}
	}
	if st, err := s.git.Status(ctx, repoPath); err == nil {
		for _, entry := range st.Entries {
			if entry.Path == cleanSlash {
				meta.GitStatus = entry.Status
				meta.Uncommitted = true
				break
			}
		}
	}
	return meta, nil
}

func (s *Service) notifyGitUpdated(workspaceID, reason string) {
	if workspaceID == "" {
		return
	}
	payload := map[string]any{
		"type":         "workspace:git-updated",
		"workspace_id": workspaceID,
		"reason":       reason,
	}
	if s.bus != nil {
		s.bus.Publish(bus.Event{
			Topic:   "workspace:git-updated",
			Payload: payload,
		})
	}
	if s.wsHub != nil {
		s.wsHub.Broadcast(ws.OutboundMessage{
			Type:    "workspace:git-updated",
			Payload: payload,
		})
	}
}

func (s *Service) resolveWorkspaceRoot(ctx context.Context) string {
	if s.store != nil {
		if cfg, err := s.store.Settings().Load(ctx); err == nil && strings.TrimSpace(cfg.WorkspaceRoot) != "" {
			return filepath.Clean(expandHomePath(cfg.WorkspaceRoot))
		}
	}
	if strings.TrimSpace(s.defaultRoot) != "" {
		return filepath.Clean(expandHomePath(s.defaultRoot))
	}
	return filepath.Clean(expandHomePath("~/Coding"))
}

func (s *Service) reservePath(canonPath string) bool {
	s.initMu.Lock()
	defer s.initMu.Unlock()
	if s.inFlightPath[canonPath] {
		return false
	}
	s.inFlightPath[canonPath] = true
	return true
}

func (s *Service) releasePath(canonPath string) {
	s.initMu.Lock()
	defer s.initMu.Unlock()
	delete(s.inFlightPath, canonPath)
}

func expandHomePath(p string) string {
	if p == "~" || strings.HasPrefix(p, "~/") {
		if home, err := os.UserHomeDir(); err == nil {
			if p == "~" {
				return home
			}
			return filepath.Join(home, p[2:])
		}
	}
	return p
}

func canonicalPathBestEffort(p string) string {
	if resolved, err := evalSymlinksWithMissingTail(p); err == nil {
		return filepath.Clean(resolved)
	}
	return filepath.Clean(p)
}

func deriveRepoName(remoteURL string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(remoteURL), `/\`)
	parts := strings.FieldsFunc(trimmed, func(r rune) bool {
		return r == '/' || r == '\\' || r == ':'
	})
	if len(parts) == 0 {
		return ""
	}
	tail := parts[len(parts)-1]
	tail = strings.TrimSuffix(tail, ".git")
	var b strings.Builder
	for _, r := range tail {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '.' || r == '_' || r == '-' {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
	}
	return b.String()
}
