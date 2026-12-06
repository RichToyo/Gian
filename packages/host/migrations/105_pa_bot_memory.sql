-- Each bot has a built-in nightly memory review: an ordinary Automation on
-- its conversation (owner-editable), remembered here so it is created once.
ALTER TABLE pa_bots ADD COLUMN review_schedule_id TEXT;
