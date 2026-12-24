package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imv2"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/slackbridge"
)

func TestPastedTextReachesSlackBridgeOutbound(t *testing.T) {
	ctx := context.Background()
	rt, err := imv2.NewRuntime(ctx, imv2.Options{
		DataDir:          t.TempDir(),
		StandaloneHostID: "host-slack-paste-test",
	})
	if err != nil {
		t.Fatalf("NewRuntime: %v", err)
	}
	rt.RegisterLocalBot(imv2.LocalBot{
		ID:          "bot-one",
		MemberID:    "bot_bot-one",
		Handle:      "one",
		DisplayName: "Bot One",
	})
	rt.Start(ctx)
	defer func() { _ = rt.Close(context.Background()) }()

	var mu sync.Mutex
	type uploadedFile struct {
		filename       string
		body           string
		channel        string
		initialComment string
	}
	var pendingNames []string
	var uploadedBodies []string
	var completedFiles []uploadedFile
	var postedTexts []string
	uploadReady := make(chan struct{}, 8)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/auth.test":
			fmt.Fprint(w, `{"ok":true,"user_id":"U_ONE","bot_id":"B_ONE"}`)
		case "/conversations.info":
			fmt.Fprint(w, `{"ok":true,"channel":{"id":"D_PASTE","is_im":true}}`)
		case "/chat.postMessage":
			var req struct {
				Text string `json:"text"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			mu.Lock()
			postedTexts = append(postedTexts, req.Text)
			ts := fmt.Sprintf("1700000000.%06d", len(postedTexts))
			mu.Unlock()
			fmt.Fprintf(w, `{"ok":true,"ts":%q}`, ts)
		case "/files.getUploadURLExternal":
			name := r.PostFormValue("filename")
			mu.Lock()
			pendingNames = append(pendingNames, name)
			fileID := fmt.Sprintf("F_PASTE_%d", len(pendingNames))
			mu.Unlock()
			fmt.Fprintf(w, `{"ok":true,"file_id":%q,"upload_url":"http://%s/upload"}`, fileID, r.Host)
		case "/upload":
			raw, _ := io.ReadAll(r.Body)
			mu.Lock()
			uploadedBodies = append(uploadedBodies, string(raw))
			mu.Unlock()
			w.WriteHeader(http.StatusOK)
		case "/files.completeUploadExternal":
			var payload struct {
				ChannelID      string `json:"channel_id"`
				InitialComment string `json:"initial_comment"`
			}
			_ = json.NewDecoder(r.Body).Decode(&payload)
			mu.Lock()
			idx := len(completedFiles)
			var name, body string
			if idx < len(pendingNames) {
				name = pendingNames[idx]
			}
			if idx < len(uploadedBodies) {
				body = uploadedBodies[idx]
			}
			completedFiles = append(completedFiles, uploadedFile{
				filename:       name,
				body:           body,
				channel:        payload.ChannelID,
				initialComment: payload.InitialComment,
			})
			mu.Unlock()
			fmt.Fprint(w, `{"ok":true}`)
			if flusher, ok := w.(http.Flusher); ok {
				flusher.Flush()
			}
			uploadReady <- struct{}{}
		default:
			fmt.Fprint(w, `{"ok":true}`)
		}
	}))
	defer srv.Close()

	vault, err := im.NewAEADKeyVault(make([]byte, 32))
	if err != nil {
		t.Fatalf("NewAEADKeyVault: %v", err)
	}
	mgr, err := slackbridge.NewManager(slackbridge.ManagerOptions{
		DataDir:         t.TempDir(),
		Host:            &imv2SlackBridgeAdapter{rt: rt},
		SlackAPIBaseURL: srv.URL,
		KeyVault:        vault,
	})
	if err != nil {
		t.Fatalf("slackbridge.NewManager: %v", err)
	}
	defer func() { _ = mgr.Close(context.Background()) }()

	botTok, appTok, appID, dmChan := "xoxb-one", "xapp-one", "A_ONE", "D_PASTE"
	if _, _, err := mgr.UpsertBot(ctx, "bot-one", slackbridge.BotUpsertRequest{
		BotToken:    &botTok,
		AppToken:    &appTok,
		SlackAppID:  &appID,
		DMChannelID: &dmChan,
	}); err != nil {
		t.Fatalf("UpsertBot: %v", err)
	}
	enabled := true
	ownerTok := "xoxp-owner"
	if _, err := mgr.UpdateConfig(ctx, slackbridge.ConfigUpdateRequest{Enabled: &enabled, UserToken: &ownerTok}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}

	dmConv, _, err := rt.OpenLocalDM(ctx, "bot-one")
	if err != nil {
		t.Fatalf("OpenLocalDM: %v", err)
	}
	mgr.Start(ctx)

	bridge := rt.NewPABridge()
	waitUpload := func(wantCount int) {
		t.Helper()
		deadline := time.After(5 * time.Second)
		for {
			mu.Lock()
			n := len(completedFiles)
			mu.Unlock()
			if n >= wantCount {
				return
			}
			select {
			case <-uploadReady:
			case <-deadline:
				t.Fatalf("timed out waiting for %d Slack file uploads (got %d)", wantCount, n)
			}
		}
	}

	// 1. Caption + folded pastedText context item.
	pastedBlock := "error: timeout dialing backend.example.test:443\nattempt=1\nattempt=2\nattempt=3"
	if _, err := bridge.PostMessage(ctx, dmConv.ID, pa.UnifiedIMPostRequest{
		Text: "Sharing the full error trace",
		ContextItems: []map[string]any{
			{
				"type":      "pastedText",
				"id":        "paste-slack-1",
				"text":      pastedBlock,
				"lineCount": 4,
				"byteSize":  len(pastedBlock),
			},
		},
	}); err != nil {
		t.Fatalf("PostMessage caption+paste: %v", err)
	}
	waitUpload(1)

	// 2. Paste-only message (empty Text) -> must upload directly with no bogus [Attachment] chat post.
	pasteOnly := "paste-only block for Slack:\nline 1\nline 2"
	if _, err := bridge.PostMessage(ctx, dmConv.ID, pa.UnifiedIMPostRequest{
		Text: "",
		ContextItems: []map[string]any{
			{
				"type":      "pastedText",
				"id":        "paste-slack-2",
				"text":      pasteOnly,
				"lineCount": 3,
				"byteSize":  len(pasteOnly),
			},
		},
	}); err != nil {
		t.Fatalf("PostMessage paste-only: %v", err)
	}
	waitUpload(2)

	// 3. Very large paste (80 KiB, exceeding Slack's chat.postMessage text/block limits).
	largePaste := "LARGE_SLACK_START\n" + strings.Repeat("trace line from host.example.test\n", 2400) + "LARGE_SLACK_END"
	if _, err := bridge.PostMessage(ctx, dmConv.ID, pa.UnifiedIMPostRequest{
		Text: "",
		ContextItems: []map[string]any{
			{
				"type":      "pastedText",
				"id":        "paste-slack-3",
				"text":      largePaste,
				"lineCount": strings.Count(largePaste, "\n") + 1,
				"byteSize":  len(largePaste),
			},
		},
	}); err != nil {
		t.Fatalf("PostMessage large paste: %v", err)
	}
	waitUpload(3)

	mu.Lock()
	defer mu.Unlock()

	if len(postedTexts) != 0 {
		t.Fatalf("expected 0 standalone Slack chat.postMessage calls (caption bundled via initial_comment and no [Attachment] placeholder), got %+v", postedTexts)
	}
	if len(completedFiles) != 3 {
		t.Fatalf("expected 3 uploaded Slack paste files, got %d", len(completedFiles))
	}
	wantBodies := []string{pastedBlock, pasteOnly, largePaste}
	wantComments := []string{"Sharing the full error trace", "", ""}
	for i, want := range wantBodies {
		got := completedFiles[i]
		if got.channel != "D_PASTE" {
			t.Fatalf("upload %d channel = %q, want D_PASTE", i, got.channel)
		}
		if got.filename != "pasted-text-1.txt" {
			t.Fatalf("upload %d filename = %q, want pasted-text-1.txt", i, got.filename)
		}
		if got.initialComment != wantComments[i] {
			t.Fatalf("upload %d initial_comment = %q, want %q", i, got.initialComment, wantComments[i])
		}
		if got.body != want {
			t.Fatalf("upload %d body mismatch: got len=%d, want len=%d", i, len(got.body), len(want))
		}
	}
}
