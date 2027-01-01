package main

import (
	"log/slog"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/parequest"
)

type frontTiming struct {
	warmHit                                                 bool
	spawn, init, sessionCreate, resolveOpts, turnStart, ack time.Duration
	stage                                                   string
}

func (f *paFront) logTiming(r parequest.Request, provider string, t frontTiming, start time.Time, err error) {
	logger := f.logger
	if logger == nil {
		logger = slog.Default()
	}
	outcome := "success"
	if err != nil {
		outcome = "failed"
	}
	ms := func(d time.Duration) float64 { return float64(d) / float64(time.Millisecond) }
	// All fields are metadata or measured durations. Never include arbitrary
	// proxy errors, prompts, replies, launch arguments, or credentials here.
	logger.Info("pa front latency", "bot_id", r.BotID, "request_id", r.ID, "provider", provider,
		"warm_hit", t.warmHit, "spawn_ms", ms(t.spawn), "init_ms", ms(t.init),
		"session_create_ms", ms(t.sessionCreate), "resolve_opts_ms", ms(t.resolveOpts),
		"turn_start_ms", ms(t.turnStart), "ack_ms", ms(t.ack), "total_ms", ms(time.Since(start)),
		"outcome", outcome, "stage", t.stage)
}
