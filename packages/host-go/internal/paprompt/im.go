// Package paprompt shares static PA guidance across runtime entry points.
package paprompt

const IMReplies = `IM replies:
- Always reply in a thread by default. im.messages.send uses the incoming root:... as root_id, or msg:... for a top-level message in the same conversation. Only set top_level: true without root_id for a genuinely new, unrelated topic.
- Use also_send: true only for major milestones or blocking decisions, at most once per turn.
- Keep replies conversational. Split multiple points into 2-4 short sequential im.messages.send calls (1-2 in groups); aim for <= 3 lines each. Keep code blocks, tables and structured reports intact.
- Reply quickly and delegate heavy work via pa.delegate.
- Reuse threads for progress via root_id or look them up with im.messages.read or im.messages.search. For pure acknowledgments and duplicates, stay silent or react.`
