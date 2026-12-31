package session

import (
	"context"
	"log/slog"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

const (
	// thinkingLevelCheckTimeout is the longest that a message waits for the check.
	thinkingLevelCheckTimeout = time.Second
	// thinkingLevelCheckPause follows a failed check, so that a slow connector
	// doesn't hold up every message.
	thinkingLevelCheckPause = time.Minute
)

// thinkingLevelCheck is the last answer for a level that the running session
// doesn't offer. It lives as long as the attached session.
type thinkingLevelCheck struct {
	model, level string
	lacks        bool
	again        time.Time // zero unless the check failed
}

// leaveOutThinkingLevel reports whether a saved level stays out of this turn.
// A connector refuses a turn with a level that the model lacks, and the message
// would stay unanswered. So a level that the running session doesn't offer is
// looked up in the connector's list for the model that the turn is sent with:
//
//   - The model has it, or the connector can't tell: it is sent.
//   - The model lacks it: it is left out, the model uses its own default.
//   - No model is sent: the session's own list is the one that counts.
//   - The check fails: it is left out, the message must go out.
//
// Codex always gets its level.
func (m *Manager) leaveOutThinkingLevel(ctx context.Context, sess storage.Session, ls *liveSession, client *proxy.Client, advertisedOpts []proxy.ConfigOption, model, optID, level string) bool {
	if proxy.CanonicalProviderID(sess.Executor) == "codex" || len(advertisedOpts) == 0 || offersThinkingLevel(advertisedOpts, model, optID, level) {
		return false
	}
	m.liveMu.RLock()
	last := ls.levelCheck
	m.liveMu.RUnlock()
	if last.model == model && last.level == level && (last.again.IsZero() || time.Now().Before(last.again)) {
		return last.lacks
	}
	check := thinkingLevelCheck{model: model, level: level, lacks: true}
	var err error
	if model != "" {
		if check.lacks, err = modelLacksThinkingLevel(ctx, client, model, optID, level); err != nil {
			check.lacks, check.again = true, time.Now().Add(thinkingLevelCheckPause)
		}
	}
	m.liveMu.Lock()
	ls.levelCheck = check
	m.liveMu.Unlock()
	if check.lacks {
		attrs := []any{"session_id", sess.ID, "executor", sess.Executor, "model", model, "level", level}
		if err != nil {
			attrs = append(attrs, "error", err)
		}
		slog.Warn("session: saved thinking level left out", attrs...)
	}
	return check.lacks
}

func offersThinkingLevel(opts []proxy.ConfigOption, model, optID, level string) bool {
	for _, opt := range opts {
		if (opt.ID == optID || isThinkingOptionRole(opt.Role)) && configOptionMatchesModel(opt, model) && configOptionSupportsValue(opt, level) {
			return true
		}
	}
	return false
}

// modelLacksThinkingLevel asks the connector for the model's own list. Only a
// list that knows the model counts.
func modelLacksThinkingLevel(ctx context.Context, client *proxy.Client, model, optID, level string) (bool, error) {
	if !client.HasCapability(proxy.CapCatalogResolve) {
		return false, nil
	}
	ctx, cancel := context.WithTimeout(ctx, thinkingLevelCheckTimeout)
	defer cancel()
	cat, err := client.CatalogList(ctx)
	if err != nil {
		return false, err
	}
	res, err := client.CatalogResolve(ctx, proxy.CatalogResolveParams{CatalogRevision: cat.CatalogRevision, TurnConfig: proxy.ConfigMap{"model": model}})
	if err != nil {
		return false, err
	}
	for _, opt := range res.ConfigOptions {
		if opt.ID == "model" && configOptionSupportsValue(opt, model) {
			return !offersThinkingLevel(res.ConfigOptions, model, optID, level), nil
		}
	}
	return false, nil
}
