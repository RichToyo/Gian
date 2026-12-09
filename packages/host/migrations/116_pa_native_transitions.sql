-- Keep the transition recoverable before the first provider turn. The provider's
-- acceptance receipt and the continuation it accepted commit together.
CREATE TABLE pa_native_transitions (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  native_id TEXT NOT NULL,
  channel_id TEXT NOT NULL REFERENCES pa_conversations(id) ON DELETE CASCADE,
  epoch TEXT NOT NULL,
  generation INTEGER NOT NULL,
  continuation TEXT NOT NULL,
  pending_prompt TEXT,
  accepted_receipt TEXT CHECK (accepted_receipt IS NULL OR json_valid(accepted_receipt)),
  PRIMARY KEY (session_id,native_id)
);
