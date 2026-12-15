import { Fragment, useEffect, useRef, useState } from 'react';
import { BotExchangeCapSetting } from '../bots/groups/GroupSettings.js';
import { ExternalLink, X } from 'lucide-react';
import { ICON_SIZE_SMALL } from '@gian/chat-ui';
import type {
  ChatFontFamily,
  ExternalEditor,
  GianScreenshotPreferences,
  GianScreenshotState,
  KeymapCommand,
  OpenFileCategory,
  SystemConfig,
  TerminalOptions,
  TerminalPreferences,
  Workspace,
} from '@gian/shared';
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  DEFAULT_TERMINAL_PREFERENCES,
  KEYMAP_COMMANDS,
  FRAME_OPACITY_DEFAULT,
  FRAME_OPACITY_MIN,
  DEFAULT_CHAT_FONT_SIZE,
  MAX_CHAT_FONT_SIZE,
  MIN_CHAT_FONT_SIZE,
} from '@gian/shared';
import {
  MAX_ZOOM_PERCENT,
  MIN_ZOOM_PERCENT,
  ZOOM_STEP_PERCENT,
  setMinimapEnabled,
  setZoomPercent,
  useMinimapEnabled,
  useZoomPercent,
} from '../display-prefs.js';
import {
  acceleratorDisplayParts,
  acceleratorFromEvent,
  comboDisplayParts,
  comboFromEvent,
  isKeymapCustomized,
  keymapConflict,
  useKeymap,
} from '../shortcut-prefs.js';
import { desktopBridge } from '../desktop-bridge.js';
import {
  browserNotificationPermission,
  loadDeviceNotificationPrefs,
  requestDesktopNotificationPermission,
  saveDeviceNotificationPrefs,
  type BrowserNotificationPermission,
  type DeviceNotificationPrefs,
} from '../notifications.js';
import { confirm, toast } from '../feedback.js';
import { AUTH_ENTITY_KEY } from '../operations/auth.js';
import { showGettingStarted } from '../getting-started/state.js';
import { GitHubConnect } from './GitHubConnect.js';
import { BROWSER_PROFILE_ENTITY_KEY } from '../operations/browser.js';
import {
  useOperationDispatch,
  useOperationPending,
  useOperationStoreOptional,
  waitForRunSettle,
} from '../operations/use-operations.js';
import { refreshBots } from '../bots/bots-store.js';
import { AppIcon } from './AppIcon.js';
import { DEFAULT_OPEN_TARGET } from './sheet-model.js';
import { useT } from '../i18n/index.js';
import type { AppIdentity } from '../controllers/use-app-auth.js';
import { SettingsArchivePage } from './SettingsManagementPages.js';
import { SettingsRemotePage } from './SettingsRemotePage.js';
import { CompanyImSettingsPage } from '../company-im/settings/CompanyImSettingsPage.js';
import type { RemoteSettingsController } from '../remote-settings/types.js';
import { ToolSettingsPage } from './SettingsPreferencePages.js';
import { SettingsStepper } from './SettingsStepper.js';
import { SettingsTranslation } from '../translation/SettingsTranslation.js';

const OPEN_CATEGORIES: Array<{ key: OpenFileCategory; labelKey: string }> = [
  { key: 'code', labelKey: 'settings.openapps.code' },
  { key: 'web', labelKey: 'settings.openapps.web' },
  { key: 'images', labelKey: 'settings.openapps.images' },
  { key: 'pdf', labelKey: 'settings.openapps.pdf' },
  { key: 'other', labelKey: 'settings.openapps.other' },
];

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
  | 'remote'
  | 'companyIm';

/** Dropdown option lists. Zoom uses the same step lattice the slider
 *  exposed (and Cmd+/- still snaps to); chat font sizes are concrete px. */
const ZOOM_OPTIONS: readonly number[] = (() => {
  const options: number[] = [];
  for (let p = MIN_ZOOM_PERCENT; p <= MAX_ZOOM_PERCENT; p += ZOOM_STEP_PERCENT) options.push(p);
  return options;
})();

const CHAT_FONT_SIZE_OPTIONS: readonly number[] = (() => {
  const options: number[] = [];
  for (let px = MIN_CHAT_FONT_SIZE; px <= MAX_CHAT_FONT_SIZE; px += 1) options.push(px);
  // The default is a half pixel (17.5px), so it joins the whole-pixel steps.
  if (!options.includes(DEFAULT_CHAT_FONT_SIZE)) options.push(DEFAULT_CHAT_FONT_SIZE);
  return options.sort((a, b) => a - b);
})();

const CHAT_FONT_FAMILY_LABEL_KEYS: Record<ChatFontFamily, string> = {
  system: 'settings.chat.font.system',
  manrope: 'settings.chat.font.manrope',
  serif: 'settings.chat.font.serif',
  mono: 'settings.chat.font.mono',
};

/** A Settings page: related sections shown together, one page at a time.
 *  `key` is the page's first section — what the side list selects and what
 *  a deep link to any of its sections resolves to. */
interface SettingsPage {
  key: NavKey;
  labelKey: string;
  sections: readonly NavKey[];
}

/** Side list: pages in three groups. Connections also links out to the
 *  Agents page (Agent management lives there, not in Settings). */
const NAV_GROUPS: Array<{ labelKey: string; pages: SettingsPage[] }> = [
  {
    labelKey: 'settings.nav.group.app',
    pages: [
      { key: 'appearance', labelKey: 'settings.page.general', sections: ['appearance'] },
      { key: 'chat', labelKey: 'settings.page.chat', sections: ['chat', 'translation'] },
      { key: 'files', labelKey: 'settings.page.workbench', sections: ['files', 'diffs', 'history', 'sidechat'] },
      { key: 'browser', labelKey: 'settings.page.browserTerminal', sections: ['browser', 'terminal'] },
      { key: 'openwith', labelKey: 'settings.section.openwith', sections: ['openwith'] },
      { key: 'keymap', labelKey: 'settings.page.shortcuts', sections: ['keymap'] },
      { key: 'notifications', labelKey: 'settings.page.notifications', sections: ['notifications', 'updates'] },
    ],
  },
  {
    labelKey: 'settings.nav.group.connections',
    pages: [
      { key: 'remote', labelKey: 'settings.section.remote', sections: ['remote'] },
      { key: 'companyIm', labelKey: 'settings.section.companyIm', sections: ['companyIm'] },
      { key: 'account', labelKey: 'settings.section.account', sections: ['account'] },
    ],
  },
  {
    labelKey: 'settings.nav.group.data',
    pages: [
      { key: 'archive', labelKey: 'settings.section.archive', sections: ['archive'] },
    ],
  },
];

export const SETTINGS_PAGES = NAV_GROUPS.flatMap(group => group.pages);

/** The page that shows `section`; unknown keys (the retired AI Agents card)
 *  open General. */
export function settingsPageOf(section: NavKey): SettingsPage {
  return SETTINGS_PAGES.find(page => page.sections.includes(section)) ?? SETTINGS_PAGES[0]!;
}

// Workspace management moved to the Project rail's group menu (2026-09-06);
// Settings keeps only Archive as a standalone management page.
const STANDALONE_SECTIONS = new Set<NavKey>(['archive']);

/** Standalone sections render their own page — there is no
 *  `settings-section-*` anchor to scroll to. Deep links must not spin a
 *  scroll retry against an anchor that never exists. */
