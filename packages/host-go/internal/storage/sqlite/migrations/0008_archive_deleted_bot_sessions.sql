-- Gian Host 0.8.2 Migration 0008: Archive unarchived sessions belonging to
-- bots that were already soft-deleted before DeleteBot archived owned sessions,
-- and clear their unread flags. User-created sessions and sessions owned by
-- active bots are left untouched.
UPDATE sessions
SET archived = 1,
    unread = 0,
    revision = revision + 1,
    updated_at = datetime('now')
WHERE archived = 0
  AND (
    id IN (
      SELECT session_id FROM pa_bots
      WHERE deleted_at IS NOT NULL AND session_id IS NOT NULL AND session_id != ''
    )
    OR id IN (
      SELECT session_id FROM pa_assignments
      WHERE bot_id IN (SELECT id FROM pa_bots WHERE deleted_at IS NOT NULL)
         OR job_id IN (SELECT id FROM pa_jobs WHERE bot_id IN (SELECT id FROM pa_bots WHERE deleted_at IS NOT NULL))
    )
    OR (
      created_by_actor_kind = 'internal_session'
      AND (
        created_by_actor_id IN (
          SELECT session_id FROM pa_bots
          WHERE deleted_at IS NOT NULL AND session_id IS NOT NULL AND session_id != ''
        )
        OR created_by_actor_id IN (SELECT id FROM pa_bots WHERE deleted_at IS NOT NULL)
        OR created_by_actor_id IN (SELECT 'bot:' || id FROM pa_bots WHERE deleted_at IS NOT NULL)
      )
    )
    OR (
      session_type = 'subtask'
      AND created_by_actor_kind = 'internal_session'
      AND task_id IS NOT NULL AND task_id != ''
      AND task_id IN (
        SELECT s2.task_id FROM sessions s2
        JOIN pa_bots b ON b.session_id = s2.id
        WHERE b.deleted_at IS NOT NULL AND s2.task_id IS NOT NULL AND s2.task_id != ''
      )
    )
  )
  AND id NOT IN (
    SELECT session_id FROM pa_bots
    WHERE deleted_at IS NULL AND session_id IS NOT NULL AND session_id != ''
  )
  AND id NOT IN (
    SELECT session_id FROM pa_assignments
    WHERE bot_id IN (SELECT id FROM pa_bots WHERE deleted_at IS NULL)
       OR job_id IN (SELECT id FROM pa_jobs WHERE bot_id IN (SELECT id FROM pa_bots WHERE deleted_at IS NULL))
  )
  AND NOT (
    COALESCE(created_by_actor_kind, '') = 'internal_session'
    AND (
      COALESCE(created_by_actor_id, '') IN (
        SELECT session_id FROM pa_bots
        WHERE deleted_at IS NULL AND session_id IS NOT NULL AND session_id != ''
      )
      OR COALESCE(created_by_actor_id, '') IN (SELECT id FROM pa_bots WHERE deleted_at IS NULL)
      OR COALESCE(created_by_actor_id, '') IN (SELECT 'bot:' || id FROM pa_bots WHERE deleted_at IS NULL)
    )
  );
