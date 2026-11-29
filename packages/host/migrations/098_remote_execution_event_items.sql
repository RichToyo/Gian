-- The transcript item a journal row exports, as `<item id>:<content hash>`.
-- A Host re-broadcasts whole turns when a provider replay is rebuilt, and
-- re-broadcasts unchanged snapshot updates; a copy of an item already
-- exported with the same content is not exported again. Older rows stay NULL.
ALTER TABLE remote_execution_events ADD COLUMN item_key TEXT;
CREATE INDEX remote_execution_events_item ON remote_execution_events(session_id, item_key);
