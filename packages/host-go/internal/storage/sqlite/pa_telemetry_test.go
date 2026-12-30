package sqlite

import (
	"context"
	"path/filepath"
	"testing"
	"time"
)

func TestPATelemetryMigrationPersistenceAndRates(t *testing.T) {
	ctx := context.Background()
	opts := Options{Path: filepath.Join(t.TempDir(), "host.db")}
	open := func() *DB {
		db, err := Open(ctx, opts)
		if err != nil {
			t.Fatal(err)
		}
		return db
	}
	db := open()
	// Simulate the previous release and let the normal startup migrator run.
	if _, err := db.Writer().ExecContext(ctx, `DROP TABLE pa_tool_calls;
 DELETE FROM host_schema_migrations WHERE filename='0016_pa_tool_calls.sql'`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	db = open()
	now := time.Now().UTC()
	empty, err := db.PAToolTelemetry(ctx, now, 7)
	if err != nil || empty.TotalCalls != 0 || empty.FirstCallSuccessRate != 0 || len(empty.PerTool) != 0 {
		t.Fatalf("empty summary: %+v, %v", empty, err)
	}
	put := func(tool, turn, outcome string, auto bool, ms int64, age time.Duration) {
		if err := db.RecordPAToolCall(ctx, PAToolCall{Tool: tool, TurnKey: turn, Outcome: outcome, AutoIdempotency: auto, StartedAt: now.Add(-age), LatencyMS: ms}); err != nil {
			t.Fatal(err)
		}
	}
	// Completion order is deliberately different from invocation order.
	put("im_send", "a", PASuccess, true, 30, time.Hour)
	put("im_send", "a", PASchemaFailure, false, 10, 2*time.Hour)
	put("im_read", "a", PASuccess, false, 20, 2*time.Hour)
	put("im_send", "b", PAPermissionDenied, true, 40, 3*time.Hour)
	put("im_read", "c", PAExecutionError, false, 50, 4*time.Hour)
	put("im_read", "c", PASuccess, false, 1000, 8*24*time.Hour)
	put("im_read", "d", PASuccess, false, 2000, -time.Minute)
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	db = open()
	defer db.Close()
	s, err := db.PAToolTelemetry(ctx, now, 7)
	if err != nil {
		t.Fatal(err)
	}
	if s.TotalCalls != 5 || s.SuccessCount != 2 || s.FirstCallCount != 3 || s.FirstCallSuccessCount != 1 || s.FirstCallSuccessRate != 1.0/3 || s.AutoIdempotencyRate != 0.4 || s.SchemaFailureRate != 0.2 || s.ExecutionErrorCount != 1 || s.PermissionDeniedCount != 1 || s.AvgLatencyMS != 30 || s.P50LatencyMS != 30 || s.P95LatencyMS != 50 || !s.From.Equal(now.AddDate(0, 0, -7)) || !s.To.Equal(now) {
		t.Fatalf("window: %+v", s)
	}
	if g := s.PerTool["im_send"]; g.TotalCalls != 3 || g.FirstCallSuccessCount != 0 || g.FirstCallCount != 2 || g.P50LatencyMS != 30 || g.P95LatencyMS != 40 {
		t.Fatalf("send: %+v", g)
	}
	if g := s.PerTool["im_read"]; g.TotalCalls != 2 || g.FirstCallSuccessRate != 1 || g.P50LatencyMS != 20 {
		t.Fatalf("read: %+v", g)
	}
}
