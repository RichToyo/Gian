import { useEffect, useState } from 'react';
import type { CloneWorkspaceRepoResult, PickFolderResult } from '../api.js';
import { useOperationDispatch, useOperationRun } from '../operations/use-operations.js';
import { Button, Field, FieldError, Input, tip } from '../ui/index.js';

export interface NewWorkspaceFormState {
  name: string;
  path: string;
  gitUrl: string;
  nameTouched: boolean;
}

const EMPTY_FORM: NewWorkspaceFormState = {
  name: '',
  path: '',
  gitUrl: '',
  nameTouched: false,
};

/** The name of a folder as a repo's name may be written. */
const nameFor = (path: string) => (path.trim().replace(/\/+$/, '').split('/').filter(Boolean).pop() ?? '').replace(/[^a-zA-Z0-9._-]/g, '-');

export function useNewWorkspace(onChange: () => void, startPath = '') {
  const dispatch = useOperationDispatch();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<NewWorkspaceFormState>(() => (startPath ? { ...EMPTY_FORM, path: startPath, name: nameFor(startPath) } : EMPTY_FORM));
  const [error, setError] = useState<string | null>(null);
  // Create runs as a pending operation (Phase 3a): `saving` reflects the
  // in-flight run; canonical state converges via the definition's reconcile
  // (upsert + refetch — the host does not broadcast workspace creates over
  // REST).
  const [createRunId, setCreateRunId] = useState<string | undefined>(undefined);
  const createRun = useOperationRun(createRunId);
  const saving = createRun?.phase === 'pending';
  // Clone-only run (issue #57): materializes the remote under the workspace
  // root and fills the Directory field; registration happens on Create.
  const [cloneRunId, setCloneRunId] = useState<string | undefined>(undefined);
  const cloneRun = useOperationRun(cloneRunId);
  const cloning = cloneRun?.phase === 'pending';

  function reset() {
    setForm(EMPTY_FORM);
    setError(null);
  }

  useEffect(() => {
    if (!createRun) return;
    if (createRun.phase === 'confirmed') {
      setCreateRunId(undefined);
      reset();
      setOpen(false);
      onChange();
    } else if (createRun.phase === 'failed') {
      setError(createRun.error ?? 'Create failed');
      setCreateRunId(undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [createRun?.phase]);

  useEffect(() => {
    if (!cloneRun) return;
    if (cloneRun.phase === 'confirmed') {
      const result = cloneRun.result as CloneWorkspaceRepoResult | undefined;
      setCloneRunId(undefined);
      if (result?.path) {
        setForm(previous => ({
          ...previous,
          path: result.path!,
          // Adopt the clone's directory name unless the user typed one.
          ...(!previous.nameTouched && result.name ? { name: result.name } : {}),
        }));
      }
    } else if (cloneRun.phase === 'failed') {
      setError(cloneRun.error ?? 'Clone failed');
      setCloneRunId(undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cloneRun?.phase]);

  function submit() {
    if (!form.name) {
      setError('Name is required');
      return;
    }
    if (!form.path.trim()) {
      setError('Directory is required — browse to one, or clone a Git URL below');
      return;
    }
    setError(null);
    const run = dispatch('workspace.create', {
      name: form.name,
      path: form.path.trim(),
    });
    setCreateRunId(run.id);
  }

  function clone() {
    const gitRemote = form.gitUrl.trim();
    if (!gitRemote || cloning) return;
    setError(null);
    const run = dispatch('workspace.cloneRepo', {
      gitRemote,
      ...(form.name ? { name: form.name } : {}),
    });
    setCloneRunId(run.id);
  }

  return { open, setOpen, form, setForm, saving, cloning, error, submit, clone, reset };
}

/** What the New Repo dialog asks for; its buttons are the dialog's. */
export function NewWorkspaceFields({
  form,
  saving,
  cloning,
  onChange,
  onClone,
}: {
  form: NewWorkspaceFormState;
  saving: boolean;
  cloning: boolean;
  onChange: (patch: Partial<NewWorkspaceFormState>) => void;
  onClone: () => void;
}) {
  function changePath(value: string) {
    const patch: Partial<NewWorkspaceFormState> = { path: value };
    if (!form.nameTouched) patch.name = nameFor(value);
    onChange(patch);
  }

  return (
    <>
      <Field label="Name" aside="a-z A-Z 0-9 . _ -">
        <Input
          aria-label="Repo name"
          placeholder="my-project"
          value={form.name}
          onChange={event => onChange({ name: event.target.value, nameTouched: true })}
        />
      </Field>
      <Field label="Directory" aside="absolute path">
        <div className="wsn-row">
          <Input
            code
            aria-label="Repo path"
            placeholder="/Users/you/Code/some-project"
            value={form.path}
            onChange={event => changePath(event.target.value)}
            spellCheck={false}
          />
          <BrowseFolderButton
            disabled={saving || cloning}
            onPicked={changePath}
          />
        </div>
      </Field>
      <Field label="Git URL" aside="clone fills the directory above">
        <div className="wsn-row">
          <Input
            code
            aria-label="Git URL"
            placeholder="git@github.com:you/repo.git"
            value={form.gitUrl}
            onChange={event => onChange({ gitUrl: event.target.value })}
            spellCheck={false}
          />
          <Button className="wsn-clone" data-testid="ws-clone" busy={cloning} onClick={onClone} disabled={saving || !form.gitUrl.trim()}>
            {cloning ? 'Cloning…' : 'Clone'}
          </Button>
        </div>
      </Field>
    </>
  );
}

/** Whether there is enough to create it. */
export const canCreateWorkspace = (form: NewWorkspaceFormState): boolean => Boolean(form.name && form.path.trim());

function BrowseFolderButton({
  disabled,
  onPicked,
}: {
  disabled?: boolean;
  onPicked: (path: string) => void;
}) {
  const dispatch = useOperationDispatch();
  const [error, setError] = useState<string | null>(null);
  // The native picker runs as a pending operation (Phase 3a). A cancel is a
  // CONFIRMED no-op — the button simply re-enables with no picked path.
  const [pickRunId, setPickRunId] = useState<string | undefined>(undefined);
  const pickRun = useOperationRun(pickRunId);
  const busy = pickRun?.phase === 'pending';

  useEffect(() => {
    if (!pickRun) return;
    if (pickRun.phase === 'confirmed') {
      const result = pickRun.result as PickFolderResult | undefined;
      setPickRunId(undefined);
      if (result?.path) onPicked(result.path);
    } else if (pickRun.phase === 'failed') {
      setError(pickRun.error ?? 'Picker failed');
      setPickRunId(undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pickRun?.phase]);

  function pick() {
    if (busy) return;
    setError(null);
    const run = dispatch('workspace.pickFolder', {});
    setPickRunId(run.id);
  }

  return (
    <>
      <Button onClick={() => void pick()} disabled={disabled || busy} {...tip('Open native folder picker')}>
        {busy ? 'Picking…' : 'Browse…'}
      </Button>
      {error && <FieldError>{error}</FieldError>}
    </>
  );
}
