package imv2

import (
	"context"
	"fmt"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	c "github.com/RichToyo/Gian-IM/pkg/contract"
)

func TestSoloChannelMembership(t *testing.T) {
	ctx := context.Background()
	var wakes []string
	rt, err := NewRuntime(ctx, EitherWay(t, Options{DataDir: t.TempDir(), StandaloneHostID: "fixture", WakeFunc: func(_ context.Context, r im.BotWakeRequest) (im.BotWakeResult, error) {
		wakes = append(wakes, r.LocalBotID)
		return im.BotWakeResult{}, nil
	}}, "one", "two"))
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Close(ctx)
	lanes := rt.wakes
	if q := rt.Requests(); q != nil {
		lanes = q.sends.lanes
	}
	owner := rt.LocalOwner()
	for _, id := range []string{"one", "two"} {
		rt.RegisterLocalBot(LocalBot{ID: id, MemberID: "bot_" + id, Handle: id})
	}
	ch, _, err := rt.CreateLocalChannel(ctx, "solo", "", []string{"bot_one"}, false)
	if err != nil {
		t.Fatal(err)
	}
	one := c.Actor{Kind: c.Bot, ID: "bot_one", HostID: owner.HostID}
	seq := 0
	check := func(sender c.Actor, want string, mentions ...c.Actor) {
		t.Helper()
		seq++
		wakes = nil
		msg := c.Message{ID: fmt.Sprint(seq), ConversationID: ch.ID, Sender: sender, Body: "hello", Mentions: mentions}
		rt.wakeForMessage(ctx, msg, false, nil)
		rt.wakeForMessage(ctx, msg, false, nil)
		for _, id := range []string{"one", "two"} {
			handled := make(chan struct{})
			lanes.Go(id, func(context.Context) { close(handled) })
			<-handled
		}
		if fmt.Sprint(wakes) != "["+want+"]" {
			t.Fatalf("got %v, want [%s]", wakes, want)
		}
	}
	check(owner, "one")
	check(owner, "one", one)
	check(one, "")
	check(owner, "", c.Actor{ID: "other", Kind: c.Bot})
	for _, host := range []string{owner.HostID, "remote"} {
		two := c.Actor{Kind: c.Bot, ID: "bot_two", HostID: host}
		if err := rt.LocalClient().UpsertMember(ctx, c.UpsertMemberCmd{Actor: owner, OpID: "add" + host, ConversationID: ch.ID, Member: c.Member{Actor: two, HostID: host}}); err != nil {
			t.Fatal(err)
		}
		check(owner, "")
		check(owner, "one", one)
		if err := rt.LocalClient().RemoveMember(ctx, c.RemoveMemberCmd{Actor: owner, OpID: "remove" + host, ConversationID: ch.ID, MemberID: two.ID}); err != nil {
			t.Fatal(err)
		}
		check(owner, "one")
	}
}
