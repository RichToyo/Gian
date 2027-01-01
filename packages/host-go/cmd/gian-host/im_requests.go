package main

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"sync"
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

// imRequestFlow connects the request store in the messenger with the sessions of the assistants.
type imRequestFlow struct {
	store    *sqlite.DB
	pa       *pa.Engine
	sessions *session.Manager
	quota    func(context.Context) (session.OfficialQuotaSnapshot, error)
	logger   *slog.Logger
	requests *imv2.Requests
	front    *paFront

	unsub []func()
	wg    sync.WaitGroup
}

func newIMRequestFlow(store *sqlite.DB, engine *pa.Engine, sessions *session.Manager, logger *slog.Logger) *imRequestFlow {
	f := &imRequestFlow{store: store, pa: engine, sessions: sessions, logger: logger}
	if sessions != nil {
		f.quota = sessions.Usage().ListOfficialQuotaSnapshots
	}
	return f
}

func (f *imRequestFlow) options(o *imv2.Options) {
	o.WakeFunc = f.send
	o.Requests = &imv2.RequestOptions{DB: f.store, Hold: f.hold, Text: f.pa.AssistantTurnReply, Notice: f.notice, Posted: f.posted}
	if f.front != nil {
		o.Requests.Front = f.front.options()
	}
	if f.sessions != nil {
		o.Requests.TakeBack = func(ctx context.Context, sessionID, queueID string) error {
			_, _, err := f.sessions.RemoveQueue(ctx, sessionID, queueID, nil)
			return err
		}
	}
}

func (f *imRequestFlow) use(rt *imv2.Runtime) {
	f.requests = rt.Requests()
	f.pa.OnBotResumed(func(botID string) {
		f.requests.Look(botID)
	})
	f.pa.OnBotDeleted(f.requests.BotDeleted)
	f.pa.OnFrontOff(f.requests.FrontOff)
}

func (f *imRequestFlow) start(ctx context.Context, evBus *bus.Bus) {
	if f.front != nil && f.sessions != nil {
		f.front.startWarmPool(ctx)
	}
	if err := f.requests.Recover(ctx); err != nil {
		f.logger.Warn("im requests: not read at the start", "error", err)
	}
	if evBus == nil {
		return
	}
	for _, topic := range []string{"session:turn-finished", "queue:updated"} {
		ch, unsub := evBus.Subscribe(topic, 1024)
		f.unsub = append(f.unsub, unsub)
		f.wg.Go(func() {
			for ev := range ch {
				m, _ := ev.Payload.(map[string]any)
				turnID, _ := m["turn_id"].(string)
				f.requests.SessionChanged(context.Background(), ev.SessionID, turnID)
			}
		})
	}
}

func (f *imRequestFlow) turnReserved(ctx context.Context, sessionID, turnID, queueID, deliveryID string) {
	f.requests.TurnReserved(ctx, sessionID, turnID, queueID, deliveryID)
}

func (f *imRequestFlow) activity(ctx context.Context, sessionID string, turn int, kind string) {
	if phase, ok := activityPhase(kind); ok {
		f.requests.Activity(ctx, sessionID, turn, phase)
	}
}

func (f *imRequestFlow) stopping() {
	f.requests.Closing()
	if f.front != nil {
		f.front.Close()
	}
}

// close leaves the posting to the messenger, which closes right after this.
func (f *imRequestFlow) close(ctx context.Context) error {
	if f.front != nil {
		f.front.Close()
	}
	for _, unsub := range f.unsub {
		unsub()
	}
	done := make(chan struct{})
	go func() { f.wg.Wait(); close(done) }()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// send gives the messages of a request to the assistant. The request store keeps track of them, so
// the engine refuses them while the assistant is paused.
func (f *imRequestFlow) send(ctx context.Context, req im.BotWakeRequest) (im.BotWakeResult, error) {
	_ = f.pa.SetChannelEpochReady(ctx, req.LocalBotID, true)
	msg, rootID, _, err := imBotMessage(ctx, f.store, req)
	if err != nil {
		return im.BotWakeResult{}, err
	}
	msg.OwnerIM = true
	for _, m := range req.Messages { // more than one after a Retry; their files are in req.Items
		msg.OwnerIM = msg.OwnerIM && isSelfMemberID(m.SenderMemberID, req.SelfMemberID)
	}
	if msg.Busy = "queue"; msg.OwnerIM {
		msg.Busy = "steer_or_queue"
	}
	msg.DeliveryID, msg.RefusePaused = req.DeliveryID, true
	msg.MaySteer = func(ctx context.Context, turnID string) bool {
		return f.requests.MaySteer(ctx, turnID, req.Conversation.ID, rootID)
	}
	ctx = imWakeContext(ctx, req.LocalBotID, msg.DeliveryID, req)
	deliv, err := f.pa.SendBotMessage(ctx, req.LocalBotID, msg)
	if err != nil {
		return im.BotWakeResult{}, err
	}
	return wakeReceipt(deliv), nil
}

// hold keeps messages back while an assistant is paused or surely has no quota left.
func (f *imRequestFlow) hold(ctx context.Context, botID string) (imv2.Hold, error) {
	bot, err := f.pa.GetBot(ctx, botID)
	if errors.Is(err, pa.ErrNotFound) {
		return imv2.Hold{}, nil // deleted, and its messages are cancelled
	}
	if err != nil {
		return imv2.Hold{}, err
	}
	if bot.Paused {
		return imv2.Hold{Reason: parequest.Paused}, nil
	}
	if f.quota == nil || bot.AgentID == "" {
		return imv2.Hold{}, nil
	}
	now := time.Now()
	out, reset, err := f.outOfQuota(ctx, bot, now)
	if err != nil {
		f.logger.Warn("im requests: quota not read", "bot_id", botID, "error", err)
	}
	if !out {
		return imv2.Hold{}, nil
	}
	hold := imv2.Hold{Reason: parequest.Quota, Until: now.Add(quotaLook)}
	if !reset.IsZero() {
		if hold.Detail = reset.Format(time.RFC3339); reset.Before(hold.Until) {
			hold.Until = reset.Add(time.Second)
		}
	}
	return hold, nil
}

func (f *imRequestFlow) posted(ctx context.Context, r parequest.Request, msg contract.Message) {
	bot, err := f.pa.GetBot(ctx, r.BotID)
	if err != nil {
		return
	}
	linkReply(ctx, f.store, msg, r, r.TurnID, bot)
}

// routes adds what the owner can do with a request.
func (f *imRequestFlow) routes(mux *http.ServeMux, origin string) {
	mux.HandleFunc("POST /api/pa/requests/{id}/retry", func(w http.ResponseWriter, req *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json")
		if origins := req.Header.Values("Origin"); len(origins) > 1 || len(origins) == 1 && origins[0] != origin {
			w.WriteHeader(http.StatusForbidden)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": "desktop_origin_required"})
			return
		}
		var body struct {
			Epoch int `json:"epoch"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, req.Body, 4096)).Decode(&body); err != nil || body.Epoch < 1 {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": "epoch must be the run that the message shows"})
			return
		}
		f.requests.ReplyToRetry(w, req, body.Epoch)
	})
}
