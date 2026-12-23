package workspace

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAbsolutePreview(t *testing.T) {
	mux := http.NewServeMux()
	new(Service).RegisterRoutes(mux)
	dir := t.TempDir()
	fixture := func(name, data string) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	md := "# Notes\n"
	note := fixture("a & b.md", md)
	png := "\x89PNG\r\n\x1a\n\x00"
	image := fixture("test.png", png)
	large := fixture("large", "")
	if err := os.Truncate(large, RawPreviewMaxBytes+1); err != nil {
		t.Fatal(err)
	}
	get := func(route, path string, status int) *httptest.ResponseRecorder {
		t.Helper()
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest("GET", "/api/files/"+route+"?path="+url.QueryEscape(path), nil))
		if w.Code != status {
			t.Fatalf("%s %q: got %d, want %d", route, path, w.Code, status)
		}
		return w
	}
	for _, route := range []string{"content", "raw"} {
		for _, bad := range []string{"", "relative.md", note + "\x00", dir} {
			get(route, bad, 400)
		}
		get(route, filepath.Join(dir, "missing"), 404)
		get(route, large, 413)
	}
	get("content", fixture("big.txt", strings.Repeat("a", int(DefaultTextReadMaxBytes)+1)), 413)
	get("content", image, 415)
	get("content", fixture("late.txt", strings.Repeat("x", 9000)+"\x00"), 415)
	w := get("content", note, 200)
	var got struct {
		Path, Content string
		Size          int
	}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || got.Path != note || got.Content != md || got.Size != len(md) {
		t.Fatalf("unexpected preview: %s", w.Body)
	}
	w = get("raw", image, 200)
	if w.Body.String() != png || w.Header().Get("Content-Type") != "image/png" || w.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("unexpected image response: %v %q", w.Header(), w.Body.String())
	}
}
