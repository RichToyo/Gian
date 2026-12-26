-- Gian Host 0.8.4 Migration 0010: link a Worker assignment to the message that
-- started it, so the assignment ends with the turn that carried that message.
-- Rows written before this migration, or by an older Host, keep NULL.
ALTER TABLE pa_assignments ADD COLUMN delivery_id TEXT;
