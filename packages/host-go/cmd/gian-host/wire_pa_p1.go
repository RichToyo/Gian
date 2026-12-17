package main

import (
	"context"
	"strings"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/schedule"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

type memoryReviewScheduler struct{ schedules *schedule.Engine }

func (s *memoryReviewScheduler) EnsureMemoryReview(ctx context.Context, req pa.MemoryReviewRequest) (string, error) {
	if req.ExistingReviewID != "" {
		if _, err := s.schedules.Get(ctx, req.ExistingReviewID); err == nil {
			return req.ExistingReviewID, nil
		}
	}
	created, err := s.schedules.Create(ctx, schedule.CreateScheduleRequest{
		ControlSessionID: req.SessionID,
		Target:           &schedule.ScheduleTarget{Kind: "bot", BotID: req.BotID},
		Name:             "Nightly memory review",
		Prompt: strings.Join([]string{
			"[Gian memory review] Review your memory in " + req.MemoryDir + ".",
			"Read the journal days since your last review (journal/YYYY-MM-DD.md) and distill durable facts, decisions and the owner's preferences into MEMORY.md. Keep MEMORY.md small: remove facts that are out of date or no longer useful, and move detail into notes/.",
			"This review itself is not journal material: do not record it, and do not start Workers for it.",
		}, "\n"),
		Trigger:       schedule.ScheduleTrigger{Kind: "cron", Expression: "0 3 * * *"},
		Timezone:      req.Timezone,
		MisfirePolicy: "skip",
	})
	if err != nil {
		return "", err
	}
	return created.ID, nil
}

type sessionRouteAdvisor struct{ sessMgr *session.Manager }

func (a *sessionRouteAdvisor) RouteQuota(_ context.Context, _ storage.Agent, _ time.Time) (pa.RouteQuota, error) {
	return pa.RouteQuota{State: "unknown", Windows: []pa.RouteQuotaWindow{}}, nil
}

func (a *sessionRouteAdvisor) RouteCatalog(ctx context.Context, agent storage.Agent) (pa.RouteCatalog, error) {
	options, err := a.sessMgr.CatalogConfigOptionsForAgent(ctx, agent.ID, agent.Executor)
	if err != nil {
		return pa.RouteCatalog{}, err
	}
	var catalog pa.RouteCatalog
	for _, option := range options {
		var target *[]string
		switch option.Role {
		case "model":
			target = &catalog.Models
		case "effort":
			target = &catalog.Efforts
		}
		if target != nil {
			for _, choice := range option.Choices {
				if value, ok := choice.Value.(string); ok {
					*target = append(*target, value)
				}
			}
		}
	}
	return catalog, nil
}
