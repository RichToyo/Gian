package session

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func TestMenubarProviderConsumption(t *testing.T) {
	ctx := t.Context()
	m, db, _, _, _ := newTestSessionEnv(t, "")
	for _, plugin := range []string{"codex", "io.gian.antigravity", "kimi", "claude", "grok", "ai.deepseek.harness"} {
		ag, err := db.Agents().Create(ctx, storage.Agent{ID: plugin + "-id", Name: plugin, PluginID: plugin, Executor: plugin, Enabled: true, HomeMode: "default"})
		if err != nil {
			t.Fatal(err)
		}
		sess := storage.Session{AgentID: &ag.ID, Executor: plugin}
		if err := m.usage.BindSource(ctx, plugin, true); err != nil {
			t.Fatal(err)
		}
		mode := "delta"
		if plugin == "codex" {
			mode = "absolute"
		}
		now := time.Now()
		raw := fmt.Sprintf(`{"eventId":"evt","streamId":"st","sequence":2,"sessionId":"s1","turnId":"t1","sourceTurnId":"t1","emittedAt":%q,"data":{"conversation":{"mode":%q,"inputTokens":99,"outputTokens":1,"cachedInputTokens":96,"totalTokens":100}}}`, now.UTC().Format(time.RFC3339Nano), mode)
		extra := proxy.Extensions{"io.gian.usage": {SchemaVersion: 1, Payload: json.RawMessage(`{"cacheWriteTokens":2}`)}}
		n, err := proxy.ParseNotificationWithMode(proxy.NotifyUsageUpdated, []byte(raw), extra, true)
		if err != nil {
			t.Fatal(err)
		}
		for range 2 {
			m.recordProxyUsage(ctx, sess, n, n.Data.(proxy.UsageUpdatedData), plugin, now.UnixMilli())
		}
	}
	rec := httptest.NewRecorder()
	m.handleMenubarSnapshot(rec, httptest.NewRequest("GET", "/api/menubar/snapshot?version=2", nil))
	var got struct {
		Today         UsageSummary
		PendingTotal  *int
		OfficialQuota *OfficialQuotaSnapshot
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	s := got.Today
	if rec.Code != 200 || got.PendingTotal != nil || got.OfficialQuota == nil || s.ByProvider == nil || len(*s.ByProvider) != 6 ||
		len(s.ByAgent) != 6 || s.TotalTokens != 600 || *s.ActiveTokens != 24 || *s.CacheReadTokens != 576 || *s.CacheWriteTokens != 12 {
		t.Fatal(rec.Body.String())
	}
	for _, g := range *s.ByProvider {
		if *g.ActiveTokens != 4 || *g.InputTokens != 99 || *g.OutputTokens != 1 || *g.CacheWriteTokens != 2 {
			t.Fatal(g)
		}
	}
}

func TestQuotaRefreshBoundedShutdown(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	var calls atomic.Int32
	agents := []storage.Agent{{ID: "off"}, {ID: "a", Enabled: true}, {ID: "b", Enabled: true}, {ID: "c", Enabled: true}}
	done := make(chan struct{})
	go func() {
		defer close(done)
		refreshDueQuota(ctx, agents, nil, func(ctx context.Context, ag storage.Agent) bool {
			if _, ok := ctx.Deadline(); !ok || !ag.Enabled {
				t.Error("invalid probe")
			}
			if calls.Add(1) == 2 {
				cancel()
			}
			<-ctx.Done()
			return false
		})
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("workers did not drain")
	}
	if calls.Load() != 2 {
		t.Fatal(calls.Load())
	}
	var s quotaSchedule
	now := time.Now()
	for i := range 9 {
		s.advance(now, false)
		if d := s.next.Sub(now); d < time.Minute<<min(i, 6) || d >= 65*time.Minute {
			t.Fatal(d)
		}
	}
	s.advance(now, true)
	if s.failures != 0 || s.next.Sub(now) >= officialQuotaFreshTTL {
		t.Fatal(s)
	}
}

func TestQuotaProbePersistsWithoutOpeningSettings(t *testing.T) {
	m, db, _, _, _ := newTestSessionEnv(t, "")
	ctx := t.Context()
	ag, err := db.Agents().Create(ctx, storage.Agent{ID: "quota", Name: "Test", PluginID: "codex", Executor: "codex", Enabled: true, HomeMode: "default"})
	if err != nil {
		t.Fatal(err)
	}
	m.localProxies = map[string]string{"codex": os.Args[0]}
	m.devRuntimeBins = m.localProxies
	if !m.probeQuota(ctx, ag) {
		t.Fatal("probe failed")
	}
	snap, err := m.usage.ListOfficialQuotaSnapshots(ctx)
	if err != nil || len(snap.Accounts) != 1 || snap.Accounts[0].Freshness != "fresh" || len(snap.Accounts[0].Windows) != 1 {
		t.Fatal(snap, err)
	}
	m.usage.nowFn = func() time.Time { return time.Now().Add(officialQuotaFreshTTL) }
	snap, err = m.usage.ListOfficialQuotaSnapshots(ctx)
	if err != nil || snap.Accounts[0].Freshness != "stale" {
		t.Fatal(snap, err)
	}
}
