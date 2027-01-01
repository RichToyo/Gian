# Steer delivery and reconnect status

The actual WebSocket commands are `message:send`, `message:steer`, and
`queue:send_now`; there are no `session:send` or `session:steer` aliases.
HTTP sends use `POST /api/sessions/{id}/messages` with `busy: "steer"`.

A steer uses `context.WithoutCancel` and an independent two-minute maximum
budget. A shorter explicit caller deadline remains a shorter budget. Closing
the originating window does not cancel the RPC or its accepted-input event.
Manager shutdown cancels the RPC and waits for active sends. After acceptance,
event persistence has its own five-second budget, including during shutdown.
Storage errors are returned rather than silently broadcasting an empty event.

All registered WebSocket handlers run outside the reader in a per-connection
FIFO, with at most 32 active ordinary workers across the hub. Each connection
can retain at most eight pending commands and two MiB of pending command data.
Overflow receives the explicit pre-dispatch code `SESSION_BUSY`. Stop has a
separate control worker, at most one per connection and 32 across the hub, so a
queued edit waiting on steer's session lock cannot strand Stop. Application
pings and transport pongs remain in the reader. Pending commands are discarded
on disconnect or shutdown. An active turn-dispatch command retains its worker
slot after disconnect and ends after its bounded RPC or Host shutdown; ordinary
commands keep connection cancellation. Writes use the existing synchronized
writer. Ordinary command order is preserved, each command's broadcasts precede
its result, and control results may precede blocked ordinary command results.

Only explicit local pre-dispatch errors or structured pre-acceptance rejections
permit retry. `RUNTIME_UNAVAILABLE`, `CANCELLED`, runtime/internal RPC failures,
unknown RPC errors, and unproven transport timeouts are ambiguous. A proven
zero-byte local `ErrPreDispatch` timeout is safe to retry. An ambiguous queued
attempt retains its durable claim, has a visible hold reason, and cannot be
selected by automatic promotion or another Send Now. Interaction responses use
the same conservative classifier and retain their response identity on ambiguity.

## Turn-ended semantics and frontend compatibility

`TURN_NOT_FOUND` always means that the target turn ended. A live steer becomes
one queued next-turn input, retaining its `send_id` and stable delivery linkage.
Send Now releases only its definitely unaccepted claim and keeps the existing
queue entry for the next turn. Host-side finishing/terminal checks use the same
queue fallback. Notification order before or after the rejection does not
change this outcome. No `user.steer` event is emitted for the missed turn.

Other explicit rejections, including `SESSION_BUSY`, stay rejections even if
turn completion is observed concurrently. There is no completion-dependent
conversion of those errors to success. This preserves #280's distinction:
rejected direct input can return to the draft; ambiguous input must not return
automatically; accepted/queued input remains represented by the Host. In the
turn-ended fallback there is a successful operation result and a canonical
`queue:updated` frame containing the same `send_id`, never a refusal plus a
second queued copy. Other connector error responses expose their exact code.

## Queue correlation

Serialized queue entries have an optional `send_id` string, matching the
existing send requests and transcript event metadata. It is omitted for legacy
entries without an ID. `queue:add` also accepts optional `send_id`. Existing
queue delivery snapshots retain the ID through claim reconciliation; no new
persistent table or message-content copy is introduced.

## Read-only delivery query

`GET /api/sessions/{id}/sends/{sendId}`

- `id`: existing session ID, scoped to this session.
- `sendId`: URL-encoded `send_id`, 1 to 200 bytes, no surrounding whitespace,
  NUL, carriage return or newline. Other query parameters are rejected.
- Authentication is mandatory, including when ordinary development reads allow
  unauthenticated access: a valid `Authorization: Bearer <session-token>` or
  `gian_session` cookie, or a valid configured `X-Gian-Desktop-Token`.
  Existing desktop token/origin and enabled web-auth requirements still apply.
- All responses, including authentication failures, have `Cache-Control: no-store`.
- `200` returns the following complete schema. Only the four required fields are always present. There are no message contents, attachment paths, origins or diagnostics.

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["send_id", "session_id", "status", "held"],
  "properties": {
    "send_id": { "type": "string", "minLength": 1 },
    "session_id": { "type": "string", "minLength": 1 },
    "status": { "enum": ["dispatching", "delivered", "queued", "held", "ambiguous", "rejected", "unknown"] },
    "held": { "type": "boolean" },
    "delivery_id": { "type": "string", "minLength": 1 },
    "queue_id": { "type": "string", "minLength": 1 },
    "turn_id": { "type": "string", "minLength": 1 },
    "turn_number": { "type": "integer", "minimum": 1 },
    "updated_at": { "type": "string" },
    "code": { "type": "string" }
  }
}
```

`delivered` means the provider acknowledged acceptance, not that it completed
its answer. `dispatching` awaits an outcome. `queued` waits for a turn; `held`
is a queue entry set aside without a retained attempt outcome. `ambiguous`
means acceptance is unconfirmed; `held: true` means its queue entry cannot
replay. `rejected` means the last attempt definitely failed before acceptance;
if `queue_id` is present, the existing queued input may still wait for a turn.
`unknown` means no retained evidence, including an absent ID, removed queued
input, expired/evicted record, or a completed attempt from before Host restart.
Unknown is never permission to retry automatically.

`updated_at` is an RFC3339Nano UTC time for tracked attempts, or the existing
SQLite UTC timestamp for a queue-only record. `code` is the last structured
connector or Host error code when one exists; no diagnostic message is returned.
An unknown ID still returns `200` with `status: "unknown"`; a missing session
returns `404`, invalid parameters `400`, unauthenticated requests `401`, and
storage errors `500`. Existing desktop origin rejection may return `403`.
The error body preserves the existing `{ "error": string }` contract.

Attempt metadata is kept in memory for at most 24 hours and at most 4,096
session/send-ID pairs across the Host. Old records are pruned during writes and
queries. It survives WebSocket reconnects, but does not survive Host restart.
The query reads live queue metadata from existing persisted snapshots after
tracker eviction or restart. It performs no delivery or queue writes. The
tracker stores no content; its keys and send IDs are length bounded.
