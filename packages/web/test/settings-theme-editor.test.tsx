// v0.8.4 Settings › Appearance: the editor of a theme of four colours (four
// slots with a picker and a hex field, the darker sidebar, a preview, random
// colours, Import and Share). The window shows every change at once, and
// nothing is stored before Save.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { __resetFeedback, getSnapshot } from '../src/feedback.js';
import { openThemeEditor } from '../src/settings/pages/ThemeSection.js';
import { configureFrameEnvironment, setThemeDraft } from '../src/theme.js';
import { editableColors, type SavedTheme } from '../src/theme-engine/app-theme.js';
import { correctSlots, STARTER_CUSTOM_THEME } from '../src/theme-engine/custom.js';
import { readSlackTheme } from '../src/theme-engine/slack-themes.js';
import { configureSurpriseSeeds, surpriseRoll } from '../src/theme-engine/surprise.js';
import { card, checked, COLORS, CUSTOM, group, names, PLAIN_FRAME, renderThemePage, savedThemes, themeConfig } from './theme-page.js';

const ROLLED = 'slack-surprise-rose-10-jade-lagoon-tomato';
const DUSK: SavedTheme = { id: 'dusk', name: 'Dusk', theme: STARTER_CUSTOM_THEME, scrims: {}, createdAt: 2 };
const ROSE: SavedTheme = { id: 'rose', name: 'Rose garden', theme: readSlackTheme(ROLLED)!, scrims: { light: 'dark' }, createdAt: 1 };
const withSaved = (overrides: Record<string, unknown> = {}) => themeConfig({ saved_themes: savedThemes(DUSK, ROSE), ...overrides });
const editor = () => screen.queryByTestId('theme-editor');
const hex = (slot: string) => screen.getByTestId(`custom-theme-hex-${slot}`);
const setHex = (slot: string, value: string) => {
  fireEvent.change(hex(slot), { target: { value } });
  fireEvent.keyDown(hex(slot), { key: 'Enter' });
};
const entry = (id: string, name: string) => {
  fireEvent.click(screen.getByTestId(`theme-menu-saved-${id}`));
  fireEvent.click(screen.getByRole('menuitem', { name }));
};
const save = () => fireEvent.click(screen.getByTestId('theme-editor-save'));
const skin = () => document.body.dataset.skin;
const accent = () => document.body.style.getPropertyValue('--accent');
const toasts = () => getSnapshot().toasts.map(toast => toast.message);
const stored = (live: { config: unknown }) => (live.config as { saved_themes: { id: string; name: string; value: unknown; rail_scrims?: unknown }[] }).saved_themes;

beforeEach(() => {
  localStorage.clear();
  delete window.gianDesktop;
  configureFrameEnvironment(PLAIN_FRAME);
  __resetFeedback();
});

afterEach(() => {
  configureFrameEnvironment(null);
  configureSurpriseSeeds(null);
  openThemeEditor(null);
  setThemeDraft(null);
  document.body.removeAttribute('style');
});

