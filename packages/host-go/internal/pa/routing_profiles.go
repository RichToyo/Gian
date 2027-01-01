package pa

import (
	"fmt"
	"math"
	"slices"
	"strings"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

// Window periods prefer reported duration, then IDs/labels, never time until reset.
// Unknown periods get no pacing boost. All windows still constrain capacity.
func windowPeriod(w RouteQuotaWindow) int64 {
	if w.WindowDurationMinutes != nil && *w.WindowDurationMinutes > 0 {
		return *w.WindowDurationMinutes
	}
	text := strings.ToLower(w.ID + " " + w.Label)
	for _, group := range []struct {
		names   []string
		minutes int64
	}{
		{[]string{"monthly", "month", "30d", "30_day", "30-day", "30 day"}, 30 * 24 * 60},
		{[]string{"weekly", "week", "seven_day", "7_day", "7d", "7-day", "7 day", "168h"}, 7 * 24 * 60},
		{[]string{"five_hour", "5_hour", "5h", "5 h", "5-hour"}, 5 * 60},
		{[]string{"six_hour", "6_hour", "6h", "6 h", "6-hour"}, 6 * 60},
		{[]string{"four_hour", "4_hour", "4h", "4 h", "4-hour"}, 4 * 60},
		{[]string{"three_hour", "3_hour", "3h", "3 h", "3-hour"}, 3 * 60},
		{[]string{"two_hour", "2_hour", "2h", "2 h", "2-hour"}, 2 * 60},
		{[]string{"one_hour", "1_hour", "1h", "1 h", "1-hour"}, 60},
	} {
		for _, name := range group.names {
			if strings.Contains(text, name) {
				return group.minutes
			}
		}
	}
	return 0
}

func weeklyPeriod(minutes int64) bool  { return minutes >= 6*24*60 && minutes <= 8*24*60 }
func monthlyPeriod(minutes int64) bool { return minutes >= 28*24*60 && minutes <= 31*24*60 }

func weeklyConservation(p storage.AgentRoutingProfile, q RouteQuota) bool {
	if p.PacingMode != "weekly_only" && !(p.PacingMode == "auto" && len(q.Windows) == 1 && weeklyPeriod(windowPeriod(q.Windows[0]))) {
		return false
	}
	for _, w := range q.Windows {
		if w.UsedRatio != nil && 1-*w.UsedRatio < .25-1e-9 && w.ResetsInMinutes != nil && *w.ResetsInMinutes > 2880 {
			return true
		}
	}
	return false
}

func profileExclusion(p storage.AgentRoutingProfile, difficulty string) string {
	if !p.PADelegationEnabled {
		if p.ExclusionReason != "" {
			return "PA delegation disabled: " + p.ExclusionReason
		}
		return "PA delegation disabled for this agent"
	}
	if len(p.AllowedDifficulties) > 0 && !slices.Contains(p.AllowedDifficulties, difficulty) {
		return fmt.Sprintf("Not allowed for %s difficulty by this agent's routing profile", difficulty)
	}
	return ""
}

var automaticEfforts = []string{"none", "low", "medium", "high", "xhigh"}

// Exact effort locks are never clamped. A conflicting cap excludes the route.
func routeEffort(ag storage.Agent, cat RouteCatalog, c RouteCandidate, req RouteRequest) (string, bool) {
	capRank := 4
	if c.Profile.MaxEffort != "" {
		capRank = slices.Index(automaticEfforts, c.Profile.MaxEffort)
	}
	if req.Effort != "" {
		rank := slices.Index(automaticEfforts, c.Effort)
		return c.Effort, c.Profile.MaxEffort == "" || (rank >= 0 && rank <= capRank)
	}
	desired := map[string]string{"simple": "low", "standard": "medium", "complex": "high"}[req.Difficulty]
	if req.Difficulty == "simple" {
		capRank = min(capRank, 3)
	}
	if weeklyConservation(c.Profile, c.Quota) {
		capRank = min(capRank, 2)
	}
	meta := parseAgentCatalogMeta(ag)
	local := meta.Efforts
	if efforts := meta.ModelEfforts[c.Model]; len(efforts) > 0 {
		local = efforts
	}
	allowed := []string{}
	for rank, effort := range automaticEfforts {
		if rank <= capRank && (len(local) == 0 || slices.Contains(local, effort)) && (len(cat.Efforts) == 0 || slices.Contains(cat.Efforts, effort)) {
			allowed = append(allowed, effort)
		}
	}
	if len(allowed) == 0 {
		return "", false
	}
	return pickCatalogEffort(allowed, desired)
}

func formatPoolWeight(weight float64) string {
	s := fmt.Sprintf("%.2f", weight)
	s = strings.TrimRight(s, "0")
	s = strings.TrimRight(s, ".")
	if s == "" {
		return "0"
	}
	return s
}

func poolWeightRouteReason(weight float64) string {
	switch {
	case weight > 1.0+1e-9:
		return fmt.Sprintf("Higher capacity pool (%sx weight)", formatPoolWeight(weight))
	case weight < 1.0-1e-9:
		return fmt.Sprintf("Lower capacity pool (%sx weight)", formatPoolWeight(weight))
	default:
		return "Standard capacity pool (1x weight)"
	}
}

func scoreRoute(c *RouteCandidate, req RouteRequest) {
	p, q := c.Profile, c.Quota
	c.Warnings = []string{}
	// Unknown capacity contributes no capacity points. Weight expresses relative pool depth.
	c.Score = (20 + 80*effectiveRouteRemaining(q)) * p.PoolWeight
	c.Reasons = append(c.Reasons, poolWeightRouteReason(p.PoolWeight))
	longHealthy := true
	hasLong := false
	shortBoost, clearance := false, false
	tightest := math.Inf(1)
	tightReset := 0
	for _, w := range q.Windows {
		if w.UsedRatio == nil {
			continue
		}
		remaining := math.Max(0, math.Min(1, 1-*w.UsedRatio))
		reset := 0
		if w.ResetsInMinutes != nil {
			reset = *w.ResetsInMinutes
		}
		if remaining < tightest {
			tightest, tightReset = remaining, reset
		} else if remaining == tightest {
			tightReset = max(tightReset, reset)
		}
		period := windowPeriod(w)
		if period > 360 {
			hasLong = true
			longHealthy = longHealthy && remaining > .30+1e-9
		}
		if period > 0 && period <= 360 && (remaining > .60+1e-9 || (w.ResetsInMinutes != nil && reset <= 120)) {
			shortBoost = true
		}
		if (weeklyPeriod(period) || monthlyPeriod(period)) && remaining > .40+1e-9 && w.ResetsInMinutes != nil && reset <= 2880 {
			clearance = true
		}
	}
	if shortBoost && (!hasLong || longHealthy) && p.PacingMode != "weekly_only" {
		c.Score += 25
		c.Reasons = append(c.Reasons, "Short-term limit has spare room or resets soon, and longer limits are healthy")
	}
	if clearance {
		c.Score += 20
		c.Reasons = append(c.Reasons, "Weekly or monthly quota resets within 48 hours, so unused capacity is prioritized")
	}
	if weeklyConservation(p, q) {
		c.Score *= .25
		c.Reasons = append(c.Reasons, "Conserving weekly quota (under 25% left with more than 48 hours until reset)")
	}
	if tightest < p.LowWaterRatio-1e-9 && tightReset > 120 {
		c.Score -= 10000
		c.Warnings = append(c.Warnings, "low_quota_guardrail")
		c.Reasons = append(c.Reasons, fmt.Sprintf("Below the %.0f%% low-quota reserve with more than 2 hours until reset", p.LowWaterRatio*100))
	}
	var matchedTags []string
	for _, tag := range req.Tags {
		if slices.Contains(p.Specialties, tag) {
			matchedTags = append(matchedTags, tag)
		}
	}
	if len(matchedTags) > 0 {
		c.Score += float64(len(matchedTags)) * 10
		if len(matchedTags) == 1 {
			c.Reasons = append(c.Reasons, fmt.Sprintf("Matches requested specialty: %s", matchedTags[0]))
		} else {
			c.Reasons = append(c.Reasons, fmt.Sprintf("Matches %d requested specialties: %s", len(matchedTags), strings.Join(matchedTags, ", ")))
		}
	}
	c.Score -= float64(c.ActiveSessions)*2 + float64(c.ActiveAccountSessions)
	// Freshness remains visible in both the score and the existing quota fields.
	c.Score -= float64(routeQuotaTier(q)) * 15
	c.RecommendedEffort = c.Effort
	if req.Effort != "" {
		c.Reasons = append(c.Reasons, fmt.Sprintf("Using requested %s reasoning effort", c.Effort))
	} else if req.Difficulty != "" {
		c.Reasons = append(c.Reasons, fmt.Sprintf("Selected %s reasoning effort for %s work", c.Effort, req.Difficulty))
	} else {
		c.Reasons = append(c.Reasons, fmt.Sprintf("Selected %s reasoning effort", c.Effort))
	}
}
