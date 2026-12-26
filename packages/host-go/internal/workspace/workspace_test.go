package workspace

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func strPtr(s string) *string { return &s }

func initTempGitRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	runGitCmd(t, dir, "init", "-b", "main")
	runGitCmd(t, dir, "config", "user.name", "Gian Test")
	runGitCmd(t, dir, "config", "user.email", "test@gian.local")

	mustWrite(t, filepath.Join(dir, "README.md"), "# Demo Repo\nHello workspace\n")
	mustWrite(t, filepath.Join(dir, "report.html"), "<html><body><script>alert(1)</script></body></html>")
	mustWrite(t, filepath.Join(dir, "diagram.svg"), "<svg><script>alert(1)</script></svg>")
	mustWrite(t, filepath.Join(dir, "src", "main.go"), "package main\n\nfunc main() {\n\tprintln(\"hello\")\n}\n")
	runGitCmd(t, dir, "add", "-A")
	runGitCmd(t, dir, "commit", "-m", "initial commit")
	return dir
}

func runGitCmd(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
	}
	return strings.TrimSpace(string(out))
}

func mustWrite(t *testing.T, p, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", p, err)
	}
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", p, err)
	}
}

func openTestStore(t *testing.T) *sqlite.DB {
	t.Helper()
	db, err := sqlite.Open(context.Background(), sqlite.Options{
		Path: filepath.Join(t.TempDir(), "test-v2.db"),
	})
	if err != nil {
		t.Fatalf("open sqlite db: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

type mockPlatform struct {
	pickedPath string
	revealed   string
	opened     string
	openedApp  string
}

func (m *mockPlatform) PickFolder(ctx context.Context) (string, bool, error) {
	return m.pickedPath, m.pickedPath == "", nil
}
func (m *mockPlatform) Reveal(ctx context.Context, absPath string) error {
	m.revealed = absPath
	return nil
}
func (m *mockPlatform) Open(ctx context.Context, absPath string, app string) error {
	m.opened = absPath
	m.openedApp = app
	return nil
}

func TestSafeFileOperationsAndP0_08_WriteSemantics(t *testing.T) {
	wsDir := t.TempDir()
	outsideDir := t.TempDir()

	secretFile := filepath.Join(outsideDir, "secret.txt")
	mustWrite(t, secretFile, "top-secret-outside-workspace")
	mustWrite(t, filepath.Join(wsDir, "notes.txt"), "hello world\nsecond line\n")
	mustWrite(t, filepath.Join(wsDir, "binary.bin"), "abc\x00\xff\xfe")
	mustWrite(t, filepath.Join(wsDir, ".git", "HEAD"), "ref: refs/heads/main\n")
	mustWrite(t, filepath.Join(wsDir, "sub", "code.go"), "package sub\n// needle-token\n")

	if err := os.Symlink(secretFile, filepath.Join(wsDir, "escape-link.txt")); err != nil {
		t.Fatalf("symlink file: %v", err)
	}
	if err := os.Symlink(outsideDir, filepath.Join(wsDir, "escape-dir")); err != nil {
		t.Fatalf("symlink dir: %v", err)
	}

	// Traversal & symlink escapes must fail.
	for _, bad := range []string{"../secret.txt", "sub/../../secret.txt", "/etc/passwd", "escape-link.txt", "escape-dir/secret.txt", "escape-dir/newfile.txt"} {
		if _, err := ResolveWithin(wsDir, bad); !errors.Is(err, ErrPathEscape) {
			t.Fatalf("ResolveWithin(%q) = %v, want ErrPathEscape", bad, err)
		}
		if _, err := ReadFile(wsDir, bad, DefaultTextReadMaxBytes); !errors.Is(err, ErrPathEscape) {
			t.Fatalf("ReadFile(%q) = %v, want ErrPathEscape", bad, err)
		}
		if _, err := WriteFileAtomic(wsDir, bad, []byte("pwned"), FileWriteOptions{AllowCreate: false}); !errors.Is(err, ErrPathEscape) {
			t.Fatalf("WriteFileAtomic(%q) = %v, want ErrPathEscape", bad, err)
		}
	}

	// Internal symlink must be refused on write.
	if err := os.Symlink(filepath.Join(wsDir, "notes.txt"), filepath.Join(wsDir, "internal-link.txt")); err != nil {
		t.Fatalf("internal symlink: %v", err)
	}
	if _, err := WriteFileAtomic(wsDir, "internal-link.txt", []byte("overwrite"), FileWriteOptions{}); !errors.Is(err, ErrSymlinkForbidden) {
		t.Fatalf("WriteFileAtomic internal symlink = %v, want ErrSymlinkForbidden", err)
	}

	// P0-08: .git metadata must be read-only (400).
	if _, err := WriteFileAtomic(wsDir, ".git/HEAD", []byte("corrupt"), FileWriteOptions{}); !errors.Is(err, ErrGitMetadataReadOnly) {
		t.Fatalf("WriteFileAtomic .git/HEAD = %v, want ErrGitMetadataReadOnly", err)
	}

	// P0-08: non-existent file refused when AllowCreate=false (404).
	if _, err := WriteFileAtomic(wsDir, "does-not-exist.txt", []byte("x"), FileWriteOptions{AllowCreate: false}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("WriteFileAtomic missing = %v, want ErrNotFound", err)
	}

	// P0-08: base_sha256 conflict detection (409) and valid update returning new sha256.
	origBytes := []byte("hello world\nsecond line\n")
	origSum := sha256.Sum256(origBytes)
	origHex := hex.EncodeToString(origSum[:])
	staleHex := strings.Repeat("a", 64)

	if _, err := WriteFileAtomic(wsDir, "notes.txt", []byte("v2"), FileWriteOptions{BaseSHA256: &staleHex}); !errors.Is(err, ErrConflict) {
		t.Fatalf("WriteFileAtomic stale base_sha256 = %v, want ErrConflict", err)
	}
	wRes, err := WriteFileAtomic(wsDir, "notes.txt", []byte("v2-updated"), FileWriteOptions{BaseSHA256: &origHex})
	if err != nil || !wRes.OK || wRes.Size != 10 {
		t.Fatalf("WriteFileAtomic valid base_sha256 failed: %+v err=%v", wRes, err)
	}
	wantSum := sha256.Sum256([]byte("v2-updated"))
	if wRes.SHA256 != hex.EncodeToString(wantSum[:]) {
		t.Fatalf("returned sha256 mismatch: got %s want %s", wRes.SHA256, hex.EncodeToString(wantSum[:]))
	}

	// P0-08: >1 MiB refused with ErrFileTooLarge (413).
	oversized := bytes.Repeat([]byte("x"), int(DefaultTextReadMaxBytes)+1)
	if _, err := WriteFileAtomic(wsDir, "notes.txt", oversized, FileWriteOptions{}); !errors.Is(err, ErrFileTooLarge) {
		t.Fatalf("WriteFileAtomic >1MiB = %v, want ErrFileTooLarge", err)
	}

	// Binary & size guard on read.
	if _, err := ReadFile(wsDir, "binary.bin", DefaultTextReadMaxBytes); !errors.Is(err, ErrBinaryFile) {
		t.Fatalf("ReadFile binary = %v, want ErrBinaryFile", err)
	}
	if _, err := ReadFile(wsDir, "notes.txt", 3); !errors.Is(err, ErrFileTooLarge) {
		t.Fatalf("ReadFile too large = %v, want ErrFileTooLarge", err)
	}

	// Search skips symlinks and binary files.
	matches, err := SearchInWorkspace(context.Background(), wsDir, "needle-token", WorkspaceSearchOptions{})
	if err != nil || len(matches) != 1 || matches[0].Path != "sub/code.go" {
		t.Fatalf("unexpected search matches: %+v err=%v", matches, err)
	}
	secretMatches, err := SearchInWorkspace(context.Background(), wsDir, "top-secret-outside", WorkspaceSearchOptions{})
	if err != nil || len(secretMatches) != 0 {
		t.Fatalf("search traversed symlink: %+v err=%v", secretMatches, err)
	}
}

func TestP0_09_DiscardUntrackedSymlinkPreservesTarget(t *testing.T) {
	ctx := context.Background()
	repoDir := initTempGitRepo(t)
	runner := NewGitRunner(4)

	// Create an untracked internal symlink pointing to a real tracked file (README.md).
	targetFile := filepath.Join(repoDir, "README.md")
	linkPath := filepath.Join(repoDir, "untracked-link.md")
	if err := os.Symlink(targetFile, linkPath); err != nil {
		t.Fatalf("create symlink: %v", err)
	}

	if err := runner.Discard(ctx, repoDir, []string{"untracked-link.md"}); err != nil {
		t.Fatalf("Discard untracked symlink failed: %v", err)
	}

	// Symlink itself must be gone.
	if _, err := os.Lstat(linkPath); !os.IsNotExist(err) {
		t.Fatalf("expected symlink removed, lstat err=%v", err)
	}
	// Target file README.md MUST remain completely intact!
	data, err := os.ReadFile(targetFile)
	if err != nil || !strings.Contains(string(data), "Demo Repo") {
		t.Fatalf("CRITICAL P0-09: target file was destroyed or altered! data=%q err=%v", string(data), err)
	}
}

func TestGitOperationsAndP1_10_Hardening(t *testing.T) {
	ctx := context.Background()
	repoDir := initTempGitRepo(t)
	runner := NewGitRunner(4)

	// Shared common-dir lock key across linked worktrees (P1-10).
	wtDir := filepath.Join(t.TempDir(), "linked-wt")
	runGitCmd(t, repoDir, "worktree", "add", "-b", "worktree/demo", wtDir)
	mainKey, err := runner.resolveRepoLockKey(ctx, repoDir)
	if err != nil {
		t.Fatal(err)
	}
	wtKey, err := runner.resolveRepoLockKey(ctx, wtDir)
	if err != nil {
		t.Fatal(err)
	}
	if mainKey != wtKey {
		t.Fatalf("P1-10: linked worktree lock key mismatch: main=%q wt=%q", mainKey, wtKey)
	}

	// Modify tracked file and verify ChangedFiles, Stage, Unstage, Commit, History snapshot pagination.
	mustWrite(t, filepath.Join(repoDir, "README.md"), "# Demo Repo\nUpdated line\n")
	mustWrite(t, filepath.Join(repoDir, "untracked.txt"), "brand new\n")

	changedAll, err := runner.ChangedFiles(ctx, repoDir, "all", "", "")
	if err != nil || len(changedAll) != 2 {
		t.Fatalf("ChangedFiles(all) = %+v err=%v", changedAll, err)
	}
	changedStaged, err := runner.ChangedFiles(ctx, repoDir, "staged", "", "")
	if err != nil || len(changedStaged) != 0 {
		t.Fatalf("ChangedFiles(staged) expected 0, got %+v err=%v", changedStaged, err)
	}

	// Untracked diff synthesizes --no-index diff.
	untrackedDiff, err := runner.Diff(ctx, repoDir, DiffOptions{Path: "untracked.txt", Scope: "unstaged"})
	if err != nil || !strings.Contains(untrackedDiff, "+brand new") {
		t.Fatalf("untracked diff failed: %q err=%v", untrackedDiff, err)
	}

	if err := runner.Stage(ctx, repoDir, []string{"README.md", "untracked.txt"}, false); err != nil {
		t.Fatalf("Stage: %v", err)
	}
	sha, err := runner.Commit(ctx, repoDir, "second commit")
	if err != nil || !IsValidCommitSHA(sha) {
		t.Fatalf("Commit: sha=%q err=%v", sha, err)
	}

	// P1-10: CommitInfo rejects non-hex refs like HEAD~0 or flags.
	if _, err := runner.CommitInfo(ctx, repoDir, "HEAD"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("CommitInfo(HEAD) = %v, want ErrInvalid", err)
	}
	if _, err := runner.CommitInfo(ctx, repoDir, "--all"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("CommitInfo(--all) = %v, want ErrInvalid", err)
	}
	detail, err := runner.CommitInfo(ctx, repoDir, sha)
	if err != nil || len(detail.Files) != 2 {
		t.Fatalf("CommitInfo valid sha failed: %+v err=%v", detail, err)
	}

	// History snapshot pagination + stale snapshot detection after a new commit.
	page1, err := runner.History(ctx, repoDir, LogOptions{Limit: 1}, "")
	if err != nil || len(page1.Items) != 1 || page1.NextCursor == nil || len(page1.AvailableRefs) == 0 || len(page1.AvailableAuthors) == 0 {
		t.Fatalf("History page1: %+v err=%v", page1, err)
	}
	page2, err := runner.History(ctx, repoDir, LogOptions{Limit: 1}, *page1.NextCursor)
	if err != nil || len(page2.Items) != 1 || len(page2.AvailableAuthors) != 0 {
		t.Fatalf("History page2: %+v err=%v", page2, err)
	}
	mustWrite(t, filepath.Join(repoDir, "README.md"), "# Demo Repo\nThird commit\n")
	_ = runner.Stage(ctx, repoDir, nil, true)
	_, _ = runner.Commit(ctx, repoDir, "third commit")
	if _, err := runner.History(ctx, repoDir, LogOptions{Limit: 1}, *page1.NextCursor); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict for stale history snapshot cursor, got %v", err)
	}

	// P1-10: Sanitized git errors never leak embedded credentials.
	sanitized := sanitizeGitMessage("fatal: Authentication failed for 'https://secret_token_123@github.com/org/repo.git/'")
	if strings.Contains(sanitized, "secret_token_123") {
		t.Fatalf("P1-10: credential leaked in sanitized git error: %q", sanitized)
	}
}

func TestP0_03_P0_08_P0_10_P1_08_HTTPRoutesAndWorkspaceDelete(t *testing.T) {
	ctx := context.Background()
	db := openTestStore(t)
	evBus := bus.New()
	defer evBus.Close()
	gitSub, unsub := evBus.Subscribe("workspace:git-updated", 16)
	defer unsub()

	repoDir := initTempGitRepo(t)
	wsRoot := t.TempDir()
	plat := &mockPlatform{pickedPath: "/tmp/picked-dir"}

	svc := NewService(ServiceDeps{
		Store:                db,
		Bus:                  evBus,
		Platform:             plat,
		DefaultWorkspaceRoot: wsRoot,
	})
	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)

	// P1-08: Reject "." and ".." workspace names.
	for _, badName := range []string{".", ".."} {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/workspaces",
			strings.NewReader(`{"name":"`+badName+`"}`)))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("POST /api/workspaces name=%q status=%d, want 400", badName, rec.Code)
		}
	}

	// Adopt existing git repo.
	reqBody, _ := json.Marshal(map[string]any{"name": "demo-repo", "path": repoDir})
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/workspaces", bytes.NewReader(reqBody)))
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /api/workspaces status=%d body=%s", rec.Code, rec.Body.String())
	}
	var createRes CreateWorkspaceResult
	if err := json.Unmarshal(rec.Body.Bytes(), &createRes); err != nil {
		t.Fatalf("decode create response: %v", err)
	}
	wsID := createRes.Workspace.ID
	treeID := "ws:" + wsID

	// P0-08 HTTP: omitted content MUST return 400 and NOT truncate README.md.
	recNoContent := httptest.NewRecorder()
	mux.ServeHTTP(recNoContent, httptest.NewRequest(http.MethodPut, "/api/working_trees/"+treeID+"/file",
		strings.NewReader(`{"path":"README.md"}`)))
	if recNoContent.Code != http.StatusBadRequest {
		t.Fatalf("P0-08: PUT without content status=%d, want 400", recNoContent.Code)
	}
	readmeAfter, _ := os.ReadFile(filepath.Join(repoDir, "README.md"))
	if !strings.Contains(string(readmeAfter), "Demo Repo") {
		t.Fatalf("P0-08: README.md was truncated: %q", string(readmeAfter))
	}

	// P0-08 HTTP: stale base_sha256 returns 409.
	recStale := httptest.NewRecorder()
	mux.ServeHTTP(recStale, httptest.NewRequest(http.MethodPut, "/api/working_trees/"+treeID+"/file",
		strings.NewReader(`{"path":"README.md","content":"overwritten","base_sha256":"`+strings.Repeat("0", 64)+`"}`)))
	if recStale.Code != http.StatusConflict {
		t.Fatalf("P0-08: stale base_sha256 status=%d, want 409", recStale.Code)
	}

	// P0-10 HTTP: raw HTML and SVG previews MUST carry sandbox CSP + X-Frame-Options: DENY + Referrer-Policy.
	recHTML := httptest.NewRecorder()
	mux.ServeHTTP(recHTML, httptest.NewRequest(http.MethodGet, "/api/working_trees/"+treeID+"/raw?path=report.html", nil))
	if recHTML.Code != http.StatusOK ||
		recHTML.Header().Get("Content-Security-Policy") != HTMLPreviewCSP ||
		recHTML.Header().Get("X-Frame-Options") != "DENY" ||
		recHTML.Header().Get("Referrer-Policy") != "no-referrer" ||
		recHTML.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("P0-10 HTML preview headers invalid: code=%d headers=%v", recHTML.Code, recHTML.Header())
	}

	recSVG := httptest.NewRecorder()
	mux.ServeHTTP(recSVG, httptest.NewRequest(http.MethodGet, "/api/working_trees/"+treeID+"/raw?path=diagram.svg", nil))
	if recSVG.Code != http.StatusOK ||
		recSVG.Header().Get("Content-Security-Policy") != SVGPreviewCSP ||
		recSVG.Header().Get("X-Frame-Options") != "DENY" {
		t.Fatalf("P0-10 SVG preview headers invalid: code=%d headers=%v", recSVG.Code, recSVG.Header())
	}

	// P1-08: /files returns {files, truncated}, /working_trees returns WorkingTreeListItem[],
	// /branches returns {head, base, branches}, /stage accepts {path}, pick-folder/reveal/open work.
	recFiles := httptest.NewRecorder()
	mux.ServeHTTP(recFiles, httptest.NewRequest(http.MethodGet, "/api/working_trees/"+treeID+"/files", nil))
	var filesBody struct {
		Files     []string `json:"files"`
		Truncated bool     `json:"truncated"`
	}
	if recFiles.Code != http.StatusOK || json.Unmarshal(recFiles.Body.Bytes(), &filesBody) != nil || len(filesBody.Files) == 0 {
		t.Fatalf("P1-08 /files invalid: code=%d body=%s", recFiles.Code, recFiles.Body.String())
	}

	recWTList := httptest.NewRecorder()
	mux.ServeHTTP(recWTList, httptest.NewRequest(http.MethodGet, "/api/working_trees", nil))
	var wtItems []WorkingTreeListItem
	if recWTList.Code != http.StatusOK || json.Unmarshal(recWTList.Body.Bytes(), &wtItems) != nil ||
		len(wtItems) == 0 || wtItems[0].Kind != "workspace" || wtItems[0].WorkspaceName != "demo-repo" {
		t.Fatalf("P1-08 /working_trees invalid: code=%d body=%s", recWTList.Code, recWTList.Body.String())
	}

	recWTBr := httptest.NewRecorder()
	mux.ServeHTTP(recWTBr, httptest.NewRequest(http.MethodGet, "/api/working_trees/"+treeID+"/branches", nil))
	var wtBr WorkingTreeBranchesSummary
	if recWTBr.Code != http.StatusOK || json.Unmarshal(recWTBr.Body.Bytes(), &wtBr) != nil || wtBr.Head != "main" {
		t.Fatalf("P1-08 /working_trees/:id/branches invalid: code=%d body=%s", recWTBr.Code, recWTBr.Body.String())
	}

	mustWrite(t, filepath.Join(repoDir, "stage-single.txt"), "hi\n")
	recStage := httptest.NewRecorder()
	mux.ServeHTTP(recStage, httptest.NewRequest(http.MethodPost, "/api/working_trees/"+treeID+"/stage",
		strings.NewReader(`{"path":"stage-single.txt"}`)))
	if recStage.Code != http.StatusOK {
		t.Fatalf("P1-08 stage {path} failed: code=%d body=%s", recStage.Code, recStage.Body.String())
	}

	// Platform routes pick-folder, reveal, open.
	recPick := httptest.NewRecorder()
	mux.ServeHTTP(recPick, httptest.NewRequest(http.MethodPost, "/api/workspaces/pick-folder", nil))
	if recPick.Code != http.StatusOK || !strings.Contains(recPick.Body.String(), "/tmp/picked-dir") {
		t.Fatalf("pick-folder failed: code=%d body=%s", recPick.Code, recPick.Body.String())
	}
	recRev := httptest.NewRecorder()
	mux.ServeHTTP(recRev, httptest.NewRequest(http.MethodPost, "/api/working_trees/"+treeID+"/reveal",
		strings.NewReader(`{"path":"README.md"}`)))
	if recRev.Code != http.StatusOK || !strings.HasSuffix(plat.revealed, "README.md") {
		t.Fatalf("reveal failed: code=%d revealed=%q", recRev.Code, plat.revealed)
	}
	recOpen := httptest.NewRecorder()
	mux.ServeHTTP(recOpen, httptest.NewRequest(http.MethodPost, "/api/working_trees/"+treeID+"/open",
		strings.NewReader(`{"path":"README.md","app":"Cursor"}`)))
	if recOpen.Code != http.StatusOK || plat.openedApp != "Cursor" {
		t.Fatalf("open failed: code=%d app=%q", recOpen.Code, plat.openedApp)
	}

	// External worktree format ext:<workspaceId>:<base64url(absPath)>.
	extPath := filepath.Join(t.TempDir(), "ext-wt")
	runGitCmd(t, repoDir, "worktree", "add", "-b", "worktree/ext1", extPath)
	extCanon, _ := filepath.EvalSymlinks(extPath)
	validExtID := FormatExtTreeID(wsID, extCanon)
	recExtOK := httptest.NewRecorder()
	mux.ServeHTTP(recExtOK, httptest.NewRequest(http.MethodGet, "/api/working_trees/"+validExtID+"/changed", nil))
	if recExtOK.Code != http.StatusOK {
		t.Fatalf("P1-08 valid ext id failed: code=%d body=%s", recExtOK.Code, recExtOK.Body.String())
	}
	forgedExtID := "ext:" + wsID + ":" + base64.RawURLEncoding.EncodeToString([]byte(t.TempDir()))
	recExtBad := httptest.NewRecorder()
	mux.ServeHTTP(recExtBad, httptest.NewRequest(http.MethodGet, "/api/working_trees/"+forgedExtID+"/tree", nil))
	if recExtBad.Code != http.StatusNotFound {
		t.Fatalf("forged ext id status=%d, want 404", recExtBad.Code)
	}

	// Branch create emits workspace:git-updated on bus.
	recBr := httptest.NewRecorder()
	mux.ServeHTTP(recBr, httptest.NewRequest(http.MethodPost, "/api/workspaces/"+wsID+"/branches",
		strings.NewReader(`{"name":"feat/bus-test"}`)))
	if recBr.Code != http.StatusOK {
		t.Fatalf("POST branches failed: %d %s", recBr.Code, recBr.Body.String())
	}
	select {
	case ev := <-gitSub:
		if ev.Topic != "workspace:git-updated" {
			t.Fatalf("unexpected topic: %s", ev.Topic)
		}
	default:
		t.Fatalf("expected workspace:git-updated event")
	}

	// Concurrent reads under -race.
	var wg sync.WaitGroup
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r := httptest.NewRecorder()
			mux.ServeHTTP(r, httptest.NewRequest(http.MethodGet, "/api/working_trees/"+treeID+"/history", nil))
			if r.Code != http.StatusOK {
				t.Errorf("concurrent history status=%d body=%s", r.Code, r.Body.String())
			}
		}()
	}
	wg.Wait()

	// P0-03: Deleting workspace preserves sessions, turns, events, and artifacts with workspace_id IS NULL!
	sess, err := db.Sessions().Create(ctx, storage.Session{
		ID:          "sess-preserve",
		WorkspaceID: &wsID,
		Executor:    "claude",
		Name:        strPtr("Preserve Me"),
	})
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	_, err = db.Writer().ExecContext(ctx, `
		INSERT INTO turns (id, session_id, turn_number, status, input_json) VALUES ('t-p1', ?, 1, 'completed', '[]');
		INSERT INTO events (id, session_id, turn_id, call_id, type, data, sequence) VALUES ('e-p1', ?, 't-p1', 'c1', 'assistant.message', '{"text":"keep"}', 1);
		INSERT INTO event_artifacts (id, mime_type, format, encoding, byte_length, stored_size, chunk_count) VALUES ('sha256:keep', 'text/plain', 'text', 'identity', 4, 4, 1);
		INSERT INTO event_artifact_links (event_id, artifact_id, path) VALUES ('e-p1', 'sha256:keep', '$.body');
	`, sess.ID, sess.ID)
	if err != nil {
		t.Fatalf("seed turn/event/artifact: %v", err)
	}

	recDel := httptest.NewRecorder()
	mux.ServeHTTP(recDel, httptest.NewRequest(http.MethodDelete, "/api/workspaces/"+wsID, nil))
	if recDel.Code != http.StatusOK {
		t.Fatalf("DELETE workspace status=%d body=%s", recDel.Code, recDel.Body.String())
	}

	// Assert session, turn, event, and artifact ALL survived with workspace_id == nil!
	gotSess, err := db.Sessions().Get(ctx, sess.ID)
	if err != nil {
		t.Fatalf("P0-03: session was deleted on workspace delete: %v", err)
	}
	if gotSess.WorkspaceID != nil {
		t.Fatalf("P0-03: expected session.WorkspaceID == nil, got %v", *gotSess.WorkspaceID)
	}
	var turnCnt, evCnt, artCnt int
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM turns WHERE id = 't-p1'`).Scan(&turnCnt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM events WHERE id = 'e-p1'`).Scan(&evCnt)
	_ = db.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM event_artifacts WHERE id = 'sha256:keep'`).Scan(&artCnt)
	if turnCnt != 1 || evCnt != 1 || artCnt != 1 {
		t.Fatalf("P0-03: history lost after workspace delete: turns=%d events=%d artifacts=%d", turnCnt, evCnt, artCnt)
	}
}

// R2-12: Verifies exact TS GitHistoryPage shape (items/nextCursor/availableRefs/availableAuthors),
// lastturn scope filtering (never falling through to all), default diff including staged changes,
// AND executes the ACTUAL packages/web/src/api.ts loadGitHistory & loadChanged against a live server!
func TestR2_12_GitHistoryShapeLastTurnFilterDefaultStagedDiffAndRealWebApiTS(t *testing.T) {
	ctx := context.Background()
	repoDir := initTempGitRepo(t)
	// Add a second commit so history pagination returns page 1 + page 2!
	if err := os.WriteFile(filepath.Join(repoDir, "b.txt"), []byte("commit two\n"), 0o600); err != nil {
		t.Fatalf("write b.txt: %v", err)
	}
	runGitCmd(t, repoDir, "add", "b.txt")
	runGitCmd(t, repoDir, "commit", "-m", "second commit")

	// Stage a change to README.md (staged ONLY — clean worktree vs index!) to verify default diff includes staged changes!
	if err := os.WriteFile(filepath.Join(repoDir, "README.md"), []byte("# Staged Change Only\n"), 0o600); err != nil {
		t.Fatalf("modify README.md: %v", err)
	}
	runGitCmd(t, repoDir, "add", "README.md")

	// Also modify b.txt unstaged so working-tree `all` has 2 files while `lastturn` has ONLY turn-touched file!
	if err := os.WriteFile(filepath.Join(repoDir, "b.txt"), []byte("unrelated unstaged edit\n"), 0o600); err != nil {
		t.Fatalf("modify b.txt: %v", err)
	}

	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "ws-r2-12.db")})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()

	svc := NewService(ServiceDeps{Store: db})
	wsRes, err := svc.CreateWorkspace(ctx, CreateWorkspaceInput{Name: "r2repo", Path: repoDir})
	if err != nil {
		t.Fatalf("CreateWorkspace: %v", err)
	}
	wsID := wsRes.Workspace.ID
	sessName := "Turn Session"
	sess, err := db.Sessions().Create(ctx, storage.Session{
		ID:          "sess-r2-12",
		WorkspaceID: &wsID,
		Executor:    "claude",
		Name:        &sessName,
	})
	if err != nil {
		t.Fatalf("create session: %v", err)
	}
	_, _ = db.Writer().ExecContext(ctx, `INSERT INTO turns (id, session_id, turn_number, status, input_json, config_json) VALUES ('turn-r2-1', ?, 1, 'completed', '[]', '{}')`, sess.ID)
	_, _ = db.Writer().ExecContext(ctx, `
		INSERT INTO events (id, session_id, turn_id, call_id, type, data, sequence)
		VALUES ('ev-fc-1', ?, 'turn-r2-1', 'c1', 'file_change',
			'{"files":[{"path":"README.md","kind":"update","added":1,"removed":1}],"diff":"diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-# Hello\n+# Turn Patch\n"}', 1)
	`, sess.ID)

	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	// 1. Default diff (no scope / scope=all) MUST include the staged-only change to README.md!
	diffResp, err := http.Get(srv.URL + "/api/working_trees/ws:" + wsID + "/diff?path=README.md")
	if err != nil {
		t.Fatalf("GET default diff: %v", err)
	}
	var diffObj struct {
		Diff string `json:"diff"`
	}
	_ = json.NewDecoder(diffResp.Body).Decode(&diffObj)
	diffResp.Body.Close()
	if diffResp.StatusCode != http.StatusOK || !strings.Contains(diffObj.Diff, "+# Staged Change Only") {
		t.Fatalf("R2-12: default diff omitted staged change! status=%d diff=%q", diffResp.StatusCode, diffObj.Diff)
	}

	// 2. scope=lastturn without session returns [] (NEVER falls through to working-tree `all`!).
	emptyLTResp, err := http.Get(srv.URL + "/api/working_trees/ws:" + wsID + "/changed?scope=lastturn")
	if err != nil {
		t.Fatalf("GET lastturn no session: %v", err)
	}
	var emptyLT []ChangedFile
	_ = json.NewDecoder(emptyLTResp.Body).Decode(&emptyLT)
	emptyLTResp.Body.Close()
	if emptyLTResp.StatusCode != http.StatusOK || len(emptyLT) != 0 {
		t.Fatalf("R2-12: lastturn without session fell through to all! got %+v", emptyLT)
	}

	// 3. scope=lastturn WITH session returns ONLY README.md (excluding unstaged b.txt!) and serves turn patch!
	ltDiffResp, err := http.Get(srv.URL + "/api/working_trees/ws:" + wsID + "/diff?scope=lastturn&session=" + sess.ID + "&turn=1&path=README.md")
	if err != nil {
		t.Fatalf("GET lastturn diff: %v", err)
	}
	var ltDiffObj struct {
		Diff string `json:"diff"`
	}
	_ = json.NewDecoder(ltDiffResp.Body).Decode(&ltDiffObj)
	ltDiffResp.Body.Close()
	if !strings.Contains(ltDiffObj.Diff, "+# Turn Patch") {
		t.Fatalf("R2-12: lastturn diff did not serve persisted turn patch: %q", ltDiffObj.Diff)
	}

	// 4. Execute the ACTUAL packages/web/src/api.ts loadGitHistory & loadChanged directly against live srv.URL!
	nodeBin := "/Applications/Gian.app/Contents/Resources/runtime/node"
	if _, err := os.Stat(nodeBin); err != nil {
		found, lookErr := exec.LookPath("node")
		if lookErr != nil {
			t.Skip("node binary not available")
		}
		nodeBin = found
	}
	wd, _ := os.Getwd()
	repoRoot := filepath.Clean(filepath.Join(wd, "..", "..", "..", ".."))
	webApiTS := filepath.Join(repoRoot, "packages", "web", "src", "api.ts")
	sharedSrcDir := filepath.Join(repoRoot, "packages", "shared", "src")
	if _, err := os.Stat(webApiTS); err != nil {
		t.Skipf("packages/web/src/api.ts not found at %s", webApiTS)
	}

	script := `
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [baseUrl, webApiPath, sharedDir, treeId, sessionId] = process.argv.slice(1);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@gian/shared') return { shortCircuit: true, url: 'gian-shared-virtual:' };
    if (specifier.endsWith('.js') && (specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
      const tsUrl = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
      if (existsSync(fileURLToPath(tsUrl))) return { shortCircuit: true, url: tsUrl.href };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'gian-shared-virtual:') {
      const mods = ['context.ts', 'search.ts', 'translation.ts', 'web.ts', 'runtime-contracts.ts', 'inbox.ts'];
      const src = mods.map(m => 'export * from ' + JSON.stringify(pathToFileURL(sharedDir + '/' + m).href) + ';').join('\n');
      return { shortCircuit: true, format: 'module', source: src };
    }
    return nextLoad(url, context);
  },
});

const origFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const u = typeof input === 'string' && input.startsWith('/') ? baseUrl + input : input;
  return origFetch(u, init);
};

const api = await import(pathToFileURL(webApiPath).href);

// Exercise REAL packages/web/src/api.ts loadGitHistory (page 1 & page 2)!
const p1 = await api.loadGitHistory(treeId, { limit: 1 });
if (!Array.isArray(p1.items) || p1.items.length !== 1 || !p1.nextCursor || !p1.snapshot || !p1.headSha
  || !Array.isArray(p1.availableRefs) || p1.availableRefs.length === 0
  || !Array.isArray(p1.availableAuthors) || p1.availableAuthors.length === 0
  || typeof p1.items[0].author?.email !== 'string' || typeof p1.items[0].authoredAt !== 'string'
  || typeof p1.items[0].committedAt !== 'string' || !Array.isArray(p1.items[0].refs)) {
  throw new Error('loadGitHistory page 1 failed GitHistoryPage contract: ' + JSON.stringify(p1));
}
const p2 = await api.loadGitHistory(treeId, { limit: 1, cursor: p1.nextCursor });
if (!Array.isArray(p2.items) || p2.items.length !== 1 || p2.availableAuthors.length !== 0) {
  throw new Error('loadGitHistory page 2 failed GitHistoryPage contract: ' + JSON.stringify(p2));
}

