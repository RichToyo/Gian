import { useState } from 'react';
import { ChevronRight, Folder, Pin, Plus, X } from 'lucide-react';
import type { SystemConfig } from '@gian/shared';
import type { NavKey } from '../../components/SettingsBody.js';
import { useT } from '../../i18n/index.js';
import { generalMorePages } from '../registry.js';
import { updateV08Prefs, useV08Prefs, type StartView } from '../prefs-adapter.js';
import { openWhereThingsMoved } from '../../onboarding/where-things-moved.js';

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
      className="input8 mono"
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
 * Settings › General (M10, mock 7): Default Workspace and pinned folders
 * (Rev 3: the start folder for Panel 2's Open File and IM Terminal tabs,
 * and entries in a session's File › folder switcher), start-up and
 * language. The 0.7.7 pages without a 0.8 section of their own (Workbench,
 * Browser & Terminal, Open with, Shortcuts, Notifications & Updates,
 * Account, Archive) stay reachable under **More**.
 */
export function GeneralPage({ config, onOpenLegacy }: {
  config: SystemConfig | null;
  onOpenLegacy: (key: NavKey) => void;
}) {
  const t = useT();
  const prefs = useV08Prefs();
  const [editing, setEditing] = useState<'workspace' | 'pin' | null>(null);
  const workspace = prefs.defaultWorkspace ?? config?.workspace_root ?? '';
  const more = generalMorePages();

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
    <div className="set8-stack" data-testid="settings8-general">
      <section className="card8" aria-labelledby="set8-ws">
        <h3 className="cap8" id="set8-ws">{t('settings8.general.workspace')}</h3>
        <div className="row8">
          <div className="row8-text">
            <strong>{t('settings8.general.defaultWorkspace')}</strong>
            <span>{t('settings8.general.defaultWorkspace.hint')}</span>
          </div>
          <div className="row8-ctl">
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
              <span className="chip8 mono" data-testid="settings8-default-workspace" title={workspace}>
                <Folder aria-hidden />{workspace ? shortPath(workspace) : t('settings8.general.notSet')}
              </span>
            )}
            <button type="button" className="btn8" data-testid="settings8-workspace-change" onClick={() => void changeWorkspace()}>
              {t('settings8.general.change')}
            </button>
          </div>
        </div>
        <div className="row8 inset8">
          <div className="row8-text">
            <strong>{t('settings8.general.pinned')}</strong>
            <span>{t('settings8.general.pinned.hint')}</span>
          </div>
          <div className="row8-ctl wrap8" data-testid="settings8-pinned">
            {prefs.pinnedFolders.map(folder => (
              <span key={folder} className="chip8 mono" title={folder}>
                <Pin aria-hidden />{baseName(folder)}
                <button
                  type="button"
                  className="chip8-x"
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
              <button type="button" className="btn8" data-testid="settings8-pin-add" onClick={() => void addPinned()}>
                <Plus aria-hidden />{t('settings8.general.add')}
              </button>
            )}
          </div>
        </div>
      </section>

      <section className="card8" aria-labelledby="set8-start">
        <h3 className="cap8" id="set8-start">{t('settings8.general.startup')}</h3>
        <div className="row8">
          <div className="row8-text"><strong>{t('settings8.general.openAtLaunch')}</strong></div>
          <div className="row8-ctl">
            <div className="seg8" role="radiogroup" aria-label={t('settings8.general.openAtLaunch')}>
              {([
                ['im', 'settings8.general.start.im'],
                ['bots', 'settings8.general.start.bots'],
                ['last', 'settings8.general.start.last'],
              ] as Array<[StartView, string]>).map(([value, key]) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={prefs.startView === value}
                  className={prefs.startView === value ? 'on' : ''}
                  onClick={() => updateV08Prefs(p => ({ ...p, startView: value }))}
                >{t(key)}</button>
              ))}
            </div>
          </div>
        </div>
        <div className="row8 inset8">
          <div className="row8-text">
            <strong>{t('settings8.general.language')}</strong>
            <span>{t('settings8.general.language.hint')}</span>
          </div>
          <div className="row8-ctl">
            <select className="select8" aria-label={t('settings8.general.language')} value="en" disabled>
              <option value="en">English</option>
            </select>
          </div>
        </div>
        <div className="row8 inset8">
          <div className="row8-text">
            <strong>{t('settings8.general.moved')}</strong>
            <span>{t('settings8.general.moved.hint')}</span>
          </div>
          <div className="row8-ctl">
            <button type="button" className="btn8" data-testid="settings8-where-moved" onClick={openWhereThingsMoved}>
              {t('settings8.general.moved.show')}
            </button>
          </div>
        </div>
      </section>

      {more.length > 0 && (
        <section className="card8" aria-labelledby="set8-more">
          <h3 className="cap8" id="set8-more">{t('settings8.general.more')}</h3>
          <div className="list8">
            {more.map(page => (
              <button
                key={page.key}
                type="button"
                className="link-row8"
                data-testid={`settings8-more-${page.key}`}
                onClick={() => onOpenLegacy(page.key)}
              >
                <span>{t(page.labelKey)}</span>
                <ChevronRight aria-hidden />
              </button>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
