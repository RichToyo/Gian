-- Preserve the task, author and Worker delivery that owned each exchange.
-- Nothing in this table is projected into a conversation or a paired read.
CREATE TABLE pa_task_activity (
  bot_id TEXT NOT NULL, job_id TEXT NOT NULL REFERENCES pa_jobs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL, id TEXT NOT NULL UNIQUE, assignment_id TEXT NOT NULL REFERENCES pa_assignments(id) ON DELETE CASCADE,
  worker_session TEXT NOT NULL, at INTEGER NOT NULL, speaker TEXT NOT NULL, tone TEXT NOT NULL, text TEXT NOT NULL,
  PRIMARY KEY(job_id,seq)
);
CREATE VIEW pa_task_exchange_source AS
SELECT a.bot_id,a.job_id,'dispatch:'||a.id id,a.id assignment_id,a.session_id worker_session,a.created_at at,
  'bot' speaker,'started' tone,coalesce(nullif(q.text,''),
    (SELECT nullif(json_extract(ev.data,'$.text'),'') FROM turns t JOIN events ev ON ev.turn_id=t.id AND ev.session_id=t.session_id
     WHERE t.session_id=a.session_id AND t.tool_request_id=d.request_id AND ev.type='user_message' ORDER BY ev.rowid LIMIT 1),
    nullif(a.reason,''),a.title) text
FROM pa_assignments a LEFT JOIN tool_deliveries d ON d.id=a.delivery_id AND d.session_id=a.session_id
LEFT JOIN queue_entries q ON q.tool_request_id=d.request_id AND q.session_id=d.session_id WHERE a.job_id IS NOT NULL
UNION ALL
SELECT a.bot_id,a.job_id,e.id,a.id,a.session_id,e.created_at,e.source,
  CASE e.kind WHEN 'worker.completed' THEN 'done' WHEN 'worker.failed' THEN 'failed' WHEN 'worker.stopped' THEN 'failed'
    WHEN 'worker.progress' THEN 'progress' WHEN 'worker.stalled' THEN 'progress' WHEN 'approval.granted' THEN 'allowed'
    WHEN 'approval.denied' THEN 'denied' ELSE 'info' END,
  coalesce(nullif(json_extract(e.payload,'$.note'),''),nullif(json_extract(e.payload,'$.report'),''),
    nullif(json_extract(e.payload,'$.summary'),''),nullif(json_extract(e.payload,'$.description'),''),
    nullif(json_extract(e.payload,'$.subject'),''), e.kind)
FROM pa_events e JOIN pa_assignments a ON a.id=json_extract(e.payload,'$.assignmentId') AND a.bot_id=e.bot_id AND a.job_id=e.job_id
WHERE (json_extract(e.payload,'$.sessionId') IS NULL OR json_extract(e.payload,'$.sessionId')=a.session_id)
  AND ((e.source='worker' AND e.kind LIKE 'worker.%')
    OR (e.source='bot' AND e.kind IN ('approval.granted','approval.denied','question.answered')));
INSERT INTO pa_task_activity
SELECT bot_id,job_id,row_number() OVER(PARTITION BY job_id ORDER BY at,CASE tone WHEN 'started' THEN 0 ELSE 1 END,id),
 id,assignment_id,worker_session,at,speaker,tone,substr(text,1,8192) FROM pa_task_exchange_source;
CREATE TABLE pa_task_activity_revisions(epoch TEXT PRIMARY KEY,last_revision INTEGER NOT NULL);
CREATE TRIGGER pa_task_activity_notify AFTER INSERT ON pa_task_activity BEGIN
  UPDATE pa_channel_epochs SET revision=revision+1 WHERE ready=1 AND bot_id=NEW.bot_id
    AND session_id=(SELECT session_id FROM pa_bots WHERE id=NEW.bot_id);
  INSERT INTO pa_task_activity_revisions SELECT epoch,revision FROM pa_channel_epochs WHERE ready=1 AND bot_id=NEW.bot_id
    AND session_id=(SELECT session_id FROM pa_bots WHERE id=NEW.bot_id)
    ON CONFLICT(epoch) DO UPDATE SET last_revision=excluded.last_revision;
