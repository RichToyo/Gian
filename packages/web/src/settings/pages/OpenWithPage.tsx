import { ExternalLink, X } from 'lucide-react';
import type { ExternalEditor, OpenFileCategory, SystemConfig } from '@gian/shared';
import { AppIcon } from '../../components/AppIcon.js';
import { DEFAULT_OPEN_TARGET } from '../../components/sheet-model.js';
import { useT } from '../../i18n/index.js';
import { EmptyLine, IconButton, Row, Section, Select } from '../../ui/index.js';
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

/**
 * Settings › Open With (v0.8.2 WS-3b): the apps Gian can hand a file to
 * (`external_editors`) and the default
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
  const editors = config.external_editors ?? NO_EDITORS;
  const setEditors = (next: ExternalEditor[]) => patch({ external_editors: next });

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
        foot={t('settings.openwith.help')}
      >
        {editors.length === 0 && <EmptyLine>{t(apps.length > 0 ? 'settings.editors.empty' : 'settings.editors.emptyNoList')}</EmptyLine>}
        {editors.map(editor => (
          <Row
            key={editor.id}
            className="is-line"
            leading={<AppIcon name={editor.name} />}
            label={editor.name || editor.id}
            control={(
              <IconButton
                size="sm"
                label={t('settings.editors.remove')}
                icon={<X />}
                onClick={() => setEditors(editors.filter(item => item.id !== editor.id))}
              />
            )}
          />
        ))}
        {editors.length > 0 && apps.length === 0 && <EmptyLine>{t('settings.editors.noList')}</EmptyLine>}
        {apps.length > 0 && (
          <Row
            label={t('settings.editors.addApp')}
            control={(
              <Select
                aria-label={t('settings.editors.addApp')}
                value=""
                placeholder={t('settings.editors.addApp.placeholder')}
                options={addable.map(app => ({ value: app, label: app }))}
                // A picked app is stored as an opener that shells out via
                // `open -a "<App>" <path>` (the Host substitutes {path}).
                onValueChange={app => setEditors([...editors, { id: newEditorId(), name: app, command: 'open', args: ['-a', app, '{path}'] }])}
              />
            )}
          />
        )}
      </Section>

      <Section title={t('settings.openwith.defaults')}>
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
              leading={current === '@browser' || current === '@newtab'
                ? <ExternalLink aria-hidden />
                : <AppIcon name={current === '@finder' ? 'Finder' : current} />}
              label={t(labelKey)}
              control={(
                <Select
                  aria-label={t(labelKey)}
                  value={current}
                  onValueChange={app => patch({ open_apps: { ...(config.open_apps ?? {}), [key]: app } })}
                  options={[
                    { value: '@browser', label: t('settings.openapps.browser') },
                    { value: '@newtab', label: t('settings.openapps.newtab') },
                    { value: '@finder', label: t('settings.openapps.finder') },
                    ...appOptions.map(app => ({ value: app, label: app })),
                  ]}
                />
              )}
            />
          );
        })}
      </Section>
    </>
  );
}
