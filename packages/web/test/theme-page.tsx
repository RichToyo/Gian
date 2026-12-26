import { useEffect, useState } from 'react';
import { act, screen, within } from '@testing-library/react';
import type { SystemConfig } from '@gian/shared';
import { DEFAULT_TERMINAL_PREFERENCES } from '@gian/shared';
import { patchSettings } from '../harness/acceptance/settings-host.js';
import { ContextMenuProvider } from '../src/components/ContextMenu.js';
import { Toaster } from '../src/components/Toaster.js';
import { SettingsView } from '../src/settings/SettingsView.js';
import { useThemeNote } from '../src/settings/theme-note.js';
import { applyAppearance } from '../src/theme.js';
import { savedEntry, type SavedTheme } from '../src/theme-engine/app-theme.js';
import { renderWithOperations } from './operation-test-utils.js';

export const PLAIN_FRAME = { vibrancy: false, reducedTransparency: false, increasedContrast: false };
export const COLORS = ['#262A6B', '#3D5AFE', '#455C00', '#E53935'];
export const CUSTOM = { colors: COLORS, window_gradient: true, darker_sidebar: false };

/** A config as the Host sends it, with the Default theme in light mode. */
export function themeConfig(overrides: Record<string, unknown> = {}): SystemConfig {
  return {
    host: 'gian.test', port: 8991, workspace_root: '~/Coding',
    theme: 'warm', accent: 'ember', density: 'cozy', locale: 'en',
    font_scale_chrome: 'md', font_scale_chat: 'md', font_scale_code: 'md',
    chat_font_size: 14, chat_font_family: 'system',
    terminal: { ...DEFAULT_TERMINAL_PREFERENCES },
    default_claude_model: '', default_claude_effort: '',
    default_codex_model: '', default_codex_effort: '',
    auth_username: '', external_editors: [],
    appearance_mode: 'light', app_theme: 'default', saved_themes: [],
    ...overrides,
  } as SystemConfig;
}

export const savedThemes = (...themes: SavedTheme[]) => themes.map(theme => ({ id: theme.id, ...savedEntry(theme) }));

/** The Host two windows share, and each window: Settings › Appearance with
 *  its toasts and the one-time note, painting body as the App does. */
export function renderThemePage(initial: SystemConfig, { windows = 1, systemDark = false } = {}) {
  const patches: Record<string, unknown>[] = [];
  const live = { config: initial, patches };
  let show: (() => void)[] = [];
  const patch = (partial: object) => {
    patches.push(partial as Record<string, unknown>);
    live.config = patchSettings(live.config, partial);
    show.forEach(update => update());
  };
  const opened: string[] = [];
  function Window({ index }: { index: number }) {
    const [config, setConfig] = useState(live.config);
    useEffect(() => {
      const update = () => setConfig(live.config);
      show.push(update);
      return () => { show = show.filter(other => other !== update); };
    }, []);
    useEffect(() => { applyAppearance(document.body, config, systemDark); }, [config]);
    useThemeNote(config, systemDark, patch, () => opened.push('appearance'));
    return (
      <div data-testid={`window-${index}`}>
        <SettingsView
          location={{ section: 'appearance' }}
          config={config}
          patch={patch}
          onNavigate={() => {}}
          host={{ renderAgents: () => null, appData: { apps: [], terminalOptions: null, workspaces: [] } }}
        />
      </div>
    );
  }
  const view = renderWithOperations(
    <ContextMenuProvider>
      {Array.from({ length: windows }, (_, index) => <Window key={index} index={index} />)}
      <Toaster />
    </ContextMenuProvider>,
  );
  /** Something another client saved. */
  const elsewhere = (partial: object) => act(() => { live.config = patchSettings(live.config, partial); show.forEach(update => update()); });
  return Object.assign(live, view, { elsewhere, opened });
}

export const themes = () => screen.getByRole('radiogroup', { name: 'Themes' });
export const card = (id: string) => screen.getByTestId(`theme-${id}`);
export const group = (id: string) => within(screen.getByTestId(`theme-group-${id}`));
export const names = (radios: HTMLElement[]) => radios.map(radio => radio.querySelector('.thm-name')!.textContent);
export const checked = () => names(within(themes()).queryAllByRole('radio', { checked: true }));
