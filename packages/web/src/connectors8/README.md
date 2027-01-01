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
| Which agent may use which server (v0.8.6) | `GET` and `PUT /api/mcp/agent-permissions` | `agent-permissions.ts` |
| On a Host without that (404): which servers a bot goes without | `PUT /api/pa/bots/:id/mcp-opt-outs`, `bot.mcpOptOuts` | `setMcpOn`, `isMcpOn` |
| Browser Use, Computer Use | `/api/browser-use/status`, `/api/connectors/computer-use` | `useBrowserUseStatus`, `computer-use-card.tsx` |
| Install the driver of Computer Use, remove it (where `install_supported`) | `POST` and `DELETE /api/computer-use/install` | `changeComputerUseInstall` |
| What sends events to a bot, its history and limits | `GET /api/pa/bots/:id/connectors` | `inbound.ts` `useInbound` |
| Bind a bot, with an end where `features.paLifecycleV2` (`ttl_seconds`, `max_events`) | `POST /api/pa/bots/:id/connectors` | `createBotConnector` |
| Rename, describe, icon, may it wake the bot | `PATCH /api/pa/bots/:id/connectors/:binding` | `updateBotConnector` |
| New token, unbind | `POST …/:binding/{rotate,revoke}` | `rotateBotConnector`, `revokeBotConnector` |
| Something changed | `connectors:changed` on the socket | `bots/connectors-changed.ts` |

### Files

- `ConnectorsPage.tsx`: the page, in the rail and in Settings, and `BotMcpSummary` for a bot's settings.
- `AddConnector.tsx`: "+ Add" in steps; also adds a bot or a server to what is there. `EditConnector.tsx`: one form for all parts of a connector. If one part can't be saved, the others are put back.
- The parts of a connector's page are in the row under its header: `InboundSections.tsx` (bots, events), `SendEvents.tsx` (the commands), `McpSections.tsx` (server, agents, tools).
- `AgentSwitches.tsx`: the entry "Agents" with every agent and server, and one server's agents on its own page. `agent-permissions.ts`: what they show, and what was off for a single bot before; `bot-switch-notice.ts` says that once over the app.
- `headers.ts`: the rows for headers, what is wrong with one, and what is sent.
- `connectors-adapter.ts`: the servers, what is known about each one, and the list the page shows. `inbound.ts`: what sends events, and the commands.

### Rules

- **A switch of an agent is the owner's wish** and nothing else. It is saved with the click; a refusal puts it back and says why. Whether the server is on for everybody, and whether it works, stands beside it, and the switch is grey then. The global switch is on the connector's page only.
- **One list or the other.** The Host with the switches of the agents doesn't look at the bots' any more, so nothing there shows or writes `mcpOptOuts`; an older one says 404, and its page is the one from before. The bots' old list stays in the Host for the way back. The Host calls Browser Use `browser`. Before v0.8.8 it lists no server at an address, so those have no switch.
- **No message for a changed switch.** The list is read with the servers, after a reconnect, and when the window is in front again, never on a timer.
- **Only what is known.** A state comes from an answer of the Host and carries its time. Without one the page says "Not checked" or "No event yet". A command that was only looked up is "Command found"; "Healthy" needs an MCP answer.
- **Checking starts nothing.** Only a click on Test starts the command, once, and the command is shown next to the button. Editing a server drops what was known about it.
- **An end** (`connector-ends.tsx`, v0.8.8): the Host ends a connector after its time or its last event, and every event it takes counts, heartbeats too. The page says what is left. One that ended stays in the list with its reason until somebody takes it off; nothing starts it again, so there is a new one in its place instead of a switch or a new token. Only live ones count as bots, names and places.
- **The token** is in the Host's answer to Add and New token, and in the state of the dialog that shows it. The operation store hands it out once (`operations/once.ts`). The commands read the file the Host wrote, so no command line contains a token.
- **One connector, many bots.** Bindings with the same name are one entry, and so is a server with that name. Each bot has its own token, history and wake switch.
- **What agents get** (`mounted`): servers at an address (streamable HTTP), which is what "+ Add" starts with, commands where the Host runs them (`features.stdioMcpGateway`), and SSE only with a word for it (`features.mcpSseServers`, one place: `takesSse`). A Host that leaves out one of these has the page say so before a command is typed, when it was added, beside a test that worked, and in the list. "+ Add" offers no SSE. On a Host without the switches of the agents, a bot's Workers don't get a command's tools.
- **The settings of a command** (`cwd`, `env`, `secret_env_keys`) are offered and sent only with `stdioMcpGateway`. A secret goes to the Host once, as `secret_env`: the registry here, the operations and every answer have only its name. Editing sends the names that stay, and a value only for one that was replaced.
- **Headers of a server at an address** (`headers`, `secret_header_keys`, `secret_headers`; `headers.ts`) have rows like the variables, only with `features.mcpHttpHeaders`. An older Host would leave them out and say nothing, so it is asked again right before a save that has some. `headers` goes whole; names nobody touched aren't sent at all. A name that sounds like a credential is secret and stays so, and a name the connection sets itself says why it can't be used. A secret that wasn't taken stays in the open form, and the servers are read again.
- **A change of an agent's switch** counts for an address from the agent's next session, for a command and Gian's own at once. The page says so.
- **A missing secret**: the Host leaves that server out of new sessions, which start without it, and says so only in its log. The connector's own check names it (`secret_unavailable`).
- A new shape of an answer starts in the Host: `internal/connector/web_contract_test.go` writes the answers these tests run on (`test/fixtures/connector-host-answers.json`).
- `harness/check-connectors.mjs` goes the whole way with a real Host in a temporary folder: add, paste what the page says, see the event, new token, unbind, test a server.
