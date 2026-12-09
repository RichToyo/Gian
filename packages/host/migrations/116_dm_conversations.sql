-- The execution session can rotate its native provider session without
-- changing the conversation. A forgotten/recreated bot gets a new channel.
CREATE TABLE pa_conversations (
  id TEXT PRIMARY KEY NOT NULL DEFAULT ((lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-8'||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6))))),
  kind TEXT NOT NULL CHECK (kind IN ('dm','group')),
  creator_kind TEXT NOT NULL CHECK (creator_kind IN ('owner','bot')),
  creator_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE pa_dm_lifetimes (
  bot_id TEXT NOT NULL REFERENCES pa_bots(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  channel_id TEXT NOT NULL UNIQUE REFERENCES pa_conversations(id) ON DELETE CASCADE,
  PRIMARY KEY(bot_id,session_id)
);
CREATE TABLE pa_conversation_members (
  channel_id TEXT NOT NULL REFERENCES pa_conversations(id) ON DELETE CASCADE,
  actor_kind TEXT NOT NULL CHECK(actor_kind IN ('bot','owner')),
  actor_id TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1 CHECK(generation > 0),
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  PRIMARY KEY(channel_id,actor_kind,actor_id)
);
CREATE TRIGGER pa_dm_add_members AFTER INSERT ON pa_dm_lifetimes BEGIN
  INSERT INTO pa_conversation_members(channel_id,actor_kind,actor_id)
    VALUES(NEW.channel_id,'owner','owner-local'),(NEW.channel_id,'bot',NEW.bot_id);
END;

-- Build mapping independently of projection readiness. Do not publish or
-- modify a legacy row, receipt or read cursor while allocating identities.
CREATE TEMP TABLE dm_upgrade AS SELECT id bot_id,session_id,created_at,
  (lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-8'||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6)))) channel_id FROM pa_bots WHERE session_id IS NOT NULL;
INSERT INTO pa_conversations SELECT channel_id,'dm','owner','owner-local',created_at FROM dm_upgrade;
INSERT INTO pa_dm_lifetimes SELECT bot_id,session_id,channel_id FROM dm_upgrade;
DROP TABLE dm_upgrade;

CREATE TRIGGER pa_dm_bind_session AFTER UPDATE OF session_id ON pa_bots
WHEN NEW.session_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM pa_dm_lifetimes WHERE bot_id=NEW.id AND session_id=NEW.session_id
) BEGIN
  INSERT INTO pa_conversations(kind,creator_kind,creator_id,created_at)
    VALUES('dm','owner','owner-local',CAST(unixepoch('subsec')*1000 AS INTEGER));
  INSERT INTO pa_dm_lifetimes SELECT NEW.id,NEW.session_id,id FROM pa_conversations WHERE rowid=last_insert_rowid();
END;
CREATE TRIGGER pa_dm_bind_new_bot AFTER INSERT ON pa_bots WHEN NEW.session_id IS NOT NULL BEGIN
  INSERT INTO pa_conversations(kind,creator_kind,creator_id,created_at)
    VALUES('dm','owner','owner-local',NEW.created_at);
  INSERT INTO pa_dm_lifetimes SELECT NEW.id,NEW.session_id,id FROM pa_conversations WHERE rowid=last_insert_rowid();
END;

-- One authenticated dispatch per owner message in a DM. Keep identity
-- separate from event placement: a top-level post is its own reply root.
CREATE TABLE pa_dm_dispatches (
  event_id TEXT PRIMARY KEY REFERENCES pa_events(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES pa_dm_lifetimes(channel_id) ON DELETE CASCADE,
  trigger_id TEXT NOT NULL REFERENCES pa_channel_entries(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL CHECK(generation>0)
);

-- The entry revision also tracks delivery, reactions and thread activity.
-- Keep the receipt issued at owner-send acceptance independently.
CREATE TABLE pa_dm_owner_receipts (
  event_id TEXT NOT NULL REFERENCES pa_events(id) ON DELETE CASCADE,
  epoch TEXT NOT NULL REFERENCES pa_channel_epochs(epoch) ON DELETE CASCADE,
  receipt TEXT NOT NULL CHECK(json_valid(receipt)),
  PRIMARY KEY(event_id,epoch)
);

CREATE VIEW pa_live_dm_turns AS
SELECT t.id turn_id, t.session_id, b.id bot_id, r.epoch, r.root_id,
       x.event_id dispatch_id, x.trigger_id, x.channel_id, x.generation
FROM turns t JOIN tool_deliveries d ON d.request_id=t.tool_request_id AND d.session_id=t.session_id
JOIN pa_events e ON e.delivery_id=d.id
JOIN pa_dm_dispatches x ON x.event_id=e.id
JOIN pa_channel_event_routes r ON r.event_id=e.id
JOIN pa_channel_epochs p ON p.epoch=r.epoch AND p.ready=1 AND p.session_id=t.session_id
JOIN pa_bots b ON b.id=p.bot_id AND b.id=e.bot_id AND b.session_id=t.session_id
JOIN pa_dm_lifetimes l ON l.channel_id=x.channel_id AND l.bot_id=b.id AND l.session_id=t.session_id
JOIN pa_conversation_members m ON m.channel_id=x.channel_id AND m.actor_kind='bot' AND m.actor_id=b.id
WHERE b.deleted_at IS NULL AND b.paused_at IS NULL AND m.active=1 AND m.generation=x.generation;

CREATE TABLE pa_dm_publications (
  request_id TEXT PRIMARY KEY NOT NULL,
  turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  dispatch_id TEXT NOT NULL,
  entry_id TEXT NOT NULL UNIQUE REFERENCES pa_channel_entries(id) ON DELETE CASCADE,
  also_send INTEGER NOT NULL CHECK(also_send IN (0,1)),
  receipt TEXT NOT NULL CHECK(json_valid(receipt))
);
CREATE INDEX pa_dm_publication_turn ON pa_dm_publications(turn_id);

-- Keep the v1 rows as retry, historical detail and transcript addresses.
-- Rich views refer to the original reply even when v1 has a mirror.
CREATE VIEW pa_dm_messages AS
SELECT e.*, coalesce(pub.also_send,EXISTS(SELECT 1 FROM pa_channel_entries mirror
  WHERE mirror.origin_id=e.id AND mirror.kind='mirror')) also_send
FROM pa_channel_entries e LEFT JOIN pa_dm_publications pub ON pub.entry_id=e.id
WHERE e.kind IN ('message','reply','question') AND (e.root_id IS NULL OR EXISTS (
  SELECT 1 FROM pa_channel_entries r WHERE r.id=e.root_id AND r.kind IN ('message','question')
));
CREATE TABLE pa_dm_seen_messages (
  entry_id TEXT PRIMARY KEY REFERENCES pa_channel_entries(id) ON DELETE CASCADE
);
CREATE VIEW pa_dm_unread AS
SELECT e.* FROM pa_dm_messages e WHERE e.attention!='none'
  AND e.seq>coalesce((SELECT read_through FROM pa_channel_reads r WHERE r.epoch=e.epoch
    AND r.actor_id='owner-local' AND r.scope_key=coalesce(e.root_id,'channel')),0)
  AND NOT EXISTS(SELECT 1 FROM pa_dm_seen_messages s WHERE s.entry_id=e.id);
CREATE VIEW pa_dm_attention AS
SELECT e.* FROM pa_dm_unread e WHERE e.root_id IS NULL OR e.also_send OR EXISTS (
  SELECT 1 FROM pa_channel_entries particip WHERE particip.epoch=e.epoch AND
    (particip.id=e.root_id OR particip.root_id=e.root_id) AND json_extract(particip.body,'$.author')='owner'
);


CREATE TABLE pa_assignment_origins (
  assignment_id TEXT PRIMARY KEY REFERENCES pa_assignments(id) ON DELETE CASCADE,
  origin TEXT NOT NULL CHECK(json_valid(origin))
);
CREATE TABLE pa_native_seed_receipts (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  native_id TEXT NOT NULL,
  rules_version TEXT NOT NULL,
  seed_key TEXT NOT NULL,
  PRIMARY KEY(session_id,native_id)
);
CREATE TABLE pa_background_origins (
  turn_id TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE,
  source_key TEXT NOT NULL UNIQUE,
  channel_id TEXT NOT NULL REFERENCES pa_dm_lifetimes(channel_id) ON DELETE CASCADE,
  root_id TEXT NOT NULL REFERENCES pa_channel_entries(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL
);
CREATE TABLE pa_dm_notifications (
  entry_id TEXT PRIMARY KEY REFERENCES pa_channel_entries(id) ON DELETE CASCADE,
  turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  claimed INTEGER NOT NULL DEFAULT 0 CHECK(claimed IN (0,1))
);
CREATE INDEX pa_dm_notifications_pending ON pa_dm_notifications(entry_id) WHERE claimed=0;

-- Directory state changes may have no timeline entry (e.g. a quiet Worker
-- starts or stops). Advance its revision in the session state transaction.
CREATE TRIGGER pa_dm_busy_revision AFTER UPDATE OF status ON sessions
WHEN OLD.status IS NOT NEW.status BEGIN
  UPDATE pa_channel_epochs SET revision=revision+1 WHERE session_id=NEW.id OR bot_id IN (
    SELECT bot_id FROM pa_assignments WHERE session_id=NEW.id AND status='active'
  );
END;
CREATE TRIGGER pa_dm_manual_revision AFTER UPDATE OF manual_unread ON pa_channel_epochs
WHEN OLD.manual_unread IS NOT NEW.manual_unread BEGIN
  UPDATE pa_channel_epochs SET revision=revision+1 WHERE epoch=NEW.epoch;
END;

CREATE TABLE pa_dm_follows (
  root_id TEXT PRIMARY KEY REFERENCES pa_channel_entries(id) ON DELETE CASCADE,
  reason TEXT NOT NULL CHECK(reason IN ('started','replied','manual')),
  following INTEGER NOT NULL CHECK(following IN (0,1))
);
INSERT INTO pa_dm_follows SELECT id,'started',1 FROM pa_dm_messages
  WHERE root_id IS NULL AND json_extract(body,'$.author')='owner';
INSERT OR IGNORE INTO pa_dm_follows SELECT root_id,'replied',1 FROM pa_dm_messages
  WHERE root_id IS NOT NULL AND json_extract(body,'$.author')='owner';
CREATE TRIGGER pa_dm_follow_owner AFTER INSERT ON pa_channel_entries
WHEN NEW.kind IN ('message','reply') AND json_extract(NEW.body,'$.author')='owner'
AND (NEW.root_id IS NULL OR EXISTS(SELECT 1 FROM pa_dm_messages WHERE id=NEW.root_id)) BEGIN
  INSERT OR IGNORE INTO pa_dm_follows VALUES(coalesce(NEW.root_id,NEW.id),
    CASE WHEN NEW.root_id IS NULL THEN 'started' ELSE 'replied' END,1);
END;
CREATE TABLE pa_follow_receipts (
  request_key TEXT PRIMARY KEY, params TEXT NOT NULL, receipt TEXT NOT NULL
);
CREATE TABLE pa_follow_revisions (
  viewer TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, revision INTEGER NOT NULL
);
