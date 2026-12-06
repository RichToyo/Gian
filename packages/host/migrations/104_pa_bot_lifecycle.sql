-- A paused bot keeps accepting the owner's messages and its Workers' results
-- but takes no turn until it is resumed; its Automations wait meanwhile.
ALTER TABLE pa_bots ADD COLUMN paused_at INTEGER;
-- A deleted bot no longer exists: its Task, conversation and Workers stay as
-- ordinary history and its records stay for audit.
ALTER TABLE pa_bots ADD COLUMN deleted_at INTEGER;
