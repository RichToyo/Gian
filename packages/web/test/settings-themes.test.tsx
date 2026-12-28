// v0.8.4 Settings › Appearance › Theme: every theme in one list, one theme
// for light and dark mode, what Surprise me and Import try out, and the
// themes somebody saved. The editor of four colours has a file of its own
// (settings-theme-editor.test.tsx).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MenuProvider } from '../src/ui/index.js';
import { AvatarQuickPopover } from '../src/components/shell/AvatarQuickPopover.js';
import { __resetFeedback, getSnapshot } from '../src/feedback.js';
import { LocaleProvider } from '../src/i18n/index.js';
import { themeCardTarget } from '../src/settings/pages/ThemeCards.js';
import { openThemeEditor } from '../src/settings/pages/ThemeSection.js';
import { configureFrameEnvironment, setThemeDraft, type AppearanceConfig } from '../src/theme.js';
import type { SavedTheme } from '../src/theme-engine/app-theme.js';
import { correctSlots, STARTER_CUSTOM_THEME } from '../src/theme-engine/custom.js';
import { readSlackTheme, SLACK_GROUPS, SLACK_PRESETS, slackSurprise } from '../src/theme-engine/slack-themes.js';
import { configureSurpriseSeeds, createRng } from '../src/theme-engine/surprise.js';
import { card, checked, COLORS, CUSTOM, group, names, PLAIN_FRAME, renderThemePage, savedThemes, themeConfig, themes } from './theme-page.js';
import { tipOf } from './ui.js';

const ROLLED = 'slack-surprise-rose-10-jade-lagoon-tomato';
/** Gray into indigo in light mode: without a scrim the rows would be too faint. */
const NO_NONE = 'slack-surprise-gray-10-indigo-lagoon-tomato';
const DUSK: SavedTheme = { id: 'dusk', name: 'Dusk', theme: STARTER_CUSTOM_THEME, scrims: {}, createdAt: 2 };
const ROSE: SavedTheme = { id: 'rose', name: 'Rose garden', theme: readSlackTheme(ROLLED)!, scrims: { light: 'dark' }, createdAt: 1 };
const withSaved = (overrides: Record<string, unknown> = {}) => themeConfig({ saved_themes: savedThemes(DUSK, ROSE), ...overrides });
const inUse = () => screen.getByTestId('theme-in-use-name').textContent;
const skin = () => document.body.dataset.skin;
const toasts = () => getSnapshot().toasts.map(toast => toast.message);
const toastAction = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
/** Picks an entry of a saved theme's menu, opened with its button. */
const menu = (id: string, entry: string) => {
  fireEvent.click(screen.getByTestId(`theme-menu-saved-${id}`));
  fireEvent.click(screen.getByRole('menuitem', { name: entry }));
};
const typeName = (value: string) => {
  fireEvent.change(screen.getByTestId('theme-name-field'), { target: { value } });
  fireEvent.click(screen.getByTestId('theme-name-apply'));
};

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

