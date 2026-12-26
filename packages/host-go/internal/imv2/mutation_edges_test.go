package imv2

import (
	"context"
	"encoding/json"
	"io"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"

	"github.com/RichToyo/Gian-IM/pkg/contract"
	"github.com/RichToyo/Gian-IM/pkg/sdk"
)

type pausedReactionClient struct {
	sdk.Client
	resume  chan struct{}
	toggles atomic.Int32
}

func (c *pausedReactionClient) GetMessage(context.Context, string, string) (contract.Message, error) {
	var msg contract.Message
	if c.toggles.Load()%2 != 0 {
		msg.Reactions = []contract.Reaction{{Emoji: NormalizeReactionEmoji("-1"), MemberIDs: []string{"owner"}}}
	}
	return msg, nil
}

func (c *pausedReactionClient) ToggleReaction(context.Context, contract.ToggleReactionCmd) error {
	<-c.resume
	c.toggles.Add(1)
	return nil
}

func TestConcurrentReactionSetters(t *testing.T) {
	for action, on := range map[string]bool{"add": true, "remove": false} {
		t.Run(action, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				c := &pausedReactionClient{resume: make(chan struct{})}
				if !on {
					c.toggles.Store(1)
				}
				before := c.toggles.Load()
				r := &Runtime{client: c}
				for _, alias := range []string{"-1", "thumbsdown"} {
					go func() {
						if _, err := r.setReactionAs(t.Context(), contract.Actor{ID: "owner"}, "room", "post", alias, on); err != nil {
							t.Error(err)
						}
					}()
				}
				// Neither request can finish the SDK toggle until both have blocked.
				synctest.Wait()
				close(c.resume)
				synctest.Wait()
				if n := c.toggles.Load() - before; n != 1 {
					t.Errorf("present=%v: got %d toggles, want one", on, n)
				}
			})
		})
	}
}

func TestStaleReadAcknowledgment(t *testing.T) {
	rt, bridge, _, _ := setupPastedTextTestRuntime(t)
	ctx := t.Context()
	room, _, err := rt.OpenLocalDM(ctx, "bot-alpha")
	if err != nil {
		t.Fatal(err)
	}
	send := func(id, root string) contract.Message {
		msg, err := rt.Client().SendMessage(ctx, contract.SendMessageCmd{
			ClientMsgID: id, ConversationID: room.ID, Actor: rt.Owner(), Body: id, RootID: root,
		})
		if err != nil {
			t.Fatal(err)
		}
		return msg
	}
	root := send("root", "")
	for _, thread := range []*string{nil, &root.ID} {
		key := ""
		if thread != nil {
			key = *thread
		}
		first, last := send(key+"first", key), send(key+"last", key)
		for _, msg := range []contract.Message{last, first} {
			got, err := bridge.AckRead(ctx, room.ID, "1", thread, int(msg.Seq))
			if err != nil {
				t.Fatal(err)
			}
			if got["readThrough"] != int(last.Seq) {
				t.Errorf("thread=%t: stale ack returned %v, want %v", thread != nil, got["readThrough"], last.Seq)
			}
		}
		req := httptest.NewRequest("POST", "/", strings.NewReader(`{"last_read_message_id":"`+first.ID+`"}`))
		req.Header.Set("Content-Type", "application/json")
		req.SetPathValue("id", room.ID)
		rec := httptest.NewRecorder()
		if thread == nil {
			rt.handleMarkRead(rec, req)
		} else {
			req.SetPathValue("rootId", key)
			rt.handleMarkThreadRead(rec, req)
		}
		var result struct {
			Cursor struct {
				Seq int64   `json:"seq"`
				ID  *string `json:"last_read_message_id"`
			} `json:"read_cursor"`
		}
		if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &result) != nil || result.Cursor.Seq != last.Seq || result.Cursor.ID != nil {
			t.Errorf("stale HTTP ack: %s, want seq %d without stale ID", rec.Body, last.Seq)
		}
	}
}

type shortWakeClient struct{ sdk.Client }

func (shortWakeClient) DownloadAttachment(context.Context, string, string) (contract.AttachmentRef, io.ReadCloser, error) {
	return contract.AttachmentRef{Size: 10}, io.NopCloser(strings.NewReader("part")), nil
}

func TestWakeRejectsShortDownload(t *testing.T) {
	rt := &Runtime{client: shortWakeClient{}, attachmentDir: t.TempDir()}
	msg := contract.Message{ConversationID: "room", Attachments: []contract.AttachmentRef{{ID: "file"}}}
	if items, _ := rt.materializeWakeAttachments(t.Context(), "", msg); len(items) != 0 {
		t.Fatalf("published incomplete wake attachment: %+v", items)
	}
}

func TestWakeCacheRejectsPartialFile(t *testing.T) {
	rt, _, _, _ := setupPastedTextTestRuntime(t)
	ctx := t.Context()
	room, _, err := rt.OpenLocalDM(ctx, "bot-alpha")
	if err != nil {
		t.Fatal(err)
	}
	const body = "complete attachment"
	ref, err := rt.Client().UploadAttachment(ctx, room.ID, "note.txt", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	read := func() string {
		items, _ := rt.materializeWakeAttachments(ctx, "", contract.Message{ConversationID: room.ID, Attachments: []contract.AttachmentRef{ref}})
		if len(items) != 1 {
			t.Fatalf("got %d files", len(items))
		}
		return items[0]["path"].(string)
	}
	if err := os.Truncate(read(), 3); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(read()); err != nil || string(got) != body {
		t.Fatalf("wake delivered %q, %v; want full attachment", got, err)
	}
}
