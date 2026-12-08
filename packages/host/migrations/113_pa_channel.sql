-- Projection lifetimes follow the durable bot conversation across provider rotation.
CREATE TABLE pa_channel_epochs (
  epoch TEXT PRIMARY KEY NOT NULL,
  bot_id TEXT NOT NULL REFERENCES pa_bots(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  ready INTEGER NOT NULL DEFAULT 0 CHECK (ready IN (0,1)),
  revision INTEGER NOT NULL DEFAULT 0,
  legacy_unread INTEGER NOT NULL DEFAULT 0,
  imported INTEGER NOT NULL DEFAULT 0,
  manual_unread INTEGER NOT NULL DEFAULT 0,
  UNIQUE(bot_id,session_id)
);

CREATE TABLE pa_channel_entries (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  epoch TEXT NOT NULL REFERENCES pa_channel_epochs(epoch) ON DELETE CASCADE,
  source_key TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('channel','thread','background')),
  root_id TEXT,
  origin_id TEXT,
  kind TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  attention TEXT NOT NULL CHECK (attention='none' OR (attention=scope AND scope!='background')),
  body TEXT NOT NULL CHECK (json_valid(body)),
  UNIQUE(epoch,id),
  UNIQUE(epoch,source_key),
  FOREIGN KEY(epoch,root_id) REFERENCES pa_channel_entries(epoch,id) ON DELETE CASCADE,
  FOREIGN KEY(epoch,origin_id) REFERENCES pa_channel_entries(epoch,id) ON DELETE CASCADE,
  CHECK ((scope='thread')=(root_id IS NOT NULL)),
  CHECK ((kind IN ('mirror','excerpt'))=(origin_id IS NOT NULL)),
  CHECK (CASE scope
    WHEN 'channel' THEN kind IN ('job','message','question','mirror','excerpt')
    WHEN 'thread' THEN kind IN ('reply','question','timeline','result')
    ELSE kind='background' END),
  CHECK (kind NOT IN ('mirror','excerpt','result','job','background') OR attention='none')
);
CREATE INDEX pa_channel_window ON pa_channel_entries(epoch,scope,root_id,created_at,seq);
CREATE INDEX pa_channel_unread ON pa_channel_entries(epoch,scope,root_id,seq) WHERE attention!='none';
CREATE UNIQUE INDEX pa_channel_copy ON pa_channel_entries(origin_id,kind) WHERE origin_id IS NOT NULL;
CREATE TRIGGER pa_channel_entry_links BEFORE INSERT ON pa_channel_entries BEGIN
  SELECT RAISE(ABORT,'invalid thread root') WHERE NEW.root_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pa_channel_entries WHERE epoch=NEW.epoch AND id=NEW.root_id AND scope='channel'
      AND kind IN ('job','message','question')
  );
  SELECT RAISE(ABORT,'invalid channel copy') WHERE NEW.origin_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pa_channel_entries WHERE epoch=NEW.epoch AND id=NEW.origin_id
      AND kind=CASE NEW.kind WHEN 'mirror' THEN 'reply' ELSE 'result' END
  );
END;
CREATE TRIGGER pa_channel_entry_identity BEFORE UPDATE OF id,seq,epoch,source_key,scope,root_id,origin_id,kind,created_at
ON pa_channel_entries BEGIN SELECT RAISE(ABORT,'immutable channel entry identity'); END;

