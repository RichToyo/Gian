/**
 * Static settings/commands search registry (Issue #168 / 0.6.7, proposal
 * §6.3): UI-only search kinds (`setting`, `command`) are matched client-side
 * against this catalog — keyed by the REAL Settings section anchor (and, for
 * control entries, the REAL `settings-control-*` DOM id rendered with the
 * control) and the REAL keymap command id. Titles match in BOTH locales
 * regardless of the active one, plus manual aliases. Commands reuse the
 * App's keymap command dispatcher; availability is a predicate over the
 * palette context, so an unavailable command is never offered. Only commands
 * the shared dispatcher actually executes are listed.
 */
import { KEYMAP_COMMANDS, SKIN_CATALOG, type KeymapCommand } from '@gian/shared';
import type { NavKey } from '../settings/aliases.js';
import { SLACK_PRESETS } from '../theme-engine/slack-themes.js';

export interface SearchPaletteContext {
  hasActiveSession: boolean;
  workbenchActive: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  inspectorAvailable: boolean;
  browserAvailable: boolean;
  /** The active session runs on another Gian: no Side Chat or terminal. */
  activeSessionMirrored?: boolean;
  /** The active session is Done, so "Later" can add it or take it out. */
  activeSessionCanToggleLater?: boolean;
  /** Local IM channel creation is available on this Host. */
  channelCreateAvailable?: boolean;
}

export interface SettingSearchEntry {
  /** Stable registry id (`navKey` for sections, `section.control` for controls). */
  id: string;
  /** The Settings section (a 0.7.7 key) the entry deep-links into. The App
   *  opens it through the Settings alias table (settings/aliases.ts), so
   *  `keymap` lands on Shortcuts, `account` on Profile & Account, `diffs`
   *  on Files & Git, and so on. */
  navKey: NavKey;
  /** Control-level DOM anchor (`settings-control-<control>`), rendered with
   *  the control itself. Absent → the section anchor is the target. */
  control?: string;
  /** i18n key of the section/control's own label. */
  titleKey: string;
  /** Extra manual aliases (either language), matched case-insensitively. */
  aliases: string[];
  /** A Host feature the entry needs; left out of search while it is not
   *  available (0.8.3: Slack Bridge, `features.slackBridge`). */
  capability?: 'slackBridge';
}

const SECTION_ENTRIES: readonly SettingSearchEntry[] = [
  { id: 'appearance', navKey: 'appearance', titleKey: 'settings.section.appearance', aliases: [] },
  { id: 'keymap', navKey: 'keymap', titleKey: 'settings.section.keymap', aliases: ['shortcuts', 'hotkey'] },
  { id: 'chat', navKey: 'chat', titleKey: 'settings.section.chat', aliases: [] },
  { id: 'translation', navKey: 'translation', titleKey: 'translation.title', aliases: ['translate'] },
  { id: 'files', navKey: 'files', titleKey: 'settings.section.files', aliases: [] },
  { id: 'diffs', navKey: 'diffs', titleKey: 'settings.section.diffs', aliases: ['diff'] },
  { id: 'history', navKey: 'history', titleKey: 'settings.section.history', aliases: ['git history', 'commits'] },
  { id: 'sidechat', navKey: 'sidechat', titleKey: 'settings.section.sidechat', aliases: ['side chat'] },
  { id: 'browser', navKey: 'browser', titleKey: 'settings.section.browser', aliases: ['web'] },
  { id: 'terminal', navKey: 'terminal', titleKey: 'settings.section.terminal', aliases: ['shell'] },
  { id: 'openwith', navKey: 'openwith', titleKey: 'settings.section.openwith', aliases: ['open with', 'editors'] },
  { id: 'archive', navKey: 'archive', titleKey: 'settings.section.archive', aliases: [] },
  { id: 'notifications', navKey: 'notifications', titleKey: 'settings.section.notifications', aliases: ['alerts'] },
  { id: 'updates', navKey: 'updates', titleKey: 'settings.section.updates', aliases: ['upgrade'] },
  { id: 'account', navKey: 'account', titleKey: 'settings.section.account', aliases: ['sign in', 'login'] },
  { id: 'slackBridge', navKey: 'slackBridge', titleKey: 'settings8.nav.slackBridge', aliases: ['slack', 'bridge', 'slack app'], capability: 'slackBridge' },
];

/** Control-level entries: every `control` is a real `settings-control-*`
 *  anchor rendered with the control (the pages in settings/pages/)
 *  — never an i18n-dictionary guess. */
