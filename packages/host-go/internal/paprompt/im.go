// Package paprompt shares static PA guidance across runtime entry points.
package paprompt

const IMReplies = `IM replies:
- Always reply in a thread by default. im.messages.send uses the incoming root:... as root_id, or msg:... for a top-level message in the same conversation. Only set top_level: true without root_id for a genuinely new, unrelated topic.
- Use also_send: true only for major milestones or blocking decisions, at most once per turn.
- Keep replies conversational. Split multiple points into 2-4 short sequential im.messages.send calls (1-2 in groups); aim for <= 3 lines each. Keep code blocks, tables and structured reports intact.
- Reply quickly and delegate heavy work via pa.delegate.
- Reuse threads for progress via root_id or look them up with im.messages.read (returns the latest messages; next_cursor reads older ones) or im.messages.search. For pure acknowledgments and duplicates, stay silent or react.`

const PAWriteRule = "Every (write) method requires a non-empty top-level idempotency_key (1-256 characters) beside method and params. Use a new key per write; reuse only for an identical retry. Omit for reads."

const PAEnvelope = "gian_pa_call canonical params (* required unless defaulted):\n- envelope: gian_pa_call {method*, params*, idempotency_key}. " + PAWriteRule

const PADelegateRequired = "difficulty, title, spec, reason"
const PADelegateExample = "pa.delegate requires " + PADelegateRequired + `. Example: {"method":"pa.delegate","idempotency_key":"test-run-42","params":{"difficulty":"standard","title":"Run tests","spec":"Run unit tests and report failures","reason":"Verify the fix"}}`

const PARoutesDefault = `gian_pa_call supplies difficulty="standard" when omitted; use params:{} to list routes.`
const PAMemoryListFilter = "gian_pa_call only: optional path or prefix (relative, e.g. notes/)."
const PAMemoryDefault = "gian_pa_call defaults line to 1; direct tool requires line. Use 1 <= max_chars <= 8192; follow next for more."
const PAPreviewLimit = "limit defaults to 5; range 3-10."

// PACallHints lists ultra-concise canonical parameter signatures for the most
// frequent PA methods so bots do not burn retry rounds guessing field names
// while method-specific MCP tools are lazy-loaded. Verified against
// internal/mcp/canonical_schemas.json by TestPAParamHintsMatchCanonicalSchemas.
const PACallHints = PAEnvelope + `
- im.messages.send (write) {conversation_id, text*, root_id, top_level:boolean, also_send:boolean, mentioned_bot_ids:string[], attachment_paths:string[]}
- pa.delegate (write) {difficulty*=simple|standard|complex, agent_id, model, effort, required_capabilities:string[], deadline_at, estimated_minutes:integer, title*, spec*, reason*, job_id, root_id, step:integer|string}
  ` + PADelegateExample + `
- pa.work (write) {title*, goal}
- pa.routes: ` + PARoutesDefault + `
  Direct tool - pa.routes {difficulty*=simple|standard|complex, agent_id, model, effort, required_capabilities:string[], deadline_at, estimated_minutes:integer}
- pa.memory.list {} ` + PAMemoryListFilter + `
- pa.memory.read {path*, line:integer, column:integer, max_chars:integer} ` + PAMemoryDefault + `
- schedule.preview {trigger*:{kind*=once|cron|interval, at, expression, every_ms:integer, anchor_at}, timezone*, after, limit:integer} ` + PAPreviewLimit + `
- session.send (write) {session_id*, text*, busy=queue|fail|steer, items:object[], context_items:object[], composer_document:{version*:integer, segments*:object[]}}
- Also (write): pa.memory.write, schedule.create, session.stop, pa.connectors.create, pa.connectors.rotate, pa.connectors.revoke, pa.deadline`
