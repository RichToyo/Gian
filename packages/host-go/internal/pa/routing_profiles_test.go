package pa

import (
	"math"
	"slices"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/storage"
)

func quotaWindow(label string, remaining float64, reset int) RouteQuotaWindow {
	used := 1 - remaining
	return RouteQuotaWindow{ID: label, Label: label, UsedRatio: &used, ResetsInMinutes: &reset}
}
func profileCandidate(windows ...RouteQuotaWindow) RouteCandidate {
	return RouteCandidate{Profile: storage.DefaultRoutingProfile("agent"), Quota: RouteQuota{State: "fresh", Windows: windows}}
}

func TestRoutingProfileScoreRules(t *testing.T) {
	weekly := quotaWindow("weekly", .5, 5000)
	short := quotaWindow("5h", .5, 200)
	for _, tc := range []struct {
		name    string
		mutate  func(*RouteCandidate)
		delta   float64
		warning bool
		reason  string
	}{
		{name: "Ultra 20x versus Pro 5x", mutate: func(c *RouteCandidate) { c.Profile.PoolWeight = 4 }, delta: 162, reason: "Higher capacity pool (4x weight)"},
		{name: "short above sixty percent", mutate: func(c *RouteCandidate) { c.Quota.Windows[0] = quotaWindow("5h", .61, 200) }, delta: 25, reason: "Short-term limit has spare room or resets soon"},
		{name: "short reset at 120 minutes", mutate: func(c *RouteCandidate) { c.Quota.Windows[0] = quotaWindow("5h", .5, 120) }, delta: 25, reason: "Short-term limit has spare room or resets soon"},
		{name: "short reset over 120 minutes", mutate: func(c *RouteCandidate) { c.Quota.Windows[0] = quotaWindow("5h", .5, 121) }, delta: 0},
		{name: "short exactly sixty percent", mutate: func(c *RouteCandidate) { c.Quota.Windows[0] = quotaWindow("5h", .60, 200) }, delta: 0},
		{name: "weekly clearance at 48 hours", mutate: func(c *RouteCandidate) { c.Quota.Windows[1] = quotaWindow("weekly", .5, 2880) }, delta: 20, reason: "resets within 48 hours"},
		{name: "monthly clearance", mutate: func(c *RouteCandidate) { c.Quota.Windows[1] = quotaWindow("monthly", .5, 2000) }, delta: 20, reason: "resets within 48 hours"},
		{name: "clearance over 48 hours", mutate: func(c *RouteCandidate) { c.Quota.Windows[1] = quotaWindow("weekly", .5, 2881) }, delta: 0},
		{name: "low quota", mutate: func(c *RouteCandidate) { c.Quota.Windows[0] = quotaWindow("5h", .14, 200) }, delta: -10022.8, warning: true, reason: "Below the 15% low-quota reserve"},
		{name: "custom low water", mutate: func(c *RouteCandidate) { c.Profile.LowWaterRatio = .6 }, delta: -10000, warning: true},
		{name: "zero disables low water", mutate: func(c *RouteCandidate) { c.Profile.LowWaterRatio = 0 }, delta: 0},
		{name: "specialty matches deduplicated request", mutate: func(c *RouteCandidate) { c.Profile.Specialties = []string{"go"} }, delta: 10, reason: "Matches requested specialty: go"},
		{name: "agent load", mutate: func(c *RouteCandidate) { c.ActiveSessions = 2; c.ActiveAccountSessions = 3 }, delta: -7},
	} {
		t.Run(tc.name, func(t *testing.T) {
			baseline := profileCandidate(short, weekly)
			scoreRoute(&baseline, RouteRequest{Tags: []string{"go"}})
			c := profileCandidate(short, weekly)
			tc.mutate(&c)
			scoreRoute(&c, RouteRequest{Tags: []string{"go"}})
			if math.Abs(c.Score-baseline.Score-tc.delta) > 1e-8 {
				t.Fatalf("delta=%v, want %v; candidate=%+v", c.Score-baseline.Score, tc.delta, c)
			}
			if slices.Contains(c.Warnings, "low_quota_guardrail") != tc.warning {
				t.Fatal(c.Warnings)
			}
			if tc.reason != "" && !strings.Contains(strings.Join(c.Reasons, " "), tc.reason) {
				t.Fatal(c.Reasons)
			}
		})
	}
}

