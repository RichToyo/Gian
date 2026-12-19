package im_test

import (
	"context"
	"errors"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
)

func TestWakeFailureReceiptAndRetry(t *testing.T) {
	const reason = "RUNTIME_UNAVAILABLE: Antigravity session did not hydrate model configOptions."
	for _, tc := range []struct {
		message string
		state   im.DispatchState
		detail  string
	}{
		{reason + " token=private /Users/example", im.DispatchFailed, reason},
		{"proxy RPC: private", im.DispatchFailed, "Bot proxy request failed."},
		{"bot offline", im.DispatchOffline, ""},
		{"bot paused", im.DispatchOffline, ""},
	} {
		t.Run(tc.message, func(t *testing.T) {
			ctx := context.Background()
			db := openTestSQLite(t)
			store, _ := im.NewStore(ctx, db.Writer(), db.Reader())
			driver := &r5CallbackWakeDriver{fn: func(_ context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
				if req.Attempt == 1 {
					return im.BotWakeResult{}, errors.New(tc.message)
				}
				phase := im.PhaseWorking
				return im.BotWakeResult{Phase: &phase, StatusDetail: "delivery-id"}, nil
			}}
			svc, _ := im.NewService(ctx, im.ServiceOptions{Store: store, BotWake: driver})
			defer svc.Close()
			bot, _ := svc.RegisterLocalBot(ctx, "test-bot", "helper", "Helper")
			ch, _ := svc.CreateChannel(ctx, im.CreateChannelInput{Name: "room", MemberIDs: []string{bot.ID}})
			sent, err := svc.SendMessage(ctx, ch.ID, im.SendInput{Body: "hello", Mentions: []string{bot.ID}})
			if err != nil {
				t.Fatal(err)
			}
			rows, err := store.ListPageReceipts(ctx, ch.ID, []string{sent.Message.ID})
			if err != nil || len(rows) != 1 || rows[0].Dispatch == nil || *rows[0].Dispatch != tc.state || rows[0].StatusDetail != tc.detail {
				t.Fatalf("unexpected receipts: %+v, %v", rows, err)
			}
			if _, err := svc.RetryDispatch(ctx, ch.ID, sent.Message.ID, bot.ID); err != nil {
				t.Fatal(err)
			}
			r, err := store.GetReceipt(ctx, sent.Message.ID, bot.ID)
			if err != nil || r == nil || r.Dispatch != nil || r.Phase == nil || *r.Phase != im.PhaseWorking || r.StatusDetail != "" {
				t.Fatalf("unexpected retry receipt: %+v, %v", r, err)
			}
		})
	}
}
