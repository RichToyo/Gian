import type { SettingsItemKey } from './registry.js';

/**
 * A 0.7.7 Settings section key (the old `SettingsBody` page keys). They
 * live on only as deep links: search results, notifications, desktop menu
 * targets and the Open with button, all resolved by the table below.
 */
export type NavKey =
  | 'appearance'
  | 'keymap'
  | 'executors'
  | 'chat'
  | 'translation'
  | 'files'
  | 'diffs'
  | 'history'
  | 'sidechat'
  | 'browser'
  | 'terminal'
  | 'openwith'
  | 'archive'
  | 'notifications'
  | 'updates'
  | 'account'
  | 'slackBridge';

/**
 * Old Settings deep links (v0.8.2 WS-3a, ia-removal-map.md §2.3). Every key
 * that ever named a Settings place resolves here: the 0.7.7 `NavKey`s
 * (search results, notifications, desktop menu targets, the Open with
 * button), `remote` (removed in 0.8.2, Q3), the 0.8.1 section keys, and the
 * Company IM and GitHub account keys v0.8.4 retired. New item keys resolve
 * to themselves. Unknown keys open General.
 *
 * This module has no React or page imports, so search, desktop navigation
 * and tests can use it cheaply.
 */
export interface SettingsLinkAlias {
  section: SettingsItemKey;
  /** Element id to scroll to on the item's page (a sub-section). `false`:
   *  the page has no anchor, never wait for one. Omitted: only a caller's
   *  own anchor (a control) is scrolled to. */
  anchor?: string | false;
  /** A one-time notice to show (the removed Remote & Devices page). */
  notice?: 'remote-removed';
}

/** Keys that no longer name a Settings page (each resolves to a live one). */
type RetiredSettingsKey = 'remote' | 'custom' | 'companyIm' | 'company-im' | 'github' | 'githubAccount';

/** Every 0.7.7 `NavKey` and every retired key, with its new home. */
export const SETTINGS_LINK_ALIASES: Readonly<Record<NavKey | RetiredSettingsKey, SettingsLinkAlias>> = {
  appearance: { section: 'appearance', anchor: 'settings-section-appearance' },
  keymap: { section: 'shortcuts', anchor: 'settings-section-keymap' },
  executors: { section: 'agents' },
  chat: { section: 'chat', anchor: 'settings-section-chat' },
  translation: { section: 'translation', anchor: 'settings-section-translation' },
  files: { section: 'files', anchor: 'settings-section-files' },
  diffs: { section: 'files', anchor: 'settings-section-diffs' },
  history: { section: 'files', anchor: 'settings-section-history' },
  sidechat: { section: 'files', anchor: 'settings-section-sidechat' },
  browser: { section: 'browser', anchor: 'settings-section-browser' },
  terminal: { section: 'terminal', anchor: 'settings-section-terminal' },
  openwith: { section: 'openwith', anchor: 'settings-section-openwith' },
  archive: { section: 'archive', anchor: false },
  notifications: { section: 'notifications', anchor: 'settings-section-notifications' },
  updates: { section: 'updates', anchor: 'settings-section-updates' },
  account: { section: 'profile', anchor: 'settings-section-account' },
  // v0.8.3 WS-4: Slack Bridge search entries (gated on features.slackBridge).
  slackBridge: { section: 'slack-bridge' },
  remote: { section: 'general', anchor: false, notice: 'remote-removed' },
  custom: { section: 'connectors' },
  // v0.8.4: Company IM and Sign in with GitHub were removed. Saved links,
  // search results and menu targets to them open a page that still exists.
  companyIm: { section: 'general', anchor: false },
  'company-im': { section: 'general', anchor: false },
  github: { section: 'profile', anchor: 'settings-section-account' },
  githubAccount: { section: 'profile', anchor: 'settings-section-account' },
};

/** The new item keys (compile-time exhaustive against `SettingsItemKey`). */
const ITEM_KEYS: Readonly<Record<SettingsItemKey, true>> = {
  profile: true,
  general: true,
  appearance: true,
  notifications: true,
  shortcuts: true,
  chat: true,
  translation: true,
  'slack-bridge': true,
  agents: true,
  automations: true,
  connectors: true,
  files: true,
  browser: true,
  terminal: true,
  openwith: true,
  archive: true,
  updates: true,
};

export const SETTINGS_ITEM_KEYS = Object.keys(ITEM_KEYS) as SettingsItemKey[];

export interface SettingsLinkTarget {
  section: SettingsItemKey;
  anchor: string | false | null;
  notice: 'remote-removed' | null;
}

/** Resolves any Settings key, old or new, to the item that shows it. */
export function resolveSettingsLink(key: string): SettingsLinkTarget {
  const alias = Object.prototype.hasOwnProperty.call(SETTINGS_LINK_ALIASES, key)
    ? SETTINGS_LINK_ALIASES[key as keyof typeof SETTINGS_LINK_ALIASES]
    : null;
  if (alias) return { section: alias.section, anchor: alias.anchor ?? null, notice: alias.notice ?? null };
  if (Object.prototype.hasOwnProperty.call(ITEM_KEYS, key)) return { section: key as SettingsItemKey, anchor: null, notice: null };
  return { section: 'general', anchor: null, notice: null };
}
