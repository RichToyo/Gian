package schedule

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	cronSearchHorizonYears = 10 // >= 8 years to cover century leap-year gaps (e.g. 2096 -> 2104) (P2-5)
	cronPaceGuardCount     = 32 // Check next 32 occurrences for >= 5 minute spacing (P1-14)
	maxCronStep            = 1000
)

var (
	reCronFieldAtom = regexp.MustCompile(`^(\*|[0-9]{1,2}(?:-[0-9]{1,2})?)(?:/([0-9]{1,9}))?$`)
	reRFC3339Strict = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$`)
)

// CronExpr is a compiled strict 5-field Vixie POSIX cron expression:
// minute (0-59), hour (0-23), day-of-month (1-31), month (1-12), day-of-week (0-7, Sun=0/7).
// Names, nicknames, and L/W/#/? modifiers are rejected matching TS trigger.ts (P2-5).
type CronExpr struct {
	raw     string
	minutes [60]bool
	hours   [24]bool
	doms    [32]bool // 1..31
	months  [13]bool // 1..12
	dows    [7]bool  // 0..6 (Sunday=0)
	domWild bool     // true when DOM field starts with "*" (including "*/N") (P2-5)
	dowWild bool     // true when DOW field starts with "*" (including "*/N") (P2-5)
}

// ParseCron parses a strict 5-field numeric Vixie cron expression (P1-18, P2-5).
func ParseCron(expr string) (*CronExpr, error) {
	trimmed := strings.TrimSpace(expr)
	fields := strings.Fields(trimmed)
	if len(fields) != 5 {
		return nil, fmt.Errorf("%w: cron expression must have exactly 5 fields, got %d", ErrInvalidArgument, len(fields))
	}
	// Reject named weekdays/months, nicknames, and L/W/#/? modifiers matching TS trigger.ts (P2-5).
	for _, r := range trimmed {
		if (r >= 'A' && r <= 'Z') || (r >= 'a' && r <= 'z') || r == '?' || r == '#' || r == '@' {
			return nil, fmt.Errorf("%w: cron names, nicknames, and L/W/#/? modifiers are not supported", ErrInvalidArgument)
		}
	}

	c := &CronExpr{
		raw:     trimmed,
		domWild: isWildcardField(fields[2]),
		dowWild: isWildcardField(fields[4]),
	}

	mins, err := parseCronField(fields[0], 0, 59, false)
	if err != nil {
		return nil, fmt.Errorf("%w: invalid minute field %q: %v", ErrInvalidArgument, fields[0], err)
	}
	for _, v := range mins {
		c.minutes[v] = true
	}

	hrs, err := parseCronField(fields[1], 0, 23, false)
	if err != nil {
		return nil, fmt.Errorf("%w: invalid hour field %q: %v", ErrInvalidArgument, fields[1], err)
	}
	for _, v := range hrs {
		c.hours[v] = true
	}

	doms, err := parseCronField(fields[2], 1, 31, false)
	if err != nil {
		return nil, fmt.Errorf("%w: invalid day-of-month field %q: %v", ErrInvalidArgument, fields[2], err)
	}
	for _, v := range doms {
		c.doms[v] = true
	}

	months, err := parseCronField(fields[3], 1, 12, false)
	if err != nil {
		return nil, fmt.Errorf("%w: invalid month field %q: %v", ErrInvalidArgument, fields[3], err)
	}
	for _, v := range months {
		c.months[v] = true
	}

	dows, err := parseCronField(fields[4], 0, 7, true)
	if err != nil {
		return nil, fmt.Errorf("%w: invalid day-of-week field %q: %v", ErrInvalidArgument, fields[4], err)
	}
	for _, v := range dows {
		if v == 7 {
			v = 0
		}
		c.dows[v] = true
	}

	return c, nil
}

// isWildcardField implements Vixie cron day semantics: `*` and `*/step` are both
// wildcard-based and intersect with the other day field rather than unioning (P2-5).
func isWildcardField(field string) bool {
	return field == "*" || strings.HasPrefix(field, "*/")
}

func parseCronField(field string, minVal, maxVal int, allowSevenAsZero bool) ([]int, error) {
	if field == "" {
		return nil, fmt.Errorf("empty field")
	}
	var out []int
	parts := strings.Split(field, ",")
	for _, part := range parts {
		m := reCronFieldAtom.FindStringSubmatch(part)
		if m == nil {
			return nil, fmt.Errorf("malformed cron element %q", part)
		}
		rangePart := m[1]
		stepStr := m[2]

		step := 1
		hasStep := stepStr != ""
		if hasStep {
			parsedStep, err := strconv.Atoi(stepStr)
			if err != nil || parsedStep <= 0 || parsedStep > maxCronStep {
				return nil, fmt.Errorf("step must be in range 1..%d: %q", maxCronStep, stepStr)
			}
			step = parsedStep
		}

		var start, end int
		if rangePart == "*" {
			start = minVal
			end = maxVal
			if allowSevenAsZero && end == 7 {
				end = 6
			}
		} else if strings.Contains(rangePart, "-") {
			bounds := strings.Split(rangePart, "-")
			if len(bounds) != 2 {
				return nil, fmt.Errorf("malformed range %q", rangePart)
			}
			var err error
			start, err = parseCronInt(bounds[0], minVal, maxVal)
			if err != nil {
				return nil, err
			}
			end, err = parseCronInt(bounds[1], minVal, maxVal)
			if err != nil {
				return nil, err
			}
			if start > end {
				return nil, fmt.Errorf("range start %d > end %d", start, end)
			}
		} else {
			v, err := parseCronInt(rangePart, minVal, maxVal)
			if err != nil {
				return nil, err
			}
			start = v
			if hasStep {
				end = maxVal
				if allowSevenAsZero && end == 7 {
					end = 6
				}
			} else {
				end = v
			}
		}

		// Guaranteed monotonic bounded iteration (step in 1..maxCronStep, end <= 59) (P1-18).
		for v := start; v <= end; v += step {
			out = append(out, v)
		}
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("field matched no values")
	}
	return out, nil
}

func parseCronInt(atom string, minVal, maxVal int) (int, error) {
	v, err := strconv.Atoi(atom)
	if err != nil {
		return 0, fmt.Errorf("invalid value %q", atom)
	}
	if v < minVal || v > maxVal {
		return 0, fmt.Errorf("value %d out of range [%d..%d]", v, minVal, maxVal)
	}
	return v, nil
}

func (c *CronExpr) matchDay(t time.Time) bool {
	domMatch := c.doms[t.Day()]
	dowMatch := c.dows[int(t.Weekday())]
	// Vixie cron semantics (P2-5):
	// When either DOM or DOW is wildcard-based (* or */N), BOTH must match (AND).
	// Only when BOTH DOM and DOW are explicitly restricted (neither starts with *), EITHER suffices (OR).
	if c.domWild || c.dowWild {
		return domMatch && dowMatch
	}
	return domMatch || dowMatch
}

func (c *CronExpr) matches(t time.Time) bool {
	return c.months[t.Month()] && c.matchDay(t) && c.hours[t.Hour()] && c.minutes[t.Minute()]
}

// Next returns the next instant strictly after `after` in `loc` matching the cron schedule.
func (c *CronExpr) Next(after time.Time, loc *time.Location) (time.Time, error) {
	if loc == nil {
		loc = time.UTC
	}
	t := after.In(loc).Truncate(time.Minute).Add(time.Minute)
	limit := t.AddDate(cronSearchHorizonYears, 0, 0)

	for !t.After(limit) {
		start, end := t.ZoneBounds()
		if !start.IsZero() {
			_, oldOffset := start.Add(-time.Nanosecond).Zone()
			_, offset := t.Zone()
			shift := time.Duration(offset-oldOffset) * time.Second
			switch {
			case shift < 0 && t.Before(start.Add(-shift)):
				// Only the first copy of a repeated wall minute fires.
				t = start.Add(-shift)
				continue
			case shift > 0 && t.Before(start.Add(shift)):
				// A missing wall minute shifts forward by the gap. Match both
				// clocks at this instant, coalescing any collision into one run.
				missing := t.UTC().Add(time.Duration(oldOffset) * time.Second)
				if c.matches(t) || c.matches(missing) {
					return t, nil
				}
				t = t.Add(time.Minute)
				continue
			}
		}

		// Skip unmatched wall time only as far as the next offset change.
		// Transitions need not be on the hour (e.g. Chatham at 02:45).
		var step time.Duration
		switch {
		case !c.months[t.Month()] || !c.matchDay(t):
			step = time.Duration(24-t.Hour())*time.Hour - time.Duration(t.Minute())*time.Minute
		case !c.hours[t.Hour()]:
			step = time.Hour - time.Duration(t.Minute())*time.Minute
		case !c.minutes[t.Minute()]:
			step = time.Minute
		default:
			return t, nil
		}
		if end.After(t) && end.Before(t.Add(step)) {
			t = end
		} else {
			t = t.Add(step)
		}
	}
	return time.Time{}, fmt.Errorf("%w: no matching fire time within %d years for %q", ErrInvalidArgument, cronSearchHorizonYears, c.raw)
}

// LoadTimezone validates and loads an IANA timezone name.
func LoadTimezone(tz string) (*time.Location, string, error) {
	tz = strings.TrimSpace(tz)
	if tz == "" || len(tz) > 64 {
		return nil, "", fmt.Errorf("%w: timezone must be a non-empty IANA name", ErrInvalidArgument)
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return nil, "", fmt.Errorf("%w: invalid timezone %q: %v", ErrInvalidArgument, tz, err)
	}
	return loc, tz, nil
}

func parseStrictRFC3339(s string) (time.Time, error) {
	trimmed := strings.TrimSpace(s)
	if !reRFC3339Strict.MatchString(trimmed) {
		return time.Time{}, fmt.Errorf("must be RFC 3339 instant with Z or explicit offset")
	}
	t, err := time.Parse(time.RFC3339Nano, trimmed)
	if err != nil {
		return time.Time{}, err
	}
	return t.UTC(), nil
}

// ValidateTrigger validates a canonical ScheduleTrigger and enforces the 5-minute
// minimum pace guard for both interval and cron triggers (P1-14).
func ValidateTrigger(tr ScheduleTrigger, tz string, now time.Time) (ScheduleTrigger, error) {
	loc, _, err := LoadTimezone(tz)
	if err != nil {
		return ScheduleTrigger{}, err
	}
	tr.Kind = strings.TrimSpace(tr.Kind)
	switch tr.Kind {
	case TriggerKindCron:
		if tr.At != "" || tr.EveryMs != 0 || tr.AnchorAt != "" {
			return ScheduleTrigger{}, fmt.Errorf("%w: cron trigger accepts only kind and expression", ErrInvalidArgument)
		}
		expr, err := ParseCron(tr.Expression)
		if err != nil {
			return ScheduleTrigger{}, err
		}
		// 32-occurrence 5-minute pace guard matching TS trigger.ts (P1-14).
		if err := assertCronPace(expr, loc, now); err != nil {
			return ScheduleTrigger{}, err
		}
		tr.Expression = strings.TrimSpace(tr.Expression)
		return tr, nil

	case TriggerKindOnce:
		if tr.Expression != "" || tr.EveryMs != 0 || tr.AnchorAt != "" {
			return ScheduleTrigger{}, fmt.Errorf("%w: once trigger accepts only kind and at", ErrInvalidArgument)
		}
		parsed, err := parseStrictRFC3339(tr.At)
		if err != nil {
			return ScheduleTrigger{}, fmt.Errorf("%w: once trigger at %v", ErrInvalidArgument, err)
		}
		tr.At = parsed.UTC().Format(time.RFC3339Nano)
		return tr, nil

	case TriggerKindInterval:
		if tr.Expression != "" || tr.At != "" {
			return ScheduleTrigger{}, fmt.Errorf("%w: interval trigger accepts only kind, every_ms, and anchor_at", ErrInvalidArgument)
		}
		if tr.EveryMs < MinIntervalMs || tr.EveryMs > MaxIntervalMs {
			return ScheduleTrigger{}, fmt.Errorf("%w: interval every_ms must be %d..%d (>= 5 minutes)", ErrIntervalTooFrequent, MinIntervalMs, MaxIntervalMs)
		}
		anchor, err := parseStrictRFC3339(tr.AnchorAt)
		if err != nil {
			return ScheduleTrigger{}, fmt.Errorf("%w: interval trigger requires valid RFC3339 anchor_at: %v", ErrInvalidArgument, err)
		}
		tr.AnchorAt = anchor.UTC().Format(time.RFC3339Nano)
		return tr, nil

	default:
		return ScheduleTrigger{}, fmt.Errorf("%w: unsupported trigger kind %q", ErrInvalidArgument, tr.Kind)
	}
}

func assertCronPace(expr *CronExpr, loc *time.Location, now time.Time) error {
	cursor := now.UTC()
	var prev time.Time
	for i := 0; i < cronPaceGuardCount+1; i++ {
		next, err := expr.Next(cursor, loc)
		if err != nil {
			// Rare cron (e.g. Feb 29) that runs out of occurrences within horizon is not too frequent.
			return nil
		}
		if !prev.IsZero() && next.Sub(prev) < time.Duration(MinIntervalMs)*time.Millisecond {
			return fmt.Errorf("%w: cron produces occurrences less than 5 minutes apart", ErrIntervalTooFrequent)
		}
		prev = next
		cursor = next
	}
	return nil
}

// NextFire computes the next scheduled run time strictly after `after`.
// Returns ok=false if no future run exists.
func NextFire(tr ScheduleTrigger, tz string, after time.Time) (time.Time, bool, error) {
	norm, err := ValidateTrigger(tr, tz, after)
	if err != nil {
		return time.Time{}, false, err
	}
	loc, _, err := LoadTimezone(tz)
	if err != nil {
		return time.Time{}, false, err
	}

	switch norm.Kind {
	case TriggerKindCron:
		expr, err := ParseCron(norm.Expression)
		if err != nil {
			return time.Time{}, false, err
		}
		next, err := expr.Next(after, loc)
		if err != nil {
			return time.Time{}, false, err
		}
		return next.UTC(), true, nil

	case TriggerKindOnce:
		runAt, _ := time.Parse(time.RFC3339Nano, norm.At)
		if !runAt.After(after) {
			return time.Time{}, false, nil
		}
		return runAt.UTC(), true, nil

	case TriggerKindInterval:
		step := time.Duration(norm.EveryMs) * time.Millisecond
		anchor, _ := time.Parse(time.RFC3339Nano, norm.AnchorAt)
		if anchor.After(after) {
			return anchor.UTC(), true, nil
		}
		// Reduce in milliseconds before converting to a duration: the full
		// distance to an old anchor can exceed time.Duration's range.
		remainder := (after.UnixMilli() - anchor.UnixMilli()) % norm.EveryMs
		candidate := time.UnixMilli(after.UnixMilli() - remainder).Add(time.Duration(anchor.Nanosecond()) % time.Millisecond)
		if !candidate.After(after) {
			candidate = candidate.Add(step)
		}
		return candidate.UTC(), true, nil

	default:
		return time.Time{}, false, fmt.Errorf("%w: unsupported trigger kind %q", ErrInvalidArgument, norm.Kind)
	}
}