describe('the list', () => {
  it('has every theme once, in groups: Default, the user\'s own (newest first), Gian\'s, then Slack\'s as in Slack', () => {
    renderThemePage(withSaved());
    expect(screen.getAllByRole('radiogroup', { name: /theme/i })).toEqual([themes()]);
    expect(within(themes()).getAllByRole('group').map(element => element.querySelector('.thm-group-title')!.textContent))
      .toEqual(['Default', 'Your themes', 'Gian', ...SLACK_GROUPS.map(({ title }) => title)]);
    expect(names(group('default').getAllByRole('radio'))).toEqual(['Default']);
    // As on the card above the list and in the avatar popover; the tooltip has both looks.
    expect(tipOf(card('default'))).toMatch(/^Default Light \/ Default Dark\. \S/);
    expect(tipOf(card('harbor'))).not.toMatch(/Harbor/);
    expect(names(group('saved').getAllByRole('radio'))).toEqual(['Dusk', 'Rose garden']);
    expect(names(group('plain').getAllByRole('radio'))).toEqual(['Porcelain / Basalt', 'Wisteria / Lantern', 'Harbor / Tidewater', 'Spruce / Fernlight', 'Terracotta / Mulberry']);
    expect(names(SLACK_GROUPS.flatMap(({ id }) => group(id).getAllByRole('radio')))).toEqual(SLACK_PRESETS.map(({ name }) => name));
    expect(within(themes()).getAllByRole('radio')).toHaveLength(1 + 2 + 5 + 28);
  });

  it('has no group for the user\'s own themes while there are none', () => {
    renderThemePage(themeConfig());
    expect(screen.queryByTestId('theme-group-saved')).toBeNull();
  });

  it('a card shows the look of the mode on screen', () => {
    const { elsewhere } = renderThemePage(themeConfig());
    const look = (id: string) => (card(id).querySelector('.thm-swatch') as HTMLElement).dataset.skinScope;
    expect(['default', 'harbor'].map(look)).toEqual(['default-light', 'harbor']);
    expect(card('harbor')).toHaveAccessibleDescription(/harbour-navy sidebar/);
    elsewhere({ appearance_mode: 'dark' });
    expect(['default', 'harbor'].map(look)).toEqual(['default-dark', 'tidewater']);
    expect(card('harbor')).toHaveAccessibleDescription(/midnight sidebar/);
  });

  it('a pick is one theme for both modes: the mode stays, and the other mode shows it too', () => {
    const live = renderThemePage(themeConfig());
    fireEvent.click(card('harbor'));
    expect(live.patches).toEqual([{ app_theme: 'harbor' }]);
    expect([checked(), inUse(), skin(), document.body.dataset.theme]).toEqual([['Harbor / Tidewater'], 'Harbor / Tidewater', 'harbor', 'light']);
    fireEvent.click(screen.getByTestId('appearance-mode-dark'));
    expect([checked(), skin(), document.body.dataset.theme]).toEqual([['Harbor / Tidewater'], 'tidewater', 'dark']);
    // Picking it again saves nothing.
    fireEvent.click(card('harbor'));
    expect(live.patches).toHaveLength(2);
    fireEvent.click(card('slack-jade'));
    expect([live.patches.at(-1), inUse(), skin()]).toEqual([{ app_theme: 'slack-jade' }, 'Jade', 'slack-jade']);
  });

  it('is one group for the keyboard: one tab stop, arrows across the groups, a column kept over short rows', () => {
    const live = renderThemePage(withSaved({ app_theme: 'saved-dusk' }));
    expect(within(themes()).getAllByRole('radio').filter(radio => radio.tabIndex === 0)).toEqual([card('saved-dusk')]);
    fireEvent.keyDown(card('saved-rose'), { key: 'ArrowRight' });
    expect(card('porcelain')).toHaveFocus();
    expect(live.patches).toEqual([{ app_theme: 'porcelain' }]);

    const ids = [['default'], ['s1', 's2', 's3', 's4'], ['p1', 'p2', 'p3', 'p4', 'p5']];
    const go = (from: string, key: string, columns = 3) => themeCardTarget(ids, from, key, columns);
    expect([go('default', 'ArrowDown'), go('s3', 'ArrowDown'), go('s4', 'ArrowDown'), go('p2', 'ArrowUp')]).toEqual(['s1', 's4', 'p1', 's4']);
    expect([go('s2', 'ArrowDown', 2), go('default', 'ArrowUp'), go('p5', 'ArrowDown')]).toEqual(['s4', 'default', 'p5']);
    expect([go('p5', 'Home'), go('default', 'End'), go('default', 'ArrowLeft'), go('p5', 'ArrowRight'), go('s1', 'a')]).toEqual(['default', 'p5', 'default', 'p5', null]);
  });

  it.each([['3', 'saved-dusk', 'spruce'], ['2', 'porcelain', 'harbor'], ['1', 'porcelain', 'wisteria']])('down follows the %s cards a row that are drawn', (columns, start, below) => {
    renderThemePage(withSaved({ app_theme: 'saved-dusk' }));
    for (const grid of themes().querySelectorAll<HTMLElement>('.thm-grid')) grid.style.gridTemplateColumns = Array(Number(columns)).fill('74px').join(' ');
    fireEvent.keyDown(card(start), { key: 'ArrowDown' });
    if (columns === '3') fireEvent.keyDown(card('porcelain'), { key: 'ArrowDown' });
    expect(card(below)).toHaveFocus();
  });

  it('a vision-assistive theme puts a stored gradient "on" back to the default, so its window is solid as in Slack', () => {
    const live = renderThemePage(themeConfig({ window_gradient: true }));
    fireEvent.click(card('slack-tritanopia'));
    expect(live.patches).toEqual([{ app_theme: 'slack-tritanopia', window_gradient: null }]);
    expect(document.body.dataset.windowGradient).toBe('off');
    fireEvent.click(card('slack-protanopia-and-deuteranopia'));
    expect(live.patches.at(-1)).toEqual({ app_theme: 'slack-protanopia-and-deuteranopia' });
  });
});

