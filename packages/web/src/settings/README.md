# 0.8 Settings view (M10): endpoints and stubs

The Settings full view (`SettingsView.tsx`, `SettingsNav`) is UI-only. It uses the Host endpoints that exist today. Values with no Host storage yet go through `prefs-adapter.ts`, a thin adapter over this browser's `localStorage` (key `gian.v08.prefs`). To move a value to the Host, rewire its getter and setter there; no page changes needed.

## Existing endpoints used

| UI | Endpoint |
|---|---|
| Appearance, Chat (I7 translation pair, `botExchangeCap`), General › More pages | The 0.7.7 `SettingsBody` pages: `settings.save` operation (`PATCH /api/settings`), translation and group-settings routes, unchanged |
| Avatar popover › Theme, Accent | `settings.save` with `{ theme }` / `{ accent }` |
| Avatar popover › Agent usage, Settings › Agents & Usage | `GET /api/agents/official-quota` (`loadOfficialQuota`), the AgentsView settings layout |
| Remote & Devices | The 0.7.7 `SettingsRemotePage` (remote settings controller) |
| Default Workspace (read) | `SystemConfig.workspace_root` |

## Stubbed (local only, `prefs-adapter.ts`)

| Value | Wanted from the Host |
|---|---|
| `defaultWorkspace` (an override of `workspace_root`) | A Default Workspace setting, for Panel 2's Open File and IM Terminal start folder and the File folder switcher |
| `pinnedFolders` | Pinned folders for the File folder switcher |
| `startView` (IM, Bots & Sessions, Last view) | Open-at-launch preference |
| `owner` (display name, avatar: Upload image at 256 × 256 or Default letter + 8 colours) | Owner profile and avatar storage (PRD §3.4) |

## Slots

`registry.ts` lists the sections. `registerSettingsPage(key, Component)` fills a section; the last registration wins.

- **Company IM** (lane 1): register a page for `'company-im'`, or add a SettingsBody page keyed `companyIm` (it maps to this section through `LEGACY_SECTION_HOME`). Until then the slot shows one line.
- **Automations** (M6) and **Connectors & MCP** (M7): filled by the `feat/0.8-ui-automations-connectors` step. Until then, Automations shows a slot that opens today's Automations view, and Connectors & MCP shows today's MCP servers page.
- Any other 0.7.7 SettingsBody page with no 0.8 section is listed under **General › More**.
