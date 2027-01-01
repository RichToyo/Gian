# Changelog

This file records user-facing changes in published Gian builds. It is updated
whenever a version is packaged and tagged for release; local test packages are
not listed.

Releases through 0.5.5 were unsigned macOS Apple Silicon beta builds. Version
0.6.0 establishes the Developer ID signed and Apple-notarized stable channel.

## [0.8.8] - 2027-01-02

### Added

- Multi-window tear-off tab support with Browser, Files, and Terminal panels, cross-window tab dragging, first-press background tab drag, main window bounds and terminal restoration, and whole-frame large terminal replay.
- Structured Personal Assistant Memory system with SQLite claims, FTS5 search, full-chain active forgetting (including on-disk WAL, FTS5, and page erasure), isolated hidden maintenance sessions, and the Memory Facts UI.
- Global Agent Delegation routing profiles, plan weights, quota-aware human-readable route preview, and the Settings > Agents > Delegation UI.
- Proxy Host foundation with Streamable HTTP MCP custom and Keychain-backed secret headers, per-agent MCP toggles, Custom Launch for all nine agents, and read-only macOS system proxy status.
- Personal Assistant work-item lifecycle observability, Bot activity telemetry, hollow-dot idle task status, and auto-expiring or max-event connectors with deduplication and auto-canceling deadlines.

### Changed

- Single-use S1 warm standby pool and visible quota and auto-mode notices for clearer session routing feedback.

### Fixed

- Fixed host steer and WebSocket connection reliability, restored rejected-steer text back into the composer, and tightened approval credential redaction to preserve paths while redacting here-strings and backslash continuations.

## [0.8.7] - 2026-12-31

### Added

- System and IM notifications overhaul with a unified Dock unread badge, per-conversation mute controls, and quiet completion for spawned child sessions while preserving approval alerts.
- Quick first reply model and thinking selection for Claude Code, Codex, Antigravity, and Kimi. Quick first reply appears when the full answer takes longer (typically about 3.4-5.2 s on Claude Code and 6-9 s on Codex; Antigravity cold-start latency currently exceeds the 10 s window in 0.8.7).

### Changed

- Minimalist Personal Assistant context harness that sends role, instructions, and memory context once per session and omits redundant context on unchanged turns.
- Faster macOS screenshot capture using native capture without a PNG disk round-trip, revealing the active display under the pointer immediately.
- Faster macOS arm64 release packaging with improved workflow caching and draft asset uploads.

### Fixed

- Bot thinking options now match the selected model and are preserved across non-default models without silent drops, and Antigravity host-only skills rejection and sanitized Quick first reply failure diagnostics are fixed.
- Fixed Agent Browser page opening, hidden-page clicks and key events, and idle helper cleanup after 10 minutes.
- Left ordinary words after `token` readable in approval prompts, indexed `user.steer` turns in session search with accurate nested fork anchor turn IDs, and fixed Browser tab-hover briefly hiding the page.

## [0.8.6] - 2026-12-30

### Added

- Support for ZCode, MiniMax Code, and Pi agents (installable once published to the official Proxy Catalog), with account/region sign-in choices, clear signed-out notices, and unified per-agent MCP permissions under Connectors.
- Assistant quick-reply mode (`off` | `ack`), request status tracking with Retry, typed PA MCP tools with deterministic auto-idempotency, and local PA telemetry.
- Slack Bridge workspace management card with bidirectional channel, member, and bot sync controls.
- Browser activity indicators and virtual cursor overlay showing when an agent is working in Gian Browser without stealing focus.

### Fixed

- Fixed a Host writer-lock deadlock after cancelled or failed worker follow-up transactions and hardened writer-lock release paths across the Go Host.
- Fixed approval buttons (`Approve for session` and `Deny`) across Codex, ZCode, MiniMax Code, and other agents so every button sends the decision shown.
- Fixed steering into a running turn hiding the original question, restored message ordering after reconnects, and fixed Browser bounds and traffic-light alignment across interface zoom levels (80%-150%).
- Hardened tool secret redaction, long command approval previews, post-restart session recovery, and connector interaction ID uniqueness.

## [0.8.5] - 2026-12-29

### Changed

- Updated the conversation layout, sidebars and composer, and added in-app file previews.
- Improved recovery when a stream fails or the desktop reconnects to the Host.

## [0.8.4] - 2026-12-24

### Added

- **Themes.** Apply a window gradient to any skin, edit a custom palette, or try Surprise me. Share a theme and import it on another device.
- **Conversations.** Open Members and Search in side panels, jump between search results, and spot mentions in the composer, message previews and forwarded quotes. Thumbs-down reactions now work in Gian and Slack.
- **Browser.** The panel has a new address bar, page icons, a loading indicator and quick actions. Switch tabs from the keyboard even when the page has focus.
- **Assistant feedback.** Evaluation traces link messages to turns and record feedback without storing credentials.

### Changed

- **Tool access.** Computer Use and browser tools are available to all sessions by default, including delegated workers. Personal assistants can schedule work directly from channels and update their own sessions.
- **Accounts.** Removed GitHub sign-in and Company IM. Hosts with a retired enrollment now fall back to local messaging.
- **Agents.** Antigravity supports custom launch arguments. The desktop app no longer bundles proxies. Before resuming saved sessions, go online and install any missing providers in Settings > Agents.

### Fixed

- **Slack Bridge.** Fixed owner attribution, history timestamps and legacy DM imports. Gian sanitizes app names, supports non-ASCII channel names, sends captions with files and fills missing bot avatars from Slack.
- **Bots and messages.** New session stays in front when opened from Bots. Pasted text persists as a plain-text attachment. Deleting a bot clears cached membership and archives its remaining work and schedules.
- **Reliability.** Assistants acknowledge requests sooner and get clearer hints for missing parameters. Messages sent as a turn ends are queued instead of lost. The updater retries transient network failures, and runtime extraction validates archive metadata.

## [0.8.3] - 2026-12-23

### Added

- **Slack across hosts.** Manage per-bot Slack apps in traditional Messages mode from Settings > Slack Bridge, now visible by default. The Manifest API manages app setup with `groups:write`. Gian discovers Slack channels, backfills history and threads, and creates private channels in either direction with automatic invitations.
- **Slack conversations.** A lone bot responds without an @mention. With two or more bots, mention the one you want. Remote Slack bots appear in autocomplete with their avatars. Gian deduplicates events across bots and uploads files as the owner (`xoxp-`) with HTTP/1.1 retries and bot-token (`xoxb-`) fallback. Image-only sends no longer post a redundant text message.
- **Computer Use.** The native `cua-driver` MCP server replaces custom JXA automation. Gian's MCP Gateway offers 27 curated `cua_*` desktop tools in private DMs only. Press Cmd+Shift+Esc to abort immediately.
- **Appearance and links.** Choose from 32 skins, including 12 new Slack-inspired gradients such as Sky Blush. Option+Click opens links externally. File Preview now supports absolute paths outside the workspace through `GET /api/files/content` and `/raw`.

### Changed

- **Menu bar.** Simplified the panel and removed Todo and the tray badge. Official Quota refreshes periodically for the menu bar and `pa.routes`.
- **Proxy Catalog.** The signed Catalog now needs only `catalog.json` and `catalog.sig`. Backward-compatible sync downloads directly from `releases/latest/download` to avoid GitHub API rate limits. An offline notice confirms when bundled proxies are ready. The simpler ProxyDetail view includes built-in agent logos.
- **Performance.** Improved IM history loading and tab drag reordering for smoother 60 fps interaction.

### Fixed

- **Usage and tasks.** Multi-agent totals now distinguish active tokens from cache reads. A stale `awaiting_reply` state no longer blocks `pa.finish` after a worker replies.
- **Avatars and Threads.** Switching between Upload and Letter preserves the uploaded avatar. Five-line thread previews fade at the bottom without clipping list numbers.
- **Testing and security.** Go tests share an in-memory Keychain mock. Updated `es-toolkit` to 1.54.0 for GHSA-mc5p-3gj7-h877.

## [0.8.2] - 2026-12-22

### Changed

- **Managed runtimes.** Updated Claude Code to 2.1.354, Codex to 0.179.0, Kimi to 2.10.2, Grok to 1.0.116, DeepSeek Harness (DSH) to 0.3.0-rc.4 with Bridge 0.1.15, and Antigravity to 1.6.1.
- **Appearance.** Choose from 20 curated, all-in-one theme skins in Settings > Appearance. Pick Light and Dark skins independently and let System switch between them. Gian migrates existing accent choices automatically.
- **Settings.** Search a flat list of top-level pages or open them directly with deep links. The obsolete Remote & Devices page and the legacy Skills and MCP screens under Connectors have been removed.
- **Agents.** Edit launch commands and environment variables with placeholders for secrets. All six Go proxies (Antigravity, Claude Code, Codex, DeepSeek, Grok, and Kimi) remain bundled and available offline. ZCode is removed. Agents can install verified updates from Gian-Proxies. Check installation dates and roll back to a previous version from the same page.
- **Chat and IM.** App controls and chat now use the native system font. Threads is back in the streamlined IM sidebar, with grouped messages and a simpler hover toolbar. Bots and Sessions share a common layout, and worker transcripts open in a read-only view.
- **File Preview.** The redesigned Open in menu offers the default app, Finder, Terminal, and configured editors without clipping the menu.

### Fixed

- **macOS menu bar.** A non-activating `NSPanel` and corrected `skipTransformProcessType` handling preserve the Dock indicator and Mission Control grouping while opening the panel on the active Space.
- **Browser.** The embedded `WebContentsView` no longer covers menus, popovers, or dialogs.
- **Personal Assistant.** Direct messages and channel turns now retain separate origins so replies stay in the right conversation.
- **GitHub.** Catalog sync checks recent releases first and downloads up to eight assets at once. It preserves broker errors on fallback and no longer treats every HTTP 403 as a rate limit. Direct downloads respect macOS system proxy settings. Agents allows 90 seconds for sync and retries installs with the refreshed catalog. GitHub Connect is optional in GianDev.
- **Runtime installation.** The Go Host now handles PAX and GNU tar metadata when extracting runtime archives.

## [0.8.1] - 2026-12-20

### Added

- **Gian-IM Admin Console v1 (`packages/im-web`).** Added the Hearth-styled Admin Console served at `/im/` with five sections (Overview & Health, Hosts & Enrollment, Bot Employees, Channels/DMs & Storage, Account & Security), a Needs attention queue, a Cmd-K/Ctrl-K command palette, Hearth sign-in/TOTP/first-time setup flows, and disk-backed member and bot avatar image rendering.

### Fixed

- **PA full-access and owner IM channel tools.** Resolved Go proxy full-access options cleanly across bundled proxies and preserved full-access and browser tools for owner IM channels under Model A.
- **IM V2 unread badges, read-cursor mentions, and followed threads.** Cleared read-cursor mention badges accurately across Home and sidebar views, prevented thread replies from sticking sidebar unread badges by emitting immediate read updates, and added automatic followed-thread discovery.
- **Bot rename sync, per-host opt-in, and IM V2 reliability.** Wired bot rename UI and IM profile sync, enforced per-host opt-in channel joins and real bot `dm_visibility` flags, fixed V2 wake image forwarding and wake attachment context cancellation, resolved IM V2 translation scopes, and added an auth circuit breaker with backoff to break 401 reconcile tight loops.