describe('Surprise me', () => {
  it('tries a new combination out: nothing is saved, no card is checked, a saved theme stays as it was', () => {
    configureSurpriseSeeds((() => { const seeds = [11, 12]; return () => seeds.shift()!; })());
    const live = renderThemePage(withSaved({ app_theme: 'saved-rose', window_gradient: false }));
    fireEvent.click(screen.getByTestId('theme-surprise'));
    expect(live.patches).toEqual([{ app_theme: slackSurprise(createRng(11)).skinId, rail_scrims: null }]);
    expect([checked(), inUse(), skin(), document.body.dataset.windowGradient]).toEqual([[], 'Surprise theme', slackSurprise(createRng(11)).skinId, 'off']);
    expect(screen.getByTestId('theme-in-use')).toHaveTextContent('You are trying this theme out. Save it to keep it, or roll again for another.');
    // The keyboard still finds the list.
    expect(within(themes()).getAllByRole('radio').filter(radio => radio.tabIndex === 0)).toHaveLength(1);
    fireEvent.click(screen.getByTestId('theme-surprise'));
    expect(skin()).toBe(slackSurprise(createRng(12)).skinId);
    expect((live.config as { saved_themes?: unknown }).saved_themes).toEqual(savedThemes(DUSK, ROSE));
    expect(toasts()).toEqual([]);
  });

  it('Save keeps the result under a name made of its colours, which can be changed', () => {
    configureSurpriseSeeds(() => 11);
    const live = renderThemePage(withSaved());
    expect(screen.queryByTestId('theme-save')).toBeNull();
    fireEvent.click(screen.getByTestId('theme-surprise'));
    const rolled = skin();
    fireEvent.click(screen.getByTestId('theme-save'));
    const field = screen.getByTestId('theme-name-field') as HTMLInputElement;
    expect(field.value).toMatch(/^[A-Z][a-z]+( and [A-Z][a-z]+)?$/);
    expect(field.value).not.toMatch(/slack/i);
    typeName('  ');
    expect(screen.getByTestId('theme-name-error')).toHaveTextContent('Give the theme a name.');
    typeName(' Morning ');
    expect(names(group('saved').getAllByRole('radio'))).toEqual(['Morning', 'Dusk', 'Rose garden']);
    expect([checked(), inUse(), skin()]).toEqual([['Morning'], 'Morning', rolled]);
    expect(within(themes()).getByRole('radio', { checked: true })).toHaveFocus();
    expect(screen.queryByTestId('theme-save')).toBeNull();
    // The next roll is a new theme: the saved one stays.
    fireEvent.click(screen.getByTestId('theme-surprise'));
    expect(names(group('saved').getAllByRole('radio'))).toEqual(['Morning', 'Dusk', 'Rose garden']);
    expect(live.patches.at(-1)).not.toHaveProperty('saved_themes');
  });

  it('a pick that takes the place of an unsaved result offers the way back', () => {
    const live = renderThemePage(themeConfig({ app_theme: ROLLED, rail_scrims: { [ROLLED]: { light: 'none' } } }));
    fireEvent.click(card('harbor'));
    expect(toasts()).toEqual(['The theme you were trying out wasn\'t saved.']);
    toastAction('Back to it');
    expect(live.patches.at(-1)).toEqual({ app_theme: ROLLED, rail_scrims: { [ROLLED]: { light: 'none' } } });
    expect([skin(), document.body.dataset.railScrim]).toEqual([ROLLED, 'none']);
  });
});

