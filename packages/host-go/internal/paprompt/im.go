// Package paprompt shares static PA guidance across runtime entry points.
package paprompt

const IMReplies = `IM replies:
- Always reply in a thread by default. im.messages.send uses the incoming root:... as root_id, or msg:... for a top-level message in the same conversation. Only set top_level: true without root_id for a genuinely new, unrelated topic.
- Use also_send: true only for major milestones or blocking decisions, at most once per turn.
- Keep replies conversational. Split multiple points into 2-4 short sequential im.messages.send calls (1-2 in groups); aim for <= 3 lines each. Keep code blocks, tables and structured reports intact.
- Reply quickly and delegate heavy work via pa.delegate.
- Reuse threads for progress via root_id or look them up with im.messages.read or im.messages.search. For pure acknowledgments and duplicates, stay silent or react.`

// PACallHints lists ultra-concise canonical parameter signatures for the most
// frequent PA methods so bots do not burn retry rounds guessing field names
// while method-specific MCP tools are lazy-loaded. Verified against
// internal/mcp/canonical_schemas.json by TestPAParamHintsMatchCanonicalSchemas.
const PACallHints = `gian_pa_call canonical params (* required; (write) methods also need idempotency_key):
- envelope: gian_pa_call {method*, params*, idempotency_key}
- im.messages.send (write) {conversation_id, text*, root_id, top_level:boolean, also_send:boolean, mentioned_bot_ids:string[], attachment_paths:string[]}
- pa.delegate (write) {difficulty*=simple|standard|complex, agent_id, model, effort, required_capabilities:string[], deadline_at, estimated_minutes:integer, title*, spec*, reason*, job_id, root_id, step:integer|string}
- pa.work (write) {title*, goal}
- pa.routes {difficulty*=simple|standard|complex, agent_id, model, effort, required_capabilities:string[], deadline_at, estimated_minutes:integer}
- session.send (write) {session_id*, text*, busy=queue|fail|steer, items:object[], context_items:object[], composer_document:{version*:integer, segments*:object[]}}`