const CONTROL_ENTRIES: readonly SettingSearchEntry[] = [
  // 0.8.2 Appearance vocabulary (WS-6a); the 0.8.1 words stay as aliases.
  // The anchors keep their 0.8.1 ids (`appearance.theme` is the mode row,
  // `appearance.frameOpacity` the translucency switch).
  { id: 'appearance.mode', navKey: 'appearance', control: 'appearance.theme', titleKey: 'settings.appearance.mode', aliases: ['theme', 'dark mode', 'light mode', 'system'] },
  // Every theme is found by its name; a plain one by both of its two.
  { id: 'appearance.themes', navKey: 'appearance', control: 'appearance.themes', titleKey: 'settings.themes.list', aliases: ['skin', 'your themes', 'saved themes', 'light skin', 'dark skin', 'dark theme', 'accent color', 'colors', ...SKIN_CATALOG.map(skin => skin.name)] },
  { id: 'appearance.slackThemes', navKey: 'appearance', control: 'appearance.slackThemes', titleKey: 'settings.themes.slackThemes', aliases: ['theme', ...SLACK_PRESETS.map(theme => theme.name)] },
  { id: 'appearance.customTheme', navKey: 'appearance', control: 'appearance.customTheme', titleKey: 'settings.themes.new', aliases: ['custom theme', 'surprise me', 'import theme', 'share theme', 'save theme'] },
  { id: 'appearance.sidebarTranslucency', navKey: 'appearance', control: 'appearance.frameOpacity', titleKey: 'settings.appearance.sidebarTranslucency', aliases: ['frame transparency', 'transparency', 'vibrancy', 'translucency'] },
  { id: 'appearance.sidebarOpacity', navKey: 'appearance', control: 'appearance.sidebarOpacity', titleKey: 'settings.appearance.sidebarOpacity', aliases: ['opacity', 'frame opacity', 'transparency'] },
  { id: 'appearance.zoom', navKey: 'appearance', control: 'appearance.zoom', titleKey: 'settings.appearance.zoom', aliases: ['zoom', 'scale'] },
  // Run bots lives in the Agents page header since 0.8.2 (was chat.bots).
  { id: 'agents.bots', navKey: 'executors', control: 'agents.bots', titleKey: 'agents.page.runBots', aliases: ['bots', 'assistants', 'run bots'] },
  { id: 'chat.fontSize', navKey: 'chat', control: 'chat.fontSize', titleKey: 'settings.chat.fontSize', aliases: ['font size'] },
  { id: 'chat.fontFamily', navKey: 'chat', control: 'chat.fontFamily', titleKey: 'settings.chat.fontFamily', aliases: ['font family'] },
  { id: 'chat.minimap', navKey: 'chat', control: 'chat.minimap', titleKey: 'settings.display.minimap.hint', aliases: ['minimap'] },
  { id: 'files.repos', navKey: 'files', control: 'files.repos', titleKey: 'settings8.files.repos', aliases: ['new repo', 'remove repo', 'workspace', 'repository'] },
  { id: 'files.openOn', navKey: 'files', control: 'files.openOn', titleKey: 'settings.tool.files.openOn', aliases: ['open files in'] },
  { id: 'diffs.layout', navKey: 'diffs', control: 'diffs.layout', titleKey: 'settings.tool.diffs.layout', aliases: ['diff layout', 'split diff'] },
  // v0.8.3 WS-4: Settings › Slack Bridge (anchors rendered by SlackBridgePage).
  { id: 'slackBridge.channels', navKey: 'slackBridge', control: 'slackBridge.channels', titleKey: 'slackBridge.channels.caption', aliases: ['slack channels', 'channel discovery', 'sync slack'], capability: 'slackBridge' },
  { id: 'slackBridge.ownerToken', navKey: 'slackBridge', control: 'slackBridge.ownerToken', titleKey: 'slackBridge.ownerToken.label', aliases: ['slack user token', 'xoxp', 'owner token'], capability: 'slackBridge' },
  { id: 'slackBridge.appManagement', navKey: 'slackBridge', control: 'slackBridge.appManagement', titleKey: 'slackBridge.apps.caption', aliases: ['slack app manifest', 'configuration token', 'create slack app'], capability: 'slackBridge' },
];

export const SETTINGS_SEARCH_REGISTRY: readonly SettingSearchEntry[] = [
  ...SECTION_ENTRIES,
  ...CONTROL_ENTRIES,
];

/** The entries search offers, given which Host features are available. */
export function availableSettingEntries(available: { slackBridge: boolean }): SettingSearchEntry[] {
  return SETTINGS_SEARCH_REGISTRY.filter(entry => !entry.capability || available[entry.capability]);
}

