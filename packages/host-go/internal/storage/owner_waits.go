package storage

// What waits for the owner with a bot: read by the bots, the IM and the number on the Dock.

// LiveBackingSQL: a question (pa_asks ak) whose request, if it has one, still waits.
const LiveBackingSQL = `(NULLIF(ak.interaction_id,'') IS NULL OR EXISTS (
 SELECT 1 FROM proxy_interactions p WHERE p.id=ak.interaction_id AND p.status='pending'))`

// OpenAskSQL: a bot's question (pa_asks ak) that waits for the owner.
const OpenAskSQL = `ak.status IN ('pending','open') AND ` + LiveBackingSQL

// OwnerApprovalSQL: an approval (proxy_interactions i) of a bot (pa_bots b) or its Worker that
// waits for the owner and has no question of its own.
const OwnerApprovalSQL = `i.status='pending' AND (i.session_id=b.session_id OR (
 EXISTS (SELECT 1 FROM pa_assignments a WHERE a.session_id=i.session_id AND a.bot_id=b.id AND a.status IN ('running','active'))
 AND EXISTS (SELECT 1 FROM inbox_items WHERE id='approval:'||i.id AND status='pending')
)) AND NOT EXISTS (SELECT 1 FROM pa_asks ak WHERE ak.bot_id=b.id AND ak.interaction_id=i.id AND ` + OpenAskSQL + `)`
