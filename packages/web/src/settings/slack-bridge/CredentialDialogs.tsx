/**
 * 0.8.3 credential dialogs for Settings › Slack Bridge: the optional owner
 * `xoxp-` token (`PUT /config` `{ userToken }`), the app management token
 * pair (both fields; the page knows which route the Host takes them on) and the
 * confirm that clears either.
 *
 * Secrets: the fields are the write-only `TokenField` (uncontrolled, never
 * in React state, cleared on close). The page only ever sees the Host's
 * presence flags (`hasUserToken`, `hasConfigurationToken`,
 * `hasRefreshToken`), never a value or a masked value.
 */
import { useEffect, useRef, useState } from 'react';
import type { SlackBridgeAppTokens, SlackBridgeStatus } from '../../api.js';
import {
  saveSlackBridgeOwnerToken,
  type SlackBridgeDispatch,
} from '../../operations/slack-bridge.js';
import { Button, Dialog } from '../../ui/index.js';
import { errorText, type Translate } from './copy.js';
import { SecretNote, TokenField } from './parts.js';
import { tokenValid } from './status-model.js';

/** Set or replace the owner token. */
export function OwnerTokenDialog({ t, replacing, secretBackend, dispatch, onClose, onSaved }: {
  t: Translate;
  /** A token is already stored (the title says Replace). */
  replacing: boolean;
  secretBackend: string;
  dispatch: SlackBridgeDispatch | null;
  onClose: () => void;
  onSaved: (status: SlackBridgeStatus) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const [valid, setValid] = useState(false);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // The value never outlives the dialog.
  useEffect(() => () => { if (ref.current) ref.current.value = ''; }, []);

  const read = () => { setValid(tokenValid('user', ref.current?.value ?? '')); setFailure(null); };
  const blur = () => {
    const value = ref.current?.value ?? '';
    setFieldError(value.trim() === '' || tokenValid('user', value) ? null : t('slackBridge.field.prefixUser'));
  };
  const save = () => {
    if (!valid || busy) return;
    setBusy(true);
    setFailure(null);
    saveSlackBridgeOwnerToken(dispatch, ref.current?.value.trim() ?? '').then(
      status => onSaved(status),
      (error: unknown) => { setBusy(false); setFailure(errorText(t, error, 'ownerToken')); },
    );
  };

  return (
    <Dialog
      title={t(replacing ? 'slackBridge.ownerToken.replaceTitle' : 'slackBridge.ownerToken.setTitle')}
      onClose={onClose}
      busy={busy}
      onSubmit={save}
      description={t('slackBridge.ownerToken.explain')}
      error={failure}
      errorTestId="sb-owner-token-error"
      data-testid="sb-owner-token-dialog"
      footer={(
        <>
          <Button onClick={onClose} data-testid="sb-owner-token-cancel">{t('slackBridge.common.cancel')}</Button>
          <Button variant="primary" type="submit" busy={busy} disabled={!valid} data-testid="sb-owner-token-save">
            {busy ? t('slackBridge.replace.saving') : t('slackBridge.ownerToken.save')}
          </Button>
        </>
      )}
    >
      <TokenField
        ref={ref}
        label={t('slackBridge.ownerToken.field')}
        hint={t('slackBridge.ownerToken.fieldHint')}
        error={fieldError}
        placeholder="xoxp-"
        testId="sb-owner-token-input"
        onInput={read}
        onBlur={blur}
        autoFocus
      />
      <SecretNote t={t} backend={secretBackend} />
    </Dialog>
  );
}

/** Set or replace the app management pair: both fields are required. */
export function AppTokensDialog({ t, replacing, secretBackend, save: request, onClose, onSaved }: {
  t: Translate;
  replacing: boolean;
  secretBackend: string;
  save: (tokens: SlackBridgeAppTokens) => Promise<void>;
  onClose: () => void;
  onSaved: () => void;
}) {
  const configRef = useRef<HTMLInputElement>(null);
  const refreshRef = useRef<HTMLInputElement>(null);
  const [valid, setValid] = useState({ configuration: false, refresh: false });
  const [errors, setErrors] = useState<{ configuration?: string | null; refresh?: string | null }>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => () => {
    for (const ref of [configRef, refreshRef]) if (ref.current) ref.current.value = '';
  }, []);

  const read = () => {
    setValid({
      configuration: tokenValid('configuration', configRef.current?.value ?? ''),
      refresh: tokenValid('refresh', refreshRef.current?.value ?? ''),
    });
    setFailure(null);
  };
  const blur = (kind: 'configuration' | 'refresh') => {
    const value = (kind === 'configuration' ? configRef : refreshRef).current?.value ?? '';
    const ok = value.trim() === '' || tokenValid(kind, value);
    setErrors(current => ({ ...current, [kind]: ok ? null : t(kind === 'configuration' ? 'slackBridge.apps.prefixConfiguration' : 'slackBridge.apps.prefixRefresh') }));
  };
  const canSave = valid.configuration && valid.refresh && !busy;
  const save = () => {
    if (!canSave) return;
    setBusy(true);
    setFailure(null);
    request({
      configurationToken: configRef.current?.value.trim() ?? '',
      refreshToken: refreshRef.current?.value.trim() ?? '',
    }).then(
      onSaved,
      (error: unknown) => { setBusy(false); setFailure(errorText(t, error, 'appTokens')); },
    );
  };

  return (
    <Dialog
      title={t(replacing ? 'slackBridge.apps.replaceTitle' : 'slackBridge.apps.setTitle')}
      onClose={onClose}
      busy={busy}
      onSubmit={save}
      description={t('slackBridge.apps.explain')}
      error={failure}
      errorTestId="sb-app-tokens-error"
      data-testid="sb-app-tokens-dialog"
      footer={(
        <>
          <Button onClick={onClose} data-testid="sb-app-tokens-cancel">{t('slackBridge.common.cancel')}</Button>
          <Button variant="primary" type="submit" busy={busy} disabled={!canSave} data-testid="sb-app-tokens-save">
            {busy ? t('slackBridge.replace.saving') : t('slackBridge.apps.save')}
          </Button>
        </>
      )}
    >
      <TokenField
        ref={configRef}
        label={t('slackBridge.apps.configurationToken')}
        hint={t('slackBridge.apps.configurationHint')}
        error={errors.configuration}
        placeholder="xoxe.xoxp-"
        testId="sb-app-tokens-configuration"
        onInput={read}
        onBlur={() => blur('configuration')}
        autoFocus
      />
      <TokenField
        ref={refreshRef}
        label={t('slackBridge.apps.refreshToken')}
        hint={t('slackBridge.apps.refreshHint')}
        error={errors.refresh}
        placeholder="xoxe-"
        testId="sb-app-tokens-refresh"
        onInput={read}
        onBlur={() => blur('refresh')}
      />
      <SecretNote t={t} backend={secretBackend} />
    </Dialog>
  );
}

