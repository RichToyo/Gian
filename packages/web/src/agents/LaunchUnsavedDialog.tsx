import { useT } from '../i18n/index.js';
import { Button, Dialog } from '../ui/index.js';
import { fill } from './ProxyProgress.js';

/**
 * The unsaved-changes guard of the Launch tab (agents-page.md §4.5): switching
 * Agent or tab while the launch editor is dirty asks first. Keep editing (the
 * default focus, Escape and the scrim) stays; Discard drops the edits —
 * including any typed secret value, which only ever lived in the editor's
 * state — and continues the switch.
 */
export function LaunchUnsavedDialog({ open, agentName, onDiscard, onKeepEditing }: {
  open: boolean;
  agentName: string;
  onDiscard: () => void;
  onKeepEditing: () => void;
}) {
  const t = useT();
  return (
    <Dialog
      open={open}
      onClose={onKeepEditing}
      role="alertdialog"
      size="sm"
      className="agp-dialog"
      title={t('agents.launch.unsaved.title')}
      description={fill(t('agents.launch.unsaved.body'), { name: agentName })}
      data-testid="agent-launch-unsaved"
      footer={(
        <>
          <Button variant="secondary" data-testid="agent-launch-unsaved-keep" onClick={onKeepEditing}>
            {t('agents.launch.unsaved.keep')}
          </Button>
          <Button variant="danger" data-testid="agent-launch-unsaved-discard" onClick={onDiscard}>
            {t('agents.launch.unsaved.discard')}
          </Button>
        </>
      )}
    />
  );
}
