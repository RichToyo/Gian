# Automations and Connectors: what talks to the Host

The views are in `src/automations8/` and `src/connectors8/`. The Host's side of
the connectors is written down in `docs/connectors-custom-api.md`.

## Automations

| What | Endpoint | Where |
|---|---|---|
| List (all statuses) | `GET /api/schedules?status=…` | `useScheduleList` |
| Detail and runs | `GET /api/schedules/:id`, `GET /api/schedules/:id/runs` | `useScheduleDetail` |
| Create, for a bot or a session | `POST /api/schedules` | `automations8/automations-adapter.ts` |
| Edit, with its time zone | `PATCH /api/schedules/:id` | `DefinitionForm withTimeZone` |
| Run now, Pause, Resume, Archive | `POST /api/schedules/:id/{run,pause,resume,archive}` | `schedule.*` operations |
| Delete for good | `DELETE /api/schedules/:id` | `automations8/automations-adapter.ts` |
| Open a run | the run's `target_session_id` + run id | App `automationLinks` |

Tests and the harness can configure `AutomationsApi` with one that works in memory.

## Connectors

A connector does one or both of two things. **Events**: a script or a service
tells bots what happened. **MCP**: agents get a server's tools.

| What | Endpoint | Where |
|---|---|---|
| The MCP servers, and Gian's own tools | `GET /api/connectors` | `useMcpRegistry` |
| Add, edit, switch on or off, remove one | `POST /api/connectors`, `PATCH` and `DELETE /api/connectors/:id` | `addMcpServer`, `updateMcpServer`, `setMcpEnabled`, `removeMcpServer` |
| Check: is the command there, does the address answer | `POST /api/connectors/:id/health` | `checkConnector` |
| Test: connect once and list the tools | `POST /api/connectors/:id/test` | `testConnector` |
| Which servers a bot goes without | `PUT /api/pa/bots/:id/mcp-opt-outs`, `bot.mcpOptOuts` | `setMcpOn`, `isMcpOn` |
| Browser Use, Computer Use | `/api/browser-use/status`, `/api/connectors/computer-use` | `useBrowserUseStatus`, `computer-use-card.tsx` |
| Install the driver of Computer Use, remove it (where `install_supported`) | `POST` and `DELETE /api/computer-use/install` | `changeComputerUseInstall` |
| What sends events to a bot, its history and limits | `GET /api/pa/bots/:id/connectors` | `inbound.ts` `useInbound` |
| Bind a bot | `POST /api/pa/bots/:id/connectors` | `createBotConnector` |
| Rename, describe, icon, may it wake the bot | `PATCH /api/pa/bots/:id/connectors/:binding` | `updateBotConnector` |
| New token, unbind | `POST …/:binding/{rotate,revoke}` | `rotateBotConnector`, `revokeBotConnector` |
| Something changed | `connectors:changed` on the socket | `bots/connectors-changed.ts` |

### Files

- `ConnectorsPage.tsx`: the page, in the rail and in Settings, and `BotMcpSummary` for a bot's settings.
- `AddConnector.tsx`: "+ Add" in steps; also adds a bot or a server to what is there. `EditConnector.tsx`: one form for all parts of a connector. If one part can't be saved, the others are put back.
- The parts of a connector's page are in the row under its header: `InboundSections.tsx` (bots, events), `SendEvents.tsx` (the commands), `McpSections.tsx` (server, agents, tools).
- `connectors-adapter.ts`: the servers, what is known about each one, and the list the page shows. `inbound.ts`: what sends events, and the commands.

### Rules

- **Only what is known.** A state comes from an answer of the Host and carries its time. Without one the page says "Not checked" or "No event yet". A command that was only looked up is "Command found"; "Healthy" needs an MCP answer.
- **Checking starts nothing.** Only a click on Test starts the command, once, and the command is shown next to the button. Editing a server drops what was known about it.
- **The token** is in the Host's answer to Add and New token, and in the state of the dialog that shows it. The operation store hands it out once (`operations/once.ts`). The commands read the file the Host wrote, so no command line contains a token.
- **One connector, many bots.** Bindings with the same name are one entry, and so is a server with that name. Each bot has its own token, history and wake switch.
- **What agents get** (`mounted`): servers at an address (streamable HTTP), which is what "+ Add" starts with, and commands where the Host runs them (`features.stdioMcpGateway`). The Host leaves out SSE, and an older one commands too; the page then says so before a command is typed, when it was added, beside a test that worked, and in the list. A bot's Workers never get a command's tools.
- **The settings of a command** (`cwd`, `env`, `secret_env_keys`) are offered and sent only with `stdioMcpGateway`. A secret goes to the Host once, as `secret_env`: the registry here, the operations and every answer have only its name. Editing sends the names that stay, and a value only for one that was replaced.
- A new shape of an answer starts in the Host: `internal/connector/web_contract_test.go` writes the answers these tests run on (`test/fixtures/connector-host-answers.json`).
- `harness/check-connectors.mjs` goes the whole way with a real Host in a temporary folder: add, paste what the page says, see the event, new token, unbind, test a server.
