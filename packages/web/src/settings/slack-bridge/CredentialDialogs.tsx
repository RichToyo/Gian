/**
 * 0.8.3 credential dialogs for Settings › Slack Bridge: the optional owner
 * `xoxp-` token (`PUT /config` `{ userToken }`), the app management token
 * pair (`PUT /apps/tokens`, both fields) and the confirm that clears either.
 *
 * Secrets: the fields are the write-only `TokenField` (uncontrolled, never
 * in React state, cleared on close). The page only ever sees the Host's
 * presence flags (`hasUserToken`, `hasConfigurationToken`,
 * `hasRefreshToken`), never a value or a masked value.
 */
import { useEffect, useRef, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import type { SlackBridgeStatus } from '../../api.js';
import {
  saveSlackBridgeManagementTokens,
  saveSlackBridgeOwnerToken,
  type SlackBridgeDispatch,
} from '../../operations/slack-bridge.js';
import { Button, Dialog } from '../../ui/index.js';
import { errorText, type Translate } from './copy.js';
import { Note, Spinner, TokenField } from './parts.js';
import { secretNoteKey, tokenValid } from './status-model.js';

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
  const close = () => { if (!busy) onClose(); };

  return (
    <Dialog
      open
      size="md"
      title={t(replacing ? 'slackBridge.ownerToken.replaceTitle' : 'slackBridge.ownerToken.setTitle')}
      onClose={close}
      hideClose
      dismissOnScrim={false}
      data-testid="sb-owner-token-dialog"
      aria-busy={busy || undefined}
      footer={(
        <>
          <Button onClick={close} disabled={busy} data-testid="sb-owner-token-cancel">{t('slackBridge.common.cancel')}</Button>
          <Button variant="primary" onClick={save} disabled={!valid || busy} data-testid="sb-owner-token-save">
            {busy ? <><Spinner inverse />{t('slackBridge.replace.saving')}</> : t('slackBridge.ownerToken.save')}
          </Button>
        </>
      )}
    >
      <div className="slb-dialog-body" onKeyDown={event => {
        if (event.key === 'Enter' && event.target instanceof HTMLInputElement) { event.preventDefault(); save(); }
      }}>
        <p className="slb-dialog-text">{t('slackBridge.ownerToken.explain')}</p>
        <TokenField
          ref={ref}
          label={t('slackBridge.ownerToken.field')}
          hint={t('slackBridge.ownerToken.fieldHint')}
          error={fieldError}
          placeholder="xoxp-"
          testId="sb-owner-token-input"
          onInput={read}
          onBlur={blur}
          disabled={busy}
          autoFocus
        />
        {failure && <Note tone="err" alert title={failure} testId="sb-owner-token-error" />}
        <p className="slb-secret"><ShieldCheck aria-hidden />{t(secretNoteKey(secretBackend))}</p>
      </div>
    </Dialog>
  );
}

/** Set or replace the app management pair: both fields are required. */
export function AppTokensDialog({ t, replacing, secretBackend, dispatch, onClose, onSaved }: {
  t: Translate;
  replacing: boolean;
  secretBackend: string;
  dispatch: SlackBridgeDispatch | null;
  onClose: () => void;
  onSaved: (status: SlackBridgeStatus) => void;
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
    saveSlackBridgeManagementTokens(dispatch, {
      configurationToken: configRef.current?.value.trim() ?? '',
      refreshToken: refreshRef.current?.value.trim() ?? '',
    }).then(
      status => onSaved(status),
      (error: unknown) => { setBusy(false); setFailure(errorText(t, error, 'appTokens')); },
    );
  };
  const close = () => { if (!busy) onClose(); };

  return (
    <Dialog
      open
      size="md"
      className="slb-dialog-wide"
      title={t(replacing ? 'slackBridge.apps.replaceTitle' : 'slackBridge.apps.setTitle')}
      onClose={close}
      hideClose
      dismissOnScrim={false}
      data-testid="sb-app-tokens-dialog"
      aria-busy={busy || undefined}
      footer={(
        <>
          <Button onClick={close} disabled={busy} data-testid="sb-app-tokens-cancel">{t('slackBridge.common.cancel')}</Button>
          <Button variant="primary" onClick={save} disabled={!canSave} data-testid="sb-app-tokens-save">
            {busy ? <><Spinner inverse />{t('slackBridge.replace.saving')}</> : t('slackBridge.apps.save')}
          </Button>
        </>
      )}
    >
      <div className="slb-dialog-body" onKeyDown={event => {
        if (event.key === 'Enter' && event.target instanceof HTMLInputElement) { event.preventDefault(); save(); }
      }}>
        <p className="slb-dialog-text">{t('slackBridge.apps.explain')}</p>
        <TokenField
          ref={configRef}
          label={t('slackBridge.apps.configurationToken')}
          hint={t('slackBridge.apps.configurationHint')}
          error={errors.configuration}
          placeholder="xoxe.xoxp-"
          testId="sb-app-tokens-configuration"
          onInput={read}
          onBlur={() => blur('configuration')}
          disabled={busy}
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
          disabled={busy}
        />
        {failure && <Note tone="err" alert title={failure} testId="sb-app-tokens-error" />}
        <p className="slb-secret"><ShieldCheck aria-hidden />{t(secretNoteKey(secretBackend))}</p>
      </div>
    </Dialog>
  );
}

/** Clears the owner token (`userToken: ""`) or the pair (two `""`). */
export function ClearCredentialDialog({ t, kind, dispatch, onClose, onCleared }: {
  t: Translate;
  kind: 'owner' | 'pair';
  dispatch: SlackBridgeDispatch | null;
  onClose: () => void;
  onCleared: (status: SlackBridgeStatus) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const clear = () => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    const request = kind === 'owner'
      ? saveSlackBridgeOwnerToken(dispatch, '')
      : saveSlackBridgeManagementTokens(dispatch, { configurationToken: '', refreshToken: '' });
    request.then(
      status => onCleared(status),
      (error: unknown) => { setBusy(false); setFailure(errorText(t, error, kind === 'owner' ? 'ownerToken' : 'appTokens')); },
    );
  };
  const close = () => { if (!busy) onClose(); };
  const prefix = kind === 'owner' ? 'slackBridge.ownerToken' : 'slackBridge.apps';
  return (
    <Dialog
      open
      role="alertdialog"
      size="sm"
      title={t(`${prefix}.clearTitle`)}
      description={t(`${prefix}.clearBody`)}
      onClose={close}
      hideClose
      data-testid={`sb-clear-${kind}-dialog`}
      aria-busy={busy || undefined}
      footer={(
        <>
          <Button onClick={close} disabled={busy} data-autofocus="" data-testid={`sb-clear-${kind}-cancel`}>{t('slackBridge.common.cancel')}</Button>
          <Button variant="danger" onClick={clear} disabled={busy} data-testid={`sb-clear-${kind}-confirm`}>
            {busy ? <><Spinner inverse />{t('slackBridge.replace.saving')}</> : t(`${prefix}.clearConfirm`)}
          </Button>
        </>
      )}
    >
      {failure && <Note tone="err" alert title={failure} testId={`sb-clear-${kind}-error`} />}
    </Dialog>
  );
}
