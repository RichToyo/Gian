// v0.8.2 WS-6a: Settings › Appearance is the registry page AppearancePage
// (skins/settings-ux.md). The 0.8.1 tests of the SettingsBody Appearance
// section went with it: "switches theme from a dropdown", "switching to
// light theme keeps the current accent", "offers the System theme and
// shows the light-theme sub-select only then", "renders the light-theme
// sub-select for the system theme" (Theme and its System sub-select are
// now the Light / Dark / System mode with a light and a dark skin),
// "toggles frame transparency between glass and opaque" and "toggles the
// glass back to fully opaque" (frame_opacity 20 / 100 is now
// sidebar_translucency on / off with a per-skin range), "disables the
// transparency switch outside macOS" (the rows are not shown there,
// settings-ux.md §4.1), and "renders all 8 accent swatches" / "clicking an
// accent swatch" (no accent picker: integrated skins replace Accent). The
// locale, Density and zoom tests are kept against the new page.

import { useEffect, useState } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { SystemConfig } from '@gian/shared';
import { DEFAULT_TERMINAL_PREFERENCES } from '@gian/shared';
import { LocaleProvider, useLocale, useT } from '../src/i18n/index.js';
import * as api from '../src/api.js';
import { SettingsView } from '../src/settings/SettingsView.js';
import { applyAppearance, configureFrameEnvironment } from '../src/theme.js';
import { violetPointerApplies } from '../src/settings/pages/AppearancePage.js';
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

/** A config as a 0.8.2 Host sends it (migrated, light mode). */
function skinConfig(overrides: Partial<SystemConfig> = {}): SystemConfig {
  return baseConfig({ appearance_mode: 'light', skin_light: 'default-light', skin_dark: 'default-dark', ...overrides });
}

const MAC = { vibrancy: true, reducedTransparency: false };
const saved = () => vi.mocked(api.saveSettings).mock.calls.map(([patch]) => patch);

/**
 * The App's loop in small: the page patches the config it renders and the
 * appearance effect paints body from it (applyAppearance), so a test sees
 * what the window would show after each pick.
 */
