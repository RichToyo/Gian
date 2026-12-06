-- A bot's work items are its tasks (the Activity, docs/bots-design.md).
-- What started each task, when it finished and how, and the bot Agent's own
-- latest plan for it.
ALTER TABLE pa_jobs ADD COLUMN started_by TEXT;
-- The owner message, connector event or Automation that started it.
ALTER TABLE pa_jobs ADD COLUMN trigger_ref TEXT;
ALTER TABLE pa_jobs ADD COLUMN finished_at INTEGER;
-- succeeded | failed, as the bot reported with pa.finish.
ALTER TABLE pa_jobs ADD COLUMN outcome TEXT;
ALTER TABLE pa_jobs ADD COLUMN plan_json TEXT;
ALTER TABLE pa_jobs ADD COLUMN plan_updated_at INTEGER;
-- The plan step a Worker works on, when the bot said so (pa.delegate step).
ALTER TABLE pa_assignments ADD COLUMN step_index INTEGER;
-- The Worker's checkout at the start of the delivery (Git head and changes).
ALTER TABLE pa_assignments ADD COLUMN baseline_json TEXT;
-- The task the bot worked on last; unattributed Workers, approvals,
-- follow-ups, questions and triggers belong to it while it is open.
ALTER TABLE pa_bots ADD COLUMN current_job_id TEXT;
-- The last turn of the bot's conversation whose plan and memory changes Gian
-- has recorded.
ALTER TABLE pa_bots ADD COLUMN scanned_turn INTEGER;

UPDATE pa_jobs SET finished_at = updated_at WHERE status IN ('done', 'cancelled') AND finished_at IS NULL;
UPDATE pa_jobs SET outcome = 'succeeded' WHERE status = 'done' AND outcome IS NULL;
UPDATE pa_jobs SET started_by = CASE
  WHEN EXISTS (SELECT 1 FROM pa_events e WHERE e.job_id = pa_jobs.id AND e.kind = 'work.opened') THEN 'bot'
  ELSE 'owner' END
WHERE started_by IS NULL;
