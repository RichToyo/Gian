package workspace

import (
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
)

var (
	// ErrPathEscape indicates a requested path attempted to escape the workspace boundary.
	ErrPathEscape = errors.New("workspace: path escapes workspace boundary")
	// ErrSymlinkForbidden indicates an operation refused to follow or overwrite a symlink.
	ErrSymlinkForbidden = errors.New("workspace: symlink is not allowed")
	// ErrGitMetadataReadOnly indicates an edit targeted read-only .git metadata.
	ErrGitMetadataReadOnly = errors.New("workspace: git metadata is read-only")
	// ErrNotFound indicates the requested workspace, working tree, file, or git object was not found.
	ErrNotFound = errors.New("workspace: not found")
	// ErrFileTooLarge indicates a file exceeds the configured byte limit.
	ErrFileTooLarge = errors.New("workspace: file exceeds maximum allowed size")
	// ErrBinaryFile indicates a file appears to contain binary data and cannot be read as UTF-8 text.
	ErrBinaryFile = errors.New("workspace: binary file cannot be read as text")
	// ErrConflict indicates a duplicate workspace path, sha256/mtime conflict, or concurrent init conflict.
	ErrConflict = errors.New("workspace: conflict")
	// ErrPermission indicates filesystem permission denial.
	ErrPermission = errors.New("workspace: file not writable")
	// ErrInvalid indicates invalid caller input.
	ErrInvalid = errors.New("workspace: invalid argument")
	// ErrNotGitRepo indicates the target directory is not inside a git working tree.
	ErrNotGitRepo = errors.New("workspace: directory is not a git repository")
	// ErrRepoLocked indicates another git mutation is already running on the same repository.
	ErrRepoLocked = errors.New("workspace: repository mutation already in progress")
	// ErrGitQueueFull indicates the git subprocess concurrency limit has been reached.
	ErrGitQueueFull = errors.New("workspace: git command concurrency limit reached")
	// ErrGitTimeout indicates a git subprocess exceeded its deadline.
	ErrGitTimeout = errors.New("workspace: git command timed out")
	// ErrGitOutputLimit indicates a git command exceeded the safe stdout/stderr cap.
	ErrGitOutputLimit = errors.New("workspace: git output exceeded safe limit")
)

// GitCommandError records a failed git subprocess invocation while keeping
// sensitive args/remote credentials/stderr redacted from public messages.
type GitCommandError struct {
	Subcommand string
	ExitCode   int
	SafeReason string
	Err        error
}

func (e *GitCommandError) Error() string {
	if e.SafeReason != "" {
		return fmt.Sprintf("git %s failed: %s", e.Subcommand, e.SafeReason)
	}
	return fmt.Sprintf("git %s failed (exit=%d)", e.Subcommand, e.ExitCode)
}

func (e *GitCommandError) Unwrap() error {
	return e.Err
}

var urlCredRe = regexp.MustCompile(`([a-zA-Z][a-zA-Z0-9+.-]*://)([^/\s@]+)@`)

// sanitizeGitMessage removes embedded URL credentials, bearer tokens, and control noise
// so git failures can never disclose secrets to HTTP callers.
func sanitizeGitMessage(stderr string) string {
	s := strings.TrimSpace(stderr)
	if s == "" {
		return ""
	}
	s = urlCredRe.ReplaceAllString(s, `${1}***@`)
	if idx := strings.IndexByte(s, '\n'); idx >= 0 {
		s = strings.TrimSpace(s[:idx])
	}
	// Classify common safe git errors without echoing arbitrary file/credential strings.
	lower := strings.ToLower(s)
	switch {
	case strings.Contains(lower, "authentication failed") || strings.Contains(lower, "could not read username"):
		return "remote authentication failed"
	case strings.Contains(lower, "not a git repository"):
		return "not a git repository"
	case strings.Contains(lower, "already exists"):
		return "ref or target already exists"
	case strings.Contains(lower, "not a valid object name") || strings.Contains(lower, "bad object") || strings.Contains(lower, "unknown revision"):
		return "git object or revision not found"
	case strings.Contains(lower, "nothing to commit"):
		return "nothing to commit"
	case strings.Contains(lower, "conflict"):
		return "merge or checkout conflict"
	case strings.Contains(lower, "pathspec"):
		return "invalid or unmatched path"
	default:
		if len(s) > 160 {
			s = s[:160]
		}
		// Never leak raw URLs with query/auth segments.
		if strings.Contains(s, "://") {
			if u, err := url.Parse(s); err == nil && u.Host != "" {
				return "git remote operation failed"
			}
			return "git remote operation failed"
		}
		return "git command failed"
	}
}
