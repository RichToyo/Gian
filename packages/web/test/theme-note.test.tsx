// v0.8.4 the one-time note about a theme that changed by itself
// (src/settings/theme-note.ts), and how a window settles which of two
// different themes stays.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import { __resetFeedback, getSnapshot } from '../src/feedback.js';
import { EN } from '../src/i18n/en.js';
import { themeNoteText } from '../src/settings/theme-note.js';
import { configureFrameEnvironment } from '../src/theme.js';
import { PLAIN_FRAME, renderThemePage, themeConfig } from './theme-page.js';

const t = (key: string) => EN[key] ?? key;
const notes = () => getSnapshot().toasts.filter(toast => toast.title === 'Your theme has changed');
/** As the Host sends two different themes with no window seen yet. */
const undecided = (overrides: Record<string, unknown> = {}) => themeConfig({
  app_theme: undefined, skin_light: 'harbor', skin_dark: 'mulberry', theme_note: { light: 'harbor', dark: 'mulberry' }, ...overrides,
});

beforeEach(() => {
  configureFrameEnvironment(PLAIN_FRAME);
  __resetFeedback();
});
afterEach(() => configureFrameEnvironment(null));

describe('the words', () => {
  it.each([
    ['nocturne', 'default-light', 'Default', 'The gradient skins are gone, Nocturne too. You have Default now, for light and dark mode.'],
    ['peony-mist', 'nocturne', 'Default', 'The gradient skins are gone, Peony Mist and Nocturne too. You have Default now, for light and dark mode.'],
    ['harbor', 'cinder', 'Harbor / Tidewater', 'The gradient skins are gone, Cinder too. You have Harbor / Tidewater now, for light and dark mode.'],
    ['harbor', 'mulberry', 'Harbor / Tidewater', 'One theme now covers light and dark mode. You had Harbor and Mulberry, and now you have Harbor / Tidewater.'],
    ['slack-jade', 'custom', 'Custom theme', 'One theme now covers light and dark mode. You had Jade and Custom theme, and now you have Custom theme.'],
  ])('%s and %s', (light, dark, theme, text) => {
    expect(themeNoteText(t, { light, dark }, theme)).toBe(text);
  });
});

describe('the note', () => {
  it('stays until it is closed, and closing it closes it in every window', () => {
    const live = renderThemePage(themeConfig({ theme_note: { light: 'kingfisher', dark: 'default-dark' } }), { windows: 2 });
    expect(notes()).toHaveLength(2); // one in each window; the test shows both in one page
    expect(notes()[0]).toMatchObject({ duration: 0, message: 'The gradient skins are gone, Kingfisher too. You have Default now, for light and dark mode.' });
    fireEvent.click(within(document.querySelector<HTMLElement>('.ui-toast-region')!).getAllByRole('button', { name: 'Dismiss' })[0]!);
    expect(live.patches).toEqual([{ theme_note: null }]);
    expect(notes()).toEqual([]);
    live.elsewhere({ density: 'compact' });
    expect(notes()).toEqual([]);
  });

  it('leads to Settings › Appearance, once', () => {
    const live = renderThemePage(themeConfig({ theme_note: { light: 'harbor', dark: 'mulberry' }, app_theme: 'harbor' }));
    fireEvent.click(screen.getByRole('button', { name: 'Choose a theme' }));
    expect([live.opened, live.patches, notes()]).toEqual([['appearance'], [{ theme_note: null }], []]);
  });

  it('is not there without a reason', () => {
    renderThemePage(themeConfig({ app_theme: 'harbor' }));
    expect(notes()).toEqual([]);
  });
});

describe('two different themes', () => {
  it.each([
    ['light', false, 'harbor', 'Harbor / Tidewater'], ['dark', false, 'terracotta', 'Terracotta / Mulberry'],
    ['system', true, 'terracotta', 'Terracotta / Mulberry'], ['system', false, 'harbor', 'Harbor / Tidewater'],
  ])('%s mode (system dark: %s): the window reports it once and has %s', (appearance_mode, systemDark, theme, name) => {
    const live = renderThemePage(undecided({ appearance_mode }), { systemDark });
    expect(live.patches).toEqual([{ theme_shown: document.body.dataset.theme }]);
    expect(live.config).toMatchObject({ app_theme: theme });
    expect(notes()).toHaveLength(1);
    expect(notes()[0]!.message).toBe(`One theme now covers light and dark mode. You had Harbor and Mulberry, and now you have ${name}.`);
  });

  it('of an older Host are left to it: nothing is sent that it doesn\'t know', () => {
    const live = renderThemePage(undecided({ saved_themes: undefined, theme_note: undefined }));
    expect([live.patches, document.body.dataset.skin]).toEqual([[], 'harbor']);
  });
});
