# 0.8 Settings view (M10): endpoints and stubs

The Settings full view (`SettingsView.tsx`, `SettingsNav`) is UI-only. It uses the Host endpoints that exist today. Values with no Host storage yet go through `prefs-adapter.ts`, a thin adapter over this browser's `localStorage` (key `gian.v08.prefs`). To move a value to the Host, rewire its getter and setter there; no page changes needed.

## Existing endpoints used

| UI | Endpoint |
|---|---|
| Appearance (mode, one theme for both modes, saved themes, sidebar translucency) | `settings.save` (`PATCH /api/settings`) with `appearance_mode`, `app_theme`, `saved_themes` (a patch by id; null deletes one), `custom_theme` and `rail_scrims` for a theme that is tried out, `window_gradient`, `sidebar_translucency`, `frame_opacity` (null clears a key; a theme that locks translucency never sends the last two). `theme_shown` tells the Host once which of two old picks was on screen; `theme_note: null` closes the note about it. The Host writes `skin_light` / `skin_dark` from `app_theme` for older clients |
| Chat (I7 translation pair, `botExchangeCap`) and the other pages ported from the 0.7.7 `SettingsBody` (WS-3b) | `settings.save` operation (`PATCH /api/settings`), translation and group-settings routes, unchanged |
| Avatar popover › Appearance | `settings.save` with `{ appearance_mode }`; the theme row opens Settings › Appearance |
| Delegation (v0.8.8, only with `features.routingProfiles`): one agent's profile, and who would get a task | `GET /api/pa/routing-profiles`, `PUT` / `DELETE /api/pa/routing-profiles/{agentId}` (`delegation.save` reads the list first and sends the whole profile, `delegation.reset`), `GET /api/pa/routes` for the preview |
| Avatar popover › Agent usage, Settings › Agents & Usage | `GET /api/agents/official-quota` (`loadOfficialQuota`), the AgentsView settings layout |
| Default Workspace (read) | `SystemConfig.workspace_root` |
| Bot activity (v0.8.8, only with `features.paLifecycleV2`): how Gian's own tools work for the bots, all together | `GET /api/pa/telemetry?days=1..90` |

## Stubbed (local only, `prefs-adapter.ts`)

| Value | Wanted from the Host |
|---|---|
| `defaultWorkspace` (an override of `workspace_root`) | A Default Workspace setting, for Panel 2's Open File and IM Terminal start folder and the File folder switcher |
| `pinnedFolders` | Pinned folders for the File folder switcher |
| `startView` (IM, Bots & Sessions, Last view) | Open-at-launch preference |
| `owner` (display name, avatar: Upload image at 256 × 256 or Default letter + 8 colours) | Owner profile and avatar storage (PRD §3.4) |

## Slots

`registry.ts` lists the sections. `registerSettingsPage(key, Component)` fills a section; the last registration wins.

- **Automations** (M6) and **Connectors & MCP** (M7): filled by the `feat/0.8-ui-automations-connectors` step. Until then, Automations shows a slot that opens today's Automations view, and Connectors & MCP shows today's MCP servers page.
