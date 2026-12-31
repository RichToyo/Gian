package main

import (
	"context"
	"log/slog"
	"strings"
	"sync/atomic"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/bus"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/imv2"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/slackbridge"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage/sqlite"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/ws"
)

// badgeDelay joins what happens at once, such as a thousand messages, into one count.
const badgeDelay = 100 * time.Millisecond

// ownerAttention keeps the number on the Dock at what the app shows, whatever changed it, and takes
// away the notifications of sessions that were read.
type ownerAttention struct {
	store    *sqlite.DB
	hub      *ws.Hub
	sessions *session.Manager
	logger   *slog.Logger
	slack    atomic.Pointer[slackbridge.Store]
	settings func() // tells the IM that they changed
}

// options is the IM's side of it.
func (o *ownerAttention) options() *imv2.AttentionOptions {
	return &imv2.AttentionOptions{
		Preferences: o.preferences,
		Mirrored: func(_ context.Context, conv string) (time.Time, bool) {
			slack := o.slack.Load()
			if slack == nil {
				return time.Time{}, false
			}
			since, mirrored, err := slack.MirroredSince(conv)
			return since, err == nil && mirrored
		},
		Notify: func(note ws.MessageAttentionMessage) {
			if o.hub == nil {
				return
			}
			if err := o.hub.BroadcastAttention(note); err != nil {
				o.logger.Warn("a message's notification was not sent", "error", err)
			}
		},
		Withdraw: func(items []ws.AttentionControlItem) {
			if o.hub != nil {
				o.hub.BroadcastAttentionControl(items)
			}
		},
	}
}

func (o *ownerAttention) preferences(ctx context.Context) storage.NotificationPreferences {
	cfg, err := o.store.Settings().Load(ctx)
	if err != nil {
		return storage.DefaultNotificationPreferences()
	}
	return cfg.Notifications
}

// start counts again after every change until ctx is done.
func (o *ownerAttention) start(ctx context.Context, events *bus.Bus, run func(func())) {
	changes := make(chan struct{}, 1)
	told := make(chan string, 256)
	for _, topic := range []string{"im:changed", "session:created", "session:updated", "session:deleted", "pa:changed", "settings:notifications", "attention"} {
		ch, unsubscribe := events.Subscribe(topic, 256)
		context.AfterFunc(ctx, unsubscribe)
		run(func() {
			for {
				select {
				case <-ctx.Done():
					return
				case ev, open := <-ch:
					if !open {
						return
					}
					if ev.Topic == "attention" && ev.SessionID != "" {
						select {
						case told <- ev.SessionID:
						default:
						}
					}
					if ev.Topic == "settings:notifications" && o.settings != nil {
						o.settings()
					}
					select {
					case changes <- struct{}{}:
					default:
					}
				}
			}
		})
	}
	run(func() {
		shown := map[string]bool{} // sessions that may have a notification on some desktop
		if ids, err := o.store.UnreadSessions(ctx); err == nil {
			shown = ids
		}
		for {
			select {
			case <-ctx.Done():
				return
			case id := <-told:
				shown[id] = true
				continue
			case <-changes:
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(badgeDelay):
			}
			o.withdrawRead(ctx, shown)
			if o.sessions != nil {
				o.sessions.RefreshBadge(ctx)
			}
		}
	})
}

// withdrawRead takes away the notifications of sessions that are read, archived or deleted.
func (o *ownerAttention) withdrawRead(ctx context.Context, shown map[string]bool) {
	unread, err := o.store.UnreadSessions(ctx)
	if err != nil || o.hub == nil {
		return
	}
	var items []ws.AttentionControlItem
	for id := range shown {
		if !unread[id] {
			delete(shown, id)
			items = append(items, ws.AttentionControlItem{ID: ws.SessionRefID(id), Generation: 1, Read: true})
		}
		if len(items) == ws.AttentionLookupMax {
			o.hub.BroadcastAttentionControl(items)
			items = nil
		}
	}
	for id := range unread {
		shown[id] = true
	}
	if len(items) > 0 {
		o.hub.BroadcastAttentionControl(items)
	}
}

// lookup says of the notifications a desktop still shows whether they are over, for those that are
// about a conversation of the IM or a session. The rest are for the inbox.
func (o *ownerAttention) lookup(ctx context.Context, im *imv2.Runtime, refs []ws.AttentionInboxRef) (items []ws.AttentionControlItem, inbox []ws.AttentionInboxRef) {
	var messages []ws.AttentionInboxRef
	var unread map[string]bool
	for _, ref := range refs {
		if _, _, ok := ws.ParseMessageRef(ref.ID); ok {
			messages = append(messages, ref)
			continue
		}
		id, ok := strings.CutPrefix(ref.ID, ws.SessionRefID(""))
		if !ok {
			inbox = append(inbox, ref)
			continue
		}
		if unread == nil {
			var err error
			if unread, err = o.store.UnreadSessions(ctx); err != nil {
				return nil, inbox
			}
		}
		items = append(items, ws.AttentionControlItem{ID: ref.ID, Generation: ref.Generation, Read: !unread[id]})
	}
	if len(messages) > 0 && im != nil {
		items = append(items, im.AttentionLookup(ctx, messages)...)
	}
	return items, inbox
}
