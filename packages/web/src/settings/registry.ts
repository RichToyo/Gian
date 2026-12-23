/**
 * Settings registry (v0.8.2 WS-3a): the one list of Settings pages.
 *
 * ── Page contract ──────────────────────────────────────────────────────
 * Every Settings page is one entry in `SETTINGS_ITEMS`:
 *
 *   { key, group, labelKey, descriptionKey, icon, header, page }
 *
 * - `key`     a `SettingsItemKey` (the profile row or a sidebar item).
 * - `group`   the sidebar group (`app`, `conversations`, `agents`,
 *             `workbench`, `data`), or `null` for the profile row.
 * - `labelKey` / `descriptionKey`  i18n keys for the sidebar label, the
 *             page title and the one-line description under it.
 * - `header`  `'form'`: the shell draws the page title and description at
 *             the top of a centred 760 px column and scrolls the page
 *             (settings rows in cards). `'list-detail'`: the shell draws the
 *             same title row across the full width and gives the page the
 *             rest of the area, unscrolled, for its list and detail columns
 *             (use `ListDetail` from `../ui` without its `header`).
 * - `page`    a component that receives `SettingsPageProps` and renders the
 *             body only: never its own title, never a second-level page or
 *             a back link. Header buttons go through
 *             `<SettingsHeaderActions>` (SettingsView.tsx), which renders
 *             them on the title row. App data a page needs beyond the props
 *             (identity, sign-out, today's views) comes from
 *             `useSettingsHost()` (host.tsx).
 * - `capability` (optional) a Host feature the item needs. While the Host
 *             does not report it, the item is left out of the sidebar and
 *             search, and a deep link to it opens General (0.8.3: Slack
 *             Bridge, gated on `features.slackBridge`).
 * - `ownHeader` (transitional) the page still draws its own title and
 *             layout from before 0.8.2; the shell gives it the whole area.
 *             Drop it when the page is ported (WS-3c, WS-4a).
 *
 * To add or port a page (WS-3b/3c/3d/4a/6a): put the component in its own
 * file under `pages/`, then change that item's `page` here. One line.
 * Old deep-link keys (0.7.7 `NavKey`s, `remote`, 0.8.1 section keys) are
 * mapped in `aliases.ts`; keep that table in step when a key moves.
 * ───────────────────────────────────────────────────────────────────────
 */
import type { ComponentType } from 'react';
import {
  Archive,
  Bell,
  Bot,
  Building2,
  CalendarClock,
  Download,
  Folder,
  GitBranch,
  Globe,
  Keyboard,
  Languages,
  MessagesSquare,
  Palette,
  Plug,
  SlidersHorizontal,
  SquareTerminal,
  User,
  Waypoints,
  type LucideIcon,
} from 'lucide-react';
import type { SystemConfig } from '@gian/shared';
import { AgentsPage } from './pages/AgentsPage.js';
import { ArchivePage } from './pages/ArchivePage.js';
import { BrowserPage } from './pages/BrowserPage.js';
import { ChatPage } from './pages/ChatPage.js';
import { FilesGitPage } from './pages/FilesGitPage.js';
import { GeneralPage } from './pages/GeneralPage.js';
import { NotificationsPage } from './pages/NotificationsPage.js';
import { OpenWithPage } from './pages/OpenWithPage.js';
import { ProfilePage } from './pages/ProfilePage.js';
import { ShortcutsPage } from './pages/ShortcutsPage.js';
import { SlackBridgePage } from './pages/SlackBridgePage.js';
import { TerminalPage } from './pages/TerminalPage.js';
import { TranslationPage } from './pages/TranslationPage.js';
import { UpdatesPage } from './pages/UpdatesPage.js';
import { AutomationsSettingsItem } from '../automations8/AutomationsSettingsItem.js';
import { ConnectorsSettingsItem } from '../connectors8/ConnectorsSettingsItem.js';
import { CompanyImSettingsItem } from '../company-im/settings/CompanyImSettingsItem.js';
import { AppearancePage } from './pages/AppearancePage.js';

export type SettingsItemKey =
  | 'profile'
  | 'general'
  | 'appearance'
  | 'notifications'
  | 'shortcuts'
  | 'chat'
  | 'translation'
  | 'company-im'
  | 'slack-bridge'
  | 'agents'
  | 'automations'
  | 'connectors'
  | 'files'
  | 'browser'
  | 'terminal'
  | 'openwith'
  | 'archive'
  | 'updates';

export type SettingsGroupKey = 'app' | 'conversations' | 'agents' | 'workbench' | 'data';

export type SettingsHeaderKind = 'form' | 'list-detail';

/** A Host feature an item needs (`features.<name>` on `/api/capabilities`). */
export type SettingsCapability = 'slackBridge';

/** What every Settings page receives. */
export interface SettingsPageProps {
  /** This page's own key. */
  item: SettingsItemKey;
  /** The rendered config (`settings.save` overlays applied); null until loaded. */
  config: SystemConfig | null;
  /** Saves a partial config through the `settings.save` operation. */
  patch: (partial: Partial<SystemConfig>) => void;
  /** Opens another Settings item (old deep-link keys go through aliases.ts). */
  navigate: (key: SettingsItemKey) => void;
}

export interface SettingsItemDef {
  key: SettingsItemKey;
  group: SettingsGroupKey | null;
  labelKey: string;
  descriptionKey?: string;
  icon: LucideIcon;
  header: SettingsHeaderKind;
  page: ComponentType<SettingsPageProps>;
  capability?: SettingsCapability;
  ownHeader?: boolean;
}

