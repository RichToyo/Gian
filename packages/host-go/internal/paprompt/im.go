// Package paprompt shares static PA guidance across runtime entry points.
package paprompt

const TypedTools = `Prefer the session's typed PA tools. Pass fields directly, without method or params.
- IM uses im_send, im_read and im_find. im_read returns newest-first. Pass next_cursor as cursor with the same conversation_id and root_id for older messages.
- Use worker_routes, worker_delegate (difficulty, title, spec, reason), worker_status and worker_control (send, update, stop or archive with session_id). Set archived to true to archive or false to restore.
- Use work_manage with action create, progress, finish or cancel. Pass job_id for existing work. Ask with owner_ask, set a deadline with timer_set or automate with schedule_manage (archive with schedule_id).
- Use memory_list, memory_read and memory_write for durable notes. When retrieved memory belongs to an unrelated or out-of-scope project, scenario, or person, silently ignore it and never mention or explain in your reply that an unrelated old rule does not apply.
Writes automatically deduplicate retries of the same call. Supply idempotency_key for retries with a new call ID.
Use gian_pa_call for advanced methods or compatibility when a typed tool is unavailable. Never use a global gian-tool or external gian_call.`

const LegacyHost = "Legacy hosts without typed PA tools\nUse only the session's Gian MCP host service via gian_pa_call for Gian methods. Never use a global gian-tool or external gian_call. If gian_pa_call is missing, report the blocker instead of falling back."

const IMReplies = `IM replies:
- Always reply in a thread by default. im_send uses the incoming root:... as root_id, or msg:... for a top-level message in the same conversation. Only set top_level: true without root_id for a genuinely new, unrelated topic.
- Use also_send: true only for major milestones or blocking decisions, at most once per turn.
- Keep replies conversational. Split multiple points into 2-4 short sequential im_send calls (1-2 in groups); aim for <= 3 lines each. Keep code blocks, tables and structured reports intact.
- Reply quickly with im_send. Ordinary assistant text is not delivered to IM. Delegate heavy work via worker_delegate.
- Reuse threads for progress via root_id or look them up with im_read or im_find. For pure acknowledgments and duplicates, stay silent or react.`

const AckDelivered = "[The owner already received a short acknowledgement. Do not send another. Still deliver the answer.]"

const QuickAck = "Quick-ack rule: after worker_delegate succeeds, send your brief owner acknowledgment in the same turn. Use im_send for IM and a direct reply for non-IM turns. End the turn instead of running extra serial rounds before replying."

const PAWriteRule = "Writes generate a key per call by default. Supply a top-level idempotency_key (1-256 characters) to retry an identical write across calls. Omit for reads."

const PAEnvelope = "gian_pa_call canonical params (* required unless defaulted):\n- envelope: gian_pa_call {method*, params*, idempotency_key}. " + PAWriteRule

const PADelegateRequired = "difficulty, title, spec, reason"
const PADelegateExample = "pa.delegate requires " + PADelegateRequired + `. Example: {"method":"pa.delegate","idempotency_key":"test-run-42","params":{"difficulty":"standard","title":"Run tests","spec":"Run unit tests and report failures","reason":"Verify the fix"}}`

const PARoutesDefault = `gian_pa_call supplies difficulty="standard" when omitted; use params:{} to list routes.`
const PAMemoryListFilter = "gian_pa_call accepts optional path or prefix (relative, e.g. notes/)."
const PAMemoryDefault = "gian_pa_call defaults line to 1; direct tool requires line. Use 1 <= max_chars <= 8192; follow next for more."
const PAConnectorList = "Use gian_pa_call with params:{} only. No filter parameters."
const PAPreviewLimit = "limit defaults to 5; range 3-10."

// PACallHints lists ultra-concise canonical parameter signatures for the most
// frequent PA methods so bots do not burn retry rounds guessing field names
// while method-specific MCP tools are lazy-loaded. Verified against
// internal/mcp/canonical_schemas.json by TestPAParamHintsMatchCanonicalSchemas.
const PACallHints = PAEnvelope + `
- im.messages.send (write) {conversation_id, text*, root_id, top_level:boolean, also_send:boolean, mentioned_bot_ids:string[], attachment_paths:string[]}
- pa.delegate (write) {difficulty*=simple|standard|complex, agent_id, model, effort, tags:string[], required_capabilities:string[], deadline_at, estimated_minutes:integer, title*, spec*, reason*, job_id, root_id, step:integer|string}
  ` + PADelegateExample + `
- pa.work (write) {title*, goal}
- pa.routes: ` + PARoutesDefault + `
  Direct tool - pa.routes {difficulty*=simple|standard|complex, agent_id, model, effort, tags:string[], required_capabilities:string[], deadline_at, estimated_minutes:integer}
- pa.memory.list {} ` + PAMemoryListFilter + `
- pa.memory.read {path*, line:integer, column:integer, max_chars:integer} ` + PAMemoryDefault + `
- pa.connectors.list {} ` + PAConnectorList + `
- schedule.preview {trigger*:{kind*=once|cron|interval, at, expression, every_ms:integer, anchor_at}, timezone*, after, limit:integer} ` + PAPreviewLimit + `
- session.send (write) {session_id*, text*, busy=queue|fail|steer, items:object[], context_items:object[], composer_document:{version*:integer, segments*:object[]}}
- Also (write): pa.memory.write, schedule.create, session.stop, session.archive, pa.job.cancel, schedule.archive, pa.connectors.create, pa.connectors.rotate, pa.connectors.revoke, pa.deadline`
