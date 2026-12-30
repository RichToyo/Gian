-- Only host-defined names, a one-way turn identifier, and counters. No payloads.
CREATE TABLE pa_tool_calls (
    id INTEGER PRIMARY KEY,
    tool TEXT NOT NULL,
    method TEXT NOT NULL,
    turn_key TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('success','schema_failure','permission_denied','execution_error')),
    auto_idempotency INTEGER NOT NULL CHECK (auto_idempotency IN (0, 1)),
    latency_ms INTEGER NOT NULL CHECK (latency_ms >= 0),
    started_at_ns INTEGER NOT NULL
);
CREATE INDEX pa_tool_calls_time ON pa_tool_calls(started_at_ns);
CREATE INDEX pa_tool_calls_first ON pa_tool_calls(turn_key, tool, started_at_ns);
