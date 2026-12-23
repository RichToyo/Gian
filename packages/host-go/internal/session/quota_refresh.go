package session

import (
	"context"
	"math/rand/v2"
	"strings"
	"sync"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

type quotaSchedule struct {
	next     time.Time
	failures int
}

func (s *quotaSchedule) advance(now time.Time, ok bool) {
	delay := 10*time.Minute + rand.N(90*time.Second)
	if ok {
		s.failures = 0
	} else {
		delay = time.Minute << min(s.failures, 6)
		s.failures++
	}
	s.next = now.Add(delay + rand.N(15*time.Second))
}

func (m *Manager) runQuotaRefresh(ctx context.Context) {
	timer := time.NewTimer(5*time.Second + rand.N(10*time.Second))
	defer timer.Stop()
	schedule := map[string]*quotaSchedule{}
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
		agents, err := m.db.Agents().List(ctx)
		if err == nil {
			schedule = refreshDueQuota(ctx, agents, schedule, m.probeQuota)
		}
		timer.Reset(30 * time.Second)
	}
}

func refreshDueQuota(ctx context.Context, agents []storage.Agent, schedule map[string]*quotaSchedule, probe func(context.Context, storage.Agent) bool) map[string]*quotaSchedule {
	next := make(map[string]*quotaSchedule)
	slots := make(chan struct{}, 2)
	var wg sync.WaitGroup
	defer wg.Wait()
	for _, ag := range agents {
		if !ag.Enabled || ctx.Err() != nil {
			continue
		}
		state := schedule[ag.ID]
		if state == nil {
			state = &quotaSchedule{}
		}
		next[ag.ID] = state
		if time.Now().Before(state.next) {
			continue
		}
		select {
		case slots <- struct{}{}:
		case <-ctx.Done():
			return next
		}
		wg.Go(func() {
			defer func() { <-slots }()
			if ctx.Err() != nil {
				return
			}
			probeCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
			defer cancel()
			ok := probe(probeCtx, ag)
			state.advance(time.Now(), ok)
		})
	}
	return next
}

func (m *Manager) readQuota(ctx context.Context, client *proxy.Client, ag storage.Agent) (proxy.AccountQuotaReadResult, error) {
	defaults := parseAgentDefaultsJSON(ag.ConfigJSON)
	optional := func(s string) *string {
		s = strings.TrimSpace(s)
		if s == "" {
			return nil
		}
		return &s
	}
	provider, _ := defaults.Options["provider"].(string)
	return m.catalogMgr.ReadAccountQuota(ctx, client, optional(defaults.Model), optional(provider))
}

func (m *Manager) probeQuota(ctx context.Context, ag storage.Agent) bool {
	if _, busy := m.quotaBusy.LoadOrStore(ag.ID, true); busy {
		return false
	}
	defer m.quotaBusy.Delete(ag.ID)
	if !m.agentToWire(ctx, ag).Ready || ctx.Err() != nil {
		return false
	}

	// Use the production launch binding but never take attach locks, queue an
	// RPC on a busy turn, or terminate a shared client on timeout.
	spec, err := m.proxySpawner(ctx, storage.Session{AgentID: &ag.ID, Executor: ag.Executor}, m.dataDir)
	if err != nil || ctx.Err() != nil {
		return false
	}
	client, err := proxy.Spawn(ctx, spec)
	if err != nil {
		return false
	}
	defer client.Close(ctx)
	info, err := client.Initialize(ctx)
	if err != nil {
		return false
	}
	if info.Capabilities[proxy.CapAccountQuotaRead] < 1 {
		return false
	}
	result, err := m.readQuota(ctx, client, ag)
	if err != nil || ctx.Err() != nil {
		return false
	}
	// Do not publish a delayed response after an account or runtime switch.
	current, err := m.db.Agents().Get(ctx, ag.ID)
	if err != nil || agentBindingFingerprint(current) != agentBindingFingerprint(ag) || current.ConfigJSON != ag.ConfigJSON {
		return false
	}
	if result.Status == "error" || result.Status == "loading" || result.Status == "stale" {
		// Let the previous successful read age naturally rather than renewing it.
		return false
	}
	if m.usage.SaveOfficialQuotaSnapshot(ctx, ag.ID, result) != nil {
		return false
	}
	return result.Status == "ready" || result.Status == "ok"
}