// Exercise REAL packages/web/src/api.ts loadChanged for 'all' and 'lastturn'!
const allChanged = await api.loadChanged(treeId, 'all');
if (!Array.isArray(allChanged) || allChanged.length < 2) {
  throw new Error('loadChanged(all) expected >= 2 files, got: ' + JSON.stringify(allChanged));
}
const lastTurnChanged = await api.loadChanged(treeId, 'lastturn', null, null, sessionId, 1);
if (!Array.isArray(lastTurnChanged) || lastTurnChanged.length !== 1 || lastTurnChanged[0].path !== 'README.md') {
  throw new Error('loadChanged(lastturn) failed: ' + JSON.stringify(lastTurnChanged));
}
console.log('REAL_WEB_API_TS_GIT_VALIDATED_OK');
`
	cmd := exec.Command(nodeBin, "--experimental-transform-types", "--input-type=module", "-e", script,
		srv.URL, webApiTS, sharedSrcDir, "ws:"+wsID, sess.ID)
	out, err := cmd.CombinedOutput()
	if err != nil || !strings.Contains(string(out), "REAL_WEB_API_TS_GIT_VALIDATED_OK") {
		t.Fatalf("REAL packages/web/src/api.ts validation failed: err=%v\noutput:\n%s", err, string(out))
	}
}

// TestR3_12_MultiFileLastTurnDiffSplitAndRootAttribution reproduces Codex Round 3 R2-12 probe:
//  1. Multi-file lastturn event with combined unified diff splits per file so requesting file 1
//     returns ONLY file 1's patch and requesting file 2 returns ONLY file 2's patch.
//  2. Cross-worktree cwd preserves exact root attribution in changed list and diff lookup.
func TestR3_12_MultiFileLastTurnDiffSplitAndRootAttribution(t *testing.T) {
	ctx := context.Background()
	repo := initTempGitRepo(t)
	otherRoot := t.TempDir()
	db := openTestStore(t)

	svc := NewService(ServiceDeps{Store: db})
	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)

	wsRec, err := svc.CreateWorkspace(ctx, CreateWorkspaceInput{Path: repo, Name: "MultiFileWS"})
	if err != nil {
		t.Fatalf("CreateWorkspace: %v", err)
	}
	wsID := wsRec.Workspace.ID
	sess, err := db.Sessions().Create(ctx, storage.Session{
		WorkspaceID: &wsID,
		Executor:    "claude",
		Name:        strPtr("MultiFileLastTurn"),
	})
	if err != nil {
		t.Fatalf("Create session: %v", err)
	}

	combinedDiff := strings.Join([]string{
		"diff --git a/alpha.txt b/alpha.txt",
		"index 1111111..2222222 100644",
		"--- a/alpha.txt",
		"+++ b/alpha.txt",
		"@@ -1 +1 @@",
		"-alpha-old",
		"+alpha-only-line",
		"diff --git a/beta.txt b/beta.txt",
		"index 3333333..4444444 100644",
		"--- a/beta.txt",
		"+++ b/beta.txt",
		"@@ -1 +1 @@",
		"-beta-old",
		"+beta-only-line",
		"",
	}, "\n")
	crossDiff := strings.Join([]string{
		"diff --git a/sub/shared.txt b/sub/shared.txt",
		"index 5555555..6666666 100644",
		"--- a/sub/shared.txt",
		"+++ b/sub/shared.txt",
		"@@ -1 +1 @@",
		"-cross-old",
		"+cross-root-only-line",
		"",
	}, "\n")

	ev1Data, _ := json.Marshal(map[string]any{
		"cwd": repo,
		"files": []map[string]any{
			{"path": "alpha.txt", "kind": "update", "added": 1, "removed": 1},
			{"path": "beta.txt", "kind": "update", "added": 1, "removed": 1},
		},
		"diff": combinedDiff,
	})
	ev2Data, _ := json.Marshal(map[string]any{
		"cwd": otherRoot,
		"files": []map[string]any{
			{"path": filepath.Join(otherRoot, "sub", "shared.txt"), "kind": "update", "added": 1, "removed": 1},
		},
		"diff": crossDiff,
	})

	_, err = db.Writer().ExecContext(ctx, `
		INSERT INTO turns (id, session_id, turn_number, status, input_json)
		VALUES ('turn-multi', ?, 1, 'completed', '[]');
		INSERT INTO events (id, session_id, turn_id, call_id, type, data, sequence, created_at)
		VALUES
			('ev-m1', ?, 'turn-multi', 'c1', 'file_change', ?, 1, '2026-10-05T10:00:00Z'),
			('ev-m2', ?, 'turn-multi', 'c2', 'file_change', ?, 2, '2026-10-05T10:00:01Z');
	`, sess.ID, sess.ID, string(ev1Data), sess.ID, string(ev2Data))
	if err != nil {
		t.Fatalf("seed multi-file events: %v", err)
	}

	// 1. Changed list includes all 3 entries with exact root attribution on cross-tree file!
	recChg := httptest.NewRecorder()
	mux.ServeHTTP(recChg, httptest.NewRequest(http.MethodGet,
		"/api/working_trees/ws:"+wsID+"/changed?scope=lastturn&session="+sess.ID+"&turn=1", nil))
	if recChg.Code != http.StatusOK {
		t.Fatalf("changed lastturn failed: %d %s", recChg.Code, recChg.Body.String())
	}
	var changedFiles []ChangedFile
	if err := json.Unmarshal(recChg.Body.Bytes(), &changedFiles); err != nil || len(changedFiles) != 3 {
		t.Fatalf("expected 3 changed files, got %+v err=%v", changedFiles, err)
	}
	canonOtherRoot := canonicalPathBestEffort(otherRoot)
	foundCrossRoot := false
	for _, f := range changedFiles {
		if f.Path == "sub/shared.txt" && f.Root == canonOtherRoot {
			foundCrossRoot = true
		}
	}
	if !foundCrossRoot {
		t.Fatalf("expected cross-root attribution root=%q on sub/shared.txt, got %+v", canonOtherRoot, changedFiles)
	}

	// 2. Requesting diff for alpha.txt returns ONLY alpha.txt's patch (NOT beta.txt)!
	recAlpha := httptest.NewRecorder()
	mux.ServeHTTP(recAlpha, httptest.NewRequest(http.MethodGet,
		"/api/working_trees/ws:"+wsID+"/diff?scope=lastturn&session="+sess.ID+"&turn=1&path=alpha.txt", nil))
	var alphaDiff struct {
		Diff string `json:"diff"`
	}
	if recAlpha.Code != http.StatusOK || json.Unmarshal(recAlpha.Body.Bytes(), &alphaDiff) != nil {
		t.Fatalf("alpha diff failed: %d %s", recAlpha.Code, recAlpha.Body.String())
	}
	if !strings.Contains(alphaDiff.Diff, "+alpha-only-line") || strings.Contains(alphaDiff.Diff, "beta-only-line") || strings.Contains(alphaDiff.Diff, "beta.txt") {
		t.Fatalf("R2-12 alpha.txt diff leaked beta.txt patch! got:\n%s", alphaDiff.Diff)
	}

	// 3. Requesting diff for beta.txt returns ONLY beta.txt's patch (NOT alpha.txt)!
	recBeta := httptest.NewRecorder()
	mux.ServeHTTP(recBeta, httptest.NewRequest(http.MethodGet,
		"/api/working_trees/ws:"+wsID+"/diff?scope=lastturn&session="+sess.ID+"&turn=1&path=beta.txt", nil))
	var betaDiff struct {
		Diff string `json:"diff"`
	}
	if recBeta.Code != http.StatusOK || json.Unmarshal(recBeta.Body.Bytes(), &betaDiff) != nil {
		t.Fatalf("beta diff failed: %d %s", recBeta.Code, recBeta.Body.String())
	}
	if !strings.Contains(betaDiff.Diff, "+beta-only-line") || strings.Contains(betaDiff.Diff, "alpha-only-line") || strings.Contains(betaDiff.Diff, "alpha.txt") {
		t.Fatalf("R2-12 beta.txt diff leaked alpha.txt patch! got:\n%s", betaDiff.Diff)
	}

	// 4. Requesting diff for cross-root file with root=... returns ONLY cross-root patch!
	recCross := httptest.NewRecorder()
	mux.ServeHTTP(recCross, httptest.NewRequest(http.MethodGet,
		"/api/working_trees/ws:"+wsID+"/diff?scope=lastturn&session="+sess.ID+"&turn=1&path=sub/shared.txt&root="+otherRoot, nil))
	var crossDiffResp struct {
		Diff string `json:"diff"`
	}
	if recCross.Code != http.StatusOK || json.Unmarshal(recCross.Body.Bytes(), &crossDiffResp) != nil {
		t.Fatalf("cross diff failed: %d %s", recCross.Code, recCross.Body.String())
	}
	if !strings.Contains(crossDiffResp.Diff, "+cross-root-only-line") || !strings.Contains(crossDiffResp.Diff, "diff --git a/sub/shared.txt b/sub/shared.txt") {
		t.Fatalf("R2-12 cross-root diff mismatch! got:\n%s", crossDiffResp.Diff)
	}
}

// TestR4_11_WorkspaceMutationTransactionalSearchInvalidation reproduces Codex Round 4 R2-11:
// search backfill invalidation runs INSIDE the workspace write transaction (create/update/delete),
// so an injected failure rolls back the workspace mutation completely instead of leaving an
// unindexed workspace behind with search.backfill_complete='1'!
func TestR4_11_WorkspaceMutationTransactionalSearchInvalidation(t *testing.T) {
	ctx := context.Background()
	db := openTestStore(t)
	svc := NewService(ServiceDeps{Store: db})

	// Seed an initial workspace + mark search backfill complete ('1').
	ws1Dir := t.TempDir()
	ws1, err := svc.CreateWorkspace(ctx, CreateWorkspaceInput{Path: ws1Dir, Name: "InitialWS"})
	if err != nil {
		t.Fatalf("create initial ws: %v", err)
	}
	if err := db.Settings().SetRaw(ctx, "search.backfill_complete", "1"); err != nil {
		t.Fatalf("set backfill_complete=1: %v", err)
	}

	// Install real SQLite trigger aborting search.backfill_complete writes (INSERT or UPDATE)!
	if _, err := db.Writer().ExecContext(ctx, `
		CREATE TRIGGER fail_search_invalidate_upd
		BEFORE UPDATE ON config
		WHEN NEW.key = 'search.backfill_complete'
		BEGIN
			SELECT RAISE(ABORT, 'injected search invalidation failure');
		END;
	`); err != nil {
		t.Fatalf("install trigger: %v", err)
	}

	// 1. CreateWorkspace MUST fail and roll back (0 new workspaces committed)!
	ws2Dir := t.TempDir()
	if _, err := svc.CreateWorkspace(ctx, CreateWorkspaceInput{Path: ws2Dir, Name: "RollbackWS"}); err == nil {
		t.Fatalf("R2-11 CreateWorkspace should fail when transactional search invalidation fails")
	}
	list, err := db.Workspaces().List(ctx)
	if err != nil || len(list) != 1 || list[0].ID != ws1.Workspace.ID {
		t.Fatalf("R2-11 CreateWorkspace was NOT rolled back! list=%+v err=%v", list, err)
	}

	// 2. Update MUST fail and roll back (name stays "InitialWS")!
	newName := "ShouldNotPersist"
	if _, err := db.Workspaces().Update(ctx, ws1.Workspace.ID, &newName, nil, 1); err == nil {
		t.Fatalf("R2-11 Workspace Update should fail when transactional search invalidation fails")
	}
	got1, _ := db.Workspaces().Get(ctx, ws1.Workspace.ID)
	if got1.Name != "InitialWS" {
		t.Fatalf("R2-11 Workspace Update was NOT rolled back! name=%q", got1.Name)
	}

	// 3. Delete MUST fail and roll back (ws1 still exists)!
	if err := db.Workspaces().Delete(ctx, ws1.Workspace.ID); err == nil {
		t.Fatalf("R2-11 Workspace Delete should fail when transactional search invalidation fails")
	}
	if _, err := db.Workspaces().Get(ctx, ws1.Workspace.ID); err != nil {
		t.Fatalf("R2-11 Workspace Delete was NOT rolled back! err=%v", err)
	}

	// Drop trigger -> CreateWorkspace succeeds AND atomically sets search.backfill_complete = '0'!
	_, _ = db.Writer().ExecContext(ctx, `DROP TRIGGER fail_search_invalidate_upd`)
	if _, err := svc.CreateWorkspace(ctx, CreateWorkspaceInput{Path: ws2Dir, Name: "CommittedWS"}); err != nil {
		t.Fatalf("CreateWorkspace after dropping trigger: %v", err)
	}
	if val, ok, err := db.Settings().GetRaw(ctx, "search.backfill_complete"); err != nil || !ok || val != "0" {
		t.Fatalf("expected search.backfill_complete='0' after workspace create, got val=%q ok=%v err=%v", val, ok, err)
	}
}

// TestR4_12_CrossRootExternalTrueParityWithRealWebApiTS reproduces Codex Round 4 R2-12:
// cross-root lastturn entries emit external:true (and legacy no-cwd git repo fallback resolves
// source root cleanly), validated directly via REAL packages/web/src/api.ts loadChanged!
func TestR4_12_CrossRootExternalTrueParityWithRealWebApiTS(t *testing.T) {
	ctx := context.Background()
	repo := initTempGitRepo(t)
	otherRoot := t.TempDir()
	otherGitRepo := initTempGitRepo(t)
	_ = os.WriteFile(filepath.Join(otherGitRepo, "legacy.txt"), []byte("legacy\n"), 0o600)

	db := openTestStore(t)
	svc := NewService(ServiceDeps{Store: db})
	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	wsRec, err := svc.CreateWorkspace(ctx, CreateWorkspaceInput{Path: repo, Name: "ExtFlagWS"})
	if err != nil {
		t.Fatalf("CreateWorkspace: %v", err)
	}
	wsID := wsRec.Workspace.ID
	sess, err := db.Sessions().Create(ctx, storage.Session{
		WorkspaceID: &wsID,
		Executor:    "claude",
		Name:        strPtr("ExtFlagSession"),
	})
	if err != nil {
		t.Fatalf("Create session: %v", err)
	}

	evLocal, _ := json.Marshal(map[string]any{
		"cwd":   repo,
		"files": []map[string]any{{"path": "local.txt", "kind": "update", "added": 1, "removed": 0}},
		"diff":  "diff --git a/local.txt b/local.txt\n--- a/local.txt\n+++ b/local.txt\n@@ -1 +1 @@\n-a\n+b\n",
	})
	evCross, _ := json.Marshal(map[string]any{
		"cwd":   otherRoot,
		"files": []map[string]any{{"path": filepath.Join(otherRoot, "sub", "shared.txt"), "kind": "update", "added": 2, "removed": 0}},
		"diff":  "diff --git a/sub/shared.txt b/sub/shared.txt\n--- a/sub/shared.txt\n+++ b/sub/shared.txt\n@@ -1 +1 @@\n-x\n+y\n",
	})
	// Legacy event with NO cwd pointing to an existing git repository outside viewed repo!
	evLegacyNoCwd, _ := json.Marshal(map[string]any{
		"files": []map[string]any{{"path": filepath.Join(otherGitRepo, "legacy.txt"), "kind": "update", "added": 1, "removed": 0}},
		"diff":  "diff --git a/legacy.txt b/legacy.txt\n--- a/legacy.txt\n+++ b/legacy.txt\n@@ -1 +1 @@\n-o\n+n\n",
	})

	_, err = db.Writer().ExecContext(ctx, `
		INSERT INTO turns (id, session_id, turn_number, status, input_json)
		VALUES ('turn-ext', ?, 1, 'completed', '[]');
		INSERT INTO events (id, session_id, turn_id, call_id, type, data, sequence, created_at)
		VALUES
			('ev-e1', ?, 'turn-ext', 'c1', 'file_change', ?, 1, '2026-10-05T10:00:00Z'),
			('ev-e2', ?, 'turn-ext', 'c2', 'file_change', ?, 2, '2026-10-05T10:00:01Z'),
			('ev-e3', ?, 'turn-ext', 'c3', 'file_change', ?, 3, '2026-10-05T10:00:02Z');
	`, sess.ID, sess.ID, string(evLocal), sess.ID, string(evCross), sess.ID, string(evLegacyNoCwd))
	if err != nil {
		t.Fatalf("seed events: %v", err)
	}

	canonOtherRoot := canonicalPathBestEffort(otherRoot)
	canonOtherGit := canonicalPathBestEffort(otherGitRepo)

	nodeBin := "/Applications/Gian.app/Contents/Resources/runtime/node"
	if _, err := os.Stat(nodeBin); err != nil {
		found, lerr := exec.LookPath("node")
		if lerr != nil {
			t.Skip("node not available")
		}
		nodeBin = found
	}
	wd, _ := os.Getwd()
	repoRoot := filepath.Clean(filepath.Join(wd, "..", "..", "..", ".."))
	webApiTS := filepath.Join(repoRoot, "packages", "web", "src", "api.ts")
	sharedSrcDir := filepath.Join(repoRoot, "packages", "shared", "src")

	script := `
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [baseUrl, webApiPath, sharedDir, treeId, sessionId, wantOtherRoot, wantOtherGit] = process.argv.slice(1);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@gian/shared') return { shortCircuit: true, url: 'gian-shared-virtual:' };
    if (specifier.endsWith('.js') && (specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
      const tsUrl = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
      if (existsSync(fileURLToPath(tsUrl))) return { shortCircuit: true, url: tsUrl.href };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'gian-shared-virtual:') {
      const mods = ['context.ts', 'search.ts', 'translation.ts', 'web.ts', 'runtime-contracts.ts', 'inbox.ts'];
      const src = mods.map(m => 'export * from ' + JSON.stringify(pathToFileURL(sharedDir + '/' + m).href) + ';').join('\n');
      return { shortCircuit: true, format: 'module', source: src };
    }
    return nextLoad(url, context);
  },
});

const origFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const u = typeof input === 'string' && input.startsWith('/') ? baseUrl + input : input;
  return origFetch(u, init);
};

const api = await import(pathToFileURL(webApiPath).href);
const entries = await api.loadChanged(treeId, 'lastturn', null, null, sessionId, 1);
if (!Array.isArray(entries) || entries.length !== 3) {
  throw new Error('expected 3 entries, got: ' + JSON.stringify(entries));
}
const local = entries.find(e => e.path === 'local.txt');
const cross = entries.find(e => e.path === 'sub/shared.txt');
const legacy = entries.find(e => e.path === 'legacy.txt');
if (!local || local.external !== undefined || local.root !== undefined) {
  throw new Error('local entry unexpected external/root: ' + JSON.stringify(local));
}
if (!cross || cross.external !== true || cross.root !== wantOtherRoot) {
  throw new Error('cross entry missing external:true or root: ' + JSON.stringify(cross));
}
if (!legacy || legacy.external !== true || legacy.root !== wantOtherGit) {
  throw new Error('legacy no-cwd entry failed fallback root/external:true: ' + JSON.stringify(legacy));
}
console.log('CROSS_ROOT_EXTERNAL_TRUE_WEB_API_OK');
`
	cmd := exec.Command(nodeBin, "--experimental-transform-types", "--input-type=module", "-e", script,
		srv.URL, webApiTS, sharedSrcDir, "ws:"+wsID, sess.ID, canonOtherRoot, canonOtherGit)
	out, err := cmd.CombinedOutput()
	if err != nil || !strings.Contains(string(out), "CROSS_ROOT_EXTERNAL_TRUE_WEB_API_OK") {
		t.Fatalf("REAL packages/web/src/api.ts cross-root external:true validation failed: err=%v\nout=%s", err, string(out))
	}
}
