package session

import (
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
)

func TestIMAttachmentDeliveryScope(t *testing.T) {
	const path = "/cache/file"
	ctx := WithIMAttachments(t.Context(), "delivery", "room #1", []map[string]any{
		{"path": path, "ref": "part-1?x#y%"},
	})
	if imFilesFor(ctx, "another") != nil {
		t.Fatal("IM file escaped its delivery")
	}
	for _, invalid := range []string{"", ".", "..", "x/y", "a\\b", "x\x00", "../other", " room"} {
		if validIMSegment(invalid) {
			t.Errorf("accepted invalid segment %q", invalid)
		}
	}
	items := []proxy.InputItem{
		{Type: "localImage", Path: path, Name: "screen.png", MIME: "image/png", Size: 123},
		{Type: "localFile", Path: "/uploads/file", Name: "notes.txt"},
	}
	data := map[string]any{}
	addMessageMetadata(data, "session", "", items, imFilesFor(ctx, "delivery"))
	files := data["attachments"].([]map[string]any)
	if len(files) != 2 || files[0]["url"] != "/api/pa/channels/room%20%231/attachments/part-1%3Fx%23y%25" ||
		files[0]["size"] != int64(123) || files[1]["url"] != "/api/sessions/session/attachments/file" {
		t.Fatalf("unexpected mixed attachments: %v", files)
	}
	// Proxy replay and ordinary composer input cannot assert an IM origin.
	_, _, data, _ = ProjectProxyNotification(&proxy.Notification{
		SessionID: "session", Data: proxy.InputRecordedData{Input: items},
	}, nil)
	if got := data["attachments"].([]map[string]any)[0]["url"]; got != "/api/sessions/session/attachments/file" {
		t.Fatalf("untrusted input got %q", got)
	}
}

func TestIMAttachmentSteerAndQueue(t *testing.T) {
	e := newQueueEnv(t)
	e.send("hold:through-steer")
	c := e.connect()
	c.follow(e.sess.ID)
	for _, tc := range []struct{ policy, state string }{{"steer", "steered"}, {"queue", "queued"}} {
		policy := tc.policy
		ctx := WithIMAttachments(t.Context(), policy, "room", []map[string]any{{"path": "/cache/file", "ref": policy}})
		r, err := e.SendMessage(ctx, SendMessageInput{
			SessionID: e.sess.ID, DeliveryID: policy, Text: policy, Busy: policy,
			Items: []proxy.InputItem{{Type: "text", Text: policy}, {Type: "localFile", Path: "/cache/file"}},
		})
		if err != nil {
			t.Fatal(err)
		}
		if r.State != tc.state {
			t.Fatalf("%s got state %s", policy, r.State)
		}
		if policy == "queue" {
			if _, _, _, err := e.SendQueueNow(t.Context(), e.sess.ID, nil); err != nil {
				t.Fatal(err)
			}
		}
		data := c.readFrame("event", "user_message")["data"].(map[string]any)
		if got := data["attachments"].([]any)[0].(map[string]any)["url"]; got != "/api/pa/channels/room/attachments/"+policy {
			t.Fatalf("wrong %s URL: %s", policy, got)
		}
	}
}

func TestIMAttachmentMapInput(t *testing.T) {
	e := newQueueEnv(t)
	turn := e.send("hold:files")
	items := []map[string]any{{
		"type": "localFile", "name": "notes.txt", "path": "/cache/notes.txt",
		"ref": "file-1", "url": "https://untrusted.invalid",
	}}
	ctx := WithIMAttachments(t.Context(), "wake", "room", items)
	for _, tc := range []struct{ id, url string }{
		{"wake", "/api/pa/channels/room/attachments/file-1"},
		{"other", "/api/sessions/" + e.sess.ID + "/attachments/notes.txt"},
	} {
		ev, err := e.Events().AppendEvent(ctx, e.sess.ID, turn.TurnID, "", "user_message", map[string]any{
			"delivery_id": tc.id, "input": items,
		})
		if err != nil {
			t.Fatal(err)
		}
		if got := ev.Data["attachments"].([]map[string]any)[0]["url"]; got != tc.url {
			t.Fatalf("got %s, want %s", got, tc.url)
		}
	}
}
