import { useEffect, useState } from 'react';
import { RotateCcw, Search, X } from 'lucide-react';
import type { GianScreenshotPreferences, GianScreenshotState, KeymapCommand, SystemConfig } from '@gian/shared';
import { KEYMAP_COMMANDS } from '@gian/shared';
import { IM_SHORTCUTS, NEW_TAB_SHORTCUT, REOPEN_TAB_SHORTCUT, SCOPE_SHORTCUTS } from '../../controllers/use-app-shortcuts.js';
import { desktopBridge } from '../../desktop-bridge.js';
import { useT } from '../../i18n/index.js';
import {
  acceleratorDisplayParts,
  acceleratorFromEvent,
  comboDisplayParts,
  comboFromEvent,
  isKeymapCustomized,
  keymapConflict,
  useKeymap,
} from '../../shortcut-prefs.js';
import { Card, IconButton, Row, Section, cx } from '../../ui/index.js';
import type { SettingsPageProps } from '../registry.js';
import { SettingsHeaderActions } from '../SettingsView.js';
import { SettingsPageBody, ToggleRow } from './page-kit.js';

type T = ReturnType<typeof useT>;

/** The command groups, in page order (ia-removal-map.md §2.2, Shortcuts). */
const GROUPS: ReadonlyArray<{ key: string; labelKey: string; commands: readonly KeymapCommand[] }> = [
  {
    key: 'navigation',
    labelKey: 'settings8.shortcuts.group.navigation',
    commands: ['app.quickSwitcher', 'app.settings', 'layout.toggleSidebar', 'navigation.back', 'navigation.forward', 'workbench.previousTab', 'workbench.nextTab', 'workbench.closeTab'],
  },
  { key: 'conversations', labelKey: 'settings8.shortcuts.group.conversations', commands: ['channel.create'] },
  {
    key: 'panels',
    labelKey: 'settings8.shortcuts.group.panels',
    commands: ['layout.togglePanel2', 'layout.togglePanel3', 'tool.files', 'tool.diffs', 'tool.history', 'tool.sideChat', 'tool.browser', 'tool.terminal'],
  },
  {
    key: 'sessions',
    labelKey: 'settings8.shortcuts.group.sessions',
    commands: ['session.new', 'session.sendOrSteer', 'session.previous', 'session.next', 'session.rename', 'session.later', 'session.archive'],
  },
];

// A command missing from the groups above still gets a row (in Sessions'
// place at the end), so a new keymap command is never unreachable.
const GROUPED = new Set(GROUPS.flatMap(group => group.commands));
const UNGROUPED = KEYMAP_COMMANDS.filter(command => !GROUPED.has(command));

function keymapLabel(command: KeymapCommand, t: T): string {
  return t(`settings.keymap.command.${command}`);
}

/** What a click with a key held does, fixed and read-only, under Navigation:
 *  ⌘ opens anything in a new tab (workbench/open-gesture.ts), Option a web
 *  link outside (links/external-link-click.ts). The search also finds them by
 *  the modifier and click words. */
const CLICKS = [
  { key: '⌘', label: 'settings8.shortcuts.openInNewTab', terms: 'command cmd click tab' },
  { key: '⌥', label: 'settings8.shortcuts.openLinkExternally', terms: 'option alt click link browser' },
] as const;

function matches(label: string, query: string): boolean {
  const needle = query.trim().toLocaleLowerCase();
  return !needle || label.toLocaleLowerCase().includes(needle);
}

/**
 * Settings › Shortcuts (v0.8.2 WS-3b, mockups/settings-shell.html
 * `shortcuts`; audit S-09): the keymap commands in groups, one line per
 * row: the keys, clear on hover, reset when changed, and the conflict next
 * to the keys. Click the keys to record new ones. A search field on the
 * title row filters by name. On the desktop app the global screenshot
 * shortcut (the desktop's own preferences, not `settings.save`) comes
 * first. Was General › More › Shortcuts (0.7.7 section `keymap`).
 */
export function ShortcutsPage({ config, patch }: SettingsPageProps) {
  return (
    <SettingsPageBody testId="settings8-shortcuts" sections={['keymap']} config={config}>
      {loaded => <ShortcutsBody config={loaded} patch={patch} />}
    </SettingsPageBody>
  );
}