describe('Import and Share', () => {
  const paste = (value: string) => {
    fireEvent.click(screen.getByTestId('theme-import'));
    fireEvent.change(screen.getByTestId('theme-import-field'), { target: { value } });
    fireEvent.click(screen.getByTestId('theme-import-apply'));
  };

  it('says what is wrong with a wrong count and a bad value, and saves nothing', () => {
    const live = renderThemePage(themeConfig());
    paste('#112233, #445566, #778899');
    expect(screen.getByTestId('theme-import-error')).toHaveTextContent('Found 3 values. Paste 4, 8 or 10 comma-separated hex colours.');
    fireEvent.change(screen.getByTestId('theme-import-field'), { target: { value: '#112233, nope, #778899, #AABBCC' } });
    expect(screen.queryByTestId('theme-import-error')).toBeNull();
    fireEvent.keyDown(screen.getByTestId('theme-import-field'), { key: 'Enter' });
    expect(screen.getByTestId('theme-import-error')).toHaveTextContent('Value 2 ("nope") is not a hex colour');
    expect(live.patches).toEqual([]);
  });

  it('tries the colours out, corrected for the mode on screen, next to the saved themes', () => {
    const live = renderThemePage(withSaved({ app_theme: 'saved-dusk' }));
    paste('#1B2E6E, #E07A1F, #9DBF2A, #C2185B, #000000, #FFFFFF, #00FFFF, #FF6600');
    const { colors } = correctSlots(['#1B2E6E', '#9DBF2A', '#00FFFF', '#FF6600'], 'light');
    expect(live.patches).toEqual([{ app_theme: 'custom', custom_theme: { ...CUSTOM, colors: [...colors] }, rail_scrims: null }]);
    expect([inUse(), checked()]).toEqual(['Custom theme', []]);
    expect(names(group('saved').getAllByRole('radio'))).toEqual(['Dusk', 'Rose garden']);
    expect(toasts()[0]).toMatch(/^Theme imported\. Adjusted for contrast: /);
    expect(screen.queryByTestId('theme-import-dialog')).toBeNull();
  });

  it('takes back what Share copied of a surprise theme, and picks one of Slack\'s own', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderThemePage(withSaved());
    menu('rose', 'Share');
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(ROLLED));
    menu('dusk', 'Share');
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(COLORS.join(',')));
    paste(` ${ROLLED} `);
    expect(skin()).toBe(ROLLED);
    paste('slack-jade');
    expect(checked()).toEqual(['Jade']);
  });

  it('says so, with the text, when the clipboard is closed', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockRejectedValue(new Error('no')) }, configurable: true });
    renderThemePage(themeConfig({ app_theme: ROLLED }));
    fireEvent.click(screen.getByTestId('theme-share'));
    await waitFor(() => expect(toasts()).toEqual([`Could not copy. The theme: ${ROLLED}`]));
  });
});