-- An event can be claimed days after its input was accepted. Its route follows
-- the journal row through claim, receipt, recovery and canonical turn binding.
CREATE TABLE pa_channel_event_routes (
  event_id TEXT PRIMARY KEY NOT NULL REFERENCES pa_events(id) ON DELETE CASCADE,
  epoch TEXT NOT NULL REFERENCES pa_channel_epochs(epoch) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK(scope IN ('channel','thread','background')),
  root_id TEXT,
  CHECK ((scope='thread')=(root_id IS NOT NULL)),
  FOREIGN KEY(epoch,root_id) REFERENCES pa_channel_entries(epoch,id) ON DELETE CASCADE
);
CREATE TRIGGER pa_channel_event_route_guard BEFORE INSERT ON pa_channel_event_routes BEGIN
  SELECT RAISE(ABORT,'invalid channel route lifetime') WHERE NOT EXISTS (
    SELECT 1 FROM pa_events e JOIN pa_bots b ON b.id=e.bot_id
    JOIN pa_channel_epochs p ON p.bot_id=b.id AND p.session_id=b.session_id
    WHERE e.id=NEW.event_id AND p.epoch=NEW.epoch
  );
  SELECT RAISE(ABORT,'invalid route root') WHERE NEW.root_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pa_channel_entries WHERE epoch=NEW.epoch AND id=NEW.root_id AND scope='channel'
      AND kind IN ('message','job','question')
  );
END;

CREATE TABLE pa_channel_reads (
  epoch TEXT NOT NULL REFERENCES pa_channel_epochs(epoch) ON DELETE CASCADE,
  actor_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  read_through INTEGER NOT NULL DEFAULT 0,
  changed_revision INTEGER NOT NULL DEFAULT 0,
  delivered_through INTEGER NOT NULL DEFAULT 0 CHECK(delivered_through>=read_through),
  PRIMARY KEY(epoch,actor_id,scope_key)
);
CREATE TABLE pa_channel_cursor_secret (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  secret BLOB NOT NULL
);
INSERT INTO pa_channel_cursor_secret VALUES(1,randomblob(32));

CREATE TABLE pa_channel_send_keys (
  epoch TEXT NOT NULL REFERENCES pa_channel_epochs(epoch) ON DELETE CASCADE,
  client_key TEXT NOT NULL,
  event_id TEXT NOT NULL REFERENCES pa_events(id) ON DELETE CASCADE,
  entry_id TEXT NOT NULL REFERENCES pa_channel_entries(id) ON DELETE CASCADE,
  input_revision INTEGER NOT NULL,
  attempt_id TEXT NOT NULL UNIQUE,
  PRIMARY KEY(epoch,client_key)
);

-- The PA receipt and every visible copy advance together, even if the Host
-- stops immediately after processing the provider acknowledgement.
CREATE TRIGGER pa_channel_receipt AFTER UPDATE OF state,seen_at,error ON pa_events
WHEN NEW.source='user' AND EXISTS(SELECT 1 FROM pa_channel_event_routes r JOIN pa_channel_epochs p USING(epoch) WHERE r.event_id=NEW.id)
BEGIN
  UPDATE pa_channel_epochs SET revision=revision+1 WHERE epoch=(
    SELECT epoch FROM pa_channel_event_routes WHERE event_id=NEW.id
  ) AND EXISTS (
    SELECT 1 FROM pa_channel_entries e WHERE e.epoch=pa_channel_epochs.epoch
      AND e.source_key='owner:'||NEW.id AND (
        json_extract(e.body,'$.receipt') IS NOT
          CASE WHEN NEW.state='failed' THEN 'failed' WHEN NEW.state='handled' THEN 'done'
          WHEN NEW.seen_at IS NOT NULL THEN 'picked_up' ELSE 'pending' END
        OR json_extract(e.body,'$.receiptDetail') IS NOT CASE WHEN NEW.state='failed' THEN NEW.error END
      )
  );
  UPDATE pa_channel_entries SET
    body=json_set(body,'$.receipt',
      CASE WHEN NEW.state='failed' THEN 'failed' WHEN NEW.state='handled' THEN 'done'
      WHEN NEW.seen_at IS NOT NULL THEN 'picked_up' ELSE 'pending' END,
      '$.receiptDetail',CASE WHEN NEW.state='failed' THEN NEW.error END),
    revision=(SELECT revision FROM pa_channel_epochs p WHERE p.epoch=pa_channel_entries.epoch)
  WHERE epoch=(SELECT epoch FROM pa_channel_event_routes WHERE event_id=NEW.id)
    AND source_key IN ('owner:'||NEW.id,'mirror:'||NEW.id)
    AND (json_extract(body,'$.receipt') IS NOT CASE WHEN NEW.state='failed' THEN 'failed'
      WHEN NEW.state='handled' THEN 'done' WHEN NEW.seen_at IS NOT NULL THEN 'picked_up' ELSE 'pending' END
      OR json_extract(body,'$.receiptDetail') IS NOT CASE WHEN NEW.state='failed' THEN NEW.error END);
