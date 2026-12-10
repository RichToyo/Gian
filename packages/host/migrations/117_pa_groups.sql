-- The offline storage verifier fingerprints ordinary tables in rowid order.
-- Optional group policy state. Channel identities, membership and visible messages belong to Core.
CREATE TABLE pa_group_device_visibility (
  channel_id TEXT NOT NULL, epoch TEXT NOT NULL, device_id TEXT NOT NULL,
  PRIMARY KEY (channel_id, epoch, device_id)
);
CREATE TABLE pa_group_settings (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1), exchange_cap INTEGER NOT NULL CHECK (exchange_cap > 0)
);
CREATE TABLE pa_group_actions (
  actor TEXT NOT NULL, client_key TEXT NOT NULL, request TEXT NOT NULL, result TEXT NOT NULL,
  PRIMARY KEY (actor, client_key)
);
CREATE TABLE pa_group_thread_budget (
  channel_id TEXT NOT NULL, epoch TEXT NOT NULL, root_id TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 0, exchanges INTEGER NOT NULL DEFAULT 0, ask_id TEXT,
  PRIMARY KEY (channel_id, epoch, root_id)
);
CREATE TABLE pa_group_ingress (
  channel_id TEXT NOT NULL, epoch TEXT NOT NULL, message_id TEXT NOT NULL,
  PRIMARY KEY (channel_id, epoch, message_id)
);
CREATE TABLE pa_group_wakes (
  dispatch_id TEXT PRIMARY KEY NOT NULL, channel_id TEXT NOT NULL, epoch TEXT NOT NULL, root_id TEXT NOT NULL,
  message_id TEXT NOT NULL, bot_id TEXT NOT NULL, membership_generation INTEGER NOT NULL,
  owner_generation INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  queue_position INTEGER,
  error TEXT,
  UNIQUE (channel_id, epoch, message_id, bot_id)
);
CREATE TABLE pa_group_hint_scopes (
  channel_id TEXT NOT NULL, epoch TEXT NOT NULL, scope TEXT NOT NULL,
  dismissed INTEGER NOT NULL DEFAULT 0, shown_at INTEGER,
  PRIMARY KEY (channel_id, epoch, scope)
);
CREATE TABLE pa_group_hints (
  channel_id TEXT NOT NULL, epoch TEXT NOT NULL, scope TEXT NOT NULL, message_id TEXT NOT NULL,
  shown_at INTEGER NOT NULL, candidates TEXT NOT NULL,
  PRIMARY KEY (channel_id, epoch, scope, message_id)
);

-- Canonical conversation and actor rows are created in migration 116.
CREATE TABLE pa_group_rooms (
  channel_id TEXT PRIMARY KEY NOT NULL REFERENCES pa_conversations(id) ON DELETE CASCADE,
  epoch TEXT NOT NULL UNIQUE, title TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
  access_revision INTEGER NOT NULL DEFAULT 1
);

-- Private provenance only. Worker output, transcript and grants stay in Tasks.
CREATE TABLE pa_group_assignments (
  assignment_id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL,
  dispatch_id TEXT NOT NULL REFERENCES pa_group_wakes(dispatch_id),
  finished INTEGER NOT NULL DEFAULT 0 CHECK(finished IN (0,1)),
  owner_resolution TEXT CHECK(owner_resolution IN ('required','cancel','reassign')),
  resolution_id TEXT UNIQUE
);
CREATE INDEX pa_group_assignment_dispatch ON pa_group_assignments(dispatch_id);
CREATE INDEX pa_group_member_wakes ON pa_group_wakes(channel_id,epoch,bot_id,membership_generation);

-- Bounded, owner-facing root summaries for the global followed list. An explicit
-- unfollow leaves a tombstone so later replies cannot automatically enroll it.
CREATE TABLE pa_group_follows (
  channel_id TEXT NOT NULL REFERENCES pa_group_rooms(channel_id) ON DELETE CASCADE,
  epoch TEXT NOT NULL, root_id TEXT NOT NULL, following INTEGER NOT NULL CHECK(following IN (0,1)),
  reason TEXT NOT NULL, activity_at INTEGER NOT NULL, has_unread INTEGER NOT NULL CHECK(has_unread IN (0,1)),
  root_json TEXT,
  CHECK ((following=0 AND root_json IS NULL) OR (following=1 AND root_json IS NOT NULL)),
  PRIMARY KEY(channel_id,epoch,root_id)
);
CREATE INDEX pa_group_follows_order ON pa_group_follows(activity_at DESC,channel_id,root_id) WHERE following=1;