describe('saved themes', () => {
  it('only the user\'s own have a menu: its button, a right-click, Shift+F10 or the menu key', () => {
    renderThemePage(withSaved());
    expect(within(themes()).getAllByRole('button').map(button => button.getAttribute('aria-label'))).toEqual(['More for Dusk', 'More for Rose garden']);
    const entries = () => screen.getAllByRole('menuitem').map(item => item.textContent);
    const all = ['Rename', 'Edit', 'Duplicate', 'Share', 'Delete'];
    fireEvent.click(screen.getByTestId('theme-menu-saved-dusk'));
    expect(entries()).toEqual(all);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    for (const open of [() => fireEvent.contextMenu(card('saved-dusk')), () => fireEvent.keyDown(card('saved-dusk'), { key: 'F10', shiftKey: true }), () => fireEvent.keyDown(card('saved-dusk'), { key: 'ContextMenu' })]) {
      open();
      expect(entries()).toEqual(all);
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    }
  });

  it('Rename changes the name alone, in use or not', () => {
    const live = renderThemePage(withSaved({ app_theme: 'saved-dusk' }));
    menu('dusk', 'Rename');
    expect(screen.getByTestId('theme-name-field')).toHaveValue('Dusk');
    typeName('Evening');
    expect(live.patches).toEqual([{ saved_themes: { dusk: { name: 'Evening' } } }]);
    expect([inUse(), checked()]).toEqual(['Evening', ['Evening']]);
  });

  it('Duplicate adds a copy with its colours and scrims; the theme in use stays', () => {
    const live = renderThemePage(withSaved());
    menu('rose', 'Duplicate');
    expect(names(group('saved').getAllByRole('radio'))).toEqual(['Rose garden 2', 'Dusk', 'Rose garden']);
    const { saved_themes } = live.config as unknown as { saved_themes: Record<string, unknown>[] };
    expect(saved_themes[0]).toMatchObject({ kind: 'slack', value: ROLLED, rail_scrims: { light: 'dark' } });
    expect(inUse()).toBe('Default');
  });

  it('Delete has an Undo that brings back the same theme in the same place', () => {
    const live = renderThemePage(withSaved());
    const before = (live.config as unknown as { saved_themes: unknown }).saved_themes;
    menu('dusk', 'Delete');
    expect(names(group('saved').getAllByRole('radio'))).toEqual(['Rose garden']);
    expect(card('saved-rose')).toHaveFocus();
    expect(toasts()).toEqual(['Deleted Dusk.']);
    toastAction('Undo');
    expect((live.config as unknown as { saved_themes: unknown }).saved_themes).toEqual(before);
    expect(inUse()).toBe('Default');
  });

  it('deleting the one in use goes to Default and says so; Undo uses it again, but never over a newer pick', () => {
    const live = renderThemePage(withSaved({ app_theme: 'saved-dusk' }));
    menu('dusk', 'Delete');
    expect(live.patches).toEqual([{ saved_themes: { dusk: null }, app_theme: 'default' }]);
    expect([inUse(), skin(), toasts()]).toEqual(['Default', 'default-light', ['Deleted Dusk. You have the Default theme now.']]);
    toastAction('Undo');
    expect([inUse(), skin()]).toEqual(['Dusk', 'custom']);
    menu('dusk', 'Delete');
    fireEvent.click(card('harbor'));
    toastAction('Undo');
    expect([inUse(), names(group('saved').getAllByRole('radio'))]).toEqual(['Harbor / Tidewater', ['Dusk', 'Rose garden']]);
  });

  it('the gradient and the scrim of the one in use are saved with it, per mode', () => {
    const live = renderThemePage(withSaved({ app_theme: 'saved-dusk' }));
    expect(screen.getAllByRole('switch', { name: 'Window gradient' })).toHaveLength(1);
    fireEvent.click(screen.getByTestId('appearance-window-gradient'));
    expect(live.patches.at(-1)).toEqual({ saved_themes: { dusk: { value: { ...CUSTOM, window_gradient: false }, rail_scrims: null } } });
    fireEvent.click(screen.getByTestId('rail-scrim-dark'));
    expect(document.body.dataset.railScrim).toBe('dark');
    fireEvent.click(screen.getByTestId('appearance-mode-dark'));
    fireEvent.click(screen.getByTestId('rail-scrim-light'));
    expect(live.patches.at(-1)).toEqual({ saved_themes: { dusk: { value: { ...CUSTOM, window_gradient: false }, rail_scrims: { light: 'dark', dark: 'light' } } } });
    expect(live.patches.some(patch => 'rail_scrims' in patch || 'custom_theme' in patch)).toBe(false);
    // Another theme and back: it is as it was left.
    fireEvent.click(card('harbor'));
    fireEvent.click(card('saved-dusk'));
    expect([document.body.dataset.railScrim, document.body.dataset.windowGradient]).toEqual(['light', 'off']);
    expect(toasts()).toEqual([]);
  });

  it('50 is the limit, and says so before anything is typed', () => {
    const many = Array.from({ length: 50 }, (_, index): SavedTheme => ({ ...DUSK, id: `t${index}`, name: `T${index}`, createdAt: index }));
    const live = renderThemePage(themeConfig({ app_theme: ROLLED, saved_themes: savedThemes(...many) }));
    const full = 'You can keep up to 50 themes. Delete one to save another.';
    fireEvent.click(screen.getByTestId('theme-save'));
    fireEvent.click(screen.getByTestId('theme-new'));
    menu('t0', 'Duplicate');
    expect(toasts()).toEqual([full, full, full]);
    expect(screen.queryByTestId('theme-name-dialog')).toBeNull();
    expect(screen.queryByTestId('theme-editor')).toBeNull();
    expect(live.patches).toEqual([]);
  });

  it('what another window saves, renames, picks or deletes shows here at once', () => {
    const { elsewhere } = renderThemePage(withSaved({ app_theme: 'saved-dusk' }));
    elsewhere({ saved_themes: { dusk: { name: 'Night' }, rose: null } });
    expect([inUse(), names(group('saved').getAllByRole('radio'))]).toEqual(['Night', ['Night']]);
    elsewhere({ saved_themes: { dusk: null }, app_theme: 'default' });
    expect([inUse(), skin(), screen.queryByTestId('theme-group-saved')]).toEqual(['Default', 'default-light', null]);
  });
});

