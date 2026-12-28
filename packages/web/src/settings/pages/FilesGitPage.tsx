import type { SystemConfig, ToolPreferences, Workspace } from '@gian/shared';
import { Ellipsis, FolderOpen, Pencil, Trash2 } from 'lucide-react';
import { confirm } from '../../feedback.js';
import { useT } from '../../i18n/index.js';
import { useOperationDispatchOptional } from '../../operations/use-operations.js';
import '../../operations/files.js';
import { displayPath, homeOf } from '../../panels8/folder-nav.js';
import { Button, IconButton, Row, Section, useAnchoredMenu } from '../../ui/index.js';
import { useSettingsAppData } from '../host.js';
import type { SettingsPageProps } from '../registry.js';
import { SelectRow, SettingsPageBody, ToggleRow, selectOptions } from './page-kit.js';
import { toolPreferences } from './tool-preferences.js';

/**
 * Settings › Files & Git (v0.8.2 WS-3b, mockups/settings-shell.html
 * `files`): the repos Gian knows (v0.8.4, from the rail's Files), and how the
 * tree of files behaves. The Host keeps preferences for diffs, history and
 * side chats too; nothing looks at them, so they have no rows (v0.8.5).
 */
export function FilesGitPage({ config, patch }: SettingsPageProps) {
  return (
    <SettingsPageBody testId="settings8-files" sections={['files']} config={config}>
      {loaded => <FilesGitBody config={loaded} patch={patch} />}
    </SettingsPageBody>
  );
}

function FilesGitBody({ config, patch }: { config: SystemConfig; patch: SettingsPageProps['patch'] }) {
  const t = useT();
  const { tools, update } = toolPreferences(config, patch);
  return (
    <>
      <Repos />
      <Section title={t('settings.section.files')} id="settings-section-files" data-settings-section="files">
        <ToggleRow label={t('settings.tool.files.hidden')} checked={tools.files.show_hidden_files} onChange={show_hidden_files => update('files', { show_hidden_files })} />
        <ToggleRow label={t('settings.tool.files.ignored')} help={t('settings8.files.ignored.hint')} checked={tools.files.show_ignored_files} onChange={show_ignored_files => update('files', { show_ignored_files })} />
        <ToggleRow label={t('settings.tool.files.reveal')} help={t('settings8.files.reveal.hint')} checked={tools.files.reveal_active_file} onChange={reveal_active_file => update('files', { reveal_active_file })} />
        <SelectRow
          id="settings-control-files.openOn"
          label={t('settings.tool.files.openOn')}
          value={tools.files.open_on}
          options={selectOptions([['single-click', t('settings.tool.files.single')], ['double-click', t('settings.tool.files.double')]])}
          onChange={open_on => update('files', { open_on: open_on as ToolPreferences['files']['open_on'] })}
        />
      </Section>
    </>
  );
}

/** The repos sessions start in: add, rename, show and remove them. */
function Repos() {
  const t = useT();
  const { workspaces, onNewWorkspace, onEditWorkspace } = useSettingsAppData();
  const dispatch = useOperationDispatchOptional();
  const openMenu = useAnchoredMenu();
  const remove = async (workspace: Workspace) => {
    const accepted = await confirm({
      title: t('coding.sidebar.ws.remove.title'),
      message: t('coding.sidebar.ws.remove.message').replace('{name}', workspace.name),
      confirmLabel: t('coding.sidebar.ws.remove.confirm'),
      danger: true,
    });
    if (accepted) dispatch?.('workspace.delete', { workspaceId: workspace.id });
  };
  return (
    <Section title={t('settings8.files.repos')} id="settings-control-files.repos">
      {workspaces.map(workspace => (
        <Row key={workspace.id} label={workspace.name} help={displayPath(workspace.path, homeOf(workspace.path))} data-testid={`settings-repo-${workspace.id}`}
             control={(
               <IconButton label={t('settings8.files.repoMenu').replace('{name}', workspace.name)} icon={<Ellipsis />} size="sm" aria-haspopup="menu"
                           onClick={event => openMenu(event.currentTarget, [
                             ...(onEditWorkspace ? [{ id: 'edit', label: t('coding.sidebar.ws.edit'), icon: Pencil, onSelect: () => onEditWorkspace(workspace) }] : []),
                             { id: 'reveal', label: t('coding.sidebar.ws.reveal'), icon: FolderOpen,
                               onSelect: () => { dispatch?.('files.openExternal', { workingTreeId: `ws:${workspace.id}`, path: '', target: { kind: 'reveal' } }); } },
                             { kind: 'separator', id: 'sep' },
                             { id: 'remove', label: t('coding.sidebar.ws.remove'), icon: Trash2, danger: true, onSelect: () => { void remove(workspace); } },
                           ])} />
             )} />
      ))}
      {onNewWorkspace && (
        <Row label={t(workspaces.length ? 'settings8.files.addRepo' : 'settings8.files.noRepos')} help={t('settings8.files.addRepo.hint')}
             control={<Button size="sm" data-testid="settings-repo-new" onClick={onNewWorkspace}>{t('messages.newRepo')}</Button>} />
      )}
    </Section>
  );
}