-- The DM journal has a mandatory bot/session parent and feeds legacy paired
-- readers. Group entries live once in their own room, independent of bot lifetime.
CREATE UNIQUE INDEX pa_group_room_epoch ON pa_group_rooms(channel_id,epoch);
CREATE TABLE pa_group_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
  channel_id TEXT NOT NULL, epoch TEXT NOT NULL, root_id TEXT,
  created_at INTEGER NOT NULL, author_kind TEXT NOT NULL CHECK(author_kind IN ('owner','bot')),
  author_id TEXT NOT NULL, author_name TEXT NOT NULL, text TEXT NOT NULL,
  mentioned TEXT NOT NULL CHECK(json_valid(mentioned)), attachments TEXT NOT NULL CHECK(json_valid(attachments)),
  also_send INTEGER NOT NULL CHECK(also_send IN (0,1) AND (also_send=0 OR root_id IS NOT NULL)),
  context_items TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(context_items)),
  composer_document TEXT CHECK(composer_document IS NULL OR json_valid(composer_document)),
  UNIQUE(channel_id,epoch,id),
  FOREIGN KEY(channel_id,epoch) REFERENCES pa_group_rooms(channel_id,epoch),
  FOREIGN KEY(channel_id,epoch,root_id) REFERENCES pa_group_messages(channel_id,epoch,id)
);
CREATE INDEX pa_group_thread_window ON pa_group_messages(channel_id,epoch,root_id,seq);
CREATE INDEX pa_group_timeline_window ON pa_group_messages(channel_id,epoch,seq) WHERE root_id IS NULL OR also_send=1;
CREATE TRIGGER pa_group_validate_root BEFORE INSERT ON pa_group_messages WHEN NEW.root_id IS NOT NULL BEGIN
  SELECT RAISE(ABORT,'invalid group thread root') WHERE NOT EXISTS (
    SELECT 1 FROM pa_group_messages WHERE channel_id=NEW.channel_id AND epoch=NEW.epoch AND id=NEW.root_id AND root_id IS NULL
  );
END;
CREATE TABLE pa_group_seen (
  message_id TEXT PRIMARY KEY NOT NULL REFERENCES pa_group_messages(id) ON DELETE CASCADE
);

CREATE TABLE pa_group_owner_requests (
  ask_id TEXT PRIMARY KEY NOT NULL,
  channel_id TEXT NOT NULL, epoch TEXT NOT NULL, root_id TEXT NOT NULL, from_bot_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('invite','exchangeCap')), requested_bot_id TEXT,
  FOREIGN KEY(channel_id,epoch) REFERENCES pa_group_rooms(channel_id,epoch),
  CHECK ((kind='invite')=(requested_bot_id IS NOT NULL))
);
CREATE INDEX pa_group_requests_thread ON pa_group_owner_requests(channel_id,epoch,root_id);

CREATE TABLE pa_group_attachments (
  id TEXT PRIMARY KEY NOT NULL,
  channel_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  message_id TEXT,
  storage_path TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY(channel_id,epoch) REFERENCES pa_group_rooms(channel_id,epoch) ON DELETE CASCADE
);
CREATE INDEX pa_group_attachments_channel ON pa_group_attachments(channel_id,epoch,message_id);

-- Group-channel notification outbox drained by AttentionDispatcher.publishConversationMessages (R-UI4).
CREATE TABLE pa_group_notifications (
  entry_id TEXT PRIMARY KEY NOT NULL REFERENCES pa_group_messages(id) ON DELETE CASCADE,
  session_id TEXT,
  provider TEXT,
  claimed INTEGER NOT NULL DEFAULT 0 CHECK(claimed IN (0,1))
);
CREATE INDEX pa_group_notifications_pending ON pa_group_notifications(entry_id) WHERE claimed=0;

-- Group decision occurrences accepting both local bot IDs and remote_bot_members.id (no pa_bots FK).
CREATE TABLE pa_group_decisions (
  occurrence_id TEXT PRIMARY KEY NOT NULL,
  channel_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  root_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  dispatch_id TEXT NOT NULL REFERENCES pa_group_wakes(dispatch_id) ON DELETE CASCADE,
  member_id TEXT NOT NULL,
  assignment_id TEXT,
  worker_name TEXT,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','answered')),
  response_json TEXT NOT NULL CHECK(json_valid(response_json)),
  backing_json TEXT NOT NULL CHECK(json_valid(backing_json)),
  created_at INTEGER NOT NULL,
  answered_at INTEGER,
  FOREIGN KEY(channel_id,epoch,entry_id) REFERENCES pa_group_messages(channel_id,epoch,id) ON DELETE CASCADE
);
CREATE INDEX pa_group_decisions_entry ON pa_group_decisions(channel_id,epoch,entry_id);
