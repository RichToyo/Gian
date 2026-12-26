package pa_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

const wide = "\U0001f680"

func TestPAContextOversizedPrimer(t *testing.T) {
	dir := t.TempDir()
	root, err := pa.EnsureMemoryDir(dir, "primer")
	if err != nil {
		t.Fatal(err)
	}
	at := time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	files := []struct {
		path, marker string
		limit        int
	}{
		{"MEMORY.md", "memory-tail", 16000},
		{"journal/2025-12-31.md", "yesterday-tail", 8000},
		{"journal/2026-01-01.md", "today-tail", 8000},
	}
	for _, f := range files {
		// Offset the final byte so the bounded read starts inside a rune.
		text := "old prefix" + strings.Repeat(wide, pa.PAMemoryFileMaxBytes/4+1) + f.marker + "!"
		if err := os.WriteFile(filepath.Join(root, f.path), []byte(text), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(root, "journal", "2026-02-31.md"), []byte("invalid date"), 0600); err != nil {
		t.Fatal(err)
	}
	primer, err := pa.MemoryPrimer(dir, "primer", at)
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range files {
		tail := f.marker + "!"
		want := "[earlier part omitted]\n" + strings.Repeat(wide, f.limit-len(tail)) + tail
		if !strings.Contains(primer, want) {
			t.Errorf("%s: missing bounded tail (%d primer bytes)", f.path, len(primer))
		}
	}
	if !utf8.ValidString(primer) || strings.Contains(primer, "old prefix") || strings.Contains(primer, "invalid date") || utf8.RuneCountInString(primer) > 33000 {
		t.Fatal("unexpected primer contents or size")
	}
}

func TestPAContextSearchBoundaries(t *testing.T) {
	ctx := t.Context()
	e, db, _, dir := setupPATestEnv(t)
	bot := newContextBot(t, e)
	mem := "match" + strings.Repeat(wide, 80)
	if _, err := pa.WriteMemoryMode(dir, bot.ID, "notes/match.md", mem, "overwrite"); err != nil {
		t.Fatal(err)
	}
	payload := map[string]string{"key": mem}
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.Writer().ExecContext(ctx, "INSERT INTO pa_events(id,bot_id,kind,turn_source,payload_json) VALUES ('hit',?,'note','dm',?)", bot.ID, string(raw)); err != nil {
		t.Fatal(err)
	}
	for id, body := range map[string]string{
		"left":  strings.Repeat(wide, 25) + "xmatch",
		"right": mem,
		"fold":  strings.Repeat("\u212a", 100) + "match",
	} {
		if _, err := db.Writer().ExecContext(ctx, "INSERT INTO search_documents(document_id,kind,session_id,title,body,normalized) VALUES (?,'message',?,'Title',?,?)", id, bot.SessionID, body, body); err != nil {
			t.Fatal(err)
		}
	}
	result, err := e.Search(ctx, bot.ID, pa.SearchRequest{Query: "match"})
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	for _, hit := range result.Results {
		key := hit.Source
		if key == "transcript" {
			key = hit.ID
		}
		seen[key] = true
		limit := 240
		if key == "memory" {
			limit = 200
		}
		if !strings.Contains(hit.Snippet, "match") || !utf8.ValidString(hit.Snippet) || len(hit.Snippet) > limit || strings.ContainsRune(hit.Snippet, utf8.RuneError) {
			t.Errorf("%s: invalid or misplaced excerpt: %q", key, hit.Snippet)
		}
	}
	for _, key := range []string{"memory", "event", "left", "right", "fold"} {
		if !seen[key] {
			t.Errorf("missing %s hit", key)
		}
	}
}

func TestPAContextAttachmentNames(t *testing.T) {
	e, _, _, dir := setupPATestEnv(t)
	bot := newContextBot(t, e)
	name := "x" + strings.Repeat(wide, 130) + ".txt"
	projected := pa.ProjectComposerAttachments(dir, "", []map[string]any{{"type": "localFile", "ref": "stored", "name": name}})
	want := "x" + strings.Repeat(wide, 127)
	if len(projected) != 1 || projected[0]["name"] != want {
		t.Error("projected display name split a rune")
	}
	mux := http.NewServeMux()
	e.RegisterRoutes(mux)
	// Exercise display truncation independently of the stored filename limit.
	display := strings.Repeat("x", 511) + wide
	shortRef := httptest.NewRecorder()
	mux.ServeHTTP(shortRef, httptest.NewRequest("POST", "/api/pa/channels/dm:"+bot.ID+"/attachments?filename="+url.QueryEscape(display), strings.NewReader("data")))
	var upload struct{ Name string }
	if shortRef.Code != http.StatusCreated || json.Unmarshal(shortRef.Body.Bytes(), &upload) != nil || upload.Name != strings.Repeat("x", 511) {
		t.Errorf("invalid upload display name: %d %q", shortRef.Code, upload.Name)
	}
	rec := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/api/pa/channels/dm:"+bot.ID+"/attachments?filename="+url.QueryEscape(name), strings.NewReader("data"))
	mux.ServeHTTP(rec, req)
	var resp struct{ Name, Path, Ref string }
	if rec.Code != http.StatusCreated || json.Unmarshal(rec.Body.Bytes(), &resp) != nil {
		t.Fatalf("upload: %d %s", rec.Code, rec.Body)
	}
	if resp.Name != want {
		t.Error("upload display name split a rune")
	}
	if !strings.HasSuffix(resp.Ref, "-x"+strings.Repeat(wide, 26)+".txt") || strings.ContainsRune(resp.Ref, utf8.RuneError) {
		t.Errorf("invalid ref: %q", resp.Ref)
	}
	if _, err := os.Stat(resp.Path); err != nil {
		t.Error(err)
	}
}
