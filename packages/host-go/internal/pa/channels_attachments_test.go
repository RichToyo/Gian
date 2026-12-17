package pa_test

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

var samplePNGBytes = []byte{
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

func TestChannelAttachmentUploadHydrationAndBotDMSessionFallback(t *testing.T) {
	ctx := context.Background()
	e, _, _, dataDir := setupPATestEnv(t)
	bot, err := e.CreateBot(ctx, pa.CreateBotRequest{Name: "VisualBot", AgentID: "agent-claude"})
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	e.RegisterRoutes(mux)

	// 1. Create a local group channel and upload a PNG image to it.
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/pa/channels", strings.NewReader(`{"title":"Design","botIds":["`+bot.ID+`"]}`)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("create channel: %d %s", rec.Code, rec.Body.String())
	}
	var chResp map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &chResp); err != nil {
		t.Fatal(err)
	}
	channelID := chResp["channelId"].(string)

	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, err := mw.CreateFormFile("file", "Screenshot 2026-12-16 at 10.00.00.png")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fw.Write(samplePNGBytes); err != nil {
		t.Fatal(err)
	}
	if err := mw.Close(); err != nil {
		t.Fatal(err)
	}
	upReq := httptest.NewRequest(http.MethodPost, "/api/pa/channels/"+channelID+"/attachments", &body)
	upReq.Header.Set("Content-Type", mw.FormDataContentType())
	upRec := httptest.NewRecorder()
	mux.ServeHTTP(upRec, upReq)
	if upRec.Code != http.StatusCreated {
		t.Fatalf("upload attachment: %d %s", upRec.Code, upRec.Body.String())
	}
	var uploaded map[string]any
	if err := json.Unmarshal(upRec.Body.Bytes(), &uploaded); err != nil {
		t.Fatal(err)
	}
	storedPath := uploaded["path"].(string)
	storedRef := uploaded["ref"].(string)
	if !strings.HasPrefix(storedPath, filepath.Join(dataDir, "channels", channelID, "attachments")) {
		t.Fatalf("unexpected storage path: %s", storedPath)
	}
	if uploaded["mime"] != "image/png" {
		t.Fatalf("expected image/png, got %v", uploaded["mime"])
	}

	// 2. Post an image-only message (no caption text) and verify history hydrates attachments cleanly.
	postBody, _ := json.Marshal(map[string]any{
		"action": "post",
		"text":   "",
		"items": []map[string]any{{
			"type": "localImage",
			"path": storedPath,
			"name": "Screenshot 2026-12-16 at 10.00.00.png",
			"mime": "image/png",
			"size": len(samplePNGBytes),
		}},
		"composer_document": map[string]any{
			"version": 1,
			"segments": []map[string]any{{
				"type":          "reference",
				"id":            "img-1",
				"referenceType": "attachment",
				"label":         "image1",
			}},
		},
	})
	postRec := httptest.NewRecorder()
	mux.ServeHTTP(postRec, httptest.NewRequest(http.MethodPost, "/api/pa/channels/"+channelID+"/messages", bytes.NewReader(postBody)))
	if postRec.Code != http.StatusOK {
		t.Fatalf("post message: %d %s", postRec.Code, postRec.Body.String())
	}
	var receipt map[string]any
	if err := json.Unmarshal(postRec.Body.Bytes(), &receipt); err != nil {
		t.Fatal(err)
	}
	entryID := receipt["entryId"].(string)

	histRec := httptest.NewRecorder()
	mux.ServeHTTP(histRec, httptest.NewRequest(http.MethodGet, "/api/pa/channels/"+channelID+"/history", nil))
	if histRec.Code != http.StatusOK {
		t.Fatalf("get history: %d %s", histRec.Code, histRec.Body.String())
	}
	var hist map[string]any
	if err := json.Unmarshal(histRec.Body.Bytes(), &hist); err != nil {
		t.Fatal(err)
	}
	histItems := hist["items"].([]any)
	if len(histItems) != 1 {
		t.Fatalf("expected 1 history item, got %d", len(histItems))
	}
	first := histItems[0].(map[string]any)
	if first["text"] != "" {
		t.Fatalf("expected empty text for image-only post, got %q", first["text"])
	}
	atts := first["attachments"].([]any)
	if len(atts) != 1 {
		t.Fatalf("expected 1 hydrated attachment, got %v", atts)
	}
	att0 := atts[0].(map[string]any)
	if att0["ref"] != storedRef || att0["kind"] != "image" || att0["name"] != "Screenshot 2026-12-16 at 10.00.00.png" {
		t.Fatalf("unexpected attachment projection: %v", att0)
	}

	// 3. GET channel entry attachment serves exact bytes with proper MIME & headers.
	getRec := httptest.NewRecorder()
	mux.ServeHTTP(getRec, httptest.NewRequest(http.MethodGet, "/api/pa/channels/"+url.PathEscape(channelID)+"/entries/"+url.PathEscape(entryID)+"/attachments/"+url.PathEscape(storedRef), nil))
	if getRec.Code != http.StatusOK {
		t.Fatalf("get channel attachment: %d %s", getRec.Code, getRec.Body.String())
	}
	if !bytes.Equal(getRec.Body.Bytes(), samplePNGBytes) {
		t.Fatalf("served bytes mismatch")
	}
	if getRec.Header().Get("Content-Type") != "image/png" {
		t.Fatalf("expected Content-Type image/png, got %q", getRec.Header().Get("Content-Type"))
	}
	if getRec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("missing nosniff header")
	}

	// 4. Bot DM attachment stored in <dataDir>/attachments/<sessionId>/<ref> serves cleanly
	//    via BOTH /api/pa/bots/{id}/entries/{entryId}/attachments/{ref} and /api/pa/channels/dm:{id}/entries/{entryId}/attachments/{ref}.
	sessDir := filepath.Join(dataDir, "attachments", bot.SessionID)
	if err := os.MkdirAll(sessDir, 0o700); err != nil {
		t.Fatal(err)
	}
	sessFile := "abcd1234-dm-shot.png"
	sessPath := filepath.Join(sessDir, sessFile)
	if err := os.WriteFile(sessPath, samplePNGBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	dmPostBody, _ := json.Marshal(map[string]any{
		"text": "check this",
		"key":  "dm-img-1",
		"items": []map[string]any{{
			"type": "localImage",
			"path": sessPath,
			"name": "dm-shot.png",
			"mime": "image/png",
			"size": len(samplePNGBytes),
		}},
	})
	dmPostRec := httptest.NewRecorder()
	mux.ServeHTTP(dmPostRec, httptest.NewRequest(http.MethodPost, "/api/pa/bots/"+bot.ID+"/messages", bytes.NewReader(dmPostBody)))
	if dmPostRec.Code != http.StatusCreated {
		t.Fatalf("post bot DM: %d %s", dmPostRec.Code, dmPostRec.Body.String())
	}
	var dmPostResp map[string]any
	if err := json.Unmarshal(dmPostRec.Body.Bytes(), &dmPostResp); err != nil {
		t.Fatal(err)
	}
	botEventID := dmPostResp["event"].(map[string]any)["id"].(string)

	botAttRec := httptest.NewRecorder()
	mux.ServeHTTP(botAttRec, httptest.NewRequest(http.MethodGet, "/api/pa/bots/"+bot.ID+"/entries/"+botEventID+"/attachments/"+sessFile, nil))
	if botAttRec.Code != http.StatusOK {
		t.Fatalf("get bot entry attachment from session store: %d %s", botAttRec.Code, botAttRec.Body.String())
	}
	if !bytes.Equal(botAttRec.Body.Bytes(), samplePNGBytes) || botAttRec.Header().Get("Content-Type") != "image/png" {
		t.Fatalf("unexpected bot entry attachment response: ct=%q len=%d", botAttRec.Header().Get("Content-Type"), botAttRec.Body.Len())
	}
}
