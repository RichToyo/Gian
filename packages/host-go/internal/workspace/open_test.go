package workspace

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

type recordingPlatform struct {
	mockPlatform
	ranCommand string
	ranArgs    []string
}

func (r *recordingPlatform) RunCommand(_ context.Context, command string, args []string) error {
	r.ranCommand = command
	r.ranArgs = append([]string(nil), args...)
	return nil
}

func (r *recordingPlatform) reset() {
	r.revealed = ""
	r.opened = ""
	r.openedApp = ""
	r.ranCommand = ""
	r.ranArgs = nil
}

func TestOpenEndpoints_BuiltinsEditorsAppsAndAbsolutePaths(t *testing.T) {
	ctx := context.Background()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(t.TempDir(), "open-test.db")})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()

	// Configure an external editor with {path} placeholder and one without.
	if _, err := db.Settings().Patch(ctx, map[string]any{
		"external_editors": []any{
			map[string]any{
				"id":      "ed-vscode",
				"name":    "Visual Studio Code",
				"command": "open",
				"args":    []any{"-a", "Visual Studio Code", "{path}"},
			},
			map[string]any{
				"id":      "ed-cli",
				"name":    "Custom CLI",
				"command": "my-editor",
				"args":    []any{"--wait"},
			},
		},
	}); err != nil {
		t.Fatalf("patch external_editors: %v", err)
	}

	wsDir := t.TempDir()
	mustWrite(t, filepath.Join(wsDir, "README.md"), "# Hello\n")
	mustWrite(t, filepath.Join(wsDir, "docs", "my file café.md"), "# Spaces and Unicode\n")

	ws := storage.Workspace{
		ID:        "ws-open-1",
		Name:      "open-demo",
		Path:      wsDir,
		CreatedAt: "2026-01-01T00:00:00Z",
		UpdatedAt: "2026-01-01T00:00:00Z",
	}
	if _, err := db.Workspaces().Create(ctx, ws); err != nil {
		t.Fatalf("create workspace: %v", err)
	}

	plat := &recordingPlatform{}
	svc := NewService(ServiceDeps{
		Store:    db,
		Bus:      bus.New(),
		Platform: plat,
	})
	mux := http.NewServeMux()
	svc.RegisterRoutes(mux)

	treeID := "ws:" + ws.ID
	canonWS, _ := filepath.EvalSymlinks(wsDir)
	expectedReadme := filepath.Join(canonWS, "README.md")
	expectedSpecial := filepath.Join(canonWS, "docs", "my file café.md")

	postJSON := func(url, body string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, url, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		mux.ServeHTTP(rec, req)
		return rec
	}

	t.Run("working_tree builtin default opens without -a app", func(t *testing.T) {
		plat.reset()
		rec := postJSON("/api/working_trees/"+treeID+"/open", `{"path":"README.md","builtin":"default"}`)
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
		if plat.opened != expectedReadme || plat.openedApp != "" {
			t.Fatalf("got open(%q, %q), want open(%q, \"\")", plat.opened, plat.openedApp, expectedReadme)
		}
	})

	t.Run("working_tree builtin finder calls Reveal", func(t *testing.T) {
		plat.reset()
		rec := postJSON("/api/working_trees/"+treeID+"/open", `{"path":"README.md","builtin":"finder"}`)
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
		if plat.revealed != expectedReadme || plat.opened != "" {
			t.Fatalf("got reveal=%q open=%q, want reveal=%q", plat.revealed, plat.opened, expectedReadme)
		}
	})

	t.Run("working_tree builtin terminal opens parent directory for file", func(t *testing.T) {
		plat.reset()
		rec := postJSON("/api/working_trees/"+treeID+"/open", `{"path":"docs/my file café.md","builtin":"terminal"}`)
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
		wantDir := filepath.Dir(expectedSpecial)
		if plat.opened != wantDir || plat.openedApp != "Terminal" {
			t.Fatalf("got open(%q, %q), want open(%q, \"Terminal\")", plat.opened, plat.openedApp, wantDir)
		}
	})

	t.Run("working_tree builtin terminal opens directory directly", func(t *testing.T) {
		plat.reset()
		rec := postJSON("/api/working_trees/"+treeID+"/open", `{"path":"docs","builtin":"terminal"}`)
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
		wantDir := filepath.Join(canonWS, "docs")
		if plat.opened != wantDir || plat.openedApp != "Terminal" {
			t.Fatalf("got open(%q, %q), want open(%q, \"Terminal\")", plat.opened, plat.openedApp, wantDir)
		}
	})

	t.Run("working_tree editor_id substitutes {path} and handles spaces and unicode", func(t *testing.T) {
		plat.reset()
		rec := postJSON("/api/working_trees/"+treeID+"/open", `{"path":"docs/my file café.md","editor_id":"ed-vscode"}`)
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
		wantArgs := []string{"-a", "Visual Studio Code", expectedSpecial}
		if plat.ranCommand != "open" || !reflect.DeepEqual(plat.ranArgs, wantArgs) {
			t.Fatalf("got RunCommand(%q, %v), want (%q, %v)", plat.ranCommand, plat.ranArgs, "open", wantArgs)
		}
	})

	t.Run("working_tree editor_id without {path} appends target path", func(t *testing.T) {
		plat.reset()
		rec := postJSON("/api/working_trees/"+treeID+"/open", `{"path":"README.md","editor_id":"ed-cli"}`)
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
		wantArgs := []string{"--wait", expectedReadme}
		if plat.ranCommand != "my-editor" || !reflect.DeepEqual(plat.ranArgs, wantArgs) {
			t.Fatalf("got RunCommand(%q, %v), want (%q, %v)", plat.ranCommand, plat.ranArgs, "my-editor", wantArgs)
		}
	})

	t.Run("working_tree rejects unknown editor_id, invalid builtin, missing file, and escape", func(t *testing.T) {
		if rec := postJSON("/api/working_trees/"+treeID+"/open", `{"path":"README.md","editor_id":"does-not-exist"}`); rec.Code != http.StatusNotFound {
			t.Fatalf("unknown editor status=%d, want 404", rec.Code)
		}
		if rec := postJSON("/api/working_trees/"+treeID+"/open", `{"path":"README.md","builtin":"unknown"}`); rec.Code != http.StatusBadRequest {
			t.Fatalf("invalid builtin status=%d, want 400", rec.Code)
		}
		if rec := postJSON("/api/working_trees/"+treeID+"/open", `{"path":"missing.txt","builtin":"default"}`); rec.Code != http.StatusNotFound {
			t.Fatalf("missing file status=%d, want 404", rec.Code)
		}
		if rec := postJSON("/api/working_trees/"+treeID+"/open", `{"path":"../escape.txt","builtin":"default"}`); rec.Code != http.StatusBadRequest {
			t.Fatalf("path escape status=%d, want 400", rec.Code)
		}
	})

	t.Run("POST /api/files/open opens absolute paths outside workspaces", func(t *testing.T) {
		outsideDir := t.TempDir()
		outsideFile := filepath.Join(outsideDir, "attached report résumé.pdf")
		if err := os.WriteFile(outsideFile, []byte("%PDF-1.4\n"), 0o644); err != nil {
			t.Fatalf("write outside file: %v", err)
		}

		// Default app
		plat.reset()
		rec := postJSON("/api/files/open", `{"path":"`+outsideFile+`","builtin":"default"}`)
		if rec.Code != http.StatusOK || plat.opened != outsideFile || plat.openedApp != "" {
			t.Fatalf("abs default failed: status=%d open=(%q,%q)", rec.Code, plat.opened, plat.openedApp)
		}

		// Reveal in Finder
		plat.reset()
		rec = postJSON("/api/files/open", `{"path":"`+outsideFile+`","builtin":"finder"}`)
		if rec.Code != http.StatusOK || plat.revealed != outsideFile {
			t.Fatalf("abs finder failed: status=%d reveal=%q", rec.Code, plat.revealed)
		}

		// Named app
		plat.reset()
		rec = postJSON("/api/files/open", `{"path":"`+outsideFile+`","app":"Preview"}`)
		if rec.Code != http.StatusOK || plat.opened != outsideFile || plat.openedApp != "Preview" {
			t.Fatalf("abs app failed: status=%d open=(%q,%q)", rec.Code, plat.opened, plat.openedApp)
		}

		// Configured editor
		plat.reset()
		rec = postJSON("/api/files/open", `{"path":"`+outsideFile+`","editor_id":"ed-vscode"}`)
		wantArgs := []string{"-a", "Visual Studio Code", outsideFile}
		if rec.Code != http.StatusOK || plat.ranCommand != "open" || !reflect.DeepEqual(plat.ranArgs, wantArgs) {
			t.Fatalf("abs editor failed: status=%d cmd=%q args=%v", rec.Code, plat.ranCommand, plat.ranArgs)
		}

		// Invalid inputs
		if rec := postJSON("/api/files/open", `{"path":"relative/file.txt","builtin":"default"}`); rec.Code != http.StatusBadRequest {
			t.Fatalf("relative path status=%d, want 400", rec.Code)
		}
		if rec := postJSON("/api/files/open", `{"path":"","builtin":"default"}`); rec.Code != http.StatusBadRequest {
			t.Fatalf("empty path status=%d, want 400", rec.Code)
		}
		if rec := postJSON("/api/files/open", `{"path":"`+filepath.Join(outsideDir, "nope.txt")+`","builtin":"default"}`); rec.Code != http.StatusNotFound {
			t.Fatalf("missing abs file status=%d, want 404", rec.Code)
		}
	})
}
