-- Additive group-channel message reactions (JSON array of {emoji, actorId}, matching DM reactions).
ALTER TABLE pa_group_messages ADD COLUMN reactions TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(reactions));
