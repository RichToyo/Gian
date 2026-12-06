-- A bot's look (0.7 bots): an icon and a colour the owner picks, from the
-- sets in @gian/shared (bot-appearance). Existing bots get the bot icon and
-- a colour spread by row, so neighbours differ; nothing shows initials.
ALTER TABLE pa_bots ADD COLUMN icon TEXT;
ALTER TABLE pa_bots ADD COLUMN color TEXT;
UPDATE pa_bots SET icon = 'bot' WHERE icon IS NULL;
UPDATE pa_bots SET color = CASE rowid % 10
  WHEN 0 THEN 'plum' WHEN 1 THEN 'teal' WHEN 2 THEN 'amber' WHEN 3 THEN 'blue' WHEN 4 THEN 'rose'
  WHEN 5 THEN 'green' WHEN 6 THEN 'indigo' WHEN 7 THEN 'brick' WHEN 8 THEN 'olive' ELSE 'slate' END
WHERE color IS NULL;
