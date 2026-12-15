package workspace

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

func TestP1R2_BUG03_CommitDetailReachabilityAndDiffContract(t *testing.T) {
	ctx := context.Background()
	repoDir := t.TempDir()
	runner := NewGitRunner(4)

	runGit := func(args ...string) {
		t.Helper()
		if _, stderr, err := runner.Run(ctx, repoDir, 10*time.Second, args...); err != nil {
			t.Fatalf("git %v failed: %v stderr=%s", args, err, string(stderr))
		}
	}
	runGit("init", "-b", "main")
	runGit("config", "user.name", "Alice Tester")
	runGit("config", "user.email", "alice@example.com")

	if err := os.WriteFile(filepath.Join(repoDir, "hello.txt"), []byte("line 1\nline 2\nline 3\n"), 0o644); err != nil {
		t.Fatalf("write hello.txt: %v", err)
	}
	runGit("add", "hello.txt")
	rootSHA, err := runner.Commit(ctx, repoDir, "Initial commit with hello")
	if err != nil {
		t.Fatalf("root commit: %v", err)
	}

	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "ws.db")})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	svc := NewService(ServiceDeps{Store: db, Git: runner})
	wsRec, err := svc.CreateWorkspace(ctx, CreateWorkspaceInput{Name: "scratch-repo", Path: repoDir})
	if err != nil {
		t.Fatalf("CreateWorkspace: %v", err)
	}
	treeID := "ws:" + wsRec.Workspace.ID

	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)

	// 1. GET /api/working_trees/{id}/history/{sha}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/working_trees/"+treeID+"/history/"+rootSHA, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("commit detail status=%d body=%s", rec.Code, rec.Body.String())
	}
	var detail struct {
		SHA         string `json:"sha"`
		Author      struct {
			Name  string `json:"name"`
			Email string `json:"email"`
		} `json:"author"`
		AuthoredAt  string `json:"authoredAt"`
		CommittedAt string `json:"committedAt"`
		Subject     string `json:"subject"`
		Base        string `json:"base"`
		IsRoot      bool   `json:"isRoot"`
		IsMerge     bool   `json:"isMerge"`
		Files       []struct {
			Path    string `json:"path"`
			Status  string `json:"status"`
			Added   int    `json:"added"`
			Removed int    `json:"removed"`
			Binary  bool   `json:"binary"`
		} `json:"files"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &detail); err != nil {
		t.Fatalf("unmarshal detail: %v body=%s", err, rec.Body.String())
	}
	if detail.Author.Name != "Alice Tester" || detail.Author.Email != "alice@example.com" {
		t.Fatalf("unexpected author: %+v", detail.Author)
	}
	if _, err := time.Parse(time.RFC3339, detail.CommittedAt); err != nil {
		t.Fatalf("invalid committedAt %q: %v", detail.CommittedAt, err)
	}
	if !detail.IsRoot || detail.IsMerge || detail.Base == "" {
		t.Fatalf("unexpected root flags/base: isRoot=%v isMerge=%v base=%q", detail.IsRoot, detail.IsMerge, detail.Base)
	}
	if len(detail.Files) != 1 || detail.Files[0].Path != "hello.txt" || detail.Files[0].Status != "added" || detail.Files[0].Added != 3 || detail.Files[0].Removed != 0 {
		t.Fatalf("unexpected files: %+v", detail.Files)
	}

	// 2. GET /api/working_trees/{id}/history/{sha}/reachability
	recReach := httptest.NewRecorder()
	mux.ServeHTTP(recReach, httptest.NewRequest(http.MethodGet, "/api/working_trees/"+treeID+"/history/"+rootSHA+"/reachability", nil))
	if recReach.Code != http.StatusOK {
		t.Fatalf("reachability status=%d body=%s", recReach.Code, recReach.Body.String())
	}
	var reach struct {
		SHA       string `json:"sha"`
		Reachable bool   `json:"reachable"`
	}
	if err := json.Unmarshal(recReach.Body.Bytes(), &reach); err != nil || reach.SHA != rootSHA || !reach.Reachable {
		t.Fatalf("unexpected reachability: %+v err=%v body=%s", reach, err, recReach.Body.String())
	}

	// 3. GET /api/working_trees/{id}/history/{sha}/diff?path=hello.txt
	recDiff := httptest.NewRecorder()
	mux.ServeHTTP(recDiff, httptest.NewRequest(http.MethodGet, "/api/working_trees/"+treeID+"/history/"+rootSHA+"/diff?path=hello.txt", nil))
	if recDiff.Code != http.StatusOK {
		t.Fatalf("commit diff status=%d body=%s", recDiff.Code, recDiff.Body.String())
	}
	var fdiff struct {
		SHA       string `json:"sha"`
		Base      string `json:"base"`
		Path      string `json:"path"`
		Diff      string `json:"diff"`
		Truncated bool   `json:"truncated"`
	}
	if err := json.Unmarshal(recDiff.Body.Bytes(), &fdiff); err != nil || fdiff.SHA != rootSHA || fdiff.Base == "" || fdiff.Path != "hello.txt" || fdiff.Diff == "" {
		t.Fatalf("unexpected commit file diff: %+v err=%v body=%s", fdiff, err, recDiff.Body.String())
	}
}
