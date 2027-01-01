package main

import (
	"context"
	"log/slog"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imv2"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pafront"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/slackbridge"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

type paFront struct {
	pool        *frontPool
	db          *sqlite.DB
	slack       *slackbridge.Store
	verifySlack func(context.Context, string, string, time.Duration) (bool, error)
	engine      *pa.Engine
	sessions    *session.Manager
	logger      *slog.Logger
	run         imv2.AckRun
	frontToken  func() (string, error)
}

// Read the global defaults and overrides in one SQLite snapshot. Fail closed
// without blocking the ordinary S2 path on a missing or invalid setting.
func (f *paFront) bind(ctx context.Context, bot string) imv2.AckRun {
	b, err := f.engine.GetBot(ctx, bot)
	if err != nil || !b.Front.CanProbe() {
		return nil
	}
	if f.pool != nil {
		f.pool.request(b.Front, true)
	}
	if f.run != nil {
		return f.run
	}
	return func(ctx context.Context, r parequest.Request, text string, g pafront.Grant) error {
		if r.BotID != bot {
			return pafront.ErrDenied
		}
		return f.turn(ctx, r, text, g, b.Front)
	}
}

func (f *paFront) options() *imv2.AckOptions {
	return &imv2.AckOptions{
		Bind: f.bind,
		VerifySlack: func(ctx context.Context, channel, bot string, age time.Duration) (bool, error) {
			if f.verifySlack == nil {
				return false, pafront.ErrIneligible
			}
			return f.verifySlack(ctx, channel, bot, age)
		},
		Slack: func(bot, conv string) (string, string, error) {
			if f.slack == nil {
				return "", "", pafront.ErrIneligible
			}
			channel, linked, err := f.slack.SlackChannelForGian(conv)
			if err != nil || !linked {
				return "", "", err
			}
			binding, found, err := f.slack.GetBotBinding(bot)
			if err != nil || !found || channel == "" {
				return "", "", pafront.ErrIneligible
			}
			return channel, binding.SlackDMChannelID, nil
		},
	}
}
