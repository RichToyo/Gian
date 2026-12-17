package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/im"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
)

type remoteAskRuntime struct {
	bridge     *im.AsksBridge
	imSvc      *im.Service
	store      *sqlite.DB
	logger     *slog.Logger
	poll       chan struct{}
	once       sync.Once
	fromRemote sync.Map
}

func newRemoteAskRuntime(paEngine *pa.Engine, imSvc *im.Service, store *sqlite.DB, logger *slog.Logger) *remoteAskRuntime {
	r := &remoteAskRuntime{imSvc: imSvc, store: store, logger: logger, poll: make(chan struct{}, 1)}
	var client *im.CompanyClient
	if imSvc != nil {
		client = imSvc.Client()
	}
	r.bridge = im.NewAsksBridge(im.AsksBridgeOptions{
		Client: client,
		AnswerAsk: func(ctx context.Context, _ string, askID, answer, optionID string) error {
			if paEngine == nil || store == nil {
				return fmt.Errorf("local ask engine unavailable")
			}
			var botID, optionsJSON string
			if err := store.Reader().QueryRowContext(ctx,
				`SELECT bot_id, COALESCE(options_json, '') FROM pa_asks WHERE id = ?`, askID,
			).Scan(&botID, &optionsJSON); err != nil {
				return err
			}
			if index, ok := remoteAskOptionIndex(optionID); ok && optionsJSON != "" {
				var options []string
				if err := json.Unmarshal([]byte(optionsJSON), &options); err == nil && index < len(options) {
					optionID = options[index]
				}
			}
			r.fromRemote.Store(askID, struct{}{})
			defer r.fromRemote.Delete(askID)
			_, err := paEngine.AnswerAsk(ctx, botID, askID, answer, optionID)
			return err
		},
		IsAlreadyAnswered: func(err error) bool { return errors.Is(err, pa.ErrConflict) },
		Logger:            logger,
	})
	return r
}

func remoteAskOptionIndex(optionID string) (int, bool) {
	if !strings.HasPrefix(optionID, "option_") {
		return 0, false
	}
	value, err := strconv.Atoi(strings.TrimPrefix(optionID, "option_"))
	return value - 1, err == nil && value > 0
}

func (r *remoteAskRuntime) configured() bool {
	if r == nil || r.imSvc == nil || r.imSvc.Client() == nil || r.imSvc.Client().BaseURL() == "" {
		return false
	}
	_, _, ready := r.imSvc.Client().Credentials()
	return ready
}

func (r *remoteAskRuntime) handleLifecycle(ctx context.Context, event pa.AskLifecycleEvent) {
	if r == nil || !r.configured() {
		return
	}
	switch event.Action {
	case "created":
		_, recipientID, _ := r.imSvc.Client().Credentials()
		source, err := r.imSvc.Store().GetMemberByLocalBotID(ctx, event.BotID)
		if err != nil || source == nil {
			if r.logger != nil {
				r.logger.Warn("remote IM ask source lookup failed", "ask_id", event.AskID, "bot_id", event.BotID, "error", err)
			}
			return
		}
		if strings.TrimSpace(source.RemoteID) == "" {
			if r.logger != nil {
				r.logger.Debug("remote IM ask publish skipped: bot is unpublished", "ask_id", event.AskID, "bot_id", event.BotID)
			}
			return
		}
		options := make([]im.RemoteAskOption, 0, len(event.Request.Options))
		for index, label := range event.Request.Options {
			options = append(options, im.RemoteAskOption{ID: "option_" + strconv.Itoa(index+1), Label: label})
		}
		err = r.bridge.PublishAsk(ctx, im.PublishRemoteAsk{
			AskID:          event.AskID,
			RecipientID:    recipientID,
			SourceMemberID: source.RemoteID,
			Question:       event.Request.Question,
			Options:        options,
			AllowText:      true,
			ExpiresAt:      time.Now().UTC().Add(15 * time.Minute).Format(time.RFC3339Nano),
		})
		if err != nil && r.logger != nil {
			r.logger.Warn("remote IM ask publish failed", "ask_id", event.AskID, "bot_id", event.BotID, "error", err)
		}

	case "answered":
		if _, ok := r.fromRemote.Load(event.AskID); ok {
			return
		}
		source, err := r.imSvc.Store().GetMemberByLocalBotID(ctx, event.BotID)
		if err != nil || source == nil || strings.TrimSpace(source.RemoteID) == "" {
			if r.logger != nil {
				r.logger.Debug("remote IM ask ack skipped: bot is unpublished", "ask_id", event.AskID, "bot_id", event.BotID)
			}
			return
		}
		_, recipientID, _ := r.imSvc.Client().Credentials()
		var answerText, answeredAt *string
		if r.store != nil {
			var ans, ansAt string
			if qerr := r.store.Reader().QueryRowContext(ctx,
				`SELECT COALESCE(answer, ''), COALESCE(answered_at, '') FROM pa_asks WHERE id = ?`, event.AskID,
			).Scan(&ans, &ansAt); qerr == nil {
				if ans != "" {
					answerText = &ans
				}
				if ansAt != "" {
					answeredAt = &ansAt
				}
			}
		}
		var answeredBy *string
		if recipientID != "" {
			answeredBy = &recipientID
		}
		err = r.bridge.AckAsk(ctx, event.AskID, im.AckRemoteAsk{
			Status:     "answered",
			AnswerText: answerText,
			AnsweredBy: answeredBy,
			AnsweredAt: answeredAt,
		})
		if err != nil {
			if se, ok := im.AsServerError(err); ok && se.Status == http.StatusNotFound {
				return
			}
			if r.logger != nil {
				r.logger.Warn("remote IM ask ack failed", "ask_id", event.AskID, "bot_id", event.BotID, "error", err)
			}
		}

	case "cancelled":
		source, err := r.imSvc.Store().GetMemberByLocalBotID(ctx, event.BotID)
		if err != nil || source == nil || strings.TrimSpace(source.RemoteID) == "" {
			if r.logger != nil {
				r.logger.Debug("remote IM ask cancel skipped: bot is unpublished", "ask_id", event.AskID, "bot_id", event.BotID)
			}
			return
		}
		if err := r.bridge.CancelAsk(ctx, event.AskID); err != nil && r.logger != nil {
			r.logger.Warn("remote IM ask cancel failed", "ask_id", event.AskID, "bot_id", event.BotID, "error", err)
		}
	}
}

func (r *remoteAskRuntime) start(ctx context.Context, wg *sync.WaitGroup) {
	if r == nil || wg == nil || !r.configured() {
		return
	}
	r.once.Do(func() {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ticker := time.NewTicker(2 * time.Second)
			defer ticker.Stop()
			poll := func() {
				if err := r.bridge.PollAndAckPending(ctx); err != nil && ctx.Err() == nil && r.logger != nil {
					r.logger.Warn("remote IM ask poll failed", "error", err)
				}
			}
			poll()
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					poll()
				case <-r.poll:
					poll()
				}
			}
		}()
	})
}

func (r *remoteAskRuntime) trigger(ctx context.Context, wg *sync.WaitGroup) {
	if r == nil || !r.configured() {
		return
	}
	r.start(ctx, wg)
	select {
	case r.poll <- struct{}{}:
	default:
	}
}
