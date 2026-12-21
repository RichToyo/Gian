import type { ReactNode } from 'react';
import { useT } from '../i18n/index.js';
import { Button, Dialog } from '../ui/index.js';

export interface AgentsConfirmRequest {
  /** Stable id for tests and the harness (`agents-confirm-<kind>`). */
  kind: 'update' | 'uninstall' | 'rollback' | 'delete' | 'restart';
  title: string;
  body: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void;
  /** Cancel, Escape or the scrim. */
  onCancel?: () => void;
}

/**
 * The Agents page's confirms (agents-page.md §4.5, §11.4): focus starts on
 * Cancel, Escape closes, focus returns to the opener (the Dialog primitive).
 * Destructive ones are `alertdialog`.
 */
export function AgentsConfirmDialog({ request, onClose }: { request: AgentsConfirmRequest | null; onClose: () => void }) {
  const t = useT();
  const dismiss = () => {
    request?.onCancel?.();
    onClose();
  };
  return (
    <Dialog
      open={request !== null}
      onClose={dismiss}
      role={request?.danger || request?.kind === 'rollback' ? 'alertdialog' : 'dialog'}
      size="sm"
      className="agp-dialog"
      title={request?.title ?? ''}
      description={request?.body}
      data-testid={request ? `agents-confirm-${request.kind}` : undefined}
      footer={request && (
        <>
          <Button variant="secondary" data-testid="agents-confirm-cancel" onClick={dismiss}>{t('common.cancel')}</Button>
          <Button
            variant={request.danger ? 'danger' : 'primary'}
            data-testid="agents-confirm-ok"
            onClick={() => { onClose(); request.onConfirm(); }}
          >
            {request.confirmLabel}
          </Button>
        </>
      )}
    />
  );
}
