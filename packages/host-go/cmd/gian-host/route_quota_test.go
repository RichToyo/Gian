package main

import (
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func TestRouteAdvisorReadsCachedQuota(t *testing.T) {
	_, db, m2, _, _ := setupQAR1TestStack(t)
	ctx := t.Context()
	ag, err := db.Agents().Create(ctx, storage.Agent{ID: "quota-cli", PluginID: "io.gian.antigravity", Executor: "io.gian.antigravity", Name: "CLI", Enabled: true, HomeMode: "default"})
	if err != nil {
		t.Fatal(err)
	}
	adviser := sessionRouteAdvisor{sessMgr: m2.Sessions}
	used, lower := .75, .25
	reset := time.Now().Add(time.Hour).UnixMilli()
	if err := m2.Sessions.Usage().SaveOfficialQuotaSnapshot(ctx, ag.ID, proxy.AccountQuotaReadResult{
		Status: "ready", Source: "cli", Windows: []proxy.QuotaWindow{{UsedRatio: &lower}, {UsedRatio: &used, ResetAt: &reset}},
	}); err != nil {
		t.Fatal(err)
	}
	q, err := adviser.RouteQuota(ctx, ag, time.Now())
	if err != nil || q.State != "fresh" || q.Source != "cli" || len(q.Windows) != 2 || q.RemainingRatio == nil || *q.RemainingRatio != .25 || q.ResetAt == nil || *q.ResetAt != reset {
		t.Fatal(q, err)
	}
}
