package slackbridge

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imv2"
)

// A file somebody shares in Slack is kept by the Host like any other: the
// conversation's Files tab lists it, its address answers HEAD and GET, and both
// say 404 once the stored file is gone from the disk.
func TestSlackFileInConversationHistory(t *testing.T) {
	ctx, dir := t.Context(), t.TempDir()
	rt, err := imv2.NewRuntime(ctx, imv2.Options{DataDir: dir, LocalHostID: "host-test"})
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Close(context.Background())
	rt.RegisterLocalBot(imv2.LocalBot{ID: "one", MemberID: "bot_one", Handle: "one", DisplayName: "One"})
	conv, _, err := rt.CreateLocalChannel(ctx, "Mapped", "", []string{"bot_one"}, true)
	if err != nil {
		t.Fatal(err)
	}
	const body = "run,minutes\n1,14\n"
	m := localBridge(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/files/numbers.csv":
			fmt.Fprint(w, body)
		default:
			fmt.Fprint(w, `{"ok":true}`)
		}
	})
	m.host.(*testHostAdapter).client = rt.LocalClient()
	m.workspace.channels = map[string][]string{"C_MAPPED": {"bot_one"}}
	if err := m.store.SetChannelMap(conv.ID, "C_MAPPED"); err != nil {
		t.Fatal(err)
	}
	slack := m.apiBaseURL[:len(m.apiBaseURL)-len("/api")]
	if err := m.handleSlackMessageCreated(ctx, SlackEvent{
		Type: "message", Subtype: "file_share", Channel: "C_MAPPED", TS: "1700000500.000100", User: "U_OWNER", Text: "The numbers",
		Files: []SlackFile{{ID: "F_NUMBERS", Name: "numbers.csv", URLPrivateDownload: slack + "/files/numbers.csv"}},
	}); err != nil {
		t.Fatal(err)
	}

	mux := http.NewServeMux()
	host := httptest.NewServer(mux)
	defer host.Close()
	rt.RegisterRoutesWithOptions(mux, im.HTTPOptions{BindHost: strings.Split(host.Listener.Addr().String(), ":")[0], ExpectedOrigin: host.URL})
	files := rt.NewPABridge()
	mux.HandleFunc("GET /api/pa/channels/{channelId}/attachments/{ref}", func(w http.ResponseWriter, r *http.Request) {
		files.HandleDownloadAttachment(w, r, nil)
	})
	ask := func(method, path string) (*http.Response, string) {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, method, host.URL+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		res, err := host.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		got, err := io.ReadAll(res.Body)
		if err != nil {
			t.Fatal(err)
		}
		return res, string(got)
	}
	var found struct {
		Items []struct {
			Attachments []struct {
				ID     string `json:"id"`
				Name   string `json:"name"`
				RawURL string `json:"raw_url"`
			} `json:"attachments"`
		} `json:"items"`
	}
	list, text := ask("GET", "/api/im/conversations/"+conv.ID+"/search?kind=files")
	if err := json.Unmarshal([]byte(text), &found); err != nil || len(found.Items) != 1 || len(found.Items[0].Attachments) != 1 {
		t.Fatalf("the Slack file is not listed: %d %s", list.StatusCode, text)
	}
	file := found.Items[0].Attachments[0]
	if file.Name != "numbers.csv" {
		t.Fatalf("name = %q", file.Name)
	}
	if head, _ := ask("HEAD", file.RawURL); head.StatusCode != 200 || head.ContentLength != int64(len(body)) {
		t.Fatalf("HEAD = %d, %d bytes", head.StatusCode, head.ContentLength)
	}
	if res, got := ask("GET", file.RawURL); res.StatusCode != 200 || got != body {
		t.Fatalf("GET = %d %q", res.StatusCode, got)
	}
	if err := os.Remove(filepath.Join(dir, "im-v2-attachments", conv.ID, file.ID)); err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{"HEAD", "GET"} {
		if gone, _ := ask(method, file.RawURL); gone.StatusCode != 404 || gone.Header.Get("Cache-Control") != "" {
			t.Fatalf("%s of a file that is gone = %d %v", method, gone.StatusCode, gone.Header)
		}
	}
}
