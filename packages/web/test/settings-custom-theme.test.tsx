// v0.8.4 Settings › Appearance: the custom theme editor (four slots with a
// picker and a hex field, Darker sidebar, a live
// preview, Share / Import / Surprise me), the Custom entry in the skin
// picker and the one Window gradient switch (app-wide for built-in skins,
// the custom theme's own gradient while that theme is on screen).

import { useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { SystemConfig } from '@gian/shared';
import { DEFAULT_TERMINAL_PREFERENCES } from '@gian/shared';
import * as api from '../src/api.js';
import { SettingsView } from '../src/settings/SettingsView.js';
import { applyAppearance, configureFrameEnvironment, setCustomThemeDraft } from '../src/theme.js';
import { correctSlots, STARTER_CUSTOM_THEME } from '../src/theme-engine/custom.js';
import { configureSurpriseSeeds, surpriseRoll } from '../src/theme-engine/surprise.js';
import { renderSettingsPage } from './settings-page-harness.js';
import { renderWithOperations } from './operation-test-utils.js';

vi.mock('../src/api.js', async () => {
  const actual = await vi.importActual<typeof import('../src/api.js')>('../src/api.js');
  return {
    ...actual,
    saveSettings: vi.fn().mockImplementation(async partial => ({ ...baseConfig(), ...partial })),
    loadProxyModels: vi.fn().mockResolvedValue([]),
  };
});

vi.mock('../src/feedback.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/feedback.js')>()),
  toast: vi.fn(() => 'toast'),
}));
const feedback = await import('../src/feedback.js');

function baseConfig(overrides: Record<string, unknown> = {}): SystemConfig {
  return {
    host: 'gian.test', port: 8991, workspace_root: '~/Coding',
    theme: 'warm', accent: 'ember', density: 'cozy', locale: 'en',
    font_scale_chrome: 'md', font_scale_chat: 'md', font_scale_code: 'md',
    chat_font_size: 14, chat_font_family: 'system',
    terminal: { ...DEFAULT_TERMINAL_PREFERENCES },
    default_claude_model: '', default_claude_effort: '',
    default_codex_model: '', default_codex_effort: '',
    auth_username: '', external_editors: [],
    ...overrides,
  } as SystemConfig;
}

const CUSTOM = { colors: ['#262A6B', '#3D5AFE', '#455C00', '#E53935'], window_gradient: true, darker_sidebar: false };
const skinConfig = (overrides: Record<string, unknown> = {}) =>
  baseConfig({ appearance_mode: 'light', skin_light: 'default-light', skin_dark: 'default-dark', ...overrides });
const windowGradientSwitches = () => screen.queryAllByRole('switch', { name: 'Window gradient' });
const saved = () => vi.mocked(api.saveSettings).mock.calls.map(([patch]) => patch as Record<string, unknown>);
const lastSaved = () => saved().at(-1)!;

function renderLive(initial: SystemConfig) {
  function Live() {
    const [config, setConfig] = useState(initial);
    useEffect(() => { applyAppearance(document.body, config, false); }, [config]);
    return (
      <SettingsView
        location={{ section: 'appearance' }}
        config={config}
        patch={partial => setConfig(current => {
          const next = { ...current, ...partial } as Record<string, unknown>;
          for (const [key, value] of Object.entries(partial)) if (value === null) delete next[key];
          return next as unknown as SystemConfig;
        })}
        onNavigate={() => {}}
        host={{ renderAgents: () => null, appData: { apps: [], terminalOptions: null, workspaces: [] } }}
      />
    );
  }
  return renderWithOperations(<Live />);
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  delete window.gianDesktop;
  configureFrameEnvironment({ vibrancy: false, reducedTransparency: false, increasedContrast: false });
});

afterEach(() => {
  configureFrameEnvironment(null);
  configureSurpriseSeeds(null);
  setCustomThemeDraft(null);
  document.body.removeAttribute('style');
});

