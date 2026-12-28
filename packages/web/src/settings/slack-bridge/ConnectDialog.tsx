/**
 * Connect a bot (slack-bridge.md §4): Create the Slack app (manifest),
 * Paste tokens, Check and connect. One `PUT /bots/{botId}` with the tokens;
 * the Host checks in one request and answers once (Q-SB6), so the list
 * shows the first step running, then every result. On a Host with onboarding
 * the page then has the connection itself checked (`onboarding/configure`).
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Copy } from 'lucide-react';
import {
  loadSlackBridgeManifest,
  SlackBridgeRequestError,
  type SlackBridgeBot,
  type SlackBridgeBotUpsertResult,
  type SlackBridgeVerification,
} from '../../api.js';
import { Button, Dialog, Field, Input, Row, Switch } from '../../ui/index.js';
import { bindSlackBridgeBot, type SlackBridgeDispatch } from '../../operations/slack-bridge.js';
import { errorText, fmt, type Translate } from './copy.js';
import { failedFieldForStep, type SlackCheckStep } from './error-copy.js';
import { botChecks, CheckList, failureCauses, Note, SecretNote, Stepper, TokenField, VerifyRow, type CheckItem } from './parts.js';
import { botName, tokenValid } from './status-model.js';

type View = 'manifest' | 'tokens' | 'checking' | 'failed';

export interface ConnectOutcome {
  kind: 'connected' | 'gone';
  result?: SlackBridgeBotUpsertResult;
  /** What was typed as the app's ID; empty when it was left out. */
  appId?: string;
  /** The owner wants the bridge, which is off, turned on for this. */
  turnOn?: boolean;
}

