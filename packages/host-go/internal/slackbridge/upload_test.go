package slackbridge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"

	c "github.com/RichToyo/Gian-IM/pkg/contract"
)

type uploadTransport func(*http.Request) (*http.Response, error)

func (f uploadTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestUploadTransientFailures(t *testing.T) {
	for _, failure := range []error{io.EOF, io.ErrUnexpectedEOF, syscall.ECONNRESET} {
		t.Run(failure.Error(), func(t *testing.T) {
			var allocated, posted, completed int
			const filename = "Screenshot 2026-12-23 at 10.46.05 AM.png"
			data := []byte{0, 255, 10, 32}
			transport := uploadTransport(func(r *http.Request) (*http.Response, error) {
				defer r.Body.Close()
				var body string
				switch r.URL.Path {
				case "/files.getUploadURLExternal":
					allocated++
					if r.PostFormValue("filename") != filename || r.PostFormValue("length") != "4" {
						t.Error("wrong filename or byte length")
					}
					body = `{"ok":true,"file_id":"F_TEST","upload_url":"https://files.slack.com/upload/v1/example"}`
				case "/upload/v1/example":
					posted++
					got, err := io.ReadAll(r.Body)
					if err != nil || !bytes.Equal(got, data) || r.Method != "POST" || r.ContentLength != int64(len(data)) ||
						r.Header.Get("Content-Type") != "application/octet-stream" || r.Header.Get("Authorization") != "" {
						t.Error("invalid raw upload")
					}
					if posted < 3 {
						return nil, failure
					}
				case "/files.completeUploadExternal":
					completed++
					var payload struct{ Files []struct{ ID, Title string } }
					if json.NewDecoder(r.Body).Decode(&payload) != nil || len(payload.Files) != 1 || payload.Files[0].Title != filename || payload.Files[0].ID != "F_TEST" {
						t.Error("unexpected completion")
					}
					body = `{"ok":true}`
				default:
					t.Fatalf("unexpected path %s", r.URL.Path)
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
			})
			client := NewSlackClient("https://slack.test", "fixture", "", "", &http.Client{Transport: transport})
			id, err := client.UploadFile(t.Context(), "C_TEST", "", "Screenshot 2026-12-23 at 10.46.05\u202fAM.png", data)
			if err != nil || id != "F_TEST" || allocated != 1 || posted != 3 || completed != 1 {
				t.Fatalf("upload: %s %v; calls %d/%d/%d", id, err, allocated, posted, completed)
			}
		})
	}
}

func TestUploadHTTP1Fallback(t *testing.T) {
	var posts atomic.Int32
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, _ := io.ReadAll(r.Body)
		if string(data) != "image" {
			t.Error("missing payload")
		}
		switch posts.Add(1) {
		case 1:
			if r.ProtoMajor != 2 {
				t.Error("expected initial HTTP/2 request")
			}
			// A truncated HTTP/2 response must not count as a completed upload.
			w.Header().Set("Content-Length", "20")
			fmt.Fprint(w, "short")
		case 2:
			if r.Proto != "HTTP/1.1" {
				t.Errorf("wrong retry protocol %s", r.Proto)
			}
			w.WriteHeader(http.StatusServiceUnavailable)
		case 3:
			if r.Proto != "HTTP/1.1" {
				t.Error("lost fallback protocol")
			}
		}
	}))
	server.EnableHTTP2 = true
	server.StartTLS()
	defer server.Close()
	client := NewSlackClient(server.URL, "fixture", "", "", server.Client())
	if err := client.postUpload(t.Context(), server.URL+"/upload/v1/example", []byte("image")); err != nil || posts.Load() != 3 {
		t.Fatalf("posts=%d err=%v", posts.Load(), err)
	}
}

func TestUploadRetryLimits(t *testing.T) {
	for _, tc := range []struct{ status, attempts int }{{400, 1}, {503, 4}, {0, 4}, {200, 1}} {
		ctx, cancel := context.WithCancel(t.Context())
		attempts := 0
		client := &SlackClient{http: &http.Client{Transport: uploadTransport(func(r *http.Request) (*http.Response, error) {
			r.Body.Close()
			attempts++
			if tc.status == 200 {
				cancel()
				return nil, io.EOF
			}
			if tc.status == 0 {
				return nil, syscall.ECONNRESET
			}
			return &http.Response{StatusCode: tc.status, Body: http.NoBody}, nil
		})}}
		err := client.postUpload(ctx, "https://files.slack.com/upload/v1/private", []byte("image"))
		cancel()
		if err == nil || strings.Contains(err.Error(), "private") || attempts != tc.attempts || (tc.status == 200 && !errors.Is(err, context.Canceled)) {
			t.Fatalf("status=%d attempts=%d err=%v", tc.status, attempts, err)
		}
	}
}