END;
CREATE TRIGGER pa_record_task_dispatch AFTER INSERT ON pa_assignments WHEN NEW.job_id IS NOT NULL BEGIN
  INSERT INTO pa_task_activity SELECT bot_id,job_id,(SELECT coalesce(max(seq),0)+1 FROM pa_task_activity WHERE job_id=NEW.job_id),
    id,assignment_id,worker_session,at,speaker,tone,substr(text,1,8192) FROM pa_task_exchange_source WHERE assignment_id=NEW.id AND id='dispatch:'||NEW.id;
END;
CREATE TRIGGER pa_record_task_event AFTER INSERT ON pa_events WHEN NEW.job_id IS NOT NULL AND NEW.source IN ('worker','bot') BEGIN
  INSERT INTO pa_task_activity SELECT bot_id,job_id,(SELECT coalesce(max(seq),0)+1 FROM pa_task_activity WHERE job_id=NEW.job_id),
    id,assignment_id,worker_session,at,speaker,tone,substr(text,1,8192) FROM pa_task_exchange_source WHERE id=NEW.id;
END;
CREATE TABLE pa_task_assignment_scope(
  assignment_id TEXT PRIMARY KEY REFERENCES pa_assignments(id) ON DELETE CASCADE, channel_id TEXT NOT NULL,
  owner_generation INTEGER NOT NULL, bot_generation INTEGER NOT NULL
);
CREATE VIEW pa_current_task_assignment_scope AS
SELECT a.id assignment_id,l.channel_id,o.generation owner_generation,m.generation bot_generation
FROM pa_assignments a JOIN pa_bots b ON b.id=a.bot_id AND b.deleted_at IS NULL
JOIN pa_dm_lifetimes l ON l.bot_id=b.id AND l.session_id=b.session_id
JOIN pa_conversation_members o ON o.channel_id=l.channel_id AND o.actor_kind='owner' AND o.actor_id='owner-local' AND o.active=1
JOIN pa_conversation_members m ON m.channel_id=l.channel_id AND m.actor_kind='bot' AND m.actor_id=b.id AND m.active=1;
INSERT INTO pa_task_assignment_scope SELECT * FROM pa_current_task_assignment_scope WHERE owner_generation=1 AND bot_generation=1;
CREATE TRIGGER pa_bind_task_assignment AFTER INSERT ON pa_assignments BEGIN
  INSERT INTO pa_task_assignment_scope SELECT * FROM pa_current_task_assignment_scope WHERE assignment_id=NEW.id;
END;
CREATE VIEW pa_visible_task_assignments AS
SELECT a.id,a.bot_id,a.job_id,a.session_id,a.title,p.epoch,c.channel_id
FROM pa_task_assignment_scope s JOIN pa_current_task_assignment_scope c USING(assignment_id,channel_id,owner_generation,bot_generation)
JOIN pa_assignments a ON a.id=s.assignment_id JOIN pa_dm_lifetimes l ON l.channel_id=c.channel_id
JOIN pa_channel_epochs p ON p.bot_id=l.bot_id AND p.session_id=l.session_id AND p.ready=1
LEFT JOIN pa_assignment_origins r ON r.assignment_id=a.id
WHERE r.origin IS NULL OR (json_extract(r.origin,'$.botId')=a.bot_id AND json_extract(r.origin,'$.channelId')=c.channel_id
  AND json_extract(r.origin,'$.epoch')=p.epoch AND json_extract(r.origin,'$.membershipGeneration')=c.bot_generation);
-- A question appearing or settling changes both the thread and Status.
CREATE TRIGGER pa_task_decision_revision AFTER UPDATE OF revision ON pa_channel_entries WHEN NEW.kind='question' BEGIN
  INSERT INTO pa_task_activity_revisions VALUES(NEW.epoch,NEW.revision)
    ON CONFLICT(epoch) DO UPDATE SET last_revision=excluded.last_revision;
END;
CREATE TRIGGER pa_new_task_decision_revision AFTER INSERT ON pa_channel_entries WHEN NEW.kind='question' BEGIN
  INSERT INTO pa_task_activity_revisions VALUES(NEW.epoch,NEW.revision)
    ON CONFLICT(epoch) DO UPDATE SET last_revision=excluded.last_revision;
END;