export function settingsSectionHasAnchor(key: NavKey): boolean {
  return !STANDALONE_SECTIONS.has(key);
}

function newEditorId(): string {
  return (globalThis.crypto?.randomUUID?.() ?? `ed-${Date.now()}-${Math.random().toString(16).slice(2)}`);
}

function editorsEqual(a: ExternalEditor[], b: ExternalEditor[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!, y = b[i]!;
    if (x.id !== y.id || x.name !== y.name || x.command !== y.command) return false;
    if (x.args.length !== y.args.length) return false;
    for (let j = 0; j < x.args.length; j++) {
      if (x.args[j] !== y.args[j]) return false;
    }
  }
  return true;
}

interface Props {
  /** Rendered config — canonical + settings.save overlays merged by App. */
  config: SystemConfig | null;
  /** Installed apps (macOS) for the "Add application" picker. */
  apps?: string[];
  terminalOptions?: TerminalOptions | null;
  /** Which section to render — controlled by App and selected from the
   *  internal Panel-2 navigation. */
  activeSection?: NavKey;
  onSectionChange?: (section: NavKey) => void;
  workspaces?: Workspace[];
  identity?: AppIdentity | null;
  onSignOut?: () => void;
  /** WP4: Agent management lives on the top-level Agents page; the Settings
   *  AI Agents section links out through this. */
  onOpenAgentsPage?: () => void;
  /** Remote Settings backend contract (WP5). Null = Host remote subsystem not
   *  available in this build; the section renders its unavailable state. */
  remoteController?: RemoteSettingsController | null;
  /** The Settings section (0.7.0): the page list lives in Panel 1, so the body
   *  renders only the selected page. */
  listInPanel1?: boolean;
  /** The host already shows the page title (the 0.8 Settings view, M10):
   *  the page's first section drops its own heading, so the title shows
   *  once. Later sections keep theirs as sub-headings. */
  pageTitleShown?: boolean;
}

/** Settings v4 — a Panel-2-owned surface. Ordinary preferences form one
 *  continuous document with an internal scroll locator; Archive remains a
 *  standalone management page (Workspaces moved to the Project
 *  rail's group menu, 2026-09-06). Narrow Panel 2 widths fold
 *  the locator into the local header instead of borrowing Panel 3.
 *
 *  Phase 3b (UI Operation Layer): every mutation here dispatches a registered
 *  operation — `settings.save` (optimistic overlays on the rendered config),
 *  `auth.githubLogin` and `auth.logout`. Busy states derive from the
 *  runs, not local flags. Agent management moved to the top-level Agents page
 *  (WP4, issue #146); the AI Agents section is a link-out card. */
export function SettingsBody({
  config,
  apps,
  terminalOptions = null,
  activeSection = 'appearance',
  identity = null,
  onSignOut,
  onSectionChange,
  workspaces = [],
  onOpenAgentsPage,
  remoteController = null,
  listInPanel1 = false,
  pageTitleShown = false,
}: Props) {
  const t = useT();
  if (!config) return <div style={{ padding: 20, color: 'var(--text-3)' }}>{t('common.loading')}</div>;
  return (
    <SettingsBodyInner
      config={config}
      apps={apps ?? []}
      terminalOptions={terminalOptions}
      activeSection={activeSection}
      identity={identity}
      onSignOut={onSignOut}
      onSectionChange={onSectionChange}
      workspaces={workspaces}
      onOpenAgentsPage={onOpenAgentsPage}
      remoteController={remoteController}
      listInPanel1={listInPanel1}
      pageTitleShown={pageTitleShown}
    />
  );
}

