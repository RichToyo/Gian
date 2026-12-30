/**
 * The tokens of Gian's own app in Slack (v0.8.6, once the "shared app"): all
 * three while it is set up, or the one that somebody replaces. Check with
 * Slack tries the typed ones (`POST /primary/test`; the Host takes its saved
 * one for an empty field), Save sends only the typed ones, at once.
 *
 * Secrets: the fields are the write-only `TokenField`; a value is never in
 * React state and never outlives the dialog.
 */
import { useEffect, useRef, useState } from 'react';
import { Copy, Stethoscope } from 'lucide-react';
import {
  loadSlackBridgePrimaryManifest,
  SlackBridgeRequestError,
  type SlackBridgeConfigPatch,
  type SlackBridgePrimaryTestResult,
  type SlackBridgeStatus,
} from '../../api.js';
import { saveSlackBridgeSharedTokens, testSlackBridgeShared, type SlackBridgeDispatch } from '../../operations/slack-bridge.js';
import { Button, Dialog, Row } from '../../ui/index.js';
import { errorText, fmt, type Translate } from './copy.js';
import { CheckList, failureCauses, Note, SecretNote, sharedChecks, TokenField } from './parts.js';
import { SETUP_TOKENS, type SetupToken, type WorkspaceSetup } from './setup-model.js';
import { maskedDisplay, TOKEN_PREFIX, tokenValid } from './status-model.js';

const PREFIX_ERROR: Record<SetupToken, string> = {
  bot: 'slackBridge.field.prefixBot', app: 'slackBridge.field.prefixApp', user: 'slackBridge.field.prefixUser',
};
const PATCH_KEY = { bot: 'primaryBotToken', app: 'primaryAppToken', user: 'userToken' } as const satisfies Record<SetupToken, keyof SlackBridgeConfigPatch>;
const EMPTY: Record<SetupToken, boolean> = { bot: false, app: false, user: false };