func TestBundledUploadNoEchoOrOwnerReattribution(t *testing.T) {
	for _, syncShareTS := range []bool{true, false} {
		name := "async-share-ts"
		if syncShareTS {
			name = "sync-share-ts"
		}
		t.Run(name, func(t *testing.T) {
			var (
				mu             sync.Mutex
				posts          int
				completes      int
				allocatedCount int
				lastComplete   map[string]any
			)
			m := fakeManager(t, func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/api/chat.postMessage":
					mu.Lock()
					posts++
					mu.Unlock()
					fmt.Fprint(w, `{"ok":true,"ts":"999.000"}`)
				case "/api/files.getUploadURLExternal":
					mu.Lock()
					allocatedCount++
					fid := fmt.Sprintf("F_BUNDLE_%d", allocatedCount)
					mu.Unlock()
					fmt.Fprintf(w, `{"ok":true,"file_id":"%s","upload_url":"http://%s/upload/%s"}`, fid, r.Host, fid)
				case "/upload/F_BUNDLE_1", "/upload/F_BUNDLE_2":
					_, _ = io.Copy(io.Discard, r.Body)
					w.WriteHeader(http.StatusOK)
				case "/api/files.completeUploadExternal":
					var payload map[string]any
					_ = json.NewDecoder(r.Body).Decode(&payload)
					mu.Lock()
					completes++
					lastComplete = payload
					mu.Unlock()
					if syncShareTS {
						fmt.Fprint(w, `{"ok":true,"files":[{"id":"F_BUNDLE_1","shares":{"private":{"C_BUNDLE":[{"ts":"1700000500.000100"}]}}}]}`)
					} else {
						fmt.Fprint(w, `{"ok":true,"files":[{"id":"F_BUNDLE_1","shares":{}}]}`)
					}
				default:
					t.Errorf("unexpected path %s", r.URL.Path)
				}
			})

			ctx := context.Background()
			ownerSlackID := "U_OWNER"
			ownerTok := "xoxp-owner-bundle"
			if _, err := m.UpdateConfig(ctx, ConfigUpdateRequest{
				OwnerSlackUserID: &ownerSlackID,
				UserToken:        &ownerTok,
			}); err != nil {
				t.Fatalf("UpdateConfig: %v", err)
			}
			botTok, appTok, appID := "xoxb-one", "xapp-one", "A_ONE"
			if _, _, err := m.UpsertBot(ctx, "one", BotUpsertRequest{
				SlackAppID: &appID,
				BotToken:   &botTok,
				AppToken:   &appTok,
			}); err != nil {
				t.Fatalf("UpsertBot: %v", err)
			}
			m.workspace.channels = map[string][]string{"C_BUNDLE": {"bot_one"}}
			cid, err := m.bindChannel(ctx, "C_BUNDLE", "bundle", []string{"bot_one"})
			if err != nil {
				t.Fatalf("bindChannel: %v", err)
			}
			lc := m.host.LocalClient()
			att1, err := lc.UploadAttachment(ctx, cid, "spec.txt", strings.NewReader("spec body"))
			if err != nil {
				t.Fatalf("UploadAttachment 1: %v", err)
			}
			att2, err := lc.UploadAttachment(ctx, cid, "chart.png", strings.NewReader("png bytes"))
			if err != nil {
				t.Fatalf("UploadAttachment 2: %v", err)
			}

			// Send as local bot with both text and two attachments.
			botSender := c.Actor{Kind: c.Bot, ID: "bot_one", HostID: m.host.LocalOwner().HostID}
			msg, err := lc.SendMessage(ctx, c.SendMessageCmd{
				ClientMsgID:    "bundle-bot-msg",
				ConversationID: cid,
				Actor:          botSender,
				Body:           "Here are both files",
				Attachments:    []c.AttachmentRef{att1, att2},
			})
			if err != nil {
				t.Fatalf("SendMessage: %v", err)
			}
			if err := m.mirrorGianMessage(ctx, msg, false); err != nil {
				t.Fatalf("mirrorGianMessage: %v", err)
			}

			mu.Lock()
			gotPosts, gotCompletes, gotPayload := posts, completes, lastComplete
			mu.Unlock()
			if gotPosts != 0 || gotCompletes != 1 {
				t.Fatalf("expected 0 chat.postMessage and 1 bundled completeUploadExternal, got posts=%d completes=%d", gotPosts, gotCompletes)
			}
			if gotPayload["initial_comment"] != "Here are both files" {
				t.Fatalf("unexpected initial_comment: %v", gotPayload["initial_comment"])
			}
			filesArr, _ := gotPayload["files"].([]any)
			if len(filesArr) != 2 {
				t.Fatalf("expected 2 bundled files in completeUploadExternal, got %+v", gotPayload["files"])
			}

			// Simulate Slack emitting the resulting file_share event carrying owner's
			// Slack user ID (e.g. xoxp- or shared app_id) plus the initial_comment text.
			// It MUST NOT be re-imported or re-attributed to LocalOwner.
			shareEvent := SlackEvent{
				Type:    "message",
				Subtype: "file_share",
				Channel: "C_BUNDLE",
				TS:      "1700000500.000100",
				User:    ownerSlackID,
				AppID:   "A_ONE",
				Text:    "Here are both files",
				Files: []SlackFile{
					{ID: "F_BUNDLE_1", Name: "spec.txt"},
					{ID: "F_BUNDLE_2", Name: "chart.png"},
				},
			}
			m.HandleSlackEvent(ctx, shareEvent)
			// Also replay as duplicate and as historical backfill.
			m.releaseSlackEvent("msg:C_BUNDLE:1700000500.000100")
			m.HandleSlackEvent(ctx, shareEvent)
			shareEvent.history = true
			if err := m.handleSlackMessageCreated(ctx, shareEvent); err != nil {
				t.Fatalf("backfill replay of own bundled upload: %v", err)
			}
			// Even an unexpected second file_share ts carrying only our uploaded file IDs
			// and owner user ID must not be re-imported or owner-attributed.
			otherTSEvent := shareEvent
			otherTSEvent.TS = "1700000500.000999"
			otherTSEvent.history = false
			m.HandleSlackEvent(ctx, otherTSEvent)

			mapping, ok, err := m.store.GetMessageBySlackTS("C_BUNDLE", "1700000500.000100")
			if err != nil || !ok || mapping.GianMsgID != msg.ID || mapping.Origin != OriginGian {
				t.Fatalf("expected outbound message_map for bundled file_share ts, got mapping=%+v ok=%v err=%v", mapping, ok, err)
			}
			msgs, err := lc.ListMessages(ctx, cid, "")
			if err != nil {
				t.Fatalf("ListMessages: %v", err)
			}
			if len(msgs) != 1 {
				t.Fatalf("bundled upload echoed back as duplicate message(s): %+v", msgs)
			}
			if msgs[0].Sender.ID != "bot_one" || msgs[0].Sender.ID == m.host.LocalOwner().ID {
				t.Fatalf("bundled message sender corrupted or owner-attributed: %+v", msgs[0])
			}
		})
	}
}

