-- A bot without a project workspace still talks: its conversation runs in
-- the bot's own home folder (<data dir>/bots/<bot id>/home), registered as a
-- workspace. Choosing a project workspace later moves the conversation there.
ALTER TABLE pa_bots ADD COLUMN home_workspace_id TEXT;
-- A fresh native session was asked for (workspace moved, context large, new
-- day) while the conversation ran on native session `rotate_from_native`.
-- Cleared once the conversation runs on another native session.
ALTER TABLE pa_bots ADD COLUMN rotate_reason TEXT;
ALTER TABLE pa_bots ADD COLUMN rotate_from_native TEXT;
