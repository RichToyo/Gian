import { useEffect, useRef, useState } from 'react';
import { ExternalLink, X } from 'lucide-react';
import type { ExternalEditor, OpenFileCategory, SystemConfig } from '@gian/shared';
import { AppIcon } from '../../components/AppIcon.js';
import { DEFAULT_OPEN_TARGET } from '../../components/sheet-model.js';
import { useT } from '../../i18n/index.js';
import { Card, IconButton, Row, Section, Select } from '../../ui/index.js';
import { useSettingsAppData } from '../host.js';
import type { SettingsPageProps } from '../registry.js';
import { SettingsPageBody } from './page-kit.js';

const OPEN_CATEGORIES: Array<{ key: OpenFileCategory; labelKey: string }> = [
  { key: 'code', labelKey: 'settings.openapps.code' },
  { key: 'web', labelKey: 'settings.openapps.web' },
  { key: 'images', labelKey: 'settings.openapps.images' },
  { key: 'pdf', labelKey: 'settings.openapps.pdf' },
  { key: 'other', labelKey: 'settings.openapps.other' },
];

const NO_EDITORS: ExternalEditor[] = [];

function newEditorId(): string {
  return (globalThis.crypto?.randomUUID?.() ?? `ed-${Date.now()}-${Math.random().toString(16).slice(2)}`);
}

function editorsEqual(a: ExternalEditor[], b: ExternalEditor[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!, y = b[i]!;
    if (x.id !== y.id || x.name !== y.name || x.command !== y.command) return false;
    if (x.args.length !== y.args.length) return false;
    for (let j = 0; j < x.args.length; j++) {
      if (x.args[j] !== y.args[j]) return false;
    }
  }
  return true;
}

/**
 * Settings › Open With (v0.8.2 WS-3b): the apps Gian can hand a file to
 * (`external_editors`, saved 500 ms after the last change) and the default
 * opener per kind of file (`open_apps`). Was General › More › Open with.
 */
export function OpenWithPage({ config, patch }: SettingsPageProps) {
  return (
    <SettingsPageBody testId="settings8-openwith" sections={['openwith']} config={config}>
      {loaded => <OpenWithBody config={loaded} patch={patch} />}
    </SettingsPageBody>
  );
}

function OpenWithBody({ config, patch }: { config: SystemConfig; patch: SettingsPageProps['patch'] }) {
  const t = useT();
  const { apps } = useSettingsAppData();
  const saved = config.external_editors ?? NO_EDITORS;
  const [editors, setEditors] = useState<ExternalEditor[]>(saved);
  // The App hands a new `patch` on every render; the debounce must not
  // restart for that, only for a new list.
  const patchRef = useRef(patch);
  patchRef.current = patch;

  // Follow a config replaced from outside (first load, a settings.save
  // rollback restoring the canonical list).
  useEffect(() => { setEditors(saved); }, [saved]);

  // Debounced save: the final list goes out 500 ms after the last change.
  // Nothing is sent while the local list equals the config (first render,
  // and right after the dispatch, when the optimistic overlay matches).
  useEffect(() => {
    if (editorsEqual(editors, saved)) return;
    const handle = setTimeout(() => patchRef.current({ external_editors: editors }), 500);
    return () => clearTimeout(handle);
  }, [editors, saved]);

  // "Default app" picks from the curated list above plus Gian Browser and
  // the fixed system targets, never from the whole scanned app catalog.
  const editorAppNames = [...new Set(editors.map(editor => editor.name.trim()).filter(Boolean))];
  const addable = apps.filter(app => !editors.some(editor => editor.name === app));

  return (
    <>
      <Section
        title={t('settings.openwith.applications')}
        id="settings-section-openwith"
        data-settings-section="openwith"
      >
        <Card className="set-openwith-apps">
          {editors.length === 0 && <Row className="set-empty-row" label={t('settings.editors.empty')} />}
          {editors.map(editor => (
            <Row
              key={editor.id}
              className="ee-app-row"
              leading={<AppIcon name={editor.name} />}
              label={<span className="ee-app-name">{editor.name || editor.id}</span>}
              control={(
                <IconButton
                  size="sm"
                  className="ee-remove"
                  label={t('settings.editors.remove')}
                  icon={<X size={14} />}
                  onClick={() => setEditors(editors.filter(item => item.id !== editor.id))}
                />
              )}
            />
          ))}
          {apps.length > 0 && (
            <Row
              className="ee-add-app"
              label={t('settings.editors.addApp')}
              control={(
                <Select
                  size="sm"
                  aria-label={t('settings.editors.addApp')}
                  value=""
                  onChange={event => {
                    const app = event.target.value;
                    if (!app) return;
                    // A picked app is stored as an opener that shells out via
                    // `open -a "<App>" <path>` (the Host substitutes {path}).
                    setEditors([...editors, { id: newEditorId(), name: app, command: 'open', args: ['-a', app, '{path}'] }]);
                    event.target.value = '';
                  }}
                >
                  <option value="">{t('settings.editors.addApp.placeholder')}</option>
                  {addable.map(app => <option key={app} value={app}>{app}</option>)}
                </Select>
              )}
            />
          )}
        </Card>
        <p className="set-foot">{t('settings.openwith.help')}</p>
      </Section>

      <Section title={t('settings.openwith.defaults')}>
        <Card>
          {OPEN_CATEGORIES.map(({ key, labelKey }) => {
            const current = config.open_apps?.[key] || DEFAULT_OPEN_TARGET[key];
            // Keep the current value selectable even when it is not in the
            // curated list (a built-in default such as TextEdit, or an app
            // since removed from the list).
            const appOptions = current.startsWith('@') || editorAppNames.includes(current)
              ? editorAppNames
              : [current, ...editorAppNames];
            return (
              <Row
                key={key}
                className="open-cat-row"
                label={t(labelKey)}
                control={(
                  <span className="set-open-pick">
                    {current === '@browser' || current === '@newtab'
                      ? <span className="app-icon app-icon-newtab" aria-hidden><ExternalLink size={14} /></span>
                      : <AppIcon name={current === '@finder' ? 'Finder' : current} />}
                    <Select
                      size="sm"
                      aria-label={t(labelKey)}
                      value={current}
                      onChange={event => patch({ open_apps: { ...(config.open_apps ?? {}), [key]: event.target.value } })}
                    >
                      <option value="@browser">{t('settings.openapps.browser')}</option>
                      <option value="@newtab">{t('settings.openapps.newtab')}</option>
                      <option value="@finder">{t('settings.openapps.finder')}</option>
                      {appOptions.map(app => <option key={app} value={app}>{app}</option>)}
                    </Select>
                  </span>
                )}
              />
            );
          })}
        </Card>
      </Section>
    </>
  );
}
