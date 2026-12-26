-- Waiting messages that must not start by themselves. The message stays in queue_entries, so an
-- older version still finds it there.
CREATE TABLE IF NOT EXISTS queue_entry_holds (
  queue_id   TEXT PRIMARY KEY REFERENCES queue_entries(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  reason     TEXT NOT NULL,
  held_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- One row per message and assistant: whether the assistant got the message, and whether its answer
-- is in the conversation. It lets both survive a restart.
--   open      stored before the agent is called; the next start tries it again
--   accepted  the agent or the assistant's queue has the message, the answer is still to come
--   done, failed, missed   finished; missed means Gian saw the message too late to act on it
CREATE TABLE IF NOT EXISTS im_wakes (
  message_key     TEXT NOT NULL,
  bot_id          TEXT NOT NULL,
  message_id      TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  root_id         TEXT NOT NULL DEFAULT '',
  member_id       TEXT NOT NULL DEFAULT '',
  remote          INTEGER NOT NULL DEFAULT 0,
  sent_at         TEXT NOT NULL,
  state           TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'accepted', 'done', 'failed', 'missed')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  delivery_id     TEXT NOT NULL DEFAULT '',
  posted          INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (message_key, bot_id)
);
CREATE INDEX IF NOT EXISTS idx_im_wakes_delivery ON im_wakes(delivery_id);
CREATE INDEX IF NOT EXISTS idx_im_wakes_state ON im_wakes(state);

-- How far the messages in the messenger's own database have been offered to the assistants. starts
-- counts the starts that did not get past the next message.
CREATE TABLE IF NOT EXISTS im_read_positions (
  source     TEXT PRIMARY KEY,
  seq        INTEGER NOT NULL,
  starts     INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
