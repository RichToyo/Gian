import { ExternalLink } from 'lucide-react';
import type { MenuEntry } from '../ui/index.js';
import { AppIcon } from './AppIcon.js';
import type { SheetOpenWith } from './sheet-model.js';

/** Well-known local macOS apps prioritized in the Quick Open menu when installed. */
const QUICK_OPEN_APPS = [
  'Visual Studio Code',
  'Visual Studio Code - Insiders',
  'Cursor',
  'Windsurf',
  'Antigravity',
  'Xcode',
  'Zed',
  'Sublime Text',
  'WebStorm',
  'IntelliJ IDEA',
  'PyCharm',
  'GoLand',
  'Nova',
  'BBEdit',
  'Typora',
  'Obsidian',
  'Preview',
  'TextEdit',
];

export function selectQuickOpenApps(
  installedApps: readonly string[] | undefined,
  configuredEditors: ReadonlyArray<{ id: string; name: string }> | undefined,
): string[] {
  if (!installedApps || installedApps.length === 0) return [];
  const configuredNames = new Set(
    (configuredEditors ?? []).map(ed => ed.name.trim().toLowerCase()).filter(Boolean),
  );
  const installedByLower = new Map<string, string>();
  for (const app of installedApps) {
    const trimmed = app.trim();
    if (trimmed) installedByLower.set(trimmed.toLowerCase(), trimmed);
  }
  const picked: string[] = [];
  for (const candidate of QUICK_OPEN_APPS) {
    const lower = candidate.toLowerCase();
    if (configuredNames.has(lower)) continue;
    const actual = installedByLower.get(lower);
    if (actual) picked.push(actual);
  }
  return picked;
}

/** "Open with…" of a file in the panel, a file in a chat and a file that can't
 *  be shown. */
export function openWithEntries(t: (key: string) => string, { withDefault, withApps, editors, installedApps, onOpen, onConfigure, more = [] }: {
  /** Has no Open button beside it. */
  withDefault?: boolean;
  /** Finder is always there; the terminal and the editors need the Host. */
  withApps: boolean;
  editors: ReadonlyArray<{ id: string; name: string }>;
  installedApps: readonly string[] | undefined;
  onOpen: (target: SheetOpenWith) => void;
  onConfigure?: (() => void) | undefined;
  more?: MenuEntry[];
}): MenuEntry[] {
  const app = (id: string, name: string, label: string, target: SheetOpenWith): MenuEntry =>
    ({ id, label, picture: <AppIcon name={name} size={18} />, onSelect: () => onOpen(target) });
  const quick = withApps ? selectQuickOpenApps(installedApps, editors) : [];
  return [
    ...(withDefault ? [{ id: 'open-default', label: t('sheet.openWith.default'), icon: ExternalLink, onSelect: () => onOpen({ kind: 'system', name: 'default' }) }] : []),
    app('open-finder', 'Finder', t('sheet.openWith.finder'), { kind: 'system', name: 'finder' }),
    ...(withApps ? [
      app('open-terminal', 'Terminal', t('sheet.openWith.terminal'), { kind: 'system', name: 'terminal' }),
      { kind: 'separator' as const, id: 'sep-editors' },
      ...editors.map(editor => app(`open-editor-${editor.id}`, editor.name, editor.name || editor.id, { kind: 'editor', id: editor.id })),
    ] : []),
    ...(quick.length > 0 ? [
      { kind: 'separator' as const, id: 'sep-installed' },
      { kind: 'header' as const, id: 'installed', label: t('sheet.openWith.installed') },
      ...quick.map(name => app(`open-app-${name}`, name, name, { kind: 'app', app: name })),
    ] : []),
    { kind: 'separator', id: 'sep-more' },
    ...more,
    { kind: 'separator', id: 'sep-configure' },
    ...(onConfigure ? [{ id: 'open-configure', label: t('sheet.openWith.configure'), onSelect: onConfigure }] : []),
  ];
}