function renderLiveAppearance(initial: SystemConfig) {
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
    const select = screen.getByRole('combobox', { name: 'Zoom' }) as HTMLSelectElement;
    expect(Array.from(select.options).map(option => option.value)).toEqual(['80', '90', '100', '110', '120', '130', '140', '150']);
    expect(select.value).toBe('100');
    fireEvent.change(select, { target: { value: '130' } });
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

  it('lists 17 light and 15 dark skins, solid before gradient, with names and characters', () => {
    renderSettingsPage('appearance', skinConfig());
    const light = within(screen.getByTestId('appearance-skins-light')).getAllByRole('radio');
    const dark = within(screen.getByTestId('appearance-skins-dark')).getAllByRole('radio');
    expect(light.map(radio => radio.dataset.testid)).toEqual([
      'default-light', 'porcelain', 'wisteria', 'harbor', 'spruce', 'terracotta',
      'opaline', 'celadon', 'marmalade', 'kingfisher',
      'peony-mist', 'apricot-glow', 'meadow-sky', 'almond-rose', 'sky-blush', 'lagoon-iris', 'coral-silk',
    ].map(id => `appearance-skin-${id}`));
    expect(dark.map(radio => radio.dataset.testid)).toEqual([
      'default-dark', 'basalt', 'lantern', 'tidewater', 'fernlight', 'mulberry',
      'nocturne', 'abyssal', 'cinder', 'moonstone',
      'indigo-slate', 'emerald-tide', 'olive-grove', 'amber-canopy', 'chestnut-gold',
    ].map(id => `appearance-skin-${id}`));
    expect(within(screen.getByTestId('appearance-skins-light')).getByRole('group', { name: 'Gradient' }).querySelectorAll('[role="radio"]')).toHaveLength(11);
    expect(within(screen.getByTestId('appearance-skins-dark')).getByRole('group', { name: 'Gradient' }).querySelectorAll('[role="radio"]')).toHaveLength(9);
    expect(screen.getByTestId('appearance-skin-sky-blush')).toHaveAccessibleName('Sky Blush, gradient sidebar');
    expect(screen.getByTestId('appearance-skin-sky-blush')).toHaveAccessibleDescription(/cotton-candy pink/);
    expect(screen.getByTestId('appearance-skin-chestnut-gold')).toHaveAccessibleName('Chestnut Gold, gradient sidebar');
    expect(screen.getByTestId('appearance-skin-harbor')).toHaveAccessibleName('Harbor, solid sidebar');
    expect(screen.getByTestId('appearance-skin-default-light')).toHaveAccessibleName('Default Light, translucent sidebar');
    expect(screen.getByTestId('appearance-skin-opaline')).toHaveAccessibleName('Opaline, gradient sidebar');
    expect(screen.getByTestId('appearance-skin-harbor')).toHaveAccessibleDescription(/harbour-navy sidebar/);
    expect(screen.getByTestId('appearance-skin-default-light')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('appearance-skin-default-light')).toHaveAttribute('tabindex', '0');
    expect(screen.getByTestId('appearance-skin-porcelain')).toHaveAttribute('tabindex', '-1');
  });

  it('saves a pick for the mode on screen as that mode\'s skin only', async () => {
    renderSettingsPage('appearance', skinConfig());
    fireEvent.click(screen.getByTestId('appearance-skin-harbor'));
    await waitFor(() => expect(saved()).toEqual([{ skin_light: 'harbor' }]));
    expect(screen.getByTestId('appearance-note-light').textContent).toBe('');
  });

  it('moves and selects with the arrow keys (one tab stop per grid)', async () => {
    renderSettingsPage('appearance', skinConfig());
    fireEvent.keyDown(screen.getByTestId('appearance-skin-default-light'), { key: 'ArrowRight' });
    await waitFor(() => expect(saved()).toEqual([{ skin_light: 'porcelain' }]));
    expect(document.activeElement).toBe(screen.getByTestId('appearance-skin-porcelain'));
    fireEvent.keyDown(screen.getByTestId('appearance-skin-default-light'), { key: 'ArrowDown' });
    await waitFor(() => expect(saved()).toContainEqual({ skin_light: 'opaline' }));
    // The gradient group wraps to a second row of the same six columns.
    fireEvent.keyDown(screen.getByTestId('appearance-skin-opaline'), { key: 'ArrowDown' });
    await waitFor(() => expect(saved()).toContainEqual({ skin_light: 'meadow-sky' }));
    fireEvent.keyDown(screen.getByTestId('appearance-skin-meadow-sky'), { key: 'End' });
    await waitFor(() => expect(saved()).toContainEqual({ skin_light: 'coral-silk' }));
  });

  it('moves by three when a narrow page lays the grid out in three columns (720 px window)', async () => {
    const real = window.getComputedStyle.bind(window);
    const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
      const style = real(element, pseudo);
      if (!(element as Element).classList?.contains('apr-grid')) return style;
      return new Proxy(style, { get: (target, key) => (key === 'gridTemplateColumns' ? '109px 109px 109px' : Reflect.get(target, key)) });
    });
    try {
      renderSettingsPage('appearance', skinConfig());
      fireEvent.keyDown(screen.getByTestId('appearance-skin-default-light'), { key: 'ArrowDown' });
      await waitFor(() => expect(saved()).toEqual([{ skin_light: 'harbor' }]));
      fireEvent.keyDown(screen.getByTestId('appearance-skin-harbor'), { key: 'ArrowDown' });
      await waitFor(() => expect(saved()).toContainEqual({ skin_light: 'opaline' }));
      fireEvent.keyDown(screen.getByTestId('appearance-skin-opaline'), { key: 'ArrowDown' });
      await waitFor(() => expect(saved()).toContainEqual({ skin_light: 'kingfisher' }));
    } finally {
      spy.mockRestore();
    }
  });

  it('Q18: a skin picked for the mode not on screen is only stored (no flip, a note with Undo)', async () => {
    renderLiveAppearance(skinConfig());
    expect(document.body.dataset.theme).toBe('light');
    expect(document.body.dataset.skin).toBe('default-light');

    fireEvent.click(screen.getByTestId('appearance-skin-tidewater'));

    expect(document.body.dataset.theme).toBe('light');
    expect(document.body.dataset.skin).toBe('default-light');
    expect(screen.getByTestId('appearance-skin-tidewater')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('appearance-mode-light')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('appearance-note-dark').textContent).toContain('Shown when Gian is in Dark mode.');

    fireEvent.click(screen.getByTestId('appearance-undo-dark'));
    expect(screen.getByTestId('appearance-skin-default-dark')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('appearance-note-dark').textContent).toBe('');
    expect(document.body.dataset.skin).toBe('default-light');
  });

  it('Q18: in System mode the note names the Mac, and switching mode shows the stored skin', () => {
    renderLiveAppearance(skinConfig({ appearance_mode: 'system' }));
    fireEvent.click(screen.getByTestId('appearance-skin-basalt'));
    expect(document.body.dataset.skin).toBe('default-light');
    expect(screen.getByTestId('appearance-note-dark').textContent).toContain('Shown when your Mac is in Dark mode.');
    fireEvent.click(screen.getByTestId('appearance-mode-dark'));
    expect(document.body.dataset.theme).toBe('dark');
    expect(document.body.dataset.skin).toBe('basalt');
    expect(screen.getByTestId('appearance-note-dark').textContent).toBe('');
  });

  it('Q18: a partly migrated 0.8.1 config keeps its mode when one skin is stored', () => {
    // A Host without the 0.8.2 settings sends theme/accent only; storing a
    // dark skin next to them must not reset the mode to System.
    renderLiveAppearance(baseConfig({ theme: 'warm', accent: 'ember' }));
    expect(document.body.dataset.theme).toBe('light');
    fireEvent.click(screen.getByTestId('appearance-skin-tidewater'));
    expect(document.body.dataset.theme).toBe('light');
    expect(document.body.dataset.skin).toBe('default-light');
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
    renderSettingsPage('appearance', skinConfig({ skin_light: 'harbor', sidebar_translucency: 'on', frame_opacity: 55 }));
    const slider = screen.getByTestId('appearance-opacity') as HTMLInputElement;
    expect([slider.min, slider.max, slider.value]).toEqual(['80', '95', '80']);
    expect(screen.getByText('Raised to 80% for Harbor so sidebar text stays readable (your setting: 55%).')).toBeTruthy();
    expect(saved()).toEqual([]);
  });

  it('with the window gradient on (a gradient skin\'s default), translucency is off with the gradient as the reason', () => {
    configureFrameEnvironment(MAC);
    renderSettingsPage('appearance', skinConfig({ skin_light: 'opaline', sidebar_translucency: 'on', frame_opacity: 60 }));
    const toggle = screen.getByTestId('appearance-translucency');
    expect(toggle).not.toBeChecked();
    expect(toggle).toHaveAttribute('aria-disabled', 'true');
    expect(toggle).toHaveAccessibleDescription(/Off while the window gradient is on/);
    expect(screen.getByTestId('appearance-window-gradient')).toBeChecked();
    expect(screen.getByText('Not used while the window gradient is on.')).toBeTruthy();
  });

  it('gradient skins lock translucency off with a reason and never send either key', async () => {
    configureFrameEnvironment(MAC);
    // Window gradient off: the gradient skin's own lock reason shows.
    renderSettingsPage('appearance', skinConfig({ skin_light: 'opaline', sidebar_translucency: 'on', frame_opacity: 60, window_gradient: false } as Partial<SystemConfig>));
    const toggle = screen.getByTestId('appearance-translucency');
    expect(toggle).not.toBeChecked();
    expect(toggle).toHaveAttribute('aria-disabled', 'true');
    expect(toggle).toHaveAccessibleDescription(/Not available with gradient skins\. Opaline keeps its sidebar opaque/);
    const slider = screen.getByTestId('appearance-opacity') as HTMLInputElement;
    expect(slider.disabled).toBe(true);
    expect(slider.value).toBe('100');
    expect(screen.getByText('Always 100% with a gradient skin.')).toBeTruthy();
    expect(screen.queryByTestId('appearance-use-skin-default')).toBeNull();

    fireEvent.click(toggle);
    fireEvent.change(slider, { target: { value: '60' } });
    fireEvent.pointerUp(slider);
    fireEvent.click(screen.getByTestId('appearance-skin-celadon'));
    await waitFor(() => expect(saved()).toEqual([{ skin_light: 'celadon' }]));
    for (const patch of saved()) {
      expect(patch).not.toHaveProperty('sidebar_translucency');
      expect(patch).not.toHaveProperty('frame_opacity');
    }
  });

  it('restores the stored frame_opacity when going from a gradient skin back to a solid one', () => {
    configureFrameEnvironment(MAC);
    renderLiveAppearance(skinConfig({ skin_light: 'porcelain', sidebar_translucency: 'on', frame_opacity: 65 }));
    expect(document.body.dataset.glass).toBe('on');
    expect(document.body.style.getPropertyValue('--frame-opacity')).toBe('65');

    fireEvent.click(screen.getByTestId('appearance-skin-opaline'));
    expect(document.body.dataset.sidebarTranslucency).toBe('locked');
    expect(document.body.dataset.glass).toBe('off');
    expect(document.body.style.getPropertyValue('--frame-opacity')).toBe('100');

    fireEvent.click(screen.getByTestId('appearance-skin-wisteria'));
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

  it('"Use skin default" clears both app-wide keys', async () => {
    configureFrameEnvironment(MAC);
    renderSettingsPage('appearance', skinConfig({ sidebar_translucency: 'off' }));
    fireEvent.click(screen.getByTestId('appearance-use-skin-default'));
    await waitFor(() => expect(saved()).toEqual([{ sidebar_translucency: null, frame_opacity: null }]));
  });

  it('Q19: shows the violet pointer once to former violet users, and picking Wisteria dismisses it', async () => {
    renderSettingsPage('appearance', skinConfig());
    expect(screen.getByTestId('appearance-violet-pointer').textContent).toContain('Try Wisteria and Lantern');
    fireEvent.click(screen.getByTestId('appearance-skin-wisteria'));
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

  it('Q19: the pointer applies to the plum migration pair only', () => {
    // 0.8.2 Host: plum (and ember, citron) land on Default Light / Default Dark.
    expect(violetPointerApplies({ appearance_mode: 'system', skin_light: 'default-light', skin_dark: 'default-dark' })).toBe(true);
    expect(violetPointerApplies({ appearance_mode: 'light', skin_light: 'porcelain', skin_dark: 'default-dark' })).toBe(true);
    expect(violetPointerApplies({ appearance_mode: 'light', skin_light: 'harbor', skin_dark: 'tidewater' })).toBe(false);
    // Host without the 0.8.2 keys: the accent itself.
    expect(violetPointerApplies({ theme: 'warm', accent: 'plum' })).toBe(true);
    expect(violetPointerApplies({ theme: 'warm', accent: 'teal' })).toBe(false);
  });
});

// v0.8.2 WS-3b: the Chat section tests moved with the Chat page to
// settings-chat.test.tsx.
