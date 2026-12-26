import type { SystemConfig, ToolPreferences, Workspace } from '@gian/shared';
import { Ellipsis, FolderOpen, Pencil, Trash2 } from 'lucide-react';
import { useAnchoredMenu } from '../../components/ContextMenu.js';
import { confirm } from '../../feedback.js';
import { useT } from '../../i18n/index.js';
import { useOperationDispatchOptional } from '../../operations/use-operations.js';
import '../../operations/files.js';
import { displayPath, homeOf } from '../../panels8/folder-nav.js';
import { Button, Card, IconButton, Row, Section } from '../../ui/index.js';
import { useSettingsAppData } from '../host.js';
import type { SettingsPageProps } from '../registry.js';
import { SelectRow, SettingsPageBody, ToggleRow, selectOptions } from './page-kit.js';
import { toolPreferences } from './tool-preferences.js';

/**
 * Settings › Files & Git (v0.8.2 WS-3b, mockups/settings-shell.html
 * `files`): the repos Gian knows (v0.8.4, from the rail's Files), and the Files, Diffs, History and Side Chat preferences of the
 * panels, one card each. Was General › More › Workbench (0.7.7 sections
 * `files`, `diffs`, `history`, `sidechat`).
 */
export function FilesGitPage({ config, patch }: SettingsPageProps) {
  return (
    <SettingsPageBody testId="settings8-files" sections={['files', 'diffs', 'history', 'sidechat']} config={config}>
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
        <Card>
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
        </Card>
      </Section>

      <Section title={t('settings.section.diffs')} id="settings-section-diffs" data-settings-section="diffs">
        <Card>
          <SelectRow
            id="settings-control-diffs.layout"
            label={t('settings.tool.diffs.layout')}
            value={tools.diffs.layout}
            options={selectOptions([['split', t('settings.tool.diffs.split')], ['stacked', t('settings.tool.diffs.stacked')]])}
            onChange={layout => update('diffs', { layout: layout as ToolPreferences['diffs']['layout'] })}
          />
          <ToggleRow label={t('settings.tool.diffs.wrap')} checked={tools.diffs.word_wrap} onChange={word_wrap => update('diffs', { word_wrap })} />
          <SelectRow
            label={t('settings.tool.diffs.scope')}
            value={tools.diffs.default_scope}
            options={selectOptions([['all', t('settings.tool.diffs.all')], ['last-turn', t('settings.tool.diffs.lastTurn')]])}
            onChange={default_scope => update('diffs', { default_scope: default_scope as ToolPreferences['diffs']['default_scope'] })}
          />
        </Card>
      </Section>

      <Section title={t('settings.section.history')} id="settings-section-history" data-settings-section="history">
        <Card>
          <ToggleRow label={t('settings.tool.history.graph')} checked={tools.history.show_graph} onChange={show_graph => update('history', { show_graph })} />
          <SelectRow
            label={t('settings.tool.history.ref')}
            value={tools.history.default_ref}
            options={selectOptions([['current', t('settings.tool.history.current')], ['all', t('settings.tool.history.all')]])}
            onChange={default_ref => update('history', { default_ref: default_ref as ToolPreferences['history']['default_ref'] })}
          />
          <SelectRow
            label={t('settings.tool.history.date')}
            value={tools.history.date_format}
            options={selectOptions([['relative', t('settings.tool.history.relative')], ['absolute', t('settings.tool.history.absolute')]])}
            onChange={date_format => update('history', { date_format: date_format as ToolPreferences['history']['date_format'] })}
          />
          <ToggleRow label={t('settings.tool.history.preview')} checked={tools.history.single_click_preview} onChange={single_click_preview => update('history', { single_click_preview })} />
        </Card>
      </Section>

      <Section title={t('settings.section.sidechat')} id="settings-section-sidechat" data-settings-section="sidechat">
        <Card>
          <ToggleRow label={t('settings.tool.sidechat.open')} checked={tools.side_chat.open_after_create} onChange={open_after_create => update('side_chat', { open_after_create })} />
          <ToggleRow label={t('settings.tool.sidechat.confirm')} checked={tools.side_chat.confirm_before_close} onChange={confirm_before_close => update('side_chat', { confirm_before_close })} />
        </Card>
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
      <Card>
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
      </Card>
    </Section>
  );
}
