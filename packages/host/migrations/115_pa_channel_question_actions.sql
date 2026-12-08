-- Rehydrate older approval rows from the conversation's authoritative event
-- history. Tail replay is bounded, idempotent and does not dispatch responses.
INSERT OR IGNORE INTO pa_channel_tail(epoch,source,source_id)
SELECT p.epoch,'turns',t.id FROM pa_channel_epochs p JOIN turns t ON t.session_id=p.session_id
WHERE EXISTS (SELECT 1 FROM pa_channel_entries e WHERE e.epoch=p.epoch AND e.kind='question'
  AND json_extract(e.body,'$.target.type')='approval' AND json_type(e.body,'$.response') IS NULL);