export const SETTINGS_GROUPS: ReadonlyArray<{ key: SettingsGroupKey; labelKey: string }> = [
  { key: 'app', labelKey: 'settings8.group.app' },
  { key: 'conversations', labelKey: 'settings8.group.conversations' },
  { key: 'agents', labelKey: 'settings8.group.agents' },
  { key: 'workbench', labelKey: 'settings8.group.workbench' },
  { key: 'data', labelKey: 'settings8.group.data' },
];

/** The registry, in sidebar order (ia-removal-map.md §2.1). */
export const SETTINGS_ITEMS: readonly SettingsItemDef[] = [
  { key: 'profile', group: null, labelKey: 'settings8.nav.profile', descriptionKey: 'settings8.desc.profile', icon: User, header: 'form', page: ProfilePage },
  { key: 'general', group: 'app', labelKey: 'settings8.nav.general', descriptionKey: 'settings8.desc.general', icon: SlidersHorizontal, header: 'form', page: GeneralPage },
  { key: 'appearance', group: 'app', labelKey: 'settings8.nav.appearance', descriptionKey: 'settings8.desc.appearanceSkins', icon: Palette, header: 'form', page: AppearancePage },
  { key: 'notifications', group: 'app', labelKey: 'settings8.nav.notifications', descriptionKey: 'settings8.desc.notifications', icon: Bell, header: 'form', page: NotificationsPage },
  { key: 'shortcuts', group: 'app', labelKey: 'settings8.nav.shortcuts', descriptionKey: 'settings8.desc.shortcuts', icon: Keyboard, header: 'form', page: ShortcutsPage },
  { key: 'chat', group: 'conversations', labelKey: 'settings8.nav.chat', descriptionKey: 'settings8.desc.chat', icon: MessagesSquare, header: 'form', page: ChatPage },
  { key: 'translation', group: 'conversations', labelKey: 'settings8.nav.translation', descriptionKey: 'settings8.desc.translation', icon: Languages, header: 'form', page: TranslationPage },
  { key: 'company-im', group: 'conversations', labelKey: 'settings8.nav.companyIm', descriptionKey: 'settings8.desc.companyIm', icon: Building2, header: 'form', page: CompanyImSettingsItem },
  { key: 'slack-bridge', group: 'conversations', labelKey: 'settings8.nav.slackBridge', descriptionKey: 'slackBridge.subtitle', icon: Waypoints, header: 'form', page: SlackBridgePage, capability: 'slackBridge' },
  { key: 'agents', group: 'agents', labelKey: 'settings8.nav.agents', descriptionKey: 'agents.page.description', icon: Bot, header: 'list-detail', page: AgentsPage },
  { key: 'automations', group: 'agents', labelKey: 'settings8.nav.automations', descriptionKey: 'settings8.desc.automations', icon: CalendarClock, header: 'list-detail', page: AutomationsSettingsItem },
  { key: 'connectors', group: 'agents', labelKey: 'settings8.nav.connectors', descriptionKey: 'settings8.desc.connectors', icon: Plug, header: 'list-detail', page: ConnectorsSettingsItem },
  { key: 'files', group: 'workbench', labelKey: 'settings8.nav.files', descriptionKey: 'settings8.desc.files', icon: GitBranch, header: 'form', page: FilesGitPage },
  { key: 'browser', group: 'workbench', labelKey: 'settings8.nav.browser', descriptionKey: 'settings8.desc.browser', icon: Globe, header: 'form', page: BrowserPage },
  { key: 'terminal', group: 'workbench', labelKey: 'settings8.nav.terminal', descriptionKey: 'settings8.desc.terminal', icon: SquareTerminal, header: 'form', page: TerminalPage },
  { key: 'openwith', group: 'workbench', labelKey: 'settings8.nav.openwith', descriptionKey: 'settings8.desc.openwith', icon: Folder, header: 'form', page: OpenWithPage },
  { key: 'archive', group: 'data', labelKey: 'settings8.nav.archive', descriptionKey: 'settings8.desc.archive', icon: Archive, header: 'form', page: ArchivePage },
  { key: 'updates', group: 'data', labelKey: 'settings8.nav.updates', descriptionKey: 'settings8.desc.updates', icon: Download, header: 'form', page: UpdatesPage },
];

export function isSettingsItemKey(value: string): value is SettingsItemKey {
  return SETTINGS_ITEMS.some(item => item.key === value);
}

export function settingsItem(key: SettingsItemKey): SettingsItemDef {
  return SETTINGS_ITEMS.find(item => item.key === key) ?? SETTINGS_ITEMS[1]!;
}

/** The items of one sidebar group, in order (gated items included). */
export function settingsGroupItems(group: SettingsGroupKey): SettingsItemDef[] {
  return SETTINGS_ITEMS.filter(item => item.group === group);
}

/** Whether an item is shown, given which Host features are available. */
export function settingsItemShown(item: Pick<SettingsItemDef, 'capability'>, available: ReadonlySet<SettingsCapability>): boolean {
  return !item.capability || available.has(item.capability);
}

/** Where Settings is: one item. There are no second-level pages. */
export interface SettingsLocation {
  section: SettingsItemKey;
}

const overrides = new Map<SettingsItemKey, ComponentType<SettingsPageProps>>();

/**
 * Replaces an item's page at run time (harness scenes and tests). Product
 * pages register in `SETTINGS_ITEMS` instead. The last call for a key wins.
 */
export function registerSettingsPage(key: SettingsItemKey, page: ComponentType<SettingsPageProps>): void {
  overrides.set(key, page);
}

/** The page component for `key`: a run-time override, else the registry's. */
export function settingsPageFor(key: SettingsItemKey): ComponentType<SettingsPageProps> {
  return overrides.get(key) ?? settingsItem(key).page;
}