describe('a new theme', () => {
  it('starts from the starter colours, shows in the window and is stored by Save alone', () => {
    const live = renderThemePage(themeConfig());
    expect(editor()).toBeNull();
    fireEvent.click(screen.getByTestId('theme-new'));
    expect(screen.getByTestId('theme-editor-name')).toHaveFocus();
    expect(screen.getByTestId('theme-editor-name')).toHaveAttribute('maxlength', '60');
    expect([hex('navigation'), hex('selection')].map(field => (field as HTMLInputElement).value)).toEqual(COLORS.slice(0, 2));
    expect(screen.queryByTestId('theme-in-use')).toBeNull();
    expect(checked()).toEqual([]);
    expect(skin()).toBe('custom');
    const before = accent();
    setHex('selection', ' 7c4dff ');
    expect(accent()).not.toBe(before);
    fireEvent.change(screen.getByTestId('theme-editor-name'), { target: { value: ' Violet hour ' } });
    expect(live.patches).toEqual([]);

    save();
    expect(live.patches).toHaveLength(1);
    const { id } = stored(live)[0]!;
    expect(live.patches[0]).toEqual({
      app_theme: `saved-${id}`,
      saved_themes: { [id]: { name: 'Violet hour', kind: 'custom', value: { ...CUSTOM, colors: ['#262A6B', '#7C4DFF', '#455C00', '#E53935'] }, created_at: expect.any(Number) } },
    });
    expect([editor(), checked(), skin()]).toEqual([null, ['Violet hour'], 'custom']);
    expect(card(`saved-${id}`)).toHaveFocus();
  });

  it('without a typed name gets the one its colours suggest', () => {
    const live = renderThemePage(themeConfig());
    fireEvent.click(screen.getByTestId('theme-new'));
    const suggested = () => screen.getByTestId('theme-editor-name').getAttribute('placeholder');
    expect(suggested()).toBe('Indigo');
    setHex('selection', '#E07A1F');
    expect(suggested()).toBe('Indigo and Amber');
    save();
    expect(stored(live)[0]!.name).toBe('Indigo and Amber');
    fireEvent.click(screen.getByTestId('theme-new'));
    setHex('selection', '#E07A1F');
    expect(suggested()).toBe('Indigo and Amber 2');
  });

  it('accepts 3-digit hex, and says what is wrong with anything else', () => {
    renderThemePage(themeConfig());
    fireEvent.click(screen.getByTestId('theme-new'));
    const field = hex('notifications');
    fireEvent.change(field, { target: { value: '#12' } });
    fireEvent.blur(field);
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a hex colour such as #3D5AFE or #F60.');
    expect(field).toHaveAttribute('aria-invalid', 'true');
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(field).toHaveValue('#E53935');
    fireEvent.change(field, { target: { value: 'c42' } });
    fireEvent.blur(field);
    expect(field).toHaveValue('#CC4422');
  });

  it('a colour picker shows live while it moves', () => {
    const live = renderThemePage(themeConfig());
    fireEvent.click(screen.getByTestId('theme-new'));
    const before = accent();
    fireEvent.input(screen.getByTestId('custom-theme-picker-selection'), { target: { value: '#e07a1f' } });
    expect(accent()).not.toBe(before);
    expect(hex('selection')).toHaveValue('#E07A1F');
    expect(live.patches).toEqual([]);
  });

  it('random colours are a roll that reads in the mode on screen', () => {
    configureSurpriseSeeds(() => 4242);
    renderThemePage(themeConfig({ appearance_mode: 'dark' }));
    fireEvent.click(screen.getByTestId('theme-new'));
    fireEvent.click(screen.getByTestId('custom-theme-random'));
    const { colors } = surpriseRoll('dark', 4242);
    expect(['navigation', 'selection', 'presence', 'notifications'].map(slot => (hex(slot) as HTMLInputElement).value)).toEqual([...colors]);
  });

  it('Import fills the four slots, also from a surprise theme; Share copies them', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const live = renderThemePage(themeConfig());
    fireEvent.click(screen.getByTestId('theme-new'));
    const paste = (value: string) => {
      fireEvent.click(screen.getByTestId('custom-theme-import'));
      fireEvent.change(screen.getByTestId('theme-import-field'), { target: { value } });
      fireEvent.click(screen.getByTestId('theme-import-apply'));
    };
    const pasted = ['#1B2E6E', '#2F6FED', '#2E7D32', '#C2185B'];
    paste(pasted.join(', '));
    fireEvent.click(screen.getByTestId('custom-theme-share'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(correctSlots(pasted, 'light').colors.join(',')));
    paste(ROLLED);
    expect(hex('navigation')).toHaveValue(editableColors(readSlackTheme(ROLLED)!, 'light').colors[0]);
    expect([!!editor(), live.patches]).toEqual([true, []]);
  });

  it('names the slots adjusted for contrast in the mode on screen', () => {
    renderThemePage(themeConfig({ appearance_mode: 'dark' }));
    fireEvent.click(screen.getByTestId('theme-new'));
    expect(screen.getByTestId('custom-theme-adjusted')).toHaveTextContent('Adjusted for contrast in Dark mode: Presence.');
  });
});

