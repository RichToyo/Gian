import { useState } from 'react';
import { Folder, Pin, Plus, X } from 'lucide-react';
import { useT } from '../../i18n/index.js';
import { Button, Card, Row, Section, Segmented, Select } from '../../ui/index.js';
import { updateV08Prefs, useV08Prefs, type StartView } from '../prefs-adapter.js';
import type { SettingsPageProps } from '../registry.js';

/** Locales the app ships. The Language row shows once there are two (Q5). */
const SHIPPED_LOCALES: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'en', label: 'English' },
];

/** Asks the desktop app for one folder; null in a browser or on cancel. */
async function pickFolder(): Promise<string | null> {
  const pick = window.gianDesktop?.files?.pick;
  if (!pick) return null;
  const result = await pick();
  return result?.paths.find(item => item.kind === 'folder')?.path ?? null;
}

function shortPath(path: string): string {
  return path.replace(/^\/Users\/[^/]+/, '~');
}

function baseName(path: string): string {
  return path.replace(/\/+$/, '').split('/').pop() || path;
}

/** A path typed in place where the desktop folder dialog is not available. */
function PathField({ label, initial, onDone }: { label: string; initial: string; onDone: (value: string | null) => void }) {
  const [value, setValue] = useState(initial);
  return (
    <input
      className="set-input mono"
      aria-label={label}
      autoFocus
      value={value}
      placeholder="~/Workspace"
      onChange={event => setValue(event.target.value)}
      onKeyDown={event => {
        if (event.key === 'Enter') onDone(value.trim() || null);
        if (event.key === 'Escape') onDone(null);
      }}
      onBlur={() => onDone(value.trim() || null)}
    />
  );
}

/**
 * Settings › General (v0.8.2, mockups/settings-shell.html `general`):
 * Default Workspace and pinned folders (the start folder for Panel 2's Open
 * File and IM Terminal tabs, and entries in a session's folder switcher),
 * and Open at launch. Every other page is its own sidebar item, so there is
 * no More card; the Language row is hidden while English is the only
 * locale (Q5).
 */
export function GeneralPage({ config }: SettingsPageProps) {
  const t = useT();
  const prefs = useV08Prefs();
  const [editing, setEditing] = useState<'workspace' | 'pin' | null>(null);
  const workspace = prefs.defaultWorkspace ?? config?.workspace_root ?? '';

  const changeWorkspace = async () => {
    const picked = await pickFolder();
    if (picked) updateV08Prefs(p => ({ ...p, defaultWorkspace: picked }));
    else if (!window.gianDesktop?.files?.pick) setEditing('workspace');
  };
  const addPinned = async () => {
    const picked = await pickFolder();
    if (picked) updateV08Prefs(p => ({ ...p, pinnedFolders: p.pinnedFolders.includes(picked) ? p.pinnedFolders : [...p.pinnedFolders, picked] }));
    else if (!window.gianDesktop?.files?.pick) setEditing('pin');
  };

  return (
    <div className="set-stack" data-testid="settings8-general">
      <Section title={t('settings8.general.workspace')}>
        <Card>
          <Row
            label={t('settings8.general.defaultWorkspace')}
            help={t('settings8.general.defaultWorkspace.hint')}
            control={(
              <>
                {editing === 'workspace' ? (
                  <PathField
                    label={t('settings8.general.defaultWorkspace')}
                    initial={workspace}
                    onDone={value => {
                      setEditing(null);
                      if (value) updateV08Prefs(p => ({ ...p, defaultWorkspace: value }));
                    }}
                  />
                ) : (
                  <span className="set-chip mono" data-testid="settings8-default-workspace" title={workspace}>
                    <Folder aria-hidden />{workspace ? shortPath(workspace) : t('settings8.general.notSet')}
                  </span>
                )}
                <Button size="sm" data-testid="settings8-workspace-change" onClick={() => void changeWorkspace()}>
                  {t('settings8.general.change')}
                </Button>
              </>
            )}
          />
          <Row
            label={t('settings8.general.pinned')}
            help={t('settings8.general.pinned.hint')}
            control={(
              <div className="set-chips" data-testid="settings8-pinned">
                {prefs.pinnedFolders.map(folder => (
                  <span key={folder} className="set-chip mono" title={folder}>
                    <Pin aria-hidden />{baseName(folder)}
                    <button
                      type="button"
                      className="set-chip-x"
                      aria-label={`${t('settings8.general.unpin')} ${baseName(folder)}`}
                      onClick={() => updateV08Prefs(p => ({ ...p, pinnedFolders: p.pinnedFolders.filter(item => item !== folder) }))}
                    ><X aria-hidden /></button>
                  </span>
                ))}
                {editing === 'pin' ? (
                  <PathField
                    label={t('settings8.general.pinned')}
                    initial=""
                    onDone={value => {
                      setEditing(null);
                      if (value) updateV08Prefs(p => ({ ...p, pinnedFolders: p.pinnedFolders.includes(value) ? p.pinnedFolders : [...p.pinnedFolders, value] }));
                    }}
                  />
                ) : (
                  <Button size="sm" icon={<Plus />} data-testid="settings8-pin-add" onClick={() => void addPinned()}>
                    {t('settings8.general.add')}
                  </Button>
                )}
              </div>
            )}
          />
        </Card>
      </Section>

      <Section title={t('settings8.general.startup')}>
        <Card>
          <Row
            label={t('settings8.general.openAtLaunch')}
            help={t('settings8.general.openAtLaunch.hint')}
            control={(
              <Segmented<StartView>
                size="sm"
                label={t('settings8.general.openAtLaunch')}
                value={prefs.startView}
                onValueChange={value => updateV08Prefs(p => ({ ...p, startView: value }))}
                testIdPrefix="settings8-start"
                options={[
                  { value: 'im', label: t('settings8.general.start.im') },
                  { value: 'bots', label: t('settings8.general.start.bots') },
                  { value: 'last', label: t('settings8.general.start.last') },
                ]}
              />
            )}
          />
          {SHIPPED_LOCALES.length > 1 && (
            <Row
              label={t('settings8.general.language')}
              help={t('settings8.general.language.hint')}
              control={<Select size="sm" aria-label={t('settings8.general.language')} value="en" options={SHIPPED_LOCALES} disabled />}
            />
          )}
        </Card>
      </Section>
    </div>
  );
}
