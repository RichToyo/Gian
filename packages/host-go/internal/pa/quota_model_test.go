package pa_test

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
)

// window is a quota window as the proxies report it.
func window(id, label string, used float64) pa.RouteQuotaWindow {
	return pa.RouteQuotaWindow{ID: id, Label: label, UsedRatio: &used}
}

// quotaOf adds up windows as the Host's route advisor does.
func quotaOf(windows ...pa.RouteQuotaWindow) pa.RouteQuota {
	q := pa.RouteQuota{State: "unknown", Windows: windows}
	for _, w := range windows {
		if left := 1 - *w.UsedRatio; q.RemainingRatio == nil || left < *q.RemainingRatio {
			q.State, q.RemainingRatio = "fresh", &left
		}
	}
	return q
}

func TestOnlyWindowsOfTheAskedModelDecide(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)
	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{Name: "Routes", AgentID: "agent-claude", WorkspaceID: "ws-1"})
	if err != nil {
		t.Fatal(err)
	}
	fiveHours, weekly := window("five_hour", "5h", .2), window("seven_day", "Weekly", .4)
	opusGone, fableGone := window("seven_day_opus", "Weekly Opus", 1), window("model:0", "Weekly Fable 5", 1)
	gemini, others := window("9a", "Gemini Models · Weekly Limit", 1), window("9b", "Claude and GPT models · Weekly Limit", .1)
	for name, tc := range map[string]struct {
		model   string
		windows []pa.RouteQuotaWindow
		left    float64 // 0: not chosen, -1: chosen with an unknown quota
	}{
		"another model's window is used up":           {"claude-sonnet-5-6", []pa.RouteQuotaWindow{fiveHours, weekly, opusGone, fableGone}, .6},
		"the same for a short model name":             {"sonnet", []pa.RouteQuotaWindow{fiveHours, weekly, opusGone}, .6},
		"the asked model's own window is used up":     {"claude-opus-5-6[1m]", []pa.RouteQuotaWindow{fiveHours, weekly, opusGone}, 0},
		"the own window of a model without a line ID": {"claude-fable-5-2", []pa.RouteQuotaWindow{fiveHours, weekly, fableGone}, 0},
		"the window of all models is used up":         {"claude-sonnet-5-6", []pa.RouteQuotaWindow{fiveHours, window("seven_day", "Weekly", 1), opusGone}, 0},
		"a model that could be any":                   {"default", []pa.RouteQuotaWindow{fiveHours, weekly, opusGone}, 0},
		"a mix of two models":                         {"opusplan", []pa.RouteQuotaWindow{fiveHours, window("seven_day_sonnet", "Weekly Sonnet", 1)}, 0},
		"a window nobody can tell apart":              {"claude-sonnet-5-6", []pa.RouteQuotaWindow{fiveHours, window("model:0", "Weekly Something new", 1)}, 0},
		"a window of a product of the same maker":     {"sonnet", []pa.RouteQuotaWindow{fiveHours, window("model:0", "Weekly Claude Design", 1)}, 0},
		"a second limit without a model's name":       {"gpt-5.9-codex", []pa.RouteQuotaWindow{window("codex:primary", "5h", .1), window("codex_other:primary", "5h", 1)}, 0},
		"another maker's group is used up":            {"claude-sonnet-5-6", []pa.RouteQuotaWindow{gemini, others}, .9},
		"the asked maker's group is used up":          {"gemini-4-pro", []pa.RouteQuotaWindow{gemini, others}, 0},
		"paid extra usage is used up":                 {"claude-sonnet-5-6", []pa.RouteQuotaWindow{fiveHours, window("extra_usage", "Extra usage", 1)}, .8},
		"paid extra usage doesn't replace a window":   {"claude-sonnet-5-6", []pa.RouteQuotaWindow{window("five_hour", "5h", 1), window("extra_usage", "Extra usage", 0)}, 0},
		"only paid extra usage is known":              {"claude-sonnet-5-6", []pa.RouteQuotaWindow{window("extra_usage", "Extra usage", .1)}, -1},
		"only another model's window is known":        {"claude-sonnet-5-6", []pa.RouteQuotaWindow{window("seven_day_opus", "Weekly Opus", .1)}, -1},
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := db.Writer().ExecContext(ctx, `UPDATE agents SET config_json = json_object('models', json_array(?)) WHERE id = 'agent-claude'`, tc.model); err != nil {
				t.Fatal(err)
			}
			engine.SetRouteAdvisor(p1RouteAdvisor{quota: map[string]pa.RouteQuota{"agent-claude": quotaOf(tc.windows...)}})
			routes, err := engine.SelectRoutes(ctx, bot.ID, pa.RouteRequest{Difficulty: "standard", AgentID: "agent-claude"})
			switch {
			case tc.left == 0:
				if !errors.Is(err, pa.ErrAgentNotReady) {
					t.Fatalf("chosen: %+v, %v", routes, err)
				}
				return
			case err != nil || len(routes) != 1 || routes[0].Model != tc.model:
				t.Fatalf("routes %+v, %v", routes, err)
			}
			q := routes[0].Quota
			if tc.left < 0 {
				if q.State != "unknown" || routes[0].QuotaStatus != "unknown" || q.RemainingRatio != nil || !strings.Contains(strings.Join(routes[0].Reasons, " "), "not treated as unlimited") {
					t.Fatalf("quota %+v, reasons %q", q, routes[0].Reasons)
				}
			} else if q.State != "fresh" || q.RemainingRatio == nil || *q.RemainingRatio < tc.left-1e-9 || *q.RemainingRatio > tc.left+1e-9 {
				t.Fatalf("quota %+v", q)
			}
		})
	}
}

// Another model's window and paid extra usage don't move an agent up or down either.
func TestOtherModelsWindowsDontRankAgents(t *testing.T) {
	ctx := context.Background()
	engine, db, _, _ := setupPATestEnv(t)
	bot, err := engine.CreateBot(ctx, pa.CreateBotRequest{Name: "Routes", AgentID: "agent-claude", WorkspaceID: "ws-1"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Writer().ExecContext(ctx, `UPDATE agents SET config_json = json_object('models', json_array('claude-sonnet-5-6')) WHERE id = 'agent-claude'`); err != nil {
		t.Fatal(err)
	}
	for first, windows := range map[string][]pa.RouteQuotaWindow{
		"agent-claude": {window("seven_day", "Weekly", .2), window("seven_day_opus", "Weekly Opus", .95)},
		"agent-codex":  {window("extra_usage", "Extra usage", 0)}, // no subscription window is known
	} {
		engine.SetRouteAdvisor(p1RouteAdvisor{quota: map[string]pa.RouteQuota{
			"agent-claude": quotaOf(windows...), "agent-codex": quotaOf(window("codex:primary", "Weekly", .5)),
		}})
		routes, err := engine.SelectRoutes(ctx, bot.ID, pa.RouteRequest{Difficulty: "standard"})
		if err != nil || len(routes) != 2 || routes[0].AgentID != first {
			t.Fatalf("want %s first: %+v, %v", first, routes, err)
		}
	}
}
