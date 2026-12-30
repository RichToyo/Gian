package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/httpapi"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/localfs"
)

func TestLocalFSDesktopPreviewHandoff(t *testing.T) {
	cfg := shippedIM(config.Config{Host: "127.0.0.1", DataDir: t.TempDir(), DesktopToken: "local-fs-test", ReleaseVersion: "0.8.4"})
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	ready, done := make(chan string, 1), make(chan error, 1)
	go func() {
		done <- run(ctx, runtimeOptions{Config: cfg, ReadyAddr: ready, Stdout: io.Discard, Stderr: io.Discard, PID: os.Getpid()})
	}()
	var origin string
	select {
	case addr := <-ready:
		origin = "http://" + addr
	case err := <-done:
		t.Fatalf("start Host: %v", err)
	case <-time.After(15 * time.Second):
		t.Fatal("Host not ready")
	}
	defer func() {
		cancel()
		if err := <-done; err != nil {
			t.Errorf("stop Host: %v", err)
		}
	}()
	client := &http.Client{Timeout: 5 * time.Second}
	get := func(path string, target any) {
		t.Helper()
		req, err := http.NewRequest(http.MethodGet, origin+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set(httpapi.DesktopTokenHeader, cfg.DesktopToken)
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		if res.StatusCode != 200 {
			t.Fatalf("GET %s: %s", path, res.Status)
		}
		if strings.HasPrefix(path, "/api/local-fs/") && res.Header.Get("Cache-Control") != "no-store" {
			t.Fatal("cacheable local metadata")
		}
		if raw, ok := target.(*string); ok {
			data, err := io.ReadAll(res.Body)
			if err != nil || res.Header.Get("X-Content-Type-Options") != "nosniff" {
				t.Fatalf("raw preview: %v %v", res.Header, err)
			}
			*raw = string(data)
			return
		}
		if err := json.NewDecoder(res.Body).Decode(target); err != nil {
			t.Fatal(err)
		}
	}
	var roots struct{ Roots []localfs.Root }
	get("/api/local-fs/roots", &roots)
	home, err := os.UserHomeDir()
	if err != nil || len(roots.Roots) == 0 || roots.Roots[0].Path != filepath.Clean(home) || !roots.Roots[0].ReadOnly {
		t.Fatal("missing read-only home")
	}

	root := t.TempDir()
	path := filepath.Join(root, "Notes & plans.md")
	const body = "# Notes"
	if err := os.WriteFile(path, []byte(body), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, "Z"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".notes"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	var list localfs.Listing
	route := "/api/local-fs/list?path=" + url.QueryEscape(root) + "&limit=1"
	get(route, &list)
	if !list.Truncated || list.NextCursor == "" || len(list.Entries) != 1 || !list.Entries[0].IsDir {
		t.Fatalf("first page: %+v", list)
	}
	get(route+"&cursor="+url.QueryEscape(list.NextCursor), &list)
	if list.Truncated || list.NextCursor != "" || len(list.Entries) != 1 || !list.Entries[0].IsRegular || list.Entries[0].Path != path {
		t.Fatalf("second page: %+v", list)
	}
	var result localfs.Results
	get("/api/local-fs/search?root="+url.QueryEscape(root)+"&q=noTES&includeHidden=true", &result)
	if len(result.Matches) != 2 || result.Matches[0].Path != path || result.ScannedCount != 3 || result.Truncated {
		t.Fatalf("search: %+v", result)
	}
	var content struct{ Path, Content string }
	get("/api/files/content?path="+url.QueryEscape(list.Entries[0].Path), &content)
	var raw string
	get("/api/files/raw?path="+url.QueryEscape(result.Matches[0].Path), &raw)
	if content.Path != path || content.Content != body || raw != body {
		t.Fatal("preview handoff failed")
	}
}
