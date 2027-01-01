package sqlite

import "context"

// EnsurePALifecycleSchema installs optional lifecycle storage only when the feature
// is used. Open and numbered migrations deliberately do not call this helper.
func (d *DB) EnsurePALifecycleSchema(ctx context.Context) error {
	_, err := d.Writer().ExecContext(ctx, paLifecycleDDL)
	return err
}

const paLifecycleDDL = `
CREATE TABLE IF NOT EXISTS pa_connector_lifecycle (
 binding_id TEXT PRIMARY KEY REFERENCES pa_connectors(id) ON DELETE CASCADE,
 expires_at TEXT,
 max_events INTEGER CHECK(max_events > 0),
 accepted_events INTEGER NOT NULL DEFAULT 0 CHECK(accepted_events >= 0),
 revocation_reason TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS pa_connector_event_receipts (
 binding_id TEXT NOT NULL REFERENCES pa_connectors(id) ON DELETE CASCADE,
 event_id TEXT NOT NULL,
 kind TEXT NOT NULL,
 payload_hash TEXT NOT NULL,
 outcome TEXT NOT NULL DEFAULT 'pending',
 received_at TEXT NOT NULL,
 finalized_at TEXT,
 accepted_at TEXT,
 PRIMARY KEY(binding_id, event_id)
);
CREATE TABLE IF NOT EXISTS pa_deadline_connector_links (
 timer_id TEXT PRIMARY KEY REFERENCES schedules(id) ON DELETE CASCADE,
 binding_id TEXT NOT NULL REFERENCES pa_connectors(id) ON DELETE CASCADE,
 bot_id TEXT NOT NULL REFERENCES pa_bots(id) ON DELETE CASCADE,
 job_id TEXT,
 assignment_id TEXT,
 event_kind TEXT NOT NULL DEFAULT '',
 cancelled_by_event_id TEXT,
 cancelled_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_pa_assignments_work ON pa_assignments(bot_id, job_id, session_id);
CREATE INDEX IF NOT EXISTS idx_pa_deadline_binding ON pa_deadline_connector_links(binding_id, event_kind);
CREATE TRIGGER IF NOT EXISTS pa_connector_accept_insert
AFTER INSERT ON pa_connector_audit WHEN NEW.status = 'heartbeat'
BEGIN
 UPDATE pa_connector_event_receipts SET accepted_at = COALESCE(finalized_at, NEW.created_at), outcome = NEW.status
 WHERE binding_id = NEW.connector_id AND event_id = NEW.event_id AND accepted_at IS NULL;
END;
CREATE TRIGGER IF NOT EXISTS pa_connector_accept_update
AFTER UPDATE OF status ON pa_connector_audit WHEN NEW.status IN ('accepted', 'ambiguous') AND OLD.status = 'pending'
BEGIN
 UPDATE pa_connector_event_receipts SET accepted_at = COALESCE(finalized_at, NEW.created_at), outcome = NEW.status
 WHERE binding_id = NEW.connector_id AND event_id = NEW.event_id AND accepted_at IS NULL;
END;
CREATE TRIGGER IF NOT EXISTS pa_connector_receipt_accepted
AFTER UPDATE OF accepted_at ON pa_connector_event_receipts
WHEN OLD.accepted_at IS NULL AND NEW.accepted_at IS NOT NULL
BEGIN
 UPDATE pa_connector_lifecycle SET accepted_events = accepted_events + 1 WHERE binding_id = NEW.binding_id;
 UPDATE pa_connector_lifecycle SET revocation_reason = 'max_events_reached'
 WHERE binding_id = NEW.binding_id AND max_events IS NOT NULL AND accepted_events >= max_events AND revocation_reason = ''
 AND EXISTS(SELECT 1 FROM pa_connectors c WHERE c.id=NEW.binding_id AND c.revoked_at IS NULL);
 UPDATE pa_connectors SET revoked_at = NEW.accepted_at, updated_at = NEW.accepted_at
 WHERE id = NEW.binding_id AND revoked_at IS NULL AND EXISTS (
  SELECT 1 FROM pa_connector_lifecycle WHERE binding_id = NEW.binding_id AND revocation_reason = 'max_events_reached'
 );
 UPDATE pa_deadline_connector_links SET cancelled_by_event_id = NEW.event_id, cancelled_at = NEW.accepted_at
 WHERE binding_id = NEW.binding_id AND cancelled_at IS NULL AND (event_kind = '' OR event_kind = NEW.kind)
 AND EXISTS (SELECT 1 FROM schedules s WHERE s.id = timer_id AND s.target_kind = 'bot' AND s.target_id = bot_id AND s.status IN ('active', 'paused'));
 INSERT INTO pa_events(id, bot_id, job_id, assignment_id, kind, turn_source, payload_json, created_at)
 SELECT lower(hex(randomblob(16))), bot_id, job_id, assignment_id, 'deadline.cancelled', 'connector',
  json_object('timer_id', timer_id, 'binding_id', binding_id, 'cancelled_by_event_id', NEW.event_id, 'cancelled_at', NEW.accepted_at), NEW.accepted_at
 FROM pa_deadline_connector_links WHERE binding_id = NEW.binding_id AND cancelled_by_event_id = NEW.event_id;
 UPDATE schedules SET status = 'archived', next_run_at = NULL, revision = revision + 1, updated_at = NEW.accepted_at,
  trigger_json = json_set(trigger_json, '$.cancelled_by_event_id', NEW.event_id, '$.cancelled_at', NEW.accepted_at, '$.cancelled_by_binding_id', NEW.binding_id)
 WHERE id IN (SELECT timer_id FROM pa_deadline_connector_links WHERE binding_id = NEW.binding_id AND cancelled_by_event_id = NEW.event_id)
 AND status IN ('active', 'paused');
END;
`
