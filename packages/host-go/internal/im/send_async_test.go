package im_test

import (
	"context"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

type blockedSendWakeDriver struct {
	started chan struct{}
	release chan struct{}
}

func (d *blockedSendWakeDriver) WakeBot(ctx context.Context, _ im.BotWakeRequest) (im.BotWakeResult, error) {
	close(d.started)
	select {
	case <-d.release:
		return im.BotWakeResult{}, nil
	case <-ctx.Done():
		return im.BotWakeResult{}, ctx.Err()
	}
}

func TestSendMessageAsyncWakesReturnsAfterCommit(t *testing.T) {
	ctx := context.Background()
	db := openTestSQLite(t)
	store, err := im.NewStore(ctx, db.Writer(), db.Reader())
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	wake := &blockedSendWakeDriver{started: make(chan struct{}), release: make(chan struct{})}
	svc, err := im.NewService(ctx, im.ServiceOptions{Store: store, BotWake: wake})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close()
	bot, err := svc.RegisterLocalBot(ctx, "slow-wake", "slowwake", "Slow Wake")
	if err != nil {
		t.Fatalf("RegisterLocalBot: %v", err)
	}
	channel, err := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "async-send", MemberIDs: []string{bot.ID}})
	if err != nil {
		t.Fatalf("CreateChannel: %v", err)
	}

	sent := make(chan error, 1)
	go func() {
		result, sendErr := svc.SendMessage(ctx, channel.ID, im.SendInput{
			Body: "persist before waking", Mentions: []string{bot.ID}, AsyncWakes: true,
		})
		if sendErr == nil {
			_, sendErr = store.GetMessage(ctx, result.Message.ID)
		}
		sent <- sendErr
	}()
	select {
	case err := <-sent:
		if err != nil {
			t.Fatalf("SendMessage or persisted message read: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("SendMessage remained blocked behind WakeBot")
	}

	select {
	case <-wake.started:
	case <-time.After(time.Second):
		t.Fatal("background WakeBot did not start")
	}
	close(wake.release)
}
