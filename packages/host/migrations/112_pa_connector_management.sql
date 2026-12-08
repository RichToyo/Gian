ALTER TABLE pa_connectors ADD COLUMN description TEXT NOT NULL DEFAULT '';
ALTER TABLE pa_connectors ADD COLUMN creator_bot_id TEXT;
ALTER TABLE pa_connectors ADD COLUMN credential_version TEXT;
ALTER TABLE pa_connectors ADD COLUMN last_event_at INTEGER;
UPDATE pa_connectors SET last_event_at=(
  SELECT MAX(created_at) FROM pa_events e WHERE e.bot_id=pa_connectors.bot_id
  AND e.source='connector' AND e.event_key LIKE pa_connectors.id || ':%'
);
CREATE TABLE pa_connector_owner_blocks (
  bot_id TEXT NOT NULL, name_key TEXT NOT NULL, PRIMARY KEY(bot_id,name_key)
);
CREATE TABLE pa_connector_audit (
  binding_id TEXT NOT NULL, bot_id TEXT NOT NULL, operation TEXT NOT NULL,
  actor TEXT NOT NULL, at INTEGER NOT NULL, request_id TEXT UNIQUE
);
CREATE INDEX pa_connector_audit_binding ON pa_connector_audit(binding_id,at);