describe('a saved theme', () => {
  it('is changed under its own id, by Save', () => {
    const live = renderThemePage(withSaved());
    entry('dusk', 'Edit');
    expect(screen.getByTestId('theme-editor-name')).toHaveValue('Dusk');
    setHex('navigation', '#1B2E6E');
    fireEvent.change(screen.getByTestId('theme-editor-name'), { target: { value: 'Late dusk' } });
    fireEvent.click(screen.getByTestId('rail-scrim-dark'));
    expect(document.body.dataset.railScrim).toBe('dark');
    expect(live.patches).toEqual([]);
    save();
    expect(live.patches).toEqual([{
      app_theme: 'saved-dusk',
      saved_themes: { dusk: { name: 'Late dusk', value: { ...CUSTOM, colors: ['#1B2E6E', ...COLORS.slice(1)] }, rail_scrims: { light: 'dark' } } },
    }]);
    expect(names(group('saved').getAllByRole('radio'))).toEqual(['Late dusk', 'Rose garden']);
  });

  it('from Surprise me opens a new theme with its four main colours, says so, and stays as it is', () => {
    const live = renderThemePage(withSaved());
    fireEvent.click(screen.getByTestId('theme-menu-saved-rose'));
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toContain('Edit a copy');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit a copy' }));
    expect(screen.getByTestId('theme-editor-copy')).toHaveTextContent('A new theme with the four main colours of Rose garden.');
    expect(hex('navigation')).toHaveValue(editableColors(readSlackTheme(ROLLED)!, 'light').colors[0]);
    save();
    expect(names(group('saved').getAllByRole('radio'))).toEqual(['Rose garden 2', 'Dusk', 'Rose garden']);
    expect(stored(live).find(theme => theme.id === 'rose')).toEqual(savedThemes(ROSE)[0]);
  });

  it('that another window deleted meanwhile is saved as a new one', () => {
    const live = renderThemePage(withSaved());
    entry('dusk', 'Edit');
    setHex('navigation', '#1B2E6E');
    live.elsewhere({ saved_themes: { dusk: null } });
    save();
    expect(names(group('saved').getAllByRole('radio'))).toEqual(['Dusk', 'Rose garden']);
    expect(stored(live)[0]!.id).not.toBe('dusk');
  });
});

describe('leaving the editor', () => {
  it('Cancel stores nothing and shows the stored theme; changes have a way back', () => {
    const live = renderThemePage(themeConfig({ app_theme: 'harbor' }));
    fireEvent.click(screen.getByTestId('theme-new'));
    fireEvent.click(screen.getByTestId('theme-editor-cancel'));
    expect([editor(), skin(), toasts()]).toEqual([null, 'harbor', []]);
    expect(screen.getByTestId('theme-new')).toHaveFocus();

    fireEvent.click(screen.getByTestId('theme-new'));
    setHex('navigation', '#1B2E6E');
    fireEvent.click(screen.getByTestId('theme-editor-cancel'));
    expect(toasts()).toEqual(['Your changes to the theme weren\'t saved.']);
    fireEvent.click(screen.getByRole('button', { name: 'Back to it' }));
    expect([hex('navigation').getAttribute('value'), skin()]).toEqual(['#1B2E6E', 'custom']);
    expect(live.patches).toEqual([]);
  });

  it('a card picked while it is open is in use, and the changes have a way back', () => {
    const live = renderThemePage(withSaved());
    entry('dusk', 'Edit');
    setHex('navigation', '#1B2E6E');
    fireEvent.click(card('spruce'));
    expect([editor(), skin(), live.patches, toasts()]).toEqual([null, 'spruce', [{ app_theme: 'spruce' }], ['Your changes to the theme weren\'t saved.']]);
  });

  it('another page and back: the window has the stored theme meanwhile, and the editor is as it was', () => {
    const first = renderThemePage(themeConfig());
    fireEvent.click(screen.getByTestId('theme-new'));
    setHex('navigation', '#1B2E6E');
    first.unmount();
    expect(skin()).toBe('default-light');
    renderThemePage(themeConfig());
    expect(hex('navigation')).toHaveValue('#1B2E6E');
    expect(skin()).toBe('custom');
  });

  it('an unsaved theme in use can be edited on, and Cancel leaves it in use', () => {
    renderThemePage(themeConfig({ app_theme: 'custom', custom_theme: CUSTOM }));
    fireEvent.click(screen.getByTestId('theme-edit'));
    expect(hex('navigation')).toHaveValue('#262A6B');
    fireEvent.click(screen.getByTestId('theme-editor-cancel'));
    expect([screen.getByTestId('theme-in-use-name').textContent, toasts()]).toEqual(['Custom theme', []]);
    fireEvent.click(screen.getByTestId('theme-edit'));
    fireEvent.click(card('spruce'));
    expect(toasts()).toEqual(['The theme you were trying out wasn\'t saved.']);
  });
});

