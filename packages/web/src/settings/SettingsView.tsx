import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { SystemConfig } from '@gian/shared';
import { useT } from '../i18n/index.js';
import { PageBody, PageHeader, sideList, SideRow, SideSection } from '../ui/index.js';
import { AvatarFace } from './AvatarPicker.js';
import { SettingsHostProvider, type SettingsHost } from './host.js';
import { ownerWhere, useOwnerName } from './pages/ProfilePage.js';
import type { AppIdentity } from '../controllers/use-app-auth.js';
import { useV08Prefs } from './prefs-adapter.js';
import { useBotActivityCapability } from './bot-activity/capability.js';
import { useDelegationCapability } from './delegation/capability.js';
import type { Gate } from './gate.js';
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
import '../styles/settings.css';

/**
 * The list of the pages, in the sidebar: the title, the owner's row (Profile &
 * Account), then five groups. The rows are those of every sidebar
 * (ui/SideList.tsx), with the sizes of a list of pages. The "← Back" row above
 * it is IdeShell's.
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
  // Gated items (Slack Bridge, Delegation, Bot activity) appear once the Host reports them.
  const available = useAvailableCapabilities();

  // Below ~890 px the list scrolls: keep the active item in view.
  useEffect(() => {
    const current = navRef.current?.querySelector<HTMLElement>('[aria-current="page"]');
    if (current && typeof current.scrollIntoView === 'function') current.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const itemRow = ({ key, icon: Icon, labelKey }: SettingsItemDef) => (
    <SideRow key={key} icon={<Icon aria-hidden />} name={t(labelKey)} current={key === active} data-testid={`settings8-nav-${key}`} onClick={() => onSelect(key)} />
  );

  return (
    <nav ref={navRef} {...sideList('side-scroll is-pages')} aria-label={t('settings8.title')} data-testid="settings8-nav">
      <h2 className="side-title set-nav-title">{t('settings8.title')}</h2>
      <SideRow
        icon={<AvatarFace name={name} avatar={prefs.owner.avatar} size={20} />}
        name={name}
        after={<span className="side-after is-read">{ownerWhere(t, identity)}</span>}
        more={ownerWhere(t, identity)}
        current={active === 'profile'}
        aria-label={`${t('settings8.nav.profile')}: ${name}`}
        data-testid="settings8-nav-profile"
        onClick={() => onSelect('profile')}
      />
      {SETTINGS_GROUPS.map(group => (
        <SideSection key={group.key} id={`set-nav-group-${group.key}`} label={t(group.labelKey)}>
          {settingsGroupItems(group.key).filter(item => settingsItemShown(item, available)).map(itemRow)}
        </SideSection>
      ))}
    </nav>
  );
}

/** What is known of the Host features that gated items need. `wanted` says
 *  which of them are read when nothing is known yet. */
function useSettingsGates(wanted: (capability: SettingsCapability) => boolean = () => true): Record<SettingsCapability, Gate> {
  const slackBridge = useSlackBridgeCapability(wanted('slackBridge'));
  const routingProfiles = useDelegationCapability(wanted('routingProfiles'));
  const paLifecycleV2 = useBotActivityCapability(wanted('paLifecycleV2'));
  return useMemo(() => ({ slackBridge, routingProfiles, paLifecycleV2 }), [slackBridge, routingProfiles, paLifecycleV2]);
}

/** The Host features gated Settings items need, as far as they are known. */
function useAvailableCapabilities(): ReadonlySet<SettingsCapability> {
  const gates = useSettingsGates();
  return useMemo(() => new Set((Object.keys(gates) as SettingsCapability[]).filter(capability => gates[capability] === 'available')), [gates]);
}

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
 * Settings as a full-shell view: the selected item's page in the main area. A
 * form is a column from the left edge that scrolls, its title first; a page
 * with a list or with parts brings its own header.
 */
export function SettingsView({ location, config, patch, onNavigate, host }: SettingsViewProps) {
  const t = useT();
  const { capability: needs } = settingsItem(location.section);
  const gates = useSettingsGates(capability => capability === needs);
  // A deep link to a gated item the Host does not offer opens General.
  const blocked = needs !== undefined && gates[needs] === 'unavailable';
  useEffect(() => {
    if (blocked) onNavigate({ section: 'general' });
    // Only when the gate closes; `onNavigate` may change on each render.
  }, [blocked]);
  const def = settingsItem(blocked ? 'general' : location.section);
  const SettingsPage = settingsPageFor(def.key);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const navigate = (section: SettingsItemKey) => onNavigate({ section });
  const body = <SettingsPage item={def.key} config={config} patch={patch} navigate={navigate} />;
  const header = (
    <PageHeader
      title={t(def.labelKey)}
      description={def.descriptionKey ? t(def.descriptionKey) : undefined}
      actions={<div className="set-header-actions" ref={setSlot} />}
    />
  );

  return (
    <SettingsHostProvider host={host}>
      <HeaderActionsSlot.Provider value={slot}>
        <main
          className="set-main"
          data-testid="settings-page"
          data-section={def.key}
          data-header={def.header}
          aria-label={t(def.labelKey)}
        >
          {def.header === 'own' ? body : <PageBody>{header}{body}</PageBody>}
        </main>
      </HeaderActionsSlot.Provider>
    </SettingsHostProvider>
  );
}
