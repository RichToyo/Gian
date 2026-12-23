import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { SystemConfig } from '@gian/shared';
import { useT } from '../i18n/index.js';
import { Page, PageHeader } from '../ui/index.js';
import { AvatarFace } from './AvatarPicker.js';
import { SettingsHostProvider, type SettingsHost } from './host.js';
import { ownerWhere, useOwnerName } from './pages/ProfilePage.js';
import type { AppIdentity } from '../controllers/use-app-auth.js';
import { useV08Prefs } from './prefs-adapter.js';
import { useSlackBridgeCapability } from './slack-bridge/capability.js';
import {
  SETTINGS_GROUPS,
  settingsGroupItems,
  settingsItem,
  settingsItemShown,
  settingsPageFor,
  type SettingsCapability,
  type SettingsItemDef,
  type SettingsItemKey,
  type SettingsLocation,
} from './registry.js';
import '../styles/settings-v08.css';
import '../styles/settings.css';

/**
 * The Settings sidebar (v0.8.2 WS-3a, mockups/settings-shell.html): the
 * title, the profile row (Profile & Account), then five quiet groups. Only
 * navigation; the "← Back" row above it is IdeShell's.
 */
export function SettingsNav({ active, onSelect, identity = null }: {
  active: SettingsItemKey;
  onSelect: (section: SettingsItemKey) => void;
  /** Who is signed in; the profile row says where (same line as Account). */
  identity?: AppIdentity | null;
}) {
  const t = useT();
  const prefs = useV08Prefs();
  const name = useOwnerName();
  const navRef = useRef<HTMLElement>(null);
  const profileOn = active === 'profile';
  // Gated items (0.8.3: Slack Bridge) appear once the Host reports them.
  const available = useAvailableCapabilities();

  // Below ~890 px the list scrolls: keep the active item in view.
  useEffect(() => {
    const current = navRef.current?.querySelector<HTMLElement>('[aria-current="page"]');
    if (current && typeof current.scrollIntoView === 'function') current.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const itemButton = (item: SettingsItemDef) => {
    const Icon = item.icon;
    const on = item.key === active;
    return (
      <li key={item.key}>
        <button
          type="button"
          className={`set-nav-item${on ? ' on' : ''}`}
          aria-current={on ? 'page' : undefined}
          data-testid={`settings8-nav-${item.key}`}
          onClick={() => onSelect(item.key)}
        >
          <Icon aria-hidden />
          <span>{t(item.labelKey)}</span>
        </button>
      </li>
    );
  };

  return (
    <nav ref={navRef} className="set-nav" aria-label={t('settings8.title')} data-testid="settings8-nav">
      <h2 className="set-nav-title">{t('settings8.title')}</h2>
      <button
        type="button"
        className={`set-nav-profile${profileOn ? ' on' : ''}`}
        aria-current={profileOn ? 'page' : undefined}
        aria-label={`${t('settings8.nav.profile')}: ${name}`}
        data-testid="settings8-nav-profile"
        onClick={() => onSelect('profile')}
      >
        <AvatarFace name={name} avatar={prefs.owner.avatar} size={36} />
        <span className="set-nav-profile-text">
          <strong>{name}</strong>
          <small>{ownerWhere(t, identity)}</small>
        </span>
      </button>
      {SETTINGS_GROUPS.map(group => (
        <div key={group.key} className="set-nav-group" role="group" aria-labelledby={`set-nav-group-${group.key}`}>
          <div className="set-nav-label" id={`set-nav-group-${group.key}`}>{t(group.labelKey)}</div>
          <ul>{settingsGroupItems(group.key).filter(item => settingsItemShown(item, available)).map(itemButton)}</ul>
        </div>
      ))}
    </nav>
  );
}

/** The Host features gated Settings items need, as far as they are known. */
function useAvailableCapabilities(): ReadonlySet<SettingsCapability> {
  const slackBridge = useSlackBridgeCapability();
  return slackBridge === 'available' ? SLACK_ONLY : NONE;
}
const NONE: ReadonlySet<SettingsCapability> = new Set();
const SLACK_ONLY: ReadonlySet<SettingsCapability> = new Set(['slackBridge']);

const HeaderActionsSlot = createContext<HTMLElement | null>(null);

/**
 * Header buttons for the current page (page contract): rendered on the
 * shell's title row, right-aligned (secondary first, primary last). The
 * page keeps their state; only the DOM goes to the header.
 */
export function SettingsHeaderActions({ children }: { children: ReactNode }) {
  const slot = useContext(HeaderActionsSlot);
  return slot ? createPortal(children, slot) : null;
}

export interface SettingsViewProps {
  location: SettingsLocation;
  config: SystemConfig | null;
  patch: (partial: Partial<SystemConfig>) => void;
  onNavigate: (location: SettingsLocation) => void;
  /** App data and today's views the pages render (host.tsx). */
  host: SettingsHost;
}

/**
 * Settings as a full-shell view: the selected item's page in the main area,
 * framed by its header kind. Form: title row and cards in a centred column
 * that scrolls. List-detail: the same title row across the full width,
 * then the page's own columns. One level only.
 */
export function SettingsView({ location, config, patch, onNavigate, host }: SettingsViewProps) {
  const t = useT();
  const slackBridge = useSlackBridgeCapability(settingsItem(location.section).capability === 'slackBridge');
  // A deep link to a gated item the Host does not offer opens General.
  const blocked = settingsItem(location.section).capability === 'slackBridge' && slackBridge === 'unavailable';
  useEffect(() => {
    if (blocked) onNavigate({ section: 'general' });
    // Only when the gate closes; `onNavigate` may change on each render.
  }, [blocked]);
  const def = settingsItem(blocked ? 'general' : location.section);
  const PageBody = settingsPageFor(def.key);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const navigate = (section: SettingsItemKey) => onNavigate({ section });
  const body = <PageBody item={def.key} config={config} patch={patch} navigate={navigate} />;
  const header = (
    <PageHeader
      className="set-page-header"
      title={t(def.labelKey)}
      description={def.descriptionKey ? t(def.descriptionKey) : undefined}
      actions={<div className="set-header-actions" ref={setSlot} />}
    />
  );

  let frame: ReactNode;
  if (def.ownHeader) {
    frame = <div className="set-own">{body}</div>;
  } else if (def.header === 'list-detail') {
    frame = (
      <>
        <div className="set-ld-head">{header}</div>
        <div className="set-ld-body">{body}</div>
      </>
    );
  } else {
    frame = (
      <div className="set-scroll">
        <Page variant="form" className="set-form">
          {header}
          {body}
        </Page>
      </div>
    );
  }

  return (
    <SettingsHostProvider host={host}>
      <HeaderActionsSlot.Provider value={slot}>
        <main
          className={`set-main set-main-${def.ownHeader ? 'own' : def.header}`}
          data-testid="settings-page"
          data-section={def.key}
          data-header={def.header}
          aria-label={t(def.labelKey)}
        >
          {frame}
        </main>
      </HeaderActionsSlot.Provider>
    </SettingsHostProvider>
  );
}
