import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Copy, Dices, Files, Palette, PenLine, Pencil, Trash2, Upload } from 'lucide-react';
import { PLAIN_THEMES } from '@gian/shared';
import type { ContextMenuEntry } from '../../components/ContextMenu.js';
import { toast } from '../../feedback.js';
import { useT } from '../../i18n/index.js';
import {
  appearancePatch, setThemeDraft, windowGradientState, type FrameEnvironment, type ReadAppearance, type SkinMode,
} from '../../theme.js';
import {
  changeTheme, DEFAULT_THEME, editableColors, freeName, savedEntry, savedThemeId, SAVED_THEMES_MAX, saveTheme, shareText, tryTheme,
  type AppTheme, type SavedTheme,
} from '../../theme-engine/app-theme.js';
import { correctSlots, STARTER_CUSTOM_THEME, type SlotColors } from '../../theme-engine/custom.js';
import {
  isVisionAssistive, presetSkinId, readSlackTheme, SLACK_GROUPS, slackCss, slackSurprise, slackThemeColors, type SlackTheme,
} from '../../theme-engine/slack-themes.js';
import { createRng, randomSeed } from '../../theme-engine/surprise.js';
import { isSlackTheme, type WindowTheme } from '../../theme-engine/window-theme.js';
import { Button, Card, Section } from '../../ui/index.js';
import type { SettingsPageProps } from '../registry.js';
import { plainCard, suggestName, themeName, ThemeSwatch } from '../theme-names.js';
import { ThemeCards, type ThemeCard, type ThemeGroup } from './ThemeCards.js';
import { ThemeControls } from './ThemeControls.js';
import { ImportDialog, NameDialog, slotList, ThemeEditor, type ThemeEdit } from './ThemeEditor.js';

/** How long a message with a way back stays. */
const UNDO_MS = 10_000;

/** What the editor has open. It outlives the page, so that looking something
 *  up elsewhere loses nothing. */
let editing: ThemeEdit | null = null;
const watchers = new Set<() => void>();
const watch = (watcher: () => void) => { watchers.add(watcher); return () => { watchers.delete(watcher); }; };
export function openThemeEditor(edit: ThemeEdit | null): void {
  editing = edit;
  watchers.forEach(watcher => watcher());
}

/** Is it somebody's own work or luck that no card brings back? */
const isUnsaved = ({ window, saved }: AppTheme) => !!window && !saved && !(isSlackTheme(window) && window.preset);

/**
 * Settings › Appearance › Theme (v0.8.4): the theme in use with what can be
 * done to it, and every theme there is as one list of cards. A theme covers
 * light and dark mode. A pick is in use at once; Surprise me and Import try a
 * theme out, and only Save keeps it.
 */
