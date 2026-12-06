-- The native session of a bot's conversation Gian last saw, and when it saw
-- it start. Gian starts a fresh native session when the context grows large
-- or a new day begins.
ALTER TABLE pa_bots ADD COLUMN native_session_seen TEXT;
ALTER TABLE pa_bots ADD COLUMN native_started_at INTEGER;
