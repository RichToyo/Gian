package main

import (
	"context"
	"slices"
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

func (a *sessionRouteAdvisor) RouteQuota(ctx context.Context, agent storage.Agent, now time.Time) (pa.RouteQuota, error) {
	snapshot, err := a.sessMgr.Usage().ListOfficialQuotaSnapshots(ctx)
	q := pa.RouteQuota{State: "unknown", Windows: []pa.RouteQuotaWindow{}}
	if err != nil {
		return q, err
	}
	for _, account := range snapshot.Accounts {
		if !slices.Contains(account.AgentIDs, agent.ID) {
			continue
		}
		q.Source = account.Source
		q.FetchedAt = account.FetchedAt
		if account.Error != nil {
			q.Error = *account.Error
		}
		if q.FetchedAt != nil {
			age := max(0, (now.UnixMilli()-*q.FetchedAt)/1000)
			q.AgeSeconds = &age
		}
		if account.Status != "ready" && account.Status != "stale" {
			break
		}
		for _, w := range account.Windows {
			// A previously exhausted window cannot veto routing after its reset.
			if w.UsedRatio == nil || (w.ResetAt != nil && *w.ResetAt <= now.UnixMilli()) {
				continue
			}
			window := pa.RouteQuotaWindow{ID: w.ID, Label: w.Label, UsedRatio: w.UsedRatio, ResetAt: w.ResetAt}
			if w.ResetAt != nil {
				minutes := int(max(0, *w.ResetAt-now.UnixMilli()+59999) / 60000)
				window.ResetsInMinutes = &minutes
			}
			q.Windows = append(q.Windows, window)
			remaining := max(0, min(1, 1-*w.UsedRatio))
			if q.RemainingRatio == nil || remaining < *q.RemainingRatio {
				q.RemainingRatio, q.ResetAt = &remaining, w.ResetAt
				q.State = account.Freshness
			}
		}
		break
	}
	return q, nil
}

func (a *sessionRouteAdvisor) RouteCatalog(ctx context.Context, agent storage.Agent) (pa.RouteCatalog, error) {
	options, err := a.sessMgr.CatalogConfigOptionsForAgent(ctx, agent.ID, agent.Executor)
	if err != nil {
		return pa.RouteCatalog{}, err
	}
	var catalog pa.RouteCatalog
	if caps := a.sessMgr.ProxyCapabilitiesForAgent(ctx, agent.ID, agent.Executor); len(caps) > 0 {
		for name, version := range caps {
			if version > 0 {
				catalog.Capabilities = append(catalog.Capabilities, name)
			}
		}
		slices.Sort(catalog.Capabilities)
	}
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
