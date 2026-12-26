package imv2_test

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imv2"
	"github.com/RichToyo/Gian-IM/pkg/contract"
)

func TestChannelAddMembersHTTP(t *testing.T) {
	ctx := t.Context()
	ws := &captureBroadcaster{}
	rt, err := imv2.NewRuntime(ctx, imv2.Options{DataDir: t.TempDir(), LocalHostID: "test", WSHub: ws})
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Close(context.Background())
	rt.RegisterLocalBot(imv2.LocalBot{ID: "helper", MemberID: "bot_helper", Handle: "helper", DisplayName: "Helper"})
	conv, _, err := rt.CreateLocalChannel(ctx, "Engineering", "", nil, true)
	if err != nil {
		t.Fatal(err)
	}
	rt.Start(ctx)
	mux := http.NewServeMux()
	rt.RegisterRoutesWithOptions(mux, im.HTTPOptions{BindHost: "127.0.0.1", ExpectedOrigin: "http://127.0.0.1:8990"})
	add := func(id string, want int, ids ...string) {
		t.Helper()
		path := "/api/im/conversations/" + id + "/members"
		rec := doIMJSON(t, mux, "POST", path, map[string]any{"member_ids": ids})
		if rec.Code != want {
			t.Fatalf("add %s: %d %s", id, rec.Code, rec.Body.String())
		}
		if want != 200 {
			return
		}
		for _, response := range [][]byte{rec.Body.Bytes(), doIMJSON(t, mux, "GET", path, nil).Body.Bytes()} {
			var got im.MembersResponse
			if err := json.Unmarshal(response, &got); err != nil || len(got.Members) != 3 {
				t.Fatalf("members %s: %v", response, err)
			}
			kinds := map[string]im.MemberKind{}
			for _, m := range got.Members {
				kinds[m.ID] = m.Kind
			}
			if kinds["bot_helper"] != im.MemberKindBot || kinds["person_42"] != im.MemberKindHuman || kinds[rt.LocalOwner().ID] != im.MemberKindHuman {
				t.Fatalf("unexpected membership: %s", response)
			}
		}
	}
	add(conv.ID, 200, "bot_helper", "person_42")
	waitUntil(t, 3*time.Second, "two membership broadcasts", func() bool {
		ws.mu.Lock()
		defer ws.mu.Unlock()
		var seen int
		for _, msg := range ws.msgs {
			if ev, ok := msg.Payload.(im.WSChangedEvent); ok && msg.Type == "im:changed" && ev.Scope == "member" && ev.ConversationID == conv.ID && ev.Revision > 0 {
				seen++
			}
		}
		return seen >= 2
	})
	add(conv.ID, 200, "bot_helper", "person_42")
	add("unknown", 404, "person_42")
	dm, _, err := rt.OpenLocalDM(ctx, "helper")
	if err != nil {
		t.Fatal(err)
	}
	add(dm.ID, 409, "person_42")

	// The Host owner must be a member and an admin, not merely in the directory.
	actor := contract.Actor{Kind: contract.Bot, ID: "bot_helper", HostID: rt.LocalHostID()}
	private, err := rt.LocalClient().CreateConversation(ctx, contract.CreateConversationCmd{
		OpID: uuid.NewString(), Actor: actor, CompanyID: rt.LocalCompanyID(), Kind: contract.Channel, Name: "Private",
	})
	if err != nil {
		t.Fatal(err)
	}
	add(private.ID, 403, "person_42")
	if err := rt.LocalClient().UpsertMember(ctx, contract.UpsertMemberCmd{
		OpID: uuid.NewString(), Actor: actor, ConversationID: private.ID,
		Member: contract.Member{Actor: rt.LocalOwner(), Role: contract.Participant},
	}); err != nil {
		t.Fatal(err)
	}
	add(private.ID, 403, "person_42")
}
