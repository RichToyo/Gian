package workspace

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
)

const (
	defaultGitReadTimeout     = 15 * time.Second
	defaultGitMutationTimeout = 30 * time.Second
	defaultGitMaxConcurrency  = 8
	defaultGitMaxQueueDepth   = 64
	defaultGitMaxOutputBytes  = 8 * 1024 * 1024 // 8 MiB stdout/stderr cap (P1-10)
	emptyTreeSHA              = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
)

var (
	strictCommitSHARe = regexp.MustCompile(`^[0-9a-fA-F]{7,40}$`)
	safeBaseRefRe     = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$`)
)

// limitedBuffer captures at most limit bytes and records overflow without unbounded RAM growth.
type limitedBuffer struct {
	buf      bytes.Buffer
	limit    int
	exceeded bool
}

func (l *limitedBuffer) Write(p []byte) (int, error) {
	if l.limit <= 0 {
		return l.buf.Write(p)
	}
	rem := l.limit - l.buf.Len()
	if rem > 0 {
		if len(p) <= rem {
			_, _ = l.buf.Write(p)
		} else {
			_, _ = l.buf.Write(p[:rem])
			l.exceeded = true
		}
	} else if len(p) > 0 {
		l.exceeded = true
	}
	return len(p), nil
}

// GitRunner executes all git subprocesses asynchronously via exec.CommandContext
// with bounded timeouts, process-group termination, bounded output caps, sanitized
// child environment, concurrency limits, and git-common-dir mutation locks.
type GitRunner struct {
	sem             chan struct{}
	queue           chan struct{}
	readTimeout     time.Duration
	mutationTimeout time.Duration
	maxOutputBytes  int

	lockMu    sync.Mutex
	repoLocks map[string]*sync.Mutex
}

// NewGitRunner creates a GitRunner with bounded concurrency, output limits, and timeouts.
func NewGitRunner(maxConcurrency int) *GitRunner {
	if maxConcurrency <= 0 {
		maxConcurrency = defaultGitMaxConcurrency
	}
	return &GitRunner{
		sem:             make(chan struct{}, maxConcurrency),
		queue:           make(chan struct{}, maxConcurrency+defaultGitMaxQueueDepth),
		readTimeout:     defaultGitReadTimeout,
		mutationTimeout: defaultGitMutationTimeout,
		maxOutputBytes:  defaultGitMaxOutputBytes,
		repoLocks:       make(map[string]*sync.Mutex),
	}
}

// resolveRepoLockKey resolves the shared git common-dir so linked worktrees serialize
// mutations against the same repository metadata (P1-10).
func (g *GitRunner) resolveRepoLockKey(ctx context.Context, repoPath string) string {
	out, _, err := g.runRaw(ctx, repoPath, 3*time.Second, []int{0}, "rev-parse", "--git-common-dir")
	if err == nil {
		common := strings.TrimSpace(string(out))
		if common != "" {
			if !filepath.IsAbs(common) {
				common = filepath.Join(repoPath, common)
			}
			if resolved, rErr := filepath.EvalSymlinks(common); rErr == nil {
				return filepath.Clean(resolved)
			}
			return filepath.Clean(common)
		}
	}
	if resolved, err := filepath.EvalSymlinks(repoPath); err == nil {
		return filepath.Clean(resolved)
	}
	return filepath.Clean(repoPath)
}

func (g *GitRunner) repoMutex(ctx context.Context, repoPath string) *sync.Mutex {
	key := g.resolveRepoLockKey(ctx, repoPath)
	g.lockMu.Lock()
	defer g.lockMu.Unlock()
	m, ok := g.repoLocks[key]
	if !ok {
		m = &sync.Mutex{}
		g.repoLocks[key] = m
	}
	return m
}

func (g *GitRunner) withRepoLock(ctx context.Context, repoPath string, fn func() error) error {
	m := g.repoMutex(ctx, repoPath)
	if !m.TryLock() {
		return ErrRepoLocked
	}
	defer m.Unlock()
	return fn()
}

// Run executes a git command with sanitized env, process-group isolation, bounded output,
// bounded timeout, and concurrency limiting.
func (g *GitRunner) Run(ctx context.Context, cwd string, timeout time.Duration, args ...string) ([]byte, []byte, error) {
	return g.runRaw(ctx, cwd, timeout, []int{0}, args...)
}

func (g *GitRunner) runRaw(ctx context.Context, cwd string, timeout time.Duration, okCodes []int, args ...string) ([]byte, []byte, error) {
	if timeout <= 0 {
		timeout = g.readTimeout
	}
	select {
	case g.queue <- struct{}{}:
		defer func() { <-g.queue }()
	default:
		return nil, nil, ErrGitQueueFull
	}

	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	select {
	case g.sem <- struct{}{}:
		defer func() { <-g.sem }()
	case <-runCtx.Done():
		if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
			return nil, nil, ErrGitTimeout
		}
		return nil, nil, runCtx.Err()
	}

	cmd := exec.CommandContext(runCtx, "git", args...)
	if cwd != "" {
		cmd.Dir = cwd
	}
	env := config.SanitizeChildEnv(os.Environ())
	env = append(env, "GIT_TERMINAL_PROMPT=0", "LC_ALL=C")
	cmd.Env = env
	// Isolate child into its own process group so timeout/cancel terminates descendant processes too.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		if cmd.Process != nil && cmd.Process.Pid > 0 {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		}
		return nil
	}
	cmd.WaitDelay = 500 * time.Millisecond

	maxOut := g.maxOutputBytes
	if maxOut <= 0 {
		maxOut = defaultGitMaxOutputBytes
	}
	stdout := &limitedBuffer{limit: maxOut}
	stderr := &limitedBuffer{limit: 256 * 1024}
	cmd.Stdout = stdout
	cmd.Stderr = stderr

	err := cmd.Run()
	if stdout.exceeded {
		return nil, nil, ErrGitOutputLimit
	}
	if err != nil {
		if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
			return nil, nil, ErrGitTimeout
		}
		if errors.Is(runCtx.Err(), context.Canceled) {
			return nil, nil, runCtx.Err()
		}
		exitCode := -1
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
			for _, okCode := range okCodes {
				if exitCode == okCode {
					return stdout.buf.Bytes(), stderr.buf.Bytes(), nil
				}
			}
		}
		stderrStr := strings.TrimSpace(stderr.buf.String())
		if strings.Contains(strings.ToLower(stderrStr), "not a git repository") {
			return nil, nil, ErrNotGitRepo
		}
		subcmd := "command"
		for _, a := range args {
			if !strings.HasPrefix(a, "-") {
				subcmd = a
				break
			}
		}
		return stdout.buf.Bytes(), stderr.buf.Bytes(), &GitCommandError{
			Subcommand: subcmd,
			ExitCode:   exitCode,
			SafeReason: sanitizeGitMessage(stderrStr),
			Err:        err,
		}
	}
	return stdout.buf.Bytes(), stderr.buf.Bytes(), nil
}

// StatusEntry represents a single changed/untracked/unmerged file parsed from
// `git status --porcelain=v2 -z`.
type StatusEntry struct {
	Path         string `json:"path"`
	OriginalPath string `json:"original_path,omitempty"`
	IndexStatus  string `json:"index_status"`
	WorktreeStat string `json:"worktree_status"`
	Status       string `json:"status"` // "staged" | "modified" | "untracked" | "deleted" | "renamed" | "unmerged"
	Staged       bool   `json:"staged"`
	Unstaged     bool   `json:"unstaged"`
	Untracked    bool   `json:"untracked"`
	Unmerged     bool   `json:"unmerged"`
}

// RepoStatus is the structured output of `git status --porcelain=v2 -z --branch`.
type RepoStatus struct {
	BranchOID  string        `json:"branch_oid,omitempty"`
	BranchHead string        `json:"branch_head,omitempty"`
	Upstream   string        `json:"upstream,omitempty"`
	Ahead      int           `json:"ahead"`
	Behind     int           `json:"behind"`
	IsDirty    bool          `json:"is_dirty"`
	Entries    []StatusEntry `json:"entries"`
}

// ChangedFile matches packages/host/src/web/routes/working-trees.ts ChangedFile verbatim.
type ChangedFile struct {
	Path     string `json:"path"`
	Kind     string `json:"kind"` // "create" | "update" | "delete" | "rename"
	Staged   bool   `json:"staged"`
	Added    int    `json:"added"`
	Removed  int    `json:"removed"`
	Root     string `json:"root,omitempty"`
	External bool   `json:"external,omitempty"`
}

// Status parses `git status --porcelain=v2 -z --branch`.
func (g *GitRunner) Status(ctx context.Context, repoPath string) (RepoStatus, error) {
	stdout, _, err := g.Run(ctx, repoPath, g.readTimeout, "status", "--porcelain=v2", "-z", "--branch")
	if err != nil {
		return RepoStatus{}, err
	}
	return ParsePorcelainV2Z(stdout), nil
}

// ParsePorcelainV2Z parses NUL-delimited `git status --porcelain=v2 -z --branch` output.
func ParsePorcelainV2Z(raw []byte) RepoStatus {
	res := RepoStatus{Entries: []StatusEntry{}}
	if len(raw) == 0 {
		return res
	}
	records := bytes.Split(raw, []byte{0})
	for i := 0; i < len(records); i++ {
		rec := string(records[i])
		if rec == "" {
			continue
		}
		switch {
		case strings.HasPrefix(rec, "# branch.oid "):
			res.BranchOID = strings.TrimPrefix(rec, "# branch.oid ")
		case strings.HasPrefix(rec, "# branch.head "):
			res.BranchHead = strings.TrimPrefix(rec, "# branch.head ")
		case strings.HasPrefix(rec, "# branch.upstream "):
			res.Upstream = strings.TrimPrefix(rec, "# branch.upstream ")
		case strings.HasPrefix(rec, "# branch.ab "):
			parts := strings.Fields(strings.TrimPrefix(rec, "# branch.ab "))
			if len(parts) == 2 {
				res.Ahead, _ = strconv.Atoi(strings.TrimPrefix(parts[0], "+"))
				behind, _ := strconv.Atoi(strings.TrimPrefix(parts[1], "-"))
				res.Behind = behind
			}
		case strings.HasPrefix(rec, "1 "):
			fields := strings.SplitN(rec, " ", 9)
			if len(fields) == 9 && len(fields[1]) == 2 {
				xy := fields[1]
				res.Entries = append(res.Entries, buildStatusEntry(fields[8], "", xy[0], xy[1], false))
			}
		case strings.HasPrefix(rec, "2 "):
			fields := strings.SplitN(rec, " ", 10)
			if len(fields) == 10 && len(fields[1]) == 2 {
				xy := fields[1]
				origPath := ""
				if i+1 < len(records) {
					i++
					origPath = string(records[i])
				}
				entry := buildStatusEntry(fields[9], origPath, xy[0], xy[1], false)
				entry.Status = "renamed"
				res.Entries = append(res.Entries, entry)
			}
		case strings.HasPrefix(rec, "u "):
			fields := strings.SplitN(rec, " ", 11)
			if len(fields) == 11 && len(fields[1]) == 2 {
				xy := fields[1]
				res.Entries = append(res.Entries, buildStatusEntry(fields[10], "", xy[0], xy[1], true))
			}
		case strings.HasPrefix(rec, "? "):
			p := strings.TrimPrefix(rec, "? ")
			res.Entries = append(res.Entries, StatusEntry{
				Path:         p,
				IndexStatus:  "?",
				WorktreeStat: "?",
				Status:       "untracked",
				Untracked:    true,
				Unstaged:     true,
			})
		}
	}
	res.IsDirty = len(res.Entries) > 0
	return res
}

func buildStatusEntry(path, origPath string, x, y byte, unmerged bool) StatusEntry {
	staged := x != '.' && x != '?'
	unstaged := y != '.' && y != '?'
	status := "modified"
	switch {
	case unmerged:
		status = "unmerged"
	case x == 'D' || y == 'D':
		status = "deleted"
	case x == 'R' || y == 'R':
		status = "renamed"
	case staged && !unstaged:
		status = "staged"
	}
	return StatusEntry{
		Path:         path,
		OriginalPath: origPath,
		IndexStatus:  string(x),
		WorktreeStat: string(y),
		Status:       status,
		Staged:       staged,
		Unstaged:     unstaged,
		Unmerged:     unmerged,
	}
}

// ChangedFiles returns TS-aligned ChangedFile[] for scopes: all | unstaged | staged | commit | branch.
func (g *GitRunner) ChangedFiles(ctx context.Context, repoPath, scope, baseRef, commitSHA string) ([]ChangedFile, error) {
	switch scope {
	case "unstaged", "staged", "commit", "branch":
	default:
		scope = "all"
	}

	if scope == "commit" || scope == "branch" {
		var diffRange []string
		if scope == "commit" {
			ref := "HEAD"
			if commitSHA != "" && IsValidCommitSHA(commitSHA) {
				ref = commitSHA
			}
			parent := g.commitParentOrEmptyTree(ctx, repoPath, ref)
			diffRange = []string{parent, ref}
		} else {
			base := g.resolveBranchBase(ctx, repoPath, baseRef)
			diffRange = []string{base}
		}

		args := append([]string{"diff", "--name-status", "-z"}, diffRange...)
		raw, _, err := g.Run(ctx, repoPath, g.readTimeout, args...)
		if err != nil {
			return []ChangedFile{}, nil
		}
		out := parseNameStatusZ(raw)
		if scope == "branch" {
			if st, err := g.Status(ctx, repoPath); err == nil {
				seen := map[string]bool{}
				for _, f := range out {
					seen[f.Path] = true
				}
				for _, e := range st.Entries {
					if e.Untracked && !seen[e.Path] {
						out = append(out, ChangedFile{Path: e.Path, Kind: "create", Staged: false})
					}
				}
			}
		}
		g.fillNumstat(ctx, repoPath, out, append([]string{"diff", "--numstat"}, diffRange...))
		return out, nil
	}

	st, err := g.Status(ctx, repoPath)
	if err != nil {
		if errors.Is(err, ErrNotGitRepo) {
			return []ChangedFile{}, nil
		}
		return nil, err
	}

	out := make([]ChangedFile, 0, len(st.Entries))
	for _, e := range st.Entries {
		if scope == "staged" && !e.Staged {
			continue
		}
		if scope == "unstaged" && !e.Unstaged {
			continue
		}
		kind := "update"
		code := e.IndexStatus
		if scope == "unstaged" {
			if e.Untracked {
				code = "?"
			} else {
				code = e.WorktreeStat
			}
		} else if scope == "all" && (code == "." || code == " ") {
			code = e.WorktreeStat
		}
		switch {
		case e.Status == "renamed" || code == "R" || code == "C":
			kind = "rename"
		case code == "A" || code == "?" || e.Untracked:
			kind = "create"
		case code == "D":
			kind = "delete"
		}
		stagedFlag := e.Staged
		if scope == "staged" {
			stagedFlag = true
		} else if scope == "unstaged" {
			stagedFlag = false
		}
		out = append(out, ChangedFile{
			Path:   e.Path,
			Kind:   kind,
			Staged: stagedFlag,
		})
	}

	numstatArgs := []string{"diff", "--numstat", "HEAD"}
	if scope == "staged" {
		numstatArgs = []string{"diff", "--numstat", "--cached"}
	} else if scope == "unstaged" {
		numstatArgs = []string{"diff", "--numstat"}
	} else if !g.hasHeadCommit(ctx, repoPath) {
		numstatArgs = []string{"diff", "--numstat"}
	}
	g.fillNumstat(ctx, repoPath, out, numstatArgs)
	return out, nil
}

func parseNameStatusZ(raw []byte) []ChangedFile {
	recs := bytes.Split(raw, []byte{0})
	out := []ChangedFile{}
	for i := 0; i < len(recs); i++ {
		st := string(recs[i])
		if st == "" {
			continue
		}
		s0 := st[0]
		var path, kind string
		if s0 == 'R' || s0 == 'C' {
			if i+2 < len(recs) {
				path = string(recs[i+2])
				i += 2
			} else if i+1 < len(recs) {
				path = string(recs[i+1])
				i++
			}
			kind = "rename"
		} else {
			if i+1 < len(recs) {
				path = string(recs[i+1])
				i++
			}
			switch s0 {
			case 'A':
				kind = "create"
			case 'D':
				kind = "delete"
			default:
				kind = "update"
			}
		}
		if path != "" {
			out = append(out, ChangedFile{Path: path, Kind: kind, Staged: false})
		}
	}
	return out
}

func (g *GitRunner) fillNumstat(ctx context.Context, repoPath string, files []ChangedFile, args []string) {
	if len(files) == 0 {
		return
	}
	out, _, err := g.Run(ctx, repoPath, g.readTimeout, args...)
	if err != nil {
		return
	}
	stats := map[string][2]int{}
	for _, line := range strings.Split(string(out), "\n") {
		parts := strings.Split(line, "\t")
		if len(parts) < 3 {
			continue
		}
		add, _ := strconv.Atoi(parts[0])
		rem, _ := strconv.Atoi(parts[1])
		stats[parts[len(parts)-1]] = [2]int{add, rem}
	}
	for i := range files {
		if pair, ok := stats[files[i].Path]; ok {
			files[i].Added = pair[0]
			files[i].Removed = pair[1]
		}
	}
}

func (g *GitRunner) commitParentOrEmptyTree(ctx context.Context, repoPath, ref string) string {
	if _, _, err := g.Run(ctx, repoPath, g.readTimeout, "rev-parse", "--verify", "-q", ref+"~1"); err == nil {
		return ref + "~1"
	}
	return emptyTreeSHA
}

func (g *GitRunner) resolveBranchBase(ctx context.Context, repoPath, overrideRef string) string {
	base := ""
	if overrideRef != "" && safeBaseRefRe.MatchString(overrideRef) && !strings.Contains(overrideRef, "..") {
		base = overrideRef
	}
	if base == "" {
		base = g.detectDefaultBranch(ctx, repoPath)
	}
	if base == "" {
		return "HEAD"
	}
	out, _, err := g.Run(ctx, repoPath, g.readTimeout, "merge-base", base, "HEAD")
	if err != nil {
		return "HEAD"
	}
	if mb := strings.TrimSpace(string(out)); mb != "" {
		return mb
	}
	return "HEAD"
}

func (g *GitRunner) detectDefaultBranch(ctx context.Context, repoPath string) string {
	if out, _, err := g.Run(ctx, repoPath, g.readTimeout, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"); err == nil {
		if s := strings.TrimSpace(string(out)); s != "" {
			return s
		}
	}
	for _, cand := range []string{"origin/main", "origin/master", "main", "master"} {
		if _, _, err := g.Run(ctx, repoPath, g.readTimeout, "rev-parse", "--verify", "-q", cand); err == nil {
			return cand
		}
	}
	return ""
}

// DiffOptions configures a git diff query.
type DiffOptions struct {
	Path    string
	Staged  bool
	Scope   string // "all" | "unstaged" | "staged" | "commit" | "branch"
	Base    string
	SHA     string
	Context int
}

// Diff returns unified diff text for a repository or single file using --literal-pathspecs.
func (g *GitRunner) Diff(ctx context.Context, repoPath string, opts DiffOptions) (string, error) {
	scope := opts.Scope
	if opts.Staged {
		scope = "staged"
	}
	args := []string{"--literal-pathspecs", "diff"}
	if opts.Context > 0 {
		args = append(args, fmt.Sprintf("-U%d", opts.Context))
	}
	switch scope {
	case "staged":
		args = append(args, "--cached")
	case "commit":
		ref := "HEAD"
		if opts.SHA != "" {
			if !IsValidCommitSHA(opts.SHA) {
				return "", fmt.Errorf("%w: invalid commit sha", ErrInvalid)
			}
			ref = opts.SHA
		}
		args = append(args, g.commitParentOrEmptyTree(ctx, repoPath, ref), ref)
	case "branch":
		args = append(args, g.resolveBranchBase(ctx, repoPath, opts.Base))
	case "unstaged":
		// plain git diff (worktree vs index)
	default:
		// R2-12: Default/all scope MUST include BOTH staged and unstaged changes (git diff HEAD)!
		if strings.TrimSpace(opts.Base) != "" {
			if err := validateGitRefArg(opts.Base); err != nil {
				return "", err
			}
			args = append(args, opts.Base)
		} else if g.hasHeadCommit(ctx, repoPath) {
			args = append(args, "HEAD")
		} else {
			// Unborn HEAD: staged changes live in index vs empty tree.
			args = append(args, "--cached")
		}
	}

	var cleanPath string
	if strings.TrimSpace(opts.Path) != "" {
		if _, err := ResolveWithin(repoPath, opts.Path); err != nil {
			return "", err
		}
		var err error
		cleanPath, err = cleanRelativePath(opts.Path)
		if err != nil {
			return "", err
		}
		cleanPath = filepath.ToSlash(cleanPath)
		args = append(args, "--", cleanPath)
	}
	stdout, _, err := g.Run(ctx, repoPath, g.readTimeout, args...)
	if err != nil {
		return "", err
	}
	if len(stdout) > 0 || cleanPath == "" || scope == "staged" || scope == "commit" {
		return string(stdout), nil
	}

	// Untracked file fallback: synthesize new-file diff via --no-index.
	if _, _, trackErr := g.Run(ctx, repoPath, g.readTimeout, "--literal-pathspecs", "ls-files", "--error-unmatch", "--", cleanPath); trackErr != nil {
		noIdxOut, _, noIdxErr := g.runRaw(ctx, repoPath, g.readTimeout, []int{0, 1},
			"--literal-pathspecs", "diff", "--no-index", "--", "/dev/null", cleanPath)
		if noIdxErr == nil {
			return string(noIdxOut), nil
		}
	}
	return "", nil
}

// BranchInfo represents a local git branch.
type BranchInfo struct {
	Name             string      `json:"name"`
	Current          bool        `json:"current"`
	Upstream         *string     `json:"upstream"`
	Ahead            int         `json:"ahead"`
	Behind           int         `json:"behind"`
	Gone             bool        `json:"gone"`
	LastCommit       *CommitStub `json:"lastCommit"`
	WorktreePath     *string     `json:"worktreePath"`
	IsWorktreeBranch bool        `json:"isWorktreeBranch"`
}

// WorkingTreeBranchesSummary matches GET /api/working_trees/:id/branches in working-trees.ts:916.
type WorkingTreeBranchesSummary struct {
	Head     string   `json:"head"`
	Base     *string  `json:"base"`
	Branches []string `json:"branches"`
}

// CommitStub is a compact commit summary attached to branch metadata.
type CommitStub struct {
	Hash    string `json:"hash"`
	Subject string `json:"subject"`
	Age     string `json:"age"`
}

// Branches returns local branches with tracking, ahead/behind, and worktree info.
func (g *GitRunner) Branches(ctx context.Context, repoPath string) ([]BranchInfo, error) {
	const sep = "\x1f"
	format := strings.Join([]string{
		"%(HEAD)",
		"%(refname:short)",
		"%(upstream:short)",
		"%(upstream:track)",
		"%(objectname:short)",
		"%(subject)",
		"%(committerdate:relative)",
		"%(worktreepath)",
	}, sep)
	stdout, _, err := g.Run(ctx, repoPath, g.readTimeout,
		"for-each-ref", "--sort=-committerdate", "--format="+format, "refs/heads")
	if err != nil {
		return nil, err
	}
	lines := strings.Split(strings.TrimRight(string(stdout), "\n"), "\n")
	out := make([]BranchInfo, 0, len(lines))
	for _, line := range lines {
		if strings.TrimSpace(line) == "" {
			continue
		}
		parts := strings.Split(line, sep)
		if len(parts) < 8 {
			continue
		}
		name := parts[1]
		var upstream *string
		if parts[2] != "" {
			u := parts[2]
			upstream = &u
		}
		ahead, behind, gone := parseTrackToken(parts[3])
		var wtPath *string
		if parts[7] != "" {
			p := parts[7]
			wtPath = &p
		}
		var stub *CommitStub
		if parts[4] != "" {
			stub = &CommitStub{Hash: parts[4], Subject: parts[5], Age: parts[6]}
		}
		out = append(out, BranchInfo{
			Name:             name,
			Current:          parts[0] == "*",
			Upstream:         upstream,
			Ahead:            ahead,
			Behind:           behind,
			Gone:             gone,
			LastCommit:       stub,
			WorktreePath:     wtPath,
			IsWorktreeBranch: strings.HasPrefix(name, "worktree/") || strings.HasPrefix(name, "gian/"),
		})
	}
	return out, nil
}

// WorkingTreeBranchSummary returns {head, base, branches} matching working-trees.ts:894-917.
func (g *GitRunner) WorkingTreeBranchSummary(ctx context.Context, repoPath string) (WorkingTreeBranchesSummary, error) {
	headOut, _, err := g.Run(ctx, repoPath, g.readTimeout, "rev-parse", "--abbrev-ref", "HEAD")
	if err != nil {
		return WorkingTreeBranchesSummary{}, err
	}
	head := strings.TrimSpace(string(headOut))
	if head == "" {
		head = "HEAD"
	}
	branchOut, _, err := g.Run(ctx, repoPath, g.readTimeout, "branch", "-a", "--format=%(refname:short)")
	if err != nil {
		return WorkingTreeBranchesSummary{}, err
	}
	seen := map[string]bool{}
	branches := []string{}
	for _, line := range strings.Split(string(branchOut), "\n") {
		b := strings.TrimSpace(line)
		if b == "" || strings.HasSuffix(b, "/HEAD") || seen[b] {
			continue
		}
		seen[b] = true
		branches = append(branches, b)
	}
	var basePtr *string
	if def := g.detectDefaultBranch(ctx, repoPath); def != "" {
		basePtr = &def
	}
	return WorkingTreeBranchesSummary{
		Head:     head,
		Base:     basePtr,
		Branches: branches,
	}, nil
}

func parseTrackToken(track string) (ahead, behind int, gone bool) {
	trimmed := strings.Trim(strings.TrimSpace(track), "[]")
	if trimmed == "" {
		return 0, 0, false
	}
	for _, seg := range strings.Split(trimmed, ",") {
		seg = strings.TrimSpace(seg)
		switch {
		case seg == "gone":
			gone = true
		case strings.HasPrefix(seg, "ahead "):
			ahead, _ = strconv.Atoi(strings.TrimPrefix(seg, "ahead "))
		case strings.HasPrefix(seg, "behind "):
			behind, _ = strconv.Atoi(strings.TrimPrefix(seg, "behind "))
		}
	}
	return ahead, behind, gone
}

// RemoteBranchInfo represents a remote-tracking git branch.
type RemoteBranchInfo struct {
	Name       string      `json:"name"`
	Remote     string      `json:"remote"`
	ShortName  string      `json:"short_name"`
	LastCommit *CommitStub `json:"lastCommit"`
}

// RemoteBranches lists remote-tracking branches (optionally fetching first).
func (g *GitRunner) RemoteBranches(ctx context.Context, repoPath string, refresh bool) ([]RemoteBranchInfo, error) {
	if refresh {
		if err := g.Fetch(ctx, repoPath); err != nil {
			return nil, err
		}
	}
	const sep = "\x1f"
	format := strings.Join([]string{
		"%(refname:short)",
		"%(objectname:short)",
		"%(subject)",
		"%(committerdate:relative)",
	}, sep)
	stdout, _, err := g.Run(ctx, repoPath, g.readTimeout,
		"for-each-ref", "--sort=-committerdate", "--format="+format, "refs/remotes")
	if err != nil {
		return nil, err
	}
	lines := strings.Split(strings.TrimRight(string(stdout), "\n"), "\n")
	out := make([]RemoteBranchInfo, 0, len(lines))
	for _, line := range lines {
		if strings.TrimSpace(line) == "" {
			continue
		}
		parts := strings.Split(line, sep)
		if len(parts) < 4 {
			continue
		}
		full := parts[0]
		if strings.HasSuffix(full, "/HEAD") {
			continue
		}
		remote, short, hasSlash := strings.Cut(full, "/")
		if !hasSlash {
			continue
		}
		out = append(out, RemoteBranchInfo{
			Name:      full,
			Remote:    remote,
			ShortName: short,
			LastCommit: &CommitStub{
				Hash:    parts[1],
				Subject: parts[2],
				Age:     parts[3],
			},
		})
	}
	return out, nil
}

// WorktreeInfo represents a git worktree parsed from `git worktree list --porcelain`.
type WorktreeInfo struct {
	Path     string  `json:"path"`
	Head     string  `json:"head"`
	Branch   *string `json:"branch"`
	Bare     bool    `json:"bare"`
	Detached bool    `json:"detached"`
	Locked   bool    `json:"locked"`
	Prunable bool    `json:"prunable"`
}

// Worktrees parses `git worktree list --porcelain`.
func (g *GitRunner) Worktrees(ctx context.Context, repoPath string) ([]WorktreeInfo, error) {
	stdout, _, err := g.Run(ctx, repoPath, g.readTimeout, "worktree", "list", "--porcelain")
	if err != nil {
		return nil, err
	}
	blocks := strings.Split(strings.TrimSpace(string(stdout)), "\n\n")
	out := make([]WorktreeInfo, 0, len(blocks))
	for _, block := range blocks {
		if strings.TrimSpace(block) == "" {
			continue
		}
		var wt WorktreeInfo
		for _, line := range strings.Split(block, "\n") {
			switch {
			case strings.HasPrefix(line, "worktree "):
				wt.Path = strings.TrimPrefix(line, "worktree ")
			case strings.HasPrefix(line, "HEAD "):
				wt.Head = strings.TrimPrefix(line, "HEAD ")
			case strings.HasPrefix(line, "branch "):
				b := strings.TrimPrefix(strings.TrimPrefix(line, "branch "), "refs/heads/")
				wt.Branch = &b
			case line == "bare":
				wt.Bare = true
			case line == "detached":
				wt.Detached = true
			case strings.HasPrefix(line, "locked"):
				wt.Locked = true
			case strings.HasPrefix(line, "prunable"):
				wt.Prunable = true
			}
		}
		if wt.Path != "" {
			out = append(out, wt)
		}
	}
	return out, nil
}

// LogOptions controls git commit log queries.
type LogOptions struct {
	Ref    string
	Limit  int
	Skip   int
	Path   string
	Query  string
	Author string
}

// CommitSummary represents a single commit entry from `git log`.
type CommitSummary struct {
	SHA        string   `json:"sha"`
	ShortSHA   string   `json:"short_sha"`
	Parents    []string `json:"parents"`
	Author     string   `json:"author"`
	Email      string   `json:"email"`
	AuthoredAt string   `json:"authored_at"`
	Subject    string   `json:"subject"`
	Body       string   `json:"body,omitempty"`
	Refs       []string `json:"refs,omitempty"`
}

// GitHistoryRef matches packages/web/src/api.ts GitHistoryRef verbatim (R2-12).
type GitHistoryRef struct {
	Kind      string `json:"kind"` // "local" | "remote" | "tag"
	Name      string `json:"name"`
	ShortName string `json:"shortName"`
	Target    string `json:"target"`
}

// GitHistoryAuthor matches packages/web/src/api.ts GitHistoryAuthor verbatim (R2-12).
type GitHistoryAuthor struct {
	Name  string `json:"name"`
	Email string `json:"email"`
}

// GitHistoryCommit matches packages/web/src/api.ts GitHistoryCommit verbatim (R2-12).
type GitHistoryCommit struct {
	SHA         string           `json:"sha"`
	Parents     []string         `json:"parents"`
	Author      GitHistoryAuthor `json:"author"`
	AuthoredAt  string           `json:"authoredAt"`
	CommittedAt string           `json:"committedAt"`
	Subject     string           `json:"subject"`
	BodyPreview string           `json:"bodyPreview"`
	Refs        []GitHistoryRef  `json:"refs"`
	IsMerge     bool             `json:"isMerge"`
	IsRoot      bool             `json:"isRoot"`
}

// HistoryPage matches packages/web/src/api.ts GitHistoryPage verbatim (R2-12).
type HistoryPage struct {
	Items            []GitHistoryCommit `json:"items"`
	NextCursor       *string            `json:"nextCursor"`
	Snapshot         *string            `json:"snapshot"`
	CurrentRef       *string            `json:"currentRef"`
	HeadSHA          *string            `json:"headSha"`
	SelectedRef      string             `json:"selectedRef"`
	AvailableRefs    []GitHistoryRef    `json:"availableRefs"`
	AvailableAuthors []GitHistoryAuthor `json:"availableAuthors"`
}

type historyCursorPayload struct {
	V         int    `json:"v"`
	Offset    int    `json:"offset"`
	Snapshot  string `json:"snapshot"`
	Signature string `json:"signature"`
}

func (g *GitRunner) listHistoryRefs(ctx context.Context, repoPath string) ([]GitHistoryRef, error) {
	const format = "%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(*objecttype)"
	out, _, err := g.Run(ctx, repoPath, g.readTimeout, "for-each-ref", "--format="+format, "refs/heads", "refs/remotes", "refs/tags")
	if err != nil {
		return nil, err
	}
	refs := []GitHistoryRef{}
	for _, line := range strings.Split(string(out), "\n") {
		if line == "" {
			continue
		}
		parts := strings.Split(line, "\x00")
		if len(parts) < 5 {
			continue
		}
		name, obj, objType, peeled, peeledType := parts[0], parts[1], parts[2], parts[3], parts[4]
		if name == "" || strings.HasSuffix(name, "/HEAD") {
			continue
		}
		target := ""
		if objType == "commit" {
			target = obj
		} else if peeledType == "commit" {
			target = peeled
		}
		if target == "" {
			continue
		}
		kind := "tag"
		shortName := strings.TrimPrefix(name, "refs/tags/")
		if strings.HasPrefix(name, "refs/heads/") {
			kind = "local"
			shortName = strings.TrimPrefix(name, "refs/heads/")
		} else if strings.HasPrefix(name, "refs/remotes/") {
			kind = "remote"
			shortName = strings.TrimPrefix(name, "refs/remotes/")
		}
		refs = append(refs, GitHistoryRef{
			Kind:      kind,
			Name:      name,
			ShortName: shortName,
			Target:    target,
		})
	}
	return refs, nil
}

func (g *GitRunner) listHistoryAuthors(ctx context.Context, repoPath, rev string) []GitHistoryAuthor {
	out, _, err := g.Run(ctx, repoPath, g.readTimeout, "shortlog", "-sne", rev)
	if err != nil {
		return []GitHistoryAuthor{}
	}
	seen := map[string]bool{}
	authors := []GitHistoryAuthor{}
	for _, line := range strings.Split(string(out), "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		lt := strings.LastIndexByte(trimmed, '<')
		gt := strings.LastIndexByte(trimmed, '>')
		if lt < 0 || gt <= lt {
			continue
		}
		email := strings.TrimSpace(trimmed[lt+1 : gt])
		if email == "" || seen[strings.ToLower(email)] {
			continue
		}
		prefix := strings.TrimSpace(trimmed[:lt])
		// Strip leading count column ("12\tAuthor Name" or "12 Author Name").
		fields := strings.Fields(prefix)
		if len(fields) < 2 {
			continue
		}
		name := strings.Join(fields[1:], " ")
		seen[strings.ToLower(email)] = true
		authors = append(authors, GitHistoryAuthor{Name: name, Email: email})
		if len(authors) >= 500 {
			break
		}
	}
	return authors
}

func (g *GitRunner) currentFullRef(ctx context.Context, repoPath string) *string {
	out, _, err := g.runRaw(ctx, repoPath, g.readTimeout, []int{0, 1}, "symbolic-ref", "-q", "HEAD")
	if err != nil {
		return nil
	}
	s := strings.TrimSpace(string(out))
	if s == "" {
		return nil
	}
	return &s
}

func (g *GitRunner) tryResolveCommitSHA(ctx context.Context, repoPath, rev string) *string {
	out, _, err := g.Run(ctx, repoPath, g.readTimeout, "rev-parse", "--verify", "--end-of-options", rev+"^{commit}")
	if err != nil {
		return nil
	}
	s := strings.TrimSpace(string(out))
	if s == "" {
		return nil
	}
	return &s
}

// RefsFingerprint computes a stable snapshot hash of current refs for history pagination.
func (g *GitRunner) RefsFingerprint(ctx context.Context, repoPath string) (string, error) {
	out, _, err := g.Run(ctx, repoPath, g.readTimeout, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/remotes", "refs/tags")
	if err != nil {
		return "", err
	}
	headOut, _, _ := g.Run(ctx, repoPath, g.readTimeout, "rev-parse", "--verify", "-q", "HEAD")
	h := sha256.Sum256(append(out, headOut...))
	return base64.RawURLEncoding.EncodeToString(h[:12]), nil
}

// History returns the exact packages/web/src/api.ts GitHistoryPage contract (items, nextCursor,
// snapshot, currentRef, headSha, selectedRef, availableRefs, availableAuthors, R2-12).
func (g *GitRunner) History(ctx context.Context, repoPath string, opts LogOptions, cursorToken string) (HistoryPage, error) {
	limit := opts.Limit
	if limit <= 0 {
		limit = 50
	}
	if limit > 100 {
		limit = 100
	}

	refs, err := g.listHistoryRefs(ctx, repoPath)
	if err != nil {
		return HistoryPage{}, err
	}
	currentRef := g.currentFullRef(ctx, repoPath)
	var headSha *string
	if currentRef != nil {
		for _, r := range refs {
			if r.Name == *currentRef {
				t := r.Target
				headSha = &t
				break
			}
		}
	}
	if headSha == nil {
		headSha = g.tryResolveCommitSHA(ctx, repoPath, "HEAD")
	}

	requestedRef := strings.TrimSpace(opts.Ref)
	selectedRef := "HEAD"
	if requestedRef != "" {
		if err := validateGitRefArg(requestedRef); err != nil {
			return HistoryPage{}, err
		}
		selectedRef = requestedRef
	} else if currentRef != nil {
		selectedRef = *currentRef
	}

	snapshot := g.tryResolveCommitSHA(ctx, repoPath, selectedRef)
	if snapshot == nil {
		if requestedRef != "" {
			return HistoryPage{}, ErrNotFound
		}
		return HistoryPage{
			Items:            []GitHistoryCommit{},
			NextCursor:       nil,
			Snapshot:         nil,
			CurrentRef:       currentRef,
			HeadSHA:          headSha,
			SelectedRef:      selectedRef,
			AvailableRefs:    refs,
			AvailableAuthors: []GitHistoryAuthor{},
		}, nil
	}
	if selectedRef == "HEAD" && currentRef != nil {
		selectedRef = *currentRef
	}

	sigPayload, _ := json.Marshal(map[string]any{
		"author": strings.TrimSpace(opts.Author),
		"limit":  limit,
		"q":      strings.TrimSpace(opts.Query),
		"ref":    selectedRef,
		"path":   strings.TrimSpace(opts.Path),
	})
	sigHash := sha256.Sum256(sigPayload)
	sig := base64.RawURLEncoding.EncodeToString(sigHash[:])

	offset := opts.Skip
	if cursorToken != "" {
		raw, decErr := base64.RawURLEncoding.DecodeString(cursorToken)
		if decErr != nil {
			return HistoryPage{}, fmt.Errorf("%w: malformed history cursor", ErrInvalid)
		}
		var cp historyCursorPayload
		if err := json.Unmarshal(raw, &cp); err != nil || cp.V != 1 || cp.Offset < 0 {
			return HistoryPage{}, fmt.Errorf("%w: invalid history cursor", ErrInvalid)
		}
		if cp.Snapshot != *snapshot || cp.Signature != sig {
			return HistoryPage{}, fmt.Errorf("%w: history snapshot changed", ErrConflict)
		}
		offset = cp.Offset
	}

	refsBySHA := map[string][]GitHistoryRef{}
	for _, r := range refs {
		refsBySHA[r.Target] = append(refsBySHA[r.Target], r)
	}

	const recSep = "\x1e"
	const fieldSep = "\x1f"
	format := strings.Join([]string{"%H", "%P", "%an", "%ae", "%aI", "%cI", "%s", "%b"}, fieldSep) + recSep
	args := []string{"--literal-pathspecs", "log", fmt.Sprintf("-n%d", limit+1), "--format=" + format}
	if offset > 0 {
		args = append(args, fmt.Sprintf("--skip=%d", offset))
	}
	if q := strings.TrimSpace(opts.Query); q != "" {
		args = append(args, "--fixed-strings", "-i", "--grep="+q)
	}
	if author := strings.TrimSpace(opts.Author); author != "" {
		args = append(args, "--fixed-strings", "-i", "--author="+author)
	}
	args = append(args, *snapshot)
	if strings.TrimSpace(opts.Path) != "" {
		if _, err := ResolveWithin(repoPath, opts.Path); err != nil {
			return HistoryPage{}, err
		}
		cleanPath, err := cleanRelativePath(opts.Path)
		if err != nil {
			return HistoryPage{}, err
		}
		args = append(args, "--", filepath.ToSlash(cleanPath))
	}

	stdout, _, err := g.Run(ctx, repoPath, g.readTimeout, args...)
	if err != nil {
		return HistoryPage{}, err
	}

	items := []GitHistoryCommit{}
	for _, rec := range strings.Split(string(stdout), recSep) {
		rec = strings.TrimLeft(rec, "\r\n")
		if strings.TrimSpace(rec) == "" {
			continue
		}
		fields := strings.Split(rec, fieldSep)
		if len(fields) < 8 {
			continue
		}
		sha := strings.TrimSpace(fields[0])
		if sha == "" {
			continue
		}
		parents := []string{}
		if p := strings.TrimSpace(fields[1]); p != "" {
			parents = strings.Fields(p)
		}
		body := strings.TrimSpace(fields[7])
		if len(body) > 500 {
			body = body[:500]
		}
		cRefs := refsBySHA[sha]
		if cRefs == nil {
			cRefs = []GitHistoryRef{}
		}
		items = append(items, GitHistoryCommit{
			SHA:         sha,
			Parents:     parents,
			Author:      GitHistoryAuthor{Name: fields[2], Email: fields[3]},
			AuthoredAt:  fields[4],
			CommittedAt: fields[5],
			Subject:     fields[6],
			BodyPreview: body,
			Refs:        cRefs,
			IsMerge:     len(parents) > 1,
			IsRoot:      len(parents) == 0,
		})
	}

	var nextCursor *string
	if len(items) > limit {
		items = items[:limit]
		raw, _ := json.Marshal(historyCursorPayload{
			V:         1,
			Offset:    offset + limit,
			Snapshot:  *snapshot,
			Signature: sig,
		})
		tok := base64.RawURLEncoding.EncodeToString(raw)
		nextCursor = &tok
	}

	authors := []GitHistoryAuthor{}
	if cursorToken == "" {
		authors = g.listHistoryAuthors(ctx, repoPath, *snapshot)
	}

	return HistoryPage{
		Items:            items,
		NextCursor:       nextCursor,
		Snapshot:         snapshot,
		CurrentRef:       currentRef,
		HeadSHA:          headSha,
		SelectedRef:      selectedRef,
		AvailableRefs:    refs,
		AvailableAuthors: authors,
	}, nil
}

// CommitFileStat describes one file changed in a commit.
// CommitFileStat matches packages/web/src/api.ts GitHistoryChangedFile verbatim.
type CommitFileStat struct {
	Path    string `json:"path"`
	OldPath string `json:"oldPath,omitempty"`
	Status  string `json:"status"` // "added" | "copied" | "deleted" | "modified" | "renamed" | "type-changed" | "unknown"
	Added   int    `json:"added"`
	Removed int    `json:"removed"`
	Binary  bool   `json:"binary"`
}

// CommitDetail matches packages/web/src/api.ts GitHistoryCommitDetail verbatim.
type CommitDetail struct {
	GitHistoryCommit
	Body  string           `json:"body"`
	Base  string           `json:"base"`
	Files []CommitFileStat `json:"files"`
}

// Log lists commits asynchronously using structured NUL/record separators and --literal-pathspecs.
func (g *GitRunner) Log(ctx context.Context, repoPath string, opts LogOptions) ([]CommitSummary, error) {
	limit := opts.Limit
	if limit <= 0 {
		limit = 30
	}
	if limit > 200 {
		limit = 200
	}
	const recSep = "\x1e"
	const fieldSep = "\x1f"
	format := strings.Join([]string{"%H", "%h", "%P", "%an", "%ae", "%aI", "%s", "%D"}, fieldSep) + recSep
	args := []string{"--literal-pathspecs", "log", fmt.Sprintf("-n%d", limit), "--format=" + format}
	if opts.Skip > 0 {
		args = append(args, fmt.Sprintf("--skip=%d", opts.Skip))
	}
	if strings.TrimSpace(opts.Ref) != "" {
		if err := validateGitRefArg(opts.Ref); err != nil {
			return nil, err
		}
		args = append(args, opts.Ref)
	}
	if strings.TrimSpace(opts.Path) != "" {
		if _, err := ResolveWithin(repoPath, opts.Path); err != nil {
			return nil, err
		}
		cleanPath, err := cleanRelativePath(opts.Path)
		if err != nil {
			return nil, err
		}
		args = append(args, "--", filepath.ToSlash(cleanPath))
	}

	stdout, _, err := g.Run(ctx, repoPath, g.readTimeout, args...)
	if err != nil {
		var gErr *GitCommandError
		if errors.As(err, &gErr) && !g.hasHeadCommit(ctx, repoPath) {
			return []CommitSummary{}, nil
		}
		return nil, err
	}

	rawRecs := strings.Split(string(stdout), recSep)
	out := make([]CommitSummary, 0, len(rawRecs))
	for _, rec := range rawRecs {
		rec = strings.TrimSpace(rec)
		if rec == "" {
			continue
		}
		fields := strings.Split(rec, fieldSep)
		if len(fields) < 8 {
			continue
		}
		parents := []string{}
		if strings.TrimSpace(fields[2]) != "" {
			parents = strings.Fields(fields[2])
		}
		var refs []string
		if strings.TrimSpace(fields[7]) != "" {
			for _, r := range strings.Split(fields[7], ",") {
				if t := strings.TrimSpace(r); t != "" {
					refs = append(refs, t)
				}
			}
		}
		out = append(out, CommitSummary{
			SHA:        fields[0],
			ShortSHA:   fields[1],
			Parents:    parents,
			Author:     fields[3],
			Email:      fields[4],
			AuthoredAt: fields[5],
			Subject:    fields[6],
			Refs:       refs,
		})
	}
	return out, nil
}

// IsValidCommitSHA validates strict 7..40 hex commit identifiers (P1-10).
func IsValidCommitSHA(sha string) bool {
	return strictCommitSHARe.MatchString(strings.TrimSpace(sha))
}

func mapGitStatusName(raw string) string {
	if raw == "" {
		return "unknown"
	}
	switch raw[0] {
	case 'A':
		return "added"
	case 'C':
		return "copied"
	case 'D':
		return "deleted"
	case 'M':
		return "modified"
	case 'R':
		return "renamed"
	case 'T':
		return "type-changed"
	default:
		return "unknown"
	}
}

func parseCommitNameStatusZ(raw []byte) []CommitFileStat {
	fields := strings.Split(string(raw), "\x00")
	files := []CommitFileStat{}
	for i := 0; i < len(fields); {
		status := fields[i]
		i++
		if status == "" {
			continue
		}
		if strings.HasPrefix(status, "R") || strings.HasPrefix(status, "C") {
			if i+1 >= len(fields) {
				break
			}
			oldPath := fields[i]
			newPath := fields[i+1]
			i += 2
			if newPath != "" {
				files = append(files, CommitFileStat{
					Path:    newPath,
					OldPath: oldPath,
					Status:  mapGitStatusName(status),
				})
			}
		} else {
			if i >= len(fields) {
				break
			}
			p := fields[i]
			i++
			if p != "" {
				files = append(files, CommitFileStat{
					Path:   p,
					Status: mapGitStatusName(status),
				})
			}
		}
	}
	return files
}

type commitNumstat struct {
	added   int
	removed int
	binary  bool
}

func parseCommitNumstatZ(raw []byte) map[string]commitNumstat {
	fields := strings.Split(string(raw), "\x00")
	stats := make(map[string]commitNumstat)
	for i := 0; i < len(fields); {
		rec := fields[i]
		i++
		if rec == "" {
			continue
		}
		parts := strings.SplitN(rec, "\t", 3)
		if len(parts) < 3 {
			continue
		}
		addedRaw, removedRaw, pathVal := parts[0], parts[1], parts[2]
		if pathVal == "" {
			// Rename/copy format in --numstat -z emits empty path followed by oldPath\0newPath\0.
			if i+1 >= len(fields) {
				break
			}
			i++ // skip oldPath
			pathVal = fields[i]
			i++
		}
		if pathVal == "" {
			continue
		}
		binary := addedRaw == "-" || removedRaw == "-"
		var added, removed int
		if !binary {
			added, _ = strconv.Atoi(addedRaw)
			removed, _ = strconv.Atoi(removedRaw)
		}
		stats[pathVal] = commitNumstat{added: added, removed: removed, binary: binary}
	}
	return stats
}

const gitEmptyTreeSHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"

// CommitInfo returns full commit details and changed files matching GitHistoryCommitDetail.
func (g *GitRunner) CommitInfo(ctx context.Context, repoPath, sha string) (CommitDetail, error) {
	if !IsValidCommitSHA(sha) {
		return CommitDetail{}, fmt.Errorf("%w: commit sha must be 7..40 hex characters", ErrInvalid)
	}
	resolved, err := g.resolveCommitStrict(ctx, repoPath, sha)
	if err != nil {
		return CommitDetail{}, err
	}
	const format = "%H%x00%P%x00%an%x00%ae%x00%aI%x00%cI%x00%s%x00%b"
	stdout, _, err := g.Run(ctx, repoPath, g.readTimeout, "show", "-s", "-z", "--format="+format, resolved)
	if err != nil {
		return CommitDetail{}, err
	}
	fields := strings.Split(string(stdout), "\x00")
	for len(fields)%8 != 0 && len(fields) > 0 && fields[len(fields)-1] == "" {
		fields = fields[:len(fields)-1]
	}
	if len(fields) < 8 {
		return CommitDetail{}, ErrNotFound
	}
	parents := []string{}
	if strings.TrimSpace(fields[1]) != "" {
		parents = strings.Fields(fields[1])
	}
	base := gitEmptyTreeSHA
	if len(parents) > 0 {
		base = parents[0]
	}
	namesOut, _, err := g.Run(ctx, repoPath, g.readTimeout, "diff", "--name-status", "-z", "-M", base, resolved)
	if err != nil {
		return CommitDetail{}, err
	}
	numstatOut, _, err := g.Run(ctx, repoPath, g.readTimeout, "diff", "--numstat", "-z", "-M", base, resolved)
	if err != nil {
		return CommitDetail{}, err
	}
	files := parseCommitNameStatusZ(namesOut)
	numstats := parseCommitNumstatZ(numstatOut)
	for i := range files {
		if st, ok := numstats[files[i].Path]; ok {
			files[i].Added = st.added
			files[i].Removed = st.removed
			files[i].Binary = st.binary
		}
	}

	commitRefs := []GitHistoryRef{}
	if allRefs, rErr := g.listHistoryRefs(ctx, repoPath); rErr == nil {
		for _, rf := range allRefs {
			if rf.Target == fields[0] {
				commitRefs = append(commitRefs, rf)
			}
		}
	}

	body := strings.TrimSpace(fields[7])
	bodyPreview := body
	if len(bodyPreview) > 500 {
		bodyPreview = bodyPreview[:500]
	}
	return CommitDetail{
		GitHistoryCommit: GitHistoryCommit{
			SHA:     fields[0],
			Parents: parents,
			Author: GitHistoryAuthor{
				Name:  fields[2],
				Email: fields[3],
			},
			AuthoredAt:  fields[4],
			CommittedAt: fields[5],
			Subject:     fields[6],
			BodyPreview: bodyPreview,
			Refs:        commitRefs,
			IsMerge:     len(parents) > 1,
			IsRoot:      len(parents) == 0,
		},
		Body:  body,
		Base:  base,
		Files: files,
	}, nil
}

// CommitDiff returns the diff for a single commit (optionally filtered to one literal path),
// plus resolved SHA and base tree/parent SHA.
func (g *GitRunner) CommitDiff(ctx context.Context, repoPath, sha, relPath string) (string, error) {
	_, _, diffText, err := g.CommitDiffDetail(ctx, repoPath, sha, relPath)
	return diffText, err
}

// CommitDiffDetail returns resolved commit SHA, base SHA, and unified diff text.
func (g *GitRunner) CommitDiffDetail(ctx context.Context, repoPath, sha, relPath string) (resolvedSHA, baseSHA, diffText string, err error) {
	if !IsValidCommitSHA(sha) {
		return "", "", "", fmt.Errorf("%w: commit sha must be 7..40 hex characters", ErrInvalid)
	}
	resolved, err := g.resolveCommitStrict(ctx, repoPath, sha)
	if err != nil {
		return "", "", "", err
	}
	parentsOut, _, err := g.Run(ctx, repoPath, g.readTimeout, "show", "-s", "--format=%P", resolved)
	if err != nil {
		return "", "", "", err
	}
	base := gitEmptyTreeSHA
	if pFields := strings.Fields(string(parentsOut)); len(pFields) > 0 {
		base = pFields[0]
	}
	args := []string{"--literal-pathspecs", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "-M", base, resolved}
	if strings.TrimSpace(relPath) != "" {
		if _, err := ResolveWithin(repoPath, relPath); err != nil {
			return "", "", "", err
		}
		cleanPath, err := cleanRelativePath(relPath)
		if err != nil {
			return "", "", "", err
		}
		args = append(args, "--", filepath.ToSlash(cleanPath))
	}
	stdout, _, err := g.Run(ctx, repoPath, g.readTimeout, args...)
	if err != nil {
		return "", "", "", err
	}
	return resolved, base, string(stdout), nil
}

// CommitReachability returns local branches and tags containing a strict hex commit sha.
func (g *GitRunner) CommitReachability(ctx context.Context, repoPath, sha string) (branches []string, tags []string, err error) {
	if !IsValidCommitSHA(sha) {
		return nil, nil, fmt.Errorf("%w: commit sha must be 7..40 hex characters", ErrInvalid)
	}
	resolved, err := g.resolveCommitStrict(ctx, repoPath, sha)
	if err != nil {
		return nil, nil, err
	}
	bOut, _, err := g.Run(ctx, repoPath, g.readTimeout, "branch", "--format=%(refname:short)", "--contains", resolved)
	if err != nil {
		return nil, nil, err
	}
	tOut, _, err := g.Run(ctx, repoPath, g.readTimeout, "tag", "--contains", resolved)
	if err != nil {
		return nil, nil, err
	}
	branches = splitNonEmptyLines(string(bOut))
	tags = splitNonEmptyLines(string(tOut))
	return branches, tags, nil
}

func (g *GitRunner) resolveCommitStrict(ctx context.Context, repoPath, rev string) (string, error) {
	out, _, err := g.Run(ctx, repoPath, g.readTimeout, "rev-parse", "--verify", "--end-of-options", rev+"^{commit}")
	if err != nil {
		return "", ErrNotFound
	}
	return strings.TrimSpace(string(out)), nil
}

func splitNonEmptyLines(s string) []string {
	out := []string{}
	for _, line := range strings.Split(s, "\n") {
		if t := strings.TrimSpace(line); t != "" {
			out = append(out, t)
		}
	}
	return out
}

// Stage stages specified literal paths or all changes.
func (g *GitRunner) Stage(ctx context.Context, repoPath string, paths []string, all bool) error {
	return g.withRepoLock(ctx, repoPath, func() error {
		if all {
			_, _, err := g.Run(ctx, repoPath, g.mutationTimeout, "add", "-A")
			return err
		}
		if len(paths) == 0 {
			return fmt.Errorf("%w: paths or all=true required", ErrInvalid)
		}
		cleanPaths := make([]string, 0, len(paths))
		for _, p := range paths {
			_, _, cleanRel, err := ResolveLeafWithin(repoPath, p)
			if err != nil {
				return err
			}
			cleanPaths = append(cleanPaths, cleanRel)
		}
		args := append([]string{"--literal-pathspecs", "add", "--"}, cleanPaths...)
		_, _, err := g.Run(ctx, repoPath, g.mutationTimeout, args...)
		return err
	})
}

// Unstage unstages specified literal paths or all staged changes (works even on unborn HEAD).
func (g *GitRunner) Unstage(ctx context.Context, repoPath string, paths []string, all bool) error {
	return g.withRepoLock(ctx, repoPath, func() error {
		hasHead := g.hasHeadCommit(ctx, repoPath)
		if all {
			if hasHead {
				_, _, err := g.Run(ctx, repoPath, g.mutationTimeout, "reset", "HEAD")
				return err
			}
			_, _, err := g.Run(ctx, repoPath, g.mutationTimeout, "rm", "--cached", "-r", "--ignore-unmatch", ".")
			return err
		}
		if len(paths) == 0 {
			return fmt.Errorf("%w: paths or all=true required", ErrInvalid)
		}
		cleanPaths := make([]string, 0, len(paths))
		for _, p := range paths {
			_, _, cleanRel, err := ResolveLeafWithin(repoPath, p)
			if err != nil {
				return err
			}
			cleanPaths = append(cleanPaths, cleanRel)
		}
		if hasHead {
			args := append([]string{"--literal-pathspecs", "reset", "HEAD", "--"}, cleanPaths...)
			_, _, err := g.Run(ctx, repoPath, g.mutationTimeout, args...)
			return err
		}
		args := append([]string{"--literal-pathspecs", "rm", "--cached", "--ignore-unmatch", "--"}, cleanPaths...)
		_, _, err := g.Run(ctx, repoPath, g.mutationTimeout, args...)
		return err
	})
}

func (g *GitRunner) hasHeadCommit(ctx context.Context, repoPath string) bool {
	_, _, err := g.Run(ctx, repoPath, g.readTimeout, "rev-parse", "--verify", "HEAD")
	return err == nil
}

// Commit creates a git commit with the given message and returns the new commit SHA.
func (g *GitRunner) Commit(ctx context.Context, repoPath, message string) (string, error) {
	if strings.TrimSpace(message) == "" {
		return "", fmt.Errorf("%w: commit message is required", ErrInvalid)
	}
	var sha string
	err := g.withRepoLock(ctx, repoPath, func() error {
		if _, _, err := g.Run(ctx, repoPath, g.mutationTimeout, "commit", "-m", message); err != nil {
			return err
		}
		out, _, err := g.Run(ctx, repoPath, g.readTimeout, "rev-parse", "HEAD")
		if err != nil {
			return err
		}
		sha = strings.TrimSpace(string(out))
		return nil
	})
	return sha, err
}

// CreateBranch creates a new local branch at optional startPoint.
func (g *GitRunner) CreateBranch(ctx context.Context, repoPath, name, startPoint string) error {
	if err := validateGitRefArg(name); err != nil {
		return err
	}
	if _, _, err := g.Run(ctx, repoPath, g.readTimeout, "check-ref-format", "--branch", name); err != nil {
		return fmt.Errorf("%w: invalid branch name", ErrInvalid)
	}
	args := []string{"branch", "--", name}
	if strings.TrimSpace(startPoint) != "" {
		if err := validateGitRefArg(startPoint); err != nil {
			return err
		}
		args = append(args, startPoint)
	}
	return g.withRepoLock(ctx, repoPath, func() error {
		_, _, err := g.Run(ctx, repoPath, g.mutationTimeout, args...)
		return err
	})
}

// Checkout switches HEAD to ref after verifying ref unambiguously resolves to a commit (P1-10).
func (g *GitRunner) Checkout(ctx context.Context, repoPath, ref string) error {
	if err := validateGitRefArg(ref); err != nil {
		return err
	}
	return g.withRepoLock(ctx, repoPath, func() error {
		// Verify ref is an existing local branch, remote ref, tag, or commit (never a file path).
		if _, err := g.resolveCommitStrict(ctx, repoPath, ref); err != nil {
			return fmt.Errorf("%w: ref does not resolve to a commit", ErrNotFound)
		}
		// Reject ambiguity when a file of the same name exists by checking if it's a known ref or hex SHA.
		_, _, err := g.Run(ctx, repoPath, g.mutationTimeout, "checkout", ref, "--")
		return err
	})
}

// Discard reverts unstaged modifications for tracked files and safely removes untracked paths
// within repoPath (P0-09):
//   - Validates parent containment WITHOUT dereferencing the leaf
//   - Lstats the leaf directly: for symlinks, unlinks ONLY the symlink itself (never RemoveAll on target!)
//   - Uses --literal-pathspecs for git checkout
func (g *GitRunner) Discard(ctx context.Context, repoPath string, paths []string) error {
	if len(paths) == 0 {
		return fmt.Errorf("%w: paths are required", ErrInvalid)
	}
	return g.withRepoLock(ctx, repoPath, func() error {
		st, err := g.Status(ctx, repoPath)
		if err != nil {
			return err
		}
		untracked := map[string]bool{}
		for _, entry := range st.Entries {
			if entry.Untracked {
				untracked[entry.Path] = true
			}
		}

		root, _, err := openCanonicalRoot(repoPath)
		if err != nil {
			return err
		}
		defer root.Close()

		var trackedPaths []string
		type untrackedTarget struct {
			rel  string
			leaf string
		}
		var untrackedTargets []untrackedTarget

		for _, p := range paths {
			if hasGitPathSegment(p) {
				return ErrGitMetadataReadOnly
			}
			_, leafAbs, cleanRel, err := ResolveLeafWithin(repoPath, p)
			if err != nil {
				return err
			}
			if untracked[cleanRel] {
				untrackedTargets = append(untrackedTargets, untrackedTarget{rel: cleanRel, leaf: leafAbs})
			} else {
				trackedPaths = append(trackedPaths, cleanRel)
			}
		}

		if len(trackedPaths) > 0 {
			args := append([]string{"--literal-pathspecs", "checkout", "--"}, trackedPaths...)
			if _, _, err := g.Run(ctx, repoPath, g.mutationTimeout, args...); err != nil {
				return err
			}
		}

		for _, item := range untrackedTargets {
			info, err := root.Lstat(item.rel)
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil {
				return mapRootErr(err)
			}
			if info.Mode()&os.ModeSymlink != 0 {
				// P0-09: unlink ONLY the symlink itself; never follow or RemoveAll its target.
				if err := root.Remove(item.rel); err != nil {
					return mapRootErr(err)
				}
				continue
			}
			if info.IsDir() {
				if err := root.RemoveAll(item.rel); err != nil {
					return mapRootErr(err)
				}
				continue
			}
			if err := root.Remove(item.rel); err != nil {
				return mapRootErr(err)
			}
		}
		return nil
	})
}

// Fetch runs `git fetch --all --prune`.
func (g *GitRunner) Fetch(ctx context.Context, repoPath string) error {
	return g.withRepoLock(ctx, repoPath, func() error {
		_, _, err := g.Run(ctx, repoPath, g.mutationTimeout, "fetch", "--all", "--prune")
		return err
	})
}

// AbortMerge runs `git merge --abort`.
func (g *GitRunner) AbortMerge(ctx context.Context, repoPath string) error {
	return g.withRepoLock(ctx, repoPath, func() error {
		_, _, err := g.Run(ctx, repoPath, g.mutationTimeout, "merge", "--abort")
		return err
	})
}

// InitRepo runs `git init` in dir.
func (g *GitRunner) InitRepo(ctx context.Context, dir string) error {
	_, _, err := g.Run(ctx, dir, g.mutationTimeout, "init")
	return err
}

// CloneRepo clones remoteURL into targetDir.
func (g *GitRunner) CloneRepo(ctx context.Context, remoteURL, targetDir string) error {
	trimmed := strings.TrimSpace(remoteURL)
	if trimmed == "" || strings.HasPrefix(trimmed, "-") || strings.ContainsAny(trimmed, "\x00\r\n") {
		return fmt.Errorf("%w: invalid git remote", ErrInvalid)
	}
	_, _, err := g.Run(ctx, "", g.mutationTimeout, "clone", "--", trimmed, targetDir)
	return err
}

// GitRepoInfo summarizes repository metadata for GET /api/workspaces/:id/repo-info.
type GitRepoInfo struct {
	IsGit     bool    `json:"isGit"`
	Branch    *string `json:"branch"`
	Remote    *string `json:"remote"`
	IsDirty   bool    `json:"isDirty"`
	Ahead     int     `json:"ahead"`
	Behind    int     `json:"behind"`
	Merging   bool    `json:"merging"`
	Rebasing  bool    `json:"rebasing"`
	PendingOp *string `json:"pendingOp"`
}

// RepoInfo inspects repository state asynchronously.
func (g *GitRunner) RepoInfo(ctx context.Context, repoPath string) GitRepoInfo {
	st, err := g.Status(ctx, repoPath)
	if err != nil {
		return GitRepoInfo{IsGit: false}
	}
	info := GitRepoInfo{
		IsGit:   true,
		IsDirty: st.IsDirty,
		Ahead:   st.Ahead,
		Behind:  st.Behind,
	}
	if st.BranchHead != "" && st.BranchHead != "(detached)" {
		b := st.BranchHead
		info.Branch = &b
	}
	if out, _, err := g.Run(ctx, repoPath, g.readTimeout, "remote", "get-url", "origin"); err == nil {
		if u := strings.TrimSpace(string(out)); u != "" {
			redacted := urlCredRe.ReplaceAllString(u, `${1}***@`)
			info.Remote = &redacted
		}
	}
	if gitDirOut, _, err := g.Run(ctx, repoPath, g.readTimeout, "rev-parse", "--git-dir"); err == nil {
		gitDir := strings.TrimSpace(string(gitDirOut))
		if !filepath.IsAbs(gitDir) {
			gitDir = filepath.Join(repoPath, gitDir)
		}
		if _, err := os.Stat(filepath.Join(gitDir, "MERGE_HEAD")); err == nil {
			info.Merging = true
			op := "merge"
			info.PendingOp = &op
		} else if _, err := os.Stat(filepath.Join(gitDir, "rebase-merge")); err == nil {
			info.Rebasing = true
			op := "rebase"
			info.PendingOp = &op
		} else if _, err := os.Stat(filepath.Join(gitDir, "rebase-apply")); err == nil {
			info.Rebasing = true
			op := "rebase"
			info.PendingOp = &op
		}
	}
	return info
}

func validateGitRefArg(ref string) error {
	trimmed := strings.TrimSpace(ref)
	if trimmed == "" || strings.HasPrefix(trimmed, "-") || strings.ContainsAny(trimmed, "\x00\r\n ") || strings.Contains(trimmed, "..") {
		return fmt.Errorf("%w: invalid git ref", ErrInvalid)
	}
	return nil
}
