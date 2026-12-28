/**
 * Replace tokens for one bot (slack-bridge.md §5): both fields start empty;
 * an empty field is left out of the request, which keeps the saved token.
 * Verification and its failure work as in Connect.
 */
import { useEffect, useRef, useState } from 'react';
import { SlackBridgeRequestError, type SlackBridgeBot, type SlackBridgeBotUpsertResult, type SlackBridgeVerification } from '../../api.js';
import { bindSlackBridgeBot, type SlackBridgeDispatch } from '../../operations/slack-bridge.js';
import { Button, Dialog } from '../../ui/index.js';
import { errorText, fmt, type Translate } from './copy.js';
import { pickSteps } from './ConnectDialog.js';
import { failedFieldForStep } from './error-copy.js';
import { botChecks, CheckList, failureCauses, Note, SecretNote, TokenField, VerifyRow } from './parts.js';
import { botName, maskedDisplay, tokenValid } from './status-model.js';

export function ReplaceTokensDialog({ t, bot, secretBackend, dispatch, onClose, onDone, onGone }: {
  t: Translate;
  bot: SlackBridgeBot;
  secretBackend: string;
  dispatch: SlackBridgeDispatch | null;
  onClose: () => void;
  onDone: (result: SlackBridgeBotUpsertResult) => void;
  onGone: () => void;
}) {
  const name = botName(bot);
  const botRef = useRef<HTMLInputElement>(null);
  const appRef = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState({ bot: false, app: false });
  const [valid, setValid] = useState({ bot: true, app: true });
  const [errors, setErrors] = useState<{ bot?: string | null; app?: string | null; top?: string | null }>({});
  const [verify, setVerify] = useState(true);
  const [busy, setBusy] = useState(false);
  const [verification, setVerification] = useState<SlackBridgeVerification | null>(null);

  useEffect(() => () => {
    for (const ref of [botRef, appRef]) if (ref.current) ref.current.value = '';
  }, []);

  const read = () => {
    const botValue = botRef.current?.value ?? '';
    const appValue = appRef.current?.value ?? '';
    setTyped({ bot: botValue.trim() !== '', app: appValue.trim() !== '' });
    setValid({ bot: botValue.trim() === '' || tokenValid('bot', botValue), app: appValue.trim() === '' || tokenValid('app', appValue) });
  };
  const blur = (kind: 'bot' | 'app') => {
    const value = (kind === 'bot' ? botRef : appRef).current?.value ?? '';
    const ok = value.trim() === '' || tokenValid(kind, value);
    setErrors(current => ({ ...current, [kind]: ok ? null : t(kind === 'bot' ? 'slackBridge.field.prefixBot' : 'slackBridge.field.prefixApp') }));
  };

  const canSave = (typed.bot || typed.app) && valid.bot && valid.app && !busy;

  const save = () => {
    if (!canSave) return;
    setBusy(true);
    setErrors({});
    setVerification(null);
    // Only typed fields are sent; an empty one keeps the saved token.
    const body: { botToken?: string; appToken?: string; verify: boolean } = { verify };
    const botValue = botRef.current?.value.trim() ?? '';
    const appValue = appRef.current?.value.trim() ?? '';
    if (botValue) body.botToken = botValue;
    if (appValue) body.appToken = appValue;
    bindSlackBridgeBot(dispatch, bot.botId, body).then(
      result => onDone(result),
      (error: unknown) => {
        setBusy(false);
        const failure = error instanceof SlackBridgeRequestError ? error : null;
        if (failure?.status === 422 && failure.verification) setVerification(failure.verification);
        else if (failure?.status === 404) onGone();
        else if (failure?.status === 0) setErrors({ top: t('slackBridge.connect.offline') });
        else setErrors({ top: errorText(t, error) });
      },
    );
  };

  const failed = verification
    ? (['authTest', 'socketMode', 'dmOpen'] as const).map(step => (verification[step] && !verification[step].ok && !verification[step].skipped ? failedFieldForStep(step, verification[step].errorCode) : null)).find(Boolean) ?? null
    : null;
  const keep = (masked: string | undefined, prefix: string) => fmt(t, 'slackBridge.field.keep', { masked: maskedDisplay(masked) || `${prefix}••••` });

  return (
    <Dialog
      title={fmt(t, 'slackBridge.replace.title', { bot: name })}
      description={t('slackBridge.replace.intro')}
      busy={busy}
      error={errors.top}
      errorTestId="sb-replace-error"
      onClose={onClose}
      onSubmit={save}
      data-testid="sb-replace-dialog"
      footer={(
        <>
          <Button onClick={onClose} data-testid="sb-replace-cancel">{t('slackBridge.common.cancel')}</Button>
          <Button variant="primary" type="submit" busy={busy} disabled={!canSave} data-testid="sb-replace-save">
            {busy ? t('slackBridge.replace.saving') : t('slackBridge.replace.save')}
          </Button>
        </>
      )}
    >
      {verification && (
        <Note tone="err" alert title={t('slackBridge.connect.failed')} testId="sb-replace-failed">
          <CheckList items={botChecks(t, verification, bot.handle ?? name)} />
          {failureCauses(t, pickSteps(verification)).map(line => <span key={line}>{line}</span>)}
        </Note>
      )}
      <TokenField
        ref={botRef}
        label={t('slackBridge.field.botToken')}
        placeholder={keep(bot.botTokenMasked, 'xoxb-')}
        hint={typed.bot ? t('slackBridge.field.new') : t('slackBridge.field.saved')}
        error={errors.bot}
        invalid={failed === 'botToken'}
        testId="sb-replace-bot-token"
        onInput={read}
        onBlur={() => blur('bot')}
      />
      <TokenField
        ref={appRef}
        label={t('slackBridge.field.appToken')}
        placeholder={keep(bot.appTokenMasked, 'xapp-')}
        hint={typed.app ? t('slackBridge.field.new') : t('slackBridge.field.saved')}
        error={errors.app}
        invalid={failed === 'appToken'}
        testId="sb-replace-app-token"
        onInput={read}
        onBlur={() => blur('app')}
      />
      <VerifyRow t={t} checked={verify} onChange={setVerify} />
      <SecretNote t={t} backend={secretBackend} />
      <p className="slb-quiet">{fmt(t, 'slackBridge.replace.onlyThis', { bot: name })}</p>
    </Dialog>
  );
}
