import type { ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import type { SystemConfig } from '@gian/shared';
import { SETTINGS_PAGES, type NavKey } from '../components/SettingsBody.js';
import { useT } from '../i18n/index.js';
import {
  SETTINGS_SECTIONS,
  hasLegacyPage,
  registeredSettingsPage,
  type SettingsLocation,
  type SettingsSectionKey,
} from './registry.js';
import { GeneralPage } from './pages/GeneralPage.js';
import { ProfilePage } from './pages/ProfilePage.js';
import { SlotPage } from './pages/SlotPage.js';
import '../styles/settings-v08.css';

/**
 * The Settings sidebar body (Rev 3 Q8): **navigation only**. The "← Back"
 * header above it is IdeShell's.
 */
export function SettingsNav({ active, onSelect }: {
  active: SettingsSectionKey;
  onSelect: (section: SettingsSectionKey) => void;
}) {
  const t = useT();
  return (
    <nav className="set8-nav" aria-label={t('settings8.title')} data-testid="settings8-nav">
      <h2 className="set8-nav-title">{t('settings8.title')}</h2>
      <ul>
        {SETTINGS_SECTIONS.map(section => {
          const Icon = section.icon;
          const on = section.key === active;
          return (
            <li key={section.key}>
              <button
                type="button"
                className={`set8-nav-item${on ? ' on' : ''}`}
                aria-current={on ? 'page' : undefined}
                data-testid={`settings8-nav-${section.key}`}
                onClick={() => onSelect(section.key)}
              >
                <Icon aria-hidden />
                <span>{t(section.labelKey)}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

export interface SettingsViewProps {
  location: SettingsLocation;
  config: SystemConfig | null;
  patch: (partial: Partial<SystemConfig>) => void;
  onNavigate: (location: SettingsLocation) => void;
  /** A 0.7.7 Settings page (SettingsBody) for `key`. */
  renderLegacy: (key: NavKey) => ReactNode;
  /** Agents & Usage (the AgentsView settings layout). */
  renderAgents: () => ReactNode;
  /** Opens today's views for the slots that have no 0.8 page yet. */
  onOpenAutomations?: () => void;
  onOpenConnectors?: () => void;
  /** Until the Connectors & MCP overview registers (M7): today's MCP
   *  servers page, so nothing goes missing. */
  renderConnectors?: () => ReactNode;
  /** 0.8 overview pages (M6/M7, mocks 5 and 6): list + detail across the
   *  whole main area, with their own headings. */
  renderAutomations?: () => ReactNode;
  renderConnectorsPage?: () => ReactNode;
}

function legacyLabelKey(key: NavKey): string | null {
  return SETTINGS_PAGES.find(page => page.sections.includes(key))?.labelKey ?? null;
}

/**
 * Settings as a full-shell view (0.8 M10, mock 7): the page title and the
 * selected section in the main area. Sections with a registered page
 * (registerSettingsPage) render it; Appearance, Chat and Remote & Devices
 * carry the 0.7.7 pages over; General › More opens the other 0.7.7 pages.
 */
export function SettingsView(props: SettingsViewProps) {
  const t = useT();
  const { location, config, patch, onNavigate, renderLegacy } = props;
  const def = SETTINGS_SECTIONS.find(section => section.key === location.section) ?? SETTINGS_SECTIONS[0]!;
  const openSection = (section: SettingsSectionKey, legacy: NavKey | null = null) => onNavigate({ section, legacy });
  const Registered = registeredSettingsPage(def.key);
  const generalSub = def.key === 'general' && location.legacy ? location.legacy : null;
  const subLabel = generalSub ? legacyLabelKey(generalSub) : null;

  const fullPage = def.key === 'automations' ? props.renderAutomations
    : def.key === 'connectors' ? props.renderConnectorsPage
    : undefined;
  if (!Registered && fullPage) {
    return (
      <main className="set8-main set8-full" data-testid="settings-page" data-section={def.key}>
        {fullPage()}
      </main>
    );
  }

  let body: ReactNode;
  if (Registered) {
    body = <Registered config={config} patch={patch} openSection={openSection} />;
  } else {
    switch (def.key) {
      case 'general':
        body = generalSub
          ? <div className="set8-legacy" data-testid={`settings8-legacy-${generalSub}`}>{renderLegacy(generalSub)}</div>
          : <GeneralPage config={config} onOpenLegacy={key => openSection('general', key)} />;
        break;
      case 'appearance':
        body = <div className="set8-legacy">{renderLegacy('appearance')}</div>;
        break;
      case 'chat':
        body = <div className="set8-legacy" data-testid="settings8-chat">{renderLegacy(location.legacy === 'translation' ? 'translation' : 'chat')}</div>;
        break;
      case 'remote':
        body = <div className="set8-legacy" data-testid="settings8-remote">{renderLegacy('remote')}</div>;
        break;
      case 'agents':
        body = <div className="set8-agents">{props.renderAgents()}</div>;
        break;
      case 'profile':
        body = <ProfilePage />;
        break;
      case 'company-im':
        body = hasLegacyPage('companyIm')
          ? <div className="set8-legacy">{renderLegacy('companyIm' as NavKey)}</div>
          : <SlotPage slot="company-im" />;
        break;
      case 'automations':
        body = <SlotPage slot="automations" {...(props.onOpenAutomations ? { onOpen: props.onOpenAutomations } : {})} />;
        break;
      case 'connectors':
        body = props.renderConnectors
          ? <div className="set8-legacy" data-testid="settings8-connectors-legacy">{props.renderConnectors()}</div>
          : <SlotPage slot="connectors" {...(props.onOpenConnectors ? { onOpen: props.onOpenConnectors } : {})} />;
        break;
    }
  }

  return (
    <main className="set8-main" data-testid="settings-page" data-section={def.key}>
      <header className="set8-head">
        {subLabel ? (
          <h1 className="set8-title">
            <button type="button" className="set8-crumb" data-testid="settings8-crumb" onClick={() => openSection('general')}>
              {t(def.labelKey)}
            </button>
            <ChevronRight aria-hidden className="set8-crumb-sep" />
            <span>{t(subLabel)}</span>
          </h1>
        ) : (
          <h1 className="set8-title">{t(def.labelKey)}</h1>
        )}
      </header>
      <div className="set8-scroll">
        <div className="set8-col">{body}</div>
      </div>
    </main>
  );
}
