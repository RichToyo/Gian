package pa

import (
	"slices"
	"strings"
	"unicode"
)

// extraUsageWindow is Claude's allowance for paid use beyond the subscription.
const extraUsageWindow = "extra_usage"

// Names a quota window and a model can have in common. A name that is missing
// here only means that its window counts for every model.
var (
	quotaModelMakers = []string{"claude", "gemini", "gpt"}
	quotaModelLines  = []string{"fable", "opus", "sonnet", "haiku"} // Claude's
)

// forModel leaves out the windows that say nothing about a turn with this
// model: those of other models, and paid extra usage, which must neither stop
// an agent nor speak for one. What is left decides as before. If nothing is
// left, the quota is unknown.
func (q RouteQuota) forModel(model string) RouteQuota {
	windows := make([]RouteQuotaWindow, 0, len(q.Windows))
	for _, w := range q.Windows {
		if w.ID != extraUsageWindow && !isOtherModelsWindow(w.Label, model) {
			windows = append(windows, w)
		}
	}
	if len(windows) == len(q.Windows) {
		return q
	}
	q.Windows, q.RemainingRatio, q.ResetAt = windows, nil, nil
	for _, w := range windows {
		if w.UsedRatio == nil {
			continue
		}
		if left := max(0, min(1, 1-*w.UsedRatio)); q.RemainingRatio == nil || left < *q.RemainingRatio {
			q.RemainingRatio, q.ResetAt = &left, w.ResetAt
		}
	}
	if q.RemainingRatio == nil {
		q.State = "unknown"
	}
	return q
}

// isOtherModelsWindow reports whether a window's label ("Weekly Opus", "Claude
// and GPT models · Weekly Limit") names models, and all of them are others than
// this one. A label or a model without a known name ("5h", "default") proves
// nothing.
func isOtherModelsWindow(label, model string) bool {
	labelMakers, labelLines := quotaModelNames(label)
	makers, lines := quotaModelNames(model)
	return areOthers(labelLines, lines) || areOthers(labelMakers, makers)
}

func areOthers(named, asked []string) bool {
	return len(named) > 0 && len(asked) > 0 && !slices.ContainsFunc(named, func(n string) bool { return slices.Contains(asked, n) })
}

func quotaModelNames(text string) (makers, lines []string) {
	for _, word := range strings.FieldsFunc(strings.ToLower(text), func(r rune) bool { return !unicode.IsLetter(r) }) {
		switch {
		case slices.Contains(quotaModelMakers, word):
			makers = append(makers, word)
		case slices.Contains(quotaModelLines, word):
			lines = append(lines, word)
		}
	}
	return makers, lines
}
