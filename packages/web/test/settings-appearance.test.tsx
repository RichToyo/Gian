// v0.8.2 WS-6a: Settings › Appearance is the registry page AppearancePage
// (skins/settings-ux.md). Here: the mode, translucency, zoom and the violet
// pointer. The themes are in settings-themes.test.tsx, the editor of four
// colours in settings-theme-editor.test.tsx.
//
// v0.8.4: one theme covers both modes, so the tests of the light and the
// dark skin grid, and of a skin picked "for the mode not on screen" (Q18:
// only stored, a note with Undo), went with those functions. The gradient
// skins went too: a skin that locks translucency is a Slack or custom theme.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { SystemConfig } from '@gian/shared';
import { DEFAULT_TERMINAL_PREFERENCES } from '@gian/shared';
import { LocaleProvider, useLocale, useT } from '../src/i18n/index.js';
import * as api from '../src/api.js';
import { SettingsView } from '../src/settings/SettingsView.js';
import { configureFrameEnvironment } from '../src/theme.js';
import { violetPointerApplies } from '../src/settings/pages/AppearancePage.js';
import { patchSettings } from '../harness/acceptance/settings-host.js';
import { renderSettingsPage } from './settings-page-harness.js';
import { renderWithOperations } from './operation-test-utils.js';
import { renderThemePage } from './theme-page.js';
import { choose, optionsOf } from './select.js';

vi.mock('../src/api.js', async () => {
  const actual = await vi.importActual<typeof import('../src/api.js')>('../src/api.js');
  return {
    ...actual,
    saveSettings: vi.fn().mockImplementation(async partial => ({ ...baseConfig(), ...partial })),
    loadProxyModels: vi.fn().mockResolvedValue([]),
  };
});

function baseConfig(overrides: Partial<SystemConfig> = {}): SystemConfig {
  return {
    host: '127.0.0.1', port: 8991, workspace_root: '~/Coding',
    theme: 'warm', accent: 'ember', density: 'cozy', locale: 'en',
    font_scale_chrome: 'md', font_scale_chat: 'md', font_scale_code: 'md',
    chat_font_size: 14, chat_font_family: 'system',
    terminal: { ...DEFAULT_TERMINAL_PREFERENCES },
    default_claude_model: '', default_claude_effort: '',
    default_codex_model:  '', default_codex_effort:  '',
    auth_username: '', external_editors: [],
    ...overrides,
  };
}

/** A config as the Host sends it, with one theme in light mode. */
function skinConfig(overrides: Record<string, unknown> = {}): SystemConfig {
  return patchSettings(baseConfig(), { appearance_mode: 'light', app_theme: 'default', saved_themes: {}, ...overrides });
}

const MAC = { vibrancy: true, reducedTransparency: false };
const saved = () => vi.mocked(api.saveSettings).mock.calls.map(([patch]) => patch);

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  delete window.gianDesktop;
  configureFrameEnvironment(null);
});

afterEach(() => {
  configureFrameEnvironment(null);
  document.body.removeAttribute('style');
});

