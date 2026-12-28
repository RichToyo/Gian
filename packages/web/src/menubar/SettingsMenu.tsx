
import { Button, Dialog } from '../ui/index.js';

/** Confirmation for the irreversible clear action. */
export function ConfirmClearDialog({
  onCancel,
  onConfirm,
}: {
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog
      size="sm"
      role="alertdialog"
      title="Clear token stats?"
      description="This deletes all local token usage summaries. Conversations are not affected. This cannot be undone."
      onClose={onCancel}
      footer={(
        <>
          <Button onClick={onCancel}>Cancel</Button>
          <Button variant="danger" onClick={onConfirm}>Clear</Button>
        </>
      )}
    />
  );
}