## [0.8.0] - 2026-12-19

### Added

- **Go Host and six bundled Go proxies at `0.8.0`.** The production macOS app runs on the Go Host with six bundled Go proxies — Antigravity, Claude, Codex, DeepSeek Harness, Grok, and Kimi — sorted alphabetically in the proxy catalog with hot-update support, DeepSeek Harness `0.3.0-rc.3` alignment, Antigravity `1.5.31`/`1.5.32` pinning, Claude Gian MCP lease and turn permission fixes, and the bundled Node runtime required by JavaScript-based provider CLIs.
- **Gian-IM V2 unified core (default ON) with Dynamic A+ offline queue.** Replaced the legacy IM runtime with the unified `Gian-IM` V2 SDK (with `GIAN_IM_V2_ENABLED=0` fallback), featuring local-only SQLite and remote Company IM parity, Dynamic A+ SQLite offline queueing for local-host conversations with automatic replay on reconnect, full message edits and deletes, end-to-end file and image attachments, emoji reactions, read cursors, and live receipt working indicators (`picked_up`, `thinking`, `working`, `delegating`, `needs_you`, `done`, `failed`).
- **IM-only Remote Web PWA (`/im/`) and two-way sync.** Added the standalone `/im/` Remote Web shell and PWA with single-user company admin controls, interactive AskCard workflows, and Desktop <-> `Gian-IM` two-way sync across realtime updates, threads, pagination, read acknowledgements, profile/avatar sync, reactions, and remote conversation discovery.
- **Built-in Browser Use (`agent-browser 0.45.1`) and macOS Computer Use.** Added built-in Browser Use powered by the bundled `agent-browser 0.45.1` runtime with local CDP integration, plus macOS Computer Use with a dedicated Screen Recording and Accessibility permission flow and a local `0600` broker socket.
- **Go Host PA parity, steer/queue orchestration, and 84-tool MCP catalog.** Completed Go Host Personal Assistant parity across routing, memory, MCP onboarding and credential injection, autonomous unified IM messaging, worker supervision (pushback, full-access, quiet workers, approvals, session schedules, pause/wake queue), bot home workspace fallback/editing, turn origin propagation, and `steer_or_queue` busy handling across an 84-tool MCP catalog.
- **Threads, Later, Drafts, ImageLightbox, and file preview UX.** Added Slack-style inline-reply Threads, a closable shared `Threads/Later/Drafts` tab at index 0, `ImageLightbox` previews for IM conversation images, native macOS `screencapture` region capture with pre-send composer previews, IM translation, clickable `file://` and `~/` local file previews/links, IM Start DM searchable bot picker, `Gian Security` system DM notices, and IM tab unread badges.

### Changed

- **0.8 interface redesign and Bots view improvements.** Updated navigation, inset sidebars, bot pages, settings, conversations, and Company IM layouts; consolidated the Bot inspector into 4 tabs (**Task** with job-grouped sections, **Plugin**, **Memory**, **Settings**); added icon-only Panel 1 top-right inspector tabs with hover tooltips; redesigned Bots & Sessions filtering with IM-triggered unread suppression; and brought the full Session composer (Stop button, attachments, folded pastes, context items) to Bot pages.
- **ZCode proxy removed and alphabetical proxy catalog.** Removed the deprecated ZCode proxy so the catalog cleanly presents the six maintained Go proxies in alphabetical order.
- **IM navigation, threads, and panel sizing.** Redesigned `ForwardedCard` in chronological order with parent context, styled `also send` thread broadcasts with parent reply counts, widened resizable sidebar and Panel 2 maximum widths, improved wide Markdown table layout, and cleaned up the IM composer footer.
- **Fast startup with live migration progress.** The desktop shell reports live Host startup and migration progress instead of blocking silently during first-launch upgrades.

### Fixed

- **IM reliability, latency, and media handling.** Eliminated repeated 5 MB `metadata_json` scans on the IM hot path; preserved owner unread cursors across re-enrollment; fixed `MarkRead` acknowledgements and integer unread counts; deduplicated bot handles in `PublishBots`; fixed end-to-end IM attachment upload/serving/hydration, translations, reactions, forward wakes, avatar precedence, and forward dialog layering over file previews.
- **PA steer, queue, and MCP credentials.** Allowed owner DMs to force-steer active `worker.*` event turns, restored PA bot charter/instructions/memory injection, fixed PA bot MCP credential minting under `RolePABot`, forwarded folded pastes and context items on bot/channel sends, and rendered `user.steer` events across transcripts and DM history.
- **Historical replies, composer formatting, and stability.** Unwrapped legacy v0.7 `__gian_event: 2` envelopes and hydrated v3 externalized artifacts across session and IM views; preserved newlines across Lexical <-> Markdown conversion and fixed Clear Formatting and ordered list alignment; fixed `PAEvent` wire serialization and added React `ErrorBoundary` wrappers; and eliminated 404 task requests for soft-deleted bots in historical channel membership.

### Upgrading

- **Automatic 0.7.9 to 0.8.0 migration with 30-day retention.** On first launch, Gian automatically migrates existing 0.7.9 data into 0.8.0 without requiring a manual reset, preserving bots, channels, local workspace state, and recent 30-day conversation and session history while keeping startup fast and non-destructive.
- **Seamless V1 to IM V2 upgrade.** Existing enrolled Company IM installations automatically resolve authoritative `company_id` via `GET /v1/me` on connect, and local-only V1 IM history is automatically imported read-only and idempotently into `im-v2.db` without mutating `gian-v2.db`.

## [0.7.9] - 2026-12-12

### Added

- **IM translation across Bot DM, Group Channel, and Thread.** Outgoing messages can now be auto-translated using your existing **Settings › Chat** translation preferences (with per-channel toggle and retry/send-original fallback), and incoming messages expose a manual **Translate** action with cached results persisted per scope.
- **IM message Copy button restored.** Messages across Bot DM, Group Channel, Thread, and BotChannel now provide a one-click **Copy** action.

### Fixed

- **Shared-channel Bot wake foreign-key error.** Fixed `FOREIGN KEY constraint failed` in `PaEngine.dispatchChannelTurn` when waking a bot in a shared channel by omitting synthetic `toolRequestId` values on channel turns and awaiting turn completion cleanly.
- **Connector root message text.** Removed the hardcoded `"Work started from a connector update."` placeholder root text; connector-triggered threads now display the actual response text or Worker task title instead.

### Upgrading

- **No Remote Server update required.** Gian 0.7.9 uses the existing Remote Protocol `1.10.0` and requires no Remote Server redeployment.
- **Database migrations and rollback.** Gian applies an additive SQLite schema migration (`121`, `im_translation_results` and `im_translation_preferences`) while preserving existing 0.7.8 bots, channels, conversations, and paired devices. Returning to 0.7.8 requires stopping Gian and restoring a complete pre-upgrade data directory backup.

### Known issues

- Restarting the Host while an active Worker is waiting for a native provider approval loses that pending approval (pre-existing since 0.7.3). Stale answers are rejected; inspect the Worker and request a fresh approval.
- On a cold start, the old 0.7.3 bot view may flash briefly before redirecting to the bot's DM.
- Thumbs-down (👎) is not offered as a reaction in the reaction picker.

## [0.7.8] - 2026-12-12

### Added

- **Multi-window quota UI with reset countdowns and non-flicker refresh.** Both the menu bar quota view and **Settings › Agents** now display all official quota windows with reset countdowns, expandable overflow windows, separate balance rows, per-row freshness status, and non-flicker manual refresh that keeps existing values visible while updating.
- **Live IM delivery feedback and explicit failure retry.** Bot direct messages and threads now show live queued and working delivery status while a bot processes your message, and surface the explicit failure reason with an inline **Retry** action if delivery fails.
- **Connector thread reuse and background DM thread binding.** Incoming bot connectors now accept an optional `thread_key` to keep related events inside the same DM thread, and background DM turns can bind an existing thread `root_id` in `pa.reply` and `pa.delegate`.

### Changed

- **Quota service reliability, SQLite persistence, and faster route inspection.** Official quota snapshots now persist in SQLite across Host restarts (hydrating stale-until-refreshed rows immediately), refresh on lifecycle events, avoid redundant provider quota probes with hardened Codex `account/read` handling, and expose quota data through faster `pa.routes` inspection.

### Fixed

- **Orphan session cleanup, unattached conflict self-healing, and PA delivery error fidelity.** The Host now cleans up late `session.create` orphan sessions, self-heals unattached session `CONFLICT` responses, and preserves underlying Personal Assistant delivery error details instead of masking them.

### Upgrading

- **No Remote Server update required.** Gian 0.7.8 uses the existing Remote Protocol `1.10.0` and requires no Remote Server redeployment.
- **Database migrations and rollback.** Gian applies an additive SQLite schema migration (`120`, `official_quota_snapshots`) while preserving existing 0.7.7 bots, channels, conversations, and paired devices. Returning to 0.7.7 requires stopping Gian and restoring a complete pre-upgrade data directory backup.

### Known issues

- Restarting the Host while an active Worker is waiting for a native provider approval loses that pending approval (pre-existing since 0.7.3). Stale answers are rejected; inspect the Worker and request a fresh approval.
- On a cold start, the old 0.7.3 bot view may flash briefly before redirecting to the bot's DM.
- Thumbs-down (👎) is not offered as a reaction in the reaction picker.

## [0.7.7] - 2026-12-10

### Added

