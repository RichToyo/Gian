/**
 * What is said once when a theme changed by itself (v0.8.4): one theme covers
 * light and dark mode now, and the gradient skins are gone. The Host keeps
 * `theme_note` until a window closes it, so somebody who wasn't there still
 * reads it, and it goes in every window at once.
 */

import { useEffect, useMemo, useRef } from 'react';
import { PLAIN_THEMES, type SystemConfig } from '@gian/shared';
import { dismissToast, toast } from '../feedback.js';
import { useT } from '../i18n/index.js';
import { appearanceConfig, appearancePatch, readAppearance, resolveMode } from '../theme.js';
import type { ThemeNote } from '../theme-engine/app-theme.js';
import { CUSTOM_SKIN_ID } from '../theme-engine/custom.js';
import { readSlackTheme } from '../theme-engine/slack-themes.js';
import { themeName, type T } from './theme-names.js';

const isPlain = (skin: string) => PLAIN_THEMES.some(({ light, dark }) => light === skin || dark === skin);
/** A gradient skin: its name is its id in words. */
const isGone = (skin: string) => !isPlain(skin) && skin !== CUSTOM_SKIN_ID && !readSlackTheme(skin);

function skinName(t: T, skin: string): string {
  if (isPlain(skin)) return t(`skins.${skin}.name`);
  if (skin === CUSTOM_SKIN_ID) return t('settings.themes.custom.name');
  const slack = readSlackTheme(skin);
  if (slack) return slack.preset?.name ?? t('settings.themes.surprise.name');
  return skin.split('-').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
}

export function themeNoteText(t: T, { light, dark }: ThemeNote, theme: string): string {
  const gone = [...new Set([light, dark])].filter(isGone).map(skin => skinName(t, skin));
  return t(gone.length > 0 ? 'settings.themes.note.gone' : 'settings.themes.note.one')
    .replace('{skins}', gone.join(' and '))
    .replace('{light}', skinName(t, light)).replace('{dark}', skinName(t, dark))
    .replace('{theme}', theme);
}

/** Tells the Host which mode this window shows while two themes wait for one
 *  to decide (readTheme), and shows the note until somebody closes it. */
export function useThemeNote(config: SystemConfig | null, systemDark: boolean, patch: (partial: Partial<SystemConfig>) => void, openAppearance: () => void): void {
  const t = useT();
  const { mode, asked, text } = useMemo(() => {
    const stored = appearanceConfig(config);
    const { appearance_mode, undecided, note, theme } = readAppearance(stored, systemDark);
    return {
      mode: resolveMode(appearance_mode, systemDark),
      // An older Host has no `saved_themes`, and nothing to decide.
      asked: undecided && Array.isArray(stored.saved_themes) ? `${stored.skin_light} ${stored.skin_dark}` : null,
      text: note && !undecided ? themeNoteText(t, note, themeName(t, theme)) : null,
    };
  }, [config, systemDark, t]);
  const run = useRef({ patch, openAppearance });
  run.current = { patch, openAppearance };

  useEffect(() => {
    if (asked) run.current.patch(appearancePatch({ theme_shown: mode }));
  }, [asked]);

  useEffect(() => {
    if (!text) return;
    const close = () => run.current.patch(appearancePatch({ theme_note: null }));
    const id = toast({
      title: t('settings.themes.note.title'),
      message: text,
      duration: 0,
      action: { label: t('settings.themes.note.choose'), run: () => { close(); run.current.openAppearance(); } },
      onClose: close,
    });
    return () => dismissToast(id);
  }, [text]);
}