export function WorkspaceTokensDialog({ t, setup, only, status, dispatch, onClose, onSaved }: {
  t: Translate;
  setup: WorkspaceSetup;
  /** Only this one; else all three. */
  only?: SetupToken | undefined;
  status: SlackBridgeStatus;
  dispatch: SlackBridgeDispatch | null;
  onClose: () => void;
  onSaved: (status: SlackBridgeStatus) => void;
}) {
  const kinds = only ? [only] : SETUP_TOKENS;
  const saved = (kind: SetupToken) => setup.things[kind] !== 'missing';
  const fresh = !only && !saved('bot') && !saved('app');
  const refs = { bot: useRef<HTMLInputElement>(null), app: useRef<HTMLInputElement>(null), user: useRef<HTMLInputElement>(null) };
  const [typed, setTyped] = useState(EMPTY);
  const [wrong, setWrong] = useState(EMPTY);
  const [errors, setErrors] = useState<Partial<Record<SetupToken, string | null>>>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState<'check' | 'save' | null>(null);
  const [result, setResult] = useState<SlackBridgePrimaryTestResult | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);

  useEffect(() => () => {
    for (const ref of Object.values(refs)) if (ref.current) ref.current.value = '';
  }, []);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  const valueOf = (kind: SetupToken) => refs[kind].current?.value.trim() ?? '';
  const right = (kind: SetupToken) => valueOf(kind) === '' || tokenValid(kind, valueOf(kind));
  const read = (kind: SetupToken) => {
    setTyped(current => ({ ...current, [kind]: valueOf(kind) !== '' }));
    setWrong(current => ({ ...current, [kind]: !right(kind) }));
    setResult(null);
    setFailure(null);
  };
  const anyTyped = kinds.some(kind => typed[kind]);
  const allRight = !kinds.some(kind => wrong[kind]);
  const canSave = anyTyped && allRight && busy === null;
  const canCheck = allRight && busy === null && (anyTyped || kinds.some(saved));

  const failed = (error: unknown) => {
    setBusy(null);
    setFailure(error instanceof SlackBridgeRequestError && error.status === 0 ? t('slackBridge.connect.offline') : errorText(t, error));
  };
  const copy = () => {
    setCopyFailed(false);
    loadSlackBridgePrimaryManifest().then(manifest => navigator.clipboard.writeText(manifest.manifestJson))
      .then(() => setCopied(true), () => setCopyFailed(true));
  };
  const check = () => {
    if (!canCheck) return;
    setBusy('check');
    setFailure(null);
    setResult(null);
    testSlackBridgeShared(dispatch, Object.fromEntries(kinds.filter(kind => valueOf(kind)).map(kind => [`${kind}Token`, valueOf(kind)])))
      .then(answer => { setBusy(null); setResult(answer); }, failed);
  };
  const save = () => {
    if (!canSave) return;
    setBusy('save');
    setFailure(null);
    saveSlackBridgeSharedTokens(dispatch, Object.fromEntries(kinds.filter(kind => valueOf(kind)).map(kind => [PATCH_KEY[kind], valueOf(kind)]))).then(onSaved, failed);
  };

  const manifest = (
    <Button size="sm" icon={<Copy />} onClick={copy} data-testid="sb-setup-copy">
      <span aria-live="polite">{t(copied ? 'slackBridge.connect.copied' : 'slackBridge.connect.copyButton')}</span>
    </Button>
  );
  return (
    <Dialog
      title={only ? fmt(t, 'slackBridge.workspace.tokens.titleOne', { token: t(`slackBridge.workspace.${only}`) })
        : t(fresh ? 'slackBridge.workspace.tokens.title' : 'slackBridge.workspace.tokens.titleReplace')}
      onClose={onClose}
      busy={busy !== null}
      onSubmit={save}
      error={failure}
      errorTestId="sb-setup-tokens-error"
      data-testid="sb-setup-tokens-dialog"
      footer={(
        <>
          <Button className="is-apart" icon={<Stethoscope />} busy={busy === 'check'} onClick={check} disabled={!canCheck} data-testid="sb-setup-tokens-check">
            {t(busy === 'check' ? 'slackBridge.workspace.tokens.checking' : 'slackBridge.workspace.tokens.check')}
          </Button>
          <Button onClick={onClose} data-testid="sb-setup-tokens-cancel">{t('slackBridge.common.cancel')}</Button>
          <Button variant="primary" type="submit" busy={busy === 'save'} disabled={!canSave} data-testid="sb-setup-tokens-save">
            {t(busy === 'save' ? 'slackBridge.replace.saving' : 'slackBridge.workspace.tokens.save')}
          </Button>
        </>
      )}
    >
      {fresh ? (
        <ol className="slb-howto" data-testid="sb-setup-steps">
          <li><div className="slb-howto-copy"><span>{t('slackBridge.workspace.tokens.copy')}</span>{manifest}</div></li>
          <li>{t('slackBridge.connect.create')}</li>
          <li>{t('slackBridge.connect.install')}</li>
          <li>{t('slackBridge.connect.appTokenBefore')}<span className="mono">connections:write</span>{t('slackBridge.connect.appTokenAfter')}</li>
        </ol>
      ) : !only && <Row label={t('slackBridge.workspace.tokens.copy')} control={manifest} />}
      {copyFailed && <Note tone="err" alert title={t('slackBridge.connect.manifestError')} testId="sb-setup-copy-error" />}

      <div className="slb-fields">
        {kinds.map((kind, index) => {
          const masked = kind === 'user' ? '' : maskedDisplay(status.primaryApp[`${kind}TokenMasked`]);
          return (
            <TokenField
              key={kind}
              ref={refs[kind]}
              label={t(`slackBridge.workspace.${kind}`)}
              hint={`${t(whyKey(kind, setup.manages))} ${t(`slackBridge.workspace.${kind}.where`)}`}
              error={errors[kind]}
              placeholder={saved(kind) && masked ? masked : TOKEN_PREFIX[kind]}
              testId={`sb-setup-${kind}-input`}
              onInput={() => read(kind)}
              onBlur={() => setErrors(current => ({ ...current, [kind]: right(kind) ? null : t(PREFIX_ERROR[kind]) }))}
              autoFocus={!fresh && index === 0}
            />
          );
        })}
      </div>
      {!only && <p className="slb-quiet">{t(kinds.some(saved) ? 'slackBridge.workspace.tokens.keep' : 'slackBridge.workspace.tokens.keepLater')}</p>}

      {result && (
        <Note tone={result.ok ? 'ok' : 'err'} alert={!result.ok} title={t(result.ok ? 'slackBridge.test.ok' : 'slackBridge.test.fail')} testId="sb-setup-tokens-result">
          <CheckList items={sharedChecks(t, result)} />
          {!result.ok && failureCauses(t, { authTest: result.authTest, socketMode: result.socketMode, userAuth: result.userAuth }).map(line => <span key={line}>{line}</span>)}
        </Note>
      )}
      <SecretNote t={t} backend={status.secretBackend} />
    </Dialog>
  );
}

/** What it is for: a Host that manages Slack does more with the user token. */
export const whyKey = (thing: string, manages: boolean): string => `slackBridge.workspace.${thing}.${thing === 'user' && !manages ? 'whyOlder' : 'why'}`;
