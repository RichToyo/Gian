-- The runner adds the display and liveness columns in this same transaction.
-- Both registries already store name; pa_connectors already stores description.
-- The audit ID identifies a delivery attempt, not the sender's event ID.
CREATE TABLE IF NOT EXISTS pa_connector_recent (
  seq          INTEGER PRIMARY KEY,
  connector_id TEXT NOT NULL REFERENCES pa_connectors(id) ON DELETE CASCADE,
  audit_id     TEXT NOT NULL UNIQUE,
  time         TEXT NOT NULL,
  kind         TEXT NOT NULL,
  result       TEXT NOT NULL CHECK (result IN ('pending', 'ok', 'failed', 'ambiguous'))
);
CREATE INDEX IF NOT EXISTS idx_connector_recent ON pa_connector_recent(connector_id, seq);
CREATE INDEX IF NOT EXISTS idx_connector_quota ON pa_connector_audit(bot_id, created_at);

-- Commit the result with the existing delivery CAS, even if the request was canceled.
-- A retry gets a fresh audit ID and does not rewrite the earlier failed attempt.
CREATE TRIGGER IF NOT EXISTS connector_finish_attempt
AFTER UPDATE OF status ON pa_connector_audit
WHEN OLD.status = 'pending' AND NEW.status IN ('accepted', 'failed', 'ambiguous')
BEGIN
  UPDATE pa_connector_recent
  SET result = CASE NEW.status WHEN 'accepted' THEN 'ok' ELSE NEW.status END
  WHERE audit_id = NEW.id;
END;

-- Only heartbeat deduplication expires with the ring. Never discard delivery evidence.
CREATE TRIGGER IF NOT EXISTS connector_expire_heartbeat
AFTER DELETE ON pa_connector_recent WHEN OLD.kind = 'heartbeat'
BEGIN
  DELETE FROM pa_connector_audit WHERE id = OLD.audit_id AND status = 'heartbeat';
END;