describe('Custom theme editor', () => {
  it('starts from the starter colours with no theme stored, and the picker has no Custom entry yet', () => {
    renderSettingsPage('appearance', skinConfig());
    const editor = screen.getByTestId('custom-theme-editor');
    expect(within(editor).getByTestId('custom-theme-hex-navigation')).toHaveValue(STARTER_CUSTOM_THEME.colors[0]);
    expect(within(editor).getByTestId('custom-theme-picker-selection')).toHaveValue(STARTER_CUSTOM_THEME.colors[1].toLowerCase());
    expect(screen.getByTestId('custom-theme-preview')).toHaveAttribute('data-window-gradient', 'on');
    expect(screen.queryByTestId('appearance-skin-custom')).toBeNull();
    expect(screen.queryByTestId('custom-theme-use')).toBeNull();
  });

  it('a stored theme shows as one Custom entry in each skin grid', () => {
    renderSettingsPage('appearance', skinConfig({ custom_theme: CUSTOM, skin_light: 'custom' }));
    const light = within(screen.getByTestId('appearance-skins-light')).getByTestId('appearance-skin-custom');
    expect(light).toHaveAttribute('aria-checked', 'true');
    expect(light).toHaveAccessibleName('Custom');
    expect(within(screen.getByTestId('appearance-skins-dark')).getByTestId('appearance-skin-custom')).toHaveAttribute('aria-checked', 'false');
  });

  it('picking Custom in the dark grid stores it for dark mode only', async () => {
    renderSettingsPage('appearance', skinConfig({ custom_theme: CUSTOM }));
    fireEvent.click(within(screen.getByTestId('appearance-skins-dark')).getByTestId('appearance-skin-custom'));
    await waitFor(() => expect(saved()).toEqual([{ skin_dark: 'custom' }]));
  });

  it('a stored theme not in use offers "Use for Light mode"', async () => {
    renderSettingsPage('appearance', skinConfig({ custom_theme: CUSTOM }));
    fireEvent.click(screen.getByTestId('custom-theme-use'));
    await waitFor(() => expect(saved()).toEqual([{ skin_light: 'custom' }]));
  });

  it('a hex edit saves the theme and makes it the skin of the mode on screen', async () => {
    renderSettingsPage('appearance', skinConfig());
    const field = screen.getByTestId('custom-theme-hex-selection');
    fireEvent.change(field, { target: { value: ' 7c4dff ' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() => expect(saved()).toHaveLength(1));
    expect(lastSaved()).toEqual({
      custom_theme: { colors: ['#262A6B', '#7C4DFF', '#455C00', '#E53935'], window_gradient: true, darker_sidebar: false },
      skin_light: 'custom',
    });
  });

  it('accepts 3-digit hex and rejects anything else inline, without saving', async () => {
    renderSettingsPage('appearance', skinConfig({ custom_theme: CUSTOM, skin_light: 'custom' }));
    const field = screen.getByTestId('custom-theme-hex-notifications');
    fireEvent.change(field, { target: { value: '#12' } });
    fireEvent.blur(field);
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a hex colour such as #3D5AFE or #F60.');
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(saved()).toEqual([]);
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(field).toHaveValue('#E53935');
    fireEvent.change(field, { target: { value: 'c42' } });
    fireEvent.blur(field);
    await waitFor(() => expect(saved()).toHaveLength(1));
    expect((lastSaved().custom_theme as { colors: string[] }).colors[3]).toBe('#CC4422');
  });

  it('a colour picker previews live while it moves and saves when it commits', async () => {
    renderLive(skinConfig({ custom_theme: CUSTOM, skin_light: 'custom' }));
    const before = document.body.style.getPropertyValue('--accent');
    const picker = screen.getByTestId('custom-theme-picker-selection');
    fireEvent.input(picker, { target: { value: '#e07a1f' } });
    expect(document.body.dataset.skin).toBe('custom');
    expect(document.body.style.getPropertyValue('--accent')).not.toBe(before);
    expect(saved()).toEqual([]);
    picker.dispatchEvent(new Event('change', { bubbles: false }));
    await waitFor(() => expect(screen.getByTestId('custom-theme-hex-selection')).toHaveValue('#E07A1F'));
  });

  it('Share copies the four colours in slot order', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderSettingsPage('appearance', skinConfig({ custom_theme: { ...CUSTOM, colors: ['#262a6b', '#3d5afe', '#455c00', '#e53935'] } }));
    fireEvent.click(screen.getByTestId('custom-theme-share'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('#262A6B,#3D5AFE,#455C00,#E53935'));
    expect(feedback.toast).toHaveBeenCalledWith(expect.objectContaining({ kind: 'success', message: 'Copied #262A6B,#3D5AFE,#455C00,#E53935' }));
  });

  it('Import rejects a wrong count and a bad value inline, then applies a valid string', async () => {
    renderSettingsPage('appearance', skinConfig());
    fireEvent.click(screen.getByTestId('custom-theme-import'));
    const field = await screen.findByTestId('custom-theme-import-field');
    fireEvent.change(field, { target: { value: '#112233, #445566, #778899' } });
    fireEvent.click(screen.getByTestId('custom-theme-import-apply'));
    expect(screen.getByTestId('custom-theme-import-error')).toHaveTextContent('Found 3 values. Paste 4, 8 or 10 comma-separated hex colours.');
    fireEvent.change(field, { target: { value: '#112233, nope, #778899, #AABBCC' } });
    expect(screen.queryByTestId('custom-theme-import-error')).toBeNull();
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(screen.getByTestId('custom-theme-import-error')).toHaveTextContent('Value 2 ("nope") is not a hex colour');
    expect(saved()).toEqual([]);

    const pasted = '#1B2E6E, #E07A1F, #9DBF2A, #C2185B, #000000, #FFFFFF, #00FFFF, #FF6600';
    fireEvent.change(field, { target: { value: pasted } });
    fireEvent.click(screen.getByTestId('custom-theme-import-apply'));
    await waitFor(() => expect(saved()).toHaveLength(1));
    // Positions 1, 3, 7 and 8, contrast-corrected for light mode.
    const expected = correctSlots(['#1B2E6E', '#9DBF2A', '#00FFFF', '#FF6600'], 'light').colors;
    expect(lastSaved()).toEqual({ custom_theme: { colors: [...expected], window_gradient: true, darker_sidebar: false }, skin_light: 'custom' });
    await waitFor(() => expect(screen.queryByTestId('custom-theme-import-dialog')).toBeNull());
    expect(feedback.toast).toHaveBeenCalledWith(expect.objectContaining({ kind: 'success' }));
  });

  it('Surprise me saves a seeded roll for the mode on screen', async () => {
    configureSurpriseSeeds(() => 4242);
    renderSettingsPage('appearance', skinConfig({ appearance_mode: 'dark' }));
    fireEvent.click(screen.getByTestId('custom-theme-surprise'));
    await waitFor(() => expect(saved()).toHaveLength(1));
    expect(lastSaved()).toEqual({
      custom_theme: { colors: [...surpriseRoll('dark', 4242).colors], window_gradient: true, darker_sidebar: false },
      skin_dark: 'custom',
    });
  });

  it('the Window gradient switch saves the theme\'s own gradient while it is on screen', async () => {
    renderSettingsPage('appearance', skinConfig({ custom_theme: CUSTOM, skin_light: 'custom' }));
    const toggle = screen.getByTestId('appearance-window-gradient');
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() => expect(saved()).toEqual([{ custom_theme: { ...CUSTOM, window_gradient: false } }]));
  });

  it('Darker sidebar: light mode, dark navigation and the gradient on; otherwise disabled with the reason', async () => {
    const { unmount } = renderSettingsPage('appearance', skinConfig({ custom_theme: CUSTOM, skin_light: 'custom' }));
    const darker = screen.getByTestId('custom-theme-darker');
    expect(darker).not.toHaveAttribute('aria-disabled');
    fireEvent.click(darker);
    await waitFor(() => expect(lastSaved()).toEqual({ custom_theme: { ...CUSTOM, darker_sidebar: true }, skin_light: 'custom' }));
    unmount();

    const cases: [Record<string, unknown>, RegExp][] = [
      [{ appearance_mode: 'dark', skin_dark: 'custom' }, /Light mode only/],
      [{ custom_theme: { ...CUSTOM, colors: ['#A7E0B5', ...CUSTOM.colors.slice(1)] } }, /navigation colour is dark/],
      [{ custom_theme: { ...CUSTOM, window_gradient: false } }, /window gradient on/],
    ];
    for (const [overrides, reason] of cases) {
      vi.clearAllMocks();
      const view = renderSettingsPage('appearance', skinConfig({ custom_theme: CUSTOM, skin_light: 'custom', ...overrides }));
      const toggle = screen.getByTestId('custom-theme-darker');
      expect(toggle).toHaveAttribute('aria-disabled', 'true');
      expect(toggle).not.toBeChecked();
      expect(screen.getByText(reason)).toBeTruthy();
      fireEvent.click(toggle);
      expect(saved()).toEqual([]);
      view.unmount();
    }
  });

  it('the solid fallback forces the theme\'s gradient off with the reason', () => {
    configureFrameEnvironment({ vibrancy: false, reducedTransparency: false, increasedContrast: true });
    renderSettingsPage('appearance', skinConfig({ custom_theme: CUSTOM, skin_light: 'custom' }));
    expect(windowGradientSwitches()).toHaveLength(1);
    const toggle = screen.getByTestId('appearance-window-gradient');
    expect(toggle).not.toBeChecked();
    expect(toggle).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(toggle);
    expect(saved()).toEqual([]);
    expect(screen.getByTestId('custom-theme-preview')).toHaveAttribute('data-window-gradient', 'off');
    expect(screen.getAllByText(/Reduce transparency or Increase contrast/).length).toBeGreaterThan(0);
  });

  it('names slots adjusted for contrast in the mode on screen', () => {
    renderSettingsPage('appearance', skinConfig({ appearance_mode: 'dark', custom_theme: CUSTOM, skin_dark: 'custom' }));
    expect(screen.getByTestId('custom-theme-adjusted')).toHaveTextContent('Adjusted for contrast in Dark mode: Presence.');
  });
});

describe('Window gradient row (built-in skins)', () => {
  it('defaults on for a gradient skin and off for a solid one', () => {
    const { unmount } = renderSettingsPage('appearance', skinConfig({ skin_light: 'lagoon-iris' }));
    expect(screen.getByTestId('appearance-window-gradient')).toBeChecked();
    expect(screen.queryByTestId('appearance-gradient-default')).toBeNull();
    unmount();
    renderSettingsPage('appearance', skinConfig());
    expect(screen.getByTestId('appearance-window-gradient')).not.toBeChecked();
  });

  it('saves the app-wide switch, and "Use skin default" clears it', async () => {
    const { unmount } = renderSettingsPage('appearance', skinConfig());
    fireEvent.click(screen.getByTestId('appearance-window-gradient'));
    await waitFor(() => expect(saved()).toEqual([{ window_gradient: true }]));
    unmount();
    vi.clearAllMocks();
    renderSettingsPage('appearance', skinConfig({ window_gradient: false, skin_light: 'lagoon-iris' }));
    expect(screen.getByTestId('appearance-window-gradient')).not.toBeChecked();
    fireEvent.click(screen.getByTestId('appearance-gradient-default'));
    await waitFor(() => expect(saved()).toEqual([{ window_gradient: null }]));
  });

  it('paints body with the gradient as the switch changes', () => {
    renderLive(skinConfig({ skin_light: 'lagoon-iris' }));
    expect(document.body.dataset.windowGradient).toBe('on');
    fireEvent.click(screen.getByTestId('appearance-window-gradient'));
    expect(document.body.dataset.windowGradient).toBe('off');
  });
});

describe('one Window gradient switch', () => {
  const states: [string, Record<string, unknown>][] = [
    ['a built-in skin, no custom theme', {}],
    ['a gradient skin, no custom theme', { skin_light: 'lagoon-iris' }],
    ['the custom theme on screen (light)', { custom_theme: CUSTOM, skin_light: 'custom' }],
    ['the custom theme on screen (dark)', { appearance_mode: 'dark', custom_theme: CUSTOM, skin_dark: 'custom' }],
    ['the custom theme stored for the other mode', { custom_theme: CUSTOM, skin_dark: 'custom' }],
    ['the custom theme stored but not picked', { custom_theme: CUSTOM }],
    ['System mode with the custom theme', { appearance_mode: 'system', custom_theme: CUSTOM, skin_light: 'custom', skin_dark: 'custom' }],
  ];

  it.each(states)('renders exactly once with %s, in the Window section, labelled and keyboard reachable', (_, overrides) => {
    renderSettingsPage('appearance', skinConfig(overrides));
    const switches = windowGradientSwitches();
    expect(switches).toHaveLength(1);
    const toggle = switches[0]!;
    expect(toggle).toBe(screen.getByTestId('appearance-window-gradient'));
    expect(toggle.tagName).toBe('BUTTON');
    expect(toggle).not.toHaveAttribute('tabindex', '-1');
    expect(toggle).toHaveAccessibleDescription(/\S/);
    expect(toggle.closest('#settings-control-appearance\\.customTheme')).toBeNull();
    expect(screen.queryByTestId('custom-theme-gradient')).toBeNull();
    expect(within(screen.getByTestId('custom-theme-editor')).queryByRole('switch', { name: 'Window gradient' })).toBeNull();
  });

  it('with the custom theme on screen it turns the theme\'s gradient off and on, and the window follows', () => {
    renderLive(skinConfig({ custom_theme: CUSTOM, skin_light: 'custom' }));
    const toggle = () => screen.getByTestId('appearance-window-gradient');
    expect(toggle()).toBeChecked();
    expect(toggle()).toHaveAccessibleDescription('The four colours blend into a soft gradient behind the top bar and sidebar.');
    expect(document.body.dataset.windowGradient).toBe('on');
    fireEvent.click(toggle());
    expect(toggle()).not.toBeChecked();
    expect(toggle()).toHaveAccessibleDescription('Off: the window frame is one solid colour.');
    expect(document.body.dataset.windowGradient).toBe('off');
    expect(screen.getByTestId('custom-theme-preview')).toHaveAttribute('data-window-gradient', 'off');
    fireEvent.click(toggle());
    expect(toggle()).toBeChecked();
    expect(document.body.dataset.windowGradient).toBe('on');
    expect(screen.getByTestId('custom-theme-preview')).toHaveAttribute('data-window-gradient', 'on');
    expect(windowGradientSwitches()).toHaveLength(1);
  });

  it('in dark mode with the custom theme on screen it saves the theme\'s gradient', async () => {
    renderSettingsPage('appearance', skinConfig({ appearance_mode: 'dark', custom_theme: CUSTOM, skin_dark: 'custom' }));
    fireEvent.click(screen.getByTestId('appearance-window-gradient'));
    await waitFor(() => expect(saved()).toEqual([{ custom_theme: { ...CUSTOM, window_gradient: false } }]));
  });

  it('with the custom theme stored but a built-in skin on screen it saves the app-wide setting', async () => {
    renderSettingsPage('appearance', skinConfig({ custom_theme: CUSTOM, skin_dark: 'custom' }));
    const toggle = screen.getByTestId('appearance-window-gradient');
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() => expect(saved()).toEqual([{ window_gradient: true }]));
  });

  it('offers no "Use skin default" while the custom theme is on screen', () => {
    renderSettingsPage('appearance', skinConfig({ custom_theme: CUSTOM, skin_light: 'custom', window_gradient: false }));
    expect(screen.queryByTestId('appearance-gradient-default')).toBeNull();
    expect(screen.getByTestId('appearance-window-gradient')).toBeChecked();
  });
});
