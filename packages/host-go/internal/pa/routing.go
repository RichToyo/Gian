package pa

import (
	"context"
	"fmt"
	"math"
	"sort"
	"strings"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/proxy"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

const (
	// HostToolCapabilityCUA is a routing hint selecting agents whose live proxy
	// supports Gian streamable-HTTP MCP tools (exposing cua_*).
	HostToolCapabilityCUA = "cua"
	// HostToolCapabilityBrowser is a routing hint selecting agents whose live proxy
	// supports Gian streamable-HTTP MCP tools (exposing browser.*).
	HostToolCapabilityBrowser = "browser"
)

// SplitHostToolCapabilities separates Host-provided MCP tool routing hints
// ("cua", "browser") from native agent/runtime capability constraints.
// Returned hints are canonical, deduplicated, and sorted.
func SplitHostToolCapabilities(requiredCaps []string) (hints []string, agentCaps []string) {
	seen := map[string]bool{}
	for _, raw := range requiredCaps {
		c := strings.TrimSpace(raw)
		if c == "" {
			continue
		}
		switch c {
		case HostToolCapabilityCUA, HostToolCapabilityBrowser:
			if !seen[c] {
				seen[c] = true
				hints = append(hints, c)
			}
		default:
			agentCaps = append(agentCaps, c)
		}
	}
	sort.Strings(hints)
	return hints, agentCaps
}

// HasStreamableHTTPMCPCapability reports whether a proxy or agent capability
// list explicitly advertises streamable-HTTP MCP support. Unknown or empty
// capability lists return false (fail closed for cua/browser routing hints).
func HasStreamableHTTPMCPCapability(caps []string) bool {
	for _, raw := range caps {
		switch strings.TrimSpace(raw) {
		case proxy.CapIntegrationMCPStreamHTTP, "integration.mcp.stream_http":
			return true
		}
	}
	return false
}

// RouteAdvisor supplies live runtime facts that are not persisted with Agent rows.
// A nil advisor is valid: routing then uses the SQLite catalog and reports unknown quota.
type RouteAdvisor interface {
	RouteQuota(ctx context.Context, agent storage.Agent, now time.Time) (RouteQuota, error)
	RouteCatalog(ctx context.Context, agent storage.Agent) (RouteCatalog, error)
}

type RouteQuotaWindow struct {
	WindowDurationMinutes *int64   `json:"windowDurationMinutes,omitempty"`
	ID                    string   `json:"-"`
	Label                 string   `json:"-"`
	UsedRatio             *float64 `json:"usedRatio"`
	ResetAt               *int64   `json:"resetAt"`
	ResetsInMinutes       *int     `json:"resetsInMinutes"`
}

type RouteQuota struct {
	State          string             `json:"state"`
	Source         string             `json:"source,omitempty"`
	RemainingRatio *float64           `json:"remainingRatio"`
	ResetAt        *int64             `json:"resetAt"`
	FetchedAt      *int64             `json:"fetchedAt"`
	AgeSeconds     *int64             `json:"ageSeconds"`
	Error          string             `json:"error"`
	Windows        []RouteQuotaWindow `json:"windows"`
}

type RouteCatalog struct {
	DefaultModel string   `json:"defaultModel,omitempty"`
	Capabilities []string `json:"capabilities"`
	Models       []string `json:"models"`
	Efforts      []string `json:"efforts"`
}

func validateRouteTiming(req RouteRequest, now time.Time) error {
	if req.EstimatedMinutes < 0 {
		return fmt.Errorf("%w: estimated duration must be positive", ErrInvalidArgument)
	}
	if req.DeadlineAt == "" {
		return nil
	}
	deadline, err := time.Parse(time.RFC3339, req.DeadlineAt)
	if err != nil {
		return fmt.Errorf("%w: invalid route deadline", ErrInvalidArgument)
	}
	if !deadline.After(now) || deadline.Before(now.Add(time.Duration(req.EstimatedMinutes)*time.Minute)) {
		return fmt.Errorf("%w: the estimated work cannot finish before the deadline", ErrInvalidArgument)
	}
	return nil
}

func effectiveRouteRemaining(q RouteQuota) float64 {
	if len(q.Windows) == 0 {
		if q.RemainingRatio == nil {
			return 0
		}
		return *q.RemainingRatio
	}
	best := math.Inf(1)
	for _, w := range q.Windows {
		remaining := 0.0
		if w.UsedRatio != nil {
			remaining = math.Max(0, math.Min(1, 1-*w.UsedRatio))
			if w.ResetsInMinutes != nil && remaining > 0 {
				mins := *w.ResetsInMinutes
				if mins <= 60 {
					relief := (1 - float64(mins)/60) * .6
					remaining += (1 - remaining) * relief
				} else if mins > 24*60 {
					remaining *= .85
				}
			}
		}
		best = math.Min(best, remaining)
	}
	return best
}

func routeQuotaTier(q RouteQuota) int {
	switch q.State {
	case "fresh":
		return 0
	case "stale":
		if effectiveRouteRemaining(q) > 0 {
			return 1
		}
		return 3
	default:
		return 2
	}
}

func quotaRouteReason(q RouteQuota) string {
	if (q.State == "fresh" || q.State == "stale") && q.RemainingRatio != nil {
		pct := *q.RemainingRatio * 100
		if q.State == "stale" {
			if q.Source == "cli" {
				return fmt.Sprintf("Last checked CLI quota had %.0f%% remaining (may be outdated)", pct)
			}
			return fmt.Sprintf("Last checked quota had %.0f%% remaining (may be outdated)", pct)
		}
		if q.Source == "cli" {
			return fmt.Sprintf("%.0f%% CLI quota remaining on tightest limit", pct)
		}
		return fmt.Sprintf("%.0f%% quota remaining on tightest limit", pct)
	}
	return "Remaining quota is unknown (not treated as unlimited)"
}

func activeSessionsRouteReason(agentSessions, accountSessions int) string {
	if agentSessions == 0 && accountSessions == 0 {
		return "Idle right now (no active sessions)"
	}
	sessionWord := func(n int) string {
		if n == 1 {
			return "session"
		}
		return "sessions"
	}
	if accountSessions <= agentSessions {
		return fmt.Sprintf("%d active %s on this agent", agentSessions, sessionWord(agentSessions))
	}
	if agentSessions == 0 {
		return fmt.Sprintf("Idle on this agent (%d active %s on shared account)", accountSessions, sessionWord(accountSessions))
	}
	return fmt.Sprintf("%d active %s on this agent (%d across shared account)", agentSessions, sessionWord(agentSessions), accountSessions)
}

func deadlineRouteReason(deadlineAt string, estimatedMinutes int) string {
	if estimatedMinutes > 0 {
		return fmt.Sprintf("Can finish the estimated %d-minute task before the %s deadline", estimatedMinutes, deadlineAt)
	}
	return fmt.Sprintf("Available before the %s deadline", deadlineAt)
}

func (e *Engine) routeContext(ctx context.Context, req RouteRequest, agents []storage.Agent) (map[string]int, map[string]int, map[string]RouteQuota, error) {
	load := make(map[string]int)
	rows, err := e.db.Reader().QueryContext(ctx, `SELECT s.agent_id, COUNT(DISTINCT s.id)
		FROM sessions s JOIN turns t ON t.session_id=s.id
		WHERE s.archived=0 AND s.agent_id IS NOT NULL AND t.status IN ('running','pending','queued') GROUP BY s.agent_id`)
	if err != nil {
		return nil, nil, nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var count int
		if err := rows.Scan(&id, &count); err != nil {
			return nil, nil, nil, err
		}
		load[id] = count
	}
	if err := rows.Err(); err != nil {
		return nil, nil, nil, err
	}
	accountLoad := make(map[string]int)
	for _, ag := range agents {
		for _, other := range agents {
			if other.Executor == ag.Executor {
				accountLoad[ag.ID] += load[other.ID]
			}
		}
	}
	quotas := make(map[string]RouteQuota, len(agents))
	now := e.clock()
	for _, ag := range agents {
		q := RouteQuota{State: "unknown", Windows: []RouteQuotaWindow{}}
		if e.routeAdvisor != nil {
			if live, aErr := e.routeAdvisor.RouteQuota(ctx, ag, now); aErr == nil {
				if live.State == "" {
					live.State = "unknown"
				}
				q = live
			}
		}
		quotas[ag.ID] = q
	}
	_ = req
	return load, accountLoad, quotas, nil
}

func (cat RouteCatalog) hasSnapshot() bool {
	return cat.DefaultModel != "" || cat.Capabilities != nil || cat.Models != nil || cat.Efforts != nil
}

// AddConfigOption reads only the routing roles advertised by the connector.
func (cat *RouteCatalog) AddConfigOption(option proxy.ConfigOption) {
	var target *[]string
	switch option.Role {
	case "model":
		if cat.Models == nil {
			cat.Models = []string{}
		}
		target = &cat.Models
		cat.DefaultModel, _ = option.DefaultValue.(string)
	case "effort":
		if cat.Efforts == nil {
			cat.Efforts = []string{}
		}
		target = &cat.Efforts
	default:
		return
	}
	for _, choice := range option.Choices {
		if value, ok := choice.Value.(string); ok && strings.TrimSpace(value) != "" {
			*target = append(*target, value)
		}
	}
}

func liveCatalogAccepts(ctx context.Context, advisor RouteAdvisor, ag storage.Agent, candidate *RouteCandidate, req RouteRequest) bool {
	toolHints, agentCaps := SplitHostToolCapabilities(req.RequiredCapabilities)
	if advisor == nil {
		if len(toolHints) > 0 && !HasStreamableHTTPMCPCapability(parseAgentCatalogMeta(ag).Capabilities) {
			return false
		}
		candidate.Quota = candidate.Quota.forModel(candidate.Model)
		effort, ok := routeEffort(ag, RouteCatalog{}, *candidate, req)
		if ok {
			candidate.Effort = effort
		}
		return ok
	}
	cat, err := advisor.RouteCatalog(ctx, ag)
	if err != nil {
		return false
	}
	if len(toolHints) > 0 && !HasStreamableHTTPMCPCapability(cat.Capabilities) {
		return false
	}
	matches := func(values []string, value string) bool {
		if len(values) == 0 {
			return true
		}
		for _, v := range values {
			if v == value {
				return true
			}
		}
		return false
	}
	lockedModel := strings.TrimSpace(req.Model) != ""
	if len(cat.Models) > 0 && !lockedModel {
		meta := parseAgentCatalogMeta(ag)
		if meta.Model == "" && len(meta.Models) == 0 {
			candidate.Model = cat.DefaultModel
			if candidate.Model == "" || !matches(cat.Models, candidate.Model) {
				candidate.Model = cat.Models[0]
			}
		}
	}
	candidate.Quota = candidate.Quota.forModel(candidate.Model)
	effort, ok := routeEffort(ag, cat, *candidate, req)
	if !ok {
		return false
	}
	candidate.Effort = effort
	cliEffort := req.Effort != "" && proxy.CanonicalProviderID(ag.Executor) == "codex"
	modelAccepted := matches(cat.Models, candidate.Model)
	if lockedModel && cat.hasSnapshot() && len(cat.Models) == 0 {
		modelAccepted = false
	}
	if !modelAccepted || (!cliEffort && !matches(cat.Efforts, candidate.Effort)) {
		return false
	}
	for _, req := range agentCaps {
		if !matches(cat.Capabilities, req) {
			return false
		}
	}
	return true
}

func (e *Engine) enrichRouteCandidates(ctx context.Context, req RouteRequest, agents []storage.Agent, candidates []RouteCandidate) ([]RouteCandidate, error) {
	load, accountLoad, quotas, err := e.routeContext(ctx, req, agents)
	if err != nil {
		return nil, err
	}
	profiles, err := e.db.RoutingProfiles().List(ctx)
	if err != nil {
		return nil, err
	}
	byID := make(map[string]storage.AgentRoutingProfile, len(profiles))
	for _, p := range profiles {
		byID[p.AgentID] = p
	}
	out := make([]RouteCandidate, 0, len(candidates))
	for _, c := range candidates {
		var ag storage.Agent
		for _, a := range agents {
			if a.ID == c.AgentID {
				ag = a
				break
			}
		}
		p, exists := byID[c.AgentID]
		if !exists {
			return nil, fmt.Errorf("%w: routing profile disappeared", ErrAgentNotReady)
		}
		c.Profile = p
		c.ExcludedReason = profileExclusion(p, req.Difficulty)
		c.Excluded = c.ExcludedReason != ""
		if c.Excluded && strings.TrimSpace(req.AgentID) != "" {
			return nil, fmt.Errorf("%w: locked agent %q: %s", ErrAgentNotReady, c.AgentID, c.ExcludedReason)
		}
		c.Quota = quotas[c.AgentID]
		if !liveCatalogAccepts(ctx, e.routeAdvisor, ag, &c, req) {
			continue
		}
		q := quotas[c.AgentID].forModel(c.Model)
		if q.State == "exhausted" || (q.RemainingRatio != nil && *q.RemainingRatio <= 0) {
			continue
		}
		c.Quota = q
		c.QuotaStatus = q.State
		c.ActiveSessions = load[ag.ID]
		c.ActiveAccountSessions = accountLoad[ag.ID]
		c.Capabilities = parseAgentCatalogMeta(ag).Capabilities
		c.Reasons = append(c.Reasons, quotaRouteReason(q), activeSessionsRouteReason(c.ActiveSessions, c.ActiveAccountSessions))
		if req.DeadlineAt != "" {
			c.Reasons = append(c.Reasons, deadlineRouteReason(req.DeadlineAt, req.EstimatedMinutes))
		}
		scoreRoute(&c, req)
		if c.Excluded {
			c.Reasons = append(c.Reasons, c.ExcludedReason)
		}
		out = append(out, c)
	}
	sort.SliceStable(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if a.Excluded != b.Excluded {
			return !a.Excluded
		}
		if math.Abs(a.Score-b.Score) > 1e-9 {
			return a.Score > b.Score
		}
		if a.ActiveAccountSessions != b.ActiveAccountSessions {
			return a.ActiveAccountSessions < b.ActiveAccountSessions
		}
		return a.ActiveSessions < b.ActiveSessions
	})
	if len(out) == 0 {
		return nil, fmt.Errorf("%w: no ready worker matches capabilities, locks and non-exhausted quota", ErrAgentNotReady)
	}
	for i := range out {
		out[i].Rank = i + 1
		out[i].Recommended = i == 0 && !out[i].Excluded
	}
	return out, nil
}

func (e *Engine) SetRouteAdvisor(advisor RouteAdvisor) {
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	e.routeAdvisor = advisor
}
