package imv2

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-IM/pkg/sdk"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

type contextItemClient struct {
	sdk.Client
	uploads      atomic.Int32
	beforeReturn func(contract.Message)
}

func (c *contextItemClient) UploadAttachment(ctx context.Context, channel, name string, data io.Reader) (contract.AttachmentRef, error) {
	c.uploads.Add(1)
	return c.Client.UploadAttachment(ctx, channel, name, data)
}

func (c *contextItemClient) SendMessage(ctx context.Context, cmd contract.SendMessageCmd) (contract.Message, error) {
	msg, err := c.Client.SendMessage(ctx, cmd)
	if err == nil && c.beforeReturn != nil {
		c.beforeReturn(msg)
	}
	return msg, err
}

func contextItemHTTP(t *testing.T, rt *Runtime) (*http.ServeMux, *contextItemClient) {
	t.Helper()
	dir := t.TempDir()
	db, err := sqlite.Open(t.Context(), sqlite.Options{Path: filepath.Join(dir, "pa.db")})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	engine, err := pa.NewEngine(pa.EngineOptions{DB: db, DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	engine.SetUnifiedIMBridge(rt.NewPABridge())
	mux := http.NewServeMux()
	engine.RegisterRoutes(mux)
	rt.mu.Lock()
	client := &contextItemClient{Client: rt.client}
	rt.client = client
	rt.mu.Unlock()
	return mux, client
}

func postContextItem(t *testing.T, mux *http.ServeMux, channel string, payload map[string]any, status int) string {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/pa/channels/"+channel+"/messages", bytes.NewReader(raw))
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != status {
		t.Fatalf("POST got %d, want %d: %s", rec.Code, status, rec.Body)
	}
	if status != http.StatusOK {
		return rec.Body.String()
	}
	var receipt struct{ EntryID string }
	if err := json.Unmarshal(rec.Body.Bytes(), &receipt); err != nil || receipt.EntryID == "" {
		t.Fatalf("missing entry ID: %s (%v)", rec.Body, err)
	}
	return receipt.EntryID
}

func TestFolderContextHTTP(t *testing.T) {
	ctx := t.Context()
	dir := filepath.Join(t.TempDir(), "project files")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	link := dir + "-link"
	if err := os.Symlink(dir, link); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, kind, path, caption string
		dm, early                 bool
	}{
		{"channel", "file", dir, "Review this", false, true},
		{"dm", "file", dir, "Review this", true, false},
		{"explicit", "folder", dir, "Review this", true, true},
		{"symlink", "file", link, "", false, false},
		{"default", "", dir, "", true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// Drive the event handoff on either side of SendMessage returning.
			wakes := make(chan im.BotWakeRequest, 1)
			rt, err := NewRuntime(ctx, Options{
				DataDir: t.TempDir(), StandaloneHostID: "host-folder",
				WakeFunc: func(_ context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
					wakes <- req
					return im.BotWakeResult{}, nil
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = rt.Close(context.Background()) })
			rt.RegisterLocalBot(LocalBot{ID: "alpha", MemberID: "bot_alpha", Handle: "alpha"})
			var conv contract.Conversation
			if tc.dm {
				conv, _, err = rt.OpenLocalDM(ctx, "alpha")
			} else {
				conv, _, err = rt.CreateLocalChannel(ctx, "Project", "", []string{"bot_alpha"}, false)
			}
			if err != nil {
				t.Fatal(err)
			}
			mux, client := contextItemHTTP(t, rt)
			var wake im.BotWakeRequest
			deliver := func(msg contract.Message) {
				if err := rt.offer(ctx, msg, false, nil); err != nil {
					t.Fatal(err)
				}
				wake = waitWakeRequest(t, wakes)
			}
			if tc.early {
				client.beforeReturn = deliver
			}
			item := map[string]any{"path": tc.path}
			payload := map[string]any{"text": tc.caption, "context_items": []any{item}}
			if !tc.dm {
				payload["mentionedBotIds"] = []string{"alpha"}
			}
			if tc.kind != "" {
				item["type"], item["id"], item["name"] = tc.kind, "ref1", "Project"
				ref := map[string]any{"type": "reference", "referenceType": "context", "id": "ref1", "label": "Project"}
				if tc.kind == "file" {
					ref["kind"] = "file"
				}
				payload["composer_document"] = map[string]any{"version": 1, "segments": []any{ref}}
			}
			id := postContextItem(t, mux, conv.ID, payload, http.StatusOK)
			msg, err := client.GetMessage(ctx, conv.ID, id)
			if err != nil {
				t.Fatal(err)
			}
			if client.uploads.Load() != 0 || len(msg.Attachments) != 0 || strings.Contains(msg.Body, tc.path) {
				t.Fatalf("unexpected upload or shared path: %+v", msg)
			}
			if !tc.early {
				deliver(msg)
			}
			envelope := im.FormatWakeEnvelope(wake.Conversation, wake.Messages, 1, 0, wake.DeliveredAt)
			want := fmt.Sprintf("[Folder: %q]", tc.path)
			if tc.caption != "" {
				want = tc.caption + "\n" + want
			}
			if len(wake.Items) != 0 || wake.Message.Body != want || strings.Count(envelope, tc.path) != 1 {
				t.Fatalf("unexpected wake: %q, items: %v", envelope, wake.Items)
			}
			other := msg
			other.Sender.ID = "another-member"
			if got := rt.localWakeMessage(ctx, other); got.Body != msg.Body {
				t.Fatalf("unexpected local context for non-owner: %q", got.Body)
			}
			history, err := rt.NewPABridge().GetHistory(ctx, conv.ID, "", 10)
			if err != nil {
				t.Fatal(err)
			}
			rows := history["items"].([]map[string]any)
			if len(rows) != 1 || rows[0]["id"] != id || rows[0]["text"] != tc.caption {
				t.Fatalf("unexpected history: %#v", rows)
			}
			items, _ := rows[0]["context_items"].([]map[string]any)
			if len(items) != 1 || items[0]["type"] != "folder" || items[0]["path"] != tc.path {
				t.Fatalf("unexpected folder: %#v", items)
			}
			if tc.kind == "" {
				if id, _ := items[0]["id"].(string); id == "" || items[0]["name"] != filepath.Base(tc.path) {
					t.Fatalf("incomplete folder chip: %#v", items)
				}
			} else {
				doc := rows[0]["composer_document"].(map[string]any)
				ref := doc["segments"].([]any)[0].(map[string]any)
				if items[0]["id"] != "ref1" || items[0]["name"] != "Project" || ref["id"] != "ref1" || ref["kind"] != nil {
					t.Fatalf("incorrect folder reference: %#v, %#v", items, ref)
				}
			}
		})
	}
}

func TestFileContextHTTP(t *testing.T) {
	ctx := t.Context()
	rt, _, _, wakes := setupPastedTextTestRuntime(t)
	dm, _, err := rt.OpenLocalDM(ctx, "bot-alpha")
	if err != nil {
		t.Fatal(err)
	}
	mux, client := contextItemHTTP(t, rt)
	path := filepath.Join(t.TempDir(), "notes.txt")
	if err := os.WriteFile(path, []byte("notes"), 0600); err != nil {
		t.Fatal(err)
	}
	post := func(path string, status int) string {
		t.Helper()
		return postContextItem(t, mux, dm.ID, map[string]any{
			"context_items": []any{map[string]any{"type": "file", "path": path}},
		}, status)
	}
	dir := filepath.Dir(path)
	id := postContextItem(t, mux, dm.ID, map[string]any{
		"context_items": []any{
			map[string]any{"type": "file", "path": path, "id": "file"},
			map[string]any{"type": "file", "path": dir},
		},
	}, http.StatusOK)
	msg, err := client.GetMessage(ctx, dm.ID, id)
	if err != nil || len(msg.Attachments) != 1 || msg.Attachments[0].Name != "notes.txt" {
		t.Fatalf("file not attached: %+v, %v", msg, err)
	}
	_, rc, err := client.DownloadAttachment(ctx, dm.ID, msg.Attachments[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	data, err := io.ReadAll(rc)
	_ = rc.Close()
	if err != nil || string(data) != "notes" {
		t.Fatalf("attachment body: %q, %v", data, err)
	}
	wake := waitWakeRequest(t, wakes)
	if len(wake.Items) != 1 || !strings.Contains(wake.Message.Body, fmt.Sprintf("[Folder: %q]", dir)) {
		t.Fatalf("mixed wake: %q, items: %v", wake.Message.Body, wake.Items)
	}
	if err := os.Truncate(path, 0); err != nil {
		t.Fatal(err)
	}
	if body := post(path, http.StatusBadRequest); !strings.Contains(body, "empty") {
		t.Fatalf("empty file: %s", body)
	}
	if err := os.Truncate(path, maxV2AttachmentBytes+1); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		path   string
		status int
		reason string
	}{
		{path, http.StatusBadRequest, "25 MiB"},
		{path + ".missing", http.StatusNotFound, "unavailable"},
		{os.DevNull, http.StatusBadRequest, "regular file"},
		{".", http.StatusBadRequest, "path is required"},
	} {
		if body := post(tc.path, tc.status); !strings.Contains(body, tc.reason) {
			t.Errorf("%q: %s", tc.path, body)
		}
	}
	postContextItem(t, mux, dm.ID, map[string]any{
		"items": []any{map[string]any{"type": "localFile", "path": dir}},
	}, http.StatusBadRequest)
	if client.uploads.Load() != 1 {
		t.Fatalf("expected one upload, got %d", client.uploads.Load())
	}
}