export function ThemeSection({ settings, mode, environment, patch, onPicked }: {
  settings: ReadAppearance;
  /** The mode on screen. */
  mode: SkinMode;
  environment: FrameEnvironment;
  patch: SettingsPageProps['patch'];
  onPicked?: (id: string) => void;
}) {
  const t = useT();
  const { theme, saved } = settings;
  const edit = useSyncExternalStore(watch, () => editing);
  const [dialog, setDialog] = useState<'save' | 'import' | 'rename' | null>(null);
  const [renamed, setRenamed] = useState<SavedTheme | null>(null);
  const cards = useRef(new Map<string, HTMLButtonElement>());
  const newButton = useRef<HTMLButtonElement>(null);
  /** The card (or New theme) that gets the focus when what had it is gone. */
  const focusNext = useRef<string | null>(null);
  /** For Undo, which runs later. */
  const latest = useRef(settings);
  latest.current = settings;

  useEffect(() => { setThemeDraft(edit); }, [edit]);
  useEffect(() => () => setThemeDraft(null), []);
  useEffect(() => {
    const next = focusNext.current;
    if (next === null || edit) return;
    focusNext.current = null;
    (cards.current.get(next) ?? newButton.current)?.focus({ preventScroll: true });
  });

  const shown: WindowTheme | null = edit?.theme ?? theme.window;
  const gradient = windowGradientState(shown, settings, environment);
  const name = themeName(t, theme);
  const full = saved.length >= SAVED_THEMES_MAX;
  const surprise = theme.window && isSlackTheme(theme.window) && !theme.window.preset ? theme.window : null;
  const suggested = suggestName(t, edit?.theme ?? theme.window ?? STARTER_CUSTOM_THEME, saved);

  /** Says that there is no room for one more, or does it. */
  const ifRoom = (add: () => void) => {
    if (full) toast({ kind: 'warning', message: t('settings.themes.full').replace('{count}', String(SAVED_THEMES_MAX)) });
    else add();
  };

  const wayBack = (message: string, run: () => void) => toast({
    message: t(message), duration: UNDO_MS, action: { label: t('settings.themes.left.back'), run },
  });
  /** Before another theme takes the place of one that isn't saved, or of open
   *  changes: a way back to them. */
  const leave = () => {
    if (edit?.dirty) wayBack('settings.themes.left.changes', () => openThemeEditor(edit));
    else if (isUnsaved(theme)) wayBack('settings.themes.left.theme', () => patch(appearancePatch(tryTheme(theme.window!, theme.scrims))));
    if (edit) openThemeEditor(null);
  };

  const pick = (id: string) => {
    if (id === theme.id && !edit) return;
    leave();
    if (id === theme.id) return;
    const slack = readSlackTheme(id);
    patch(appearancePatch({
      app_theme: id,
      // Slack turns the gradient off for these. Every theme reads the same
      // switch, so it goes back to the themes' defaults instead of to off.
      ...(slack && isVisionAssistive(slack) && settings.window_gradient ? { window_gradient: null } : {}),
    }));
    onPicked?.(id);
  };

  const roll = () => {
    if (!surprise) leave();
    patch(appearancePatch(tryTheme(slackSurprise(createRng(randomSeed())))));
  };

  const applyImport = (imported: SlotColors | SlackTheme) => {
    setDialog(null);
    const slack = 'skinId' in imported ? imported : null;
    if (slack && !edit) {
      if (slack.preset) pick(slack.skinId);
      else {
        leave();
        patch(appearancePatch(tryTheme(slack)));
      }
      return;
    }
    const { colors, adjusted } = correctSlots(slack ? editableColors(slack, mode).colors : imported as SlotColors, mode);
    if (edit) change({ theme: { ...edit.theme, colors }, scrims: {} });
    else {
      leave();
      patch(appearancePatch(tryTheme({ ...STARTER_CUSTOM_THEME, colors })));
    }
    toast({
      kind: 'success',
      message: adjusted.length === 0 ? t('settings.customTheme.import.done') : t('settings.customTheme.import.adjusted').replace('{slots}', slotList(t, adjusted)),
    });
  };

  const share = async (what: WindowTheme) => {
    const value = shareText(what);
    try {
      await navigator.clipboard.writeText(value);
      toast({ kind: 'success', message: t('settings.customTheme.share.copied').replace('{value}', value) });
    } catch {
      toast({ kind: 'error', message: t('settings.customTheme.share.failed').replace('{value}', value) });
    }
  };

  // ── The editor ──────────────────────────────────────────────────────────

  const change = (next: Partial<ThemeEdit>) => { if (edit) openThemeEditor({ ...edit, ...next, dirty: true }); };
  const open = (next: ThemeEdit) => {
    if (edit?.dirty) wayBack('settings.themes.left.changes', () => openThemeEditor(edit));
    openThemeEditor(next);
  };
  const editTheme = (own: SavedTheme) => {
    if (!isSlackTheme(own.theme)) open({ id: own.id, name: own.name, theme: own.theme, scrims: own.scrims });
    else {
      const copied = own.theme;
      ifRoom(() => open({ id: null, name: freeName(own.name, saved), theme: editableColors(copied, mode), scrims: {}, copyOf: own.name }));
    }
  };
  const closeEditor = (focus: string) => {
    focusNext.current = focus;
    openThemeEditor(null);
  };
  const saveEdit = () => {
    if (!edit) return;
    const own = saved.find(({ id }) => id === edit.id);
    const kept = { name: edit.name?.trim() || own?.name || suggested, theme: edit.theme, scrims: edit.scrims };
    if (own) {
      patch(appearancePatch({ app_theme: savedThemeId(own), saved_themes: { [own.id]: { name: kept.name, ...changeTheme({ ...theme, saved: own }, kept.theme, kept.scrims).saved_themes![own.id] } } }));
      closeEditor(savedThemeId(own));
    } else ifRoom(() => keep(kept));
  };

  // ── Saved themes ────────────────────────────────────────────────────────

  const keep = (what: Pick<SavedTheme, 'name' | 'theme' | 'scrims'>) => {
    const { id, patch: add } = saveTheme(what.name, what.theme, what.scrims);
    patch(appearancePatch({ ...add, app_theme: savedThemeId({ id }) }));
    closeEditor(savedThemeId({ id }));
  };
  const duplicate = (own: SavedTheme) => ifRoom(() => {
    const copy = freeName(own.name, saved);
    patch(appearancePatch(saveTheme(copy, own.theme, own.scrims).patch));
    toast({ kind: 'success', message: t('settings.themes.duplicated').replace('{theme}', copy) });
  });
  const remove = (own: SavedTheme) => {
    const id = savedThemeId(own);
    const inUse = theme.id === id;
    const index = saved.indexOf(own);
    const neighbour = saved[index + 1] ?? saved[index - 1];
    focusNext.current = neighbour ? savedThemeId(neighbour) : DEFAULT_THEME.id;
    patch(appearancePatch({ saved_themes: { [own.id]: null }, ...(inUse ? { app_theme: DEFAULT_THEME.id } : {}) }));
    toast({
      message: t(inUse ? 'settings.themes.deletedInUse' : 'settings.themes.deleted').replace('{theme}', own.name),
      duration: UNDO_MS,
      action: {
        label: t('settings.themes.undo'),
        run: () => patch(appearancePatch({
          saved_themes: { [own.id]: savedEntry(own) },
          ...(inUse && latest.current.theme.id === DEFAULT_THEME.id ? { app_theme: id } : {}),
        })),
      },
    });
  };
  const menu = (own: SavedTheme): ContextMenuEntry[] => [
    { id: 'rename', label: t('settings.themes.rename'), icon: PenLine, onSelect: () => { setRenamed(own); setDialog('rename'); } },
    { id: 'edit', label: t(isSlackTheme(own.theme) ? 'settings.themes.editCopy' : 'settings.themes.edit'), icon: Pencil, onSelect: () => editTheme(own) },
    { id: 'duplicate', label: t('settings.themes.duplicate'), icon: Files, onSelect: () => duplicate(own) },
    { id: 'share', label: t('settings.customTheme.share'), icon: Copy, onSelect: () => void share(own.theme) },
    { kind: 'separator', id: 'end' },
    { id: 'delete', label: t('settings.themes.delete'), icon: Trash2, danger: true, onSelect: () => remove(own) },
  ];

  // ── The list ────────────────────────────────────────────────────────────

  const plain = PLAIN_THEMES.map((pair): ThemeCard => ({ id: pair.id, ...plainCard(t, pair, mode), theme: { plain: pair, window: null } }));
  const groups: ThemeGroup[] = [
    { id: 'default', title: t('settings.themes.group.default'), cards: plain.slice(0, 1) },
    ...(saved.length > 0 ? [{
      id: 'saved', title: t('settings.themes.group.saved'),
      cards: saved.map((own): ThemeCard => ({ id: savedThemeId(own), name: own.name, theme: { plain: DEFAULT_THEME, window: own.theme }, menu: menu(own) })),
    }] : []),
    { id: 'plain', title: t('settings.themes.group.plain'), anchor: 'settings-control-appearance.accent', cards: plain.slice(1) },
    ...SLACK_GROUPS.map(({ id, title, themes }, index): ThemeGroup => ({
      id, title,
      ...(index === 0 ? { lead: t('settings.themes.slack'), anchor: 'settings-control-appearance.slackThemes' } : {}),
      cards: themes.map(preset => {
        const slack = presetSkinId(preset);
        return { id: slack, name: preset.name, theme: { plain: DEFAULT_THEME, window: readSlackTheme(slack) } };
      }),
    })),
  ];

  const controls = (
    <ThemeControls
      theme={shown}
      name={edit || theme.window ? name : t(`skins.${theme.plain[mode]}.name`)}
      mode={mode}
      scrims={(edit ?? theme).scrims}
      gradient={gradient}
      onGradient={next => {
        if (edit) change({ theme: { ...edit.theme, windowGradient: next } });
        else if (theme.window && !isSlackTheme(theme.window)) patch(appearancePatch(changeTheme(theme, { ...theme.window, windowGradient: next }, theme.scrims)));
        else patch(appearancePatch({ window_gradient: next }));
      }}
      onDefaultGradient={() => patch(appearancePatch({ window_gradient: null }))}
      onScrim={next => {
        if (!shown) return;
        const scrims = { ...(edit ?? theme).scrims, [mode]: next };
        // The darker sidebar is the other dark pane of four colours: a pick
        // for light mode replaces it.
        const painted = !isSlackTheme(shown) && shown.darkerSidebar && mode === 'light' ? { ...shown, darkerSidebar: false } : shown;
        if (edit) change({ scrims, theme: painted as ThemeEdit['theme'] });
        else patch(appearancePatch(changeTheme(theme, painted, scrims)));
      }}
    />
  );

  return (
    <Section id="settings-control-appearance.themes" title={t('settings.themes.section')}>
      {edit ? (
        <ThemeEditor
          key={edit.id ?? 'new'}
          edit={edit}
          suggested={suggested}
          mode={mode}
          forcedSolid={gradient.forced}
          controls={controls}
          onChange={change}
          onImport={() => setDialog('import')}
          onShare={() => void share(edit.theme)}
          onSave={saveEdit}
          onCancel={() => {
            if (edit.dirty) wayBack('settings.themes.left.changes', () => openThemeEditor(edit));
            closeEditor(edit.id ? savedThemeId({ id: edit.id }) : '');
          }}
        />
      ) : (
        <Card className="thm-now" id="settings-control-appearance.customTheme" data-testid="theme-in-use">
          <div className="thm-now-head">
            <ThemeSwatch theme={theme} mode={mode} />
            <div className="thm-now-text" role="status">
              <strong data-testid="theme-in-use-name">{name}</strong>
              <span>{t(`settings.themes.state.${isUnsaved(theme) ? surprise ? 'surprise' : 'unsaved' : theme.saved ? 'saved' : 'plain'}`)}</span>
            </div>
            {surprise && (
              <span className="thm-dots" aria-hidden>
                {slackThemeColors(surprise, mode).map((color, index) => <i key={index} style={{ background: slackCss(color) }} />)}
              </span>
            )}
          </div>
          <div className="apr-ct-actions">
            {isUnsaved(theme) && (
              <>
                <Button size="sm" variant="primary" data-testid="theme-save" onClick={() => ifRoom(() => setDialog('save'))}>{t('settings.themes.save')}</Button>
                {!surprise && (
                  <Button size="sm" icon={<Pencil size={14} />} data-testid="theme-edit" onClick={() => open({ id: null, name: null, theme: theme.window as ThemeEdit['theme'], scrims: theme.scrims })}>
                    {t('settings.themes.edit')}
                  </Button>
                )}
                <Button size="sm" icon={<Copy size={14} />} data-testid="theme-share" onClick={() => void share(theme.window!)}>{t('settings.customTheme.share')}</Button>
              </>
            )}
            <Button size="sm" icon={<Dices size={14} />} data-testid="theme-surprise" onClick={roll}>{t('settings.themes.surprise')}</Button>
            <Button ref={newButton} size="sm" icon={<Palette size={14} />} data-testid="theme-new" onClick={() => ifRoom(() => open({ id: null, name: null, theme: STARTER_CUSTOM_THEME, scrims: {} }))}>
              {t('settings.themes.new')}
            </Button>
            <Button size="sm" icon={<Upload size={14} />} data-testid="theme-import" onClick={() => setDialog('import')}>{t('settings.customTheme.import')}</Button>
          </div>
          {controls}
        </Card>
      )}
      <Card className="thm-list" id="settings-control-appearance.lightSkin">
        <ThemeCards groups={groups} value={edit ? '' : theme.id} mode={mode} onPick={pick} cards={cards} />
      </Card>
      <ImportDialog open={dialog === 'import'} onApply={applyImport} onClose={() => setDialog(null)} />
      <NameDialog
        open={dialog === 'save' || dialog === 'rename'}
        title={t(`settings.themes.${dialog === 'rename' ? 'rename' : 'save'}.title`)}
        initial={dialog === 'rename' ? renamed!.name : suggested}
        onSave={next => {
          setDialog(null);
          if (dialog === 'rename') patch(appearancePatch({ saved_themes: { [renamed!.id]: { name: next } } }));
          else if (theme.window) keep({ name: next, theme: theme.window, scrims: theme.scrims });
        }}
        onClose={() => setDialog(null)}
      />
    </Section>
  );
}
