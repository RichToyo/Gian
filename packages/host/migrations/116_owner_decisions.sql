-- Bind pending cards to the membership and assignment that saw them.
CREATE TABLE pa_decision_scope (
  entry_id TEXT PRIMARY KEY REFERENCES pa_channel_entries(id) ON DELETE CASCADE,
  owner_generation INTEGER NOT NULL, bot_generation INTEGER NOT NULL, assignment_id TEXT
);
CREATE VIEW pa_decision_scope_source AS
SELECT e.id entry_id,o.generation owner_generation,m.generation bot_generation,
  (SELECT a.id FROM pa_assignments a LEFT JOIN tool_deliveries d ON d.id=a.delivery_id
   LEFT JOIN turns t ON t.id=json_extract(e.body,'$.workerTurnId') AND t.session_id=a.session_id
   WHERE a.bot_id=p.bot_id AND a.session_id=coalesce(q.session_id,json_extract(e.body,'$.target.sessionId'))
     AND ((q.id IS NOT NULL AND (q.job_id IS NULL OR a.job_id=q.job_id) AND a.created_at<=q.created_at)
       OR (t.id IS NOT NULL AND (d.turn_id=t.id OR d.request_id=t.tool_request_id)))
   ORDER BY a.created_at DESC,a.rowid DESC LIMIT 1) assignment_id
FROM pa_channel_entries e JOIN pa_channel_epochs p USING(epoch) JOIN pa_dm_lifetimes l USING(bot_id,session_id)
JOIN pa_conversation_members o ON o.channel_id=l.channel_id AND o.actor_kind='owner' AND o.actor_id='owner-local' AND o.active=1
JOIN pa_conversation_members m ON m.channel_id=l.channel_id AND m.actor_kind='bot' AND m.actor_id=p.bot_id AND m.active=1
LEFT JOIN pa_asks q ON q.id=json_extract(e.body,'$.target.askId') AND q.bot_id=p.bot_id
WHERE e.kind='question';
INSERT INTO pa_decision_scope SELECT * FROM pa_decision_scope_source WHERE owner_generation=1 AND bot_generation=1;
CREATE TRIGGER pa_bind_decision AFTER INSERT ON pa_channel_entries WHEN NEW.kind='question' BEGIN
  INSERT INTO pa_decision_scope SELECT * FROM pa_decision_scope_source WHERE entry_id=NEW.id;
END;
CREATE TABLE pa_decision_answers (
  viewer TEXT NOT NULL, request_key TEXT NOT NULL, entry_id TEXT NOT NULL UNIQUE,
  payload_hash TEXT NOT NULL, receipt TEXT, PRIMARY KEY(viewer,request_key)
);
