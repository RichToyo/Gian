package main

import (
	"context"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/pa"
	"github.com/RichToyo/Gian-Dev/packages/host-go/internal/session"
)

// quotaLook is how often an assistant without quota is checked. That is only a look at the stored
// reading, and quota may come back before the announced reset.
const quotaLook = time.Minute

// The limits that count for everything an account does, and those for one kind of model. Agents
// report more than that: limits for other models, for other apps, and for extra usage.
var (
	accountLimits = []string{"five_hour", "seven_day", "limit5h", "limit7d", "monthTotal", "included"}
	modelLimits   = map[string]string{"seven_day_opus": "opus", "seven_day_sonnet": "sonnet"}
)

// outOfQuota tells whether an assistant surely has no quota left, and when it should get more, if
// that is known. A limit that may be about something else holds nothing back: the agent itself says
// what is wrong then. This is stricter than the choice of a Worker, which can take another agent.
func (f *imRequestFlow) outOfQuota(ctx context.Context, bot pa.Bot, now time.Time) (out bool, reset time.Time, err error) {
	snapshot, err := f.quota(ctx)
	if err != nil {
		return false, reset, err
	}
	i := slices.IndexFunc(snapshot.Accounts, func(a session.OfficialQuotaAccount) bool {
		return slices.Contains(a.AgentIDs, bot.AgentID)
	})
	if i < 0 {
		return false, reset, nil
	}
	model := ""
	if s, err := f.store.Sessions().Get(ctx, bot.SessionID); err == nil && s.Model != nil {
		model = *s.Model
	}
	out, reset = usedUp(snapshot.Accounts[i], model, now)
	return out, reset, nil
}

func usedUp(a session.OfficialQuotaAccount, model string, now time.Time) (out bool, reset time.Time) {
	if a.Status != "ready" && a.Status != "stale" {
		return false, reset
	}
	for _, b := range a.Balances {
		if total, err := strconv.ParseFloat(b.Total, 64); err != nil || total > 0 {
			return false, reset // the account may go on with it
		}
	}
	// Codex has a group of limits per limit ID. With more than one nobody can tell which one a
	// model uses.
	oneGroup := !slices.ContainsFunc(a.Windows, func(w session.OfficialQuotaWindow) bool { return !strings.HasPrefix(w.ID, "codex:") })
	for _, w := range a.Windows {
		if w.UsedRatio == nil || *w.UsedRatio < 1 {
			if w.ID == "extra_usage" {
				return false, time.Time{}
			}
			continue
		}
		kind, ok := modelLimits[w.ID]
		ok = ok && ofKind(model, kind)
		if !ok && !oneGroup && !slices.Contains(accountLimits, w.ID) {
			continue
		}
		switch {
		case w.ResetAt == nil && a.Freshness == "fresh":
			out = true
		case w.ResetAt == nil: // an old reading; it would hold for ever
		case *w.ResetAt > now.UnixMilli():
			out = true
			if at := time.UnixMilli(*w.ResetAt); at.After(reset) {
				reset = at
			}
		}
	}
	return out, reset
}

// ofKind is about names like "opus" and "claude-opus-4-1". A name that means a mix of models, like
// "opusplan", is of no kind.
func ofKind(model, kind string) bool {
	return slices.Contains(strings.FieldsFunc(strings.ToLower(model), func(r rune) bool { return strings.ContainsRune("-_./[] ", r) }), kind)
}