END;
CREATE INDEX pa_channel_revision ON pa_channel_entries(epoch,revision);

CREATE TABLE pa_channel_checkpoints (
  epoch TEXT NOT NULL REFERENCES pa_channel_epochs(epoch) ON DELETE CASCADE,
  source TEXT NOT NULL,
  watermark INTEGER NOT NULL,
  scanned INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(epoch,source)
);
CREATE TABLE pa_channel_tail (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  epoch TEXT NOT NULL REFERENCES pa_channel_epochs(epoch) ON DELETE CASCADE,
  source TEXT NOT NULL, source_id TEXT NOT NULL,
  UNIQUE(epoch,source,source_id)
);
CREATE INDEX pa_channel_tail_order ON pa_channel_tail(epoch,seq);
CREATE TABLE pa_channel_details (
  entry_id TEXT PRIMARY KEY REFERENCES pa_channel_entries(id) ON DELETE CASCADE,
  safe_detail TEXT NOT NULL
);

CREATE TRIGGER pa_channel_capture_pa_jobs_insert AFTER INSERT ON pa_jobs
BEGIN
  INSERT INTO pa_channel_tail(epoch,source,source_id)
    SELECT p.epoch,'jobs',NEW.id FROM pa_channel_epochs p WHERE p.bot_id=NEW.bot_id AND NEW.id IS NOT NULL
    ON CONFLICT(epoch,source,source_id) DO NOTHING;
END;

CREATE TRIGGER pa_channel_capture_pa_jobs_update AFTER UPDATE ON pa_jobs
BEGIN
  INSERT INTO pa_channel_tail(epoch,source,source_id)
    SELECT p.epoch,'jobs',NEW.id FROM pa_channel_epochs p WHERE p.bot_id=NEW.bot_id AND NEW.id IS NOT NULL
    ON CONFLICT(epoch,source,source_id) DO NOTHING;
END;

CREATE TRIGGER pa_channel_capture_pa_events_insert AFTER INSERT ON pa_events
BEGIN
  INSERT INTO pa_channel_tail(epoch,source,source_id)
    SELECT p.epoch,'events',NEW.id FROM pa_channel_epochs p WHERE p.bot_id=NEW.bot_id AND NEW.id IS NOT NULL
    ON CONFLICT(epoch,source,source_id) DO NOTHING;
END;

CREATE TRIGGER pa_channel_capture_pa_events_update AFTER UPDATE ON pa_events
BEGIN
  INSERT INTO pa_channel_tail(epoch,source,source_id)
    SELECT p.epoch,'events',NEW.id FROM pa_channel_epochs p WHERE p.bot_id=NEW.bot_id AND NEW.id IS NOT NULL
    ON CONFLICT(epoch,source,source_id) DO NOTHING;
END;

CREATE TRIGGER pa_channel_capture_pa_asks_insert AFTER INSERT ON pa_asks
BEGIN
  INSERT INTO pa_channel_tail(epoch,source,source_id)
    SELECT p.epoch,'asks',NEW.id FROM pa_channel_epochs p WHERE p.bot_id=NEW.bot_id AND NEW.id IS NOT NULL
    ON CONFLICT(epoch,source,source_id) DO NOTHING;
END;

CREATE TRIGGER pa_channel_capture_pa_asks_update AFTER UPDATE ON pa_asks
BEGIN
  INSERT INTO pa_channel_tail(epoch,source,source_id)
    SELECT p.epoch,'asks',NEW.id FROM pa_channel_epochs p WHERE p.bot_id=NEW.bot_id AND NEW.id IS NOT NULL
    ON CONFLICT(epoch,source,source_id) DO NOTHING;
END;