func TestBundledUploadFallbackToSeparateMessagesOnError(t *testing.T) {
	var (
		mu               sync.Mutex
		posts            int
		bundleAttempts   int
		plainCompletions int
		postText         string
	)
	m := fakeManager(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/files.getUploadURLExternal":
			fmt.Fprintf(w, `{"ok":true,"file_id":"F_FALLBACK","upload_url":"http://%s/upload"}`, r.Host)
		case "/upload":
			_, _ = io.Copy(io.Discard, r.Body)
			w.WriteHeader(http.StatusOK)
		case "/api/files.completeUploadExternal":
			var payload map[string]any
			_ = json.NewDecoder(r.Body).Decode(&payload)
			mu.Lock()
			if payload["initial_comment"] != nil {
				bundleAttempts++
				mu.Unlock()
				fmt.Fprint(w, `{"ok":false,"error":"invalid_arguments"}`)
				return
			}
			plainCompletions++
			mu.Unlock()
			fmt.Fprint(w, `{"ok":true}`)
		case "/api/chat.postMessage":
			var payload struct{ Text string }
			_ = json.NewDecoder(r.Body).Decode(&payload)
			mu.Lock()
			posts++
			postText = payload.Text
			mu.Unlock()
			fmt.Fprint(w, `{"ok":true,"ts":"1700000600.000100"}`)
		default:
			t.Errorf("unexpected path %s", r.URL.Path)
		}
	})

	ctx := context.Background()
	botTok, appTok, appID := "xoxb-one", "xapp-one", "A_ONE"
	if _, _, err := m.UpsertBot(ctx, "one", BotUpsertRequest{
		SlackAppID: &appID,
		BotToken:   &botTok,
		AppToken:   &appTok,
	}); err != nil {
		t.Fatalf("UpsertBot: %v", err)
	}
	m.workspace.channels = map[string][]string{"C_FALLBACK": {"bot_one"}}
	cid, err := m.bindChannel(ctx, "C_FALLBACK", "fallback", []string{"bot_one"})
	if err != nil {
		t.Fatalf("bindChannel: %v", err)
	}
	lc := m.host.LocalClient()
	att, err := lc.UploadAttachment(ctx, cid, "notes.txt", strings.NewReader("notes"))
	if err != nil {
		t.Fatalf("UploadAttachment: %v", err)
	}
	msg, err := lc.SendMessage(ctx, c.SendMessageCmd{
		ClientMsgID:    "fallback-msg",
		ConversationID: cid,
		Actor:          m.host.LocalOwner(),
		Body:           "Please review",
		Attachments:    []c.AttachmentRef{att},
	})
	if err != nil {
		t.Fatalf("SendMessage: %v", err)
	}
	if err := m.mirrorGianMessage(ctx, msg, false); err != nil {
		t.Fatalf("mirrorGianMessage fallback: %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if bundleAttempts != 1 || posts != 1 || plainCompletions != 1 || postText != "Please review" {
		t.Fatalf("expected 1 failed bundle attempt -> 1 chat.postMessage + 1 plain upload, got bundle=%d posts=%d plain=%d text=%q",
			bundleAttempts, posts, plainCompletions, postText)
	}
}