func TestPacingBoundariesAndWeeklyConservation(t *testing.T) {
	for _, tc := range []struct {
		name, mode, label string
		remaining         float64
		reset             int
		conserve          bool
	}{
		{"auto weekly", "auto", "seven_day", .24, 2881, true},
		{"explicit weekly", "weekly_only", "unidentified", .24, 2881, true},
		{"exactly 25 percent", "auto", "weekly", .25, 2881, false},
		{"exactly 48 hours", "auto", "weekly", .24, 2880, false},
		{"monthly", "auto", "monthly", .24, 5000, false},
		{"configured combined pool", "rolling_and_weekly", "weekly", .24, 5000, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := profileCandidate(quotaWindow(tc.label, tc.remaining, tc.reset))
			c.Profile.PacingMode = tc.mode
			if got := weeklyConservation(c.Profile, c.Quota); got != tc.conserve {
				t.Fatalf("conservation=%t", got)
			}
			before := (20 + 80*effectiveRouteRemaining(c.Quota))
			scoreRoute(&c, RouteRequest{})
			if tc.conserve && math.Abs(c.Score-before*.25) > 1e-8 {
				t.Fatalf("weekly penalty missing: %+v", c)
			}
		})
	}
	for _, remaining := range []float64{.29, .30, .31} {
		c := profileCandidate(quotaWindow("5h", .7, 100), quotaWindow("weekly", remaining, 5000))
		scoreRoute(&c, RouteRequest{})
		boosted := strings.Contains(strings.Join(c.Reasons, " "), "Short-term limit")
		if boosted != (remaining > .30) {
			t.Fatalf("long remaining=%v: %+v", remaining, c)
		}
	}
	for _, remaining := range []float64{.39, .40, .41} {
		c := profileCandidate(quotaWindow("monthly", remaining, 2880))
		scoreRoute(&c, RouteRequest{})
		if strings.Contains(strings.Join(c.Reasons, " "), "resets within 48 hours") != (remaining > .40) {
			t.Fatal(c)
		}
	}
	c := profileCandidate(quotaWindow("5h", .14, 120))
	scoreRoute(&c, RouteRequest{})
	if len(c.Warnings) != 0 {
		t.Fatal(c.Warnings)
	}
}

func TestRoutingEffortGuardrails(t *testing.T) {
	for _, tc := range []struct {
		name, difficulty, cap, lock string
		efforts                     []string
		weekly                      bool
		want                        string
		ok                          bool
	}{
		{name: "simple default", difficulty: "simple", want: "low", ok: true},
		{name: "simple never xhigh", difficulty: "simple", efforts: []string{"xhigh"}, ok: false},
		{name: "standard medium", difficulty: "standard", want: "medium", ok: true},
		{name: "complex high", difficulty: "complex", want: "high", ok: true},
		{name: "complex xhigh only", difficulty: "complex", efforts: []string{"xhigh"}, want: "xhigh", ok: true},
		{name: "maximum medium", difficulty: "complex", cap: "medium", want: "medium", ok: true},
		{name: "weekly conservation", difficulty: "complex", weekly: true, want: "medium", ok: true},
		{name: "weekly xhigh unavailable", difficulty: "complex", weekly: true, efforts: []string{"xhigh"}, ok: false},
		{name: "owner effort preserved", difficulty: "simple", lock: "xhigh", want: "xhigh", ok: true},
		{name: "owner exceeds cap", difficulty: "complex", cap: "medium", lock: "xhigh", want: "xhigh", ok: false},
		{name: "future owner tier", difficulty: "complex", lock: "Future-Tier.v2", want: "Future-Tier.v2", ok: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := profileCandidate()
			c.Profile.MaxEffort = tc.cap
			c.Effort = tc.lock
			if tc.weekly {
				c.Quota.Windows = []RouteQuotaWindow{quotaWindow("weekly", .2, 5000)}
			}
			effort, ok := routeEffort(storage.Agent{}, RouteCatalog{Efforts: tc.efforts}, c, RouteRequest{Difficulty: tc.difficulty, Effort: tc.lock})
			if ok != tc.ok || (ok && effort != tc.want) {
				t.Fatalf("effort=%q ok=%t", effort, ok)
			}
		})
	}
}

func TestReportedWindowDurationControlsPacing(t *testing.T) {
	for _, tc := range []struct {
		name, label      string
		duration, period int64
	}{
		{"generic rolling window", "primary", 300, 300},
		{"duration overrides weekly label", "weekly", 300, 300},
		{"numeric weekly", "secondary", 10080, 10080},
		{"numeric monthly", "primary", 43200, 43200},
		{"zero falls back to label", "5-hour", 0, 300},
		{"unknown period", "primary", 0, 0},
		{"seven day label", "7-day", 0, 10080},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := quotaWindow(tc.label, .7, 100)
			w.WindowDurationMinutes = &tc.duration
			if got := windowPeriod(w); got != tc.period {
				t.Fatalf("period=%d want %d", got, tc.period)
			}
		})
	}
	duration := int64(300)
	short := quotaWindow("primary", .7, 200)
	short.WindowDurationMinutes = &duration
	c := profileCandidate(short)
	scoreRoute(&c, RouteRequest{})
	if !strings.Contains(strings.Join(c.Reasons, " "), "Short-term limit") {
		t.Fatal(c)
	}
	duration = 10080
	weekly := quotaWindow("secondary", .2, 5000)
	weekly.WindowDurationMinutes = &duration
	c = profileCandidate(weekly)
	if !weeklyConservation(c.Profile, c.Quota) {
		t.Fatal("reported weekly duration was ignored")
	}
	c.Profile.PacingMode = "weekly_only"
	c.Quota.Windows = append(c.Quota.Windows, quotaWindow("another", .5, 5000))
	if !weeklyConservation(c.Profile, c.Quota) {
		t.Fatal("explicit weekly-only mode ignored multiple weekly windows")
	}
	duration = 43200
	monthly := quotaWindow("primary", .5, 2880)
	monthly.WindowDurationMinutes = &duration
	c = profileCandidate(monthly)
	scoreRoute(&c, RouteRequest{})
	if !strings.Contains(strings.Join(c.Reasons, " "), "resets within 48 hours") {
		t.Fatal(c)
	}
}