describe('Settings › Appearance', () => {
  it('keeps English copy and context when config and the locale prop are legacy zh-CN', () => {
    function Probe() {
      const locale = useLocale();
      const t = useT();
      return <span data-testid="product-locale">{locale}:{t('settings.appearance.zoom')}</span>;
    }
    renderWithOperations(
      <LocaleProvider locale="zh-CN">
        <Probe />
      </LocaleProvider>,
    );
    renderSettingsPage('appearance', baseConfig({ locale: 'zh-CN' }));
    expect(screen.getByTestId('product-locale').textContent).toBe('en:Zoom');
    expect(screen.getByRole('radiogroup', { name: 'Appearance mode' })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Zoom' })).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'Language' })).toBeNull();
  });

  it('removes Density and the Interface/Code font controls', () => {
    renderSettingsPage('appearance', baseConfig({ density: 'compact', font_scale_chrome: 'xl', font_scale_code: 'sm' }));
    expect(screen.queryByText('Density')).toBeNull();
    expect(screen.queryByText('Font · Interface')).toBeNull();
    expect(screen.queryByText('Font · Code')).toBeNull();
  });

  it('controls device zoom from a dropdown on the same 10% steps as Cmd +/-', () => {
    renderSettingsPage('appearance', baseConfig());
    const select = screen.getByRole('combobox', { name: 'Zoom' }) as HTMLButtonElement;
    expect(optionsOf(select).map(option => option.value)).toEqual(['80', '90', '100', '110', '120', '130', '140', '150']);
    expect(select.value).toBe('100');
    choose(select, '130');
    expect(select.value).toBe('130');
    expect(localStorage.getItem('gian.appearance.zoom-percent')).toBe('130');
  });

  it('has no accent picker (integrated skins replace Accent)', () => {
    renderSettingsPage('appearance', skinConfig());
    for (const name of ['Rose', 'Ember', 'Citron', 'Moss', 'Teal', 'Azure', 'Ink', 'Plum']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
  });

  it('saves the mode from the Light / Dark / System control', async () => {
    renderSettingsPage('appearance', skinConfig());
    expect(screen.getByTestId('appearance-mode-light')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByTestId('appearance-mode-system'));
    await waitFor(() => expect(saved()).toEqual([{ appearance_mode: 'system' }]));
  });

  it('hides the translucency rows outside the macOS desktop app', () => {
    renderSettingsPage('appearance', skinConfig());
    expect(screen.queryByTestId('appearance-translucency')).toBeNull();
    expect(screen.queryByTestId('appearance-opacity')).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Zoom' })).toBeTruthy();
  });

  it('turns translucency off and on for a solid skin', async () => {
    configureFrameEnvironment(MAC);
    renderSettingsPage('appearance', skinConfig());
    const toggle = screen.getByTestId('appearance-translucency');
    expect(toggle).toBeChecked();
    expect(toggle).not.toHaveAttribute('aria-disabled');
    fireEvent.click(toggle);
    await waitFor(() => expect(saved()).toEqual([{ sidebar_translucency: 'off' }]));
  });

  it('clamps the slider to the skin\'s range and saves on release', async () => {
    configureFrameEnvironment(MAC);
    renderSettingsPage('appearance', skinConfig({ sidebar_translucency: 'on', frame_opacity: 70 }));
    const slider = screen.getByTestId('appearance-opacity') as HTMLInputElement;
    expect([slider.min, slider.max, slider.step, slider.value]).toEqual(['40', '95', '5', '70']);
    expect(screen.getByText('Default Light allows 40% to 95% so sidebar text stays readable.')).toBeTruthy();
    fireEvent.change(slider, { target: { value: '85' } });
    expect(document.body.style.getPropertyValue('--frame-opacity')).toBe('85');
    expect(saved()).toEqual([]);
    fireEvent.pointerUp(slider);
    await waitFor(() => expect(saved()).toEqual([{ sidebar_translucency: 'on', frame_opacity: 85 }]));
  });

  it('paints a stored opacity below Harbor\'s 80% at 80% and says so, without rewriting it', () => {
    configureFrameEnvironment(MAC);
    renderSettingsPage('appearance', skinConfig({ app_theme: 'harbor', sidebar_translucency: 'on', frame_opacity: 55 }));
    const slider = screen.getByTestId('appearance-opacity') as HTMLInputElement;
    expect([slider.min, slider.max, slider.value]).toEqual(['80', '95', '80']);
    expect(screen.getByText('Raised to 80% for Harbor so sidebar text stays readable (your setting: 55%).')).toBeTruthy();
    expect(saved()).toEqual([]);
  });

  it('with the window gradient on, translucency is off with the gradient as the reason', () => {
    configureFrameEnvironment(MAC);
    renderSettingsPage('appearance', skinConfig({ app_theme: 'porcelain', sidebar_translucency: 'on', frame_opacity: 60, window_gradient: true }));
    const toggle = screen.getByTestId('appearance-translucency');
    expect(toggle).not.toBeChecked();
    expect(toggle).toHaveAttribute('aria-disabled', 'true');
    expect(toggle).toHaveAccessibleDescription(/Off while the window gradient is on/);
    expect(screen.getByTestId('appearance-window-gradient')).toBeChecked();
    expect(screen.getByText('Not used while the window gradient is on.')).toBeTruthy();
  });

  it('a Slack theme locks translucency off with a reason and never sends either key', async () => {
    configureFrameEnvironment(MAC);
    renderSettingsPage('appearance', skinConfig({ app_theme: 'slack-jade', sidebar_translucency: 'on', frame_opacity: 60 }));
    const toggle = screen.getByTestId('appearance-translucency');
    expect(toggle).not.toBeChecked();
    expect(toggle).toHaveAttribute('aria-disabled', 'true');
    expect(toggle).toHaveAccessibleDescription(/Not available with this theme/);
    const slider = screen.getByTestId('appearance-opacity') as HTMLInputElement;
    expect([slider.disabled, slider.value]).toEqual([true, '100']);
    expect(screen.getByText('Always 100% with this theme.')).toBeTruthy();
    expect(screen.queryByTestId('appearance-use-theme-default')).toBeNull();

    fireEvent.click(toggle);
    fireEvent.change(slider, { target: { value: '60' } });
    fireEvent.pointerUp(slider);
    fireEvent.click(screen.getByTestId('theme-slack-aubergine'));
    await waitFor(() => expect(saved()).toEqual([{ app_theme: 'slack-aubergine' }]));
  });

  it('restores the stored frame_opacity when going from a Slack theme back to a plain one', () => {
    configureFrameEnvironment(MAC);
    renderThemePage(skinConfig({ app_theme: 'porcelain', sidebar_translucency: 'on', frame_opacity: 65 }));
    expect(document.body.dataset.glass).toBe('on');
    expect(document.body.style.getPropertyValue('--frame-opacity')).toBe('65');

    fireEvent.click(screen.getByTestId('theme-slack-jade'));
    expect(document.body.dataset.sidebarTranslucency).toBe('locked');
    expect(document.body.dataset.glass).toBe('off');
    expect(document.body.style.getPropertyValue('--frame-opacity')).toBe('100');

    fireEvent.click(screen.getByTestId('theme-wisteria'));
    expect(document.body.dataset.glass).toBe('on');
    expect(document.body.style.getPropertyValue('--frame-opacity')).toBe('65');
    expect((screen.getByTestId('appearance-opacity') as HTMLInputElement).value).toBe('65');
  });

  it('greys the switch out when macOS reduces transparency', () => {
    configureFrameEnvironment({ vibrancy: true, reducedTransparency: true });
    renderSettingsPage('appearance', skinConfig());
    const toggle = screen.getByTestId('appearance-translucency');
    expect(toggle).toHaveAttribute('aria-disabled', 'true');
    expect(toggle).not.toBeChecked();
    expect(toggle).toHaveAccessibleDescription(/Reduce transparency/);
  });

  it('"Use the theme\'s default" clears both app-wide keys', async () => {
    configureFrameEnvironment(MAC);
    renderSettingsPage('appearance', skinConfig({ sidebar_translucency: 'off' }));
    fireEvent.click(screen.getByTestId('appearance-use-theme-default'));
    await waitFor(() => expect(saved()).toEqual([{ sidebar_translucency: null, frame_opacity: null }]));
  });

  it('Q19: shows the violet pointer once to former violet users, and picking Wisteria dismisses it', async () => {
    renderSettingsPage('appearance', skinConfig());
    expect(screen.getByTestId('appearance-violet-pointer').textContent).toContain('Try Wisteria / Lantern');
    fireEvent.click(screen.getByTestId('theme-wisteria'));
    await waitFor(() => expect(screen.queryByTestId('appearance-violet-pointer')).toBeNull());
    expect(localStorage.getItem('gian.appearance.violetPointer.v1')).toBe('dismissed');
  });

  it('Q19: the pointer closes for good', () => {
    const view = renderSettingsPage('appearance', skinConfig());
    fireEvent.click(within(screen.getByTestId('appearance-violet-pointer')).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('appearance-violet-pointer')).toBeNull();
    view.unmount();
    renderSettingsPage('appearance', skinConfig());
    expect(screen.queryByTestId('appearance-violet-pointer')).toBeNull();
  });

  it('Q19: the pointer applies to the themes the plum migration gave only', () => {
    // plum (and ember, citron) landed on Default; the pairs are one theme now.
    for (const app_theme of ['default', 'porcelain']) expect(violetPointerApplies(skinConfig({ app_theme })), app_theme).toBe(true);
    for (const app_theme of ['harbor', 'slack-jade']) expect(violetPointerApplies(skinConfig({ app_theme })), app_theme).toBe(false);
  });
});

// v0.8.2 WS-3b: the Chat section tests moved with the Chat page to
// settings-chat.test.tsx.
