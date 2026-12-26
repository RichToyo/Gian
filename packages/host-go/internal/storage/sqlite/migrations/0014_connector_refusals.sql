-- The runner adds pa_connector_recent.told in this same transaction.
-- Events a connector sent that were not taken, and repeats: when, which kind if
-- it could be read, and a reason code of the Host's own. Never the content.
-- They have their own table so that a flood of them cannot push delivered ones
-- out of pa_connector_recent. The same refusal in a row is one line with a count.
CREATE TABLE IF NOT EXISTS pa_connector_refusals (
  seq          INTEGER PRIMARY KEY,
  connector_id TEXT NOT NULL REFERENCES pa_connectors(id) ON DELETE CASCADE,
  time         TEXT NOT NULL,
  kind         TEXT NOT NULL DEFAULT '',
  reason       TEXT NOT NULL,
  count        INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_connector_refusals ON pa_connector_refusals(connector_id, seq);
