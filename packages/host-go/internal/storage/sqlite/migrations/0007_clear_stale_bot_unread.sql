-- Gian Host 0.8.2 Migration 0007: Clear stale unread flags on bot primary
-- sessions and bot-owned worker sessions accumulated before Bots-view bot-tab
-- read clearing and background-wake quiet completion.
-- User-created direct sessions and non-bot sessions are left untouched.
UPDATE sessions
SET unread = 0
WHERE unread = 1
  AND (
    id IN (SELECT session_id FROM pa_bots WHERE session_id IS NOT NULL AND session_id != '')
    OR id IN (SELECT session_id FROM pa_assignments)
    OR (
      created_by_actor_kind = 'internal_session'
      AND (
        created_by_actor_id IN (SELECT session_id FROM pa_bots WHERE session_id IS NOT NULL AND session_id != '')
        OR created_by_actor_id IN (SELECT id FROM pa_bots)
        OR created_by_actor_id IN (SELECT 'bot:' || id FROM pa_bots)
      )
    )
  );
