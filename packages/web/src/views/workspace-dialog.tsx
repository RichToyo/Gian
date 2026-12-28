import { useEffect, useState } from 'react';
import type { Workspace } from '@gian/shared';
import { useT } from '../i18n/index.js';
import { useOperationDispatch, useOperationRun } from '../operations/use-operations.js';
import { canCreateWorkspace, NewWorkspaceFields, useNewWorkspace } from './workspace-create.js';
import { Button, Dialog, Field, Input } from '../ui/index.js';

/** The App-owned Repo dialog (2026-09-09, owner mockup): a centered modal
 *  replacing both the Workbench "New Repo" sheet tab and the sidebar group
 *  header's inline rename. Edit mode shows the same three fields with
 *  Directory and Git URL locked: only the name can change. */
export type WorkspaceDialogState =
  /** `path`: the folder it starts with. `session`: a new session in it follows. */
  | { kind: 'create'; path?: string; session?: true }
  | { kind: 'edit'; workspace: Workspace };

export function WorkspaceDialog({
  dialog,
  onClose,
  onChanged,
}: {
  dialog: WorkspaceDialogState;
  onClose: () => void;
  onChanged: () => void;
}) {
  return dialog.kind === 'create'
    ? <CreateWorkspaceDialog path={dialog.path ?? ''} onClose={onClose} onChanged={onChanged} />
    : <EditWorkspaceDialog workspace={dialog.workspace} onClose={onClose} onChanged={onChanged} />;
}

function CreateWorkspaceDialog({
  path,
  onClose,
  onChanged,
}: {
  path: string;
  onClose: () => void;
  onChanged: () => void;
}) {
  const t = useT();
  // A confirmed create triggers the same workspace-list reload the sheet's
  // onChange did — App's handler consumes the new-session return flag, so the
  // "+ New Repo" round trip from the new-session page still preselects the
  // created workspace.
  const workspace = useNewWorkspace(() => {
    onChanged();
    onClose();
  }, path);
  return (
    <Dialog
      title={t('coding.new.workspace.new')}
      busy={workspace.saving || workspace.cloning}
      error={workspace.error}
      onClose={onClose}
      onSubmit={workspace.submit}
      footer={(
        <>
          <Button onClick={onClose}>{t('spaces.form.cancel')}</Button>
          <Button variant="primary" type="submit" data-testid="ws-create" busy={workspace.saving} disabled={!canCreateWorkspace(workspace.form)}>
            {workspace.saving ? t('spaces.form.creating') : t('spaces.form.create')}
          </Button>
        </>
      )}
    >
      <NewWorkspaceFields
        form={workspace.form}
        saving={workspace.saving}
        cloning={workspace.cloning}
        onChange={patch => workspace.setForm(previous => ({ ...previous, ...patch }))}
        onClone={workspace.clone}
      />
    </Dialog>
  );
}

function EditWorkspaceDialog({
  workspace,
  onClose,
  onChanged,
}: {
  workspace: Workspace;
  onClose: () => void;
  onChanged: () => void;
}) {
  const t = useT();
  const dispatch = useOperationDispatch();
  const [name, setName] = useState(workspace.name);
  const [error, setError] = useState<string | null>(null);
  const [renameRunId, setRenameRunId] = useState<string | undefined>(undefined);
  const renameRun = useOperationRun(renameRunId);
  const saving = renameRun?.phase === 'optimistic' || renameRun?.phase === 'pending';

  useEffect(() => {
    if (!renameRun) return;
    if (renameRun.phase === 'confirmed') {
      setRenameRunId(undefined);
      onChanged();
      onClose();
    } else if (renameRun.phase === 'failed' || renameRun.phase === 'timed-out') {
      setError(renameRun.error ?? 'Rename failed');
      setRenameRunId(undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renameRun?.phase]);

  const trimmed = name.trim();
  const unchanged = trimmed === workspace.name;
  const saveDisabled = saving || !trimmed || unchanged;

  function save() {
    if (saveDisabled) return;
    setError(null);
    const run = dispatch('workspace.rename', { workspaceId: workspace.id, name: trimmed });
    setRenameRunId(run.id);
  }

  return (
    <Dialog
      title={t('coding.workspace.dialog.edit')}
      busy={saving}
      error={error}
      onClose={onClose}
      onSubmit={save}
      footer={(
        <>
          <Button onClick={onClose}>{t('spaces.form.cancel')}</Button>
          <Button variant="primary" type="submit" data-testid="ws-save" busy={saving} disabled={saveDisabled}>
            {t('coding.workspace.dialog.save')}
          </Button>
        </>
      )}
    >
      <Field label="Name" aside="a-z A-Z 0-9 . _ -">
        <Input aria-label="Repo name" value={name} onChange={event => setName(event.target.value)} />
      </Field>
      <Field label="Directory" aside="absolute path">
        <Input code aria-label="Repo path" value={workspace.path} disabled spellCheck={false} />
      </Field>
      <Field label="Git URL" aside="clone fills the directory above">
        <Input code aria-label="Git URL" value="" disabled spellCheck={false} />
      </Field>
    </Dialog>
  );
}