/** The DOM anchor a settings deep link scrolls to. `null` for standalone
 *  sections (archive/adopt render their own page — no scroll target). */
export function settingAnchorId(entry: SettingSearchEntry): string | null {
  if (entry.control) return `settings-control-${entry.control}`;
  return `settings-section-${entry.navKey}`;
}

export interface CommandSearchEntry {
  /** Real keymap command id — execution goes through the App dispatcher. */
  command: KeymapCommand;
  titleKey: string;
  aliases: string[];
  available: (context: SearchPaletteContext) => boolean;
}

const always = () => true;
const needsSession = (context: SearchPaletteContext) => context.hasActiveSession;
const runsHere = (context: SearchPaletteContext) => context.activeSessionMirrored !== true;

const COMMAND_AVAILABILITY: Partial<Record<KeymapCommand, (context: SearchPaletteContext) => boolean>> = {
  'layout.togglePanel3': context => context.inspectorAvailable,
  'tool.browser': context => context.browserAvailable,
  'tool.sideChat': runsHere,
  'tool.terminal': runsHere,
  'workbench.previousTab': context => context.workbenchActive,
  'workbench.nextTab': context => context.workbenchActive,
  'workbench.closeTab': context => context.workbenchActive,
  'navigation.back': context => context.canGoBack,
  'navigation.forward': context => context.canGoForward,
  'session.sendOrSteer': needsSession,
  'session.previous': needsSession,
  'session.next': needsSession,
  'session.rename': needsSession,
  'session.later': context => context.hasActiveSession && context.activeSessionCanToggleLater === true,
  'session.archive': needsSession,
  'channel.create': context => context.channelCreateAvailable !== false,
};

const COMMAND_ALIASES: Partial<Record<KeymapCommand, string[]>> = {
  'app.settings': ['preferences', 'config'],
  'session.new': ['new conversation'],
  'channel.create': ['create channel', 'new channel', 'channel', 'im channel'],
  'layout.toggleSidebar': ['sidebar'],
  'layout.togglePanel2': ['panel', 'workbench'],
  'layout.togglePanel3': ['inspector'],
  'tool.files': ['files'],
  'tool.diffs': ['diffs', 'diff', 'source control'],
  'tool.history': ['git history', 'commits'],
  'tool.sideChat': ['side chat'],
  'tool.browser': ['web'],
  'tool.terminal': ['shell'],
  'session.sendOrSteer': ['send', 'steer'],
  'session.previous': ['previous conversation'],
  'session.next': ['next conversation'],
  'navigation.back': ['back'],
  'navigation.forward': ['forward'],
  'session.rename': ['rename'],
  'session.later': ['later', 'remind', 'set aside'],
  'session.archive': ['archive'],
};

/** The palette's command catalog follows the real keymap list; the quick
 *  switcher opens this palette itself and is never a row. Every listed
 *  command is executable through the shared dispatcher
 *  (App.handleKeymapCommand) — commands only handled inside the keydown
 *  path are wired there too. */
export const COMMANDS_SEARCH_REGISTRY: readonly CommandSearchEntry[] = KEYMAP_COMMANDS
  .filter(command => command !== 'app.quickSwitcher')
  .map(command => ({
    command,
    titleKey: `settings.keymap.command.${command}`,
    aliases: COMMAND_ALIASES[command] ?? [],
    available: COMMAND_AVAILABILITY[command] ?? always,
  }));

export type RegistryMatch<T> = { entry: T; rank: number };

/**
 * Case-insensitive literal matching over EVERY locale title plus aliases —
 * a zh UI still answers to "Notifications". Rank: exact title < title
 * prefix < title substring < alias hit. Best-first. Chinese short terms
 * match by plain substring — no tokenization.
 */
export function matchRegistryEntries<T extends { titleKey: string; aliases: string[] }>(
  entries: readonly T[],
  query: string,
  titles: (entry: T) => string[],
): Array<RegistryMatch<T>> {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const matches: Array<RegistryMatch<T>> = [];
  for (const entry of entries) {
    let rank = -1;
    for (const title of titles(entry)) {
      const titleText = title.toLowerCase();
      if (titleText === needle) rank = rank === -1 ? 0 : Math.min(rank, 0);
      else if (titleText.startsWith(needle)) rank = rank === -1 ? 1 : Math.min(rank, 1);
      else if (titleText.includes(needle)) rank = rank === -1 ? 2 : Math.min(rank, 2);
    }
    if (rank === -1 && entry.aliases.some(alias => alias.toLowerCase().includes(needle))) rank = 3;
    if (rank >= 0) matches.push({ entry, rank });
  }
  matches.sort((a, b) => a.rank - b.rank);
  return matches;
}
