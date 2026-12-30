-- Gian Host 0.8.6: one row per message and assistant, from the moment the message is stored until
-- its answer is posted. It takes over from im_wakes, which stays for older versions.
-- internal/parequest owns this table and describes the states. There is no CHECK on them, because
-- a later version may add one, and an applied migration is never changed.
CREATE TABLE IF NOT EXISTS pa_requests (
  id              TEXT PRIMARY KEY,
  bot_id          TEXT NOT NULL REFERENCES pa_bots(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  root_id         TEXT NOT NULL DEFAULT '',        -- the thread, if any
  message_id      TEXT NOT NULL,
  message_key     TEXT NOT NULL,                   -- the same for a message that was sent offline and got its ID later
  remote          INTEGER NOT NULL DEFAULT 0,      -- 1: not from the messenger of this Host
  sender          TEXT NOT NULL,                   -- owner | other
  state           TEXT NOT NULL,
  reason          TEXT NOT NULL DEFAULT '',
  answer_owner    TEXT NOT NULL DEFAULT 's2',      -- always s2 in 0.8.6
  epoch           INTEGER NOT NULL DEFAULT 1,      -- number of the run, changed only by Retry
  ack_state       TEXT NOT NULL DEFAULT 'skipped', -- open | sent | skipped
  enforcement     TEXT NOT NULL DEFAULT '' CHECK (enforcement IN ('','strict','best_effort')),
  ack_at          TEXT,                            -- when it was sent
  front_due_at    TEXT,                            -- System 1's limit
  s2_delivery_id  TEXT,                            -- saved before sending
  s2_turn_id      TEXT,
  s2_started      INTEGER NOT NULL DEFAULT 0,      -- 1: this request started the turn
  s2_posts        INTEGER NOT NULL DEFAULT 0,      -- messages of System 2 that count as its answer
  merged_into     TEXT,                            -- the head, if state = merged
  notice_text     TEXT NOT NULL DEFAULT '',        -- saved before the first attempt
  notice_state    TEXT NOT NULL DEFAULT '',        -- '' | due | sent
  attempts        INTEGER NOT NULL DEFAULT 0,      -- used retry steps of what is due now
  handovers       INTEGER NOT NULL DEFAULT 0,      -- hand-overs in a row that Gian did not survive
  next_attempt_at TEXT,                            -- when to hand over, post or tell; NULL: nothing to do
  created_at      TEXT NOT NULL,                   -- when the message was stored
  active_since    TEXT NOT NULL,                   -- its age counts from here: message, Retry or end of a hold
  updated_at      TEXT NOT NULL,
  finished_at     TEXT,                            -- set in all resting states
  UNIQUE (bot_id, message_key),
  UNIQUE (bot_id, conversation_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_pa_requests_open ON pa_requests(bot_id, created_at) WHERE finished_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_pa_requests_delivery ON pa_requests(s2_delivery_id) WHERE s2_delivery_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pa_requests_turn ON pa_requests(s2_turn_id) WHERE s2_turn_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pa_requests_group ON pa_requests(merged_into) WHERE merged_into IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pa_requests_ack ON pa_requests(bot_id, conversation_id, ack_state) WHERE ack_state <> 'skipped';
CREATE INDEX IF NOT EXISTS idx_pa_requests_notice ON pa_requests(bot_id) WHERE notice_state = 'due';

-- The settings of an assistant's System 1. Without a row it is off.
CREATE TABLE IF NOT EXISTS pa_front (
  bot_id        TEXT PRIMARY KEY REFERENCES pa_bots(id) ON DELETE CASCADE,
  mode          TEXT NOT NULL DEFAULT 'off',       -- off | ack; anything else counts as off
  agent_id      TEXT,
  model         TEXT,
  effort        TEXT,
  state         TEXT NOT NULL DEFAULT 'off',       -- off | warming | ready | bypassed | error
  state_reason  TEXT NOT NULL DEFAULT '',
  bypass_until  TEXT,
  updated_at    TEXT NOT NULL
);
