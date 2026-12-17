package main

import (
	"bytes"
	"context"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

var imTestPNG = []byte{
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
	0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
	0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
	0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
	0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
	0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
	0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
	0x42, 0x60, 0x82,
}

func TestIMAttachmentsEndToEndGroupDMThreadAndSecurity(t *testing.T) {
	ctx := context.Background()
	h, db, _, rt := bootPhase2Runtime(t, false)

	callJSON := func(method, path string, body any, wantStatus int) map[string]any {
		t.Helper()
		var rdr *bytes.Reader
		if body != nil {
			b, err := json.Marshal(body)
			if err != nil {
				t.Fatal(err)
			}
			rdr = bytes.NewReader(b)
		} else {
			rdr = bytes.NewReader(nil)
		}
		req := httptest.NewRequest(method, path, rdr)
		req.Host = "127.0.0.1:48191"
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != wantStatus {
			t.Fatalf("%s %s: got %d want %d body=%s", method, path, w.Code, wantStatus, w.Body.String())
		}
		var out map[string]any
		if w.Body.Len() > 0 && json.Unmarshal(w.Body.Bytes(), &out) != nil {
			t.Fatalf("%s %s: invalid json %s", method, path, w.Body.String())
		}
		return out
	}

	uploadMultipart := func(path, filename string, data []byte, wantStatus int) map[string]any {
		t.Helper()
		var buf bytes.Buffer
		mw := multipart.NewWriter(&buf)
		fw, err := mw.CreateFormFile("file", filename)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := fw.Write(data); err != nil {
			t.Fatal(err)
		}
		if err := mw.Close(); err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodPost, path, &buf)
		req.Host = "127.0.0.1:48191"
		req.Header.Set("Content-Type", mw.FormDataContentType())
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != wantStatus {
			t.Fatalf("POST %s: got %d want %d body=%s", path, w.Code, wantStatus, w.Body.String())
		}
		var out map[string]any
		_ = json.Unmarshal(w.Body.Bytes(), &out)
		return out
	}

	getRaw := func(path string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Host = "127.0.0.1:48191"
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		return w
	}

	// Create an agent and local PA bot with an active primary session.
	if _, err := db.Writer().ExecContext(ctx, `INSERT INTO agents(id,name,plugin_id,executor,enabled) VALUES('ag-img','Claude','claude','claude',1)`); err != nil {
		t.Fatal(err)
	}
	bot, err := rt.PA.CreateBot(ctx, pa.CreateBotRequest{Name: "ImgBot", AgentID: "ag-img"})
	if err != nil {
		t.Fatalf("create bot: %v", err)
	}
	if bot.SessionID == "" {
		t.Fatal("expected bot to have a primary session")
	}

	// --- Scenario 1: Group Channel upload -> image-only post -> thread reply with image -> history/thread hydration -> GET bytes ---
	groupA := callJSON(http.MethodPost, "/api/pa/channels", map[string]any{
		"title":     "Group A",
		"memberIds": []string{bot.ID},
	}, http.StatusCreated)
	chA := groupA["channelId"].(string)

	groupB := callJSON(http.MethodPost, "/api/pa/channels", map[string]any{
		"title": "Group B",
	}, http.StatusCreated)
	chB := groupB["channelId"].(string)

	// Upload to nonexistent channel fails with 404.
	uploadMultipart("/api/pa/channels/conv_missing/attachments", "x.png", imTestPNG, http.StatusNotFound)

	upA := uploadMultipart("/api/pa/channels/"+chA+"/attachments", "Screenshot 2026-12-16 at 11.22.33.png", imTestPNG, http.StatusCreated)
	refA := upA["ref"].(string)
	pathA := upA["path"].(string)
	if upA["mime"] != "image/png" {
		t.Fatalf("expected image/png, got %v", upA["mime"])
	}

	// Post image-only message (empty caption text).
	postA := callJSON(http.MethodPost, "/api/pa/channels/"+chA+"/messages", map[string]any{
		"action": "post",
		"text":   "",
		"items": []map[string]any{{
			"type": "localImage",
			"path": pathA,
			"name": "Screenshot 2026-12-16 at 11.22.33.png",
			"mime": "image/png",
			"size": len(imTestPNG),
		}},
		"composer_document": map[string]any{
			"version": 1,
			"segments": []map[string]any{{
				"type":          "reference",
				"id":            "u1",
				"referenceType": "attachment",
				"label":         "image1",
			}},
		},
	}, http.StatusOK)
	entryA := postA["entryId"].(string)

	// Upload second image and send as thread reply with caption + path context item.
	upReply := uploadMultipart("/api/pa/channels/"+chA+"/attachments", "diagram.png", imTestPNG, http.StatusCreated)
	refReply := upReply["ref"].(string)
	pathReply := upReply["path"].(string)
	replyA := callJSON(http.MethodPost, "/api/pa/channels/"+chA+"/messages", map[string]any{
		"action": "reply",
		"rootId": entryA,
		"text":   "See updated diagram",
		"items": []map[string]any{{
			"type": "localImage",
			"path": pathReply,
			"name": "diagram.png",
			"mime": "image/png",
			"size": len(imTestPNG),
		}},
		"context_items": []map[string]any{{
			"type": "file",
			"id":   "ctx-1",
			"path": "/tmp/notes.md",
			"name": "notes.md",
		}},
		"composer_document": map[string]any{
			"version": 1,
			"segments": []map[string]any{
				{"type": "text", "text": "See updated diagram"},
				{"type": "reference", "id": "u2", "referenceType": "attachment", "label": "image1"},
				{"type": "reference", "id": "ctx-1", "referenceType": "context", "label": "notes.md", "kind": "file"},
			},
		},
	}, http.StatusOK)
	replyEntryID := replyA["entryId"].(string)

	// Verify GetHistory hydrates attachments & clears duplicate filename text on image-only post.
	histA := callJSON(http.MethodGet, "/api/pa/channels/"+chA+"/history", nil, http.StatusOK)
	histItems := histA["items"].([]any)
	if len(histItems) != 1 {
		t.Fatalf("expected 1 top-level item, got %d", len(histItems))
	}
	postItem := histItems[0].(map[string]any)
	if postItem["text"] != "" {
		t.Fatalf("expected empty text for image-only post, got %q", postItem["text"])
	}
	postAtts := postItem["attachments"].([]any)
	if len(postAtts) != 1 {
		t.Fatalf("expected 1 hydrated attachment on history post, got %v", postAtts)
	}
	pa0 := postAtts[0].(map[string]any)
	if pa0["ref"] != refA || pa0["kind"] != "image" || pa0["name"] != "Screenshot 2026-12-16 at 11.22.33.png" || len(pa0) != 3 {
		t.Fatalf("strict attachment contract mismatch: %v", pa0)
	}

	// Verify GetThread hydrates BOTH root and reply attachments + context_items.
	threadA := callJSON(http.MethodGet, "/api/pa/channels/"+chA+"/threads/"+entryA, nil, http.StatusOK)
	rootAtts := threadA["root"].(map[string]any)["attachments"].([]any)
	if len(rootAtts) != 1 || rootAtts[0].(map[string]any)["ref"] != refA {
		t.Fatalf("thread root attachment mismatch: %v", rootAtts)
	}
	replies := threadA["items"].([]any)
	if len(replies) != 1 {
		t.Fatalf("expected 1 thread reply, got %d", len(replies))
	}
	rep0 := replies[0].(map[string]any)
	if rep0["text"] != "See updated diagram" {
		t.Fatalf("expected reply text preserved, got %q", rep0["text"])
	}
	repAtts := rep0["attachments"].([]any)
	if len(repAtts) != 1 || repAtts[0].(map[string]any)["ref"] != refReply || repAtts[0].(map[string]any)["kind"] != "image" {
		t.Fatalf("thread reply attachment mismatch: %v", repAtts)
	}
	if ctxItems, ok := rep0["context_items"].([]any); !ok || len(ctxItems) != 1 {
		t.Fatalf("expected hydrated context_items on thread reply, got %v", rep0["context_items"])
	}

	// Serve channel attachment bytes and verify MIME + headers.
	imgRec := getRaw("/api/pa/channels/" + url.PathEscape(chA) + "/entries/" + url.PathEscape(entryA) + "/attachments/" + url.PathEscape(refA))
	if imgRec.Code != http.StatusOK || !bytes.Equal(imgRec.Body.Bytes(), imTestPNG) {
		t.Fatalf("GET channel attachment failed: %d len=%d", imgRec.Code, imgRec.Body.Len())
	}
	if imgRec.Header().Get("Content-Type") != "image/png" || imgRec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("unexpected headers: ct=%q nosniff=%q", imgRec.Header().Get("Content-Type"), imgRec.Header().Get("X-Content-Type-Options"))
	}
	repImgRec := getRaw("/api/pa/channels/" + url.PathEscape(chA) + "/entries/" + url.PathEscape(replyEntryID) + "/attachments/" + url.PathEscape(refReply))
	if repImgRec.Code != http.StatusOK || !bytes.Equal(repImgRec.Body.Bytes(), imTestPNG) {
		t.Fatalf("GET thread reply attachment failed: %d", repImgRec.Code)
	}

	// --- Scenario 2: IM DM with Session Uploader (<dataDir>/attachments/<sessionId>/<ref>) AND Channel Uploader ---
	dmOpen := callJSON(http.MethodPost, "/api/im/dm", map[string]any{"bot_id": bot.ID}, http.StatusOK)
	dmID := dmOpen["channelId"].(string)

	// Simulate POST /api/sessions/{sessionId}/attachments output on disk.
	sessRef := "a1b2c3d4-dm-screenshot.png"
	sessDir := filepath.Join(rt.PA.DataDir(), "attachments", bot.SessionID)
	if err := os.MkdirAll(sessDir, 0o700); err != nil {
		t.Fatal(err)
	}
	sessPath := filepath.Join(sessDir, sessRef)
	if err := os.WriteFile(sessPath, imTestPNG, 0o600); err != nil {
		t.Fatal(err)
	}

	// Also verify direct DM upload via POST /api/pa/channels/{dmId}/attachments works cleanly.
	dmDirectUp := uploadMultipart("/api/pa/channels/"+dmID+"/attachments", "dm-direct.png", imTestPNG, http.StatusCreated)
	dmDirectRef := dmDirectUp["ref"].(string)
	dmDirectPath := dmDirectUp["path"].(string)

	dmPost := callJSON(http.MethodPost, "/api/pa/channels/"+dmID+"/messages", map[string]any{
		"action": "post",
		"text":   "Look at these DM images",
		"items": []map[string]any{
			{
				"type": "localImage",
				"path": sessPath,
				"name": "dm-screenshot.png",
				"mime": "image/png",
				"size": len(imTestPNG),
			},
			{
				"type": "localImage",
				"path": dmDirectPath,
				"name": "dm-direct.png",
				"mime": "image/png",
				"size": len(imTestPNG),
			},
		},
	}, http.StatusOK)
	dmEntryID := dmPost["entryId"].(string)

	dmHist := callJSON(http.MethodGet, "/api/pa/channels/"+dmID+"/history", nil, http.StatusOK)
	dmItems := dmHist["items"].([]any)
	if len(dmItems) != 1 {
		t.Fatalf("expected 1 DM item, got %d", len(dmItems))
	}
	dmAtts := dmItems[0].(map[string]any)["attachments"].([]any)
	if len(dmAtts) != 2 ||
		dmAtts[0].(map[string]any)["ref"] != sessRef || dmAtts[0].(map[string]any)["kind"] != "image" ||
		dmAtts[1].(map[string]any)["ref"] != dmDirectRef || dmAtts[1].(map[string]any)["kind"] != "image" {
		t.Fatalf("expected 2 hydrated DM attachments, got %v", dmAtts)
	}

	dmImgRec := getRaw("/api/pa/channels/" + url.PathEscape(dmID) + "/entries/" + url.PathEscape(dmEntryID) + "/attachments/" + url.PathEscape(sessRef))
	if dmImgRec.Code != http.StatusOK || !bytes.Equal(dmImgRec.Body.Bytes(), imTestPNG) {
		t.Fatalf("GET DM session attachment failed: %d body=%s", dmImgRec.Code, dmImgRec.Body.String())
	}
	if dmImgRec.Header().Get("Content-Type") != "image/png" {
		t.Fatalf("expected image/png for DM attachment, got %q", dmImgRec.Header().Get("Content-Type"))
	}
	dmDirectRec := getRaw("/api/pa/channels/" + url.PathEscape(dmID) + "/entries/" + url.PathEscape(dmEntryID) + "/attachments/" + url.PathEscape(dmDirectRef))
	if dmDirectRec.Code != http.StatusOK || !bytes.Equal(dmDirectRec.Body.Bytes(), imTestPNG) {
		t.Fatalf("GET DM channel-uploaded attachment failed: %d body=%s", dmDirectRec.Code, dmDirectRec.Body.String())
	}

	// --- Scenario 3: Path-forwarded local disk image (0.7 parity) & non-image disk path rejection ---
	extDir := t.TempDir()
	extImgPath := filepath.Join(extDir, "chart.png")
	if err := os.WriteFile(extImgPath, imTestPNG, 0o600); err != nil {
		t.Fatal(err)
	}
	extTxtPath := filepath.Join(extDir, "secret.txt")
	if err := os.WriteFile(extTxtPath, []byte("top-secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	diskPost := callJSON(http.MethodPost, "/api/pa/channels/"+chA+"/messages", map[string]any{
		"action": "post",
		"text":   "From disk",
		"items": []map[string]any{
			{"type": "localImage", "path": extImgPath, "name": "chart.png", "mime": "image/png", "size": len(imTestPNG)},
			{"type": "localFile", "path": extTxtPath, "name": "secret.txt", "mime": "text/plain", "size": 10},
		},
	}, http.StatusOK)
	diskEntryID := diskPost["entryId"].(string)
	histA2 := callJSON(http.MethodGet, "/api/pa/channels/"+chA+"/history", nil, http.StatusOK)
	diskItems := histA2["items"].([]any)
	lastItem := diskItems[len(diskItems)-1].(map[string]any)
	diskAtts := lastItem["attachments"].([]any)
	if len(diskAtts) != 2 {
		t.Fatalf("expected 2 disk attachments, got %v", diskAtts)
	}
	diskImgRef := diskAtts[0].(map[string]any)["ref"].(string)
	diskTxtRef := diskAtts[1].(map[string]any)["ref"].(string)
	if !strings.HasPrefix(diskImgRef, "path-") {
		t.Fatalf("expected path- ref for external disk image, got %q", diskImgRef)
	}
	diskImgRec := getRaw("/api/pa/channels/" + chA + "/entries/" + diskEntryID + "/attachments/" + diskImgRef)
	if diskImgRec.Code != http.StatusOK || !bytes.Equal(diskImgRec.Body.Bytes(), imTestPNG) {
		t.Fatalf("GET disk image failed: %d %s", diskImgRec.Code, diskImgRec.Body.String())
	}
	if diskImgRec.Header().Get("Cache-Control") != "private, no-store" {
		t.Fatalf("expected no-store for disk path image, got %q", diskImgRec.Header().Get("Cache-Control"))
	}
	diskTxtRec := getRaw("/api/pa/channels/" + chA + "/entries/" + diskEntryID + "/attachments/" + diskTxtRef)
	if diskTxtRec.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("expected 415 for non-image disk path, got %d", diskTxtRec.Code)
	}

	// --- Scenario 4: Security checks (path traversal, foreign channel ref, foreign session smuggling) ---
	for _, badRef := range []string{"..%2Fsecret.png", "..", "nonexistent-ref.png"} {
		rec := getRaw("/api/pa/channels/" + chA + "/entries/" + entryA + "/attachments/" + badRef)
		if rec.Code != http.StatusBadRequest && rec.Code != http.StatusNotFound {
			t.Fatalf("expected 400/404 for bad ref %q, got %d", badRef, rec.Code)
		}
	}

	// Smuggling channel A's upload path OR bot's session attachment path into channel B (which has no bot members) must fail closed with 404!
	smuggle := callJSON(http.MethodPost, "/api/pa/channels/"+chB+"/messages", map[string]any{
		"action": "post",
		"text":   "smuggle attempt",
		"items": []map[string]any{
			{"type": "localImage", "path": pathA, "name": "stolen-ch.png", "mime": "image/png"},
			{"type": "localImage", "path": sessPath, "name": "stolen-sess.png", "mime": "image/png"},
		},
	}, http.StatusOK)
	smuggleEntry := smuggle["entryId"].(string)
	if r1 := getRaw("/api/pa/channels/" + chB + "/entries/" + smuggleEntry + "/attachments/" + refA); r1.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for foreign channel attachment, got %d", r1.Code)
	}
	if r2 := getRaw("/api/pa/channels/" + chB + "/entries/" + smuggleEntry + "/attachments/" + sessRef); r2.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for foreign session attachment, got %d", r2.Code)
	}
}