describe('the rail scrim', () => {
  const scrim = () => screen.getByRole('radiogroup', { name: 'Rail scrim' });
  const selected = () => within(scrim()).getAllByRole('radio', { checked: true }).map(radio => radio.textContent);

  it('is there for a surprise theme and for four colours, and not for a plain one or one of Slack\'s own', () => {
    for (const app_theme of ['default', 'harbor', 'slack-aubergine']) {
      const view = renderThemePage(themeConfig({ app_theme }));
      expect(screen.queryByRole('radiogroup', { name: 'Rail scrim' })).toBeNull();
      expect(screen.getAllByRole('switch', { name: 'Window gradient' })).toHaveLength(1);
      view.unmount();
    }
    renderThemePage(themeConfig({ app_theme: ROLLED }));
    expect(selected()).toEqual(['Light']);
  });

  it('of an unsaved theme is stored next to it, and Save takes it along', () => {
    const live = renderThemePage(themeConfig({ app_theme: ROLLED }));
    fireEvent.click(screen.getByTestId('rail-scrim-dark'));
    expect(live.patches).toEqual([{ app_theme: ROLLED, rail_scrims: { [ROLLED]: { light: 'dark' } } }]);
    fireEvent.click(screen.getByTestId('theme-save'));
    fireEvent.click(screen.getByTestId('theme-name-apply'));
    const [entry] = (live.config as unknown as { saved_themes: { rail_scrims?: unknown }[] }).saved_themes;
    expect(entry!.rail_scrims).toEqual({ light: 'dark' });
    expect(document.body.dataset.railScrim).toBe('dark');
  });

  it('works with the keyboard: one tab stop, arrows, Home and End, and the choice is announced', () => {
    renderThemePage(themeConfig({ app_theme: ROLLED }));
    expect(scrim()).toHaveAccessibleDescription('A frosted overlay behind the sidebar text. Saved with this theme for light mode.');
    const segment = (name: string) => screen.getByTestId(`rail-scrim-${name}`);
    segment('light').focus();
    fireEvent.keyDown(segment('light'), { key: 'ArrowRight' });
    expect(segment('dark')).toHaveFocus();
    fireEvent.keyDown(segment('dark'), { key: 'Home' });
    expect([selected(), document.body.dataset.railScrim]).toEqual([['None'], 'none']);
    fireEvent.keyDown(segment('none'), { key: 'End' });
    expect(within(scrim()).getAllByRole('radio').filter(radio => radio.tabIndex === 0)).toEqual([segment('dark')]);
  });

  it('that cannot be readable is off with the reason, and a stored one falls back', () => {
    renderThemePage(themeConfig({ app_theme: NO_NONE, rail_scrims: { [NO_NONE]: { light: 'none' } } }));
    expect(screen.getByTestId('rail-scrim-none')).toBeDisabled();
    expect(scrim()).toHaveAccessibleDescription(/None would make the sidebar text too faint with these colours\./);
    expect([selected(), document.body.dataset.railScrim]).toEqual([['Light'], 'light']);
  });

  it('and the gradient are off with a reason in a window the system keeps solid, and the pick stays', () => {
    for (const environment of [{ ...PLAIN_FRAME, reducedTransparency: true }, { ...PLAIN_FRAME, increasedContrast: true }]) {
      configureFrameEnvironment(environment);
      const live = renderThemePage(withSaved({ app_theme: 'saved-rose' }));
      expect(scrim()).toHaveAttribute('aria-disabled', 'true');
      expect(scrim()).toHaveAccessibleDescription(/Not used while the window is solid: Reduce transparency or Increase contrast is on/);
      expect(selected()).toEqual(['Dark']);
      expect(screen.getByTestId('appearance-window-gradient')).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(screen.getByTestId('rail-scrim-light'));
      fireEvent.click(screen.getByTestId('appearance-window-gradient'));
      expect(live.patches).toEqual([]);
      expect(document.body.dataset.railScrim).toBeUndefined();
      live.unmount();
    }
  });
});

