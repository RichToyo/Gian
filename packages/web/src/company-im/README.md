# Company IM adapter (`packages/web/src/company-im`)

The company IM UI reads and writes only through `CompanyImApi` (`api.ts`).
Components use the hooks in `provider.tsx` (`useImStatus`, `useImConversations`,
`useImMessages`, `useImAction`, …) and never call `fetch` for company IM.

| File | Role |
|---|---|
| `types.ts` | Web-local copies of the Host shapes (S3 / S5 / S6), plus UI-only shapes for the stubbed operations |
| `errors.ts` | `ImResult`, the Host error codes, `UNSUPPORTED`, user-facing messages (R6-D3, R6-D9) |
| `api.ts` | The `CompanyImApi` interface, paging and selection rules |
| `http.ts` | Implementation over the Host's loopback `/api/im/*` routes |
| `mock.ts` + `fixtures.ts` | In-memory implementation with a sample company |
| `server-address.ts` | The as-you-type server address check (R6-D4) |
| `provider.tsx` | The single injection point and the hooks |

## Picking the implementation

`companyImApi()` returns the HTTP adapter unless `configureCompanyImApi(api)` was
called before the first render (the harness does this with the mock), or a
subtree is wrapped in `<CompanyImProvider api={…}>` (tests). Rewiring to new
endpoints means changing `http.ts` only.

## Host routes used (read from the Host branches, not imported)

| Method | Route | Branch |
|---|---|---|
| `status` | `GET /api/im/status` | S3 `feat/0.8-im-enrollment-api` @ 8524700 |
| `enroll` | `POST /api/im/enroll` `{server_url, enrollment_code, device_label}` | S3 |
| `bots` | `GET /api/im/bots` | S5 `feat/0.8-im-bot-lifecycle` @ 995264d |
| `publishBots` | `POST /api/im/bots/publish` `{local_bot_ids, confirmed: true}` | S5 |
| `reconcileBots` | `POST /api/im/bots/reconcile` `{local_bot_ids}` | S5 |
| `disconnect` | `POST /api/im/disconnect` `{}` | S5 |
| `unenroll` | `POST /api/im/unenroll` `{confirmed: true}` | S5 |
| `members` | `GET /api/im/members` | S6 `feat/0.8-im-room-reads` @ 6b31dca |
| `conversations` | `GET /api/im/conversations?before_id\|after_id&limit` | S6 |
| `conversation` | `GET /api/im/conversations/:id` | S6 |
| `messages` | `GET /api/im/conversations/:id/messages?…` | S6 |
| `thread` | `GET /api/im/conversations/:id/threads/:rootId?…` | S6 |
| `markRead` | `POST /api/im/conversations/:id/read` `{last_read_message_id}` | S6 |
| `reactions` | `GET /api/im/conversations/:id/messages/:messageId/reactions` | Current Go Host |
| `react` | `POST /api/im/conversations/:id/messages/:messageId/reactions` `{emoji, on}` | Current Go Host |

Paging: at most one of `before_id` / `after_id`, `limit` an integer 1–100,
default 50 (always sent). A bad page or id fails with `INVALID_ARGUMENT` before
any request.

## Stubbed: no Host route yet

The HTTP adapter answers these with `{ ok: false, error: { code: 'UNSUPPORTED', operation } }`
and makes no request. The mock implements them in memory.

| Operation | What the UI needs |
|---|---|
| `send` | Human send in a room or thread (+ "Also send to channel"), with `sent` / `pending` / `unknown` delivery |
| `edit` | Edit your own message |
| `searchMentions` | @ mention picker candidates (room members first) |
| `createChannel` | New channel with name, topic and members |
| `browseChannels`, `joinChannel` | Channels you can see but aren't in, and opting in to one |
| `addMembers`, `removeMember` | Channel membership |
| `openDm` | Open or create a human/bot DM |
| `home`, `setHomeDone` | The Home list (mentions, thread replies, needs you) and Done |
| `later`, `setLater`, `setLaterDone` | M4 Later: saved messages, Done / Completed |
| `drafts`, `saveDraft` | M4 Drafts: composers saved on the host as you type; Resume and discard |
| `forward` | M4 merged forward (≤ 50 messages + note). Rev 6 keeps forwarding local for company rooms, so the Host build hides it (`supports`) |
| `receipts`, `retryDispatch` | M2 receipt chips per Bot (local ladder 👀 🤔 🔨 🤖 🙋 ✅ ❌; remote 👀 🔨 ✅ ❌ plus Queued (#N) / Offline · Retry / Paused / Cancelled) and the working bar |

UI-only fields (mock only, not in S6): `ImMember.access = 'read_only'` and
`ImMessage.edited_at`.

## Errors

- `IM_UNAVAILABLE`, a failed fetch and an unreadable answer share one message (R6-D3).
- `connectionState: auth_failed` renders as one **Access ended** state for a revoked device and an offboarded account (R6-D9).
- Every other Host code keeps its own line (`failureMessage`).
