package main

import (
	"context"
	"log/slog"
	"time"

	"github.com/RichToyo/Gian-IM/pkg/contract"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imv2"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

// imFlow is the way of a message to an assistant and of the answer back, as the Host sees it. The
// older messenger has none: it goes through imWakeTracker directly.
type imFlow interface {
	// options completes the options of the messenger, which finds the assistants of a message.
	options(*imv2.Options)
	use(*imv2.Runtime)
	// start takes up what the last run left behind and listens for turns that end. It runs before
	// anything can start a turn.
	start(ctx context.Context, evBus *bus.Bus)
	// turnReserved is the session manager's hook: a turn is about to start with this delivery.
	turnReserved(ctx context.Context, sessionID, turnID, queueID, deliveryID string)
	// activity comes with every event of a turn.
	activity(ctx context.Context, sessionID string, turn int, kind string)
	// stopping tells that the agents are about to be stopped.
	stopping()
	// close posts what is due and ends. The sessions are closed by now.
	close(ctx context.Context) error
}

// The request path is enabled at startup unless any operator switch disables it.
// Keep the existing database convention: only the literal "true" opts a stored row in.
const requestPathKey = "pa_request_path"

// newIMFlow is the only place that decides which way the messages take.
func newIMFlow(ctx context.Context, store *sqlite.DB, engine *pa.Engine, sessions *session.Manager, tracker *imWakeTracker, logger *slog.Logger, disabled bool) imFlow {
	value, found, err := store.Settings().GetRaw(ctx, requestPathKey)
	if err != nil {
		logger.Warn("setting of the request path not read", "error", err)
	}
	if !disabled && err == nil && (!found || value == "true") {
		logger.Info("messages for assistants run on the request store")
		f := newIMRequestFlow(store, engine, sessions, logger)
		f.front = &paFront{db: store, sessions: sessions, engine: engine, logger: logger}
		return f
	}
	return newIMReplies(store, engine, tracker, logger)
}

// activityPhase is the status mark for a kind of event. Most events don't change it.
func activityPhase(kind string) (phase im.ReceiptPhase, ok bool) {
	switch kind {
	case "activity.reasoning":
		return im.PhaseThinking, true
	case "agent":
		return im.PhaseDelegating, true
	case "interaction.question", "interaction.approval":
		return im.PhaseNeedsYou, true
	case "interaction.resolved", "message", "activity.tool", "activity.command", "activity.file-read", "activity.file-change", "activity.web-search", "activity.file-search":
		return im.PhaseWorking, true
	}
	return "", false
}

// linkReply records that a message is the answer of a turn.
func linkReply(ctx context.Context, store *sqlite.DB, sentMsg contract.Message, orig parequest.Request, turnID string, bot pa.Bot) {
	if store != nil && turnID != "" {
		_ = store.RecordTurnFirstReply(context.WithoutCancel(ctx), turnID, time.Now().UTC())
		if sentMsg.ID != "" {
			_ = store.LinkMessageToTurn(context.WithoutCancel(ctx), sentMsg.ID, orig.ConversationID, turnID, bot.SessionID, bot.ID)
		}
	}
}