CREATE TRIGGER pa_channel_capture_pa_assignments_insert AFTER INSERT ON pa_assignments
BEGIN
  INSERT INTO pa_channel_tail(epoch,source,source_id)
    SELECT p.epoch,'jobs',NEW.job_id FROM pa_channel_epochs p WHERE p.bot_id=NEW.bot_id AND NEW.job_id IS NOT NULL
    ON CONFLICT(epoch,source,source_id) DO NOTHING;
END;

CREATE TRIGGER pa_channel_capture_pa_assignments_update AFTER UPDATE ON pa_assignments
BEGIN
  INSERT INTO pa_channel_tail(epoch,source,source_id)
    SELECT p.epoch,'jobs',NEW.job_id FROM pa_channel_epochs p WHERE p.bot_id=NEW.bot_id AND NEW.job_id IS NOT NULL
    ON CONFLICT(epoch,source,source_id) DO NOTHING;
END;

CREATE TRIGGER pa_channel_capture_events_insert AFTER INSERT ON events
BEGIN
  INSERT INTO pa_channel_tail(epoch,source,source_id)
    SELECT p.epoch,'turns',NEW.turn_id FROM pa_channel_epochs p WHERE p.session_id=NEW.session_id AND NEW.turn_id IS NOT NULL
    ON CONFLICT(epoch,source,source_id) DO NOTHING;
END;

CREATE TRIGGER pa_channel_capture_events_update AFTER UPDATE ON events
BEGIN
  INSERT INTO pa_channel_tail(epoch,source,source_id)
    SELECT p.epoch,'turns',NEW.turn_id FROM pa_channel_epochs p WHERE p.session_id=NEW.session_id AND NEW.turn_id IS NOT NULL
    ON CONFLICT(epoch,source,source_id) DO NOTHING;
END;

CREATE TRIGGER pa_channel_capture_schedule_runs_insert AFTER INSERT ON schedule_runs
BEGIN
  INSERT INTO pa_channel_tail(epoch,source,source_id)
    SELECT p.epoch,'runs',NEW.id FROM pa_channel_epochs p WHERE p.session_id=(SELECT control_session_id FROM schedules WHERE id=NEW.schedule_id) AND NEW.id IS NOT NULL
    ON CONFLICT(epoch,source,source_id) DO NOTHING;
END;

CREATE TRIGGER pa_channel_capture_schedule_runs_update AFTER UPDATE ON schedule_runs
BEGIN
  INSERT INTO pa_channel_tail(epoch,source,source_id)
    SELECT p.epoch,'runs',NEW.id FROM pa_channel_epochs p WHERE p.session_id=(SELECT control_session_id FROM schedules WHERE id=NEW.schedule_id) AND NEW.id IS NOT NULL
    ON CONFLICT(epoch,source,source_id) DO NOTHING;
END;

CREATE TRIGGER pa_channel_capture_tool_deliveries_insert AFTER INSERT ON tool_deliveries
BEGIN
  INSERT INTO pa_channel_tail(epoch,source,source_id)
    SELECT p.epoch,'turns',NEW.turn_id FROM pa_channel_epochs p WHERE p.session_id=NEW.session_id AND NEW.turn_id IS NOT NULL
    ON CONFLICT(epoch,source,source_id) DO NOTHING;
END;

CREATE TRIGGER pa_channel_capture_tool_deliveries_update AFTER UPDATE ON tool_deliveries
BEGIN
  INSERT INTO pa_channel_tail(epoch,source,source_id)
    SELECT p.epoch,'turns',NEW.turn_id FROM pa_channel_epochs p WHERE p.session_id=NEW.session_id AND NEW.turn_id IS NOT NULL
    ON CONFLICT(epoch,source,source_id) DO NOTHING;
END;

CREATE TRIGGER pa_channel_retire_route BEFORE DELETE ON pa_channel_event_routes
BEGIN
  UPDATE pa_events SET state='failed',error='Conversation destination unavailable'
  WHERE id=OLD.event_id AND state IN ('pending','claimed');
