package imv2

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-IM/pkg/sdk"
)

// TestMaterializeWakeAttachmentsDetachedFromCanceledCallerAndStreamsLargeBody verifies
// two regression invariants:
//  1. A large (>64 KiB) streamed attachment body is read to completion BEFORE the
//     download context is canceled (previously cancel() ran before io.ReadAll, failing
//     at 4096 bytes with "context canceled").
//  2. Passing an already-canceled caller context (e.g., a completed HTTP request ctx)
//     does NOT abort wake attachment materialization because downloadWakeAttachmentBytes
//     detaches into a bounded timeout context.
func TestMaterializeWakeAttachmentsDetachedFromCanceledCallerAndStreamsLargeBody(t *testing.T) {
	wantBytes := make([]byte, 72*1024)
	copy(wantBytes, []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a})
	for i := 8; i < len(wantBytes); i++ {
		wantBytes[i] = byte((i * 31) % 251)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/v2/attachments/download" {
			t.Logf("unexpected attachment download request: %s %s", r.Method, r.URL.Path)
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "image/png")
		w.Header().Set("Content-Disposition", `inline; filename="shot.png"`)
		flusher, _ := w.(http.Flusher)
		// Stream in 4 KiB chunks with tiny pauses to simulate real WAN body streaming.
		const chunk = 4096
		for off := 0; off < len(wantBytes); off += chunk {
			end := off + chunk
			if end > len(wantBytes) {
				end = len(wantBytes)
			}
			if _, err := w.Write(wantBytes[off:end]); err != nil {
				return
			}
			if flusher != nil {
				flusher.Flush()
			}
			select {
			case <-r.Context().Done():
				return
			case <-time.After(1 * time.Millisecond):
			}
		}
	}))
	defer srv.Close()

	remote, err := sdk.NewRemote(sdk.RemoteConfig{
		BaseURL:     srv.URL,
		HTTPClient:  srv.Client(),
		LocalHostID: "dev-wake-test",
		SignRequest: func(*http.Request, []byte) error { return nil },
	})
	if err != nil {
		t.Fatalf("sdk.NewRemote: %v", err)
	}

	rt := &Runtime{
		attachmentDir: filepath.Join(t.TempDir(), "im-v2-attachments"),
		client:        remote,
	}

	// Simulate a caller context that was ALREADY canceled when the triggering HTTP request finished.
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()

	msg := contract.Message{
		ID:             "msg-1",
		ConversationID: "conv-1",
		Attachments: []contract.AttachmentRef{
			{
				ID:          "att-large",
				Name:        "shot.png",
				ContentType: "image/png",
				Size:        int64(len(wantBytes)),
			},
		},
	}

	items, notes := rt.materializeWakeAttachments(canceledCtx, "bot_1", msg)
	if len(items) != 1 || len(notes) != 1 {
		t.Fatalf("expected 1 materialized wake attachment item and note, got items=%+v notes=%+v", items, notes)
	}
	localPath, _ := items[0]["path"].(string)
	got, err := os.ReadFile(localPath)
	if err != nil {
		t.Fatalf("read materialized attachment %q: %v", localPath, err)
	}
	if !bytes.Equal(got, wantBytes) {
		t.Fatalf("materialized attachment mismatch: got %d bytes, want %d bytes", len(got), len(wantBytes))
	}
}
