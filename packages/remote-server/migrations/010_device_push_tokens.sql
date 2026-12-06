-- A paired device's APNs token for end-to-end encrypted push notices
-- (wire.push_v1). device_id is the pairing id. The row is removed when the
-- pairing ends (revoke, re-pair) and when APNs reports the token invalid.
CREATE TABLE device_push_tokens (
  device_id TEXT PRIMARY KEY REFERENCES device_host_pairings(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  token TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('sandbox', 'production')),
  topic TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX device_push_tokens_host ON device_push_tokens(host_id);