func TestHumanReadableRouteReasons(t *testing.T) {
	rem80 := 0.80
	rem35 := 0.35
	if got := quotaRouteReason(RouteQuota{State: "fresh", RemainingRatio: &rem80}); got != "80% quota remaining on tightest limit" {
		t.Fatalf("fresh quota reason = %q", got)
	}
	if got := quotaRouteReason(RouteQuota{State: "fresh", Source: "cli", RemainingRatio: &rem80}); got != "80% CLI quota remaining on tightest limit" {
		t.Fatalf("fresh CLI quota reason = %q", got)
	}
	if got := quotaRouteReason(RouteQuota{State: "stale", RemainingRatio: &rem35}); got != "Last checked quota had 35% remaining (may be outdated)" {
		t.Fatalf("stale quota reason = %q", got)
	}
	if got := quotaRouteReason(RouteQuota{State: "stale", Source: "cli", RemainingRatio: &rem35}); got != "Last checked CLI quota had 35% remaining (may be outdated)" {
		t.Fatalf("stale CLI quota reason = %q", got)
	}
	if got := quotaRouteReason(RouteQuota{State: "unknown"}); got != "Remaining quota is unknown (not treated as unlimited)" {
		t.Fatalf("unknown quota reason = %q", got)
	}

	for _, tc := range []struct {
		agent, account int
		want           string
	}{
		{0, 0, "Idle right now (no active sessions)"},
		{1, 1, "1 active session on this agent"},
		{3, 3, "3 active sessions on this agent"},
		{0, 1, "Idle on this agent (1 active session on shared account)"},
		{0, 2, "Idle on this agent (2 active sessions on shared account)"},
		{1, 3, "1 active session on this agent (3 across shared account)"},
		{2, 4, "2 active sessions on this agent (4 across shared account)"},
	} {
		if got := activeSessionsRouteReason(tc.agent, tc.account); got != tc.want {
			t.Fatalf("activeSessionsRouteReason(%d, %d) = %q, want %q", tc.agent, tc.account, got, tc.want)
		}
	}

	if got := deadlineRouteReason("2027-01-02T05:00:00Z", 15); got != "Can finish the estimated 15-minute task before the 2027-01-02T05:00:00Z deadline" {
		t.Fatalf("deadline with estimate = %q", got)
	}
	if got := deadlineRouteReason("2027-01-02T05:00:00Z", 0); got != "Available before the 2027-01-02T05:00:00Z deadline" {
		t.Fatalf("deadline without estimate = %q", got)
	}

	if got := poolWeightRouteReason(1); got != "Standard capacity pool (1x weight)" {
		t.Fatalf("weight 1 = %q", got)
	}
	if got := poolWeightRouteReason(4); got != "Higher capacity pool (4x weight)" {
		t.Fatalf("weight 4 = %q", got)
	}
	if got := poolWeightRouteReason(1.5); got != "Higher capacity pool (1.5x weight)" {
		t.Fatalf("weight 1.5 = %q", got)
	}
	if got := poolWeightRouteReason(0.5); got != "Lower capacity pool (0.5x weight)" {
		t.Fatalf("weight 0.5 = %q", got)
	}

	c := profileCandidate(quotaWindow("5h", .7, 100), quotaWindow("weekly", .5, 2000))
	c.Profile.PoolWeight = 2.5
	c.Profile.Specialties = []string{"go", "review"}
	c.Effort = "high"
	scoreRoute(&c, RouteRequest{Difficulty: "complex", Tags: []string{"go", "review"}})
	joined := strings.Join(c.Reasons, "\n")
	for _, want := range []string{
		"Higher capacity pool (2.5x weight)",
		"Short-term limit has spare room or resets soon, and longer limits are healthy",
		"Weekly or monthly quota resets within 48 hours, so unused capacity is prioritized",
		"Matches 2 requested specialties: go, review",
		"Selected high reasoning effort for complex work",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("missing %q in reasons %q", want, c.Reasons)
		}
	}

	locked := profileCandidate(quotaWindow("weekly", .2, 5000))
	locked.Effort = "xhigh"
	scoreRoute(&locked, RouteRequest{Difficulty: "standard", Effort: "xhigh"})
	joinedLocked := strings.Join(locked.Reasons, "\n")
	for _, want := range []string{
		"Standard capacity pool (1x weight)",
		"Conserving weekly quota (under 25% left with more than 48 hours until reset)",
		"Using requested xhigh reasoning effort",
	} {
		if !strings.Contains(joinedLocked, want) {
			t.Fatalf("missing %q in locked reasons %q", want, locked.Reasons)
		}
	}
}
