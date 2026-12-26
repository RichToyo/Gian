package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/workspace"
)

func TestLocalFSBoundary(t *testing.T) {
	const origin = "http://127.0.0.1:8888"
	for _, tc := range []struct {
		name      string
		configure func(*config.Config, *http.Request)
		status    int
		message   string
	}{
		{"unmanaged", func(c *config.Config, r *http.Request) { c.DesktopToken = ""; c.AuthRequired = false }, 401, "desktop_client_required"},
		{"web only", func(c *config.Config, r *http.Request) { c.DesktopToken = "" }, 401, "desktop_client_required"},
		{"no token", func(c *config.Config, r *http.Request) { r.Header.Del(DesktopTokenHeader) }, 401, "desktop_client_required"},
		{"wrong token", func(c *config.Config, r *http.Request) { r.Header.Set(DesktopTokenHeader, "other") }, 401, "desktop_client_required"},
		{"no session", func(c *config.Config, r *http.Request) { r.Header.Del("Authorization") }, 401, "unauthorized"},
		{"nonlocal bind", func(c *config.Config, r *http.Request) { c.Host = "0.0.0.0" }, 403, "desktop_origin_required"},
		{"remote peer", func(c *config.Config, r *http.Request) { r.RemoteAddr = "192.0.2.1:1024" }, 403, "desktop_origin_required"},
		{"remote host", func(c *config.Config, r *http.Request) { r.Host = "remote.example" }, 403, "desktop_origin_required"},
		{"remote origin", func(c *config.Config, r *http.Request) { r.Header.Set("Origin", "https://remote.example") }, 403, "desktop_origin_required"},
		{"duplicate origin", func(c *config.Config, r *http.Request) { r.Header.Add("Origin", "null") }, 403, "desktop_origin_required"},
		{"cross site", func(c *config.Config, r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") }, 403, "desktop_origin_required"},
		{"forwarded", func(c *config.Config, r *http.Request) { r.Header.Set("X-Forwarded-For", "127.0.0.1") }, 403, "desktop_origin_required"},
		{"remote relay", func(c *config.Config, r *http.Request) { r.Header.Set("X-Gian-Remote-Device", "remote") }, 403, "desktop_origin_required"},
		{"remote session", func(c *config.Config, r *http.Request) { r.Header.Set("X-Gian-Remote-Session", "remote") }, 403, "desktop_origin_required"},
		{"cookie", func(c *config.Config, r *http.Request) {
			r.Header.Del("Authorization")
			r.AddCookie(&http.Cookie{Name: "gian_session", Value: "valid"})
		}, 200, ""},
		{"authorized", func(c *config.Config, r *http.Request) {}, 200, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			root := url.QueryEscape(dir)
			routes := []string{"local-fs/roots", "local-fs/list?path=" + root, "local-fs/search?root=" + root + "&q=test"}
			// Compare the shared desktop and web auth middleware with the real
			// preview handler. The local-only restrictions are additional.
			if tc.status == 200 || tc.name == "no token" || tc.name == "wrong token" || tc.name == "no session" {
				file := filepath.Join(dir, "note.txt")
				if err := os.WriteFile(file, []byte("test"), 0600); err != nil {
					t.Fatal(err)
				}
				routes = append(routes, "files/content?path="+url.QueryEscape(file))
			}
			for _, route := range routes {
				cfg := config.Config{Host: "127.0.0.1", DesktopToken: "desktop", AuthRequired: true}
				r := httptest.NewRequest("GET", origin+"/api/"+route, nil)
				r.RemoteAddr = "127.0.0.1:1234"
				r.Header.Set("Origin", origin)
				r.Header.Set(DesktopTokenHeader, "desktop")
				r.Header.Set("Authorization", "Bearer valid")
				tc.configure(&cfg, r)
				srv := NewHandler(ServerDeps{Config: cfg, ExpectedOrigin: origin,
					Workspace:     workspace.NewService(workspace.ServiceDeps{}),
					ValidateToken: func(token string) (string, bool) { return "user", token == "valid" }})
				defer srv.Close()
				w := httptest.NewRecorder()
				srv.ServeHTTP(w, r)
				if w.Code != tc.status {
					t.Fatalf("%s: status %d", route, w.Code)
				}
				if tc.status != 200 {
					var body map[string]string
					if json.Unmarshal(w.Body.Bytes(), &body) != nil || len(body) != 1 || body["error"] != tc.message {
						t.Fatalf("%s: unexpected denial payload", route)
					}
				}
			}
		})
	}
}

func TestLocalFSQueryAndErrors(t *testing.T) {
	cfg := config.Config{Host: "127.0.0.1", Port: 8990, DesktopToken: "desktop"}
	srv := NewHandler(ServerDeps{Config: cfg})
	defer srv.Close()
	root := t.TempDir()
	denied := filepath.Join(root, "private")
	if err := os.Mkdir(denied, 0); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(denied, 0700)
	paths := map[string]int{
		"roots?extra=true": 400, "list?path=relative": 400, "list?path=/x%00": 400,
		"list?path=/&limit=0": 400, "list?path=/&limit=501": 400, "list?path=/&cursor=bad!": 400,
		"list?path=/&path=/": 400, "list?path=/&includeHidden=1": 400, "list?path=/&limit=%ZZ": 400,
		"search?root=/": 400, "search?root=/&q=%20": 400, "search?root=/&q=a&includeIgnored=yes": 400,
		"search?root=/&q=a&limit=-1": 400, "search?root=/&q=x%00": 400, "search?root=/&q=x&nfd=x%00": 400,
	}
	file := filepath.Join(root, "file")
	if err := os.WriteFile(file, nil, 0600); err != nil {
		t.Fatal(err)
	}
	codes := make(map[string]string)
	for _, target := range []string{"list?path=", "search?q=x&root="} {
		missing := target + url.QueryEscape(filepath.Join(root, "missing"))
		paths[missing], codes[missing] = 404, "not_found"
		notFolder := target + url.QueryEscape(file)
		paths[notFolder], codes[notFolder] = 400, "not_a_folder"
		if os.Geteuid() != 0 {
			private := target + url.QueryEscape(denied)
			paths[private], codes[private] = 403, "permission_denied"
		}
	}
	for path, status := range paths {
		r := httptest.NewRequest("GET", cfg.DesktopOrigin()+"/api/local-fs/"+path, nil)
		r.RemoteAddr = "[::1]:1234"
		r.Header.Set(DesktopTokenHeader, cfg.DesktopToken)
		w := httptest.NewRecorder()
		srv.ServeHTTP(w, r)
		var body map[string]string
		want := codes[path]
		if want == "" {
			want = "invalid_argument"
		}
		if w.Code != status || json.Unmarshal(w.Body.Bytes(), &body) != nil || body["error"] != want || strings.Contains(w.Body.String(), root) {
			t.Fatalf("%s: status=%d body=%s", path, w.Code, w.Body)
		}
	}
}

func TestLocalFSSingleJSON(t *testing.T) {
	cfg := config.Config{Host: "127.0.0.1", Port: 8990, DesktopToken: "desktop"}
	srv := NewHandler(ServerDeps{Config: cfg})
	defer srv.Close()
	root := t.TempDir()
	for _, name := range []string{"Host.app", "node_modules", ".hidden"} {
		if err := os.Mkdir(filepath.Join(root, name), 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink("Host.app", filepath.Join(root, "host-link")); err != nil {
		t.Fatal(err)
	}
	get := func(route string, dst any) {
		t.Helper()
		r := httptest.NewRequest("GET", cfg.DesktopOrigin()+"/api/local-fs/"+route, nil)
		r.RemoteAddr = "127.0.0.1:1234"
		r.Header.Set(DesktopTokenHeader, cfg.DesktopToken)
		w := httptest.NewRecorder()
		srv.ServeHTTP(w, r)
		if w.Code != 200 || !strings.HasPrefix(w.Header().Get("Content-Type"), "application/json") ||
			json.Unmarshal(w.Body.Bytes(), dst) != nil {
			t.Fatalf("%s: %d %s", route, w.Code, w.Body)
		}
	}
	var list struct{ Entries []map[string]any }
	get("list?includeHidden=true&path="+url.QueryEscape(root), &list)
	if len(list.Entries) != 4 || list.Entries[0]["hidden"] != true || list.Entries[1]["name"] != "node_modules" || list.Entries[3]["kind"] != "package" ||
		list.Entries[2]["kind"] != "link" || list.Entries[2]["hidden"] != false ||
		list.Entries[2]["linkTarget"] != "Host.app" || list.Entries[2]["linkIsDir"] != true {
		t.Fatalf("wire entries: %+v", list)
	}
	var result struct {
		Matches             []map[string]any
		Truncated, LimitHit bool
		Skipped             []struct{ Path, Reason string }
		ScannedCount        int
		ElapsedMs           *int64
	}
	get("search?q=host&limit=1&root="+url.QueryEscape(root), &result)
	if len(result.Matches) != 1 || !result.Truncated || !result.LimitHit || result.ScannedCount != 4 ||
		result.ElapsedMs == nil || len(result.Skipped) != 2 {
		t.Fatalf("wire results: %+v", result)
	}
	// The best match has rank 0, which is left out.
	if _, ok := result.Matches[0]["rank"]; ok || result.Matches[0]["name"] != "Host.app" {
		t.Fatalf("best match: %+v", result.Matches[0])
	}
	if err := os.WriteFile(filepath.Join(root, "U\u0308bersicht"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	var accent struct{ Matches []map[string]any }
	get("search?q="+url.QueryEscape("\u00fcber")+"&nfd="+url.QueryEscape("u\u0308ber")+"&root="+url.QueryEscape(root), &accent)
	if len(accent.Matches) != 1 || accent.Matches[0]["rank"] != 1.0 {
		t.Fatalf("the other Unicode form: %+v", accent)
	}
	want := map[string]string{filepath.Join(root, ".hidden"): "hidden", filepath.Join(root, "node_modules"): "ignored"}
	for _, skip := range result.Skipped {
		if want[skip.Path] != skip.Reason || skip.Reason == "" {
			t.Fatalf("unexpected skip: %+v", skip)
		}
		delete(want, skip.Path)
	}
}

func TestLocalFSWorkerLimit(t *testing.T) {
	slots := make(chan struct{}, 1)
	slots <- struct{}{}
	w := httptest.NewRecorder()
	serveLocalFS(w, t.Context(), slots, nil)
	if w.Code != 503 {
		t.Fatalf("saturated: %d", w.Code)
	}
	<-slots
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	w = httptest.NewRecorder()
	path := t.TempDir()
	serveLocalFS(w, ctx, slots, func(ctx context.Context) (any, error) {
		return runLocalFS(ctx, "list", url.Values{"path": {path}})
	})
	if w.Code != 504 {
		t.Fatalf("canceled: %d", w.Code)
	}
}

func TestLocalFSClientCloseCancelsWorker(t *testing.T) {
	root := t.TempDir()
	for i := range 1000 {
		if err := os.WriteFile(filepath.Join(root, fmt.Sprintf("test%d", i)), nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	started := make(chan struct{})
	stopped := make(chan error, 1)
	slots := make(chan struct{}, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		q.Set("root", root)
		serveLocalFS(w, r.Context(), slots, func(ctx context.Context) (any, error) {
			close(started)
			result, err := runLocalFS(ctx, "search", q)
			stopped <- err
			return result, err
		})
	}))
	defer server.Close()
	conn, err := net.DialTimeout("tcp", server.Listener.Addr().String(), time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if _, err := fmt.Fprint(conn, "GET /api/local-fs/search?q=test HTTP/1.1\r\nHost: localhost\r\n\r\n"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("worker did not start")
	}
	conn.Close()
	select {
	case err := <-stopped:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("worker stopped with %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("worker outlived the client")
	}
}
