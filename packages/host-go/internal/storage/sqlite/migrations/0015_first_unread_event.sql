-- Pin the first incoming transcript item once per unread interval. A manual
-- mark uses the latest turn too. Do not invent a boundary for old unread rows.
ALTER TABLE sessions ADD COLUMN first_unread_event_id TEXT;

CREATE TRIGGER sessions_unread_boundary AFTER UPDATE OF unread ON sessions
WHEN OLD.unread <> NEW.unread
BEGIN
  UPDATE sessions SET first_unread_event_id = CASE WHEN NEW.unread = 1 THEN (
    SELECT e.id FROM events e
    WHERE e.session_id = NEW.id AND e.turn_id = (
      SELECT id FROM turns WHERE session_id = NEW.id ORDER BY turn_number DESC LIMIT 1
    )
    AND e.type NOT IN ('user_message', 'user.message', 'user.steer', 'state.turn-started', 'state.turn-completed')
    ORDER BY e.sequence LIMIT 1
  ) END WHERE id = NEW.id;
END;
