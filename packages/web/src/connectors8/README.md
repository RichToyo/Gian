# 0.8 Automations and Connectors & MCP: endpoints and stubs

UI lane 2, step 3 (M6 and M7 UI). The views live in `src/automations8/` and
`src/connectors8/`. They call the Host only through the two adapters below.
When the endpoints land, rewire the adapter functions; the views do not
change.

## Existing endpoints used

| What | Endpoint | Where |
|---|---|---|
| Automation list (all statuses) | `GET /api/schedules?status=…` | `useScheduleList` |
| Automation detail and runs | `GET /api/schedules/:id`, `GET /api/schedules/:id/runs` | `useScheduleDetail` |
| Edit (0.7.7 trigger form + **Time zone**, C5) | `PATCH /api/schedules/:id` (`timezone` was always accepted; 0.7.7 pinned the system zone) | `DefinitionForm withTimeZone` |
| Run now, Pause, Resume, Archive | `POST /api/schedules/:id/{run,pause,resume,archive}` | `schedule.*` operations |
| Open run | the run's `target_session_id` + run id → `openExistingSession({ focusRunId })` | App `automationLinks` |
| Inbound bindings per bot | `GET /api/pa/bots/:id/connectors` | `useInboundBindings` |
| Issue, rotate or revoke an inbound token | the 0.7.7 connector tab (`POST /api/pa/bots/:id/connectors…`) | App `connectorLinks` |

## Gated calls (no Host endpoint yet)

The missing calls sit behind two typed adapters with capabilities. The App
uses the Host adapter (every capability `false`), so the UI gates instead of
pretending: buttons are disabled with the reason, nothing claims a result.
The harness (`&caps=mock`) and tests configure the fixture adapters, which
can do them, to exercise the intended behaviour.

| Adapter · capability | Expected endpoint (H row) | Host adapter today | Fixture adapter | File |
|---|---|---|---|---|
| `AutomationsApi.create` | `POST /api/schedules` (owner-created, target Bot or Session, Q9; M6.H) | `+ New` / `+ New for {bot}` disabled, with one line saying why. Agents still create schedules from their chat. | Creates into the served list; the list refreshes and selects it. | `automations8/automations-adapter.ts` |
| `AutomationsApi.remove` (C6) | `DELETE /api/schedules/:id` (M6.H) | `Delete…` stays in the ▾ menu, disabled, with the reason. Archive is separate and real. Nothing is hidden locally (the 0.8 lane-2 "archive then hide" stand-in is gone). | Removes it; the row leaves only after the call resolves. Failure keeps it and shows a toast. | `automations8/automations-adapter.ts` |
| `ConnectorsApi.capabilities.mount` (I3) | Host-owned registry + mounts (M7.H1) | Registered MCPs read **Configured** / "Configured · not mounted"; the coverage summary says agents get Gian Built-in MCP only. | Registered MCPs count as mounted on every active agent. | `connectors8/connectors-adapter.ts` |
| `ConnectorsApi.checkHealth` | `POST /api/connectors/:id/health` (M7.H2) | Check health disabled for registered MCPs; no recorded health is shown (it would be stale or invented). Gian Built-in MCP answers locally. | Probes the record (an http server on 127.0.0.1:7801 is down, everything else alive). | `connectors8/connectors-adapter.ts` |
| `ConnectorsApi.test` | `POST /api/connectors/:id/test` (M7.H2) | Test disabled, with the reason. | Calls the first tool (or lists tools). | `connectors8/connectors-adapter.ts` |

## Host-backed registry

| What | Endpoint | Behaviour | File |
|---|---|---|---|
| MCP registry: `useMcpRegistry`, `addMcpEntry`, `setMcpEnabled`, `removeMcpEntry` | `GET/POST/PATCH/DELETE /api/connectors` | Persisted by Go Host. Only env variable **names** are kept, never values. | `connectors8/connectors-adapter.ts` |
| Per-bot MCP opt-out: `isMcpOn`, `setMcpOn` | `PUT /api/pa/bots/:id/mcp-opt-outs` and `bot.mcpOptOuts` | Stored by Go Host and hydrated on load. | `connectors8/connectors-adapter.ts` |
| Gian Built-in MCP tool list | the Host's built-in MCP manifest | A fixed sample list for the config tab. | `connectors8/connectors-adapter.ts` |

I3 also removed the per-agent MCP inventory (the old Settings › MCP servers
view). v0.8.2 (WS-1b) removed the legacy Agent customizations view (skills,
hooks and rules) and its link from this page.

## How entries combine

- **Official · Built-in:** Gian Built-in MCP (always on, no opt-out), Browser Use (live driver status, enable/disable, tools, and per-bot opt-outs), then the reserved Computer Use slot ("Coming soon").
- **Registered to Gian:** registry MCPs, plus inbound bindings grouped by name across bots (C7: one connector, many bots). An inbound binding with the same name as a registry MCP becomes one entry with both capabilities (`[Inbound][MCP]`).
- **R6-D11:** the "Company IM" connector sample from the mock is renamed **Team chat bridge** in the harness fixtures and placeholders, so it isn't mistaken for native Company IM enrollment.
