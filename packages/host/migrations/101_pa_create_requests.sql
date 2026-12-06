-- Reserve the Host session id before calling a Provider. If a create crosses
-- the native boundary, retries may adopt its row but never start another.
CREATE TABLE pa_create_requests (
  request_key TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  session_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
