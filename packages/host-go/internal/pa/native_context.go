package pa

import (
	"context"
	"fmt"
)

// NativeContext keeps the journal current without replaying it to the agent.
func (e *Engine) NativeContext(ctx context.Context, botID string, firstTurn bool) (string, error) {
	if err := e.SyncJournal(ctx, botID); err != nil {
		return "", err
	}
	if !firstTurn {
		return "", nil
	}
	return MemoryPrimer(e.dataDir, botID)
}

// MemoryReviewScheduler is implemented by the production schedule adapter.
type MemoryReviewScheduler interface {
	EnsureMemoryReview(ctx context.Context, req MemoryReviewRequest) (string, error)
}

type MemoryReviewRequest struct {
	BotID            string
	SessionID        string
	MemoryDir        string
	Timezone         string
	ExistingReviewID string
	IsolatedSession  *bool
}

func (e *Engine) SetMemoryReviewScheduler(s MemoryReviewScheduler) {
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	e.memoryReviewScheduler = s
}

// EnsureMemoryReviewSchedule creates the opt-in nightly schedule once per active bot.
func (e *Engine) EnsureMemoryReviewSchedule(ctx context.Context, botID string) (string, error) {
	if e.memoryReviewScheduler == nil {
		return "", nil
	}
	bot, err := e.GetBot(ctx, botID)
	if err != nil {
		return "", err
	}
	if bot.Paused || bot.DeletedAt != "" || bot.SessionID == "" {
		return "", nil
	}
	key := "pa.review_schedule." + botID
	existing, _, _ := e.db.Settings().GetRaw(ctx, key)
	if existing != "" {
		return existing, nil
	}
	dir, err := EnsureMemoryDir(e.dataDir, botID)
	if err != nil {
		return "", err
	}
	isolated := e.MemoryReviewIsolatedDefault(ctx)
	id, err := e.memoryReviewScheduler.EnsureMemoryReview(ctx, MemoryReviewRequest{
		BotID: botID, SessionID: bot.SessionID, MemoryDir: dir,
		Timezone: e.clock().Location().String(), ExistingReviewID: existing,
		IsolatedSession: &isolated,
	})
	if err != nil {
		return "", err
	}
	if id == "" {
		return "", fmt.Errorf("memory review schedule returned an empty id")
	}
	if err := e.db.Settings().SetRaw(ctx, key, id); err != nil {
		return "", err
	}
	return id, nil
}