- **Shared channels.** Create multi-bot channels from **Channels `+`**, add or remove members from the channel header, and control which paired devices can read each channel (channels start hidden on paired phones and browsers until granted). Messages without an `@` mention stay quiet with optional **Send to @Bot** chips; `@` mentions wake the named bots in shared FIFO order.
- **Bot exchange cap, threads, tasks, and reactions.** Bot-to-bot mentions in a channel pause automatically after a configurable global exchange cap (**Settings › Chat**, default 3) until you reset it with a new message. Channel threads appear in the right sidebar, **Status › Tasks** lets you cancel or reassign tasks whose origin was removed, and channel messages support owner-local emoji reactions (without waking bots).
- **Remote bots in local channels.** Pull existing opted-in bots from your other paired Gian desktop installs into local channels. Both the paired Gian controller (**Settings › Remote › Allow remote channels**) and each bot (**Bot settings › Allow in other Gians' channels**) default to off and must be enabled explicitly. Mentions pass through to the remote bot's session over your existing end-to-end encrypted Remote relay, relay uploaded images and folded pastes (up to 20 MiB) while keeping local disk file paths as local-only notices without copying files, show live queue position (`Queued (#N)`) and fast-fail offline recovery (`Offline · Retry` after a 5-second grace without auto-queuing), surface a remote bot's pending approval as **waiting for owner** (without exposing approval details), and sync missed messages on reconnect with a **History truncated** notice if older outbox entries expired.

### Fixed

- **DM notifications survive restarts.** Clicking a bot DM reply notification after restarting Gian now still opens the DM conversation or thread in the right sidebar.
- **Chat font family applies to messages.** The **Chat font family** setting now applies to message text across conversations.
- **Remote Web conversation typography and Markdown.** Paired Remote Web now displays bot conversations at the same text size as sessions, and Remote Web **Channels** and **Threads** now render Markdown.

### Upgrading

- **No Remote Server update required.** Remote bots do **not** require Remote Server ≥ 1.10.0 or any Remote Server redeployment — all remote-channel traffic rides inside existing end-to-end encrypted `gian.relay/1` relay frames. Both paired Gian desktop installs must run Gian 0.7.7 (which negotiates the `wire.remote_channel_member_v1` capability inside the encrypted session) and connect through the same Remote Server. Paired Gian Remote remains optional and read-only for granted shared channels.
- **Database migrations and rollback.** Gian applies additive schema migrations (`117`–`119`) while preserving existing 0.7.6 bots, conversations, and paired devices (all remote-channel opt-ins default to off). Returning to 0.7.6 requires stopping Gian and restoring a complete pre-upgrade data directory backup, which drops post-upgrade 0.7.7 channel and remote-bot data.

### Known issues

- Restarting the Host while an active Worker is waiting for a native provider approval loses that pending approval (pre-existing since 0.7.3). Stale answers are rejected; inspect the Worker and request a fresh approval.
- On a cold start, the old 0.7.3 bot view may flash briefly before redirecting to the bot's DM.
- Thumbs-down (👎) is not offered as a reaction in the reaction picker.

## [0.7.6] - 2026-12-10

### Changed

- **Threads back in the right sidebar.** Opening a thread from a bot DM or conversation now opens it in the right sidebar next to its parent conversation, replacing the 0.7.5 dedicated thread tabs while preserving scrollable replies, the sticky reply box, and safe loading of persisted 0.7.5 thread-tab state.
- **Inset right sidebar frame.** The right sidebar uses an inset rounded panel frame without a hard vertical divider.
- **Unified composer width and auto-grow height.** Bot DM, channel, thread, and session composers now share one max-width token matching the message column, and the IM composer grows cleanly with multi-line input up to its height cap before scrolling instead of clipping at two lines.
- **Emoji reactions in bot DMs and threads.** Bot DMs and their threads now display reaction chips with toggle support and a fixed reaction picker. Owner reactions on bot messages and job-rooted thread replies wake the bot with scoped context.

### Fixed

- **Notification routing and on-screen suppression.** Clicking a bot reply notification opens the exact DM message or thread in the right sidebar (even when another tab was active); approval and question notifications land on their waiting decision card or Worker approval session; notification suppression now checks what is actually visible on screen rather than a stale background session.
- **Legacy bot view redirects to DM.** Every remaining entry path into the old 0.7.3 bot session view now redirects to the bot's DM conversation.
- **Conversation Markdown typography.** Bot DM, channel, and thread messages in both Desktop Web and paired Remote Web now use the same Markdown typography styling as session transcripts.

### Known issues

- Restarting the Host while an active Worker is waiting for a native provider approval loses that pending approval (pre-existing since 0.7.3). Stale answers are rejected; inspect the Worker and request a fresh approval.
- After a Host restart, clicking a DM `turn_complete` notification that has no `inbox_ref` opens nothing.
- On a cold start, the old 0.7.3 bot view may flash briefly before redirecting to the bot's DM.
- Thumbs-down (👎) is not offered as a reaction in the reaction picker.

## [0.7.5] - 2026-12-09

### Fixed

- **Scrollable thread replies and sticky reply box.** Thread replies scroll cleanly through long conversations while keeping the Slack-style reply composer docked in view at the bottom.

### Changed

- **Threads open in their own tab.** Opening a thread from a bot DM or conversation now opens it as its own workbench tab alongside your conversations, leaving the conversation's Status sidebar untouched.
- **Panel 2 Thread view removed.** The temporary Panel 2 Thread view introduced in 0.7.4 has been removed in favor of dedicated thread tabs.

## [0.7.4] - 2026-12-09

### Changed

- **Bot direct messages and threaded replies.** Direct messages to a bot keep the bot's answer in the thread you started. Use **Also send to DM** when a reply belongs in the main conversation too; both views point to the same reply.
- **Shared IM composer and attachments to bots.** Bot DMs, channels and threads share one focused IM composer supporting Markdown text, local images, clipboard screenshots, folded large text pastes, and local file or folder paths. Local disk paths are forwarded directly without copying files into the working tree; only path-less clipboard content (screenshots and text pastes over 64 KB) is stored in the session attachment store. Sent messages show image thumbnails with lightbox preview, file and folder chips with copyable paths, and expandable pasted-text chips.
- **Bot Settings controls.** Model, Thinking and Approval controls have moved out of the IM composer and into **Bot settings**, where changes apply directly to the bot's session.
- **Threads in Panel 2 and resizable right panes.** Opening a thread from a Bot DM or channel opens it in Panel 2 so the conversation's Status sidebar keeps its width before, during and after closing the thread. Both the Status sidebar and Panel 2 are drag-resizable within safe bounds and remember their widths across reloads.
- **Threads, Tasks and decision cards.** **Threads** lists followed conversations sorted by latest activity with unread filtering and manual follow/unfollow. **Status → Tasks** gathers assignments, progress, activity and evidence with links to read-only Worker sessions while keeping Worker traffic out of the DM. Open an outstanding decision from **Needs you** or its task to answer the exact card in place.
- **Active**, **Unread** and **Needs you** filters surface running work, unread conversations and pending decisions. Drafts stay per conversation/thread, and thread scroll positions restore cleanly.
- **Paired Gian Remote.** With compatible Host and Remote versions, paired Remote Web can browse authorized conversation directories, threads and followed-thread activity through the new `wire.channels_v1` capability; older paired clients retain their existing DM path.
- **Long-running bot sessions (cost savings enabled by default).** Bot-cost mode is enabled at launch: standing instructions and a memory seed are sent once when a provider session starts, bots look up additional memory on demand, Worker completions link to bounded evidence, and long sessions rotate cleanly around 100,000 context tokens with a carried summary of open work.

### Upgrading

- Gian preserves existing bot conversation history and thread links. Before applying the conversation migration, the Host creates and verifies a pre-upgrade data snapshot (`<data-dir>.pre-116-*`). Keep the snapshot until you have checked your conversations, attachments and paired clients.
- To disable bot-cost mode, set `GIAN_BOT_COST_V1=0` in the Host launch environment and restart the Host. Remove the variable and restart to restore the default.
- To return to 0.7.3, stop Gian and any separately running Host, set aside the upgraded data directory, restore the complete pre-upgrade snapshot (including SQLite sidecars, attachments and bot files), and reopen with Gian 0.7.3.

### Known issues

- Paired Remote Web channel and conversation views do not yet render sent attachments or context items (scheduled for 0.7.5).
- Shared group channels, membership management and @-mention dispatch are deferred to 0.7.5.
- Restarting the Host while an active Worker is waiting for a native provider approval can lose that pending approval (pre-existing in 0.7.3). Stale answers are rejected; inspect the Worker and request a fresh approval.

## [0.7.3] - 2026-12-08

### Changed

- Bot conversations open in the channel view by default. Existing conversations gain threads and job cards as the Host finishes migrating their history. Paired Remote Web can read the channel and its threads.

- Bots can manage their own incoming connectors with the `pa.connectors.*` tools. Owners can revoke a bot's connector from its settings.
- On paired Gian devices, you can manage bots. Remote Web includes screens to create a bot, change its settings, pause or resume it, review activity and workers, and manage memory and connectors.
- The macOS Dock icon shows the Messages unread count.

### Fixed

- Quiet Workers no longer open an unexpected pop-up while their bot is handling the work.
- Links in conversations and side chats follow the “Open links in” setting. Open a job from Status to go to its thread.
- Bot channel approvals apply the decision associated with the selected Host option ID. Answering a question sends the selected option ID even when two options have the same label.
- Thread replies accept file attachments and show their filenames. Find works in bot conversations, and you can inspect tool and reasoning history.
- Returning to the window advances the read cursor for the visible channel or thread. Loading older messages keeps the current row in view.

### Upgrading

- Before upgrading, fully quit Gian and stop any separately running Host. Back up the entire Gian data directory (normally `~/.gian`, or the path configured with `GIAN_DATA_DIR`), including attachments. The Host does not create a separate pre-upgrade backup.
- If migration is interrupted, fully quit and reopen Gian. The Host resumes from its saved progress and preserves unread conversations.
- To use the flat view while investigating a problem, fully quit Gian and start the Host with `GIAN_BOT_CHANNEL_V1=0` in its environment. For a macOS launch from Finder or the Dock, run `launchctl setenv GIAN_BOT_CHANNEL_V1 0` in Terminal before reopening Gian. To return to the channel, quit Gian, remove the setting (`launchctl unsetenv GIAN_BOT_CHANNEL_V1` for Finder or the Dock), and reopen.
- To restore the pre-upgrade state, stop the Host, set the current data directory aside, and restore the entire backup. The restored copy contains data up to the time of the backup.

### Known issues

- Restarting the Host while an active Worker is waiting for approval loses that pending approval. This also affects 0.7.2.

## [0.7.2] - 2026-12-08

### Changed

- With Antigravity Proxy 0.1.7, you can choose the terminal sandbox, when tools ask permission, and whether tools can access files outside the project. Leave an option at “Use my agy settings” to keep your preference. New chats pick up changes. Bots and their Workers run without approval prompts.
- Open the status indicator in a Chat or Bot to see its status panel beside the conversation. The indicator stays visible even when the title is long.
- Settings › Agents has a simpler Integrations view that shows the installed CLI version and its update date. Manage bots from Messages.
- Expand a bot in Messages to see its Workers. Workers stay quiet while the bot handles their requests. If you pause or delete the bot, outstanding approvals and questions appear in your Inbox, count toward Needs you, and notify you. Resuming the bot gives it responsibility for those requests again.
- Messages groups chats by repository. The Tasks view and New Task command have been removed, along with Task tools in ordinary Agent chats.
- The Gian tool server no longer offers the MCP method `worktree.create_and_bind` for creating and attaching a Git worktree.

### Fixed

- Long names and settings show an ellipsis when clipped. Timestamps line up in Messages, and letters such as “g” and “y” display fully. Status text, warnings and menu selections are easier to read across themes.
- Closing a Terminal tab no longer causes a viewport error during resize.
- With Antigravity Proxy 0.1.7, Gian can reopen an Antigravity conversation after closing its previous session without reporting a session conflict.

## [0.7.1] - 2026-12-06

### Added

- Talk to your bots from your phone: Remote Web and the Gian iOS app list your bots above your chats and open a bot's conversation as a chat, with the bot's Activity, its questions to answer, and Sent, Seen and Working on it for your messages. Needs a Remote Web or iOS version with bots.
- iPhone notifications: a paired iPhone gets a system notification when a conversation finishes, waits for you or fails while the app isn't open. A bot notifies only when it replies to you or asks you something, with its question in the notice; its Workers stay quiet. The notice is end-to-end encrypted; the Remote Server only relays it. Needs a Remote Server and iOS app with push support.

### Changed

- Messages: Bots lists only your bots (pin a bot to keep it on top). Below it, one switch shows your chats by Repos or by Tasks: Repos lists every chat under its repo, including chats in a Task and a bot's Workers; Tasks lists open Tasks, then chats without a Task, then Done. Pinned chats and Tasks come first in either view, and a Task can be pinned from its menu.
- A paired device can show the changes of any conversation it can see.

### Fixed

- Done Tasks no longer fill Messages: they sit in a Done group, folded, at the end of the Tasks view, and their chats are left out of the Repos view.

## [0.7.0] - 2026-12-06

### Added

- Bots (preview; turn them off in Settings › Agents under Assistants): a personal assistant with one ongoing conversation that you message like a chat app. A bot decides which Agent should do the work, starts Worker conversations for it, answers its Workers' approvals itself, follows up later with its own Automations and wakes on connector events such as GitHub CI. Worker conversations stay open to you.
- A bot's Activity, organised by task: the status pill in a bot's title bar shows what is working, what needs you and what it is watching; open it for each task's plan, the Workers on each step, what came back (files changed, test and build checks, pull request links) and the outcome. Pin it beside the conversation as a tab.
- Bot memory: each bot keeps its own memory files and a daily journal, reviews them every night and can search its own history. Open them from the bot's Memory tab.
- Choose an icon and a colour for each bot.
- An IDE-style workbench: an activity bar (Messages, Automations, Connectors, Files, Changes, History; Settings at the bottom), two side-by-side panes with tabs (drag to reorder, Open in split, ⌘\), a right panel with Browser and Terminal, and a top bar with the focused tab's path and search (⌘K).
- Files and an editor: open a project's files in a tab and edit them with a full code editor (Monaco); Markdown, HTML and SVG open as a preview with a Source switch; ⌘S saves, and closing an unsaved file asks first.
- Side chats open as ordinary tabs in the other pane, titled "Side chat · from <conversation>".
- Pin a chat's Summary beside the chat, and open documents Gian cannot show with Quick Look.
- Automations and Connectors pages; MCP servers move to a Settings page.
- Later: set a finished conversation aside like in Slack and clear it with ✓ when you are done with it, optionally with a reminder (in 1 hour, this evening, tomorrow or a time you pick) that brings it back as unread with a notification.

### Changed

- Conversations read like Remote Web: larger text in a narrower column, thinking as one quiet line ("Thought for 12s") and tool work folded into one line per turn. The Trace timeline and the Chat/Trace switch are gone.
- Messages works like a chat app: All, Unread, Later and Needs you. All keeps Pinned, Bots, Repos and Tasks sections, each ordered by latest activity, with each bot, repo and Task as one row and its conversations folded under it; Unread, Later and Needs you are single lists. Allow/Deny sit right on a row that needs you, the Messages icon counts what needs you and what is unread, and the Inbox panel is gone.
- A conversation shows only Running, Needs you, Failed or Done (Done until you read it); there is no Idle. Only a finished conversation can be marked unread or set aside for Later.
- The status pill and Summary sit at the top right of every chat.
- The composer row shows the Agent, effort, speed and a context-use ring on the left and Translate, mode, attachments and Send on the right.
- Changes and History have their own activity-bar icons next to Files (⌘1, ⌘2, ⌘3) instead of a switch inside Files, and the repo picked in one of them is shown in all three.
- Repo actions (new, edit, reveal in Finder, remove) are in the Files view's ⋯ menu.
- One icon set throughout, and message actions (copy, fork, translate) in the right-click menu instead of on hover.
- A conversation's Automations wait for the current turn instead of starting a copy of the conversation.

### Fixed

- Gian always quits: closing it no longer hangs on the Host or leaves terminals and Agent processes running, and Hosts left running by an earlier version are cleaned up at the next launch.
- A conversation can always be continued after an Agent Integration update or an Agent error, instead of failing with "session is not attached" or staying stuck in running. Archived conversations offer Continue conversation.
- Agents' connections to Gian on this Mac never go through a system proxy, so Gian's tools work for Codex behind a proxy.
- Kimi approval cards show the whole command.
- A completed or archived conversation's message box no longer says a turn is running.

### Known Limitations

- Bots are a preview. Antigravity Workers do not get Gian's tools yet. Plans in a bot's Activity appear only when the bot's Agent keeps a plan.

## [0.6.18] - 2026-12-04

### Fixed

- Make OpenAI API conversation translation faster and far more reliable: use the lowest supported reasoning effort (`none` for `gpt-6-luna`, `gpt-6.1-sol` and `gpt-6.1-terra`; `low` for `gpt-6-astra`), request strict JSON schema output with separated instructions, and retry transient network errors, rate limits and 5xx responses automatically.
- Queue bursts of more than four concurrent translations (prioritizing outgoing messages ahead of background reading translations) instead of rejecting them immediately, and tolerate alternate JSON code fences when decoding model output.
- Isolate Desktop translation API key lookups from Remote identity operations so translation does not time out behind Remote handshakes or account checks.

## [0.6.17] - 2026-11-29

### Added

- Open straight on the main page, with a getting-started guide there instead of sign-in and setup screens. The guide lists every Agent on equal footing; set one up, sign in to it, add a project and start a first chat without leaving the page.
- Recommend signing in to GitHub in the guide, with Skip for now. Gian works without it; signing in avoids GitHub's download limits on shared networks.
- Steer a running turn on another Gian with Cmd+Enter, as on this Mac.
- Check again on an Agent whose custom CLI changed on disk, so it can be used again without restarting Gian.

### Changed

- Show a starting page while Gian starts, with progress while it prepares its Agents on first launch, instead of an error that the Host is unavailable.
- Settings shows one page at a time (General, Chat, Workbench, Browser & Terminal, Open with, Shortcuts, Notifications & Updates, Remote, Account, Archive), with calmer rows and a layout that fits a narrow window.
- Download Agent Integrations and the Catalog without using up GitHub's API limit: a Catalog check now makes one request instead of one per file.
- Retry a failed Catalog download within minutes instead of six hours.
- Control another Gian from a Mac that is not signed in to GitHub.
- Remove Adopt (bringing in sessions started outside Gian).

### Fixed

- Show the Agent's own title on approval cards from another Gian, and every kind of form field: multi-line text and checkboxes work, and required fields must be filled before Submit.
- Let Cancel and Dismiss on Kimi, Grok and other questions from another Gian go through without an answer.
- Approve or reject an approval from another Gian directly in the Inbox when it has one clear allow-once or reject option; otherwise the Inbox opens the card.
- Keep a Gian's other Agents available to another Mac when one Agent cannot be checked, instead of showing none of them.
- Mark an Agent whose custom CLI changed on disk as needing a new check right away, and say so, instead of calling it ready while every use failed.
- Keep paired devices connected while they page a long conversation: a page no longer outgrows a relay frame, which dropped the connection for every device and retried forever.
- Stop repeating messages, tool steps and turn ends in conversations on another Gian after the Agent's history was reloaded.

### Known Limitations

- Field details on remote approval cards, one-click Inbox decisions for Agent options and the end of repeated items need 0.6.17 on the Gian running the session; items already repeated by an older version are hidden in pages but stay in its history.

## [0.6.16] - 2026-11-24

### Fixed

- Record Kimi usage again with Kimi Integration 0.5.0 (Kimi Code 2.7), which reports one usage delta per turn; earlier Gian versions dropped it.
- Sign in to the Agent HOME a session uses when you log in from an Agent CLI terminal: the terminal now sets each CLI's own home variable (`CODEX_HOME`, `KIMI_CODE_HOME`, `DSH_HOME`, `GROK_HOME`), so `grok login` and the other CLIs no longer write to the default home when the Agent HOME differs.

## [0.6.15] - 2026-11-21

### Changed

- Publish updates from the recreated public Gian repository again, so installed copies keep receiving them. App behavior is unchanged from 0.6.14; Agent Integrations such as Claude Code continue to update independently through the signed Catalog.

## [0.6.14] - 2026-11-16

### Fixed

- Let the iOS app and other devices paired without a GitHub account load their conversation list when the Gian still has older Remote sessions created under a GitHub account, instead of failing the whole connection as unauthorized. Those older sessions stay hidden from such devices.

## [0.6.13] - 2026-11-15

### Added

- Show approvals and questions from a Gian you control in the Inbox and as notifications, and close them when they are answered on either Mac.
- Show the command text, output, changed files, diffs, tool input and output, and real error messages of sessions running on another Gian.
- Remove a controlled Gian from Settings › Remote while keeping its sessions as read-only history, and restore it later.
- Show live status, last-seen time and the reason for a failed connection for each controlled Gian in Settings › Remote.
- Pair the same Mac with a Gian again through a new pairing code, keeping its existing sessions, and confirm a changed Remote Server identity in Settings.

### Changed

- Changes on a controlled Gian reach the controlling Gian within about a second instead of up to 15 seconds, with less idle polling.
- Show "Reconnecting" during short connection losses and keep the message box usable; a message sent during a brief outage is delivered once the connection returns.
- Reconnect faster after an outage, and stop retrying a Gian whose pairing was removed until it is paired again.
- Hide fork, Side Chat and terminal actions for sessions running on another Gian, where they cannot work.
- Cache images and attachments from sessions on another Gian and download them in order with retries.

### Fixed

- Keep paired devices and controlling Gians connected instead of dropping them about every 10 minutes, so Settings shows their real connection status.
- Let Stop end a stuck turn on another Gian, and keep Stop and approvals from waiting behind background work.
- Close approval cards that the controlled Gian dropped when its turn ended, stopped or failed, instead of leaving them pending.
- Finish removing a paired device even when the Remote Server no longer has its pairing, instead of showing "Removing…" indefinitely.
- Show the real reason when connecting to a Remote Server fails, and treat connecting again to the same server as success.
- Rebuild a session's transcript after the controlled Gian's history was reset instead of leaving it offline.

### Known Limitations

- Re-pairing with the same key, per-Host revocation, fairer rate limits and connection pacing need the updated Remote Server; older servers keep their previous behavior.
- Both Gians need 0.6.13 for instant updates and step details; with an older Gian the controlling side falls back to polling and basic rows.
- Git write, terminal and worktree actions remain unavailable for sessions running on another Gian.

## [0.6.12] - 2026-11-12

### Added

- Add OpenAI API as a conversation translation provider, with a Desktop-encrypted API key, text-model selection, and local controller ownership for Remote sessions.

### Changed

- Update the bundled Claude Code, Codex, DeepSeek Harness, and Grok Runtimes to 2.1.322, 0.167.0, 0.2.2-rc.1, and 1.0.77 respectively, with their qualified Proxy integrations.

### Fixed

- Preserve unresolved Codex approvals while discarding approvals resolved or expired during turn startup.
- Restore compatible DeepSeek Harness subagent presets and native model-facing tool behavior.
- Preserve informational translation notices while continuing to reject tool activities and interaction requests.
- Render absolute and indexed relative local Markdown images through the Host without changing web, API, or Remote image handling.
- Keep the menu-bar panel on the display whose tray icon was clicked, including asynchronous positioning on multi-display Macs.

### Known Limitations

- OpenAI translation sends the selected source text to OpenAI and requires Desktop secure storage and a configured API key. Model visibility does not guarantee request success or available quota.

## [0.6.11] - 2026-11-01

### Fixed

- Reduce redundant Remote Server identity checks and back off when identity
  requests are rate limited, instead of reporting a valid enrollment as rejected.

## [0.6.10] - 2026-10-29

### Added

- Admit and operate Remote by paired device, with unified native Remote
  admission, device-scoped execution targets, and preserved device sessions
  across GitHub login.
- Add negotiated Remote conversation directory v1 for compatible clients.

### Changed

- Upgrade the managed Kimi Code Runtime to 2.3.3.

### Fixed

- Restore Claude native approval modes.
- Isolate DeepSeek Harness profiles and restore Agent presets while preserving
  DSH defaults and the web command.
- Retain Kimi turns for native background work so owned tasks, questions and
  continuations finish within the admitted Gian turn.
- Resolve explicitly selected model settings before validating a new session.
- Cache Dev Runtime readiness for Agents and allow transient Runtime probe
  groups to exit cleanly.
- Patch high-severity App and Proxy dependency advisories.

## [0.6.9] - 2026-10-28

### Added

- Add a macOS menu-bar panel with local Token totals, incremental trends,
  Agent and model breakdowns, and shortcuts to conversations needing attention.
- Support calendar day, week and month alongside rolling 24-hour, seven-day
  and 30-day Token ranges. Retain recorded consumption when conversations are
  deleted, with a separate explicit statistics-clear action.
- Show official-account quota for compatible Codex, Kimi Code, DeepSeek
  Harness, Claude Code, Grok and Antigravity integrations, with cached data,
  background refresh, manual retry and account-local failure states.

### Changed

- Save Agent defaults as local preferences without starting a Runtime or
  resolving Provider catalogs. New sessions validate and snapshot those
  preferences; existing sessions retain their configuration.
- Keep Model, Thinking and Mode selectors as dropdowns while discovery is
  loading, unavailable or incomplete, preserving saved values.

### Fixed

- Update the App's DOMPurify and Remote schema-validation dependencies to
  patched versions without changing protocol wire formats.
- Resolve explicitly selected model settings before validating a new session,
  including when no Agent defaults have been saved.
- Keep calendar-day chart labels distinct from hourly and rolling ranges,
  including the ongoing day and daylight-saving transitions.
- Select one matching active Proxy/Runtime combination instead of combining
  a newly installed Proxy with an older active CLI.
- Treat explicit Custom Runtime versions as verification history rather than
  rejecting them solely for being older than every previously verified version.
- Scope Custom Runtime readiness and catalog discovery to the selected path
  and HOME, and use filesystem-safe catalog probe identities.
- Recognize Proxy package roots past compiler-generated package metadata and
  authorize verified installer inventory during staging fingerprint checks.
- Keep quota loading and retry failures separate from local Token/Todo
  connectivity, and avoid scanning all Runtime trees just to list accounts.
- Read Antigravity help from bounded stderr as well as stdout, and accept its
  supported native quota-group response formats.
- Record complete Kimi main-agent cumulative usage with cache counted once,
  without using context occupancy or placeholder REST totals as consumption.
- Preserve Kimi plan-event identities so repeated plan transitions do not
  block later output or turn completion.

### Known Limitations

- Token statistics cover recorded Gian-local usage, not billing or complete
  native CLI history. Missing sources, sub-agent coverage and unknown model
  attribution remain explicit rather than estimated.
- Quota requires compatible independently released Proxies/Runtimes and
  supported first-party authentication. ZCode quota is not implemented;
  Antigravity quota reports its separate CLI account.

## [0.6.8] - 2026-10-21

### Added

- Synchronize conversation translation settings and results between Gian and
  compatible Remote Web clients, including pending sends, reconnect recovery,
  and per-view translation expansion.
- Distribute the Gian Tool Skill separately from the App through the Gian
  release repository; installing the Skill does not launch the App or configure
  an external MCP client.

### Changed

- Use RichToyo/Gian for App releases and RichToyo/Gian-Proxies for official
  Proxy and signed Catalog discovery. Existing signed assets retain their
  immutable RichLogic download URLs and the existing Catalog signing identity.
- Make product UI and public source English-only and remove Appearance's
  Language setting. Unicode user content and conversation translation remain
  supported, including Chinese input and translation targets.
- Share translation controls between local and Remote conversations, using a
  globe icon for reading translations.

### Fixed

- Bound MCP HTTP request bytes, nesting and element counts before SDK
  validation, and update the bundled MCP SDK to 1.32.0.
- Stop conversation Find from repeatedly reloading unavailable history after
  a failed context request; explicit navigation can retry.
- Keep Remote translated sends aligned with their original messages and
  transcript order without duplicate optimistic echoes.
- Follow the Sidechat scroller, show Proxy-advertised extra options and model
  resolution errors, and hide the panel after its last record closes.
- Preserve macOS control-key editing and prevent Cmd+B/Cmd+I from toggling
  composer formatting twice.

### Known Limitations

- Remote translation synchronization requires compatible Host and Remote Web
  versions with the negotiated feature. Deploying or upgrading only one side
  does not enable the complete workflow.
- The new official Proxy source requires a published signed Catalog and
  qualified assets in RichToyo/Gian-Proxies. Source synchronization alone does
  not create these releases or migrate signing credentials.

## [0.6.7] - 2026-10-18

### Added

- Search conversations and messages, open historical matches in their source conversation, and use Cmd+F to find text within the current conversation.
- Open actionable Inbox items for permissions, questions and update decisions, with exact native approval options and navigation to the source session. The Inbox is not a collection of completed or failed turns; marking an item read does not resolve it.
- Add Antigravity integration with Gemini model families, separate Thinking and native Mode controls, using the official Antigravity ACP Server. Its independently released Proxy is version 0.0.1; the upstream ACP Runtime remains 1.3.0.

### Changed

- Agent defaults and new-session controls use the exact Proxy-advertised native catalogs and bindings, including permission-mode choices, rather than a Host-owned mode list.
- Offer supported default HOME choices without copying credentials or rewriting existing Agent homes; Antigravity uses the default Gemini home.
- Embed RichToyo/Gian as the future automatic-update feed. This App release is published only in RichLogic/Gian; Proxy, Catalog and Runtime resource sources remain unchanged.

### Fixed

- Preserve Repos/Tasks ownership when opening search hits, Inbox items and notifications; expand the owning sidebar group and reveal the selected row without background refreshes stealing scroll position.
- Open unread Inbox items when a WebSocket read-state echo arrives before the HTTP response, while retaining exact occurrence and generation fences.
- Keep failed native notification withdrawals visible until the affected notifications are removed, even when another notification succeeds.
- Forward the exact native option for Inbox Approve/Reject, and display known native denials as declined rather than allowed. Unverifiable historical native outcomes render neutrally.
- Resolve cold session catalogs before first-send dispatch, preserve native configuration through session creation, and accept the Host's attachment root as execution context without granting extra permissions.
- Keep translated sends and their original message identity aligned, preserve selected-text translation context and font sizing, and avoid stale translation results replacing a newer selection.
- Correct Markdown block spacing, table sizing and emphasis rendering, and preserve conversation navigation and find focus across history loading.

### Known Limitations

- Antigravity's cold model catalog query requires the separate official `agy` helper CLI and the OS account's default `~/.gemini` configuration. Managed/custom HOME roots are not supported for that query.
- Proxy availability requires compatible independently published Proxy/Runtime artifacts and a signed Catalog; installing this App does not replace those resources.
- Older Agent defaults containing a combined native model/effort ID remain runnable. Reselect the model family and Thinking level to use the separate controls; conflicting selections are rejected rather than silently rewritten.

## [0.6.6] - 2026-10-10

### Added

- A host-local Inbox collects turn completions, approvals, and errors across sessions, with unified navigation back to the source conversation.
- Remote sessions show globe icons and live disconnect state; sessions created through Gian MCP delegation carry a compass badge.

### Changed

- Unified the translation experience: optimistic translated sends with echo adoption, an auto-translate toggle, and consistent translating-state feedback on replies and first messages.
- Pinned the Agent CLI Runtimes: Claude Code 2.1.285, Codex 0.161.0, Grok 1.0.46, and DeepSeek Harness 0.2.0-rc.2.
- Refreshed Grok branding with its default mode label, and updated the Agents navigation icons.
- Markdown table text now scales with the chat font setting.

### Fixed

- Claude Code sessions resume correctly after interrupts, report CLI exits, discover the model catalog reliably, and keep the Default label with its effort.
- Kimi preserves turns across disconnects and shows assistant text outside the working basket.
- Codex disk-pages long histories so large sessions stay responsive, with replay failures isolated.
- Grok avoids Catalog inspection shutdown delays and offers its default HOME during Agent creation.
- DeepSeek Harness reads 0.2.0 session logs and falls back from retired model choices.
- The composer parses its document as one Markdown source, new-session Catalog mode choices are preserved, and sidebar chrome stays pinned above the scrolling session list.
- Refresh vulnerable transitive dependency pins before stable packaging.

### Notes

- Proxy capabilities depend on separately published certified Proxy and Catalog versions; installing this App does not publish or replace those assets.
- GianDev development packages now build from the source Proxies with their pinned CLI Runtime assets included.

## [0.6.5] - 2026-10-07

### Added

- Bind an Agent to a custom Runtime path from the Add Agent dialog and Agent settings.

### Fixed
- Packaged Desktop can connect to an explicitly selected external Host without
  claiming its instance; managed Host ownership and Host version checks remain enforced.

- Offer queued message Send now when the active Proxy advertises mid-turn steering.
- Preserve the model and thinking selections made after Catalog resolution.
- Remove phantom blank lines around Markdown blocks in user messages.
- Keep local Side Chat IDs out of Remote ownership checks.
- Improve the accessibility and layout of the auto-translation control.
- Resolve model-specific configuration on live connections before dispatch,
  including newly created Side Chats; clear rejected starts and terminal state.
- Keep custom Runtime selection independent of managed Runtime readiness and
  reject missing Runtime roots before saving an Agent.
- Accept advertised Question cancellation without inventing required answers.
- Restore Remote interaction wire identities and preserve file Diff changes.
- Fetch Catalog broker metadata with the bounded Catalog response budget.
- Refresh vulnerable transitive dependency pins before stable packaging.

### Notes

- Proxy capabilities depend on separately published certified packages. Kimi
  native Bash tools do not report file-history diffs; native WriteFile/Edit do.

## [0.6.4] - 2026-09-28

### Added

- Open an Agent's own login terminal from Agents when its Runtime needs account setup.
- Show Agent actions and conversation controls according to the capabilities declared by its Proxy.

### Changed

- Use the Proxy plugin ID consistently as Agent identity across setup, selection, and management.
- Keep Remote Web's conversation context compact during long-running control sessions.

### Fixed

- Resume sessions against their active certified Runtime generation, and restore the update action for installed Integrations.
- Translate the first outgoing turn correctly and reject stale translation setup instead of sending with outdated settings.
- Preserve Claude Code's default configuration scope when no separate Agent configuration directory is needed.
- Correct Agent logos and screenshot handling in the Desktop and Agents views.

### Notes

- Proxy-specific capabilities require compatible independently published Proxy and Catalog versions. Installing this App does not publish or replace those assets.

## [0.6.3] - 2026-09-24

### Added

- Control another Gian from local conversations, with account-bound pairing,
  remote execution, replicated history, same-account takeover, and remote
  file, Diff and History browsing.
- Translate outgoing messages, completed replies and selected text using a
  separately configured local Agent/model. Original text is retained, and
  each model translation runs in a fresh isolated conversation.
- Follow the system theme and use adjustable macOS glass window frames.
- Read Proxy descriptions, tutorials and version histories in English or Chinese.

### Changed

- Remote settings now separate controlling this Gian from connecting to other
  Gian instances, with shared App-owned GitHub account confirmation and clearer
  registration, pairing, reconnection and removal controls.
- Improve Markdown/reference rendering, selected-row actions and transparent
  frame appearance across light, warm and dark themes.
- Use the independently published Proxy Protocol 1.0.1 and Remote Protocol 1.2.0.
  Catalog 1.10.0 provides updated Claude, Codex, Kimi and DeepSeek integrations.

### Fixed

- Keep task selection and the actual message destination in sync.
- Preserve streamed Side Chat content after completion and reopening.
- Recover Remote connections after startup and interrupted requests without
  silently repeating uncertain mutations or altering ordinary message text.
- Preserve the original translation failure when temporary-thread cleanup fails;
  closing an isolated Codex translation no longer attempts to read its history.
- Correct composer reference whitespace, Remote Web model handling, and wide
  table/code scrolling on narrow screens.

### Notes

- Native Remote peers need compatible Server and App versions and account
  authorization; upgrading does not silently authorize legacy unbound devices.
- Isolated model translation requires a supporting Proxy; this release supports
  the published Codex Proxy 0.3.2. Other unsupported Proxies report an explicit error.
- ZCode remains subject to its upstream standalone-runtime limitations.

## [0.6.2] - 2026-09-21

### Added

- Chat Markdown now renders Mermaid diagrams, mathematical expressions, and
  syntax-highlighted code blocks.
- The composer supports basic Markdown editing and `@` file references, with
  referenced file content included in the conversation context.

### Changed

- Unified link handling and link-type icons across chat surfaces. Web links
  open in Gian's Browser workspace when using the desktop App.

### Fixed

- Sidechat replies and reasoning remain visible after streaming completes and
  when the conversation is reopened, including Providers that finish content
  with a completion marker instead of repeating the full text.

## [0.6.1] - 2026-09-16

### Changed

- Moved notification preferences into Gian's settings: the master switch and
  the per-category switches (completed turns, approvals and questions, errors)
  are enforced by the Host before any system notification is delivered, while
  each device keeps only its own consent and sound choice. Background sessions
  now notify as well; the session you are watching stays silent.
- Reworked notification navigation to jump in place: clicking a notification
  selects the session when browsing sessions, opens it as the active Subtask
  inside Tasks, and opens the Timer run log for a failed schedule run.
  Update-available alerts no longer depend on the session-notification master
  switch.
- Removed the retired hidden-repo feature completely: the Repos rail now lists
  every repo, including zero-session ones, matching the new-conversation
  picker, and the Hide/Show controls are gone.
- Flattened the managed Runtime directory layout: certified Runtimes now
  install content-addressed under `runtimes/<id>/<version>/<sha>/` instead of
  `runtimes/managed/...`, and the DeepSeek Harness Runtime id is renamed from
  `dsh` to `deepseek-harness`. Existing installs migrate automatically on the
  first start: managed trees are moved and re-verified, unreferenced legacy
  trees are cleaned up, and broken generation pointers are repaired.

### Fixed

- Fixed Remote Web interactions: questions and input requests can now actually
  be answered from Remote instead of always failing with a missing-answer
  error, ExitPlanMode renders as the three-way plan review card over
  gian.proxy/2.0 so accepting a plan really leaves plan mode, and a failed
  approval now shows an inline error on the card instead of a dead click.
- Sessions whose workspace worktree was merged or discarded can be opened and
  resumed again: input is accepted, queued turns drain, boot watchers attach,
  and the pinned Proxy package stays retained.
- In-place Agent CLI self-updates no longer orphan existing sessions with
  BINDING_RUNTIME_MISMATCH: launchable drift in version, content fingerprint,
  or verification metadata re-mints the stored Runtime binding, while
  identity drift still fails closed.
- Kimi sessions keep their context-window meter accurate on Kimi Code 0.41,
  which moved the post-turn context line from /status to /usage; late
  post-turn usage samples now refresh the session instead of being dropped.

## [0.6.0] - 2026-09-15

### Added

- Added the native Browser workspace with persistent tabs, constrained
  authentication popups, origin-scoped permissions, downloads, page search,
  detached DevTools, extension inspection, and session-scoped Browser use.
- Added Remote Web pairing and control, including QR enrollment, encrypted
  session state, attachments, task operations, model controls, reconnect
  recovery, device revocation, and live Desktop connection settings.
- Added conversation-bound scheduled automations with explicit confirmation,
  Timer list/detail views, run history, retry-safe dispatch, and restart
  recovery.
- Added the read-only Custom inventory for Skills, MCP servers, Hooks, and
  Rules across supported Agents and Workspace scopes.
- Added the Proxy Catalog and globally managed Runtime generations, including
  signed package verification, Runtime discovery/probing, Agent HOME
  isolation, exact Session bindings, and install/update/rollback controls.
- Added privacy-bounded macOS notifications for completed turns, approvals,
  questions, and Agent errors, with per-category and sound preferences plus
  direct navigation back to the affected Session.

### Changed

- Rebuilt Agents around saved Agent identities plus the signed Proxy Catalog;
  Runtime paths are selected globally per certified Proxy generation instead
  of being stored independently on each Agent.
- Redesigned the primary sidebar and detail panes with persistent sections,
  Project menus, task assignment, capped lists, improved History visuals, and
  consistent narrow-window navigation.
- Updated the target shipping set to Claude, Codex, Kimi, DeepSeek Harness,
  and ZCode Proxy 0.3.0, with Proxy-owned Runtime installation recipes and
  verified reuse of unchanged Runtime files.
- Unified the Agents, Custom, and Timer panels, improved Timer frequency
  editing and system-timezone display, and adapted the shared composer and
  Remote Web audit mode to narrow windows.
- Certified Kimi Code 0.41.0 as the managed Runtime candidate instead of the
  unavailable legacy 0.38.0 distribution.
- Moved formal Proxy/Catalog artifact qualification to GitHub-hosted macOS
  ARM64. Claude, Codex, and Kimi use pinned official assets, DSH is rebuilt
  from an exact npm lock, and live Provider accounts remain optional canary
  evidence instead of a Release dependency.
- Established Developer ID signing, Apple notarization, Gatekeeper validation,
  and latest-stable GitHub publication for official macOS releases.
- Added automatic signed App updates that download in the background and
  install only after the user confirms a restart; release metadata and every
  uploaded update asset are verified before the draft becomes public.

### Fixed

- Remote Web now recovers stalled reads and sends, retains drafts until Host
  receipt, restores remembered sessions, and keeps reconnecting through
  transient failures without duplicating commands.
- Improved Remote streaming, Host presence, and large-snapshot delivery
  without reordering encrypted frames or losing unsent drafts.
- Corrected packaged JavaScript Runtime probes and bounded installation
  failure diagnostics.
- Browser tabs remain closed after restart, popup and download boundaries stay
  user-mediated, and packaged extension/runtime state is isolated from the
  developer profile.
- Runtime activation, Catalog validation, Proxy lifecycle, SQLite startup,
  DSH continuation, Codex completion summaries, and packaged smoke now fail
  closed at their actual ownership boundaries.
- DSH Catalog startup now tolerates optional Cordis services that are not
  injected, and managed Kimi Runtime qualification reuses the protected user
  configuration without replacing the user's own Kimi binary.
- Updated the managed Codex Runtime to 0.153.4 so Gian can expose GPT-6 Astra
  when the signed-in Codex account advertises it.

### Known limitations

- The macOS build currently supports Apple Silicon only.
- Existing unsigned builds require one manual installation of 0.6.0; later
  signed stable releases can update automatically.
- Fresh Agent onboarding requires the matching certified Proxy coordinates in
  the signed stable Catalog; a missing Catalog entry blocks package acceptance.
- Remote Web changes require a matching remote deployment to take effect.
- Grok remains outside the shipping product surface.

## [0.6.0-beta3] - 2026-09-15

### Fixed

- Fixed GianDev aborting before startup on another Mac because ad-hoc signed
  Electron libraries were rejected by Hardened Runtime library validation.
  Dev builds use a dedicated entitlement for the App and helper processes;
  signed stable builds keep their existing stricter entitlements.
- Fixed missing GitHub sign-in configuration in GianDev packages. Builds now
  reject a missing OAuth Client ID and verify the embedded configuration.

### Known limitations

- This remains an ad-hoc signed Apple Silicon Dev build, not a notarized
  stable release. Runtime installer v1 still requires the matching certified
  Proxy releases and Catalog; their publication is separate from the App ZIP.

## [0.6.0-beta2] - 2026-09-15

### Changed

- Unified the Agents, Custom, and Timer panels; improved Timer frequency
  editing, system-timezone display, and schedule indicators on Sessions.
- Made the composer adapt to narrow windows and brought its shared layout
  and audit mode to Remote Web.
- Moved Runtime installation recipes into their owning Proxies, added
  verified reuse of unchanged Runtime files, and scoped Catalog discovery
  to each Agent's HOME.

### Fixed

- Improved Remote reconnect recovery, streaming updates, Host presence,
  and large-snapshot delivery without losing unsent drafts or reordering
  encrypted frames.
- Corrected packaged JavaScript Runtime probes and added bounded installation
  failure diagnostics.

### Known limitations

- This GianDev Apple Silicon build uses ad-hoc signing, has no automatic
  update feed, and is not a notarized stable release.
- Fresh Runtime installation requires matching installer-capable Proxy
  releases in the official Catalog; building this App does not publish them.
- Remote Web changes require a matching remote deployment to take effect.

## [0.6.0-beta1] - 2026-09-14

First versioned GianDev dev-channel package, built by the hosted Dev Package
pipeline. It is ad-hoc signed, has no auto-update feed, and is intended for
development verification; see [0.6.0] for the cumulative user-facing changes
it contains. Dev package file names and build receipts now carry the app
version, and app versions may use prerelease suffixes such as `-beta1`.

## Proxy Installer Releases - 2026-09-16

### Added

- Claude, Codex, Kimi, DeepSeek Harness, and ZCode Proxy 0.3.0 provide
  versioned Runtime installation recipes for compatible Gian Hosts.

### Fixed

- Proxy-only updates can reuse an unchanged, fully verified Runtime rather
  than reinstall it. Legacy DSH launchers are preserved during migration.
- JavaScript Runtime version probes use an explicit Node interpreter,
  including ZCode's externally managed application Runtime.

### Compatibility

- New Runtime installation requires a Host supporting installer v1 and the
  matching certified official Catalog. Provider Runtime versions are unchanged.
- Grok remains outside the shipping set and is not included in this release.

## Proxy Patch Releases - 2026-09-15

### Fixed

- Published Claude Proxy 0.2.5, DeepSeek Harness Proxy 0.1.7, and ZCode
  Proxy 0.1.2 under new immutable versions so Integrations can upgrade from
  same-version development packages to certified official packages before
  installing their Runtimes. Provider Runtime versions are unchanged.

## [0.5.5] - 2026-09-02

### Changed

- Published Codex Proxy 0.2.12, Kimi Proxy 0.2.7, and DeepSeek Harness Proxy
  0.1.5 with Bridge 0.1.2. ZCode remains on Proxy 0.1.0.
- Existing Host-owned DSH Sessions now resume through the Harness persistence
  API only after both Proxy and Bridge verify an exact per-process ownership
  proof.

### Fixed

- Settings can open a Workspace's detail view again, restoring access to its
  repository, worktree, CLAUDE.md, and native Session controls without
  bringing back the removed Workspace Dock item.
- ZCode can launch an activated Proxy installed after Host startup instead of
  remaining unavailable until another Host restart.
- App upgrades retire the legacy LaunchAgent before starting the packaged Host,
  preventing two Host generations from competing for production resources.
- Manual Codex `/compact` returns promptly, follows the current
  `contextCompaction` lifecycle, and remains interruptible. Codex also
  reattaches idle threads after app-server replacement and drops oversized
  startup history snapshots instead of terminating the shared runtime.
- URL-mode Codex MCP reconnection now opens only a validated HTTPS page and
  sends Accept only after the user explicitly confirms that reconnection
  completed.
- Kimi live events continue above the replayed occurrence floor after a Host
  restart, so one persisted event id cannot be reused with changed content.
- DSH Sessions reattach after Host restart without allowing foreign native ids
  or history adoption. A missing persisted native Session rolls back cleanly
  so an empty Gian Session can create a safe replacement.

### Known limitations

- The macOS build remains unsigned and supports Apple Silicon only.
- ZCode Proxy 0.1.0 accepts text only; file and image inputs are not exposed.
- DSH Proxy 0.1.5 accepts text and workspace tools. Typed file/image inputs
  and interactive approval/question routing remain unadvertised.
- Scheduled Automations and Grok are not included in the 0.5.5 product
  surface.

## [0.5.4] - 2026-09-01

### Added

- Added ZCode as a production Agent integration, using the Agent runtime from
  ZCode.app with model, Thinking, approval, permission, native-session, and
  replay support. Workspaces run in isolated app-server processes.
- Added persistent manual ordering for sidebar workspaces, Tasks, and
  Sessions.

### Changed

- Published Codex Proxy 0.2.11, Kimi Proxy 0.2.6, DSH Proxy 0.1.4, and
  ZCode Proxy 0.1.0.
- DSH now targets latest Harness 0.1.1-rc.2, waits for late Provider
  registration, exposes Provider-specific model and reasoning controls, and
  shows the Provider selector beside Model in both composers. Selections apply
  to the actual model request; reasoning remains separate from visible text,
  same-Session concurrent Turns fail busy, and shared Sessions isolate
  interrupts correctly.
- Kimi now provides the ACP terminal service used by its native command tools
  and preserves catalog controls and terminal availability across runtime
  invalidation, detach, and reattach.
- Untitled non-Claude Sessions begin native title discovery as soon as the
  first Turn is accepted instead of waiting for a long Turn to finish.

### Fixed

- Codex capacity failures now settle with their real provider error and leave
  the Session recoverable.
- Side Chats preserve their owning panel, tool details, and inline quoted
  context when switching between parent and child conversations.
- ZCode no longer hangs after provider business errors or loses terminal
  events that share native identities. Permission retries remain one card,
  interrupts cancel the actual foreground execution, and provider request
  headers and identifiers stay out of conversation events.
- Existing DSH Agents now rebind their Gian-owned profile to the Bridge bundled
  with the current App instead of silently retaining an older Bridge symlink.

### Known limitations

- The macOS build remains unsigned and supports Apple Silicon only.
- ZCode requires a separately configured ZCode CLI provider account. Gian
  does not import Desktop authorization or modify `~/.zcode`.
- ZCode Proxy 0.1.0 accepts text only; file and image inputs are not exposed.
- DSH Proxy 0.1.4 accepts text and workspace tools. Typed file/image inputs
  and interactive approval/question routing remain unadvertised.
- Scheduled Automations and Grok are not included in the 0.5.4 product
  surface.

## [0.5.3] - 2026-08-28

### Added

- Composer can attach files, folders, selected transcript text, and Browser
  elements as context cards, and keep those references inline through copy
  and paste.
- Side Chat can be created and titled explicitly, keep its own model,
  Thinking, Fast, and approval settings, and open from a running Codex turn
  without stopping the parent.
- Live turns show a Working / Worked block with the turn's tool rows, and
  approval or question cards use a shared risk-aware layout.
- Settings range controls use minus / value / plus steppers. AI Agents,
  Adopt, and Archive no longer show unused filters or bulk-delete actions.
- Review headers stay pinned while scrolling, and file navigation stays in
  the inspector.
- Codex sessions receive a session-scoped Gian MCP identity and the
  `gian-session` Skill. A Worktree tool can create and bind a view-only
  checkout without changing the Agent working directory.
- New Sessions bind to a verified Agent runtime profile: exact CLI path,
  CLI version, and Proxy version.

### Changed

- Published Claude Proxy 0.2.3, Codex Proxy 0.2.10, Kimi Proxy 0.2.3, and
  DeepSeek Harness Proxy 0.1.3.
- Gian Tool now authenticates Host-listened MCP and authorizes methods by
  role and direct Session ownership.
- Trace folds tool calls into summaries and compresses idle gaps between
  turns.

### Fixed

- Codex no longer fails large-thread resume, reuses interaction identities
  after restart, or loses Fork actions after recovery and reattach.
- Forked sessions get distinct titles, newly created forks open immediately,
  and the per-turn Fork control hides when the Proxy cannot fork.
- The new-session title and first message no longer overlap.
- DeepSeek Harness multi-step turns no longer reuse one content or finalize
  event identity.

### Known limitations

- The macOS build remains unsigned and supports Apple Silicon only.
- Grok is not included in the 0.5.3 product surface.

## [0.5.2] - 2026-08-25

### Added

- Settings now manages user AI Agents (name, color, Proxy, CLI path, and
  defaults) instead of one executor per kind. New sessions and the composer
  list only ready Agents, and each session stays bound to the Agent that
  created it.
- Live turns collect tool, command, and search activity into a 5-line
  Activity box. Clicking it opens the full event feed in the side panel.
- Added Gian Tool v0, a local CLI and MCP control plane for Task, Session,
  and approval operations. Gian sessions do not receive it automatically.
- Side Chat and Session Fork now work on Claude, Codex, and Kimi, not just
  the protocol and UI shell.
- Codex traces render as a semantic timeline instead of a flat tool list.

### Changed

- Published Claude Proxy 0.2.2, Codex Proxy 0.2.3, and Kimi Proxy 0.2.2
  with Side Chat, Fork, and the transcript and approval fixes below.
- Codex catalogs now advertise the Fast service tier where the selected
  model supports it.

### Fixed

- Stopped Claude Code thinking-token heartbeats from flooding the
  transcript and freezing the page.
- Codex MCP tool approvals now send the native accept, session, decline,
  and cancel responses the app-server expects.
- Long completed-turn summaries open the side-panel event feed instead of
  expanding hundreds of rows inline.

### Known limitations

- The macOS build remains unsigned and supports Apple Silicon only.
- Grok is not included in the 0.5.2 product surface.

## [0.5.1] - 2026-08-24

### Fixed

- Settings and new-session now consume Proxy v2 catalogs safely, so Kimi
  models stay visible and thinking is resolved per selected model.
- Restored Codex semantic approval presets in the catalog-backed mode
  control.
- Allowed DeepSeek Harness Task subtask creation and persisted native
  session ids so a second DSH create no longer collides.

### Changed

- Published Codex Proxy 0.2.1, Kimi Proxy 0.2.1, and DeepSeek Harness
  Proxy 0.1.1 with those catalog and DSH session fixes.

### Known limitations

- The macOS build remains unsigned and supports Apple Silicon only.
- Grok is not included in the 0.5.1 product surface.

## [0.5.0] - 2026-08-22

### Added

- Added DeepSeek Harness (DSH) as a managed Agent integration, including its
  Gian profile, Bridge bundle, Proxy, runtime discovery, and installer flow.
- Added Proxy-owned model, effort, permission-mode, and capability catalogs
  through the `gian.proxy/2.0` protocol for Claude Code, Codex, Kimi Code, and
  DeepSeek Harness.
- Added durable Side Chats and session forks where the selected Agent reports
  support for them.
- Added an Execution Trace with step trees, requests, structured interactions,
  and replayed session evidence.

### Changed

- Made Proxy catalogs authoritative for new-session and Settings controls, and
  hardened turn lifecycle, queued-message, replay, and event identity handling.
- Hid Grok from onboarding, Settings, and new-session choices for this release.

### Fixed

- Restored Claude replay, Kimi plan projection, and Codex structured question
  handling across the Proxy 2.0 bridge.
- Fixed DSH activity completion, replay identifiers, error codes, and packaged
  Bridge discovery.
- Fixed the Settings panel layout race that could appear after changing zoom.

### Known limitations

- The macOS build remains unsigned and supports Apple Silicon only.
- Grok is not included in the 0.5.0 product surface.

## [0.4.5] - 2026-08-15

### Added

- Reworked the Settings Appearance and Chat sections: theme, locale, and
  zoom are dropdowns; accent swatches are rounded squares; chat font size
  (12–20 px, default 14) and font family are selectable.
- Made every in-app keyboard shortcut remappable from Settings — command
  palette, steer / send-now, child sessions, unread, approval keys, and the
  global screenshot shortcut — with conflict detection, per-row reset, and
  live rebinding of the screenshot shortcut.
- Added “Check for updates” to the Settings Proxy rows: the newest
  compatible Proxy release can be discovered and installed from Settings.
- Added an optional preference to hide the Gian main window during
  screenshots (kept visible by default so the frozen desktop includes Gian).
- Speeded up screenshots by reusing the warm-up page and parallelizing
  capture preparation.
- New-session page image thumbnails can be zoomed in from the attachment
  chips.

### Fixed

- Restored the action-menu separators and the new-session title divider with
  an inset style after the all-dividers-hidden pass blanked them.
- Long hint and conflict text no longer squeeze the shortcuts keycap column
  in Settings; both now span the row as subdued full-width lines.
- Approval cards for Grok and Kimi no longer render empty. The command being
  approved (or the fallback approval title) is now surfaced as the card body,
  so pending approvals show what they are asking to run.
- Requires Grok Proxy 0.2.1 (released with this build) which fixes Grok
  sessions terminating on protocol turn-id mismatches.

## [0.4.4] - 2026-08-14

### Added

- Aligned the Grok Build integration with Grok Build CLI 1.0.3’s ACP protocol:
  each Gian Grok session now runs its own Proxy and agent process scoped to
  that session’s working directory, with native session list/adopt/delete,
  slash-command filtering, resource-link attachments, and recommended CLI
  version hints.
- Added support for current Grok Build CLI agent flags.

### Fixed

- Fixed the per-task … menu being clipped by the sidebar; it now opens as a
  viewport-clamped popover aligned to its trigger.
- Fixed in-app Browser links always opening a new tab and loading project pages
  at their workspace-relative URLs so parent-relative assets resolve.
- Fixed Files preview for paths outside the current working tree, such as
  session attachments.
- Sped up clipboard screenshot capture.
- Fixed native configuration error messages to use the executor’s proper name
  (for example, “Kimi”) instead of the raw executor id.

## [0.4.3] - 2026-08-13

### Added

- Added signed macOS native notifications for completed turns, pending
  approvals and questions, and terminal errors, including background sessions
  and the red-close/no-window state.
- Added background App update checks and downloads, an Updates settings surface
  that shows the installed version and supports manual checks, and explicit
  restart-to-install behavior using the stable GitHub Releases channel.
- Added fail-closed signed/notarized release configuration and deterministic
  `latest-mac.yml` artifact verification for the DMG and ZIP update assets.

### Changed

- Moved desktop notification delivery from the active renderer transcript to
  an Electron-main subscription over a small privacy-bounded Host attention
  protocol, preventing background sessions from leaking full transcripts.
- Made the 0.4.3 DMG the one-time manual bridge from unsigned 0.4.2 builds;
  automatic updates begin with upgrades from 0.4.3 to later signed releases.
- Made update installation follow Gian's safe shutdown boundary: downloads
  never interrupt work, while an explicit confirmed restart first stops the
  managed Host and CLI processes before arming replacement.

### Known limitations

- Complete Inbox/read-state synchronization, APNs remote push, and notification
  generation after Gian has fully quit remain outside the 0.4.3 scope.

## [0.4.2] - 2026-08-12

### Added

- Added independently versioned Claude, Codex, and Kimi Proxy plugins using
  the `gian.proxy/1` compatibility contract, so compatible Agent integrations
  can update separately from the desktop app.
- Added a composer-first new-session flow with workspace, Agent, model, effort,
  mode, and service-tier selection before the first message is sent.

### Changed

- Upgraded the bundled Host runtime and all source, CI, release, and daemon
  install gates to Node.js 24 LTS.
- Refined Diffs, Git History, worktree identity, queue presentation, and
  inspector controls for denser and more predictable review workflows.
- Improved transcript, session, Provider retry, and multi-window recovery so
  stale progress and failed optimistic state do not survive canonical refreshes.

### Fixed

- Fixed Event Storage v3 migration verification for JSON artifacts that
  contain nested artifact references, so valid transitive links no longer stop
  an otherwise lossless offline migration.
- Fixed Claude OAuth and API terminal errors being projected as successful
  completed replies; Gian now keeps the provider error and ends the turn as
  failed.
- Fixed fresh packaged profiles failing before onboarding when no managed
  Agent Proxy has been installed yet.

## [0.4.1] - 2026-08-09

### Added

- Added a singleton multi-diff inspector that keeps file, history, and
  transcript diffs in one consistent review surface.
- Added stronger release canaries for Codex compatibility and steering, Kimi
  session-store compatibility and lifecycle behavior, and provider attachments.

### Changed

- Refined Git History with compact single-line commits, branch-chain graph
  colors, clearer filters, bounded lanes, and continuous loading.
- Made Plan, Agent, and Diff underbar panels mutually exclusive, with predictable
  toggle, outside-click, and Escape behavior.
- Improved transcript minimap and message navigation behavior across narrow and
  wide chat layouts.

### Fixed

- Stabilized transcript identities, hydration, terminal state, and history
  recovery so provider updates cannot leave duplicate or stale cards behind.
- Preserved color-rendered transcript diffs while reusing pinned detail tabs.
- Hardened Browser view detachment, Agent runtime replacement, Proxy exit
  recovery, watcher restart behavior, and Kimi session-store downgrade safety.

## [0.4.0] - 2026-08-08

### Added

- Added an isolated multi-tab Browser for project HTML and regular web content,
  with separate history per tab and no Node or preload access to page content.
- Added Git History inspection for branches, commits, and changed files directly
  beside the active coding session.
- Redesigned transcripts with compact single-line event rows, turn folding,
  context panels, and richer Sheet detail views.
- Added controlled Event Storage v3 migration tooling to keep durable session
  history responsive as transcripts grow.

### Changed

- Simplified the workbench layout, panel behavior, breadcrumb identity, and
  device-local zoom controls for a more focused coding surface.
- Improved native session recovery, worktree context refresh, queue behavior,
  and changed-file inspection across reconnects and provider restarts.

### Fixed

- Hardened Agent CLI and managed Proxy updates so active runtimes retain their
  leases until process cleanup completes.
- Fixed duplicate Codex recovery callbacks, delayed Proxy bring-up events, and
  several workspace, session-finalization, and file-preview safety boundaries.

### Known limitations

- Event Storage v3 migration remains an explicit maintenance operation; it is
  not an automatic startup compaction or database-size reduction step.

## [0.3.0] - 2026-08-07

### Added

- Added an Unfiled session group so sessions remain accessible after their
  workspace is deleted.
- Added paged transcript history and bounded replacement of mutable event
  snapshots to keep long-running sessions responsive.
- Added deterministic pending and optimistic feedback for user actions, with
  reconciliation after failures, timeouts, or reconnects.

### Changed

- Last-turn file changes now open directly in the Diffs inspector, including
  changes viewed from a workspace's primary checkout.
- Working-tree and branch view selections now persist per session across
  reloads without changing the Agent's execution directory.
- Agent discovery and sidebar data loading now avoid repeated blocking probes
  and unnecessary full-session event subscriptions.

### Fixed

- Fixed relative transcript links that became unresponsive when the linked
  file was created after the transcript first loaded.
- Fixed packaged Workbench Terminal startup when `node-pty` was already loaded
  from the unpacked application directory.
- Fixed workspace deletion being blocked by existing sessions or worktrees;
  surviving sessions now lose only their workspace affiliation.

### Known limitations

- Event-storage v3 artifact offloading and compaction are not activated as an
  automatic startup migration. Existing large databases remain compatible but
  are not physically reduced by this release.

## [0.2.1-hotfix] - 2026-08-06

### Fixed

- Reattached Kimi sessions automatically after an in-place managed Proxy
  update removed the live Proxy connection. Sending a message no longer fails
  with `no proxy for session` while a stale session ID remains cached.

## [0.2.1] - 2026-08-06

### Added

- Added a current-turn change indicator that opens the files changed by the
  latest agent turn.
- Expanded the Changes inspector with Last Turn, working-tree, individual
  commit, and branch comparison sources, including commit and base-branch
  pickers.
- Preserved unsent text and uploaded attachments per session, including across
  session switches and reloads.
- Added attachment previews and inline text editing to queued messages.
- Added provider-driven model, thinking-level, and permission-mode choices for
  Kimi, plus Claude model discovery from the configured
  `availableModels` list.

### Changed

- Improved transcript navigation with user-message minimap markers, previous
  and next controls, and a scroll-to-bottom action.
- Streaming output now follows the bottom only while the reader is already at
  the bottom, so reading earlier transcript content is no longer interrupted.

### Fixed

- Applied configured Kimi model, thinking level, and mode when creating a new
  session.
- Kept the Changes inspector toggle available after the inspector was hidden.

## [0.2.0] - 2026-08-04

### Added

- Added an Archived view in Spaces with Restore and confirmed permanent Delete
  actions for archived sessions.
- Added version-aware managed Proxy status and checksum-verified in-place
  updates when an installed Proxy is older than the Gian release.
- Completing a Task now archives its sessions, and reopening it restores them
  without changing each session's own completion state.

### Changed

- Focused Tasks on grouping sessions rather than autonomous project
  management.
- Simplified search to find active sessions by name.
- Removed the autonomous Task Manager and action loop, automatic AI workspace
  summary writeback, embedded Browser, Sidechat, Discord and Slack bots, dock
  badge, and file or command palette search from the beta product scope.
- Saving a custom Agent CLI path now uses a confirmed desktop relaunch so the
  next session starts with the selected runtime.

### Fixed

- Isolated GianDev launch configuration from inherited production settings.
- Preserved Task archive and restore behavior after removing the autonomous
  manager runtime.

## [0.1.2] - 2026-08-04

### Added

- Added an explicit connected-GitHub first step to onboarding, with Back and
  Continue navigation.
- Allowed onboarding to finish when any one Agent CLI and Proxy pair is ready;
  the other Agents remain optional and can be configured later.

### Changed

- Treated the selected directory as the parent directory for projects. New
  projects are now created directly under it instead of inside an additional
  `workspaces` directory.
- Reduced the directory preview to the Agent worktree convention and removed
  the redundant bulk Agent initialization action.

### Fixed

- Preserved npm and wrapper launcher paths, together with their companion Node
  runtime directories, so packaged Gian can detect and run installed Agent
  CLIs under Finder's minimal environment.

## [0.1.1] - 2026-08-04

### Fixed

- Replaced the unusable GitHub OAuth configuration from 0.1.0.
- Added a release-time GitHub Device Flow check so a build cannot be published
  with a missing or invalid OAuth client ID.

## [0.1.0] - 2026-08-03

### Added

- Shipped the first Gian macOS beta with one desktop interface for Codex,
  Claude Code, and Kimi Code.
- Added structured live transcripts for assistant output, plans, tool calls,
  commands, file changes, approvals, and errors.
- Added multiple concurrent sessions, queued follow-up messages, stop and
  steering controls, Tasks, isolated Git worktrees, Files, Diffs, and a
  workspace terminal.
- Added native session discovery and resume, local SQLite storage, GitHub
  onboarding, official CLI discovery, and versioned Gian Proxy downloads.
- Included the original experimental Task Manager, Sidechat, Browser, and
  Discord or Slack integrations that were later removed from the 0.2 beta
  scope.

### Known Issues

- The published build contained a placeholder GitHub OAuth client ID and could
  not complete first-run login. It was superseded by 0.1.1.

[0.5.4]: https://github.com/RichLogic/Gian/releases/tag/v0.5.4
[0.5.3]: https://github.com/RichLogic/Gian/releases/tag/v0.5.3
[0.5.2]: https://github.com/RichLogic/Gian/releases/tag/v0.5.2
[0.5.1]: https://github.com/RichLogic/Gian/releases/tag/v0.5.1
[0.5.0]: https://github.com/RichLogic/Gian/releases/tag/v0.5.0
[0.2.1-hotfix]: https://github.com/RichLogic/Gian/releases/tag/v0.2.1-hotfix
[0.2.1]: https://github.com/RichLogic/Gian/releases/tag/v0.2.1
[0.2.0]: https://github.com/RichLogic/Gian/releases/tag/v0.2.0
[0.1.2]: https://github.com/RichLogic/Gian/releases/tag/v0.1.2
[0.1.1]: https://github.com/RichLogic/Gian/releases/tag/v0.1.1
[0.1.0]: https://github.com/RichLogic/Gian/releases/tag/v0.1.0