function ShortcutsBody({ config, patch }: { config: SystemConfig; patch: SettingsPageProps['patch'] }) {
  const t = useT();
  const [query, setQuery] = useState('');
  const screenshotAvailable = !!desktopBridge()?.screenshot;
  // The IM keys (im.md §11) are fixed: their own card, read-only, under
  // Conversations (WS-7).
  const imKeys = IM_SHORTCUTS.filter(key => matches(t(key.label), query));
  const clicks = CLICKS.filter(click => matches(t(click.label), query) || matches(click.terms, query));
  const scopeKeys = [...SCOPE_SHORTCUTS, NEW_TAB_SHORTCUT, REOPEN_TAB_SHORTCUT].filter(key => matches(t(key.label), query));
  const groups = GROUPS.map((group, index) => ({
    ...group,
    commands: [...group.commands, ...(index === GROUPS.length - 1 ? UNGROUPED : [])]
      .filter(command => matches(keymapLabel(command, t), query)),
  })).filter(group => group.commands.length > 0
    || (group.key === 'conversations' && imKeys.length > 0)
    || (group.key === 'navigation' && (clicks.length > 0 || scopeKeys.length > 0)));
  const showScreenshot = screenshotAvailable
    && (matches(t('settings.shortcuts.screenshot'), query) || matches(t('settings.screenshot.hideWindow'), query));

  return (
    <>
      <SettingsHeaderActions>
        <label className="set-search">
          <Search aria-hidden />
          <input
            type="search"
            value={query}
            placeholder={t('settings8.shortcuts.search')}
            aria-label={t('settings8.shortcuts.search')}
            data-testid="settings8-shortcuts-search"
            onChange={event => setQuery(event.target.value)}
          />
        </label>
      </SettingsHeaderActions>
      <div id="settings-section-keymap" data-settings-section="keymap" className="set-shortcuts">
        {showScreenshot && <ScreenshotSection />}
        {groups.map(group => (
          <Section key={group.key} title={t(group.labelKey)} data-testid={`settings8-shortcuts-${group.key}`}>
            {group.commands.length > 0 && (
              <Card>
                {group.commands.map(command => (
                  <KeymapRow key={command} command={command} preferences={config.keymap} onPatch={patch} />
                ))}
              </Card>
            )}
            {group.key === 'navigation' && (clicks.length > 0 || scopeKeys.length > 0) && (
              <Card className="set-shortcuts-links" data-testid="settings8-shortcuts-links">
                {scopeKeys.map(key => (
                  <Row key={key.combo} className="set-shortcut" label={t(key.label)} control={<KeycapCombo combo={key.combo} />} />
                ))}
                {clicks.map(click => (
                  <Row
                    key={click.key}
                    className="set-shortcut"
                    label={t(click.label)}
                    control={(
                      <span className="keycap-combo">
                        <kbd>{click.key}</kbd>
                        <kbd>{t('settings8.shortcuts.click')}</kbd>
                      </span>
                    )}
                  />
                ))}
              </Card>
            )}
            {group.key === 'conversations' && imKeys.length > 0 && (
              <Card className="set-shortcuts-im" data-testid="settings8-shortcuts-im">
                {imKeys.map(key => (
                  <Row key={key.id} className="set-shortcut" label={t(key.label)} control={<KeycapCombo combo={key.combo} />} />
                ))}
              </Card>
            )}
          </Section>
        ))}
        {groups.length === 0 && !showScreenshot && (
          <p className="set-foot" role="status">{t('settings8.shortcuts.noMatch').replace('{query}', query.trim())}</p>
        )}
      </div>
    </>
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

/** One keymap command. Provider-specific and approval-card actions are
 *  intentionally absent from KEYMAP_COMMANDS. */
function KeymapRow({ command, preferences, onPatch }: {
  command: KeymapCommand;
  preferences: SystemConfig['keymap'];
  onPatch: (partial: Partial<SystemConfig>) => void;
}) {
  const t = useT();
  const resolved = useKeymap();
  const combo = resolved[command];
  const [capturing, setCapturing] = useState(false);
  const [conflict, setConflict] = useState<KeymapCommand | null>(null);
  const label = keymapLabel(command, t);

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
      if (!next) return; // a modifier on its own: keep listening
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
    <Row
      className={cx('set-shortcut', capturing && 'is-recording', conflict && 'has-conflict')}
      label={label}
      control={(
        <>
          {conflict && (
            <span className="set-shortcut-conflict" role="alert">
              {t('settings.shortcuts.conflict').replace('{action}', keymapLabel(conflict, t))}
            </span>
          )}
          <button
            type="button"
            className={cx('shortcut-capture', capturing && 'capturing')}
            aria-label={label}
            onClick={() => { setCapturing(true); setConflict(null); }}
          >
            {capturing
              ? <span className="shortcut-listening">{t('settings.shortcuts.listening')}</span>
              : combo ? <KeycapCombo combo={combo} /> : <span className="shortcut-unset">{t('settings.keymap.unassigned')}</span>}
          </button>
          {combo && (
            <IconButton
              size="sm"
              className="shortcut-clear"
              label={t('settings.keymap.unassign')}
              icon={<X size={14} />}
              onClick={() => save(null)}
            />
          )}
          {isKeymapCustomized(command, preferences) && (
            <IconButton
              size="sm"
              className="shortcut-reset"
              label={t('settings.shortcuts.reset')}
              icon={<RotateCcw size={14} />}
              onClick={() => {
                setConflict(null);
                const next = { ...(preferences?.bindings ?? {}) };
                delete next[command];
                onPatch({ keymap: { preset: 'default', bindings: next } });
              }}
            />
          )}
        </>
      )}
    />
  );
}

/** The global screenshot shortcut and capture behaviour. It lives in the
 *  desktop process (Electron globalShortcut), so it round-trips through the
 *  screenshot preferences bridge instead of `settings.save`. */
function ScreenshotSection() {
  const t = useT();
  const [state, setState] = useState<GianScreenshotState | null>(null);
  const [preferences, setPreferences] = useState<GianScreenshotPreferences | null>(null);

  useEffect(() => {
    const screenshot = desktopBridge()?.screenshot;
    if (!screenshot) return;
    let alive = true;
    void screenshot.getState().then(next => { if (alive) setState(next); });
    void screenshot.getPreferences().then(next => { if (alive) setPreferences(next); });
    return () => { alive = false; };
  }, []);

  return (
    <Section title={t('settings8.shortcuts.group.screenshot')} data-testid="settings8-shortcuts-screenshot">
      <Card>
        <Row
          className="set-shortcut"
          label={t('settings.shortcuts.screenshot')}
          help={state && !state.shortcutRegistered ? <span className="set-warn">{t('screenshot.shortcutUnavailable')}</span> : undefined}
          control={(
            <ScreenshotShortcutEditor
              state={state}
              preferences={preferences}
              onState={setState}
              onPreferences={setPreferences}
            />
          )}
        />
        <ToggleRow
          label={t('settings.screenshot.hideWindow')}
          help={t('settings.screenshot.hideWindowHint')}
          checked={preferences?.hideMainWindowDuringCapture ?? false}
          onChange={checked => {
            const next: GianScreenshotPreferences = {
              shortcut: preferences?.shortcut ?? null,
              hideMainWindowDuringCapture: checked,
            };
            setPreferences(next);
            void desktopBridge()?.screenshot?.setPreferences(next);
          }}
        />
      </Card>
    </Section>
  );
}

function ScreenshotShortcutEditor({ state, preferences, onState, onPreferences }: {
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
      // A global shortcut needs a modifier: a bare letter would steal that
      // key from every application.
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
        className={cx('shortcut-capture', capturing && 'capturing')}
        aria-label={t('settings.shortcuts.screenshot')}
        onClick={() => setCapturing(true)}
      >
        {capturing
          ? <span className="shortcut-listening">{t('settings.shortcuts.listening')}</span>
          : <KeycapAccelerator accelerator={activeAccelerator} />}
      </button>
      {customized && (
        <IconButton
          size="sm"
          className="shortcut-reset"
          label={t('settings.shortcuts.reset')}
          icon={<RotateCcw size={14} />}
          onClick={() => { void applyShortcut(null); }}
        />
      )}
    </>
  );
}