export function ConnectDialog({ t, bot, ownerSet, secretBackend, dispatch, onClose, onDone, startAtTokens = false, appId, askToTurnOn = false }: {
  t: Translate;
  bot: SlackBridgeBot;
  ownerSet: boolean;
  secretBackend: string;
  dispatch: SlackBridgeDispatch | null;
  onClose: () => void;
  onDone: (outcome: ConnectOutcome) => void;
  /** 0.8.3: the app was created through the manifest API, so the dialog
   *  opens on Paste tokens (Back still shows the manual steps). */
  startAtTokens?: boolean;
  /** 0.8.3: the created app's ID, prefilled in the App ID field. */
  appId?: string;
  /** The bridge is off, and the Host can turn it on in the same go. */
  askToTurnOn?: boolean;
}) {
  const name = botName(bot);
  const [view, setView] = useState<View>(startAtTokens ? 'tokens' : 'manifest');
  const [manifest, setManifest] = useState<{ json: string } | { error: true } | null>(null);
  const [showManifest, setShowManifest] = useState(false);
  const [copied, setCopied] = useState(false);
  const [verify, setVerify] = useState(true);
  const [turnOn, setTurnOn] = useState(false);
  const [botOk, setBotOk] = useState(false);
  const [appOk, setAppOk] = useState(false);
  const [fieldError, setFieldError] = useState<{ bot?: string | null; app?: string | null; top?: string | null }>({});
  const [verification, setVerification] = useState<SlackBridgeVerification | null>(null);
  const [offline, setOffline] = useState(false);
  const botRef = useRef<HTMLInputElement>(null);
  const appRef = useRef<HTMLInputElement>(null);
  const appIdRef = useRef<HTMLInputElement>(null);
  const turnOnId = useId();
  const busy = view === 'checking';

  const fetchManifest = useCallback(() => {
    setManifest(null);
    loadSlackBridgeManifest(bot.botId).then(
      result => setManifest({ json: result.manifestJson }),
      () => setManifest({ error: true }),
    );
  }, [bot.botId]);
  useEffect(() => { fetchManifest(); }, [fetchManifest]);

  // Token values never outlive the dialog.
  useEffect(() => () => {
    for (const ref of [botRef, appRef]) if (ref.current) ref.current.value = '';
  }, []);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = async () => {
    if (!manifest || 'error' in manifest) return;
    try { await navigator.clipboard.writeText(manifest.json); setCopied(true); } catch { setCopied(false); }
  };

  const readValidity = () => {
    setBotOk(tokenValid('bot', botRef.current?.value ?? ''));
    setAppOk(tokenValid('app', appRef.current?.value ?? ''));
  };
  const blurCheck = (kind: 'bot' | 'app') => {
    const value = (kind === 'bot' ? botRef : appRef).current?.value ?? '';
    const valid = value.trim() === '' || tokenValid(kind, value);
    setFieldError(errors => ({ ...errors, [kind]: valid ? null : t(kind === 'bot' ? 'slackBridge.field.prefixBot' : 'slackBridge.field.prefixApp') }));
  };

  const submit = () => {
    if (!botOk || !appOk || busy) return;
    setView('checking');
    setFieldError({});
    setOffline(false);
    setVerification(null);
    // Read once, here; the closure carries them to the request only.
    const body = {
      botToken: botRef.current?.value.trim() ?? '',
      appToken: appRef.current?.value.trim() ?? '',
      slackAppId: appIdRef.current?.value.trim() ?? '',
      verify,
    };
    bindSlackBridgeBot(dispatch, bot.botId, body).then(
      result => onDone({ kind: 'connected', result, appId: body.slackAppId, turnOn }),
      (error: unknown) => {
        const failure = error instanceof SlackBridgeRequestError ? error : null;
        if (failure?.status === 422 && failure.verification) {
          setVerification(failure.verification);
          setView('failed');
        } else if (failure?.status === 404) {
          onDone({ kind: 'gone' });
        } else if (failure?.status === 400) {
          const text = failure.error || t('slackBridge.common.unknownError');
          const field = /bot ?token|xoxb/i.test(text) ? 'bot' : /app ?token|xapp/i.test(text) ? 'app' : 'top';
          setFieldError({ [field]: text });
          setView('tokens');
        } else if (failure?.status === 0) {
          setOffline(true);
          setView('tokens');
        } else {
          setFieldError({ top: errorText(t, error) });
          setView('tokens');
        }
      },
    );
  };

  const failedField = (() => {
    if (!verification) return null;
    for (const step of ['authTest', 'socketMode', 'dmOpen'] as const) {
      const result = verification[step];
      if (result && !result.ok && !result.skipped) return failedFieldForStep(step, result.errorCode);
    }
    return null;
  })();

  const checkingItems: CheckItem[] = [
    { id: 'authTest', state: 'run', label: t('slackBridge.check.authRunning') },
    { id: 'socketMode', state: 'wait', label: t('slackBridge.check.socket') },
    { id: 'dmOpen', state: 'wait', label: t('slackBridge.check.dm') },
  ];

  const stepNumber = view === 'manifest' ? 1 : view === 'tokens' ? 2 : 3;

  const footer = view === 'manifest' ? (
    <>
      <Button onClick={onClose} data-testid="sb-connect-cancel">{t('slackBridge.common.cancel')}</Button>
      <Button variant="primary" type="submit" data-testid="sb-connect-next">{t('slackBridge.common.next')}</Button>
    </>
  ) : (
    <>
      <Button className="is-apart" onClick={() => setView('manifest')} data-testid="sb-connect-back">{t('slackBridge.common.back')}</Button>
      <Button onClick={onClose} data-testid="sb-connect-cancel">{t('slackBridge.common.cancel')}</Button>
      <Button variant="primary" type="submit" busy={busy} disabled={!botOk || !appOk} data-testid="sb-connect-submit">
        {busy ? t('slackBridge.connect.busy') : view === 'failed' || offline ? t('slackBridge.connect.retry') : t('slackBridge.connect.button')}
      </Button>
    </>
  );

  const showFields = view === 'tokens' || view === 'failed';

  return (
    <Dialog
      title={fmt(t, 'slackBridge.connect.title', { bot: name })}
      onClose={onClose}
      busy={busy}
      onSubmit={() => { if (view === 'manifest') setView('tokens'); else submit(); }}
      description={view === 'manifest' && t('slackBridge.connect.intro')}
      footer={footer}
      data-testid="sb-connect-dialog"
    >
      <Stepper t={t} step={stepNumber} done={stepNumber - 1} />

      {view === 'manifest' && (
        <>
          <ol className="slb-howto">
            <li>
              <div className="slb-howto-copy">
                <span>{fmt(t, 'slackBridge.connect.copy', { bot: name })}</span>
                <Button variant="primary" size="sm" icon={<Copy />} onClick={() => void copy()}
                  disabled={!manifest || 'error' in manifest} data-testid="sb-connect-copy" data-autofocus>
                  {copied ? t('slackBridge.connect.copied') : t('slackBridge.connect.copyButton')}
                </Button>
              </div>
              {manifest && 'error' in manifest ? (
                <Note tone="err" alert title={t('slackBridge.connect.manifestError')}
                      action={<Button size="sm" onClick={fetchManifest}>{t('slackBridge.connect.retry')}</Button>} />
              ) : (
                <>
                  <Button variant="ghost" size="sm" aria-expanded={showManifest} onClick={() => setShowManifest(open => !open)} data-testid="sb-connect-show-manifest">
                    {showManifest ? t('slackBridge.connect.hide') : t('slackBridge.connect.show')}
                  </Button>
                  {showManifest && (
                    <pre className="ui-code slb-manifest" tabIndex={0} data-testid="sb-connect-manifest">
                      {manifest ? manifest.json : t('slackBridge.connect.manifestLoading')}
                    </pre>
                  )}
                </>
              )}
            </li>
            <li>{t('slackBridge.connect.create')}</li>
            <li>{t('slackBridge.connect.install')}</li>
            <li>{t('slackBridge.connect.appTokenBefore')}<span className="mono">connections:write</span>{t('slackBridge.connect.appTokenAfter')}</li>
          </ol>
        </>
      )}

      {view === 'checking' && (
        <>
          <CheckList items={checkingItems} big live />
          <p className="slb-quiet">{fmt(t, 'slackBridge.connect.onlyThis', { bot: name })}</p>
        </>
      )}

      {view === 'failed' && verification && (
        <Note tone="err" alert title={t('slackBridge.connect.failed')} testId="sb-connect-failed">
          <CheckList items={botChecks(t, verification, bot.handle ?? name)} />
          {failureCauses(t, pickSteps(verification)).map(line => <span key={line}>{line}</span>)}
        </Note>
      )}

      {offline && view === 'tokens' && (
        <Note tone="err" alert title={t('slackBridge.connect.offline')} testId="sb-connect-offline" />
      )}
      {fieldError.top && view === 'tokens' && (
        <Note tone="err" alert title={fieldError.top} testId="sb-connect-error" />
      )}

      {/* The fields stay mounted (hidden) across steps so pasted values
          survive Back and a failed check, until the dialog closes. */}
      <div className="slb-fields" hidden={!showFields}>
        <TokenField
          ref={botRef}
          label={t('slackBridge.field.botToken')}
          hint={view === 'failed' && failedField === 'botToken' ? t('slackBridge.field.retryBot') : view === 'failed' ? undefined : t('slackBridge.field.botTokenHint')}
          error={fieldError.bot}
          invalid={view === 'failed' && failedField === 'botToken'}
          testId="sb-connect-bot-token"
          onInput={readValidity}
          onBlur={() => blurCheck('bot')}
        />
        <TokenField
          ref={appRef}
          label={t('slackBridge.field.appToken')}
          hint={view === 'failed' && failedField === 'appToken' ? t('slackBridge.field.retryApp') : view === 'failed' ? undefined : t('slackBridge.field.appTokenHint')}
          error={fieldError.app}
          invalid={view === 'failed' && failedField === 'appToken'}
          testId="sb-connect-app-token"
          onInput={readValidity}
          onBlur={() => blurCheck('app')}
        />
        <Field hidden={view === 'failed'} label={t('slackBridge.field.appId')} aside={t('slackBridge.field.optional')} help={t('slackBridge.field.appIdHint')}>
          <Input ref={appIdRef} code autoComplete="off" spellCheck={false} defaultValue={appId}
                 placeholder={t('slackBridge.field.appIdPlaceholder')} data-testid="sb-connect-app-id" />
        </Field>
        {view === 'tokens' && (
          <>
            <VerifyRow t={t} checked={verify} onChange={setVerify} testId="sb-connect-verify" />
            {askToTurnOn && (
              <Row label={t('slackBridge.connect.turnOn')} labelId={turnOnId} help={fmt(t, 'slackBridge.connect.turnOnHint', { bot: name })} helpId={`${turnOnId}-help`}
                   control={<Switch checked={turnOn} onCheckedChange={setTurnOn} aria-labelledby={turnOnId} aria-describedby={`${turnOnId}-help`} data-testid="sb-connect-turn-on" />} />
            )}
            <SecretNote t={t} backend={secretBackend} />
            {!ownerSet && <p className="slb-quiet" data-testid="sb-connect-no-owner">{t('slackBridge.noOwnerNotice')}</p>}
          </>
        )}
      </div>
    </Dialog>
  );
}

export function pickSteps(result: SlackBridgeVerification): Partial<Record<SlackCheckStep, SlackBridgeVerification['authTest']>> {
  return { authTest: result.authTest, socketMode: result.socketMode, dmOpen: result.dmOpen };
}