describe('the window gradient', () => {
  it('is app-wide for plain and Slack themes, with a way back to the theme\'s default', () => {
    const live = renderThemePage(themeConfig());
    const toggle = () => screen.getByTestId('appearance-window-gradient');
    expect(toggle()).not.toBeChecked();
    expect(screen.queryByTestId('appearance-gradient-default')).toBeNull();
    fireEvent.click(toggle());
    expect(live.patches).toEqual([{ window_gradient: true }]);
    expect(toggle()).toHaveAccessibleDescription(/A soft gradient from the colours of Default Light/);
    expect(document.body.dataset.windowGradient).toBe('on');
    fireEvent.click(screen.getByTestId('appearance-gradient-default'));
    expect(live.patches.at(-1)).toEqual({ window_gradient: null });
    fireEvent.click(card('slack-slackr'));
    expect(toggle()).toBeChecked();
    fireEvent.click(toggle());
    expect(document.body.style.getPropertyValue('--wg-image')).toBe('none');
  });
});

describe('the avatar popover', () => {
  it.each([
    ['default', 'Default'], ['harbor', 'Harbor / Tidewater'], ['slack-slackr', 'Slackr'], [ROLLED, 'Surprise theme'], ['saved-rose', 'Rose garden'],
  ])('names %s', (app_theme, name) => {
    render(
      <LocaleProvider locale="en"><MenuProvider>
        <AvatarQuickPopover onOpenProfile={vi.fn()} onOpenAppearance={vi.fn()} appearance={{ config: withSaved({ app_theme }) as AppearanceConfig, onPatch: vi.fn() }} />
      </MenuProvider></LocaleProvider>,
    );
    fireEvent.click(screen.getByTestId('topbar-avatar'));
    expect(screen.getByTestId('avatar-skin').querySelector('.ui-menu-label')).toHaveTextContent(name);
  });
});
