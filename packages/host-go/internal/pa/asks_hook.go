package pa

import "context"

type AskLifecycleEvent struct {
	Action  string
	BotID   string
	AskID   string
	Request AskRequest
}

type AskLifecycleHook func(context.Context, AskLifecycleEvent)

func (e *Engine) SetAskLifecycleHook(hook AskLifecycleHook) {
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	e.askLifecycleHook = hook
}

func (e *Engine) notifyAskLifecycle(ctx context.Context, event AskLifecycleEvent) {
	e.writeMu.Lock()
	hook := e.askLifecycleHook
	e.writeMu.Unlock()
	e.askChanged(ctx, event.BotID, event.AskID)
	if hook != nil {
		hook(ctx, event)
	}
}

func (e *Engine) NotifyAskCancelled(ctx context.Context, botID, askID string) {
	e.notifyAskLifecycle(ctx, AskLifecycleEvent{Action: "cancelled", BotID: botID, AskID: askID})
}