END;
CREATE INDEX pa_channel_epochs_session ON pa_channel_epochs(session_id);

CREATE TABLE pa_channel_terminal_turns (
  epoch TEXT NOT NULL REFERENCES pa_channel_epochs(epoch) ON DELETE CASCADE,
  turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  job_id TEXT NOT NULL REFERENCES pa_jobs(id) ON DELETE CASCADE,
  summary TEXT NOT NULL,
  PRIMARY KEY(epoch,job_id)
);
CREATE INDEX pa_channel_terminal_turn ON pa_channel_terminal_turns(epoch,turn_id);

-- A replacement conversation must not import journal rows that belong to
-- an earlier lifetime, even when the old session has already been deleted.
CREATE TABLE pa_channel_import_floors (
  bot_id TEXT NOT NULL REFERENCES pa_bots(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  floor INTEGER NOT NULL,
  PRIMARY KEY(bot_id,source)
);

CREATE TABLE pa_channel_seen (
  epoch TEXT NOT NULL REFERENCES pa_channel_epochs(epoch) ON DELETE CASCADE,
  actor_id TEXT NOT NULL, scope_key TEXT NOT NULL,
  seq INTEGER NOT NULL REFERENCES pa_channel_entries(seq) ON DELETE CASCADE,
  PRIMARY KEY(epoch,actor_id,scope_key,seq)
);
CREATE TABLE pa_channel_issued (
  epoch TEXT NOT NULL REFERENCES pa_channel_epochs(epoch) ON DELETE CASCADE,
  actor_id TEXT NOT NULL, scope_key TEXT NOT NULL, fence INTEGER NOT NULL,
  PRIMARY KEY(epoch,actor_id,scope_key,fence)
);

CREATE TABLE pa_channel_turn_routes (
  turn_id TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE,
  epoch TEXT NOT NULL REFERENCES pa_channel_epochs(epoch) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK(scope IN ('channel','thread','background')),
  root_id TEXT,
  run_id TEXT,
  CHECK ((scope='thread')=(root_id IS NOT NULL)),
  FOREIGN KEY(epoch,root_id) REFERENCES pa_channel_entries(epoch,id) ON DELETE CASCADE
);
CREATE TRIGGER pa_channel_bind_turn AFTER INSERT ON turns
WHEN NEW.tool_request_id IS NOT NULL BEGIN
  INSERT INTO pa_channel_turn_routes(turn_id,epoch,scope,root_id)
    SELECT DISTINCT NEW.id,r.epoch,r.scope,r.root_id FROM tool_deliveries d
    JOIN pa_events e ON e.delivery_id=d.id JOIN pa_channel_event_routes r ON r.event_id=e.id
    JOIN pa_channel_epochs p ON p.epoch=r.epoch AND p.session_id=NEW.session_id
    WHERE d.request_id=NEW.tool_request_id AND d.session_id=NEW.session_id;
END;
CREATE INDEX pa_channel_turn_epoch ON pa_channel_turn_routes(epoch,turn_id);

CREATE TABLE pa_channel_ask_turns (
  ask_id TEXT PRIMARY KEY REFERENCES pa_asks(id) ON DELETE CASCADE,
  turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE
);
CREATE INDEX pa_channel_ask_turn ON pa_channel_ask_turns(turn_id);
CREATE TRIGGER pa_channel_turn_settled AFTER UPDATE OF status ON turns WHEN OLD.status IS NOT NEW.status BEGIN
  INSERT OR IGNORE INTO pa_channel_tail(epoch,source,source_id)
  SELECT epoch,'turns',NEW.id FROM pa_channel_epochs WHERE session_id=NEW.session_id;
END;

CREATE TRIGGER pa_channel_later_reminder AFTER UPDATE OF later_remind_at ON sessions
WHEN OLD.later_remind_at IS NOT NULL AND NEW.later_remind_at IS NULL AND NEW.unread=1 AND OLD.unread=0 BEGIN
  UPDATE pa_channel_epochs SET manual_unread=1 WHERE session_id=NEW.id AND ready=1;
END;
