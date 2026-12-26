package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/config"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/httpapi"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

type aroundPage struct {
	NextCursor  *string `json:"nextCursor"`
	NewerCursor *string `json:"newerCursor"`
	Items       []struct {
		ID   string `json:"id"`
		Text string `json:"text"`
	} `json:"items"`
}

func (p aroundPage) span() string {
	if len(p.Items) == 0 {
		return "empty"
	}
	return fmt.Sprintf("%s..%s (%d)", p.Items[0].Text, p.Items[len(p.Items)-1].Text, len(p.Items))
}

// A search result far back in a channel or a thread opens in place: search
// names the message, and the timeline reads the page around it, then the pages
// before and after, without a gap or a repeated message.
func TestIMSearchResultOpensThePageAroundIt(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	db, err := sqlite.Open(ctx, sqlite.Options{Path: filepath.Join(dir, "gian-v2.db"), LogWriter: io.Discard})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	cfg, err := config.LoadFromEnv(func(k string) (string, bool) { return dir, k == config.EnvDataDir })
	if err != nil {
		t.Fatal(err)
	}
	evBus := bus.New()
	defer evBus.Close()
	rt, err := newM4M5Runtime(ctx, cfg, cfg.DesktopOrigin(), db, evBus, nil, nil, nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rt.Close(ctx) }()
	h := httpapi.NewHandler(httpapi.ServerDeps{Config: cfg, Store: db, Bus: evBus, ExpectedOrigin: cfg.DesktopOrigin(),
		RegisterIMRoutes: rt.RegisterIMRoutes, RegisterExtraRoutes: rt.RegisterExtraRoutes})
	defer func() { _ = h.Close() }()

	call := func(method, path, body string, want int, out any) {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Host = cfg.ListenAddr()
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != want {
			t.Fatalf("%s %s: got %d want %d: %s", method, path, rec.Code, want, rec.Body.String())
		}
		if out != nil {
			if err := json.Unmarshal(rec.Body.Bytes(), out); err != nil {
				t.Fatalf("%s %s: %v", method, path, err)
			}
		}
	}
	var channel struct {
		ID    string `json:"channelId"`
		Epoch string `json:"epoch"`
	}
	call(http.MethodPost, "/api/pa/channels", `{"title":"Long"}`, http.StatusCreated, &channel)
	base := "/api/pa/channels/" + url.PathEscape(channel.ID)
	say := func(action, root, text string) string {
		t.Helper()
		body, _ := json.Marshal(map[string]any{"action": action, "channelId": channel.ID, "epoch": channel.Epoch, "clientKey": action + text, "text": text})
		if root != "" {
			body, _ = json.Marshal(map[string]any{"action": action, "channelId": channel.ID, "epoch": channel.Epoch, "clientKey": action + text, "text": text, "rootId": root, "alsoSend": false})
		}
		var receipt struct {
			ID string `json:"entryId"`
		}
		call(http.MethodPost, base+"/messages", string(body), http.StatusOK, &receipt)
		return receipt.ID
	}
	const posts = 120
	root := ""
	for i := range posts {
		id := say("post", "", fmt.Sprintf("post %03d", i))
		if i == 3 {
			root = id
		}
	}
	for i := range posts {
		say("reply", root, fmt.Sprintf("reply %03d", i))
	}

	find := func(q string) (id string) {
		t.Helper()
		var found struct {
			Items []struct {
				ConversationID string  `json:"conversationId"`
				EntryID        string  `json:"entryId"`
				RootID         *string `json:"rootId"`
			} `json:"items"`
		}
		call(http.MethodGet, "/api/im/search?q="+url.QueryEscape(q), "", http.StatusOK, &found)
		if len(found.Items) != 1 || found.Items[0].ConversationID != channel.ID {
			t.Fatalf("search %q: %+v", q, found.Items)
		}
		if isReply := found.Items[0].RootID != nil; isReply != strings.HasPrefix(q, "reply") {
			t.Fatalf("search %q: thread = %v", q, isReply)
		}
		return found.Items[0].EntryID
	}
	for _, view := range []struct{ path, word string }{
		{base + "/history", "post"},
		{base + "/threads/" + url.PathEscape(root), "reply"},
	} {
		read := func(query string) aroundPage {
			t.Helper()
			var page aroundPage
			call(http.MethodGet, view.path+"?limit=20&"+query, "", http.StatusOK, &page)
			return page
		}
		want := func(page aroundPage, first, last int, older, newer bool) {
			t.Helper()
			if got, want := page.span(), fmt.Sprintf("%s %03d..%s %03d (%d)", view.word, first, view.word, last, last-first+1); got != want {
				t.Fatalf("page = %s, want %s", got, want)
			}
			if (page.NextCursor != nil) != older || (page.NewerCursor != nil) != newer {
				t.Fatalf("%s: older %v newer %v, want %v %v", page.span(), page.NextCursor != nil, page.NewerCursor != nil, older, newer)
			}
		}
		middle := read("around=" + url.QueryEscape(find(view.word+" 050")))
		want(middle, 40, 59, true, true)
		want(read("cursor="+url.QueryEscape(*middle.NextCursor)), 20, 39, true, false)
		// The next page is the one around the first entry after this one.
		want(read("around="+url.QueryEscape(*middle.NewerCursor)), 50, 69, true, true)
		// At either end the page stays full.
		want(read("around="+url.QueryEscape(find(view.word+" 002"))), 0, 19, false, true)
		want(read("around="+url.QueryEscape(find(view.word+" 119"))), 100, 119, true, false)
		want(read(""), 100, 119, true, false)
		call(http.MethodGet, view.path+"?around=missing", "", http.StatusNotFound, nil)
	}
	// A reply that stayed in its thread is not in the timeline.
	call(http.MethodGet, base+"/history?around="+url.QueryEscape(find("reply 050")), "", http.StatusNotFound, nil)
}
