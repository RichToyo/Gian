import type { ComponentType } from 'react';
import {
  Building2,
  CalendarClock,
  Gauge,
  MessagesSquare,
  MonitorSmartphone,
  Palette,
  Plug,
  SlidersHorizontal,
  User,
  type LucideIcon,
} from 'lucide-react';
import type { SystemConfig } from '@gian/shared';
import { SETTINGS_PAGES, type NavKey } from '../components/SettingsBody.js';

/**
 * Settings full view (0.8 M10, Rev 2 B2.3 / Rev 3 Q8 / Rev 6): the sections
 * the navigation-only sidebar lists, in the mock's order. Every list and
 * setting renders in the main area.
 */
export type SettingsSectionKey =
  | 'general'
  | 'appearance'
  | 'chat'
  | 'agents'
  | 'automations'
  | 'connectors'
  | 'remote'
  | 'company-im'
  | 'profile';

export interface SettingsSectionDef {
  key: SettingsSectionKey;
  labelKey: string;
  icon: LucideIcon;
}

export const SETTINGS_SECTIONS: readonly SettingsSectionDef[] = [
  { key: 'general', labelKey: 'settings8.nav.general', icon: SlidersHorizontal },
  { key: 'appearance', labelKey: 'settings8.nav.appearance', icon: Palette },
  { key: 'chat', labelKey: 'settings8.nav.chat', icon: MessagesSquare },
  { key: 'agents', labelKey: 'settings8.nav.agents', icon: Gauge },
  { key: 'automations', labelKey: 'settings8.nav.automations', icon: CalendarClock },
  { key: 'connectors', labelKey: 'settings8.nav.connectors', icon: Plug },
  { key: 'remote', labelKey: 'settings8.nav.remote', icon: MonitorSmartphone },
  { key: 'company-im', labelKey: 'settings8.nav.companyIm', icon: Building2 },
  { key: 'profile', labelKey: 'settings8.nav.profile', icon: User },
];

export function isSettingsSectionKey(value: string): value is SettingsSectionKey {
  return SETTINGS_SECTIONS.some(section => section.key === value);
}

/**
 * Where a 0.7.7 Settings page (a SettingsBody `NavKey`) lives in 0.8. Pages
 * not listed here stay reachable as **General › More** sub-pages, so a page
 * added to today's Settings structure (SettingsBody NAV_GROUPS) shows up
 * without touching this view. Map it to a section here to move it.
 *
 * Company IM (lane 1): either register a page with
 * `registerSettingsPage('company-im', Component)`, or add a SettingsBody
 * page keyed `companyIm` and it renders in the Company IM slot.
 */
export const LEGACY_SECTION_HOME: Readonly<Record<string, SettingsSectionKey>> = {
  appearance: 'appearance',
  chat: 'chat',
  translation: 'chat',
  remote: 'remote',
  companyIm: 'company-im',
};

export interface SettingsLocation {
  section: SettingsSectionKey;
  /** A 0.7.7 page shown inside the section (General › More, or the page
   *  that backs a section such as Chat). */
  legacy: NavKey | null;
}

/** The 0.8 location for a 0.7.7 deep link (search, desktop targets). */
export function locationForLegacy(key: NavKey): SettingsLocation {
  const home = LEGACY_SECTION_HOME[key];
  if (home) return { section: home, legacy: key };
  return { section: 'general', legacy: key };
}

/** 0.7.7 pages that have no 0.8 section of their own: General › More. */
export function generalMorePages(): Array<{ key: NavKey; labelKey: string }> {
  return SETTINGS_PAGES
    .filter(page => !page.sections.some(section => LEGACY_SECTION_HOME[section]))
    .map(page => ({ key: page.key, labelKey: page.labelKey }));
}

/** Whether today's Settings structure has a page for `key`. */
export function hasLegacyPage(key: string): boolean {
  return SETTINGS_PAGES.some(page => page.key === key);
}

/** What a registered section page receives. */
export interface SettingsPageProps {
  config: SystemConfig | null;
  patch: (partial: Partial<SystemConfig>) => void;
  openSection: (section: SettingsSectionKey, legacy?: NavKey | null) => void;
}

const registeredPages = new Map<SettingsSectionKey, ComponentType<SettingsPageProps>>();

/**
 * Fill a section slot (Company IM, Automations, Connectors & MCP) with a
 * page. Call it at module load; the last registration for a key wins.
 */
export function registerSettingsPage(key: SettingsSectionKey, page: ComponentType<SettingsPageProps>): void {
  registeredPages.set(key, page);
}

export function registeredSettingsPage(key: SettingsSectionKey): ComponentType<SettingsPageProps> | null {
  return registeredPages.get(key) ?? null;
}
