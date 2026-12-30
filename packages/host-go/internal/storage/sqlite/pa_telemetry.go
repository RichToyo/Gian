package sqlite

import (
	"context"
	"time"
)

const (
	PASuccess          = "success"
	PASchemaFailure    = "schema_failure"
	PAPermissionDenied = "permission_denied"
	PAExecutionError   = "execution_error"
)

// PAToolCall deliberately has no fields for arguments, results, keys or error text.
type PAToolCall struct {
	Tool, Method, TurnKey, Outcome string
	AutoIdempotency                bool
	LatencyMS                      int64
	StartedAt                      time.Time
}

func (db *DB) RecordPAToolCall(ctx context.Context, c PAToolCall) error {
	_, err := db.Writer().ExecContext(ctx, `
		INSERT INTO pa_tool_calls (tool, method, turn_key, outcome, auto_idempotency, latency_ms, started_at_ns)
		VALUES (?, ?, ?, ?, ?, ?, ?)
	`, c.Tool, c.Method, c.TurnKey, c.Outcome, c.AutoIdempotency, c.LatencyMS, c.StartedAt.UnixNano())
	return err
}

type PAToolStats struct {
	TotalCalls            int     `json:"total_calls"`
	SuccessCount          int     `json:"success_count"`
	FirstCallCount        int     `json:"first_call_count"`
	FirstCallSuccessCount int     `json:"first_call_success_count"`
	FirstCallSuccessRate  float64 `json:"first_call_success_rate"`
	SchemaFailureCount    int     `json:"schema_failure_count"`
	SchemaFailureRate     float64 `json:"schema_failure_rate"`
	PermissionDeniedCount int     `json:"permission_denied_count"`
	ExecutionErrorCount   int     `json:"execution_error_count"`
	AutoIdempotencyCount  int     `json:"auto_idempotency_count"`
	AutoIdempotencyRate   float64 `json:"auto_idempotency_rate"`
	AvgLatencyMS          float64 `json:"avg_latency_ms"`
	P50LatencyMS          int64   `json:"p50_latency_ms"`
	P95LatencyMS          int64   `json:"p95_latency_ms"`
}

type PATelemetry struct {
	Days int       `json:"days"`
	From time.Time `json:"from"`
	To   time.Time `json:"to"`
	PAToolStats
	PerTool map[string]PAToolStats `json:"per_tool"`
}

type toolSamples struct {
	PAToolStats
	latencies []int64
}

func (s *toolSamples) add(outcome string, first, auto bool, ms int64) {
	s.TotalCalls++
	if first {
		s.FirstCallCount++
	}
	if auto {
		s.AutoIdempotencyCount++
	}
	switch outcome {
	case PASuccess:
		s.SuccessCount++
		if first {
			s.FirstCallSuccessCount++
		}
	case PASchemaFailure:
		s.SchemaFailureCount++
	case PAPermissionDenied:
		s.PermissionDeniedCount++
	case PAExecutionError:
		s.ExecutionErrorCount++
	}
	s.AvgLatencyMS += float64(ms)
	s.latencies = append(s.latencies, ms)
}

func (s *toolSamples) stats() PAToolStats {
	out := s.PAToolStats
	if out.TotalCalls > 0 {
		n := float64(out.TotalCalls)
		out.SchemaFailureRate = float64(out.SchemaFailureCount) / n
		out.AutoIdempotencyRate = float64(out.AutoIdempotencyCount) / n
		out.AvgLatencyMS /= n
		// The query streams all samples in latency order. Use nearest ranks.
		out.P50LatencyMS = s.latencies[(out.TotalCalls-1)/2]
		out.P95LatencyMS = s.latencies[(95*out.TotalCalls-1)/100]
	}
	if out.FirstCallCount > 0 {
		out.FirstCallSuccessRate = float64(out.FirstCallSuccessCount) / float64(out.FirstCallCount)
	}
	return out
}

// PAToolTelemetry counts the first invocation of each tool per turn, even
// when concurrent calls finish out of order or the turn spans the window.
// Calls without a known turn stand alone. Rates are fractions in [0,1].
func (db *DB) PAToolTelemetry(ctx context.Context, now time.Time, days int) (PATelemetry, error) {
	out := PATelemetry{Days: days, From: now.UTC().AddDate(0, 0, -days), To: now.UTC(), PerTool: make(map[string]PAToolStats)}
	rows, err := db.Reader().QueryContext(ctx, `
		SELECT tool, outcome, auto_idempotency, latency_ms,
			turn_key = '' OR id = (SELECT p.id FROM pa_tool_calls p
				WHERE p.turn_key = c.turn_key AND p.tool = c.tool ORDER BY p.started_at_ns, p.id LIMIT 1)
		FROM pa_tool_calls c WHERE started_at_ns BETWEEN ? AND ? ORDER BY latency_ms
	`,
		out.From.UnixNano(), out.To.UnixNano())
	if err != nil {
		return out, err
	}
	defer rows.Close()
	var all toolSamples
	groups := make(map[string]*toolSamples)
	for rows.Next() {
		var tool, outcome string
		var auto, first bool
		var ms int64
		if err := rows.Scan(&tool, &outcome, &auto, &ms, &first); err != nil {
			return out, err
		}
		if groups[tool] == nil {
			groups[tool] = &toolSamples{}
		}
		groups[tool].add(outcome, first, auto, ms)
		all.add(outcome, first, auto, ms)
	}
	if err := rows.Err(); err != nil {
		return out, err
	}
	out.PAToolStats = all.stats()
	for tool, g := range groups {
		out.PerTool[tool] = g.stats()
	}
	return out, nil
}