describe('the darker sidebar', () => {
  const darker = () => screen.getByTestId('custom-theme-darker');

  it('is for light mode, a dark navigation colour and the gradient; otherwise off with the reason', () => {
    const cases: [Record<string, unknown>, Partial<typeof CUSTOM>, RegExp][] = [
      [{ appearance_mode: 'dark' }, {}, /Light mode only/],
      [{}, { colors: ['#A7E0B5', ...COLORS.slice(1)] }, /navigation colour is dark/],
      [{}, { window_gradient: false }, /window gradient on/],
    ];
    for (const [overrides, theme, reason] of cases) {
      const view = renderThemePage(themeConfig({ app_theme: 'custom', custom_theme: { ...CUSTOM, ...theme }, ...overrides }));
      fireEvent.click(screen.getByTestId('theme-edit'));
      expect(darker()).toHaveAttribute('aria-disabled', 'true');
      expect(screen.getByText(reason)).toBeTruthy();
      fireEvent.click(darker());
      expect(darker()).not.toBeChecked();
      view.unmount();
      openThemeEditor(null);
    }
  });

  it('and a light mode scrim replace each other', () => {
    renderThemePage(themeConfig());
    fireEvent.click(screen.getByTestId('theme-new'));
    const selected = () => within(screen.getByRole('radiogroup', { name: 'Rail scrim' })).getByRole('radio', { checked: true }).textContent;
    fireEvent.click(darker());
    expect([darker().getAttribute('aria-checked'), selected()]).toEqual(['true', 'Dark']);
    fireEvent.click(screen.getByTestId('rail-scrim-light'));
    expect([darker().getAttribute('aria-checked'), selected()]).toEqual(['false', 'Light']);
    fireEvent.click(darker());
    expect(selected()).toBe('Dark');
  });
});

describe('the preview', () => {
  it('follows the gradient, the scrim and a window the system keeps solid', () => {
    const view = renderThemePage(themeConfig());
    fireEvent.click(screen.getByTestId('theme-new'));
    const preview = () => screen.getByTestId('custom-theme-preview').dataset;
    expect([preview().windowGradient, preview().railScrim]).toEqual(['on', 'light']);
    fireEvent.click(screen.getByTestId('rail-scrim-none'));
    fireEvent.click(screen.getByTestId('appearance-window-gradient'));
    expect(preview().windowGradient).toBe('off');
    expect(document.body.dataset.windowGradient).toBe('off');
    expect(screen.getAllByRole('switch', { name: 'Window gradient' })).toHaveLength(1);
    view.unmount();
    openThemeEditor(null);
    configureFrameEnvironment({ ...PLAIN_FRAME, increasedContrast: true });
    renderThemePage(themeConfig());
    fireEvent.click(screen.getByTestId('theme-new'));
    expect(preview().windowGradient).toBe('off');
    expect(screen.getByTestId('appearance-window-gradient')).toHaveAttribute('aria-disabled', 'true');
  });
});
