-- Later (0.7 Messages): a Done conversation the owner set aside, Slack
-- style. `later_at` is when it went into Later; `later_remind_at` is the
-- optional reminder. Both are ISO-8601 like `pinned_at`, NULL when unset.
-- Neither touches `updated_at`: Later is view state and never reorders
-- the list.
ALTER TABLE sessions ADD COLUMN later_at TEXT;
ALTER TABLE sessions ADD COLUMN later_remind_at TEXT;

-- The reminder clock reads the earliest reminder only.
CREATE INDEX idx_sessions_later_remind ON sessions(later_remind_at)
  WHERE later_remind_at IS NOT NULL;

-- Only a Done conversation can be in Later. Whatever path moves a
-- conversation out of Done (a new turn, an approval, a failure) takes it
-- out of Later too, so no status writer has to remember it.
CREATE TRIGGER sessions_later_leaves_done AFTER UPDATE OF status ON sessions
WHEN NEW.status != 'done' AND (NEW.later_at IS NOT NULL OR NEW.later_remind_at IS NOT NULL)
BEGIN
  UPDATE sessions SET later_at = NULL, later_remind_at = NULL WHERE id = NEW.id;
END;
