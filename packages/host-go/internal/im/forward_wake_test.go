package im_test

import (
	"context"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

func newForwardWakeFixture(t *testing.T) (context.Context, *im.Service, *stubBotWake, im.Member, im.Conversation, []im.Message) {
	t.Helper()
	ctx := context.Background()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	wake := &stubBotWake{}
	svc, err := im.NewService(ctx, im.ServiceOptions{Store: store, BotWake: wake})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(svc.Close)
	bot, err := svc.RegisterLocalBot(ctx, "forwardbot", "forwardbot", "Forward Bot")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	sourceName := "source"
	source, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: sourceName})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}
	first, err := svc.SendMessage(ctx, source.ID, im.SendInput{Body: "full forwarded body one"})
	if err != nil {
		t.Fatalf("SendMessage first: %v", err)
	}
	second, err := svc.SendMessage(ctx, source.ID, im.SendInput{Body: "full forwarded body two"})
	if err != nil {
		t.Fatalf("SendMessage second: %v", err)
	}
	return ctx, svc, wake, bot, source, []im.Message{first.Message, second.Message}
}

func assertForwardWakeContents(t *testing.T, req im.BotWakeRequest) {
	t.Helper()
	for _, want := range []string{"[Forwarded from #source]", "full forwarded body one", "full forwarded body two"} {
		if !strings.Contains(req.PromptEnvelope, want) {
			t.Fatalf("wake envelope missing %q:\n%s", want, req.PromptEnvelope)
		}
	}
}

func TestForwardToBotDMWakesWithFullMessages(t *testing.T) {
	for _, withNote := range []bool{false, true} {
		t.Run(map[bool]string{false: "without note", true: "with note"}[withNote], func(t *testing.T) {
			ctx, svc, wake, bot, source, messages := newForwardWakeFixture(t)
			dm, err := svc.OpenDM(ctx, bot.ID)
			if err != nil {
				t.Fatalf("OpenDM: %v", err)
			}
			input := im.ForwardInput{
				SourceConversationID:      source.ID,
				DestinationConversationID: dm.ID,
				MessageIDs:                []string{messages[0].ID, messages[1].ID},
			}
			if withNote {
				note := "Review these"
				input.Note = &note
			}
			if _, err := svc.ForwardMessages(ctx, input); err != nil {
				t.Fatalf("ForwardMessages: %v", err)
			}
			if wake.count() != 1 {
				t.Fatalf("expected one bot wake, got %d", wake.count())
			}
			assertForwardWakeContents(t, wake.calls[0])
		})
	}
}

func TestForwardToChannelWakesOnlyOnBotMention(t *testing.T) {
	ctx, svc, wake, bot, source, messages := newForwardWakeFixture(t)
	channel, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "destination", MemberIDs: []string{bot.ID}})
	if err != nil {
		t.Fatalf("CreateChannel destination: %v", err)
	}
	input := im.ForwardInput{
		SourceConversationID:      source.ID,
		DestinationConversationID: channel.ID,
		MessageIDs:                []string{messages[0].ID, messages[1].ID},
	}
	if _, err := svc.ForwardMessages(ctx, input); err != nil {
		t.Fatalf("ForwardMessages without mention: %v", err)
	}
	if wake.count() != 0 {
		t.Fatalf("expected no wake without a mention, got %d", wake.count())
	}

	note := "@forwardbot Review these"
	input.Note = &note
	if _, err := svc.ForwardMessages(ctx, input); err != nil {
		t.Fatalf("ForwardMessages with mention: %v", err)
	}
	if wake.count() != 1 {
		t.Fatalf("expected one wake with a mention, got %d", wake.count())
	}
	assertForwardWakeContents(t, wake.calls[0])

	input.AsBotID = &bot.ID
	if _, err := svc.ForwardMessages(ctx, input); err != nil {
		t.Fatalf("ForwardMessages as bot: %v", err)
	}
	if wake.count() != 1 {
		t.Fatalf("expected no self wake, got %d", wake.count())
	}
}