/** Asks, then clears the owner token or the pair. */
export function ClearCredentialDialog({ t, kind, clear: request, onClose, onCleared }: {
  t: Translate;
  kind: 'owner' | 'pair';
  clear: () => Promise<void>;
  onClose: () => void;
  onCleared: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const clear = () => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    request().then(
      onCleared,
      (error: unknown) => { setBusy(false); setFailure(errorText(t, error, kind === 'owner' ? 'ownerToken' : 'appTokens')); },
    );
  };
  const prefix = kind === 'owner' ? 'slackBridge.ownerToken' : 'slackBridge.apps';
  return (
    <Dialog
      role="alertdialog"
      size="sm"
      title={t(`${prefix}.clearTitle`)}
      description={t(`${prefix}.clearBody`)}
      onClose={onClose}
      busy={busy}
      hideClose
      error={failure}
      errorTestId={`sb-clear-${kind}-error`}
      data-testid={`sb-clear-${kind}-dialog`}
      footer={(
        <>
          <Button onClick={onClose} data-testid={`sb-clear-${kind}-cancel`}>{t('slackBridge.common.cancel')}</Button>
          <Button variant="danger" busy={busy} onClick={clear} data-testid={`sb-clear-${kind}-confirm`}>
            {busy ? t('slackBridge.replace.saving') : t(`${prefix}.clearConfirm`)}
          </Button>
        </>
      )}
    />
  );
}
