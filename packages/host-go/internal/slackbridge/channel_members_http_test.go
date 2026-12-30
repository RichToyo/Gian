package slackbridge

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imv2"
	"github.com/RichToyo/Gian-IM/pkg/contract"
)

// Feed the real local HTTP mutation's committed events into the bridge. An
// invitation is a later, best-effort Slack call, not part of the HTTP result.
func TestChannelAddMembersSlackBridge(t *testing.T) {
	ctx := t.Context()
	rt, err := imv2.NewRuntime(ctx, imv2.Options{DataDir: t.TempDir(), LocalHostID: "host-test"})
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Close(context.Background())
	for _, id := range []string{"one", "two", "unmapped"} {
		rt.RegisterLocalBot(imv2.LocalBot{ID: id, MemberID: "bot_" + id, Handle: id, DisplayName: id})
	}
	conv, _, err := rt.CreateLocalChannel(ctx, "Mapped", "", []string{"bot_one"}, true)
	if err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	m := localBridge(t, func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Channel, Users string }
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || r.URL.Path != "/api/conversations.invite" || body.Channel != "C_MAPPED" || body.Users != "U_two" {
			t.Errorf("unexpected Slack request: %s %+v %v", r.URL.Path, body, err)
		}
		calls.Add(1)
		fmt.Fprint(w, `{"ok":true}`)
	})
	m.host.(*testHostAdapter).client = rt.LocalClient()
	m.workspace.channels = map[string][]string{"C_MAPPED": {"bot_one"}}
	if err := m.saveChannelState(conv.ID, "C_MAPPED", channelState{Name: "Mapped", SlackName: "mapped"}); err != nil {
		t.Fatal(err)
	}
	if err := m.store.SetChannelMap(conv.ID, "C_MAPPED"); err != nil {
		t.Fatal(err)
	}
	before, err := rt.LocalClient().LatestSeq(ctx, rt.LocalCompanyID())
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	rt.RegisterRoutesWithOptions(mux, im.HTTPOptions{BindHost: "127.0.0.1", ExpectedOrigin: "http://127.0.0.1:8990"})
	req := httptest.NewRequest("POST", "http://127.0.0.1:8990/api/im/conversations/"+conv.ID+"/members", strings.NewReader(`{"member_ids":["person_42","bot_unmapped","bot_two"]}`))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != 200 || calls.Load() != 0 {
		t.Fatalf("local add: %d %s", rec.Code, rec.Body.String())
	}
	events, err := rt.LocalClient().ListEvents(ctx, rt.LocalCompanyID(), before, 10)
	if err != nil || len(events) != 3 {
		t.Fatalf("member events: %d %v", len(events), err)
	}
	for _, ev := range events {
		if ev.Type != contract.MemberUpdated {
			t.Fatalf("unexpected event %s", ev.Type)
		}
		if err := m.HandleGianEvent(ctx, ev); err != nil {
			t.Fatal(err)
		}
	}
	if calls.Load() != 1 {
		t.Fatalf("expected only the mapped bot invitation, got %d", calls.Load())
	}
}
