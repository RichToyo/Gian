/**
 * The other fields of Settings › Slack Bridge › Workspace setup: the app
 * configuration pair (both fields; the page knows which route the Host takes
 * them on), your member ID, and the question before one thing is removed.
 *
 * Secrets: the fields are the write-only `TokenField` (uncontrolled, never
 * in React state, cleared on close). The page only ever sees the Host's
 * presence flags, never a value or a masked value.
 */
import { useEffect, useRef, useState } from 'react';
import { SlackBridgeRequestError, type SlackBridgeAppTokens, type SlackBridgeStatus } from '../../api.js';
import { saveSlackBridgeConfig, type SlackBridgeDispatch } from '../../operations/slack-bridge.js';
import { Button, Dialog, Field, Input } from '../../ui/index.js';
import { errorText, type Translate } from './copy.js';
import type { RequestContext } from './error-copy.js';
import { SecretNote, TokenField } from './parts.js';
import { MEMBER_ID, tokenValid } from './status-model.js';

/** The member of the workspace the bots write to. Not a secret. */
export function MemberDialog({ t, saved, dispatch, onClose, onSaved }: {
  t: Translate;
  saved: string;
  dispatch: SlackBridgeDispatch | null;
  onClose: () => void;
  onSaved: (status: SlackBridgeStatus) => void;
}) {
  const [value, setValue] = useState(saved);
  const [left, setLeft] = useState(false);
  const [refused, setRefused] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const id = value.trim();
  const valid = MEMBER_ID.test(id);
  const save = () => {
    if (!valid || busy || id === saved) return;
    setBusy(true);
    setFailure(null);
    saveSlackBridgeConfig(dispatch, { ownerSlackUserId: id }).then(onSaved, (error: unknown) => {
      setBusy(false);
      const words = error instanceof SlackBridgeRequestError && error.status === 400 ? error.error : '';
      if (/member|owner/i.test(words)) setRefused(true); else setFailure(errorText(t, error));
    });
  };
  return (
    <Dialog
      title={t('slackBridge.workspace.memberTitle')}
      description={t('slackBridge.workspace.member.why')}
      onClose={onClose}
      busy={busy}
      onSubmit={save}
      error={failure}
      errorTestId="sb-member-error"
      data-testid="sb-member-dialog"
      footer={(
        <>
          <Button onClick={onClose} data-testid="sb-member-cancel">{t('slackBridge.common.cancel')}</Button>
          <Button variant="primary" type="submit" busy={busy} disabled={!valid || id === saved} data-testid="sb-member-save">
            {t(busy ? 'slackBridge.replace.saving' : 'slackBridge.workspace.tokens.save')}
          </Button>
        </>
      )}
    >
      <Field label={t('slackBridge.workspace.member')} help={t('slackBridge.workspace.member.where')}
             error={refused || (left && id !== '' && !valid) ? t('slackBridge.owner.invalid') : null}>
        <Input code autoComplete="off" spellCheck={false} value={value} placeholder={t('slackBridge.owner.placeholder')} data-testid="sb-owner-input"
               onChange={event => { setValue(event.target.value); setRefused(false); setFailure(null); }} onBlur={() => setLeft(true)} />
      </Field>
    </Dialog>
  );
}

/** Set or replace the app management pair: both fields are required. */
export function AppTokensDialog({ t, replacing, known, secretBackend, save: request, onClose, onSaved }: {
  t: Translate;
  replacing: boolean;
  /** Until when the saved pair is good, where the Host says so. */
  known?: string | undefined;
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
      {known && <p className="slb-quiet" data-testid="sb-app-tokens-known">{known}</p>}
      <SecretNote t={t} backend={secretBackend} />
    </Dialog>
  );
}

/** Asks, then takes one thing of the workspace setup away. */
export function ClearDialog({ t, thing, title, body, confirm, clear: request, context, onClose, onCleared }: {
  t: Translate;
  thing: string;
  title: string;
  body: string;
  confirm: string;
  clear: () => Promise<void>;
  context?: RequestContext;
  onClose: () => void;
  onCleared: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const clear = () => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    request().then(onCleared, (error: unknown) => { setBusy(false); setFailure(errorText(t, error, context)); });
  };
  return (
    <Dialog
      role="alertdialog"
      size="sm"
      title={title}
      description={body}
      onClose={onClose}
      busy={busy}
      hideClose
      error={failure}
      errorTestId={`sb-clear-${thing}-error`}
      data-testid={`sb-clear-${thing}-dialog`}
      footer={(
        <>
          <Button onClick={onClose} data-testid={`sb-clear-${thing}-cancel`}>{t('slackBridge.common.cancel')}</Button>
          <Button variant="danger" busy={busy} onClick={clear} data-testid={`sb-clear-${thing}-confirm`}>
            {busy ? t('slackBridge.replace.saving') : confirm}
          </Button>
        </>
      )}
    />
  );
}