function SettingsBodyInner({
  config, apps, terminalOptions, activeSection, identity, onSignOut,
  onSectionChange, workspaces,
  onOpenAgentsPage, remoteController, listInPanel1, pageTitleShown,
}: {
  listInPanel1: boolean;
  pageTitleShown: boolean;
  config: SystemConfig;
  apps: string[];
  terminalOptions: TerminalOptions | null;
  activeSection: NavKey;
  identity: AppIdentity | null;
  onSignOut?: () => void;
  onSectionChange?: (section: NavKey) => void;
  workspaces: Workspace[];
  onOpenAgentsPage?: () => void;
  remoteController: RemoteSettingsController | null;
}) {
  const t = useT();
  const dispatch = useOperationDispatch();
  const operations = useOperationStoreOptional();
  const browserAvailable = !!desktopBridge()?.browser;
  const screenshotAvailable = !!desktopBridge()?.screenshot;
  // Liquid-glass frame transparency is a macOS Desktop capability; the
  // browser (no bridge) and other platforms keep the frame opaque.
  const frameGlassCapable = desktopBridge()?.platform === 'darwin';
  const [screenshotState, setScreenshotState] = useState<GianScreenshotState | null>(null);
  const [screenshotPreferences, setScreenshotPreferences] =
    useState<GianScreenshotPreferences | null>(null);
  const clearingBrowserData = useOperationPending(BROWSER_PROFILE_ENTITY_KEY, 'browser.clearData');
  const minimapOn = useMinimapEnabled();
  const zoomPercent = useZoomPercent();
  const [editors, setEditors] = useState<ExternalEditor[]>(config.external_editors);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const mainRef = useRef<HTMLDivElement>(null);
  const activeSectionRef = useRef(activeSection);
  const standaloneSection = STANDALONE_SECTIONS.has(activeSection) ? activeSection : null;
  activeSectionRef.current = activeSection;
  // One page at a time: only the active page's sections render visibly.
  const page = settingsPageOf(activeSection);
  const onPage = (section: NavKey) => page.sections.includes(section);
  // A section's own heading, unless it would repeat the host's page title.
  const sectionTitle = (section: NavKey, labelKey: string) => (
    pageTitleShown && page.sections[0] === section ? null : <h3 className="s2-sectiontitle">{t(labelKey)}</h3>
  );

  function navigateToSection(section: NavKey) {
    onSectionChange?.(section);
    setMobileNavOpen(false);
    if (STANDALONE_SECTIONS.has(section)) return;
    requestAnimationFrame(() => {
      if (settingsPageOf(section).sections[0] === section) {
        mainRef.current?.scrollTo?.({ top: 0 });
        return;
      }
      document.getElementById(`settings-section-${section}`)?.scrollIntoView({
        behavior: 'smooth',
        block: 'start',
      });
    });
  }

  // A new page starts at its top.
  useEffect(() => {
    mainRef.current?.scrollTo?.({ top: 0 });
  }, [page.key]);

  // Sync local editor state when config is replaced from outside (e.g. initial
  // load, or a settings.save rollback restoring the canonical list).
  useEffect(() => {
    setEditors(config.external_editors);
  }, [config.external_editors]);

  useEffect(() => {
    const screenshot = desktopBridge()?.screenshot;
    if (!screenshot || activeSection !== 'keymap') return;
    let alive = true;
    void screenshot.getState().then(state => {
      if (alive) setScreenshotState(state);
    });
    void screenshot.getPreferences().then(preferences => {
      if (alive) setScreenshotPreferences(preferences);
    });
    return () => { alive = false; };
  }, [activeSection]);

  // Debounced auto-save: dispatch the final write 500ms after the user stops
  // typing. Skip when local matches prop (initial mount, post-sync — the
  // optimistic overlay makes them equal right after the dispatch). The
  // debounce stays in the view; the operation sees only the final write.
  useEffect(() => {
    if (editorsEqual(editors, config.external_editors)) return;
    const handle = setTimeout(() => {
      dispatch('settings.save', { patch: { external_editors: editors } });
    }, 500);
    return () => clearTimeout(handle);
  }, [editors, config.external_editors, dispatch]);

  function patch(partial: Partial<SystemConfig>) {
    dispatch('settings.save', { patch: partial });
  }

  // Bots on/off (they used to be switched on the Agents page). Once the Host
  // saved it, the Messages list reads bots again; a failed save reads back
  // the unchanged state.
  function setBotsEnabled(next: boolean) {
    const run = dispatch('settings.save', { patch: { assistants_enabled: next } });
    const settled = operations ? waitForRunSettle(operations, run.id) : Promise.resolve();
    void settled.then(() => refreshBots());
  }

  function patchEditors(next: ExternalEditor[]) {
    setEditors(next);
  }

  // "Default apps" (below) picks from the curated "Open with" list — the apps
  // the user added above — plus Gian Browser and the fixed system targets.
  // It deliberately does NOT offer the full scanned app catalog.
  const editorAppNames = [...new Set(editors.map(e => e.name.trim()).filter(Boolean))];

  return (
    <div className={`settings2${listInPanel1 ? ' in-section' : ''}`} data-testid="settings-body">
      <div className="settings2-frame">
      {!listInPanel1 && <>
      <header className="settings2-mobile-head">
        <button type="button" className="iconbtn settings2-nav-toggle"
                aria-label={t('settings.navigation.open')}
                aria-expanded={mobileNavOpen}
                onClick={() => setMobileNavOpen(open => !open)}>
          <span aria-hidden>☰</span>
        </button>
        <strong>{t(navLabelKey(activeSection))}</strong>
      </header>
      <aside className="settings2-internal-nav" aria-label={t('settings.title')}>
        <div className="settings2-nav-title">{t('settings.title')}</div>
        <SettingsNavList active={activeSection} onSelect={navigateToSection} onOpenAgents={onOpenAgentsPage} />
      </aside>
      {mobileNavOpen && (
        <div className="settings2-mobile-nav" role="dialog" aria-label={t('settings.title')}>
          <SettingsNavList active={activeSection} onSelect={navigateToSection} onOpenAgents={onOpenAgentsPage} />
        </div>
      )}
      </>}
      <div className="settings2-main" ref={mainRef}>
        {standaloneSection === null ? <>
        {/* ── Appearance ── */}
        <section id="settings-section-appearance" data-settings-section="appearance" hidden={!onPage('appearance')}
                 className="s2-section" style={{ order: 1 }}>
          {sectionTitle('appearance', 'settings.section.appearance')}
          <div className="s2-card">
            <dl className="kv-grid">
              <dt>{t('settings.appearance.theme')}</dt>
              <dd id="settings-control-appearance.theme">
                <select
                  className="select"
                  aria-label={t('settings.appearance.theme')}
                  value={config.theme}
                  onChange={e => {
                    const theme = e.target.value as SystemConfig['theme'];
                    // Accents are decoupled from themes: switching theme keeps
                    // the current accent.
                    patch({ theme });
                  }}
                >
                  <option value="light">{t('settings.theme.light')}</option>
                  <option value="warm">{t('settings.theme.warm')}</option>
                  <option value="dark">{t('settings.theme.dark')}</option>
                  <option value="system">{t('settings.theme.system')}</option>
                </select>
              </dd>
              {config.theme === 'system' && (
                <>
                  <dt>{t('settings.appearance.systemLight')}</dt>
                  <dd>
                    <select
                      className="select"
                      aria-label={t('settings.appearance.systemLight')}
                      value={config.system_light_theme ?? 'warm'}
                      onChange={e => patch({
                        system_light_theme: e.target.value as 'light' | 'warm',
                      })}
                    >
                      <option value="light">{t('settings.theme.light')}</option>
                      <option value="warm">{t('settings.theme.warm')}</option>
                    </select>
                  </dd>
                </>
              )}
              <dt>{t('settings.appearance.accent')}</dt>
              <dd id="settings-control-appearance.accent">
                <div className="accent-row">
                  {([
                    ['rose',   'Rose',   'oklch(0.55 0.15   5)'],
                    ['ember',  'Ember',  'oklch(0.55 0.14  35)'],
                    ['citron', 'Citron', 'oklch(0.55 0.13  95)'],
                    ['moss',   'Moss',   'oklch(0.55 0.11 150)'],
                    ['teal',   'Teal',   'oklch(0.55 0.11 195)'],
                    ['azure',  'Azure',  'oklch(0.55 0.13 230)'],
                    ['ink',    'Ink',    'oklch(0.55 0.13 270)'],
                    ['plum',   'Plum',   'oklch(0.55 0.14 320)'],
                  ] as const).map(([k, name, c]) => (
                    <button key={k} className={`accent-swatch ${config.accent === k ? 'active' : ''}`}
                            style={{ background: c }}
                            title={name}
                            onClick={() => patch({ accent: k })}>
                      <span className="accent-name">{name}</span>
                    </button>
                  ))}
                </div>
              </dd>
              <dt>{t('settings.appearance.frameOpacity')}</dt>
              <dd id="settings-control-appearance.frameOpacity">
                <label className="switch" data-testid="frame-opacity-switch">
                  <input
                    type="checkbox"
                    role="switch"
                    checked={(config.frame_opacity ?? FRAME_OPACITY_DEFAULT) < FRAME_OPACITY_DEFAULT}
                    disabled={!frameGlassCapable}
                    onChange={e => patch({
                      frame_opacity: e.target.checked
                        ? FRAME_OPACITY_MIN
                        : FRAME_OPACITY_DEFAULT,
                    })}
                  />
                  <span>{t('settings.appearance.frameOpacity')}</span>
                </label>
                {!frameGlassCapable && (
                  <p className="s2-help">{t('settings.appearance.frameOpacityMacOnly')}</p>
                )}
              </dd>
              <dt>{t('settings.appearance.zoom')}</dt>
              <dd id="settings-control-appearance.zoom">
                <select
                  className="select"
                  aria-label={t('settings.appearance.zoom')}
                  value={zoomPercent}
                  onChange={e => setZoomPercent(Number(e.target.value))}
                >
                  {ZOOM_OPTIONS.map(percent => (
                    <option key={percent} value={percent}>{percent}%</option>
                  ))}
                </select>
              </dd>
            </dl>
          </div>
        </section>

        {/* ── Chat ── */}
        <section id="settings-section-chat" data-settings-section="chat" hidden={!onPage('chat')}
                 className="s2-section" style={{ order: 5 }}>
          {sectionTitle('chat', 'settings.section.chat')}
          <div className="s2-card">
            <dl className="kv-grid">
              <dt>{t('settings.chat.fontSize')}</dt>
              <dd id="settings-control-chat.fontSize">
                <select
                  className="select"
                  aria-label={t('settings.chat.fontSize')}
                  value={config.chat_font_size}
                  onChange={e => patch({ chat_font_size: Number(e.target.value) })}
                >
                  {CHAT_FONT_SIZE_OPTIONS.map(size => (
                    <option key={size} value={size}>{size}px</option>
                  ))}
                </select>
              </dd>
              <dt>{t('settings.chat.fontFamily')}</dt>
              <dd id="settings-control-chat.fontFamily">
                <select
                  className="select"
                  aria-label={t('settings.chat.fontFamily')}
                  value={config.chat_font_family}
                  onChange={e => patch({ chat_font_family: e.target.value as ChatFontFamily })}
                >
                  {(Object.keys(CHAT_FONT_FAMILY_LABEL_KEYS) as ChatFontFamily[]).map(family => (
                    <option key={family} value={family}>
                      {t(CHAT_FONT_FAMILY_LABEL_KEYS[family])}
                    </option>
                  ))}
                </select>
              </dd>
              <dt className="settings-toggle-spacer" aria-hidden="true" />
              <dd className="settings-toggle-row" id="settings-control-chat.minimap">
                <label className="switch">
                  <input
                    type="checkbox"
                    checked={minimapOn}
                    onChange={e => setMinimapEnabled(e.target.checked)}
                  />
                  <span>{t('settings.display.minimap.hint')}</span>
                </label>
              </dd>
              <dt>{t('settings.chat.bots')}</dt>
              <dd className="settings-toggle-row" id="settings-control-chat.bots">
                <label className="switch">
                  <input
                    type="checkbox"
                    data-testid="settings-bots-enabled"
                    checked={config.assistants_enabled !== false}
                    onChange={e => setBotsEnabled(e.target.checked)}
                  />
                  <span>{t('settings.chat.bots.hint')}</span>
                </label>
              </dd>
              {/* 0.7.7 channels: only while the Host serves them. */}
              {config.assistants_enabled !== false && <BotExchangeCapSetting />}
            </dl>
          </div>
        </section>

        <section id="settings-section-translation" data-settings-section="translation" hidden={!onPage('translation')} className="s2-section" style={{ order: 5 }}>
          <SettingsTranslation config={config} onPatch={patch} />
        </section>

        {/* ── Terminal ── */}
        <section id="settings-section-terminal" data-settings-section="terminal" hidden={!onPage('terminal')}
                 className="s2-section" style={{ order: 11 }}>
          <div className="s2-section-heading">
            {sectionTitle('terminal', 'settings.section.terminal')}
            <button
              type="button"
              className="btn sm secondary"
              disabled={terminalPreferencesEqual(config.terminal, DEFAULT_TERMINAL_PREFERENCES)}
              onClick={() => patch({ terminal: { ...DEFAULT_TERMINAL_PREFERENCES } })}
            >
              {t('settings.terminal.reset')}
            </button>
          </div>
          <div className="s2-card">
            <TerminalSettingsBlock
              preferences={config.terminal}
              options={terminalOptions}
              onChange={terminal => patch({ terminal })}
            />
          </div>
          <div className="s2-subsection-block">
            <h4>{t('settings.terminal.behavior')}</h4>
            <ToolSettingsPage tool="terminal" config={config} onPatch={patch} showTitle={false} />
          </div>
        </section>

        {/* ── Notifications ── */}
        <section id="settings-section-notifications" data-settings-section="notifications" hidden={!onPage('notifications')}
                 className="s2-section" style={{ order: 16 }}>
          {sectionTitle('notifications', 'settings.section.notifications')}
          <div className="s2-card">
            <NotificationsBlock config={config} onPatch={patch} />
          </div>
        </section>

        {/* ── Updates ── */}
        <section id="settings-section-updates" data-settings-section="updates" hidden={!onPage('updates')}
                 className="s2-section" style={{ order: 17 }}>
          {sectionTitle('updates', 'settings.section.updates')}
          <div className="s2-card">
            <UpdatesBlock />
          </div>
        </section>

        {/* ── Keymap ── */}
        <section id="settings-section-keymap" data-settings-section="keymap" hidden={!onPage('keymap')}
                 className="s2-section" style={{ order: 3 }}>
          {sectionTitle('keymap', 'settings.section.keymap')}
          <div className="s2-card">
            <dl className="kv-grid shortcuts">
              {screenshotAvailable && (
                <>
                  <dt>
                    {t('settings.shortcuts.screenshot')}
                    {screenshotState && !screenshotState.shortcutRegistered && (
                      <span className="muted"> · {t('screenshot.shortcutUnavailable')}</span>
                    )}
                  </dt>
                  <dd>
                    <ScreenshotShortcutEditor
                      state={screenshotState}
                      preferences={screenshotPreferences}
                      onState={setScreenshotState}
                      onPreferences={setScreenshotPreferences}
                    />
                  </dd>
                  <dt className="settings-toggle-spacer" aria-hidden="true" />
                  <dd className="settings-toggle-row">
                    <label className="switch">
                      <input
                        type="checkbox"
                        aria-label={t('settings.screenshot.hideWindow')}
                        checked={screenshotPreferences?.hideMainWindowDuringCapture ?? false}
                        onChange={event => {
                          const next: GianScreenshotPreferences = {
                            shortcut: screenshotPreferences?.shortcut ?? null,
                            hideMainWindowDuringCapture: event.target.checked,
                          };
                          setScreenshotPreferences(next);
                          void desktopBridge()?.screenshot?.setPreferences(next);
                        }}
                      />
                      <span>{t('settings.screenshot.hideWindow')}</span>
                    </label>
                  </dd>
                  {/* The hint is a long sentence; in the auto-sized keycap
                      column it would inflate the track and squeeze every
                      label. Span both columns so it wraps freely. */}
                  <dd className="shortcut-hint">{t('settings.screenshot.hideWindowHint')}</dd>
                </>
              )}
              {KEYMAP_COMMANDS.map(command => (
                <KeymapRow
                  key={command}
                  command={command}
                  preferences={config.keymap}
                  onPatch={patch}
                />
              ))}
            </dl>
          </div>
        </section>

        <div id="settings-section-files" data-settings-section="files" hidden={!onPage('files')} className="s2-section" style={{ order: 6 }}>
          <ToolSettingsPage tool="files" config={config} onPatch={patch} />
        </div>
        <div id="settings-section-diffs" data-settings-section="diffs" hidden={!onPage('diffs')} className="s2-section" style={{ order: 7 }}>
          <ToolSettingsPage tool="diffs" config={config} onPatch={patch} />
        </div>
        <div id="settings-section-history" data-settings-section="history" hidden={!onPage('history')} className="s2-section" style={{ order: 8 }}>
          <ToolSettingsPage tool="history" config={config} onPatch={patch} />
        </div>
        <div id="settings-section-sidechat" data-settings-section="sidechat" hidden={!onPage('sidechat')} className="s2-section" style={{ order: 9 }}>
          <ToolSettingsPage tool="side_chat" config={config} onPatch={patch} />
        </div>
        <div id="settings-section-browser" data-settings-section="browser" hidden={!onPage('browser')} className="s2-section" style={{ order: 10 }}>
          <ToolSettingsPage
            tool="browser"
            config={config}
            onPatch={patch}
            clearingBrowserData={clearingBrowserData}
            onClearBrowserData={browserAvailable ? () => {
              void confirm({
                title: t('settings.browserData.clear'),
                message: t('settings.browserData.confirm'),
                confirmLabel: t('settings.browserData.clear'),
                danger: true,
              }).then(ok => { if (ok) dispatch('browser.clearData', {}); });
            } : undefined}
          />
        </div>

        {/* ── Open with (merged: external editors + default app by file type) ── */}
        <section id="settings-section-openwith" data-settings-section="openwith" hidden={!onPage('openwith')}
                 className="s2-section" style={{ order: 12 }}>
          {sectionTitle('openwith', 'settings.section.openwith')}
          <div className="s2-card">
            <p className="s2-help">{t('settings.openwith.help')}</p>

            <div className="s2-subhead">{t('settings.openwith.applications')}</div>
            <div className="ee-list">
              {editors.length === 0 && (
                <p className="settings-empty">{t('settings.editors.empty')}</p>
              )}
              {editors.map(ed => (
                <div key={ed.id} className="ee-app-row">
                  <span className="ee-app-name"><AppIcon name={ed.name} /> {ed.name || ed.id}</span>
                  <button
                    type="button"
                    aria-label={t('settings.editors.remove')}
                    className="ee-remove"
                    onClick={() => patchEditors(editors.filter(x => x.id !== ed.id))}
                  >
                    <X size={ICON_SIZE_SMALL} aria-hidden />
                  </button>
                </div>
              ))}
              {apps.length > 0 && (
                <label className="ee-add-app">
                  <span className="rfc-lbl">{t('settings.editors.addApp')}</span>
                  <select
                    aria-label={t('settings.editors.addApp')}
                    value=""
                    onChange={e => {
                      const app = e.target.value;
                      if (!app) return;
                      // A picked app is stored as an opener that shells out via
                      // `open -a "<App>" <path>` (host buildEditorArgs substitutes {path}).
                      patchEditors([
                        ...editors,
                        { id: newEditorId(), name: app, command: 'open', args: ['-a', app, '{path}'] },
                      ]);
                      e.target.value = '';
                    }}
                  >
                    <option value="">{t('settings.editors.addApp.placeholder')}</option>
                    {apps.filter(a => !editors.some(ed => ed.name === a)).map(a => <option key={a} value={a}>{a}</option>)}
                  </select>
                </label>
              )}
            </div>

            <div className="s2-subhead">{t('settings.openwith.defaults')}</div>
            <div className="openapps">
              {OPEN_CATEGORIES.map(({ key, labelKey }) => {
                const cur = (config.open_apps?.[key]) || DEFAULT_OPEN_TARGET[key];
                // Options = the curated "Open with" apps only. Keep the current value
                // selectable even if it's not in that list (a built-in default like
                // TextEdit, or an app the user has since removed from "Open with").
                const appOpts = cur.startsWith('@') || editorAppNames.includes(cur)
                  ? editorAppNames
                  : [cur, ...editorAppNames];
                return (
                  <div key={key} className="open-cat-row">
                    <span className="open-cat-label">{t(labelKey)}</span>
                    <span className="open-cat-pick">
                      {cur === '@browser' || cur === '@newtab'
                        ? <span className="app-icon app-icon-newtab" aria-hidden><ExternalLink size={ICON_SIZE_SMALL} /></span>
                        : <AppIcon name={cur === '@finder' ? 'Finder' : cur} />}
                      <select
                        aria-label={t(labelKey)}
                        value={cur}
                        onChange={e => patch({ open_apps: { ...(config.open_apps ?? {}), [key]: e.target.value } })}
                      >
                        <option value="@browser">{t('settings.openapps.browser')}</option>
                        <option value="@newtab">{t('settings.openapps.newtab')}</option>
                        <option value="@finder">{t('settings.openapps.finder')}</option>
                        {appOpts.map(a => <option key={a} value={a}>{a}</option>)}
                      </select>
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        </section>

        <section id="settings-section-account" data-settings-section="account" hidden={!onPage('account')}
                 className="s2-section" style={{ order: 18 }}>
          {sectionTitle('account', 'settings.section.account')}
          <div className="s2-card">
            <AccountBlock identity={identity} onSignOut={onSignOut} />
          </div>
        </section>

        {/* ── Remote (WP5): enrollment, pairing, devices, audit ── */}
        <section id="settings-section-remote" data-settings-section="remote" hidden={!onPage('remote')}
                 className="s2-section" style={{ order: 19 }}>
          {sectionTitle('remote', 'settings.section.remote')}
          <SettingsRemotePage controller={remoteController} />
        </section>
        <section id="settings-section-companyIm" data-settings-section="companyIm" hidden={!onPage('companyIm')}
                 className="s2-section" style={{ order: 20 }}>
          {sectionTitle('companyIm', 'settings.section.companyIm')}
          {onPage('companyIm') && <CompanyImSettingsPage />}
        </section>
        </> : (
          <SettingsArchivePage workspaces={workspaces} />
        )}
      </div>
      </div>
    </div>
  );
}

function terminalPreferencesEqual(
  a: TerminalPreferences,
  b: Readonly<TerminalPreferences>,
): boolean {
  return a.font_family === b.font_family
    && a.font_size === b.font_size
    && a.line_height === b.line_height
    && a.cursor_style === b.cursor_style
    && a.cursor_blink === b.cursor_blink
    && a.scrollback_lines === b.scrollback_lines
    && a.shell === b.shell
    && a.start_directory === b.start_directory;
}

function TerminalSettingsBlock({
  preferences,
  options,
  onChange,
}: {
  preferences: TerminalPreferences;
  options: TerminalOptions | null;
  onChange: (next: TerminalPreferences) => void;
}) {
  const t = useT();
  const update = (patch: Partial<TerminalPreferences>) => {
    onChange({ ...preferences, ...patch });
  };
  const shellAvailable = preferences.shell === ''
    || options?.shells.some(shell => shell.path === preferences.shell);

  return (
    <dl className="kv-grid terminal-settings">
      <dt>{t('settings.terminal.fontFamily')}</dt>
      <dd>
        <select
          className="select mono"
          value={preferences.font_family}
          onChange={event => update({
            font_family: event.target.value as TerminalPreferences['font_family'],
          })}
        >
          <option value="jetbrains-mono">JetBrains Mono</option>
          <option value="system-mono">{t('settings.terminal.font.system')}</option>
          <option value="sf-mono">SF Mono</option>
          <option value="menlo">Menlo</option>
        </select>
      </dd>

      <dt>{t('settings.terminal.fontSize')}</dt>
      <dd>
        <SettingsStepper
          label={t('settings.terminal.fontSize')}
          value={preferences.font_size}
          min={10}
          max={22}
          decreaseLabel={t('settings.terminal.fontSize.decrease')}
          increaseLabel={t('settings.terminal.fontSize.increase')}
          formatValue={value => `${value}px`}
          onChange={font_size => update({ font_size })}
        />
      </dd>

      <dt>{t('settings.terminal.lineHeight')}</dt>
      <dd>
        <SettingsStepper
          label={t('settings.terminal.lineHeight')}
          value={preferences.line_height}
          min={1}
          max={1.6}
          step={0.05}
          decreaseLabel={t('settings.stepper.decrease').replace('{label}', t('settings.terminal.lineHeight'))}
          increaseLabel={t('settings.stepper.increase').replace('{label}', t('settings.terminal.lineHeight'))}
          formatValue={value => value.toFixed(2).replace(/0$/, '')}
          onChange={line_height => update({ line_height })}
        />
      </dd>

      <dt>{t('settings.terminal.cursorStyle')}</dt>
      <dd>
        <div className="segm">
          {([
            ['block', 'settings.terminal.cursor.block'],
            ['bar', 'settings.terminal.cursor.bar'],
            ['underline', 'settings.terminal.cursor.underline'],
          ] as const).map(([style, labelKey]) => (
            <button
              key={style}
              type="button"
              className={`segm-item ${preferences.cursor_style === style ? 'active' : ''}`}
              onClick={() => update({ cursor_style: style })}
            >
              {t(labelKey)}
            </button>
          ))}
        </div>
      </dd>

      <dt className="settings-toggle-spacer" aria-hidden="true" />
      <dd className="settings-toggle-row">
        <label className="switch">
          <input
            type="checkbox"
            checked={preferences.cursor_blink}
            onChange={event => update({ cursor_blink: event.target.checked })}
          />
          <span>{t('settings.terminal.cursorBlink.label')}</span>
        </label>
      </dd>

      <dt>{t('settings.terminal.scrollback')}</dt>
      <dd>
        <select
          className="select mono"
          value={preferences.scrollback_lines}
          onChange={event => update({
            scrollback_lines: Number(event.target.value) as TerminalPreferences['scrollback_lines'],
          })}
        >
          <option value={1_000}>1,000</option>
          <option value={5_000}>5,000</option>
          <option value={10_000}>10,000</option>
          <option value={50_000}>50,000</option>
        </select>
      </dd>

      <dt>{t('settings.terminal.shell')}</dt>
      <dd>
        <select
          className="select mono terminal-shell-select"
          aria-label={t('settings.terminal.shell')}
          value={preferences.shell}
          disabled={!options}
          onChange={event => update({ shell: event.target.value })}
        >
          <option value="">
            {options
              ? `${t('settings.terminal.shell.system')} · ${options.system_shell}`
              : t('common.loading')}
          </option>
          {!shellAvailable && preferences.shell && (
            <option value={preferences.shell}>{preferences.shell}</option>
          )}
          {options?.shells.map(shell => (
            <option key={shell.path} value={shell.path}>{shell.label} · {shell.path}</option>
          ))}
        </select>
      </dd>

      <dt>{t('settings.terminal.startDirectory')}</dt>
      <dd>
        <div className="segm">
          {([
            ['context', 'settings.terminal.startDirectory.context'],
            ['home', 'settings.terminal.startDirectory.home'],
          ] as const).map(([directory, labelKey]) => (
            <button
              key={directory}
              type="button"
              className={`segm-item ${preferences.start_directory === directory ? 'active' : ''}`}
              onClick={() => update({ start_directory: directory })}
            >
              {t(labelKey)}
            </button>
          ))}
        </div>
      </dd>
    </dl>
  );
}

function AccountBlock({
  identity,
  onSignOut,
}: {
  identity: AppIdentity | null;
  onSignOut?: () => void;
}) {
  const t = useT();
  // Busy state is the run (Phase 3b) — no local flag.
  const signingOut = useOperationPending(AUTH_ENTITY_KEY, 'auth.logout');
  const githubUser = identity?.provider === 'github' ? identity.user : null;
  const desktop = desktopBridge();
  // Production desktops may connect GitHub (optional, only for download rate
  // limits); GianDev has no GitHub bridge; a browser has a password session.
  const githubAvailable = Boolean(desktop?.githubAuth);
  const displayName = githubUser
    ? githubUser.name || githubUser.login
    : desktop
      ? t('settings.account.localName')
      : identity?.provider === 'host'
        ? identity.username
        : t('settings.account.signedIn');
  const help = githubUser
    ? t('settings.account.local')
    : githubAvailable
      ? t('settings.account.githubOptional')
      : desktop
        ? t('settings.account.localHelp')
        : null;

  return (
    <div className="settings-account">
      <div className="settings-account-user">
        {githubUser ? (
          <img
            className="settings-account-avatar"
            src={githubUser.avatarUrl}
            alt=""
            referrerPolicy="no-referrer"
          />
        ) : (
          <div className="settings-account-avatar settings-account-avatar-fallback" aria-hidden>G</div>
        )}
        <div>
          <div className="settings-account-name">{displayName}</div>
          {githubUser && (
            <a href={githubUser.profileUrl} target="_blank" rel="noreferrer">
              @{githubUser.login}
            </a>
          )}
        </div>
      </div>
      {help && <p className="s2-help">{help}</p>}
      <div className="settings-account-actions">
        {githubAvailable && !githubUser && <GitHubConnect />}
        {githubUser && (
          <button
            className="btn danger-ghost"
            type="button"
            disabled={signingOut || !onSignOut}
            onClick={() => onSignOut?.()}
          >
            {signingOut ? t('settings.account.disconnecting') : t('settings.account.disconnectGitHub')}
          </button>
        )}
        {!desktop && (
          <button
            className="btn danger-ghost"
            type="button"
            disabled={signingOut || !onSignOut}
            onClick={() => onSignOut?.()}
          >
            {signingOut ? t('settings.account.signingOut') : t('settings.account.signOut')}
          </button>
        )}
        {desktop && (
          <button className="btn secondary" type="button" onClick={showGettingStarted}>
            {t('settings.account.showGuide')}
          </button>
        )}
      </div>
    </div>
  );
}

function NotificationsBlock({
  config,
  onPatch,
}: {
  config: SystemConfig;
  onPatch: (partial: Partial<SystemConfig>) => void;
}) {
  const t = useT();
  const notifications = desktopBridge()?.notifications;
  const native = notifications?.native === true;
  const preferences = config.notifications ?? DEFAULT_NOTIFICATION_PREFERENCES;
  const [permission, setPermission] = useState<BrowserNotificationPermission>(
    browserNotificationPermission(),
  );
  // Device-level consent/sound: from the native service on signed Desktop,
  // from localStorage (v2) in a plain browser.
  const [device, setDevice] = useState<DeviceNotificationPrefs>(
    loadDeviceNotificationPrefs(),
  );
  const [supported, setSupported] = useState(
    browserNotificationPermission() !== 'unsupported',
  );
  const [lastError, setLastError] = useState<'delivery_failed' | 'withdraw_failed' | null>(null);
  const [registryError, setRegistryError] = useState<'persist_failed' | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const syncPermission = () => setPermission(browserNotificationPermission());
    window.addEventListener('focus', syncPermission);
    if (!native || !notifications) {
      setDevice(loadDeviceNotificationPrefs());
      setSupported(browserNotificationPermission() !== 'unsupported');
      return () => window.removeEventListener('focus', syncPermission);
    }

    const applyState = (state: import('../desktop-bridge.js').GianDesktopNotificationState) => {
      setDevice(state.preferences);
      setSupported(state.supported);
      setLastError(state.lastError);
      setRegistryError(state.registryError ?? null);
    };
    const unsubscribe = notifications.onStateChanged(applyState);
    void notifications.getState().then(applyState);
    return () => {
      unsubscribe();
      window.removeEventListener('focus', syncPermission);
    };
  }, [native, notifications]);

  async function applyDevice(next: DeviceNotificationPrefs) {
    saveDeviceNotificationPrefs(next);
    setDevice(next);
    if (!native || !notifications) return;
    const state = await notifications.updatePreferences(next);
    setDevice(state.preferences);
    setSupported(state.supported);
    setLastError(state.lastError);
    setRegistryError(state.registryError ?? null);
  }

  async function setMasterEnabled(enabled: boolean) {
    setSaving(true);
    try {
      onPatch({ notifications: { ...preferences, enabled } });
      if (!enabled) return;
      // Enabling the user-level switch performs this device's consent flow:
      // the OS permission gesture first, then the device-level consent flag.
      const nextPermission = await requestDesktopNotificationPermission();
      setPermission(nextPermission);
      if (nextPermission === 'granted' && !device.desktop) {
        await applyDevice({ ...device, desktop: true });
      }
    } finally {
      setSaving(false);
    }
  }

  function setKind(key: 'session_done' | 'approval_needed' | 'errors', value: boolean) {
    onPatch({ notifications: { ...preferences, [key]: value } });
  }

  async function setSound(value: boolean) {
    setSaving(true);
    try {
      await applyDevice({ ...device, sound: value });
    } finally {
      setSaving(false);
    }
  }

  const permissionDenied = permission === 'denied';
  const kindControlsDisabled = saving || !preferences.enabled;

  return (
    <dl className="kv-grid">
      <dt>{t('settings.notifications.desktop')}</dt>
      <dd className="settings-toggle-row">
        <label className="switch">
          <input
            type="checkbox"
            aria-label={t('settings.notifications.desktop')}
            checked={preferences.enabled}
            disabled={saving}
            onChange={event => { void setMasterEnabled(event.target.checked); }}
          />
          {/* The switch shows on/off; words only when macOS stands in the way. */}
          {(!supported || permissionDenied) && <span>{
            !supported
              ? t('settings.notifications.status.unsupported')
              : t('settings.notifications.status.denied')
          }</span>}
        </label>
        {permissionDenied && native && notifications && (
          <button
            type="button"
            className="btn sm secondary"
            onClick={() => { void notifications.openSystemSettings(); }}
          >
            {t('settings.notifications.openSettings')}
          </button>
        )}
        <p className="s2-help">{t('settings.notifications.scopeHint')}</p>
      </dd>
      {([
        ['session_done', 'settings.notifications.sessionDone'],
        ['approval_needed', 'settings.notifications.approvalNeeded'],
        ['errors', 'settings.notifications.errors'],
      ] as const).map(([key, labelKey]) => (
        <Fragment key={key}>
          <dt>{t(labelKey)}</dt>
          <dd className="settings-toggle-row">
            <label className="switch">
              <input
                type="checkbox"
                aria-label={t(labelKey)}
                checked={preferences[key]}
                disabled={kindControlsDisabled}
                onChange={event => setKind(key, event.target.checked)}
              />
            </label>
          </dd>
        </Fragment>
      ))}
      <dt>{t('settings.notifications.sound')}</dt>
      <dd className="settings-toggle-row">
        <label className="switch">
          <input
            type="checkbox"
            aria-label={t('settings.notifications.sound')}
            checked={device.sound}
            disabled={saving || !supported}
            onChange={event => { void setSound(event.target.checked); }}
          />
        </label>
      </dd>
      {lastError === 'delivery_failed' && (
        <>
          <dt>{t('settings.notifications.delivery')}</dt>
          <dd className="s2-help">{t('settings.notifications.deliveryFailed')}</dd>
        </>
      )}
      {lastError === 'withdraw_failed' && (
        <>
          <dt>{t('settings.notifications.delivery')}</dt>
          <dd className="s2-help">{t('settings.notifications.withdrawFailed')}</dd>
        </>
      )}
      {registryError === 'persist_failed' && (
        <>
          <dt>{t('settings.notifications.delivery')}</dt>
          <dd className="s2-help">{t('settings.notifications.registryFailed')}</dd>
        </>
      )}
      <dt>{t('settings.notifications.lifecycle')}</dt>
      <dd className="s2-help">{t('settings.notifications.lifecycleValue')}</dd>
    </dl>
  );
}

function UpdatesBlock() {
  const t = useT();
  const desktop = desktopBridge();
  const updater = desktop?.updater;
  const [state, setState] = useState<import('../desktop-bridge.js').GianDesktopUpdateState>({
    status: 'disabled',
    trigger: null,
    update: null,
    progress: null,
    error: null,
  });

  useEffect(() => {
    if (!updater) return;
    const unsubscribe = updater.onStateChanged(setState);
    void updater.getState().then(setState);
    return unsubscribe;
  }, [updater]);

  async function checkNow() {
    if (!updater) return;
    const result = await updater.check();
    setState(result.state);
  }

  async function restartAndInstall() {
    if (!updater) return;
    const accepted = await confirm({
      title: t('settings.updates.installTitle'),
      message: t('settings.updates.installMessage'),
      confirmLabel: t('settings.updates.installConfirm'),
      cancelLabel: t('common.cancel'),
    });
    if (!accepted) return;
    if (!(await updater.install())) {
      toast({ kind: 'error', message: t('settings.updates.installFailed') });
    }
  }

  const statusKey = `settings.updates.status.${state.status}`;
  const busy = state.status === 'checking' || state.status === 'downloading';
  const version = state.update?.version;

  return (
    <dl className="kv-grid">
      {desktop?.appVersion && (
        <>
          <dt>{t('settings.updates.currentVersion')}</dt>
          <dd>v{desktop.appVersion}</dd>
        </>
      )}
      <dt>{t('settings.updates.automatic')}</dt>
      <dd>
        <span>{t(statusKey)}</span>
        {version && state.status !== 'up-to-date' && (
          <span className="s2-help"> · v{version}</span>
        )}
        {state.status === 'downloading' && state.progress && (
          <div className="s2-help">{Math.round(state.progress.percent)}%</div>
        )}
        {state.status === 'error' && state.error && (
          <div className="s2-help">{state.error}</div>
        )}
      </dd>
      <dt>{t('settings.updates.actions')}</dt>
      <dd>
        {state.status === 'downloaded' ? (
          <button type="button" className="btn sm primary" onClick={() => { void restartAndInstall(); }}>
            {t('settings.updates.restartInstall')}
          </button>
        ) : (
          <button
            type="button"
            className="btn sm secondary"
            disabled={!updater || state.status === 'disabled' || busy}
            onClick={() => { void checkNow(); }}
          >
            {busy ? t('settings.updates.checking') : t('settings.updates.checkNow')}
          </button>
        )}
        <p className="s2-help">{t('settings.updates.help')}</p>
      </dd>
    </dl>
  );
}

function KeycapCombo({ combo }: { combo: string }) {
  return (
    <span className="keycap-combo">
      {comboDisplayParts(combo).map((part, index) => <kbd key={index}>{part}</kbd>)}
    </span>
  );
}

function KeycapAccelerator({ accelerator }: { accelerator: string }) {
  return (
    <span className="keycap-combo">
      {acceleratorDisplayParts(accelerator).map((part, index) => <kbd key={index}>{part}</kbd>)}
    </span>
  );
}

function keymapLabel(command: KeymapCommand, t: (key: string) => string): string {
  return t(`settings.keymap.command.${command}`);
}

/** One command-based keymap row. Provider-specific and approval-card actions
 *  are intentionally absent from KEYMAP_COMMANDS. */
function KeymapRow({
  command,
  preferences,
  onPatch,
}: {
  command: KeymapCommand;
  preferences: SystemConfig['keymap'];
  onPatch: (partial: Partial<SystemConfig>) => void;
}) {
  const t = useT();
  const resolved = useKeymap();
  const combo = resolved[command];
  const [capturing, setCapturing] = useState(false);
  const [conflict, setConflict] = useState<KeymapCommand | null>(null);

  function save(binding: string | null) {
    onPatch({
      keymap: {
        preset: 'default',
        bindings: { ...(preferences?.bindings ?? {}), [command]: binding },
      },
    });
  }

  useEffect(() => {
    if (!capturing) return;
    function onKeyDown(event: KeyboardEvent) {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') {
        setCapturing(false);
        return;
      }
      const next = comboFromEvent(event);
      if (!next) return; // pure modifier press — keep listening
      const clash = keymapConflict(next, command);
      if (clash) {
        setConflict(clash);
        setCapturing(false);
        return;
      }
      setConflict(null);
      setCapturing(false);
      save(next);
    }
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [capturing, command, preferences, onPatch]);

  return (
    <>
      <dt>{keymapLabel(command, t)}</dt>
      <dd>
        <button
          type="button"
          className={`shortcut-capture ${capturing ? 'capturing' : ''}`}
          aria-label={keymapLabel(command, t)}
          onClick={() => { setCapturing(true); setConflict(null); }}
        >
          {capturing
            ? <span className="shortcut-listening">{t('settings.shortcuts.listening')}</span>
            : combo ? <KeycapCombo combo={combo} /> : <span className="muted">{t('settings.keymap.unassigned')}</span>}
        </button>
        {combo && (
          <button type="button" className="shortcut-reset" aria-label={t('settings.keymap.unassign')}
                  title={t('settings.keymap.unassign')} onClick={() => save(null)}><X size={ICON_SIZE_SMALL} aria-hidden /></button>
        )}
        {isKeymapCustomized(command, preferences) && (
          <button
            type="button"
            className="shortcut-reset"
            aria-label={t('settings.shortcuts.reset')}
            title={t('settings.shortcuts.reset')}
            onClick={() => {
              setConflict(null);
              const next = { ...(preferences?.bindings ?? {}) };
              delete next[command];
              onPatch({ keymap: { preset: 'default', bindings: next } });
            }}
          >
            ↺
          </button>
        )}
      </dd>
      {/* Conflict text is a sentence, not a keycap: in the auto-sized value
          column it would inflate the track and squeeze the label. Give it a
          full-width row instead. */}
      {conflict && (
        <dd className="shortcut-conflict" role="alert">
          {t('settings.shortcuts.conflict').replace('{action}', keymapLabel(conflict, t))}
        </dd>
      )}
    </>
  );
}

/** The global screenshot shortcut lives in the desktop process (Electron
 *  globalShortcut), not the Host config — it round-trips through the
 *  screenshot preferences bridge instead of settings.save. */
function ScreenshotShortcutEditor({
  state,
  preferences,
  onState,
  onPreferences,
}: {
  state: GianScreenshotState | null;
  preferences: GianScreenshotPreferences | null;
  onState: (state: GianScreenshotState) => void;
  onPreferences: (preferences: GianScreenshotPreferences) => void;
}) {
  const t = useT();
  const [capturing, setCapturing] = useState(false);
  const activeAccelerator = preferences?.shortcut ?? state?.shortcut ?? '';
  const customized = preferences?.shortcut != null;

  async function applyShortcut(accelerator: string | null) {
    const screenshot = desktopBridge()?.screenshot;
    if (!screenshot || !preferences) return;
    const next: GianScreenshotPreferences = { ...preferences, shortcut: accelerator };
    onPreferences(next);
    const saved = await screenshot.setPreferences(next);
    onPreferences(saved);
    onState(await screenshot.getState());
  }

  useEffect(() => {
    if (!capturing) return;
    function onKeyDown(event: KeyboardEvent) {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') {
        setCapturing(false);
        return;
      }
      const accelerator = acceleratorFromEvent(event);
      if (!accelerator) return;
      // A global shortcut must carry a modifier — a bare letter would steal
      // that key from every application.
      if (!accelerator.includes('+')) return;
      setCapturing(false);
      void applyShortcut(accelerator);
    }
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  });

  return (
    <>
      <button
        type="button"
        className={`shortcut-capture ${capturing ? 'capturing' : ''}`}
        aria-label={t('settings.shortcuts.screenshot')}
        onClick={() => setCapturing(true)}
      >
        {capturing
          ? <span className="shortcut-listening">{t('settings.shortcuts.listening')}</span>
          : <KeycapAccelerator accelerator={activeAccelerator} />}
      </button>
      {customized && (
        <button
          type="button"
          className="shortcut-reset"
          aria-label={t('settings.shortcuts.reset')}
          title={t('settings.shortcuts.reset')}
          onClick={() => { void applyShortcut(null); }}
        >
          ↺
        </button>
      )}
    </>
  );
}


function navLabelKey(active: NavKey): string {
  return settingsPageOf(active).labelKey;
}

export function SettingsNavList({ active, onSelect, onOpenAgents, agentsActive = false, onOpenMcp, mcpActive = false }: {
  active: NavKey;
  onSelect: (key: NavKey) => void;
  onOpenAgents?: () => void;
  /** Settings › Agents is on screen. */
  agentsActive?: boolean;
  /** The MCP servers Agents use (moved here from Connectors, 0.7.0). */
  onOpenMcp?: () => void;
  /** Settings › MCP servers is on screen. */
  mcpActive?: boolean;
}) {
  const t = useT();
  const activePage = agentsActive || mcpActive ? null : settingsPageOf(active).key;
  return (
    <div className="settings-nav-body">
        {/* Agents leads Settings (owner 2026-12-03). */}
        {onOpenAgents && (
          <div className="s2-group">
            <button type="button" className={`s2-navitem ${agentsActive ? 'active' : ''}`} onClick={onOpenAgents}
                    aria-current={agentsActive ? 'page' : undefined}
                    data-testid="settings-open-agents-page">
              {t('settings.nav.agents')}
            </button>
            {onOpenMcp && (
              <button type="button" className={`s2-navitem ${mcpActive ? 'active' : ''}`} onClick={onOpenMcp}
                      aria-current={mcpActive ? 'page' : undefined}
                      data-testid="settings-open-mcp-page">
                {t('settings.nav.mcp')}
              </button>
            )}
          </div>
        )}
        {NAV_GROUPS.map(group => (
          <div className="s2-group" key={group.labelKey}>
            <div className="s2-grouplabel">{t(group.labelKey)}</div>
            {group.pages.map(page => (
              <button
                key={page.key}
                type="button"
                className={`s2-navitem ${activePage === page.key ? 'active' : ''}`}
                aria-current={activePage === page.key ? 'page' : undefined}
                onClick={() => onSelect(page.key)}
              >
                {t(page.labelKey)}
              </button>
            ))}
          </div>
        ))}
    </div>
  );
}

/** Compatibility export for isolated tests. Product Settings navigation now
 *  lives inside Panel 2 and App no longer mounts this as an Inspector. */
export function SettingsNavInspector(props: { active: NavKey; onSelect: (key: NavKey) => void }) {
  return <SettingsNavList {...props} />;
}
