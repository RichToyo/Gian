package mcp_test

import (
	"context"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imv2"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/mcp"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-IM/pkg/contract"
)

// A permitted call reaches the unattached bridge. No external account or
// bridge is used. Reuse the write key to check authorization before replay.
func checkOwnerTool(t *testing.T, st *testStack, a mcp.Actor, allowed bool) {
	t.Helper()
	res := st.dispatcher.Dispatch(context.Background(), a, "test-call", "slack.app.create", map[string]any{"bot_id": a.BotID}, "same-write")
	want := mcp.ErrCodePermissionDenied
	if allowed {
		want = mcp.ErrCodeExecutorNotReady
	}
	if res.Error == nil || res.Error.Code != want {
		t.Fatalf("want %s, got %+v", want, res.Error)
	}
}

func TestOwnerChannelAuthority(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)
	defer st.dispatcher.Close()
	bot, actor := setupExpansionBot(t, st)
	rt, err := imv2.NewRuntime(ctx, imv2.Options{DataDir: t.TempDir(), StandaloneHostID: "owner-host"})
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Close(ctx)
	st.dispatcher.SetIMRuntime(rt.NewChannelDriver())
	member := "bot_" + bot.ID
	rt.RegisterLocalBot(imv2.LocalBot{ID: bot.ID, MemberID: member, DisplayName: "Coordinator", Handle: "coordinator"})
	rt.RegisterLocalBot(imv2.LocalBot{ID: "other", MemberID: "bot_other", DisplayName: "Other", Handle: "other"})
	exec := func(q string, v ...any) {
		t.Helper()
		if _, err := st.db.Writer().ExecContext(ctx, q, v...); err != nil {
			t.Fatal(err)
		}
	}
	exec("UPDATE sessions SET status='running' WHERE id=?", bot.SessionID)
	exec(`INSERT INTO turns(id,session_id,turn_number,status,trigger_kind,config_json) VALUES('dm-turn',?,1,'running','dm','{"owner_dm_turn_id":"dm-turn"}')`, bot.SessionID)
	checkOwnerTool(t, st, actor, true)
	actor.SearchScope = pa.SearchScopeChannel
	checkOwnerTool(t, st, actor, false)
	for _, tc := range []struct {
		name            string
		extra           string
		public, allowed bool
	}{
		{"solo", "", false, true}, {"another-bot", "bot_other", false, false}, {"another-human", "mem_second", false, false}, {"public", "", true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			people := []string{member}
			if tc.extra != "" {
				people = append(people, tc.extra)
			}
			conv, members, err := rt.CreateLocalChannel(ctx, tc.name, "", people, tc.public)
			if err != nil || len(members) != len(people)+1 || conv.Discoverable != tc.public {
				t.Fatalf("channel fixture: members=%d public=%v err=%v", len(members), conv.Discoverable, err)
			}
			msg, err := rt.SendLocalMessageAt(ctx, contract.SendMessageCmd{ClientMsgID: "origin-" + tc.name, ConversationID: conv.ID, Actor: rt.LocalOwner(), Body: "Request"}, time.Now())
			if err != nil {
				t.Fatal(err)
			}
			origin := pa.TurnOrigin{Scope: pa.SearchScopeChannel, ChannelID: conv.ID, Epoch: "1", TurnID: "dm-turn"}
			if err = st.paEng.SetActiveTurnOrigin(ctx, bot.ID, origin); err != nil {
				t.Fatal(err)
			}
			exec("UPDATE turns SET trigger_kind='channel',trigger_msg_id=?,config_json='{}' WHERE id='dm-turn'", msg.ID)
			checkOwnerTool(t, st, actor, tc.allowed)
			if tc.allowed {
				exec("UPDATE turns SET trigger_kind='connector' WHERE id='dm-turn'")
				checkOwnerTool(t, st, actor, false)
				exec("UPDATE turns SET trigger_kind='channel',trigger_msg_id='missing' WHERE id='dm-turn'")
				checkOwnerTool(t, st, actor, false)
				exec("UPDATE turns SET trigger_msg_id=? WHERE id='dm-turn'", msg.ID)
				if err := rt.LocalClient().UpsertMember(ctx, contract.UpsertMemberCmd{OpID: "invite", ConversationID: conv.ID, Actor: rt.LocalOwner(), Member: contract.Member{Actor: contract.Actor{Kind: contract.Human, ID: "mem_guest"}}}); err != nil {
					t.Fatal(err)
				}
				checkOwnerTool(t, st, actor, false)
			}
		})
	}
}

type legacyOwnerRuntime struct {
	*im.Service
	recordingIMRuntime
}

func TestLegacyOwnerChannelRequiresLocalScope(t *testing.T) {
	ctx := context.Background()
	st := setupMCPStack(t)
	defer st.dispatcher.Close()
	bot, actor := setupExpansionBot(t, st)
	store, err := im.NewStore(ctx, st.db.Writer(), st.db.Reader())
	if err != nil {
		t.Fatal(err)
	}
	svc, err := im.NewService(ctx, im.ServiceOptions{Store: store})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()
	st.dispatcher.SetIMRuntime(&legacyOwnerRuntime{Service: svc})
	actor.SearchScope = pa.SearchScopeChannel
	member, err := svc.RegisterLocalBot(ctx, bot.ID, "coordinator", "Coordinator")
	if err != nil {
		t.Fatal(err)
	}
	conv, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "private", MemberIDs: []string{member.ID}})
	if err != nil {
		t.Fatal(err)
	}
	sent, err := svc.SendMessage(ctx, conv.ID, im.SendInput{Body: "Request"})
	if err != nil {
		t.Fatal(err)
	}
	if err := st.paEng.SetActiveTurnOrigin(ctx, bot.ID, pa.TurnOrigin{Scope: pa.SearchScopeChannel, TurnID: "live", ChannelID: conv.ID}); err != nil {
		t.Fatal(err)
	}
	if _, err = st.db.Writer().ExecContext(ctx, `
  UPDATE sessions SET status='running' WHERE id=?;
  INSERT INTO turns(id,session_id,turn_number,status,trigger_kind,trigger_msg_id) VALUES('live',?,1,'running','channel',?);
 `, bot.SessionID, bot.SessionID, sent.Message.ID); err != nil {
		t.Fatal(err)
	}
	checkOwnerTool(t, st, actor, true)
	if _, err = st.db.Writer().ExecContext(ctx, "UPDATE im_entity_scope SET scope='company' WHERE entity_kind='conversation' AND entity_id=?", conv.ID); err != nil {
		t.Fatal(err)
	}
	checkOwnerTool(t, st, actor, false)
}
